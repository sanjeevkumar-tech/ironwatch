import { BadGatewayException, BadRequestException, Injectable, NotFoundException, Logger } from '@nestjs/common';
import { bmcHostOf } from '../../common/utils/bmc-host';
import { randomUUID } from 'crypto';
import type { Duplex } from 'stream';
import { EventEmitter } from 'events';
import { PrismaService } from '../../prisma/prisma.service';
import { AssetsService } from '../assets/assets.service';
import { CredentialsService } from '../assets/credentials.service';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { safeEqual } from '../../common/utils/safe-equal';

export interface KvmSession {
  id: string;
  assetId: string;
  orgId: string;
  userId: string;
  host: string;
  port: number;
  /** DC agent that relays the VNC connection when the BMC is in a remote data center */
  agentId: string | null;
  protocol: string;
  token: string;
  status: 'ACTIVE' | 'TERMINATED' | 'EXPIRED';
  createdAt: Date;
  expiresAt: Date;
  /** Shared console link: IronWatch logs in to the BMC's VNC server with this password */
  vncPassword?: string;
  /** Hard end: the console is closed at this moment */
  stopAt?: Date;
  shareId?: string;
  /** Screen of an IronWatch browser container (the BMC's own HTML5 console), reached on the internal network */
  local?: boolean;
}

const SESSION_TTL_MINUTES = 60;
/**
 * VNC display ports (:0 to :99). A KVM session relays raw bytes, so it only goes to these ports and
 * only to a server that greets as VNC: never to SSH, a web server or any other service (IW-AUD-015).
 */
export const VNC_PORT_MIN = 5900;
export const VNC_PORT_MAX = 5999;

@Injectable()
export class KvmService {
  private readonly logger = new Logger(KvmService.name);
  // In-memory session store (use Redis in production)
  private readonly sessions = new Map<string, KvmSession>();
  private readonly vncChecks = new Map<string, { at: number; result: { vnc: boolean; web: boolean; checked: boolean } }>();
  /** 'terminate' (sessionId, reason): the WebSocket proxy closes that console */
  readonly events = new EventEmitter();

  constructor(
    private readonly prisma: PrismaService,
    private readonly assetsService: AssetsService,
    private readonly credentialsService: CredentialsService,
    private readonly tunnel: AgentTunnelService,
  ) {}

  async createSession(
    assetId: string,
    orgId: string,
    userId: string,
    options: { port?: number; vncPassword?: string; stopAt?: Date; shareId?: string } = {},
  ): Promise<KvmSession> {
    const asset = await this.assetsService.findOne(assetId, orgId);

    const host = bmcHostOf(asset); // tolerate stray spaces in saved addresses
    if (!host) throw new NotFoundException('Asset has no BMC or IP address configured for KVM');

    const port = options.port ?? VNC_PORT_MIN;
    if (!Number.isInteger(port) || port < VNC_PORT_MIN || port > VNC_PORT_MAX) {
      throw new BadRequestException(`The KVM console connects only to VNC ports ${VNC_PORT_MIN}-${VNC_PORT_MAX}`);
    }

    // Fail fast with a readable reason instead of letting the browser's VNC client time out
    const agentId = asset.agentId ?? null;
    if (agentId && !this.tunnel.isOnline(agentId)) {
      throw new BadGatewayException('The DC agent for this server is offline. Start the agent in that data center, then try again.');
    }
    if (!(await this.tunnel.probe(agentId, host, port, 4000))) {
      // The BMC itself answers, only its VNC port is shut: it keeps its console inside its own web page
      if (port === 5900 && (await this.tunnel.probe(agentId, host, 443, 4000))) {
        throw new BadGatewayException(
          `${host} answers, but it has no VNC console on port 5900 (common on Gigabyte / AMI, HPE and Lenovo BMCs). Open the Console on the server's page instead: it uses the BMC's own HTML5 viewer.`,
        );
      }
      throw new BadGatewayException(
        agentId
          ? `The DC agent cannot reach ${host}:${port}. Check the BMC IP, that its VNC/KVM service is on port ${port}, and that ${host} is inside the agent's allowed networks.`
          : `Cannot reach ${host}:${port} from the Webyne IronWatch server. Check the BMC IP and that its VNC/KVM service is on port ${port}. For a BMC on a private DC network, add a DC agent and set "Reached via" on the server.`,
      );
    }
    // The port is open, but some BMCs (Supermicro) run their own encrypted console there, not VNC
    // ...and any other port must greet as VNC too, or nothing is relayed to it
    if (!(await this.speaksVnc(agentId, host, port))) {
      if (port !== 5900) throw new BadGatewayException(`${host}:${port} does not answer as a VNC server, so IronWatch does not connect the console to it.`);
      // Remember it at once, so the KVM tab stops offering the VNC console for this server
      this.vncChecks.set(assetId, { at: Date.now(), result: { vnc: false, web: true, checked: true } });
      throw new BadGatewayException(`${host}:${port} is the BMC's own encrypted console, not VNC (Supermicro and some others). Open the Console on the server's page instead: it uses the BMC's own viewer.`);
    }

    const sessionId = randomUUID();
    const token = randomUUID();
    const now = new Date();
    const expiresAt = options.stopAt ?? new Date(now.getTime() + SESSION_TTL_MINUTES * 60 * 1000);

    const session: KvmSession = {
      id: sessionId,
      assetId,
      orgId,
      userId,
      host,
      port,
      agentId,
      protocol: 'vnc',
      token,
      status: 'ACTIVE',
      createdAt: now,
      expiresAt,
      vncPassword: options.vncPassword,
      stopAt: options.stopAt,
      shareId: options.shareId,
    };

    this.sessions.set(sessionId, session);

    this.logger.log(`KVM session created: ${sessionId} for asset ${assetId} by user ${userId}`);

    void this.prisma.eventLog.create({
      data: { assetId, source: 'SYSTEM', severity: 'INFO', message: `KVM session opened by user ${userId}`, details: { sessionId } },
    }).catch((err: unknown) => this.logger.warn(`Failed to log KVM session: ${err instanceof Error ? err.message : err}`));

    return session;
  }

  /** Whether this server's BMC offers VNC (IronWatch's console) or only its own web console. Kept 10 minutes. */
  async vncCheck(assetId: string, orgId: string) {
    const hit = this.vncChecks.get(assetId);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.result;
    const asset = await this.assetsService.findOne(assetId, orgId);
    const host = bmcHostOf(asset);
    if (!host) return { vnc: false, web: false, checked: false };
    const agentId = asset.agentId ?? null;
    if (agentId && !this.tunnel.isOnline(agentId)) return { vnc: false, web: false, checked: false };
    const [open5900, web] = await Promise.all([5900, 443].map((port) => this.tunnel.probe(agentId, host, port, 4000).catch(() => false)));
    // An open port is not enough: Supermicro answers on 5900 with its own TLS console
    const vnc = open5900 && (await this.speaksVnc(agentId, host, 5900));
    const result = { vnc, web, checked: true };
    this.vncChecks.set(assetId, { at: Date.now(), result });
    return result;
  }

  /** True when the port greets with "RFB …" (a real VNC server); a TLS or silent service is not VNC. */
  isVnc(agentId: string | null, host: string, port: number) {
    return this.speaksVnc(agentId, host, port);
  }

  private async speaksVnc(agentId: string | null, host: string, port: number): Promise<boolean> {
    let stream: Duplex | undefined;
    try {
      stream = await this.tunnel.connect(agentId, host, port);
      const s = stream;
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        s.once('data', (b: Buffer) => {
          clearTimeout(timer);
          resolve(b.subarray(0, 4).toString('latin1') === 'RFB ');
        });
        s.once('error', () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
    } catch {
      return false;
    } finally {
      stream?.destroy();
    }
  }

  /** A console onto one of IronWatch's own browser containers (no BMC check: the container is local). */
  createLocalSession(input: { assetId: string; orgId: string; userId: string; host: string; port: number; stopAt: Date; shareId?: string }): KvmSession {
    const session: KvmSession = {
      id: randomUUID(),
      assetId: input.assetId,
      orgId: input.orgId,
      userId: input.userId,
      host: input.host,
      port: input.port,
      agentId: null,
      protocol: 'browser',
      token: randomUUID(),
      status: 'ACTIVE',
      createdAt: new Date(),
      expiresAt: input.stopAt,
      stopAt: input.stopAt,
      shareId: input.shareId,
      local: true,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  getSession(sessionId: string): KvmSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new NotFoundException('KVM session not found');

    if (session.status !== 'ACTIVE' || session.expiresAt < new Date()) {
      this.sessions.delete(sessionId);
      throw new NotFoundException('KVM session expired or terminated');
    }

    return session;
  }

  async terminateSession(sessionId: string): Promise<{ success: boolean }> {
    const session = this.sessions.get(sessionId);

    if (session) {
      session.status = 'TERMINATED';
      this.sessions.delete(sessionId);
    }
    this.events.emit('terminate', sessionId, 'Ended');

    this.logger.log(`KVM session terminated: ${sessionId}`);
    return { success: true };
  }

  /** Closes every open console of a shared link (revoked or expired). */
  endShare(shareId: string, reason: string) {
    for (const [id, s] of this.sessions) {
      if (s.shareId !== shareId) continue;
      s.status = 'TERMINATED';
      this.sessions.delete(id);
      this.events.emit('terminate', id, reason);
    }
  }

  async getSessions(orgId: string): Promise<KvmSession[]> {
    const activeSessions: KvmSession[] = [];
    const now = new Date();

    for (const session of this.sessions.values()) {
      if (session.orgId === orgId && session.status === 'ACTIVE' && session.expiresAt > now) {
        activeSessions.push(session);
      }
    }

    return activeSessions;
  }

  validateToken(sessionId: string, token: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    return safeEqual(session.token, token) && session.status === 'ACTIVE' && session.expiresAt > new Date();
  }
}
