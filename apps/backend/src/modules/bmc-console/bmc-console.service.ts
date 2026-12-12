import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { bmcHostOf } from '../../common/utils/bmc-host';
import { randomBytes } from 'crypto';
import * as https from 'https';
import { AssetsService } from '../assets/assets.service';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { AuditService } from '../audit/audit.service';
import { assertDirectBmcAllowed } from '../../common/utils/network-policy';
import { bmcLookup, verifyTls } from '../../common/utils/bmc-http';
import { PrismaService } from '../../prisma/prisma.service';
import { FEATURE_DEFAULTS } from '../organizations/organizations.service';

/** A session ends after this long without a request, or after MAX_MS in total. */
const IDLE_MS = 30 * 60_000;
const MAX_MS = 8 * 60 * 60_000;
/** The one-time link from IronWatch to the console port must be used this fast. */
const TICKET_MS = 60_000;

export interface ConsoleSession {
  id: string;
  assetId: string;
  assetName: string;
  orgId: string;
  userId: string;
  ipAddress?: string;
  host: string;
  port: number;
  agentId: string | null;
  agentName?: string;
  createdAt: number;
  lastUsedAt: number;
  requests: number;
  /** Pooled HTTPS connections to the BMC (through the DC agent when there is one) */
  agent: https.Agent;
}

/**
 * The BMC's own web interface (iLO, iDRAC, XClarity, OpenBMC) opened through IronWatch:
 * a logged-in user asks for a console session, gets a one-time link to the console port,
 * and every request of that browser tab is relayed to the BMC through its DC agent.
 */
@Injectable()
export class BmcConsoleService implements OnModuleDestroy {
  private readonly logger = new Logger(BmcConsoleService.name);
  private readonly sessions = new Map<string, ConsoleSession>();
  private readonly tickets = new Map<string, { sessionId: string; expiresAt: number }>();
  private readonly sweeper = setInterval(() => this.sweep(), 60_000);

  constructor(
    private readonly assets: AssetsService,
    private readonly tunnel: AgentTunnelService,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {
    this.sweeper.unref?.();
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
    for (const s of this.sessions.values()) s.agent.destroy();
  }

  /** Public address of the console port: BMC_CONSOLE_PUBLIC_URL, or this host on BMC_CONSOLE_PUBLIC_PORT. */
  consoleBaseUrl(requestHost: string, protocol: string): string {
    const configured = process.env.BMC_CONSOLE_PUBLIC_URL?.trim();
    if (configured) return configured.replace(/\/+$/, '');
    const port = process.env.BMC_CONSOLE_PUBLIC_PORT || '9443';
    const host = requestHost.includes(':') && !requestHost.startsWith('[') ? requestHost.split(':')[0] : requestHost;
    return `${protocol === 'http' ? 'http' : 'https'}://${host}:${port}`;
  }

  async open(assetId: string, orgId: string, userId: string, ipAddress?: string) {
    // Off unless the organization switched it on (Settings → Features): KVM stays the way in
    const org = await this.prisma.organization.findUnique({ where: { id: orgId }, select: { settings: true } });
    const features = ((org?.settings as { features?: Record<string, boolean> } | null)?.features ?? {}) as Record<string, boolean>;
    if (!(features.bmcWebConsole ?? FEATURE_DEFAULTS.bmcWebConsole)) {
      throw new ForbiddenException('The BMC web console is turned off for this organization. Use the KVM console, or switch it on under Settings → Features.');
    }
    const asset = await this.assets.findOne(assetId, orgId);
    const host = bmcHostOf(asset);
    if (!host) throw new BadRequestException('This server has no BMC address');

    let agent: https.Agent;
    if (asset.agentId) {
      if (!this.tunnel.isOnline(asset.agentId)) {
        throw new ServiceUnavailableException('The DC agent for this server is offline. Start the agent in that data center, then try again.');
      }
      agent = this.tunnel.httpsAgentFor(asset.agentId, { keepAlive: true, maxSockets: 12 });
    } else {
      await assertDirectBmcAllowed(host);
      agent = new https.Agent({ rejectUnauthorized: verifyTls('REDFISH_VERIFY_SSL'), keepAlive: true, maxSockets: 12, lookup: bmcLookup });
    }

    const now = Date.now();
    const session: ConsoleSession = {
      id: randomBytes(32).toString('base64url'),
      assetId,
      assetName: asset.hostname ?? host,
      orgId,
      userId,
      ipAddress,
      host,
      port: 443,
      agentId: asset.agentId ?? null,
      agentName: (asset as { agent?: { name?: string } | null }).agent?.name,
      createdAt: now,
      lastUsedAt: now,
      requests: 0,
      agent,
    };
    this.sessions.set(session.id, session);
    const ticket = randomBytes(32).toString('base64url');
    this.tickets.set(ticket, { sessionId: session.id, expiresAt: now + TICKET_MS });

    void this.audit.log({
      userId,
      orgId,
      action: 'BMC_CONSOLE_OPEN',
      resource: 'asset',
      resourceId: assetId,
      ipAddress,
      metadata: { server: session.assetName, bmc: host, path: session.agentId ? `via DC agent "${session.agentName ?? session.agentId}"` : 'direct' },
    });
    this.logger.log(`BMC web console opened for ${session.assetName} (${host}) by user ${userId}`);
    return { ticket, sessionId: session.id, expiresAt: new Date(now + MAX_MS).toISOString() };
  }

  /** Exchanges a one-time ticket for the session (the console port then sets its own cookie). */
  redeem(ticket: string): ConsoleSession | null {
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!t || t.expiresAt < Date.now()) return null;
    return this.get(t.sessionId);
  }

  /** The live session for a cookie value, refreshing its idle timer; null when expired. */
  get(sessionId: string | undefined): ConsoleSession | null {
    if (!sessionId) return null;
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const now = Date.now();
    if (now - s.lastUsedAt > IDLE_MS || now - s.createdAt > MAX_MS) {
      this.close(s.id, 'expired');
      return null;
    }
    s.lastUsedAt = now;
    s.requests++;
    return s;
  }

  close(sessionId: string, reason: string, byUserId?: string) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    this.sessions.delete(sessionId);
    s.agent.destroy();
    void this.audit.log({
      userId: byUserId ?? s.userId,
      orgId: s.orgId,
      action: 'BMC_CONSOLE_CLOSE',
      resource: 'asset',
      resourceId: s.assetId,
      metadata: { server: s.assetName, reason, requests: s.requests, durationSec: Math.round((Date.now() - s.createdAt) / 1000) },
    });
    return true;
  }

  /** Ends a session on request of a user of the same organization. */
  closeForUser(sessionId: string, orgId: string, userId: string) {
    const s = this.sessions.get(sessionId);
    if (!s || s.orgId !== orgId) throw new NotFoundException('Console session not found');
    this.close(sessionId, 'closed by user', userId);
    return { closed: true };
  }

  private sweep() {
    const now = Date.now();
    for (const [t, v] of this.tickets) if (v.expiresAt < now) this.tickets.delete(t);
    for (const s of [...this.sessions.values()]) {
      if (now - s.lastUsedAt > IDLE_MS) this.close(s.id, 'idle timeout');
      else if (now - s.createdAt > MAX_MS) this.close(s.id, 'maximum duration reached');
    }
  }
}
