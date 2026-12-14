import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Tracked } from '../../common/ops/ops-registry';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { CredentialType, OrgRole, Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { AxiosInstance } from 'axios';
import { authenticator } from 'otplib';
import { randomInt } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import { AccessService } from '../../common/access/access.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RedfishService, describeAxiosError } from '../redfish/redfish.service';
import { openMfaSecret } from '../../common/utils/mfa-secret';

/** Passwords BMCs ship with, or that people commonly leave on them. */
const DEFAULT_PASSWORDS = ['calvin', 'admin', 'password', 'passw0rd', '0penbmc', 'openbmc', 'superuser', 'changeme', 'root', 'administrator', 'admin123', '12345678', 'ADMIN', 'default', 'toor', 'cmb9.admin'];
/** Credential types IronWatch can rotate on the BMC (through Redfish account management). */
const ROTATABLE: CredentialType[] = [CredentialType.REDFISH];
const HISTORY_DAYS = 30;

type R = Record<string, unknown>;
type Actor = { sub: string; orgId?: string; isSuperAdmin?: boolean };
const rel = (uri: string) => uri.replace(/^\/redfish\/v1/, '');
const link = (v: unknown) => (v && typeof v === 'object' && typeof (v as R)['@odata.id'] === 'string' ? ((v as R)['@odata.id'] as string) : null);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What is wrong with a stored password, without revealing it. */
export function weaknesses(password: string | undefined, username: string | null | undefined): string[] {
  if (!password) return ['no password stored'];
  const out: string[] = [];
  const p = password.trim().toLowerCase();
  if (DEFAULT_PASSWORDS.some((d) => d.toLowerCase() === p)) out.push('factory default or well-known password');
  if (password.length < 10) out.push('shorter than 10 characters');
  if (username && p === username.trim().toLowerCase()) out.push('same as the username');
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) out.push('needs both letters and numbers');
  return out;
}

/** 16 characters, upper, lower and digits: every BMC (iDRAC 20-character limit included) accepts it. */
export function newBmcPassword(): string {
  const sets = ['abcdefghijkmnpqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789'];
  const all = sets.join('');
  const chars = [...sets.map((s) => s[randomInt(s.length)]), ...Array.from({ length: 13 }, () => all[randomInt(all.length)])];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

@Injectable()
export class VaultService {
  private readonly logger = new Logger(VaultService.name);
  private readonly rotating = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly redfish: RedfishService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  private get key() {
    return this.config.get<string>('app.encryptionKey') ?? '';
  }

  private decrypt(v: string | null) {
    if (!v) return undefined;
    try {
      return EncryptionUtil.decrypt(v, this.key);
    } catch {
      return undefined;
    }
  }

  /** Every BMC login of the organization with its health; passwords never leave the server. */
  async list(orgId: string) {
    const scope = await this.access.assetWhere();
    const creds = await this.prisma.assetCredential.findMany({
      where: { type: { in: [CredentialType.REDFISH, CredentialType.IPMI, CredentialType.VNC] }, asset: { AND: [{ organizationId: orgId }, scope] } },
      include: { asset: { select: { id: true, hostname: true, ipmiAddress: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return creds.map((c) => ({
      id: c.id,
      type: c.type,
      username: c.username,
      asset: c.asset,
      weaknesses: weaknesses(this.decrypt(c.password), c.type === CredentialType.VNC ? null : c.username),
      rotatable: ROTATABLE.includes(c.type),
      lastRotatedAt: c.lastRotatedAt,
      rotationStatus: c.rotationStatus,
      rotationError: c.rotationError,
      createdAt: c.createdAt,
    }));
  }

  private async own(credId: string, orgId: string) {
    const c = await this.prisma.assetCredential.findFirst({
      where: { id: credId, asset: { organizationId: orgId } },
      include: { asset: { select: { id: true, hostname: true, customerId: true, datacenter: true, rack: true, tags: true } } },
    });
    if (!c) throw new NotFoundException('Credential not found');
    await this.access.assertCan(c.asset, 'manage');
    return c;
  }

  /** The BMC account resource of this username: /AccountService/Accounts/N (or under the manager on iDRAC7/8). */
  private async accountUri(client: AxiosInstance, username: string): Promise<string> {
    const root = (await client.get('/')).data as R;
    const servicePath = rel(link(root.AccountService) ?? '/redfish/v1/AccountService');
    const service = (await client.get(servicePath)).data as R;
    const collection = rel(link(service.Accounts) ?? `/redfish/v1${servicePath}/Accounts`);
    const members = (((await client.get(collection)).data as R).Members as R[] | undefined) ?? [];
    for (const m of members) {
      const uri = link(m);
      if (!uri) continue;
      const acc = (await client.get(rel(uri))).data as R;
      if (typeof acc.UserName === 'string' && acc.UserName === username) return uri;
    }
    throw new Error(`The BMC has no account named "${username}"`);
  }

  /** True when the BMC accepts this login (it reads the systems list, which needs authentication). */
  private async works(assetId: string, orgId: string, username: string, password: string, tries = 3): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      try {
        const c = await this.redfish.openClientAs(assetId, orgId, username, password, 60_000);
        await c.get('/Systems');
        return true;
      } catch (err) {
        const status = (err as { response?: { status?: number } }).response?.status;
        if (status === 401 && i === tries - 1) return false;
        await sleep(5_000 * (i + 1)); // BMCs take a moment to apply a new password
      }
    }
    return false;
  }

  /**
   * Changes the BMC password of a stored Redfish login: set a new one on the BMC, confirm a login with it,
   * then store it (the old one stays encrypted in the history for 30 days).
   */
  async rotate(credId: string, orgId: string, actor?: Actor) {
    const c = await this.own(credId, orgId);
    if (!ROTATABLE.includes(c.type)) throw new BadRequestException('Only Redfish logins can be rotated automatically');
    if (!c.username) throw new BadRequestException('This login has no username');
    if (this.rotating.has(credId)) throw new ConflictException('This password is being changed already');
    this.rotating.add(credId);
    const oldPassword = this.decrypt(c.password);
    const newPassword = newBmcPassword();
    const finish = async (status: 'ok' | 'failed' | 'unverified', error: string | null, store: boolean) => {
      await this.prisma.$transaction([
        ...(store && c.password
          ? [this.prisma.credentialHistory.create({ data: { credentialId: credId, password: c.password, reason: 'rotated', expiresAt: new Date(Date.now() + HISTORY_DAYS * 86_400_000) } })]
          : []),
        this.prisma.assetCredential.update({
          where: { id: credId },
          data: {
            rotationStatus: status,
            rotationError: error?.slice(0, 500) ?? null,
            ...(store && { password: EncryptionUtil.encrypt(newPassword, this.key), lastRotatedAt: new Date() }),
          },
        }),
      ]);
      await this.audit.log({ orgId, userId: actor?.sub, action: 'BMC_PASSWORD_ROTATE', resource: 'asset', resourceId: c.asset.id, status: status === 'ok' ? 'success' : 'failure', newValue: { credentialId: credId, status, error } });
      return { status, error };
    };
    try {
      const client = await this.redfish.openClient(c.asset.id, orgId, 60_000);
      let uri: string;
      try {
        uri = await this.accountUri(client, c.username);
        await client.patch(rel(uri), { Password: newPassword });
      } catch (err) {
        // Nothing changed on the BMC
        return await finish('failed', describeAxiosError(err, String(err)).message, false);
      }
      if (await this.works(c.asset.id, orgId, c.username, newPassword)) return await finish('ok', null, true);
      // The BMC took the change but the new password did not log in. If the old one still works, keep it.
      if (oldPassword && (await this.works(c.asset.id, orgId, c.username, oldPassword, 1))) {
        return await finish('failed', 'The BMC accepted the change but kept the old password', false);
      }
      return await finish('unverified', 'The BMC accepted the new password but a login with it could not be confirmed yet; it is stored, and the old one is in the history', true);
    } finally {
      this.rotating.delete(credId);
    }
  }

  /**
   * Shows a stored password to an owner after they prove it is them again: their own IronWatch password, plus
   * the 2-step code when they use 2-step login. Every reveal is in the audit log.
   */
  async reveal(credId: string, orgId: string, actor: Actor, proof: { password: string; code?: string }, ip?: string) {
    const me = await this.prisma.user.findUnique({ where: { id: actor.sub }, select: { email: true, passwordHash: true, mfaEnabled: true, mfaSecret: true } });
    const membership = await this.prisma.organizationMember.findFirst({ where: { userId: actor.sub, organizationId: orgId, isActive: true }, select: { role: true } });
    if (!actor.isSuperAdmin && membership?.role !== OrgRole.OWNER) throw new ForbiddenException('Only owners can see stored BMC passwords');
    const passwordOk = !!me?.passwordHash && (await argon2.verify(me.passwordHash, proof.password).catch(() => false));
    const codeOk = !me?.mfaEnabled || (!!proof.code && !!me.mfaSecret && authenticator.check(proof.code.replace(/\s/g, ''), openMfaSecret(me.mfaSecret) ?? ''));
    if (!passwordOk || !codeOk) {
      await this.audit.log({ orgId, userId: actor.sub, action: 'BMC_PASSWORD_REVEAL', resource: 'credential', resourceId: credId, status: 'failure', ipAddress: ip });
      throw new ForbiddenException(me?.mfaEnabled ? 'Your password or 2-step code is not correct' : 'Your password is not correct');
    }
    const c = await this.own(credId, orgId);
    await this.audit.log({ orgId, userId: actor.sub, action: 'BMC_PASSWORD_REVEAL', resource: 'asset', resourceId: c.asset.id, ipAddress: ip, newValue: { credentialId: credId } });
    void this.notifications
      .notifyOrganization(orgId, {
        title: 'BMC password viewed',
        message: `${me?.email ?? 'An owner'} viewed the stored BMC password of ${c.asset.hostname ?? 'a server'}${ip ? ` from ${ip}` : ''}.`,
        severity: 'WARNING',
        assetId: c.asset.id,
        assetHostname: c.asset.hostname ?? undefined,
        timestamp: new Date(),
      })
      .catch(() => undefined);
    return { username: c.username, password: this.decrypt(c.password) ?? '' };
  }

  /** Days between automatic rotations for the organization; 0 = off. */
  async rotationDays(orgId: string): Promise<number> {
    const org = await this.prisma.organization.findUnique({ where: { id: orgId }, select: { settings: true } });
    return Number((org?.settings as { security?: { bmcRotationDays?: number } } | null)?.security?.bmcRotationDays) || 0;
  }

  async setRotationDays(orgId: string, days: number, actor: Actor) {
    if (![0, 30, 60, 90].includes(days)) throw new BadRequestException('Choose 0 (off), 30, 60 or 90 days');
    const org = await this.prisma.organization.findUnique({ where: { id: orgId }, select: { settings: true } });
    const settings = (org?.settings ?? {}) as Record<string, unknown>;
    const security = { ...((settings.security as Record<string, unknown>) ?? {}), bmcRotationDays: days };
    await this.prisma.organization.update({ where: { id: orgId }, data: { settings: { ...settings, security } as Prisma.InputJsonValue } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'BMC_ROTATION_POLICY', resource: 'organization', resourceId: orgId, newValue: { days } });
    return { days };
  }

  /** 02:00 IST: rotate passwords older than each organization's rotation period, and drop expired history. */
  @Cron('0 30 20 * * *')
  @Tracked('BMC password rotation', 'daily 02:00 IST')
  async scheduled() {
    await this.prisma.credentialHistory.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => undefined);
    const orgs = await this.prisma.organization.findMany({ select: { id: true, settings: true } });
    for (const org of orgs) {
      const days = Number((org.settings as { security?: { bmcRotationDays?: number } } | null)?.security?.bmcRotationDays) || 0;
      if (!days) continue;
      const due = await this.prisma.assetCredential.findMany({
        where: {
          type: { in: ROTATABLE },
          asset: { organizationId: org.id },
          OR: [{ lastRotatedAt: { lt: new Date(Date.now() - days * 86_400_000) } }, { lastRotatedAt: null, createdAt: { lt: new Date(Date.now() - days * 86_400_000) } }],
        },
        select: { id: true, asset: { select: { hostname: true } } },
        take: 50,
      });
      const failed: string[] = [];
      for (const c of due) {
        const r = await this.rotate(c.id, org.id).catch((e) => ({ status: 'failed', error: e instanceof Error ? e.message : String(e) }));
        if (r.status !== 'ok') failed.push(`${c.asset.hostname ?? c.id}: ${r.error ?? r.status}`);
      }
      if (due.length) {
        this.logger.log(`BMC password rotation for ${org.id}: ${due.length - failed.length}/${due.length} done`);
        if (failed.length) {
          await this.notifications.notifyOrganization(org.id, {
            title: `BMC password rotation: ${failed.length} of ${due.length} need attention`,
            message: failed.slice(0, 15).join('\n'),
            severity: 'WARNING',
            ruleName: 'Password vault',
            timestamp: new Date(),
          });
        }
      }
    }
  }
}
