import { Logger } from '@nestjs/common';
import { bmcHostOf } from '../../common/utils/bmc-host';
import { ConfigService } from '@nestjs/config';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { AssetStatus, MetricType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ping } from '../../common/utils/network.util';
import { isPrivateAddress, privateBmcRequiresAgent } from '../../common/utils/network-policy';
import { CredentialsService } from '../assets/credentials.service';
import { IpmiService } from '../ipmi/ipmi.service';
import { RedfishService } from '../redfish/redfish.service';
import { AlertEngineService, CRITICAL_STATUS } from '../alerting/alert-engine.service';
import { EventsGateway } from '../events/events.gateway';
import { SecurityService } from '../security/security.service';
import { InventoryService } from '../inventory/inventory.service';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import type { RedfishLogEntry } from '../security/bmc-log-parser';

interface CollectJobData {
  assetId: string;
}

const PROBE_ATTEMPTS = 2;
const PROBE_RETRY_MS = 2000;
/**
 * How long one TCP connect to the BMC may take. Linux resends a lost SYN after 1 s and again after 3 s; measured on
 * 10.12.14.58 (2 Nov 2026), connects that needed a resend took 1–2 s and the ones cut off at 3 s were the misses,
 * so 7 s gives the third SYN its chance while a dead BMC still fails within the check.
 */
const PROBE_TIMEOUT_MS = 7000;

/** "P_VBAT Critical (0 V)": one failed sensor, as the status reason and the Health alert name it */
export const describeFault = (r: { name: string; status?: string; value: number; unit?: string }) => `${r.name} ${r.status}${Number.isFinite(r.value) ? ` (${r.value}${r.unit ? ` ${r.unit}` : ''})` : ''}`;

/**
 * The status after a check. A server that answered is ONLINE, or DEGRADED while its BMC reports a critical sensor
 * (critical = null: the sensors were not read this time, so a DEGRADED server stays DEGRADED rather than looking
 * recovered until the next reading). One that did not answer keeps its status while it was seen within the grace
 * period, so a single lost probe does not raise and clear an offline alert every few minutes; two missed checks in
 * a row make it OFFLINE. Maintenance is never changed.
 */
export function nextStatus(input: { previous: AssetStatus; reachable: boolean; critical: boolean | null; lastSeenAt: Date | null; graceMs: number; now?: number }): AssetStatus {
  const { previous, reachable, critical, lastSeenAt, graceMs } = input;
  if (previous === 'MAINTENANCE') return previous;
  if (reachable) return critical === null ? (previous === 'DEGRADED' ? 'DEGRADED' : 'ONLINE') : critical ? 'DEGRADED' : 'ONLINE';
  const now = input.now ?? Date.now();
  const seenRecently = !!lastSeenAt && now - lastSeenAt.getTime() < graceMs;
  return seenRecently && previous !== 'OFFLINE' ? previous : 'OFFLINE';
}

interface Reading {
  metricType: MetricType;
  name: string;
  value: number;
  unit?: string;
  status?: string;
}

interface RedfishSensorPayload {
  temperatures?: Array<{ Name?: string; ReadingCelsius?: number; Status?: { Health?: string } }>;
  fans?: Array<{ Name?: string; Reading?: number; ReadingUnits?: string; Status?: { Health?: string } }>;
  voltages?: Array<{ Name?: string; ReadingVolts?: number; Status?: { Health?: string } }>;
  powerControl?: Array<{ Name?: string; PowerConsumedWatts?: number }>;
  raw?: unknown;
}

function classifyTemp(name: string): MetricType {
  const n = name.toLowerCase();
  if (n.includes('inlet') || n.includes('intake') || n.includes('front')) return 'INLET_TEMP';
  if (n.includes('exhaust') || n.includes('outlet') || n.includes('rear')) return 'EXHAUST_TEMP';
  if (n.includes('cpu') || n.includes('proc') || n.includes('core')) return 'CPU_TEMP';
  return 'AMBIENT_TEMP';
}

function classifyVoltage(name: string): MetricType {
  const n = name.toLowerCase().replace(/\s+/g, '');
  if (n.includes('12v')) return 'VOLTAGE_12V';
  if (n.includes('3.3v') || n.includes('3v3')) return 'VOLTAGE_3V3';
  if (n.includes('5v')) return 'VOLTAGE_5V';
  if (n.includes('bat') || n.includes('cmos')) return 'BATTERY_VOLTAGE';
  return 'VOLTAGE_12V';
}

@Processor('monitoring', { concurrency: 8 })
export class MonitoringProcessor extends WorkerHost {
  private readonly logger = new Logger(MonitoringProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentialsService: CredentialsService,
    private readonly ipmiService: IpmiService,
    private readonly redfishService: RedfishService,
    private readonly alertEngine: AlertEngineService,
    private readonly events: EventsGateway,
    private readonly security: SecurityService,
    private readonly inventory: InventoryService,
    private readonly tunnel: AgentTunnelService,
    private readonly config: ConfigService,
  ) {
    super();
  }

  async process(job: Job<CollectJobData>) {
    if (job.name !== 'collect') throw new Error(`Unknown monitoring job "${job.name}"`);
    return this.collect(job);
  }

  /** A server unreachable now stays as it was until it has missed two checks in a row (1.5 intervals + 30 s). */
  private graceMs() {
    const intervalSec = Math.max(30, Number(this.config.get<number>('monitoring.collectIntervalSeconds', 300)) || 300);
    return intervalSec * 1.5 * 1000 + 30_000;
  }

  /**
   * Does the BMC answer at all? Asked twice before saying no: one lost probe (a busy agent link, a BMC that was
   * slow for a moment) must not look like a server that is down.
   */
  private async reachable(asset: { agentId: string | null; ipAddress: string | null }, host: string | undefined): Promise<boolean> {
    if (!host) return false;
    for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
      let ok: boolean;
      if (asset.agentId) {
        // Private DC network: ask the DC agent whether the BMC answers on HTTPS
        ok = await this.tunnel.probe(asset.agentId, host, 443, PROBE_TIMEOUT_MS);
      } else {
        const reachableHost = asset.ipAddress || host;
        // No direct probes into private networks from the cloud server (policy: agents only)
        const blocked = privateBmcRequiresAgent() && isPrivateAddress(reachableHost);
        ok = !blocked && (await ping(reachableHost, 2000)) !== null;
      }
      if (ok) return true;
      if (attempt < PROBE_ATTEMPTS) await new Promise((r) => setTimeout(r, PROBE_RETRY_MS));
    }
    return false;
  }

  async collect(job: Job<CollectJobData>) {
    const asset = await this.prisma.asset.findUnique({
      where: { id: job.data.assetId },
      include: { proxmoxNodeData: true },
    });
    if (!asset) return { skipped: 'asset not found' };
    // A multi-node / blade chassis with no management address of its own has nothing to poll; its nodes are
    // polled one by one and the rack views show it with their status. Polling it would only mark it OFFLINE.
    if (asset.assetType === 'BLADE_CHASSIS' && !bmcHostOf(asset) && !asset.ipAddress?.trim()) return { skipped: 'chassis without a management address' };

    const creds = await this.credentialsService.findByAsset(asset.id);
    const hasRedfish = creds.some((c) => c.type === 'REDFISH');
    const hasIpmi = creds.some((c) => c.type === 'IPMI');
    const host = bmcHostOf(asset); // tolerate stray spaces in saved addresses

    const readings: Reading[] = [];
    const errors: string[] = [];
    let protocolOk = false;
    let powerState: string | undefined;

    if (hasRedfish && host) {
      try {
        const sensors = (await this.redfishService.getSensors(asset.id, asset.organizationId)) as RedfishSensorPayload;
        readings.push(...this.fromRedfish(sensors));
        protocolOk = true;
        try {
          const system = (await this.redfishService.getSystem(asset.id, asset.organizationId)) as { PowerState?: string; BiosVersion?: string };
          powerState = system?.PowerState;
          if (system?.BiosVersion) await this.prisma.asset.update({ where: { id: asset.id }, data: { biosVersion: system.BiosVersion } });
          await this.prisma.redfishAsset.upsert({
            where: { assetId: asset.id },
            create: { assetId: asset.id, powerState, lastPollAt: new Date() },
            update: { powerState, lastPollAt: new Date() },
          });
        } catch {
          // system summary is optional
        }
      } catch (err) {
        errors.push(`redfish: ${err instanceof Error ? err.message : err}`);
      }
    }

    // IPMI (UDP 623): direct, or through the DC agent's UDP relay (agent 1.2+)
    if (!protocolOk && hasIpmi && host) {
      try {
        const sensors = await this.ipmiService.getSensors(asset.id, asset.organizationId);
        readings.push(...this.fromIpmi(sensors));
        protocolOk = true;
        try {
          const power = await this.ipmiService.getPowerStatus(asset.id, asset.organizationId);
          powerState = power.status;
          await this.prisma.ipmiAsset.upsert({
            where: { assetId: asset.id },
            create: { assetId: asset.id, powerState, lastPollAt: new Date() },
            update: { powerState, lastPollAt: new Date() },
          });
        } catch {
          // power status is optional
        }
      } catch (err) {
        errors.push(`ipmi: ${err instanceof Error ? err.message : err}`);
      }
    }

    if (asset.proxmoxNodeData) {
      const n = asset.proxmoxNodeData;
      if (n.cpuUsage != null) readings.push({ metricType: 'CPU_USAGE', name: 'Node CPU', value: Math.round(n.cpuUsage * 1000) / 10, unit: '%' });
      if (n.totalMemory && n.usedMemory) {
        readings.push({ metricType: 'MEMORY_USAGE', name: 'Node memory', value: Math.round((Number(n.usedMemory) / Number(n.totalMemory)) * 1000) / 10, unit: '%' });
      }
      if (n.totalDisk && n.usedDisk) {
        readings.push({ metricType: 'DISK_USAGE', name: 'Node rootfs', value: Math.round((Number(n.usedDisk) / Number(n.totalDisk)) * 1000) / 10, unit: '%' });
      }
    }

    let reachable = protocolOk;
    if (!reachable) reachable = await this.reachable(asset, host);

    if (readings.length > 0) {
      const now = new Date();
      await this.prisma.metricReading.createMany({
        data: readings.map((r) => ({
          assetId: asset.id,
          metricType: r.metricType,
          name: r.name,
          value: r.value,
          unit: r.unit,
          status: r.status,
          timestamp: now,
          labels: {} as Prisma.InputJsonValue,
        })),
      });
    }

    const previous = asset.status;
    const faults = readings.filter((r) => r.status && CRITICAL_STATUS.test(r.status));
    // null: the sensors were not read this time, so nothing is known about faults
    const critical = readings.length ? faults.length > 0 : null;
    const next = nextStatus({ previous, reachable, critical, lastSeenAt: asset.lastSeenAt, graceMs: this.graceMs() });
    const ago = asset.lastSeenAt ? `${Math.round((Date.now() - asset.lastSeenAt.getTime()) / 60_000)} min ago` : 'never';
    const how = asset.agentId ? 'port 443 via the DC agent' : 'ping';
    const problems = errors.length ? errors.join('; ').slice(0, 300) : '';
    if (!reachable && next !== 'OFFLINE' && previous !== 'MAINTENANCE') {
      this.logger.warn(`${asset.hostname ?? host} did not answer this check (${how}, ${PROBE_ATTEMPTS} tries; last seen ${ago}); still ${next} until the next check fails too`);
    }
    // Why the status is what it is: goes with every status change into the server's event history
    const reason =
      next === 'OFFLINE'
        ? `no answer on ${how} in ${PROBE_ATTEMPTS} tries, last seen ${ago}${problems ? `; ${problems}` : ''}`
        : next === 'DEGRADED'
          ? faults.length
            ? faults.map(describeFault).join(', ')
            : `sensors not read this time (${problems || 'no readings'}); the fault from the last reading stands`
          : protocolOk
            ? `${readings.length} sensor readings, none critical`
            : `answered on ${how}${problems ? ` (sensors not read: ${problems})` : ''}`;

    const updated = await this.prisma.asset.update({
      where: { id: asset.id },
      data: {
        status: next,
        ...(reachable && { lastSeenAt: new Date() }),
      },
    });

    if (next !== previous) {
      await this.alertEngine.recordStatusChange(updated, previous, reason);
    }

    this.events.emitToOrg(asset.organizationId, 'metrics:update', { assetId: asset.id, readings: readings.length, status: next });

    try {
      await this.alertEngine.evaluateAsset(asset.id);
    } catch (err) {
      this.logger.warn(`Alert evaluation failed for ${asset.id}: ${err instanceof Error ? err.message : err}`);
    }

    // Hardware inventory (CPUs, DIMMs, drives, PSUs, firmware) changes rarely: refresh every 6 h
    if (hasRedfish && protocolOk) {
      void this.inventory.refreshIfStale(asset.id, asset.organizationId).catch(() => undefined);
    }

    // BMC login history (who tried to log in to iDRAC/iLO, from which IP) feeds attack detection
    if (hasRedfish && reachable) {
      try {
        const logs = await this.redfishService.getManagerLogEntries(asset.id, asset.organizationId);
        const added = await this.security.ingestBmcEntries(
          asset,
          logs.map((l) => ({ logServiceId: l.logServiceId, entries: l.entries as RedfishLogEntry[] })),
        );
        if (added > 0) this.logger.log(`${added} new BMC login event(s) from ${asset.hostname ?? asset.id}`);
      } catch (err) {
        errors.push(`bmc logs: ${err instanceof Error ? err.message : err}`);
      }
    }

    if (errors.length > 0) {
      this.logger.debug(`Collect ${asset.hostname ?? asset.id}: ${errors.join(' | ')}`);
    }

    return { assetId: asset.id, readings: readings.length, reachable, status: next, powerState, errors };
  }

  private fromRedfish(s: RedfishSensorPayload): Reading[] {
    const out: Reading[] = [];
    for (const t of s.temperatures ?? []) {
      if (typeof t.ReadingCelsius !== 'number') continue;
      out.push({ metricType: classifyTemp(t.Name ?? ''), name: t.Name ?? 'Temperature', value: t.ReadingCelsius, unit: '°C', status: t.Status?.Health });
    }
    for (const f of s.fans ?? []) {
      if (typeof f.Reading !== 'number') continue;
      out.push({ metricType: 'FAN_SPEED', name: f.Name ?? 'Fan', value: f.Reading, unit: f.ReadingUnits ?? 'RPM', status: f.Status?.Health });
    }
    for (const v of s.voltages ?? []) {
      if (typeof v.ReadingVolts !== 'number') continue;
      out.push({ metricType: classifyVoltage(v.Name ?? ''), name: v.Name ?? 'Voltage', value: v.ReadingVolts, unit: 'V', status: v.Status?.Health });
    }
    for (const p of s.powerControl ?? []) {
      // A BMC without a power meter (Giga Computing R113/MC62, ASRockRack ROMED8: no PMBus link to the
      // PSUs) reports PowerConsumedWatts 0 with PowerCapacityWatts 65535; a running server never draws 0 W
      if (typeof p.PowerConsumedWatts !== 'number' || p.PowerConsumedWatts <= 0) continue;
      out.push({ metricType: 'POWER_USAGE', name: p.Name ?? 'Power', value: p.PowerConsumedWatts, unit: 'W' });
    }
    return out;
  }

  private fromIpmi(sensors: Array<{ name: string; value: string; unit: string; status: string }>): Reading[] {
    const out: Reading[] = [];
    for (const s of sensors) {
      const num = parseFloat(s.value);
      if (isNaN(num)) continue;
      const n = s.name.toLowerCase();
      const raw = `${s.value} ${s.unit}`.toLowerCase();
      let metricType: MetricType | null = null;
      let unit = s.unit;
      if (raw.includes('degrees') || n.includes('temp')) { metricType = classifyTemp(s.name); unit = '°C'; }
      else if (raw.includes('rpm') || n.includes('fan')) { metricType = 'FAN_SPEED'; unit = 'RPM'; }
      else if (raw.includes('volts') || n.includes('volt') || /\d+v\b/.test(n)) { metricType = classifyVoltage(s.name); unit = 'V'; }
      else if (raw.includes('watts') || n.includes('power') || n.includes('pwr')) { metricType = 'POWER_USAGE'; unit = 'W'; }
      if (!metricType) continue;
      out.push({ metricType, name: s.name, value: num, unit, status: s.status });
    }
    return out;
  }
}
