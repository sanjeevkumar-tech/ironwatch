import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { AlertSeverity, Prisma, SecurityEventType, SecuritySource } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { IpIntelService } from './ip-intel.service';
import { parseBmcLogEntry, RedfishLogEntry } from './bmc-log-parser';
import { isLoopback, isPrivateIp, normalizeIp } from '../../common/utils/ip.util';

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

/** Detection thresholds; each can be tuned with an environment variable. */
export const SECURITY_RULES = {
  bruteForceAttempts: num('SECURITY_BRUTE_FORCE_ATTEMPTS', 5),
  bruteForceWindowMin: num('SECURITY_BRUTE_FORCE_WINDOW_MIN', 10),
  sprayUsernames: num('SECURITY_SPRAY_USERNAMES', 3),
  distributedIps: num('SECURITY_DISTRIBUTED_IPS', 5),
  distributedWindowMin: num('SECURITY_DISTRIBUTED_WINDOW_MIN', 30),
  scanErrors: num('SECURITY_SCAN_ERRORS', 40),
  scanWindowSec: num('SECURITY_SCAN_WINDOW_SEC', 60),
  bmcBruteForceAttempts: num('SECURITY_BMC_BRUTE_FORCE_ATTEMPTS', 5),
  bmcWindowMin: num('SECURITY_BMC_WINDOW_MIN', 60),
  loginBlockMin: num('SECURITY_LOGIN_BLOCK_MIN', 60),
  scanBlockMin: num('SECURITY_SCAN_BLOCK_MIN', 30),
  autoBlock: process.env.SECURITY_AUTO_BLOCK !== 'false',
};

/** Event types that are attacks or attack attempts (not bookkeeping). */
export const ATTACK_TYPES: SecurityEventType[] = [
  'LOGIN_FAILED',
  'LOGIN_LOCKED',
  'BRUTE_FORCE',
  'PASSWORD_SPRAY',
  'DISTRIBUTED_ATTACK',
  'API_SCAN',
  'BLOCKED_REQUEST',
  'BMC_LOGIN_FAILED',
  'BMC_BRUTE_FORCE',
  'BMC_SUSPICIOUS_LOGIN',
];

export const INCIDENT_TYPES: SecurityEventType[] = [
  'BRUTE_FORCE',
  'PASSWORD_SPRAY',
  'DISTRIBUTED_ATTACK',
  'API_SCAN',
  'BMC_BRUTE_FORCE',
  'BMC_SUSPICIOUS_LOGIN',
];

export interface SecurityScope {
  orgId: string;
  isSuperAdmin: boolean;
}

interface IncidentInput {
  type: SecurityEventType;
  severity: AlertSeverity;
  message: string;
  ip?: string | null;
  target?: string | null;
  orgId?: string | null;
  assetId?: string | null;
  assetHostname?: string | null;
  /** Minutes to block the source IP for (IronWatch-level attacks only) */
  blockMinutes?: number;
  /** Do not raise the same incident for the same ip/target again within this many minutes */
  dedupMinutes: number;
  metadata?: Prisma.InputJsonValue;
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

@Injectable()
export class SecurityService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SecurityService.name);
  private blocked = new Map<string, Date | null>();
  private refreshTimer?: NodeJS.Timeout;
  private httpErrors = new Map<string, number[]>();
  private lastBlockedNote = new Map<string, number>();
  private readonly allowlist = (process.env.SECURITY_ALLOWLIST ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  /** Trusted IPs added on the Security page (refreshed with the blocklist) */
  private trusted: string[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly intel: IpIntelService,
  ) {}

  async onModuleInit() {
    await this.refreshBlocklist().catch((e) => this.logger.warn(`Blocklist load failed: ${e instanceof Error ? e.message : e}`));
    this.refreshTimer = setInterval(() => void this.refreshBlocklist().catch(() => undefined), 30_000);
    this.refreshTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  // ── Blocking ───────────────────────────────────────────────────────────────

  private async refreshBlocklist() {
    const rows = await this.prisma.blockedIp.findMany({
      where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { ip: true, expiresAt: true },
    });
    this.blocked = new Map(rows.map((r) => [r.ip, r.expiresAt]));
    this.trusted = (await this.prisma.trustedIp.findMany({ select: { cidr: true } })).map((t) => t.cidr);
  }

  isBlocked(ip: string | null | undefined): boolean {
    const n = normalizeIp(ip);
    if (!n || !this.blocked.has(n)) return false;
    const until = this.blocked.get(n);
    if (until && until.getTime() <= Date.now()) {
      this.blocked.delete(n);
      return false;
    }
    return true;
  }

  /** Loopback, SECURITY_ALLOWLIST and trusted addresses (Security page) are never blocked automatically. */
  isAllowlisted(ip: string): boolean {
    if (isLoopback(ip)) return true;
    return [...this.allowlist, ...this.trusted].some((entry) => ipInRange(ip, entry));
  }

  // ── Trusted IPs ────────────────────────────────────────────────────────────

  listTrusted() {
    return this.prisma.trustedIp.findMany({ orderBy: { createdAt: 'desc' } });
  }

  /** Trusts an IP or IPv4 range and lifts any block on addresses inside it. */
  async addTrusted(cidrRaw: string, note: string | undefined, userId?: string) {
    const cidr = normalizeCidr(cidrRaw);
    if (!cidr) throw new BadRequestException('Enter an IP address (e.g. 157.20.211.248) or an IPv4 range (e.g. 157.20.211.0/24)');
    const row = await this.prisma.trustedIp.upsert({ where: { cidr }, create: { cidr, note: note?.slice(0, 200), createdById: userId }, update: { note: note?.slice(0, 200) } });
    this.trusted = [...new Set([...this.trusted, cidr])];
    for (const ip of [...this.blocked.keys()]) if (ipInRange(ip, cidr)) await this.unblockIp(ip).catch(() => undefined);
    return row;
  }

  async removeTrusted(id: string) {
    const row = await this.prisma.trustedIp.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Not in the trusted list');
    await this.prisma.trustedIp.delete({ where: { id } });
    this.trusted = this.trusted.filter((c) => c !== row.cidr);
    return { removed: row.cidr };
  }

  /** When a blocked address may use IronWatch again (null = until unblocked by hand). */
  blockedUntil(ip: string | null | undefined): Date | null {
    const n = normalizeIp(ip);
    return n ? this.blocked.get(n) ?? null : null;
  }

  async blockIp(ipRaw: string, reason: string, minutes: number | null, origin: 'auto' | 'manual', userId?: string) {
    const ip = normalizeIp(ipRaw);
    if (!ip) throw new BadRequestException('Not a valid IP address');
    if (isLoopback(ip)) throw new BadRequestException('Refusing to block the local machine');
    const expiresAt = minutes ? new Date(Date.now() + minutes * 60_000) : null;
    const row = await this.prisma.blockedIp.upsert({
      where: { ip },
      create: { ip, reason, origin, expiresAt, createdById: userId },
      update: { reason, origin, expiresAt, createdById: userId },
    });
    this.blocked.set(ip, expiresAt);
    await this.prisma.securityEvent.create({
      data: {
        source: 'IRONWATCH',
        type: 'IP_BLOCKED',
        severity: 'WARNING',
        sourceIp: ip,
        message: `${ip} blocked ${expiresAt ? `until ${expiresAt.toISOString()}` : 'until unblocked'}: ${reason}`,
        metadata: { origin, minutes },
      },
    });
    void this.intel.lookup(ip);
    return row;
  }

  async unblockIp(ipRaw: string) {
    const ip = normalizeIp(ipRaw);
    if (!ip) throw new BadRequestException('Not a valid IP address');
    const existing = await this.prisma.blockedIp.findUnique({ where: { ip } });
    if (!existing) throw new NotFoundException('This IP is not blocked');
    await this.prisma.blockedIp.delete({ where: { ip } });
    this.blocked.delete(ip);
    await this.prisma.securityEvent.create({
      data: { source: 'IRONWATCH', type: 'IP_UNBLOCKED', severity: 'INFO', sourceIp: ip, message: `${ip} unblocked` },
    });
    return { message: `${ip} unblocked` };
  }

  listBlocked() {
    return this.prisma.blockedIp.findMany({
      where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Express middleware: rejects blocked IPs and watches for scanners
   * (bursts of 401/403/404 responses from one address).
   */
  httpMiddleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      const ip = normalizeIp(req.ip);
      if (ip && this.isBlocked(ip)) {
        this.noteBlockedRequest(ip, req.originalUrl);
        res.status(403).json({
          success: false,
          statusCode: 403,
          message: 'Your IP address is blocked by IronWatch security. Contact your administrator.',
          ip,
          blockedUntil: this.blockedUntil(ip),
        });
        return;
      }
      if (ip) {
        res.on('finish', () => {
          if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404) {
            this.trackHttpError(ip, res.statusCode, req.originalUrl, req.headers['user-agent']);
          }
        });
      }
      next();
    };
  }

  private noteBlockedRequest(ip: string, path: string) {
    const last = this.lastBlockedNote.get(ip) ?? 0;
    if (Date.now() - last < 10 * 60_000) return; // one note per IP per 10 minutes
    this.lastBlockedNote.set(ip, Date.now());
    void this.prisma.blockedIp.update({ where: { ip }, data: { hits: { increment: 1 } } }).catch(() => undefined);
    void this.prisma.securityEvent
      .create({
        data: { source: 'IRONWATCH', type: 'BLOCKED_REQUEST', severity: 'INFO', sourceIp: ip, target: path.slice(0, 200), message: `Request from blocked IP ${ip} refused` },
      })
      .catch(() => undefined);
  }

  trackHttpError(ip: string, status: number, path: string, userAgent?: string) {
    const now = Date.now();
    const windowMs = SECURITY_RULES.scanWindowSec * 1000;
    const hits = (this.httpErrors.get(ip) ?? []).filter((t) => now - t < windowMs);
    hits.push(now);
    this.httpErrors.set(ip, hits);
    if (this.httpErrors.size > 5000) this.httpErrors.clear(); // bounded memory under a flood
    if (hits.length < SECURITY_RULES.scanErrors) return;
    this.httpErrors.delete(ip);
    void this.raiseScanIncident(ip, hits.length, status, path, userAgent).catch((e) =>
      this.logger.warn(`API scan incident failed: ${e instanceof Error ? e.message : e}`),
    );
  }

  /**
   * A burst of rejected requests. From an address the team signs in from (a page polling with an
   * expired session, a broken bookmark), it is reported but the address is not blocked: blocking
   * it would lock everyone behind that NAT out, the sign-in page included (IW-AUD-047).
   */
  private async raiseScanIncident(ip: string, count: number, status: number, path: string, userAgent?: string) {
    const known = await this.knownAddress(ip);
    await this.raiseIncident({
      type: 'API_SCAN',
      severity: 'WARNING',
      ip,
      target: path.slice(0, 200),
      message: `${count} rejected requests (401/403/404) from ${ip}${known ? ', an address your team signs in from,' : ''} within ${SECURITY_RULES.scanWindowSec}s; last: ${status} ${path.slice(0, 120)}${known ? '. The address is not blocked.' : ''}`,
      blockMinutes: known ? undefined : SECURITY_RULES.scanBlockMin,
      dedupMinutes: SECURITY_RULES.scanBlockMin,
      metadata: { userAgent: userAgent?.slice(0, 200) ?? null, knownAddress: known },
    });
  }

  // ── IronWatch login attempts ───────────────────────────────────────────────

  async recordLoginFailure(input: { identifier: string; ip?: string | null; userAgent?: string; reason: 'unknown_user' | 'bad_password' | 'bad_mfa' | 'locked' }) {
    const ip = normalizeIp(input.ip);
    const target = (input.identifier || '(empty)').slice(0, 120);
    await this.prisma.securityEvent.create({
      data: {
        source: 'IRONWATCH',
        type: input.reason === 'locked' ? 'LOGIN_LOCKED' : 'LOGIN_FAILED',
        severity: input.reason === 'locked' ? 'WARNING' : 'INFO',
        sourceIp: ip,
        target,
        userAgent: input.userAgent?.slice(0, 300),
        message:
          input.reason === 'unknown_user'
            ? `Login with unknown account "${target}"${ip ? ` from ${ip}` : ''}`
            : input.reason === 'locked'
              ? `Login to locked account "${target}"${ip ? ` from ${ip}` : ''}`
              : input.reason === 'bad_mfa'
                ? `Wrong 2-step code for "${target}"${ip ? ` from ${ip}` : ''}`
                : `Wrong password for "${target}"${ip ? ` from ${ip}` : ''}`,
        metadata: { reason: input.reason },
      },
    });
    if (ip && !isPrivateIp(ip)) void this.intel.lookup(ip);
    await this.detectLoginAttacks(ip, target);
  }

  /** An address someone signed in from successfully in the last 30 days (the office, a home connection). */
  private async knownAddress(ip: string) {
    try {
      return (await this.prisma.session.count({ where: { ipAddress: ip, lastSeenAt: { gte: minutesAgo(30 * 24 * 60) } } })) > 0;
    } catch {
      return false;
    }
  }

  /**
   * Someone is signed in from this address right now (a live session refreshed in the last hour).
   * Blocking it automatically would throw them out with the attacker, so it only alerts (IW-AUD-047).
   */
  private async addressInUse(ip: string) {
    try {
      const now = new Date();
      return (
        (await this.prisma.session.count({
          where: { ipAddress: ip, isActive: true, expiresAt: { gt: now }, lastSeenAt: { gte: minutesAgo(60) } },
        })) > 0
      );
    } catch {
      return false;
    }
  }

  /**
   * The accounts behind the names typed at sign-in: "admin", "Admin" and admin@webyne.com are one
   * account when they belong to the same user. Names that match nobody count once each (lower case).
   */
  private async distinctAccounts(targets: string[]): Promise<Map<string, string>> {
    const names = [...new Set(targets.map((t) => t.trim().toLowerCase()).filter(Boolean))];
    const byName = new Map<string, string>();
    if (names.length > 1) {
      try {
        const users = await this.prisma.user.findMany({
          where: { OR: [{ email: { in: names, mode: 'insensitive' } }, { username: { in: names, mode: 'insensitive' } }] },
          select: { id: true, email: true, username: true },
        });
        for (const u of users) {
          if (u.email) byName.set(u.email.toLowerCase(), `user:${u.id}`);
          if (u.username) byName.set(u.username.toLowerCase(), `user:${u.id}`);
        }
      } catch {
        // Without the lookup every name counts on its own, as before
      }
    }
    // account → the first name typed for it (what the incident message shows)
    const accounts = new Map<string, string>();
    for (const n of names) if (!accounts.has(byName.get(n) ?? n)) accounts.set(byName.get(n) ?? n, n);
    return accounts;
  }

  private async detectLoginAttacks(ip: string | null, target: string) {
    const failTypes: SecurityEventType[] = ['LOGIN_FAILED', 'LOGIN_LOCKED'];
    if (ip) {
      const since = minutesAgo(SECURITY_RULES.bruteForceWindowMin);
      const recent = await this.prisma.securityEvent.findMany({
        where: { sourceIp: ip, type: { in: failTypes }, occurredAt: { gte: since } },
        select: { target: true },
      });
      const accounts = await this.distinctAccounts(recent.map((r) => r.target ?? ''));
      const spray = accounts.size >= SECURITY_RULES.sprayUsernames;
      if (
        spray &&
        accounts.size < SECURITY_RULES.sprayUsernames * 3 &&
        recent.length < SECURITY_RULES.bruteForceAttempts * 3 &&
        (await this.knownAddress(ip))
      ) {
        // The office trying "admin", "Admin" and the e-mail of a colleague: worth a look, not a reason
        // to lock everyone behind that address out. Many more accounts from it still block below.
        await this.raiseIncident({
          type: 'PASSWORD_SPRAY',
          severity: 'WARNING',
          ip,
          message: `${ip}, an address your team signs in from, tried ${accounts.size} different accounts in ${SECURITY_RULES.bruteForceWindowMin} min (${[...accounts.values()].slice(0, 5).join(', ')}): the address is not blocked`,
          dedupMinutes: SECURITY_RULES.bruteForceWindowMin,
          metadata: { accounts: [...accounts.values()].slice(0, 20) },
        });
      } else if (spray) {
        await this.raiseIncident({
          type: 'PASSWORD_SPRAY',
          severity: 'CRITICAL',
          ip,
          message: `${ip} tried ${accounts.size} different accounts in ${SECURITY_RULES.bruteForceWindowMin} min (${[...accounts.values()].slice(0, 5).join(', ')})`,
          blockMinutes: SECURITY_RULES.loginBlockMin,
          dedupMinutes: SECURITY_RULES.loginBlockMin,
          metadata: { accounts: [...accounts.values()].slice(0, 20) },
        });
      } else if (
        recent.length >= SECURITY_RULES.bruteForceAttempts &&
        recent.length < SECURITY_RULES.bruteForceAttempts * 3 &&
        (await this.knownAddress(ip))
      ) {
        // Someone at the office mistyping their own password: the account lock (in sign-in) stops guessing,
        // blocking the address would lock out everyone behind it. Many more tries still block it below.
        await this.raiseIncident({
          type: 'BRUTE_FORCE',
          severity: 'WARNING',
          ip,
          target,
          message: `${recent.length} wrong passwords for "${target}" from ${ip}, an address your team signs in from: the account is locked for a while, the address is not blocked`,
          dedupMinutes: SECURITY_RULES.bruteForceWindowMin,
        });
      } else if (recent.length >= SECURITY_RULES.bruteForceAttempts) {
        await this.raiseIncident({
          type: 'BRUTE_FORCE',
          severity: 'CRITICAL',
          ip,
          target,
          message: `${recent.length} failed logins from ${ip} in ${SECURITY_RULES.bruteForceWindowMin} min, targeting "${target}"`,
          blockMinutes: SECURITY_RULES.loginBlockMin,
          dedupMinutes: SECURITY_RULES.loginBlockMin,
        });
      }
    }

    // Same account from many addresses: a botnet, which blocking one IP will not stop
    const since = minutesAgo(SECURITY_RULES.distributedWindowMin);
    const sources = await this.prisma.securityEvent.findMany({
      where: { target, type: { in: failTypes }, occurredAt: { gte: since }, sourceIp: { not: null } },
      select: { sourceIp: true },
      distinct: ['sourceIp'],
    });
    if (sources.length >= SECURITY_RULES.distributedIps) {
      await this.raiseIncident({
        type: 'DISTRIBUTED_ATTACK',
        severity: 'CRITICAL',
        target,
        message: `Account "${target}" was attacked from ${sources.length} different IPs in ${SECURITY_RULES.distributedWindowMin} min. Enable MFA for it and check the Security page.`,
        dedupMinutes: SECURITY_RULES.distributedWindowMin,
        metadata: { ips: sources.map((s) => s.sourceIp).slice(0, 50) },
      });
    }
  }

  // ── BMC logs (iDRAC, iLO, ...) ─────────────────────────────────────────────

  /**
   * Imports login events from a server's BMC logs and raises an incident when one address keeps
   * failing, or succeeds after failing. Returns how many new events were stored.
   */
  async ingestBmcEntries(
    asset: { id: string; organizationId: string; hostname: string | null; ipmiAddress: string | null; ipAddress: string | null },
    services: Array<{ logServiceId: string; entries: RedfishLogEntry[] }>,
  ): Promise<number> {
    const label = asset.hostname ?? asset.ipmiAddress ?? asset.ipAddress ?? asset.id;
    const rows: Prisma.SecurityEventCreateManyInput[] = [];
    for (const svc of services) {
      for (const entry of svc.entries) {
        const ev = parseBmcLogEntry(entry);
        if (!ev) continue;
        const entryKey = entry.Id ?? createHash('sha1').update(`${entry.Created}|${entry.Message}`).digest('hex').slice(0, 16);
        rows.push({
          organizationId: asset.organizationId,
          assetId: asset.id,
          source: 'BMC',
          type: ev.kind === 'failed' ? 'BMC_LOGIN_FAILED' : 'BMC_LOGIN_SUCCESS',
          severity: ev.kind === 'failed' ? 'WARNING' : 'INFO',
          sourceIp: ev.ip,
          target: `${ev.user ?? '?'}@${label}`.slice(0, 120),
          message: `${label}: ${ev.message}`.slice(0, 500),
          dedupKey: `bmc:${asset.id}:${svc.logServiceId}:${entryKey}`,
          metadata: { via: ev.via ?? null, user: ev.user ?? null, logService: svc.logServiceId },
          occurredAt: ev.at,
        });
      }
    }
    if (rows.length === 0) return 0;
    const { count } = await this.prisma.securityEvent.createMany({ data: rows, skipDuplicates: true });
    if (count === 0) return 0;

    const ips = [...new Set(rows.map((r) => r.sourceIp as string))];
    for (const ip of ips) {
      if (!isPrivateIp(ip)) void this.intel.lookup(ip);
      const since = minutesAgo(SECURITY_RULES.bmcWindowMin);
      const failures = await this.prisma.securityEvent.count({
        where: { assetId: asset.id, sourceIp: ip, type: 'BMC_LOGIN_FAILED', occurredAt: { gte: since } },
      });
      if (failures >= SECURITY_RULES.bmcBruteForceAttempts) {
        await this.raiseIncident({
          type: 'BMC_BRUTE_FORCE',
          severity: 'CRITICAL',
          ip,
          target: label,
          orgId: asset.organizationId,
          assetId: asset.id,
          assetHostname: label,
          message: `${failures} failed BMC logins on ${label} from ${ip} in ${SECURITY_RULES.bmcWindowMin} min. Block this address on the firewall in front of the BMC.`,
          dedupMinutes: SECURITY_RULES.bmcWindowMin,
        });
      }
      const newSuccess = rows.some((r) => r.sourceIp === ip && r.type === 'BMC_LOGIN_SUCCESS');
      if (newSuccess) {
        const priorFailures = await this.prisma.securityEvent.count({
          where: { assetId: asset.id, sourceIp: ip, type: 'BMC_LOGIN_FAILED', occurredAt: { gte: minutesAgo(24 * 60) } },
        });
        if (priorFailures >= 3) {
          await this.raiseIncident({
            type: 'BMC_SUSPICIOUS_LOGIN',
            severity: 'CRITICAL',
            ip,
            target: label,
            orgId: asset.organizationId,
            assetId: asset.id,
            assetHostname: label,
            message: `${ip} logged in to the BMC of ${label} after ${priorFailures} failed attempts in 24 h. If this was not your team, change the BMC password now.`,
            dedupMinutes: 24 * 60,
          });
        }
      }
    }
    return count;
  }

  // ── Incidents and notifications ────────────────────────────────────────────

  private async raiseIncident(i: IncidentInput) {
    const dupe = await this.prisma.securityEvent.findFirst({
      where: {
        type: i.type,
        // Per severity: a WARNING for the office (no block) must not hide the CRITICAL that blocks
        severity: i.severity,
        occurredAt: { gte: minutesAgo(i.dedupMinutes) },
        ...(i.ip ? { sourceIp: i.ip } : {}),
        ...(i.target && !i.ip ? { target: i.target } : {}),
        ...(i.assetId ? { assetId: i.assetId } : {}),
      },
      select: { id: true },
    });
    if (dupe) return;

    await this.prisma.securityEvent.create({
      data: {
        organizationId: i.orgId ?? null,
        assetId: i.assetId ?? null,
        source: i.assetId ? 'BMC' : 'IRONWATCH',
        type: i.type,
        severity: i.severity,
        sourceIp: i.ip ?? null,
        target: i.target ?? null,
        message: i.message,
        metadata: i.metadata ?? {},
      },
    });

    let blockedNote = '';
    if (i.ip && i.blockMinutes && SECURITY_RULES.autoBlock && !this.isAllowlisted(i.ip) && !this.isBlocked(i.ip)) {
      if (await this.addressInUse(i.ip)) {
        blockedNote = ` ${i.ip} was not blocked: someone is signed in from it right now. Block it by hand on the Security page if it is not your team, or add it to Trusted IPs if it is.`;
      } else {
        await this.blockIp(i.ip, i.message.slice(0, 300), i.blockMinutes, 'auto');
        blockedNote = ` IronWatch blocked ${i.ip} for ${i.blockMinutes} min.`;
      }
    }

    const intel = i.ip ? await this.intel.lookup(i.ip) : null;
    const origin = intel
      ? [intel.org, intel.networkName, intel.country, intel.reverseDns].filter(Boolean).join(' · ')
      : '';
    await this.notify(i.orgId ?? null, {
      title: `Security: ${i.type.replace(/_/g, ' ').toLowerCase()}`,
      message: `${i.message}${origin ? `\nSource: ${origin}` : ''}${blockedNote}`,
      severity: i.severity === 'CRITICAL' || i.severity === 'ERROR' ? 'CRITICAL' : i.severity === 'WARNING' ? 'WARNING' : 'INFO',
      assetId: i.assetId ?? undefined,
      assetHostname: i.assetHostname ?? undefined,
      timestamp: new Date(),
    });
  }

  /**
   * Owner/admin (or super admin) signed in from an address never used by them before: warn the alert channels.
   * First-ever sign-ins and allow-listed addresses are not reported.
   */
  async noteSignIn(s: { userId: string; orgId?: string; ip?: string; email: string; role?: string | null; isSuperAdmin: boolean; via: string }) {
    try {
      if (!s.ip || !(s.isSuperAdmin || s.role === 'OWNER' || s.role === 'ADMIN') || this.isAllowlisted(s.ip)) return;
      const [before, here] = await Promise.all([
        this.prisma.auditLog.count({ where: { userId: s.userId, action: 'LOGIN', status: 'success' } }),
        this.prisma.auditLog.count({ where: { userId: s.userId, action: 'LOGIN', ipAddress: s.ip } }),
      ]);
      if (!before || here) return;
      const intel = await Promise.race([this.intel.get(s.ip).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 4000))]);
      const where = [intel?.org, intel?.country].filter(Boolean).join(', ');
      await this.notify(s.orgId ?? null, {
        title: 'Admin sign-in from a new address',
        message: `${s.email} (${s.isSuperAdmin ? 'super admin' : s.role?.toLowerCase()}) signed in with ${s.via} from ${s.ip}${where ? ` (${where})` : ''}, an address they have not used before. If this was not them: end their sessions on the Users page and change the password.`,
        severity: 'WARNING',
        timestamp: new Date(),
      });
    } catch (err) {
      this.logger.warn(`Sign-in alert failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** A sensitive action (password viewed, API key made or misused) for the organization's alert channels. */
  async alertSensitive(orgId: string, title: string, message: string, severity: 'INFO' | 'WARNING' | 'CRITICAL' = 'WARNING') {
    await this.notify(orgId, { title, message, severity, timestamp: new Date() }).catch((err) => this.logger.warn(`Alert failed: ${err instanceof Error ? err.message : err}`));
  }

  /** Org incidents go to that org's channels; attacks on IronWatch itself go to orgs with a super admin. */
  private async notify(
    orgId: string | null,
    alert: { title: string; message: string; severity: 'INFO' | 'WARNING' | 'CRITICAL'; assetId?: string; assetHostname?: string; timestamp: Date },
  ) {
    await this.notifications.push(orgId, { link: '/security', ...alert });
    const channels = await this.prisma.alertChannel.findMany({
      where: {
        isActive: true,
        ...(orgId
          ? { organizationId: orgId }
          : { organization: { members: { some: { isActive: true, user: { isSuperAdmin: true } } } } }),
      },
    });
    for (const ch of channels) {
      try {
        await this.notifications.sendAlert({ type: ch.type, config: (ch.config ?? {}) as Record<string, unknown> }, alert);
      } catch (err) {
        this.logger.warn(`Security notification via ${ch.name} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  // ── Queries for the Security page ──────────────────────────────────────────

  private scopeWhere(scope: SecurityScope): Prisma.SecurityEventWhereInput {
    return scope.isSuperAdmin
      ? { OR: [{ organizationId: scope.orgId }, { organizationId: null }] }
      : { organizationId: scope.orgId };
  }

  async summary(scope: SecurityScope, hours: number) {
    const since = new Date(Date.now() - hours * 3_600_000);
    const base: Prisma.SecurityEventWhereInput = { AND: [this.scopeWhere(scope), { occurredAt: { gte: since } }] };
    const attackWhere: Prisma.SecurityEventWhereInput = { AND: [base, { type: { in: ATTACK_TYPES } }] };

    const [byType, bySource, byTarget, times, blocked, incidents] = await Promise.all([
      this.prisma.securityEvent.groupBy({ by: ['type'], where: base, _count: { _all: true } }),
      this.prisma.securityEvent.groupBy({
        by: ['sourceIp'],
        where: { AND: [attackWhere, { sourceIp: { not: null } }] },
        _count: { _all: true },
        _max: { occurredAt: true },
        orderBy: { _count: { sourceIp: 'desc' } },
        take: 15,
      }),
      this.prisma.securityEvent.groupBy({
        by: ['target'],
        where: { AND: [attackWhere, { target: { not: null } }, { type: { in: ['LOGIN_FAILED', 'LOGIN_LOCKED', 'BMC_LOGIN_FAILED'] } }] },
        _count: { _all: true },
        orderBy: { _count: { target: 'desc' } },
        take: 8,
      }),
      this.prisma.securityEvent.findMany({ where: attackWhere, select: { occurredAt: true, source: true }, take: 20_000 }),
      this.listBlocked(),
      this.prisma.securityEvent.findMany({
        where: { AND: [base, { type: { in: INCIDENT_TYPES } }] },
        orderBy: { occurredAt: 'desc' },
        take: 20,
        include: { asset: { select: { id: true, hostname: true } } },
      }),
    ]);

    const ips = bySource.map((s) => s.sourceIp as string);
    const [typeRows, intel] = await Promise.all([
      this.prisma.securityEvent.groupBy({
        by: ['sourceIp', 'type'],
        where: { AND: [attackWhere, { sourceIp: { in: ips } }] },
        _count: { _all: true },
      }),
      this.intel.getMany(ips),
    ]);
    // Fill in who owns addresses we have not looked up yet (the next refresh shows them)
    ips.filter((ip) => !intel.has(ip)).slice(0, 5).forEach((ip) => void this.intel.lookup(ip));
    const blockedSet = new Map(blocked.map((b) => [b.ip, b]));

    const bucketMs = hours <= 48 ? 3_600_000 : 6 * 3_600_000;
    const buckets = Math.ceil((hours * 3_600_000) / bucketMs);
    const start = Date.now() - buckets * bucketMs;
    const timeline = Array.from({ length: buckets }, (_, k) => ({ at: new Date(start + k * bucketMs).toISOString(), ironwatch: 0, bmc: 0 }));
    for (const t of times) {
      const k = Math.floor((t.occurredAt.getTime() - start) / bucketMs);
      if (k >= 0 && k < buckets) timeline[k][t.source === 'BMC' ? 'bmc' : 'ironwatch']++;
    }

    const count = (types: SecurityEventType[]) => byType.filter((r) => types.includes(r.type)).reduce((n, r) => n + r._count._all, 0);
    return {
      hours,
      totals: {
        attempts: count(ATTACK_TYPES),
        failedLogins: count(['LOGIN_FAILED', 'LOGIN_LOCKED']),
        bmcFailures: count(['BMC_LOGIN_FAILED']),
        bmcLogins: count(['BMC_LOGIN_SUCCESS']),
        incidents: count(INCIDENT_TYPES),
        uniqueSources: bySource.length,
        blockedIps: blocked.length,
      },
      topSources: bySource.map((s) => {
        const ip = s.sourceIp as string;
        const info = intel.get(ip);
        return {
          ip,
          attempts: s._count._all,
          lastSeen: s._max.occurredAt,
          types: typeRows.filter((t) => t.sourceIp === ip).map((t) => ({ type: t.type, count: t._count._all })),
          isPrivate: isPrivateIp(ip),
          intel: info ? { org: info.org, networkName: info.networkName, country: info.country, reverseDns: info.reverseDns, cidr: info.cidr } : null,
          blocked: blockedSet.has(ip) ? { until: blockedSet.get(ip)!.expiresAt, origin: blockedSet.get(ip)!.origin } : null,
        };
      }),
      topTargets: byTarget.map((t) => ({ target: t.target, attempts: t._count._all })),
      incidents,
      timeline,
    };
  }

  async listEvents(scope: SecurityScope, q: { type?: SecurityEventType; source?: SecuritySource; ip?: string; page: number; limit: number }) {
    const where: Prisma.SecurityEventWhereInput = {
      AND: [
        this.scopeWhere(scope),
        ...(q.type ? [{ type: q.type }] : []),
        ...(q.source ? [{ source: q.source }] : []),
        ...(q.ip ? [{ sourceIp: q.ip }] : []),
      ],
    };
    const [items, total] = await Promise.all([
      this.prisma.securityEvent.findMany({
        where,
        orderBy: { occurredAt: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        include: { asset: { select: { id: true, hostname: true } } },
      }),
      this.prisma.securityEvent.count({ where }),
    ]);
    return { items, total, page: q.page, limit: q.limit, totalPages: Math.max(1, Math.ceil(total / q.limit)) };
  }

  async ipDetail(scope: SecurityScope, ipRaw: string, refresh: boolean) {
    const ip = normalizeIp(ipRaw);
    if (!ip) throw new BadRequestException('Not a valid IP address');
    const where: Prisma.SecurityEventWhereInput = { AND: [this.scopeWhere(scope), { sourceIp: ip }] };
    const [intel, events, byType, blocked, firstSeen] = await Promise.all([
      this.intel.lookup(ip, refresh),
      this.prisma.securityEvent.findMany({
        where,
        orderBy: { occurredAt: 'desc' },
        take: 50,
        include: { asset: { select: { id: true, hostname: true } } },
      }),
      this.prisma.securityEvent.groupBy({ by: ['type'], where, _count: { _all: true } }),
      this.prisma.blockedIp.findUnique({ where: { ip } }),
      this.prisma.securityEvent.findFirst({ where, orderBy: { occurredAt: 'asc' }, select: { occurredAt: true } }),
    ]);
    return {
      ip,
      isPrivate: isPrivateIp(ip),
      intel,
      firstSeen: firstSeen?.occurredAt ?? null,
      byType: byType.map((t) => ({ type: t.type, count: t._count._all })),
      blocked: blocked && (!blocked.expiresAt || blocked.expiresAt > new Date()) ? blocked : null,
      events,
    };
  }
}

/** IPv4/IPv6 address or IPv4 CIDR in canonical form, or null. */
export function normalizeCidr(raw: string): string | null {
  const v = raw.trim();
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/.exec(v);
  if (m) {
    if (m[1].split('.').some((o) => Number(o) > 255)) return null;
    if (m[2] === undefined) return m[1];
    const bits = Number(m[2]);
    return bits >= 8 && bits <= 32 ? `${m[1]}/${bits}` : null;
  }
  return /^[0-9a-f:]+$/i.test(v) && v.includes(':') ? v.toLowerCase() : null;
}

/** Is the address the entry itself or inside its IPv4 range? */
export function ipInRange(ip: string, entry: string): boolean {
  if (!entry.includes('/')) return entry === ip;
  const [net, bitsRaw] = entry.split('/');
  const bits = Number(bitsRaw);
  const toInt = (a: string) => a.split('.').reduce((n, p) => n * 256 + Number(p), 0) >>> 0;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !/^\d+\.\d+\.\d+\.\d+$/.test(net)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((toInt(ip) & mask) >>> 0) === ((toInt(net) & mask) >>> 0);
}
