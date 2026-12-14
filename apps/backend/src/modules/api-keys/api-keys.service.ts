import { BadRequestException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { OrgRole } from '@prisma/client';
import * as argon2 from 'argon2';
import { authenticator } from 'otplib';
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { API_KEY_SCOPES } from '../../common/access/access-rules';
import { openMfaSecret } from '../../common/utils/mfa-secret';

type Actor = { sub: string; isSuperAdmin?: boolean };

export interface AuthenticatedKey {
  id: string;
  organizationId: string;
  name: string;
  scopes: string[];
  customerId: string | null;
  createdById: string | null;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const random = (n: number) => Array.from({ length: n }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const KEY_FORMAT = /^iwk_([A-Za-z0-9]{12})_([A-Za-z0-9]{40})$/;

/** "203.0.113.7" or "203.0.113.0/24" (IPv4 ranges), or an exact IPv6 address. */
export function validAllowEntry(e: string): boolean {
  const [ip, bits] = e.split('/');
  if (bits === undefined) return isIP(ip) !== 0;
  return isIP(ip) === 4 && /^\d{1,2}$/.test(bits) && Number(bits) <= 32;
}

const v4 = (ip: string) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;

export function ipAllowed(ip: string | undefined, allow: string[]): boolean {
  if (!allow.length) return true;
  if (!ip) return false;
  const addr = ip.replace(/^::ffff:/, '');
  return allow.some((e) => {
    const [net, bits] = e.split('/');
    if (bits === undefined) return net === addr;
    if (isIP(addr) !== 4) return false;
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return (v4(addr) & mask) === (v4(net) & mask);
  });
}

/**
 * API keys for billing systems (WHMCS) and scripts. The key is shown once; only its SHA-256 is stored.
 * Making a key needs an admin who proves their password (and 2-step code) again, because a key acts without a person.
 */
@Injectable()
export class ApiKeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  private alert(orgId: string, title: string, message: string) {
    void this.notifications.notifyOrganization(orgId, { title, message, severity: 'WARNING', link: '/integrations', timestamp: new Date() }).catch(() => undefined);
  }

  list(orgId: string) {
    return this.prisma.apiKey.findMany({
      where: { organizationId: orgId },
      select: { id: true, name: true, prefix: true, scopes: true, customerId: true, allowedIps: true, expiresAt: true, revokedAt: true, lastUsedAt: true, lastUsedIp: true, createdById: true, createdAt: true },
      orderBy: [{ revokedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
    });
  }

  async create(
    orgId: string,
    actor: Actor,
    dto: { name: string; scopes: string[]; customerId?: string; allowedIps?: string[]; expiresInDays?: number; password: string; code?: string },
    ip?: string,
  ) {
    await this.proveIdentity(orgId, actor, dto.password, dto.code, ip);
    const scopes = [...new Set(dto.scopes)];
    if (!scopes.length || scopes.some((s) => !(API_KEY_SCOPES as readonly string[]).includes(s))) throw new BadRequestException(`Scopes must be some of: ${API_KEY_SCOPES.join(', ')}`);
    if (dto.customerId) {
      const c = await this.prisma.customer.findFirst({ where: { id: dto.customerId, organizationId: orgId }, select: { id: true } });
      if (!c) throw new BadRequestException('Customer not found');
      if (scopes.includes('provision') || scopes.includes('sso')) throw new BadRequestException('A key tied to one customer cannot provision servers or sign customers in');
    }
    const allowedIps = [...new Set((dto.allowedIps ?? []).map((s) => s.trim()).filter(Boolean))];
    const bad = allowedIps.find((e) => !validAllowEntry(e));
    if (bad) throw new BadRequestException(`"${bad}" is not an IP address or IPv4 range like 203.0.113.0/24`);

    const prefix = random(12);
    const key = `iwk_${prefix}_${random(40)}`;
    const row = await this.prisma.apiKey.create({
      data: {
        organizationId: orgId,
        name: dto.name.trim(),
        prefix,
        keyHash: sha256(key),
        scopes,
        customerId: dto.customerId ?? null,
        allowedIps,
        expiresAt: dto.expiresInDays ? new Date(Date.now() + dto.expiresInDays * 86_400_000) : null,
        createdById: actor.sub,
      },
      select: { id: true, name: true, prefix: true, scopes: true, customerId: true, allowedIps: true, expiresAt: true, createdAt: true },
    });
    await this.audit.log({ orgId, userId: actor.sub, action: 'API_KEY_CREATE', resource: 'api_key', resourceId: row.id, ipAddress: ip, newValue: { name: row.name, scopes, customerId: row.customerId, allowedIps } });
    this.alert(orgId, 'API key created', `API key "${row.name}" was created (${scopes.join(', ')}${allowedIps.length ? `; only from ${allowedIps.join(', ')}` : '; usable from any address'}).`);
    return { ...row, key };
  }

  async revoke(id: string, orgId: string, actor: Actor, ip?: string) {
    const r = await this.prisma.apiKey.updateMany({ where: { id, organizationId: orgId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!r.count) throw new NotFoundException('API key not found or already revoked');
    await this.audit.log({ orgId, userId: actor.sub, action: 'API_KEY_REVOKE', resource: 'api_key', resourceId: id, ipAddress: ip });
    return { revoked: true };
  }

  /** Checks a presented key. Every failure looks the same from outside, except a wrong source address. */
  async authenticate(raw: string | undefined, ip: string | undefined): Promise<AuthenticatedKey> {
    const m = KEY_FORMAT.exec(raw?.trim() ?? '');
    const invalid = new UnauthorizedException('API key is not valid');
    if (!m) throw invalid;
    const row = await this.prisma.apiKey.findUnique({ where: { prefix: m[1] } });
    const given = Buffer.from(sha256(raw!.trim()), 'hex');
    if (!row || !timingSafeEqual(given, Buffer.from(row.keyHash, 'hex'))) throw invalid;
    if (row.revokedAt || (row.expiresAt && row.expiresAt < new Date())) throw invalid;
    if (!ipAllowed(ip, row.allowedIps)) {
      await this.audit.log({ orgId: row.organizationId, action: 'API_KEY_BLOCKED_IP', resource: 'api_key', resourceId: row.id, ipAddress: ip, status: 'failure' });
      this.alert(row.organizationId, 'API key used from an unknown address', `API key "${row.name}" was used from ${ip ?? 'an unknown address'}, which is not on its allow list. The request was refused. If you do not expect this, revoke the key on the Integrations page.`);
      throw new ForbiddenException(`This API key may not be used from ${ip ?? 'this address'}`);
    }
    // The creator must still be an admin of the organization: a key does not outlive its owner's rights
    if (row.createdById) {
      const m2 = await this.prisma.organizationMember.findFirst({ where: { userId: row.createdById, organizationId: row.organizationId, isActive: true, user: { isActive: true } }, select: { role: true } });
      const creator = await this.prisma.user.findUnique({ where: { id: row.createdById }, select: { isSuperAdmin: true, isActive: true } });
      const ok = (creator?.isSuperAdmin && creator.isActive) || m2?.role === OrgRole.OWNER || m2?.role === OrgRole.ADMIN;
      if (!ok) throw invalid;
    }
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000 || row.lastUsedIp !== ip) {
      await this.prisma.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date(), lastUsedIp: ip?.slice(0, 64) } }).catch(() => undefined);
    }
    return { id: row.id, organizationId: row.organizationId, name: row.name, scopes: row.scopes, customerId: row.customerId, createdById: row.createdById };
  }

  private async proveIdentity(orgId: string, actor: Actor, password: string, code: string | undefined, ip?: string) {
    const me = await this.prisma.user.findUnique({ where: { id: actor.sub }, select: { passwordHash: true, mfaEnabled: true, mfaSecret: true } });
    const passwordOk = !!me?.passwordHash && (await argon2.verify(me.passwordHash, password).catch(() => false));
    const codeOk = !me?.mfaEnabled || (!!code && !!me.mfaSecret && authenticator.check(code.replace(/\s/g, ''), openMfaSecret(me.mfaSecret) ?? ''));
    if (!passwordOk || !codeOk) {
      await this.audit.log({ orgId, userId: actor.sub, action: 'API_KEY_CREATE', resource: 'api_key', status: 'failure', ipAddress: ip });
      throw new ForbiddenException(me?.mfaEnabled ? 'Your password or 2-step code is not correct' : 'Your password is not correct');
    }
  }
}
