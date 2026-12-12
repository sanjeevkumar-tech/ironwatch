import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrgRole } from '@prisma/client';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { buildAccess } from '../../common/access/access-rules';
import { SecurityController } from './security.controller';
import { UsersService } from '../users/users.service';
import { AssetImportController } from '../assets/import/asset-import.controller';
import { VmwareController } from '../vmware/vmware.controller';
import { VmwareService } from '../vmware/vmware.service';
import { ProxmoxService } from '../proxmox/proxmox.service';
import { CustomersService, NO_SERVERS_SCOPE } from '../customers/customers.service';

/* eslint-disable @typescript-eslint/no-explicit-any */

// The metadata key RequireAssetAction writes (asset-action.guard.ts)
const ASSET_ACTION_KEY = 'assetAction';

const orgAdmin = { sub: 'u-admin', orgId: 'org-a', orgRole: OrgRole.ADMIN, isSuperAdmin: false } as any;
const superAdmin = { sub: 'u-super', orgId: 'org-a', orgRole: OrgRole.OWNER, isSuperAdmin: true } as any;

describe('IW-AUD-035: the platform-wide block and trust lists belong to super administrators', () => {
  const security = {
    listBlocked: jest.fn().mockResolvedValue([{ ip: '203.0.113.9' }]),
    listTrusted: jest.fn().mockResolvedValue([{ id: 't1', cidr: '150.129.234.34' }]),
    blockIp: jest.fn().mockResolvedValue({ ip: '203.0.113.9' }),
    unblockIp: jest.fn().mockResolvedValue({ ok: true }),
    addTrusted: jest.fn().mockResolvedValue({ id: 't2' }),
    removeTrusted: jest.fn().mockResolvedValue({ ok: true }),
  };
  const audit = { log: jest.fn() };
  const controller = new SecurityController(security as any, audit as any);
  beforeEach(() => jest.clearAllMocks());

  it('gives an organization admin empty lists and refuses every change', async () => {
    expect(await controller.blocked(orgAdmin)).toEqual([]);
    expect(await controller.trusted(orgAdmin)).toEqual([]);
    await expect(controller.block(orgAdmin, 'org-a', { ip: '203.0.113.9', reason: 'x' } as any)).rejects.toThrow(ForbiddenException);
    await expect(controller.unblock(orgAdmin, 'org-a', '150.129.234.34')).rejects.toThrow(ForbiddenException);
    await expect(controller.trust(orgAdmin, 'org-a', { cidr: '10.0.0.0/8' } as any)).rejects.toThrow(ForbiddenException);
    await expect(controller.untrust(orgAdmin, 'org-a', 't1')).rejects.toThrow(ForbiddenException);
    expect(security.blockIp).not.toHaveBeenCalled();
    expect(security.addTrusted).not.toHaveBeenCalled();
    expect(security.unblockIp).not.toHaveBeenCalled();
    expect(security.removeTrusted).not.toHaveBeenCalled();
  });

  it('lets a super administrator manage them, with the actor in the audit log', async () => {
    expect(await controller.blocked(superAdmin)).toHaveLength(1);
    await controller.trust(superAdmin, 'org-a', { cidr: '150.129.234.34', note: 'office' } as any);
    expect(security.addTrusted).toHaveBeenCalledWith('150.129.234.34', 'office', 'u-super');
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-super', action: 'IP_TRUST', resourceId: '150.129.234.34' }));
    await controller.unblock(superAdmin, 'org-a', '203.0.113.9');
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-super', action: 'IP_UNBLOCK' }));
  });
});

describe('IW-AUD-036: an organization admin cannot switch off or rename an account another organization relies on', () => {
  const shared = {
    id: 'u-b',
    isSuperAdmin: false,
    isActive: true,
    memberships: [
      { organizationId: 'org-a', role: OrgRole.MEMBER },
      { organizationId: 'org-b', role: OrgRole.OWNER },
    ],
  };
  const setup = () => {
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(shared), update: jest.fn().mockResolvedValue({ id: 'u-b', isActive: true }) },
      organizationMember: { findFirst: jest.fn().mockResolvedValue({ role: OrgRole.OWNER }), updateMany: jest.fn() },
    };
    return { prisma, svc: new UsersService(prisma as any) };
  };

  it('suspends only the membership in the admin organization, never the account', async () => {
    const { prisma, svc } = setup();
    const res = await svc.update('u-b', { isActive: false } as any, orgAdmin);
    expect(prisma.organizationMember.updateMany).toHaveBeenCalledWith({ where: { userId: 'u-b', organizationId: 'org-a' }, data: { isActive: false } });
    expect(prisma.user.update.mock.calls[0][0].data.isActive).toBeUndefined();
    expect(res.isActive).toBe(false);
  });

  it('refuses a new name or picture', async () => {
    const { prisma, svc } = setup();
    await expect(svc.update('u-b', { firstName: 'Mallory' } as any, orgAdmin)).rejects.toThrow(/another organization/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('a super administrator still switches the account itself off', async () => {
    const { prisma, svc } = setup();
    await svc.update('u-b', { isActive: false } as any, superAdmin);
    expect(prisma.user.update.mock.calls[0][0].data.isActive).toBe(false);
    expect(prisma.organizationMember.updateMany).not.toHaveBeenCalled();
  });
});

describe('IW-AUD-037 / IW-AUD-038: changing many servers and VM power need the right role and permission', () => {
  it('bulk update needs an admin', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AssetImportController.prototype.bulkUpdate)).toEqual([OrgRole.ADMIN]);
  });

  it('every VMware VM power route checks power on the host server', () => {
    for (const route of ['powerOnVM', 'powerOffVM', 'suspendVM', 'rebootVM', 'hostPowerAction'] as const) {
      expect(Reflect.getMetadata(ASSET_ACTION_KEY, VmwareController.prototype[route])).toEqual({ action: 'power', param: 'hostId' });
    }
    expect(Reflect.getMetadata(ASSET_ACTION_KEY, VmwareController.prototype.getVMs)).toEqual({ action: 'view', param: 'hostId' });
  });

  it('a VMware VM power action is refused for someone who may only look at the host', async () => {
    const host = { id: 'h1', ipAddress: '203.0.113.20', agentId: null, tags: [] };
    const access = { assertCan: jest.fn().mockRejectedValue(new ForbiddenException('no power')) };
    const credentials = { findByAsset: jest.fn() };
    const svc = new VmwareService({} as any, { findOne: jest.fn().mockResolvedValue(host) } as any, credentials as any, {} as any, access as any);
    await expect(svc.powerOffVM('vm-42', 'h1', 'org-a')).rejects.toThrow(ForbiddenException);
    expect(access.assertCan).toHaveBeenCalledWith(host, 'power');
    expect(credentials.findByAsset).not.toHaveBeenCalled(); // nothing was sent to the vCenter
  });

  it('the unified VMware route only finds VMs of this organization', async () => {
    const prisma = { vMwareVM: { findFirst: jest.fn().mockResolvedValue(null) } };
    const svc = new VmwareService(prisma as any, {} as any, {} as any, {} as any, {} as any);
    await expect(svc.hostOfVm('vm-other-org', 'org-a')).rejects.toThrow(NotFoundException);
    expect(prisma.vMwareVM.findFirst.mock.calls[0][0].where).toEqual({ id: 'vm-other-org', host: { asset: { organizationId: 'org-a' } } });
  });

  it('a Proxmox VM action checks power on the node server before any request', async () => {
    const asset = { id: 'n1', customerId: null, datacenter: 'WDC-80', rack: 'B-14', tags: [], suspendedAt: null };
    const prisma = { proxmoxVM: { findFirst: jest.fn().mockResolvedValue({ id: 'v1', vmId: 101, vmType: 'QEMU', node: { nodeName: 'pve1', clusterId: 'c1', asset } }) } };
    const access = { assertCan: jest.fn().mockRejectedValue(new ForbiddenException('no power')) };
    const svc = new ProxmoxService(prisma as any, {} as any, {} as any, access as any);
    const buildClient = jest.spyOn(svc as any, 'buildClient');
    await expect(svc.vmActionById('v1', 'org-a', 'stop')).rejects.toThrow(ForbiddenException);
    expect(access.assertCan).toHaveBeenCalledWith(asset, 'power');
    expect(buildClient).not.toHaveBeenCalled();
  });
});

describe('IW-AUD-040: removing the last access rule does not give access to every server', () => {
  const setup = (rulesBefore: number, rulesAfter: number, role: OrgRole = OrgRole.MEMBER) => {
    let deleted = false;
    const prisma = {
      accessPolicy: {
        findFirst: jest.fn().mockResolvedValue({ id: 'p1', organizationId: 'org-a', userId: 'u-m', groupId: null, scopeType: 'datacenter', scopeValues: ['WDC-80'] }),
        delete: jest.fn().mockImplementation(async () => {
          deleted = true;
        }),
        count: jest.fn().mockImplementation(async () => (deleted ? rulesAfter : rulesBefore)),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'p-none', ...data })),
      },
      staffGroupMember: { findMany: jest.fn().mockResolvedValue([]) },
      organizationMember: { findFirst: jest.fn().mockResolvedValue({ role }) },
    };
    const audit = { log: jest.fn() };
    return { prisma, svc: new CustomersService(prisma as any, {} as any, audit as any, {} as any) };
  };

  it('adds a "no servers" rule when a limited member loses their last one', async () => {
    const { prisma, svc } = setup(1, 0);
    await svc.removePolicy('org-a', 'p1', { sub: 'u-admin', orgId: 'org-a' });
    expect(prisma.accessPolicy.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'u-m', scopeType: NO_SERVERS_SCOPE, scopeValues: [] }) });
  });

  it('adds nothing when another rule still applies, or for someone who was not limited', async () => {
    const still = setup(2, 1);
    await still.svc.removePolicy('org-a', 'p1', { sub: 'u-admin', orgId: 'org-a' });
    expect(still.prisma.accessPolicy.create).not.toHaveBeenCalled();
  });

  it('deleting the "no servers" rule itself is the deliberate way to give full access', async () => {
    const { prisma, svc } = setup(1, 0);
    prisma.accessPolicy.findFirst.mockResolvedValue({ id: 'p-none', organizationId: 'org-a', userId: 'u-m', groupId: null, scopeType: NO_SERVERS_SCOPE, scopeValues: [] });
    await svc.removePolicy('org-a', 'p-none', { sub: 'u-admin', orgId: 'org-a' });
    expect(prisma.accessPolicy.create).not.toHaveBeenCalled();
  });

  it('a "no servers" rule matches no server at all', () => {
    const access = buildAccess({ role: 'MEMBER', isSuperAdmin: false, policies: [{ scopeType: NO_SERVERS_SCOPE, scopeValues: [], actions: ['view'] }] });
    expect(access.unrestricted).toBe(false);
    expect(access.where).toEqual({ OR: [{ id: { in: [] } }] });
    expect(access.can({ id: 'any', datacenter: 'WDC-80', tags: [] }, 'view')).toBe(false);
  });
});
