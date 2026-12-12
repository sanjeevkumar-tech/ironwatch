import { BadGatewayException, Injectable, NotFoundException, InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { bmcHostOf } from '../../common/utils/bmc-host';
import axios, { AxiosError, AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import * as http from 'http';
import * as https from 'https';
import { AssetsService } from '../assets/assets.service';
import { CredentialsService } from '../assets/credentials.service';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { BmcBreaker, UNREACHABLE } from './bmc-breaker';
import { assertDirectBmcAllowed } from '../../common/utils/network-policy';
import { bmcLookup, pinToBmc, verifyTls } from '../../common/utils/bmc-http';

export type RedfishPowerAction = 'On' | 'ForceOff' | 'GracefulShutdown' | 'ForceRestart' | 'GracefulRestart';

/**
 * Plain-language reason for a connection that never got an HTTP answer. The original error text stays at
 * the end so callers (and bmcHttpError) still see the code.
 */
export function networkHint(code: string | undefined, message: string): string | null {
  const target = message.match(/(\d{1,3}(?:\.\d{1,3}){3}|[\w.-]+):(\d+)/);
  const where = target ? `${target[1]} port ${target[2]}` : 'the BMC address';
  const tail = ` (${message})`;
  const c = code ?? message.match(/\b(E[A-Z]+)\b/)?.[1];
  if (c === 'ECONNREFUSED') {
    return `Nothing at ${where} accepts Redfish connections: the IPMI/BMC Address is probably wrong (a router or another machine), or HTTPS is turned off on the BMC. Check the address on the Overview tab${tail}`;
  }
  if (c === 'ETIMEDOUT' || c === 'ECONNABORTED' || c === 'EHOSTUNREACH' || c === 'ENETUNREACH') {
    return `No answer from ${where}: the BMC is powered off or unplugged, the address is wrong, or it is on a private network that IronWatch cannot reach directly (choose its DC agent under "Reached via")${tail}`;
  }
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') {
    return `The BMC host name could not be resolved. Enter the BMC's IP address instead${tail}`;
  }
  return null;
}

/** The part of a request URL below /redfish/v1 ("/UpdateService/FirmwareInventory"), without query. */
function redfishPath(baseURL?: string, url?: string): string | null {
  const full = `${baseURL ?? ''}${url ?? ''}`.split('?')[0];
  const k = full.indexOf('/redfish/v1');
  if (k < 0) return null;
  const rest = full.slice(k + '/redfish/v1'.length);
  return rest.startsWith('/') ? rest : `/${rest}`;
}

export function describeAxiosError(err: unknown, fallback: string): { status?: number; message: string } {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const data = err.response?.data as
      | { error?: { message?: string; '@Message.ExtendedInfo'?: Array<{ Message?: string; MessageId?: string }> } }
      | undefined;
    // Redfish puts the useful text in @Message.ExtendedInfo; "See @Message.ExtendedInfo…" alone says nothing
    const extended = data?.error?.['@Message.ExtendedInfo']?.map((i) => i.Message || i.MessageId).filter(Boolean).join('; ');
    // iDRAC7/8 say "A general error has occurred. See ExtendedInfo for more information": the reason is in ExtendedInfo
    const generic = !data?.error?.message || /See (@Message\.)?ExtendedInfo/i.test(data.error.message);
    const raw = generic ? extended || data?.error?.message : data!.error!.message;
    if (status === 401) {
      return { status, message: 'The BMC rejected the username or password (HTTP 401). Check the Redfish credential under Credentials.' };
    }
    if (status === 503) {
      return {
        status,
        message:
          "The BMC's Redfish service is not available (HTTP 503). Enable Redfish in the BMC's web interface (network services) or reset the BMC, then test again.",
      };
    }
    if (status === 403) {
      return { status, message: `The BMC account is not allowed to do this (HTTP 403)${raw ? `: ${raw}` : ''}. Give it the Operator or Administrator role.` };
    }
    if (status === 404 && !data?.error) {
      // A 404 without a Redfish error body on the service root or a top-level collection: there is no
      // Redfish service at all (the web server's own 404 page). Deeper down it is a resource this BMC lacks.
      const path = redfishPath(err.config?.baseURL, err.config?.url);
      if (!path || /^\/(Systems|Chassis|Managers)?(\/[^/]+)?\/?$/.test(path)) {
        return { status, message: "The BMC answers no Redfish at /redfish/v1 (HTTP 404). Switch Redfish on in the BMC's web interface (AMI MegaRAC: Settings → Services → Redfish), or its firmware is too old for Redfish; then test again." };
      }
      return { status, message: `This BMC has no ${path} (HTTP 404): it does not offer that over Redfish.` };
    }
    if (!err.response) {
      const hint = networkHint(err.code, err.message);
      if (hint) return { message: hint };
    }
    return { status, message: raw || err.message || fallback };
  }
  return { message: err instanceof Error ? err.message : fallback };
}

/** Closest reset type the BMC offers for the asked action (old iDRAC7 firmware lacks ForceRestart, for one). */
const RESET_FALLBACKS: Record<RedfishPowerAction, string[]> = {
  On: ['On', 'PushPowerButton'],
  ForceOff: ['ForceOff', 'GracefulShutdown', 'PushPowerButton'],
  GracefulShutdown: ['GracefulShutdown', 'PushPowerButton', 'ForceOff'],
  ForceRestart: ['ForceRestart', 'PowerCycle', 'GracefulRestart'],
  GracefulRestart: ['GracefulRestart', 'ForceRestart', 'PowerCycle'],
};

export function pickResetType(action: RedfishPowerAction, allowed: string[] | undefined): string {
  if (!allowed?.length) return action;
  return RESET_FALLBACKS[action].find((t) => allowed.includes(t)) ?? action;
}

/**
 * HTTP error for a failed BMC call: the DC agent being offline is 503, a BMC or agent that cannot
 * be reached (refused, timed out, not allowed) is 502, anything else keeps the old 500.
 */
export function bmcHttpError(prefix: string, message: string) {
  const text = `${prefix}: ${message}`;
  if (/DC agent .*offline|DC agent disconnected/i.test(message)) return new ServiceUnavailableException(text);
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|socket hang up|timeout|could not reach|not in this agent|ALLOW_PORTS|ALLOW_NETWORKS|HTTP 503/i.test(message)) {
    return new BadGatewayException(text);
  }
  return new InternalServerErrorException(text);
}

@Injectable()
export class RedfishService {
  private readonly logger = new Logger(RedfishService.name);
  /** Endpoints (host:port) found to serve Redfish over plain HTTP */
  private readonly protocolByEndpoint = new Map<string, 'http' | 'https'>();
  /** Skips BMCs that are known to be unreachable for a while, so pages do not hang on timeouts */
  private readonly breaker = new BmcBreaker();

  constructor(
    private readonly assetsService: AssetsService,
    private readonly credentialsService: CredentialsService,
    private readonly tunnel: AgentTunnelService,
  ) {}

  private async buildClient(assetId: string, orgId: string, as?: { username: string; password: string }): Promise<{ client: AxiosInstance; baseUrl: string }> {
    const asset = await this.assetsService.findOne(assetId, orgId);
    const credentials = await this.credentialsService.findByAsset(assetId);
    // A VNC password is for the console only, never a Redfish login
    const cred = credentials.find((c) => c.type === 'REDFISH') || credentials.find((c) => c.type === 'IPMI') || credentials.find((c) => c.type !== 'VNC');

    if (!cred) throw new NotFoundException('No Redfish credentials found for asset');

    const host = bmcHostOf(asset); // tolerate stray spaces in saved addresses
    if (!host) throw new NotFoundException('Asset has no BMC or IP address configured');

    // Private BMCs only through their DC agent: never a direct route from this server
    if (!asset.agentId) await assertDirectBmcAllowed(host);

    const password = as ? as.password : await this.credentialsService.decryptPassword(cred.id);
    const port = cred.port || 443;
    const endpoint = `${host}:${port}`;
    // BMCs speak HTTPS, including on custom ports (e.g. 8443 behind NAT). Plain HTTP is used only for
    // port 80 or once an HTTPS handshake proved the endpoint is plain HTTP (test mocks, old boards).
    const protocol = this.protocolByEndpoint.get(endpoint) ?? (port === 80 ? 'http' : 'https');
    const baseUrl = `${protocol}://${endpoint}/redfish/v1`;
    const breakerKey = `${asset.agentId ?? 'direct'}|${endpoint}`;
    this.breaker.assertClosed(breakerKey, `BMC ${host}`);

    // Pinned to this BMC: links and redirects the BMC hands out cannot send the stored login elsewhere
    const client = pinToBmc(
      axios.create({
        baseURL: baseUrl,
        auth: { username: as ? as.username : cred.username ?? '', password },
        // Servers in a remote DC are reached through that DC's agent; TLS still ends at the BMC.
        // Direct sockets re-check the address policy when they resolve the name (DNS rebinding).
        httpsAgent: asset.agentId ? this.tunnel.httpsAgentFor(asset.agentId) : new https.Agent({ rejectUnauthorized: verifyTls('REDFISH_VERIFY_SSL'), lookup: bmcLookup }),
        httpAgent: asset.agentId ? this.tunnel.httpAgentFor(asset.agentId) : new http.Agent({ lookup: bmcLookup }),
        proxy: false,
        // iDRAC7/8 can take 20-40 s to build /Systems; shorter limits made power state and power actions fail
        timeout: 45000,
        headers: { 'Content-Type': 'application/json' },
      }),
      baseUrl,
    );

    // Remember whether the BMC answers at all (any HTTP answer counts as reachable)
    client.interceptors.response.use(
      (res) => {
        this.breaker.success(breakerKey);
        return res;
      },
      (error: AxiosError) => {
        if (error.response) this.breaker.success(breakerKey);
        else this.breaker.failure(breakerKey, describeAxiosError(error, '').message || error.message);
        throw error;
      },
    );

    // Falling back to plain HTTP sends the BMC login in clear text. Through a DC agent that last hop stays
    // inside the data center; a direct BMC on the Internet never gets the fallback (IW-AUD-024): an admin who
    // really wants plain HTTP saves the credential with port 80.
    if (protocol === 'https' && asset.agentId) {
      client.interceptors.response.use(undefined, async (error: AxiosError) => {
        const cfg = error.config as (InternalAxiosRequestConfig & { _plainHttpRetry?: boolean }) | undefined;
        const code = (error as { code?: string }).code;
        const tlsMismatch = code === 'EPROTO' || /wrong version number|packet length too long|ssl3_get_record/i.test(error.message);
        if (!cfg || cfg._plainHttpRetry || !tlsMismatch) throw error;
        this.logger.log(`${endpoint} does not speak HTTPS; using plain HTTP for Redfish`);
        this.protocolByEndpoint.set(endpoint, 'http');
        cfg._plainHttpRetry = true;
        cfg.baseURL = `http://${endpoint}/redfish/v1`;
        return client.request(cfg);
      });
    }

    return { client, baseUrl };
  }

  /**
   * A reusable GET helper bound to one BMC, for callers that read many resources in a row. Older BMCs
   * (e.g. iDRAC7 on 12G PowerEdge) take 15-40 s to build the system resource, so callers can allow longer
   * and retry once on a timeout, a dropped connection or a busy BMC (HTTP 500/502/503).
   */
  async openReader(assetId: string, orgId: string, opts: { timeoutMs?: number; retries?: number } = {}): Promise<(path: string) => Promise<Record<string, unknown>>> {
    const { client } = await this.buildClient(assetId, orgId);
    if (opts.timeoutMs) client.defaults.timeout = opts.timeoutMs;
    const retries = opts.retries ?? 0;
    return async (path: string) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return (await client.get(path.replace(/^\/redfish\/v1/, ''))).data as Record<string, unknown>;
        } catch (err) {
          const status = axios.isAxiosError(err) ? err.response?.status : undefined;
          const code = axios.isAxiosError(err) ? err.code : undefined;
          const transient = status === 500 || status === 502 || status === 503 || code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ECONNRESET';
          if (!transient || attempt >= retries) throw err;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    };
  }

  /** Client that logs in with the given account instead of the stored one (to confirm a new password). */
  async openClientAs(assetId: string, orgId: string, username: string, password: string, timeoutMs = 60_000): Promise<AxiosInstance> {
    const { client } = await this.buildClient(assetId, orgId, { username, password });
    client.defaults.timeout = timeoutMs;
    return client;
  }

  /** HTTP client bound to one BMC for writes such as account management; callers handle Axios errors. */
  async openClient(assetId: string, orgId: string, timeoutMs = 60_000): Promise<AxiosInstance> {
    const { client } = await this.buildClient(assetId, orgId);
    client.defaults.timeout = timeoutMs;
    return client;
  }

  private async redfishGet(assetId: string, orgId: string, path: string) {
    const { client } = await this.buildClient(assetId, orgId);
    try {
      const response = await client.get(path);
      return response.data;
    } catch (err) {
      const { status, message } = describeAxiosError(err, 'Redfish request failed');
      // A BMC nobody can reach is a known state (the server shows offline), not a fault for the error log
      if (UNREACHABLE.test(message)) this.logger.warn(`Redfish GET ${path} failed: ${message}`);
      else this.logger.error(`Redfish GET ${path} failed [${status ?? '-'}]: ${message}`);
      throw bmcHttpError('Redfish error', message);
    }
  }

  async getSystem(assetId: string, orgId: string) {
    const systems = await this.redfishGet(assetId, orgId, '/Systems');
    const members: { '@odata.id': string }[] = systems.Members || [];
    if (members.length === 0) return { Members: [] };

    const systemPath = members[0]['@odata.id'].replace('/redfish/v1', '');
    return this.redfishGet(assetId, orgId, systemPath);
  }

  async getChassis(assetId: string, orgId: string) {
    const chassis = await this.redfishGet(assetId, orgId, '/Chassis');
    const members: { '@odata.id': string }[] = chassis.Members || [];
    if (members.length === 0) return { Members: [] };

    const chassisPath = members[0]['@odata.id'].replace('/redfish/v1', '');
    return this.redfishGet(assetId, orgId, chassisPath);
  }

  async getManager(assetId: string, orgId: string) {
    const managers = await this.redfishGet(assetId, orgId, '/Managers');
    const members: { '@odata.id': string }[] = managers.Members || [];
    if (members.length === 0) return { Members: [] };

    const managerPath = members[0]['@odata.id'].replace('/redfish/v1', '');
    return this.redfishGet(assetId, orgId, managerPath);
  }

  /** Path of the first member of a collection, e.g. /Chassis -> /Chassis/System.Embedded.1 on Dell. */
  private async firstMemberPath(assetId: string, orgId: string, collection: string, fallback: string): Promise<string> {
    try {
      const col = await this.redfishGet(assetId, orgId, collection);
      const id = (col.Members as { '@odata.id'?: string }[] | undefined)?.[0]?.['@odata.id'];
      return id ? id.replace('/redfish/v1', '') : fallback;
    } catch {
      return fallback;
    }
  }

  async getSensors(assetId: string, orgId: string) {
    try {
      // Dell: /Chassis/System.Embedded.1, HPE/Supermicro: /Chassis/1, OpenBMC: /Chassis/chassis
      const chassisPath = await this.firstMemberPath(assetId, orgId, '/Chassis', '/Chassis/1');
      const thermal = await this.redfishGet(assetId, orgId, `${chassisPath}/Thermal`);
      const power = await this.redfishGet(assetId, orgId, `${chassisPath}/Power`);

      return {
        temperatures: thermal.Temperatures || [],
        fans: thermal.Fans || [],
        powerSupplies: power.PowerSupplies || [],
        powerControl: power.PowerControl || [],
        voltages: power.Voltages || [],
      };
    } catch {
      // Fallback: try generic chassis path
      const chassisData = await this.getChassis(assetId, orgId);
      return { raw: chassisData };
    }
  }

  /**
   * The hardware event log (SEL). Vendors file it under different log services, so the services on
   * the system and the manager are listed and the hardware log is picked by name:
   * Dell iDRAC Managers/…/Sel, HPE iLO Systems/1/IML, OpenBMC Systems/system/EventLog,
   * Supermicro Systems/1/Log1, Lenovo XCC Systems/1/PlatformLog.
   */
  async getEventLogs(assetId: string, orgId: string) {
    const systemPath = await this.firstMemberPath(assetId, orgId, '/Systems', '/Systems/1');
    const managerPath = await this.firstMemberPath(assetId, orgId, '/Managers', '/Managers/1');

    const services: string[] = [];
    for (const base of [systemPath, managerPath]) {
      try {
        const col = await this.redfishGet(assetId, orgId, `${base}/LogServices`);
        for (const m of (col.Members ?? []) as Array<{ '@odata.id'?: string }>) {
          if (m['@odata.id']) services.push(m['@odata.id'].replace('/redfish/v1', ''));
        }
      } catch {
        // this resource has no LogServices collection
      }
    }

    const id = (p: string) => p.split('/').filter(Boolean).pop() ?? '';
    const preference = [/^sel$/i, /^iml$/i, /^eventlog$/i, /^log1$/i, /^platformlog$/i, /^systemeventlog$/i, /sel|event/i];
    const ranked = preference
      .map((re) => services.find((s) => re.test(id(s))))
      .filter((s): s is string => !!s);
    // Older firmware without a LogServices listing: try the classic locations
    const candidates = [...new Set([...ranked, `${managerPath}/LogServices/Sel`, `${systemPath}/LogServices/Log1`])];

    let lastError: unknown;
    for (const svc of candidates) {
      try {
        const log = await this.redfishGet(assetId, orgId, `${svc}/Entries`);
        return log.Members || log;
      } catch (err) {
        lastError = err;
      }
    }
    // Login, network or agent problems matter more than "no such log"
    if (lastError && (!services.length || !/ResourceMissing|not found|404/i.test(lastError instanceof Error ? lastError.message : ''))) {
      throw lastError;
    }
    throw new NotFoundException(
      `This BMC offers no hardware event log over Redfish (log services found: ${services.map(id).join(', ') || 'none'})`,
    );
  }

  /**
   * Newest entries of every log service on the BMC's manager (Dell Lclog, iLO IEL, OpenBMC event
   * log, ...), where BMCs record logins with the remote IP. Discovers the manager path instead of
   * assuming /Managers/1 (Dell uses iDRAC.Embedded.1). Quiet on failure: returns what it could read.
   */
  async getManagerLogEntries(
    assetId: string,
    orgId: string,
    perService = 100,
  ): Promise<Array<{ logServiceId: string; entries: Array<Record<string, unknown>> }>> {
    const { client } = await this.buildClient(assetId, orgId);
    const get = async (path: string) => (await client.get(path)).data as { Members?: Array<Record<string, unknown>> };

    const managers = await get('/Managers');
    const first = managers.Members?.[0]?.['@odata.id'];
    if (typeof first !== 'string') return [];
    const managerPath = first.replace('/redfish/v1', '');

    let services: { Members?: Array<Record<string, unknown>> };
    try {
      services = await get(`${managerPath}/LogServices`);
    } catch {
      return [];
    }

    const out: Array<{ logServiceId: string; entries: Array<Record<string, unknown>> }> = [];
    for (const m of services.Members ?? []) {
      const odataId = m['@odata.id'];
      if (typeof odataId !== 'string') continue;
      const path = odataId.replace('/redfish/v1', '');
      const logServiceId = path.split('/').filter(Boolean).pop() ?? path;
      // Crash dumps and fault lists never contain logins and can be large
      if (/dump|crash|fault/i.test(logServiceId)) continue;
      try {
        let page: { Members?: Array<Record<string, unknown>> };
        try {
          page = await get(`${path}/Entries?$top=${perService}`);
        } catch {
          page = await get(`${path}/Entries`); // BMCs without $top support
        }
        out.push({ logServiceId, entries: (page.Members ?? []).slice(0, perService * 2) });
      } catch (err) {
        this.logger.debug(`Log service ${logServiceId} on ${assetId} unreadable: ${describeAxiosError(err, 'read failed').message}`);
      }
    }
    return out;
  }

  async powerAction(assetId: string, orgId: string, action: RedfishPowerAction) {
    // Dell: /Systems/System.Embedded.1, most others: /Systems/1, OpenBMC: /Systems/system
    const systemPath = await this.firstMemberPath(assetId, orgId, '/Systems', '/Systems/1');
    const { client } = await this.buildClient(assetId, orgId);
    try {
      // Which reset types this BMC accepts, and whether the server is already in the asked state
      const system = (await client.get(systemPath).catch(() => null))?.data as
        | { PowerState?: string; Actions?: Record<string, { target?: string; 'ResetType@Redfish.AllowableValues'?: string[] }> }
        | undefined;
      const power = system?.PowerState;
      if (action === 'On' && power === 'On') return { success: true, status: 200, message: 'The server is already powered on' };
      if ((action === 'ForceOff' || action === 'GracefulShutdown') && power === 'Off') return { success: true, status: 200, message: 'The server is already powered off' };
      const reset = system?.Actions?.['#ComputerSystem.Reset'];
      const resetType = pickResetType(action, reset?.['ResetType@Redfish.AllowableValues']);
      const target = reset?.target ? reset.target.replace(/^\/redfish\/v1/, '') : `${systemPath}/Actions/ComputerSystem.Reset`;
      if (resetType !== action) this.logger.log(`${assetId}: BMC does not offer ${action}; sending ${resetType}`);
      const response = await client.post(target, { ResetType: resetType });
      return { success: true, status: response.status, data: response.data, resetType };
    } catch (err) {
      const { message } = describeAxiosError(err, 'Redfish power action failed');
      throw bmcHttpError('Redfish power action failed', message);
    }
  }
}
