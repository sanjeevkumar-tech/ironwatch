import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrgRole, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import { CreateOrganizationDto, InviteMemberDto, UpdateOrganizationDto } from './dto/organization.dto';
import { InvitesService } from './invites.service';

export { CreateOrganizationDto, InviteMemberDto, UpdateOrganizationDto } from './dto/organization.dto';

type SettingsBlob = Record<string, Record<string, unknown> | unknown>;

const SECTIONS = ['ldap', 'saml', 'notifications', 'security', 'features'] as const;
type Section = (typeof SECTIONS)[number];

// Fields inside a section that are stored encrypted and never echoed back
const SECRET_FIELDS: Record<Section, string[]> = {
  ldap: ['bindPassword'],
  saml: [],
  notifications: ['smtpPassword'],
  security: [],
  features: [],
};

/**
 * Modules an organisation can show or hide in the web UI. Hiding only removes them from the
 * interface; their APIs, data and background jobs keep running so they can be switched back on.
 */
export const FEATURE_DEFAULTS = {
  discovery: true,
  ipmi: true,
  firmware: true,
  kvm: true,
  // Opening the BMC's own web interface through IronWatch (off: Console only)
  bmcWebConsole: false,
  virtualMedia: false,
  vmware: false,
  proxmox: false,
} as const;
export type FeatureKey = keyof typeof FEATURE_DEFAULTS;

function validateFeatures(patch: Record<string, unknown>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in FEATURE_DEFAULTS)) {
      throw new BadRequestException(`Unknown feature "${key}". Known: ${Object.keys(FEATURE_DEFAULTS).join(', ')}`);
    }
    if (typeof value !== 'boolean') throw new BadRequestException(`Feature "${key}" must be true or false`);
    out[key] = value;
  }
  return out;
}

@Injectable()
export class OrganizationsService {
  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private invites: InvitesService,
  ) {}

  private get encKey(): string {
    return this.configService.get<string>('app.encryptionKey')!;
  }

  private presentSettings(settings: Prisma.JsonValue) {
    const blob = (settings ?? {}) as SettingsBlob;
    const out: Record<string, unknown> = {};
    for (const section of SECTIONS) {
      const raw = blob[section];
      if (!raw || typeof raw !== 'object') continue;
      const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
      for (const field of SECRET_FIELDS[section]) {
        copy[`${field}Set`] = Boolean(copy[field]);
        delete copy[field];
      }
      out[section] = copy;
    }
    // Always present, so clients never have to guess the defaults
    out.features = { ...FEATURE_DEFAULTS, ...((out.features as Record<string, boolean> | undefined) ?? {}) };
    return out;
  }

  /** Decrypted secret for a settings section field (used by LDAP/SMTP integrations). */
  async getSecret(orgId: string, section: Section, field: string): Promise<string | undefined> {
    const org = await this.prisma.organization.findUnique({ where: { id: orgId }, select: { settings: true } });
    const value = ((org?.settings as SettingsBlob | null)?.[section] as Record<string, unknown> | undefined)?.[field];
    if (typeof value !== 'string' || !value) return undefined;
    try {
      return EncryptionUtil.decrypt(value, this.encKey);
    } catch {
      return undefined;
    }
  }

  async findAll(pagination: PaginationDto) {
    const [items, total] = await Promise.all([
      this.prisma.organization.findMany({
        include: { _count: { select: { members: true, assets: true } } },
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.organization.count(),
    ]);
    return paginate(items.map((o) => ({ ...o, settings: this.presentSettings(o.settings) })), total, pagination);
  }

  async findOne(id: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id },
      include: {
        _count: { select: { members: true, assets: true, teams: true, projects: true } },
      },
    });
    if (!org) throw new NotFoundException('Organization not found');
    const sections = this.presentSettings(org.settings);
    return { ...org, settings: sections, ...sections };
  }

  async findBySlug(slug: string) {
    const org = await this.prisma.organization.findUnique({ where: { slug } });
    if (!org) throw new NotFoundException('Organization not found');
    return org;
  }

  async create(dto: CreateOrganizationDto, userId: string) {
    const existing = await this.prisma.organization.findUnique({ where: { slug: dto.slug } });
    if (existing) throw new BadRequestException('Organization slug is already taken');

    return this.prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({ data: dto });
      await tx.organizationMember.create({
        data: { organizationId: org.id, userId, role: OrgRole.OWNER },
      });
      return org;
    });
  }

  async update(id: string, dto: UpdateOrganizationDto) {
    const current = await this.prisma.organization.findUnique({ where: { id }, select: { settings: true } });
    if (!current) throw new NotFoundException('Organization not found');

    const { settings, ldap, saml, notifications, security: securityPatch, features, ...scalar } = dto;
    // "Require 2-step sign-in for admins" is the owner's decision, made and audited through
    // PUT /system/security-policy: an admin saving the settings page cannot switch it off here (IW-AUD-039)
    const security = securityPatch ? Object.fromEntries(Object.entries(securityPatch).filter(([k]) => k !== 'requireAdminMfa')) : undefined;
    const merged: SettingsBlob = { ...((current.settings ?? {}) as SettingsBlob), ...(settings ?? {}) };

    const incoming: Partial<Record<Section, Record<string, unknown> | undefined>> = {
      ldap,
      saml,
      notifications,
      security,
      features: features ? validateFeatures(features) : undefined,
    };
    for (const section of SECTIONS) {
      const patch = incoming[section];
      if (!patch) continue;
      const previous = (merged[section] as Record<string, unknown> | undefined) ?? {};
      const next: Record<string, unknown> = { ...previous, ...patch };
      for (const field of SECRET_FIELDS[section]) {
        const value = patch[field];
        if (typeof value === 'string' && value.length > 0) next[field] = EncryptionUtil.encrypt(value, this.encKey);
        else next[field] = previous[field]; // blank means "keep existing"
        if (next[field] === undefined) delete next[field];
      }
      merged[section] = next;
    }

    const cleaned = Object.fromEntries(
      Object.entries(scalar).filter(([, v]) => v !== undefined).map(([k, v]) => [k, v === '' ? null : v]),
    );

    const org = await this.prisma.organization.update({
      where: { id },
      data: { ...cleaned, settings: merged as Prisma.InputJsonValue },
    });
    const sections = this.presentSettings(org.settings);
    return { ...org, settings: sections, ...sections };
  }

  async remove(id: string) {
    await this.findOne(id);
    await this.prisma.organization.delete({ where: { id } });
    return { message: 'Organization deleted' };
  }

  async getMembers(orgId: string, pagination: PaginationDto) {
    const [items, total] = await Promise.all([
      this.prisma.organizationMember.findMany({
        where: { organizationId: orgId },
        include: {
          user: {
            select: {
              id: true, email: true, username: true,
              firstName: true, lastName: true, avatarUrl: true,
              lastLoginAt: true, isActive: true, mfaEnabled: true,
              passwordHash: true, authProvider: true,
            },
          },
        },
        orderBy: { joinedAt: 'asc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.organizationMember.count({ where: { organizationId: orgId } }),
    ]);
    // Never send password hashes out; only whether the person has chosen a password yet
    const safe = items.map(({ user, ...m }) => {
      const { passwordHash, authProvider, ...rest } = user;
      return { ...m, user: { ...rest, invitePending: authProvider === 'LOCAL' && !passwordHash } };
    });
    return paginate(safe, total, pagination);
  }

  /**
   * Adds a person to the organization. Someone without an IronWatch account gets one, without a password,
   * plus a one-time link to choose it (emailed when email is set up; the admin can also copy it).
   */
  async inviteMember(orgId: string, dto: InviteMemberDto, actor?: Actor & { username?: string }) {
    await this.assertMayAssign(orgId, actor, dto.role, null);
    if (dto.role === OrgRole.CUSTOMER) throw new BadRequestException('Customer logins are created on the Customers page');
    let userId = dto.userId;
    let created = false;
    if (!userId && dto.email) {
      const email = dto.email.trim().toLowerCase();
      const user = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
      if (user) userId = user.id;
      else {
        const fresh = await this.prisma.user.create({
          data: { email, username: await this.freeUsername(email), passwordHash: null, isActive: true, emailVerified: false },
          select: { id: true },
        });
        userId = fresh.id;
        created = true;
      }
    }
    if (!userId) throw new BadRequestException('userId or email is required');
    if (!created) await this.assertMayAdopt(orgId, userId, actor);

    const existing = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId } },
    });
    if (existing) throw new BadRequestException('This person is already a member');

    const member = await this.prisma.organizationMember.create({
      data: { organizationId: orgId, userId, role: dto.role, invitedById: actor?.sub },
      include: { user: { select: { id: true, email: true, username: true } } },
    });
    if (!created) return { ...member, invite: null };
    const org = await this.prisma.organization.findUnique({ where: { id: orgId }, select: { name: true } });
    return { ...member, invite: await this.invites.issue(userId, org?.name ?? 'IronWatch', actor?.username) };
  }

  /** A new invitation link for someone who has not chosen a password yet (the old link stops working). */
  async renewInvite(orgId: string, userId: string, actor?: Actor & { username?: string }) {
    const m = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId } },
      select: { role: true, organization: { select: { name: true } }, user: { select: { passwordHash: true, authProvider: true } } },
    });
    if (!m) throw new NotFoundException('Member not found');
    await this.assertMayAssign(orgId, actor, m.role, null);
    await this.assertAccountIsOurs(orgId, userId, actor);
    if (m.user.passwordHash || m.user.authProvider !== 'LOCAL') throw new BadRequestException('This person has already set a password');
    return this.invites.issue(userId, m.organization.name, actor?.username);
  }

  /**
   * One-time link with which a member who lost their password chooses a new one (an admin cannot see or set
   * it). Same rule as for roles: only an owner can do this for an owner or admin, since the link takes over the account.
   */
  async resetLink(orgId: string, userId: string, actor?: Actor & { username?: string }) {
    const m = await this.prisma.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId } },
      select: { role: true, organization: { select: { name: true } }, user: { select: { passwordHash: true, authProvider: true, isActive: true } } },
    });
    if (!m) throw new NotFoundException('Member not found');
    await this.assertMayAssign(orgId, actor, m.role, null);
    await this.assertAccountIsOurs(orgId, userId, actor);
    if (m.user.authProvider !== 'LOCAL') throw new BadRequestException('This person signs in through LDAP / SSO; the password is managed there');
    if (!m.user.passwordHash) throw new BadRequestException('This person has not set a password yet: use "New invitation link"');
    if (!m.user.isActive) throw new BadRequestException('This account is suspended; activate it first');
    return this.invites.issue(userId, m.organization.name, actor?.username, 'reset');
  }

  /** sanjeeb.kumar@webyne.com → "sanjeeb.kumar", or "sanjeeb.kumar2" when taken. */
  private async freeUsername(email: string) {
    const base = email.split('@')[0].replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 40) || 'user';
    for (let i = 0; i < 50; i++) {
      const name = i ? `${base}${i + 1}` : base;
      if (!(await this.prisma.user.findUnique({ where: { username: name }, select: { id: true } }))) return name;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  async removeMember(orgId: string, userId: string, actor?: Actor) {
    const target = await this.prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId: orgId, userId } }, select: { role: true } });
    if (target) await this.assertMayAssign(orgId, actor, null, target.role);
    await this.assertNotLastOwner(orgId, userId);
    await this.prisma.organizationMember.deleteMany({
      where: { organizationId: orgId, userId },
    });
    return { message: 'Member removed', previousRole: target?.role };
  }

  async updateMemberRole(orgId: string, userId: string, role: OrgRole, actor?: Actor) {
    const target = await this.prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId: orgId, userId } }, select: { role: true } });
    if (!target) throw new NotFoundException('Member not found');
    await this.assertMayAssign(orgId, actor, role, target.role);
    if (target.role === OrgRole.OWNER && role !== OrgRole.OWNER) await this.assertNotLastOwner(orgId, userId);
    const updated = await this.prisma.organizationMember.update({
      where: { organizationId_userId: { organizationId: orgId, userId } },
      data: { role },
    });
    return { ...updated, previousRole: target.role }; // recorded in the audit log (IW-AUD-027)
  }

  /**
   * Only owners hand out or take away OWNER and ADMIN, so an admin cannot raise themselves or others
   * above their own level. Super admins may do anything.
   */
  private async assertMayAssign(orgId: string, actor: Actor | undefined, newRole: OrgRole | null, currentRole: OrgRole | null) {
    if (!actor || actor.isSuperAdmin) return;
    const me = await this.prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId: orgId, userId: actor.sub } }, select: { role: true } });
    if (me?.role === OrgRole.OWNER) return;
    const privileged = (r: OrgRole | null) => r === OrgRole.OWNER || r === OrgRole.ADMIN;
    if (privileged(newRole) || privileged(currentRole)) {
      throw new ForbiddenException('Only an owner can give, change or remove the Owner and Admin roles');
    }
  }

  /**
   * A link that sets the password takes over the whole account, so an organization may only make one for
   * an account that is its alone: not a super administrator, and not someone who also belongs to another
   * organization (anyone can add an existing email to their own organization). Super admins may.
   */
  private async assertAccountIsOurs(orgId: string, userId: string, actor: Actor | undefined) {
    if (actor?.isSuperAdmin) return;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isSuperAdmin: true, memberships: { where: { organizationId: { not: orgId } }, select: { organizationId: true }, take: 1 } },
    });
    if (!user) throw new NotFoundException('Member not found');
    if (user.isSuperAdmin || user.memberships.length) {
      throw new ForbiddenException('This person also belongs to another organization; only they or a super administrator can reset the password');
    }
  }

  /**
   * An existing account joins an organization only if nobody else has a claim on it (IW-AUD-014). Adding
   * it shows its profile, last sign-in and 2-step status to this organization's admins, and it was the
   * first step of taking the account over. An account that belongs to another organization, or a super
   * administrator, is added only by a super administrator. Someone whose only organization was this one
   * (removed earlier) may be added back.
   */
  private async assertMayAdopt(orgId: string, userId: string, actor: Actor | undefined) {
    if (actor?.isSuperAdmin) return;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isSuperAdmin: true, memberships: { where: { organizationId: { not: orgId } }, select: { organizationId: true }, take: 1 } },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.isSuperAdmin || user.memberships.length) {
      throw new ForbiddenException('This email already has an IronWatch account in another organization. Ask a super administrator to add it here.');
    }
  }

  /** An organization always keeps at least one owner. */
  private async assertNotLastOwner(orgId: string, userId: string) {
    const owners = await this.prisma.organizationMember.findMany({ where: { organizationId: orgId, role: OrgRole.OWNER, isActive: true }, select: { userId: true } });
    if (owners.length === 1 && owners[0].userId === userId) throw new BadRequestException('This is the last owner; make someone else owner first');
  }
}

type Actor = { sub: string; isSuperAdmin?: boolean };
