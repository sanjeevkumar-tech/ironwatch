import { ConflictException, BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { OrgRole } from '@prisma/client';
import { randomInt } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { AuditService } from '../audit/audit.service';
import { ConsoleShareService } from '../console-share/console-share.service';
import { ASSET_ACTIONS } from '../../common/access/access-rules';

export const CUSTOMER_ACTIONS = ['view', 'hardware', 'power', 'kvm'] as const;
export const SCOPE_TYPES = ['all', 'customer', 'datacenter', 'rack', 'tag', 'assets'] as const;

/**
 * Scope of the rule IronWatch adds when a restricted person loses their last access rule: it matches no
 * server, so taking rules away never turns limited access into full access (IW-AUD-040). An admin who
 * really wants to give full access deletes this rule on purpose.
 */
export const NO_SERVERS_SCOPE = 'none';

type Actor = { sub: string; orgId?: string; isSuperAdmin?: boolean };

/** 16 characters from letters and digits, at least one of each kind. */
function strongPassword(): string {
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
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly shares: ConsoleShareService,
  ) {}

  list(orgId: string) {
    return this.prisma.customer.findMany({
      where: { organizationId: orgId },
      orderBy: { name: 'asc' },
      include: { _count: { select: { assets: true, members: true } } },
    });
  }

  private async own(id: string, orgId: string) {
    const c = await this.prisma.customer.findFirst({ where: { id, organizationId: orgId } });
    if (!c) throw new NotFoundException('Customer not found');
    return c;
  }

  async get(id: string, orgId: string) {
    await this.own(id, orgId);
    return this.prisma.customer.findUnique({
      where: { id },
      include: {
        assets: { select: { id: true, hostname: true, ipAddress: true, status: true, vendor: true, model: true }, orderBy: { hostname: 'asc' } },
        members: { select: { id: true, isActive: true, joinedAt: true, user: { select: { id: true, email: true, username: true, firstName: true, lastName: true, lastLoginAt: true, mfaEnabled: true } } } },
      },
    });
  }

  private cleanPermissions(p?: string[]) {
    if (!p) return undefined;
    const bad = p.filter((x) => !(CUSTOMER_ACTIONS as readonly string[]).includes(x));
    if (bad.length) throw new BadRequestException(`Customers can only be given: ${CUSTOMER_ACTIONS.join(', ')}`);
    return [...new Set(['view', ...p])];
  }

  async create(orgId: string, dto: { name: string; externalRef?: string; email?: string; notes?: string; permissions?: string[] }, actor: Actor) {
    const exists = await this.prisma.customer.findFirst({ where: { organizationId: orgId, name: { equals: dto.name.trim(), mode: 'insensitive' } } });
    if (exists) throw new BadRequestException('A customer with this name already exists');
    const c = await this.prisma.customer.create({
      data: { organizationId: orgId, name: dto.name.trim(), externalRef: dto.externalRef?.trim() || null, email: dto.email?.trim() || null, notes: dto.notes, permissions: this.cleanPermissions(dto.permissions) },
    });
    await this.audit.log({ orgId, userId: actor.sub, action: 'CUSTOMER_CREATE', resource: 'customer', resourceId: c.id, newValue: { name: c.name } });
    return c;
  }

  async update(id: string, orgId: string, dto: { name?: string; externalRef?: string; email?: string; notes?: string; permissions?: string[]; isActive?: boolean }, actor: Actor) {
    await this.own(id, orgId);
    const c = await this.prisma.customer.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        ...(dto.externalRef !== undefined && { externalRef: dto.externalRef.trim() || null }),
        ...(dto.email !== undefined && { email: dto.email.trim() || null }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
        ...(dto.permissions !== undefined && { permissions: this.cleanPermissions(dto.permissions) }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      },
    });
    await this.audit.log({ orgId, userId: actor.sub, action: 'CUSTOMER_UPDATE', resource: 'customer', resourceId: id, newValue: { ...dto } });
    return c;
  }

  /** Servers go back to "no customer"; the customer's portal users lose all access. */
  async remove(id: string, orgId: string, actor: Actor) {
    const c = await this.own(id, orgId);
    const open = await this.prisma.service.count({ where: { customerId: id, status: { not: 'TERMINATED' } } });
    if (open) throw new ConflictException(`This customer has ${open} open service${open === 1 ? '' : 's'}; end ${open === 1 ? 'it' : 'them'} first`);
    await this.prisma.$transaction([
      this.prisma.organizationMember.updateMany({ where: { customerId: id, organizationId: orgId }, data: { isActive: false } }),
      // Ended services go with the customer (their servers were already taken back)
      this.prisma.service.deleteMany({ where: { customerId: id } }),
      this.prisma.customer.delete({ where: { id } }),
    ]);
    await this.audit.log({ orgId, userId: actor.sub, action: 'CUSTOMER_DELETE', resource: 'customer', resourceId: id, oldValue: { name: c.name } });
    return { deleted: true };
  }

  /** Gives servers to a customer (or takes them away). Only servers of this organization. */
  async assign(id: string, orgId: string, assetIds: string[], assign: boolean, actor: Actor) {
    await this.own(id, orgId);
    const ids = [...new Set(assetIds)].slice(0, 2000);
    const r = await this.prisma.asset.updateMany({
      where: { id: { in: ids }, organizationId: orgId, ...(assign ? {} : { customerId: id }) },
      data: { customerId: assign ? id : null },
    });
    await this.audit.log({ orgId, userId: actor.sub, action: assign ? 'CUSTOMER_ASSIGN_SERVERS' : 'CUSTOMER_UNASSIGN_SERVERS', resource: 'customer', resourceId: id, newValue: { count: r.count } });
    return { updated: r.count };
  }

  /** Portal login for the customer. The password is generated and returned once. */
  async addPortalUser(id: string, orgId: string, dto: { email: string; username?: string; firstName?: string; lastName?: string }, actor: Actor) {
    const c = await this.own(id, orgId);
    const email = dto.email.trim().toLowerCase();
    const username = (dto.username?.trim() || email.split('@')[0].replace(/[^a-zA-Z0-9_.-]/g, '')).slice(0, 50) || `customer${randomInt(1e6)}`;
    const password = strongPassword();
    const user = await this.users.create({ email, username, password, firstName: dto.firstName, lastName: dto.lastName, role: OrgRole.CUSTOMER, customerId: c.id }, actor);
    await this.audit.log({ orgId, userId: actor.sub, action: 'CUSTOMER_PORTAL_USER_CREATE', resource: 'customer', resourceId: id, newValue: { email } });
    return { user, password };
  }

  /** Staff override of a billing suspension: a suspended server can be looked at by its customer, not powered or opened. */
  async setSuspension(assetId: string, orgId: string, suspended: boolean, reason: string | undefined, actor: Actor) {
    const r = await this.prisma.asset.updateMany({
      where: { id: assetId, organizationId: orgId },
      data: suspended ? { suspendedAt: new Date(), suspendReason: reason?.trim().slice(0, 200) || 'Suspended by staff' } : { suspendedAt: null, suspendReason: null },
    });
    if (!r.count) throw new NotFoundException('Asset not found');
    if (suspended) await this.shares.endForAsset(assetId, 'The server was suspended');
    await this.audit.log({ orgId, userId: actor.sub, action: suspended ? 'SERVER_SUSPEND' : 'SERVER_UNSUSPEND', resource: 'asset', resourceId: assetId, newValue: { reason: reason ?? null } });
    return { suspended };
  }

  /** Ends a portal user's access in this organization. */
  async removePortalUser(id: string, orgId: string, userId: string, actor: Actor) {
    await this.own(id, orgId);
    const r = await this.prisma.organizationMember.deleteMany({ where: { organizationId: orgId, userId, customerId: id, role: OrgRole.CUSTOMER } });
    if (!r.count) throw new NotFoundException('Portal user not found');
    await this.prisma.session.updateMany({ where: { userId }, data: { isActive: false } });
    await this.prisma.refreshToken.updateMany({ where: { userId }, data: { isRevoked: true } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'CUSTOMER_PORTAL_USER_REMOVE', resource: 'customer', resourceId: id, oldValue: { userId } });
    return { removed: true };
  }

  // ── Staff groups ────────────────────────────────────────────────────────────

  async groups(orgId: string) {
    const groups = await this.prisma.staffGroup.findMany({
      where: { organizationId: orgId },
      orderBy: { name: 'asc' },
      include: { members: { select: { userId: true } }, _count: { select: { policies: true } } },
    });
    const users = await this.prisma.user.findMany({
      where: { id: { in: groups.flatMap((g) => g.members.map((m) => m.userId)) } },
      select: { id: true, email: true, username: true, firstName: true, lastName: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    return groups.map(({ members, _count, ...g }) => ({ ...g, policies: _count.policies, members: members.map((m) => byId.get(m.userId)).filter(Boolean) }));
  }

  async createGroup(orgId: string, dto: { name: string; description?: string }, actor: Actor) {
    const name = dto.name.trim();
    if (await this.prisma.staffGroup.findFirst({ where: { organizationId: orgId, name: { equals: name, mode: 'insensitive' } } })) throw new ConflictException('A group with this name exists');
    const g = await this.prisma.staffGroup.create({ data: { organizationId: orgId, name, description: dto.description?.trim() || null } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'STAFF_GROUP_CREATE', resource: 'staff-group', resourceId: g.id, newValue: { name } });
    return g;
  }

  async updateGroup(id: string, orgId: string, dto: { name?: string; description?: string }, actor: Actor) {
    await this.ownGroup(id, orgId);
    const g = await this.prisma.staffGroup.update({
      where: { id },
      data: { ...(dto.name?.trim() && { name: dto.name.trim() }), ...(dto.description !== undefined && { description: dto.description.trim() || null }) },
    });
    await this.audit.log({ orgId, userId: actor.sub, action: 'STAFF_GROUP_UPDATE', resource: 'staff-group', resourceId: id, newValue: dto });
    return g;
  }

  async removeGroup(id: string, orgId: string, actor: Actor) {
    const g = await this.ownGroup(id, orgId);
    const members = (await this.prisma.staffGroupMember.findMany({ where: { groupId: id }, select: { userId: true } })).map((m) => m.userId);
    const limited = await this.withRules(orgId, members);
    await this.prisma.staffGroup.delete({ where: { id } });
    await this.keepLimited(orgId, limited, actor);
    await this.audit.log({ orgId, userId: actor.sub, action: 'STAFF_GROUP_DELETE', resource: 'staff-group', resourceId: id, oldValue: { name: g.name } });
    return { deleted: true };
  }

  /** Only Members and Viewers: owners and admins always have full access, and customers use the portal. */
  async addGroupMember(id: string, orgId: string, userId: string, actor: Actor) {
    await this.ownGroup(id, orgId);
    const m = await this.prisma.organizationMember.findFirst({ where: { organizationId: orgId, userId, isActive: true }, select: { role: true } });
    if (!m) throw new NotFoundException('That person is not in this organization');
    if (m.role !== OrgRole.MEMBER && m.role !== OrgRole.VIEWER) throw new BadRequestException('Groups are for Members and Viewers');
    await this.prisma.staffGroupMember.upsert({ where: { groupId_userId: { groupId: id, userId } }, create: { groupId: id, userId }, update: {} });
    await this.audit.log({ orgId, userId: actor.sub, action: 'STAFF_GROUP_ADD', resource: 'staff-group', resourceId: id, newValue: { userId } });
    return { added: true };
  }

  async removeGroupMember(id: string, orgId: string, userId: string, actor: Actor) {
    await this.ownGroup(id, orgId);
    const limited = await this.withRules(orgId, [userId]);
    await this.prisma.staffGroupMember.deleteMany({ where: { groupId: id, userId } });
    await this.keepLimited(orgId, limited, actor);
    await this.audit.log({ orgId, userId: actor.sub, action: 'STAFF_GROUP_REMOVE', resource: 'staff-group', resourceId: id, oldValue: { userId } });
    return { removed: true };
  }

  private async ownGroup(id: string, orgId: string) {
    const g = await this.prisma.staffGroup.findFirst({ where: { id, organizationId: orgId } });
    if (!g) throw new NotFoundException('Group not found');
    return g;
  }

  // ── Staff access policies ───────────────────────────────────────────────────

  /** How many access rules apply to a person here: their own plus those of their groups. */
  private rulesOf(orgId: string, userId: string) {
    return this.prisma.accessPolicy.count({
      where: { organizationId: orgId, OR: [{ userId }, { group: { organizationId: orgId, members: { some: { userId } } } }] },
    });
  }

  /** The people among userIds whose access is limited by at least one rule right now. */
  private async withRules(orgId: string, userIds: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const u of [...new Set(userIds)]) if ((await this.rulesOf(orgId, u)) > 0) out.push(u);
    return out;
  }

  /** After a removal: a Member or Viewer who was limited and now has no rule gets a "no servers" rule. */
  private async keepLimited(orgId: string, wereLimited: string[], actor: Actor) {
    for (const userId of wereLimited) {
      if ((await this.rulesOf(orgId, userId)) > 0) continue;
      const m = await this.prisma.organizationMember.findFirst({ where: { organizationId: orgId, userId }, select: { role: true } });
      if (m?.role !== OrgRole.MEMBER && m?.role !== OrgRole.VIEWER) continue;
      const p = await this.prisma.accessPolicy.create({
        data: {
          organizationId: orgId,
          userId,
          scopeType: NO_SERVERS_SCOPE,
          scopeValues: [],
          actions: ['view'],
          note: 'No servers: their last access rule was removed. Delete this rule to give them access to every server.',
          createdById: actor.sub,
        },
      });
      await this.audit.log({ orgId, userId: actor.sub, action: 'ACCESS_POLICY_CREATE', resource: 'access-policy', resourceId: p.id, newValue: { userId, scopeType: NO_SERVERS_SCOPE, reason: 'last rule removed' } });
    }
  }

  policies(orgId: string, userId?: string, groupId?: string) {
    return this.prisma.accessPolicy.findMany({ where: { organizationId: orgId, ...(userId && { userId }), ...(groupId && { groupId }) }, orderBy: { createdAt: 'asc' } });
  }

  async addPolicy(orgId: string, dto: { userId?: string; groupId?: string; scopeType: string; scopeValues?: string[]; actions: string[]; note?: string }, actor: Actor) {
    if (!!dto.userId === !!dto.groupId) throw new BadRequestException('Give either a person or a group');
    if (dto.groupId) {
      if (!(await this.prisma.staffGroup.findFirst({ where: { id: dto.groupId, organizationId: orgId } }))) throw new NotFoundException('Group not found');
    } else {
      const m = await this.prisma.organizationMember.findFirst({ where: { organizationId: orgId, userId: dto.userId, isActive: true }, select: { role: true } });
      if (!m) throw new NotFoundException('That person is not in this organization');
      if (m.role !== OrgRole.MEMBER && m.role !== OrgRole.VIEWER) throw new BadRequestException('Access limits apply to Members and Viewers; owners and admins always have full access');
    }
    if (!(SCOPE_TYPES as readonly string[]).includes(dto.scopeType)) throw new BadRequestException(`Scope must be one of: ${SCOPE_TYPES.join(', ')}`);
    const values = (dto.scopeValues ?? []).map((v) => v.trim()).filter(Boolean).slice(0, 200);
    if (dto.scopeType !== 'all' && !values.length) throw new BadRequestException('Name at least one customer, data center, rack, tag or server');
    if (dto.scopeType === 'customer') {
      const n = await this.prisma.customer.count({ where: { organizationId: orgId, id: { in: values } } });
      if (n !== values.length) throw new BadRequestException('Unknown customer');
    }
    if (dto.scopeType === 'assets') {
      const n = await this.prisma.asset.count({ where: { organizationId: orgId, id: { in: values } } });
      if (n !== values.length) throw new BadRequestException('Unknown server');
    }
    const actions = [...new Set(['view', ...dto.actions])];
    const bad = actions.filter((a) => !(ASSET_ACTIONS as readonly string[]).includes(a));
    if (bad.length) throw new BadRequestException(`Unknown action: ${bad.join(', ')}`);
    const p = await this.prisma.accessPolicy.create({ data: { organizationId: orgId, userId: dto.userId ?? null, groupId: dto.groupId ?? null, scopeType: dto.scopeType, scopeValues: values, actions, note: dto.note?.slice(0, 200), createdById: actor.sub } });
    await this.audit.log({ orgId, userId: actor.sub, action: 'ACCESS_POLICY_CREATE', resource: 'access-policy', resourceId: p.id, newValue: { userId: dto.userId, groupId: dto.groupId, scopeType: dto.scopeType, scopeValues: values, actions } });
    return p;
  }

  async removePolicy(orgId: string, id: string, actor: Actor) {
    const p = await this.prisma.accessPolicy.findFirst({ where: { id, organizationId: orgId } });
    if (!p) throw new NotFoundException('Access rule not found');
    // Deleting the "no servers" rule itself is the deliberate way to give full access
    const affected = p.scopeType === NO_SERVERS_SCOPE ? [] : p.userId ? [p.userId] : (await this.prisma.staffGroupMember.findMany({ where: { groupId: p.groupId ?? '-' }, select: { userId: true } })).map((m) => m.userId);
    const limited = await this.withRules(orgId, affected);
    await this.prisma.accessPolicy.delete({ where: { id } });
    await this.keepLimited(orgId, limited, actor);
    await this.audit.log({ orgId, userId: actor.sub, action: 'ACCESS_POLICY_DELETE', resource: 'access-policy', resourceId: id, oldValue: { userId: p.userId, scopeType: p.scopeType, scopeValues: p.scopeValues } });
    return { removed: true };
  }
}
