import { BadGatewayException, BadRequestException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { bmcHostOf } from '../../common/utils/bmc-host';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { AssetsService } from '../assets/assets.service';
import { CredentialsService } from '../assets/credentials.service';
import { RedfishService, RedfishPowerAction } from '../redfish/redfish.service';
import { resolveDirectBmc } from '../../common/utils/network-policy';
import { AgentTunnelService } from '../agents/agent-tunnel.service';

const execFileAsync = promisify(execFile);

/** `sdr list full` on a slow AMI BMC through the agent relay takes 20-40 s; single commands answer within seconds. */
export function ipmitoolTimeoutMs(args: string[]): number {
  return args[0] === 'sdr' || args[0] === 'sel' ? 60_000 : 30_000;
}

/**
 * The words for a failed ipmitool run. Never the command line: Node's "Command failed: ipmitool … -P <password>"
 * message would put the BMC password into the log and the API answer. A run that was killed on the timeout gets
 * its own text; any other failure uses ipmitool's stderr with the password blanked should the BMC echo it.
 */
export function ipmitoolFailureMessage(err: unknown, ctx: { host: string; password: string; timeoutMs: number }): string {
  const e = (err ?? {}) as { stderr?: string; message?: string; code?: string | number; killed?: boolean; signal?: string };
  if (e.code === 'ENOENT') return 'ipmitool is not installed on the server';
  if (e.killed || e.signal) {
    return `the BMC ${ctx.host} did not finish answering within ${Math.round(ctx.timeoutMs / 1000)} s on UDP 623 (it was unreachable at that moment, IPMI over LAN is off, or it is very slow)`;
  }
  const raw = (e.stderr ?? '').trim() || (typeof e.message === 'string' && !/^Command failed/.test(e.message) ? e.message : '') || 'ipmitool command failed without a message';
  const hidden = ctx.password ? raw.split(ctx.password).join('***') : raw;
  // keep the first useful line; ipmitool repeats "Error:" lines per retry
  return hidden.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' / ');
}

/** ipmitool's words for an RMCP+ session that never came up (nothing was carried out, so it is safe to try again). */
export function isSessionSetupFailure(message: string): boolean {
  return /no response from RAKP|Unable to establish IPMI v2|insufficient resources for session|Unable to establish LAN session/i.test(message);
}

const IPMI_TO_REDFISH: Record<string, RedfishPowerAction> = {
  power_on: 'On',
  power_off: 'ForceOff',
  power_cycle: 'ForceRestart',
  reset: 'ForceRestart',
};

export interface IpmiSensor {
  name: string;
  value: string;
  unit: string;
  status: string;
  thresholds?: {
    lowerNonCritical?: string;
    lowerCritical?: string;
    upperNonCritical?: string;
    upperCritical?: string;
  };
}

export interface IpmiSelEntry {
  id: string;
  timestamp: string;
  channel: string;
  sensorType: string;
  sensorName: string;
  eventDescription: string;
  eventDirection: string;
  /** Redfish entries carry OK / Warning / Critical */
  severity?: string;
}

interface IpmiTarget {
  host: string;
  username: string;
  password: string;
  /** Set when the BMC sits behind a DC agent: ipmitool talks to a local UDP relay instead */
  agentId?: string | null;
}

@Injectable()
export class IpmiService {
  private readonly logger = new Logger(IpmiService.name);

  constructor(
    private readonly assetsService: AssetsService,
    private readonly credentialsService: CredentialsService,
    private readonly redfishService: RedfishService,
    private readonly tunnel: AgentTunnelService,
  ) {}

  /** Redfish is used transparently when the asset has Redfish credentials and IPMI is unavailable
   *  (no IPMI credentials, or no ipmitool binary on this host — e.g. Windows). */
  private async hasRedfish(assetId: string): Promise<boolean> {
    const creds = await this.credentialsService.findByAsset(assetId);
    return creds.some((c) => c.type === 'REDFISH');
  }

  private async getIpmiCredentials(assetId: string, orgId: string): Promise<IpmiTarget> {
    const asset = await this.assetsService.findOne(assetId, orgId);
    const credentials = await this.credentialsService.findByAsset(assetId);
    const ipmiCred = credentials.find((c) => c.type === 'IPMI');

    if (!ipmiCred) {
      throw new BadRequestException(
        'No BMC login saved for this server. Open the server, go to the Credentials tab and add a Redfish (or IPMI) credential.',
      );
    }

    const host = bmcHostOf(asset); // tolerate stray spaces in saved addresses
    if (!host) throw new BadRequestException('Asset has no IPMI/BMC or IP address configured');

    // A BMC behind a DC agent is reached through the agent's UDP relay (agent 1.2+, port 623 in its ALLOW_PORTS)
    // ipmitool resolves names itself: give it the address that passed the policy (no DNS rebinding)
    const target = asset.agentId ? host : await resolveDirectBmc(host);

    return {
      host: target,
      username: ipmiCred.username ?? '',
      password: await this.credentialsService.decryptPassword(ipmiCred.id),
      agentId: asset.agentId,
    };
  }

  /** One ipmitool session per BMC at a time (see runIpmitool). */
  private readonly ipmiQueues = new Map<string, Promise<unknown>>();

  /**
   * Runs ipmitool against the BMC, one command at a time per BMC. AMI/Inspur BMCs keep a handful of RMCP+ sessions
   * and answer a new one with silence ("no response from RAKP 3 message") while the page's status poll, the sensor
   * poll and the monitoring collect all open sessions at once; a session that ipmitool was killed in stays in the
   * BMC's table until it expires. A session that did not come up at all is retried once after a short pause.
   */
  private runIpmitool(target: IpmiTarget, args: string[]): Promise<string> {
    const key = `${target.agentId ?? ''}|${target.host}`;
    const previous = this.ipmiQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.runIpmitoolNow(target, args));
    this.ipmiQueues.set(key, run);
    run.finally(() => { if (this.ipmiQueues.get(key) === run) this.ipmiQueues.delete(key); }).catch(() => undefined);
    return run;
  }

  private async runIpmitoolNow(target: IpmiTarget, args: string[]): Promise<string> {
    let relay: { port: number; close: () => void } | null = null;
    if (target.agentId) {
      try {
        relay = await this.tunnel.openUdpRelay(target.agentId, target.host, 623);
      } catch (err) {
        throw new BadGatewayException(`IPMI via the DC agent: ${err instanceof Error ? err.message : err}`);
      }
    }
    // The password goes in through the environment (-E reads IPMI_PASSWORD), never on the command line:
    // the command line shows in `ps` and in the "Command failed: …" message Node builds when the tool is killed.
    const fullArgs = ['-I', 'lanplus', '-H', relay ? '127.0.0.1' : target.host, ...(relay ? ['-p', String(relay.port)] : []), '-U', target.username, '-E', ...args];
    const timeout = ipmitoolTimeoutMs(args);
    const env = { ...process.env, IPMI_PASSWORD: target.password };
    let message = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { stdout } = await execFileAsync('ipmitool', fullArgs, { timeout, windowsHide: true, env });
        return stdout.trim();
      } catch (err) {
        message = ipmitoolFailureMessage(err, { host: target.host, password: target.password, timeoutMs: timeout });
        // Only a session that never came up is tried again: a killed run may have carried out a power command.
        if (attempt === 1 && isSessionSetupFailure(message)) {
          this.logger.warn(`ipmitool session to ${target.host} did not come up (${message}); trying once more`);
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
      }
    }
    this.logger.error(`ipmitool error for ${target.host}: ${message}`);
    throw new InternalServerErrorException(`IPMI command failed: ${message}`);
  }

  async getStatus(assetId: string, orgId: string) {
    const now = new Date().toISOString();
    try {
      const [power, sensors] = await Promise.all([
        this.getPowerStatus(assetId, orgId),
        this.getSensors(assetId, orgId),
      ]);
      const tempSensor = sensors.find(
        (s) => s.name.toLowerCase().includes('inlet') || s.name.toLowerCase().includes('temp'),
      );
      const fanSensors = sensors.filter((s) => s.name.toLowerCase().includes('fan'));
      const powerSensor = sensors.find((s) => /watt|power/i.test(s.name) || /watts/i.test(s.value));
      return {
        source: 'ipmi' as const,
        powerState: power.status === 'ON' ? 'on' : 'off',
        temperature: tempSensor ? (parseFloat(tempSensor.value) || undefined) : undefined,
        fanSpeeds: fanSensors.map((s) => parseFloat(s.value)).filter((v) => !isNaN(v)),
        powerConsumption: powerSensor ? (parseFloat(powerSensor.value) || undefined) : undefined,
        lastUpdated: now,
      };
    } catch (ipmiErr) {
      if (!(await this.hasRedfish(assetId))) {
        return { powerState: 'unknown' as const, lastUpdated: now, error: ipmiErr instanceof Error ? ipmiErr.message : undefined };
      }
      try {
        const [system, sensors] = await Promise.all([
          this.redfishService.getSystem(assetId, orgId) as Promise<{ PowerState?: string }>,
          this.redfishService.getSensors(assetId, orgId) as Promise<{
            temperatures?: Array<{ Name?: string; ReadingCelsius?: number }>;
            fans?: Array<{ Reading?: number }>;
            powerControl?: Array<{ PowerConsumedWatts?: number }>;
          }>,
        ]);
        const temps = sensors.temperatures ?? [];
        const inlet = temps.find((t) => /inlet|ambient|intake/i.test(t.Name ?? '')) ?? temps[0];
        return {
          source: 'redfish' as const,
          powerState: system?.PowerState === 'On' ? 'on' : system?.PowerState === 'Off' ? 'off' : 'unknown',
          temperature: inlet?.ReadingCelsius,
          fanSpeeds: (sensors.fans ?? []).map((f) => f.Reading).filter((v): v is number => typeof v === 'number'),
          // 0 W is a BMC without a power meter, not a reading
          powerConsumption: sensors.powerControl?.[0]?.PowerConsumedWatts || undefined,
          lastUpdated: now,
        };
      } catch (redfishErr) {
        return { powerState: 'unknown' as const, lastUpdated: now, error: redfishErr instanceof Error ? redfishErr.message : undefined };
      }
    }
  }

  async powerAction(assetId: string, orgId: string, action: string) {
    const redfishAction = IPMI_TO_REDFISH[action];
    if (!redfishAction) throw new BadRequestException(`Unknown IPMI action: ${action}`);

    try {
      switch (action) {
        case 'power_on': return await this.powerOn(assetId, orgId);
        case 'power_off': return await this.powerOff(assetId, orgId);
        case 'power_cycle': return await this.powerCycle(assetId, orgId);
        default: return await this.powerReset(assetId, orgId);
      }
    } catch (ipmiErr) {
      if (!(await this.hasRedfish(assetId))) throw ipmiErr;
      this.logger.log(`IPMI ${action} unavailable for ${assetId}, using Redfish ${redfishAction}`);
      const result = await this.redfishService.powerAction(assetId, orgId, redfishAction);
      const note = (result as { message?: string; resetType?: string });
      return { success: result.success, message: note.message ?? `Sent ${note.resetType ?? redfishAction} via Redfish`, source: 'redfish' };
    }
  }

  async getPowerStatus(assetId: string, orgId: string): Promise<{ status: string; raw: string }> {
    const target = await this.getIpmiCredentials(assetId, orgId);
    const output = await this.runIpmitool(target, ['power', 'status']);
    const status = output.toLowerCase().includes('on') ? 'ON' : 'OFF';
    return { status, raw: output };
  }

  async powerOn(assetId: string, orgId: string): Promise<{ success: boolean; message: string }> {
    const target = await this.getIpmiCredentials(assetId, orgId);
    const output = await this.runIpmitool(target, ['power', 'on']);
    return { success: output.toLowerCase().includes('up'), message: output };
  }

  async powerOff(assetId: string, orgId: string): Promise<{ success: boolean; message: string }> {
    const target = await this.getIpmiCredentials(assetId, orgId);
    const output = await this.runIpmitool(target, ['power', 'off']);
    return { success: true, message: output };
  }

  async powerCycle(assetId: string, orgId: string): Promise<{ success: boolean; message: string }> {
    const target = await this.getIpmiCredentials(assetId, orgId);
    const output = await this.runIpmitool(target, ['power', 'cycle']);
    return { success: true, message: output };
  }

  async powerReset(assetId: string, orgId: string): Promise<{ success: boolean; message: string }> {
    const target = await this.getIpmiCredentials(assetId, orgId);
    const output = await this.runIpmitool(target, ['power', 'reset']);
    return { success: true, message: output };
  }

  async getSensors(assetId: string, orgId: string): Promise<IpmiSensor[]> {
    let target: IpmiTarget;
    let output: string;
    try {
      target = await this.getIpmiCredentials(assetId, orgId);
      output = await this.runIpmitool(target, ['sdr', 'list', 'full']);
    } catch (err) {
      if (!(await this.hasRedfish(assetId))) throw err;
      return this.sensorsViaRedfish(assetId, orgId);
    }

    return output
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        // "Inlet_Temp | 19 degrees C | ok": the number is the value, the rest its unit ("no reading" has none)
        const parts = line.split('|').map((p) => p.trim());
        const reading = parts[1] || 'N/A';
        const m = reading.match(/^(-?\d+(?:\.\d+)?)\s*(.*)$/);
        return {
          name: parts[0] || '',
          value: m ? m[1] : reading,
          unit: m ? m[2] : '',
          status: parts[2] || 'Unknown',
        };
      });
  }

  private async sensorsViaRedfish(assetId: string, orgId: string): Promise<IpmiSensor[]> {
    const s = (await this.redfishService.getSensors(assetId, orgId)) as {
      temperatures?: Array<{ Name?: string; ReadingCelsius?: number; Status?: { Health?: string } }>;
      fans?: Array<{ Name?: string; Reading?: number; ReadingUnits?: string; Status?: { Health?: string } }>;
      voltages?: Array<{ Name?: string; ReadingVolts?: number; Status?: { Health?: string } }>;
      powerControl?: Array<{ Name?: string; PowerConsumedWatts?: number }>;
    };
    const out: IpmiSensor[] = [];
    for (const t of s.temperatures ?? []) if (typeof t.ReadingCelsius === 'number') out.push({ name: t.Name ?? 'Temp', value: `${t.ReadingCelsius}`, unit: 'degrees C', status: t.Status?.Health ?? 'ok' });
    for (const f of s.fans ?? []) if (typeof f.Reading === 'number') out.push({ name: f.Name ?? 'Fan', value: `${f.Reading}`, unit: f.ReadingUnits ?? 'RPM', status: f.Status?.Health ?? 'ok' });
    for (const v of s.voltages ?? []) if (typeof v.ReadingVolts === 'number') out.push({ name: v.Name ?? 'Voltage', value: `${v.ReadingVolts}`, unit: 'Volts', status: v.Status?.Health ?? 'ok' });
    for (const p of s.powerControl ?? []) if (typeof p.PowerConsumedWatts === 'number' && p.PowerConsumedWatts > 0) out.push({ name: p.Name ?? 'Power', value: `${p.PowerConsumedWatts}`, unit: 'Watts', status: 'ok' });
    return out;
  }

  async getSelLog(assetId: string, orgId: string): Promise<IpmiSelEntry[]> {
    let output: string;
    try {
      const target = await this.getIpmiCredentials(assetId, orgId);
      output = await this.runIpmitool(target, ['sel', 'list']);
    } catch (err) {
      if (!(await this.hasRedfish(assetId))) throw err;
      return this.selViaRedfish(assetId, orgId);
    }

    return output
      .split('\n')
      .filter((line) => line.trim().length > 0 && !line.startsWith('SEL has'))
      .map((line) => {
        const parts = line.split('|').map((p) => p.trim());
        return {
          id: parts[0] || '',
          timestamp: parts[1] || '',
          channel: parts[2] || '',
          sensorType: parts[3] || '',
          sensorName: parts[4] || '',
          eventDescription: parts[5] || '',
          eventDirection: parts[6] || '',
        };
      });
  }

  /** SEL from the BMC's Redfish log service (Managers/.../LogServices/Sel), newest first. */
  private async selViaRedfish(assetId: string, orgId: string): Promise<IpmiSelEntry[]> {
    const entries = (await this.redfishService.getEventLogs(assetId, orgId)) as Array<{
      Id?: string;
      Created?: string;
      Name?: string;
      Message?: string;
      Severity?: string;
      SensorType?: string;
      EntryType?: string;
    }>;
    return (Array.isArray(entries) ? entries : [])
      .map((e) => ({
        id: e.Id ?? '',
        timestamp: e.Created ?? '',
        channel: 'redfish',
        sensorType: e.SensorType ?? e.EntryType ?? '',
        sensorName: e.Name ?? '',
        eventDescription: e.Message ?? '',
        eventDirection: '',
        severity: e.Severity,
      }))
      .sort((a, b) => (b.timestamp > a.timestamp ? 1 : b.timestamp < a.timestamp ? -1 : 0));
  }

  async clearSel(assetId: string, orgId: string): Promise<{ success: boolean; message: string }> {
    const target = await this.getIpmiCredentials(assetId, orgId);
    const output = await this.runIpmitool(target, ['sel', 'clear']);
    return { success: output.toLowerCase().includes('cleared'), message: output };
  }
}
