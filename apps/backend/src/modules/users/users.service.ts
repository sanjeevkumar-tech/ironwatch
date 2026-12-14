import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { AuthProvider, OrgRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate, sortOf } from '../../common/dto/pagination.dto';

/** Columns a user list may be sorted by: never password, 2-step or token fields (IW-AUD-051). */
const USER_SORT_FIELDS = ['createdAt', 'updatedAt', 'email', 'username', 'firstName', 'lastName', 'lastLoginAt'] as const;
import { CreateUserDto, UpdateUserDto } from './dto/user.dto';

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService) {}

  async findAll(pagination: PaginationDto, actor?: Actor) {
    const search = pagination.search;
    // Org admins see the people of their own organization; super admins see everyone
    const inOrg = actor && !actor.isSuperAdmin ? { memberships: { some: { organizationId: actor.orgId ?? '-' } } } : {};
    const where = search
      ? {
          ...inOrg,
          OR: [
            { email: { contains: search, mode: 'insensitive' as const } },
            { username: { contains: search, mode: 'insensitive' as const } },
            { firstName: { contains: search, mode: 'insensitive' as const } },
            { lastName: { contains: search, mode: 'insensitive' as const } },
          ],
        }
      : inOrg;

    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          email: true,
          username: true,
          firstName: true,
          lastName: true,
          avatarUrl: true,
          isActive: true,
          isSuperAdmin: true,
          mfaEnabled: true,
          lastLoginAt: true,
          authProvider: true,
          createdAt: true,
          updatedAt: true,
          ...(actor && !actor.isSuperAdmin && { memberships: { where: { organizationId: actor.orgId ?? '-' }, select: { isActive: true } } }),
        },
        orderBy: sortOf(pagination, USER_SORT_FIELDS),
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    // Inside an organization, a suspended membership shows as inactive
    const rows = items.map(({ memberships, ...u }: (typeof items)[number] & { memberships?: { isActive: boolean }[] }) => ({
      ...u,
      isActive: u.isActive && (memberships?.[0]?.isActive ?? true),
    }));
    return paginate(rows, total, pagination);
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        username: true,
        firstName: true,
        lastName: true,
        avatarUrl: true,
        isActive: true,
        isSuperAdmin: true,
        mfaEnabled: true,
        lastLoginAt: true,
        authProvider: true,
        createdAt: true,
        updatedAt: true,
        memberships: {
          include: { organization: { select: { id: true, name: true, slug: true } } },
        },
      },
    });

    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  /** A user the caller may manage: same organization (or self); super admins any. */
  async findOneFor(id: string, actor: Actor) {
    const user = await this.findOne(id);
    if (actor.isSuperAdmin || id === actor.sub) return user;
    if (!user.memberships.some((m) => m.organizationId === actor.orgId)) throw new NotFoundException('User not found');
    return { ...user, memberships: user.memberships.filter((m) => m.organizationId === actor.orgId) };
  }

  async create(dto: CreateUserDto, actor?: Actor) {
    if (actor && !actor.isSuperAdmin) {
      if (dto.isSuperAdmin) throw new ForbiddenException('Only a super administrator can create super administrators');
      if (!actor.orgId) throw new ForbiddenException('No organization selected');
      await this.assertMayGrant(actor, dto.role ?? OrgRole.MEMBER, null);
    }
    if (dto.role === OrgRole.CUSTOMER) await this.assertCustomer(dto.customerId, actor?.orgId);
    const existing = await this.prisma.user.findFirst({
      where: {
        OR: [
          { email: dto.email.toLowerCase() },
          { username: dto.username },
        ],
      },
    });

    if (existing) {
      throw new BadRequestException('User with this email or username already exists');
    }

    const passwordHash = await argon2.hash(dto.password);

    return this.prisma.user.create({
      data: {
        email: dto.email.toLowerCase(),
        username: dto.username,
        passwordHash,
        firstName: dto.firstName,
        lastName: dto.lastName,
        isActive: dto.isActive ?? true,
        isSuperAdmin: actor && !actor.isSuperAdmin ? false : dto.isSuperAdmin ?? false,
        emailVerified: true,
        // New people join the creating admin's organization straight away
        ...(actor?.orgId && {
          memberships: {
            create: {
              organizationId: actor.orgId,
              role: dto.role ?? OrgRole.MEMBER,
              invitedById: actor.sub,
              ...(dto.role === OrgRole.CUSTOMER && { customerId: dto.customerId }),
            },
          },
        }),
      },
      select: {
        id: true,
        email: true,
        username: true,
        firstName: true,
        lastName: true,
        isActive: true,
        isSuperAdmin: true,
        createdAt: true,
      },
    });
  }

  async update(id: string, dto: UpdateUserDto, actor?: Actor) {
    const requesterId = actor?.sub;
    const target = await this.findOne(id);
    if (actor && !actor.isSuperAdmin) await this.assertMayManage(actor, target);
    if (actor && !actor.isSuperAdmin && dto.isSuperAdmin !== undefined) throw new ForbiddenException('Only a super administrator can change super administrator rights');

    if (dto.isActive === false) {
      if (requesterId && id === requesterId) {
        throw new BadRequestException('You cannot deactivate your own account');
      }
      if (target.isSuperAdmin) {
        const activeSuperAdmins = await this.prisma.user.count({ where: { isSuperAdmin: true, isActive: true } });
        if (activeSuperAdmins <= 1) {
          throw new BadRequestException('Cannot deactivate the last active super admin');
        }
      }
    }

    // Someone who also belongs to another organization: the account is not this organization's to switch
    // off or rename (IW-AUD-036). "Inactive" then means inactive here: their membership is suspended.
    const sharedAccount = !!actor && !actor.isSuperAdmin && id !== actor.sub && target.memberships.some((m) => m.organizationId !== actor.orgId);
    if (sharedAccount && (dto.firstName !== undefined || dto.lastName !== undefined || dto.avatarUrl !== undefined)) {
      throw new ForbiddenException('This person also belongs to another organization; only they or a super administrator can change their name or picture');
    }
    let memberActive: boolean | undefined;
    if (sharedAccount && dto.isActive !== undefined) {
      await this.prisma.organizationMember.updateMany({ where: { userId: id, organizationId: actor!.orgId }, data: { isActive: dto.isActive } });
      memberActive = dto.isActive;
    }

    const data: Record<string, unknown> = {};
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;
    if (dto.isActive !== undefined && !sharedAccount) data.isActive = dto.isActive;
    if (dto.isSuperAdmin !== undefined) data.isSuperAdmin = dto.isSuperAdmin;
    if (dto.avatarUrl !== undefined) data.avatarUrl = dto.avatarUrl;

    if (dto.password) {
      if (actor && !actor.isSuperAdmin && id !== actor.sub && target.memberships.some((m) => m.organizationId !== actor.orgId)) {
        throw new ForbiddenException('This person also belongs to another organization; only they or a super administrator can change their password');
      }
      data.passwordHash = await argon2.hash(dto.password);
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data,
      select: {
        id: true,
        email: true,
        username: true,
        firstName: true,
        lastName: true,
        isActive: true,
        isSuperAdmin: true,
        updatedAt: true,
      },
    });
    return memberActive === undefined ? updated : { ...updated, isActive: updated.isActive && memberActive };
  }

  async remove(id: string, actor: Actor) {
    if (id === actor.sub) {
      throw new BadRequestException('Cannot delete your own account');
    }
    const target = await this.findOne(id);
    if (!actor.isSuperAdmin) {
      await this.assertMayManage(actor, target);
      // People in other organizations too only leave this one; their account stays
      if (target.memberships.some((m) => m.organizationId !== actor.orgId)) {
        await this.prisma.organizationMember.deleteMany({ where: { userId: id, organizationId: actor.orgId } });
        return { message: 'User removed from this organization' };
      }
    }
    await this.prisma.user.delete({ where: { id } });
    return { message: 'User deleted successfully' };
  }

  /**
   * An org admin may manage a person of their own organization who is not a super admin, not above them,
   * and (for password or account changes) not also a member elsewhere, so no one can take over an account
   * that other organizations rely on.
   */
  private async assertMayManage(actor: Actor, target: { id: string; isSuperAdmin: boolean; memberships: Array<{ organizationId: string; role: OrgRole }> }) {
    const here = target.memberships.find((m) => m.organizationId === actor.orgId);
    if (!here) throw new NotFoundException('User not found');
    if (target.isSuperAdmin) throw new ForbiddenException('Super administrators can only be changed by a super administrator');
    await this.assertMayGrant(actor, null, here.role);
  }

  /** Only owners create, change or remove owners and admins. */
  private async assertMayGrant(actor: Actor, newRole: OrgRole | null, currentRole: OrgRole | null) {
    const me = await this.prisma.organizationMember.findFirst({ where: { userId: actor.sub, organizationId: actor.orgId, isActive: true }, select: { role: true } });
    if (me?.role === OrgRole.OWNER) return;
    const privileged = (r: OrgRole | null) => r === OrgRole.OWNER || r === OrgRole.ADMIN;
    if (privileged(newRole) || privileged(currentRole)) throw new ForbiddenException('Only an owner can create or change owners and admins');
  }

  private async assertCustomer(customerId: string | undefined, orgId: string | undefined) {
    if (!customerId) throw new BadRequestException('A customer portal user needs a customer');
    const c = await this.prisma.customer.findFirst({ where: { id: customerId, ...(orgId && { organizationId: orgId }) }, select: { id: true } });
    if (!c) throw new BadRequestException('Customer not found');
  }

  async findByEmail(email: string) {
    return this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
  }

}

type Actor = { sub: string; orgId?: string; isSuperAdmin?: boolean };
