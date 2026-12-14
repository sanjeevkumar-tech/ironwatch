import { OrgRole } from '@prisma/client';
import { AlertingService } from './alerting.service';

describe('Alert rules stay inside the organization and with their owners (IW-AUD-048)', () => {
  const ruleRow = { id: 'r1', name: 'CPU', organizationId: 'o1', createdById: 'author', isActive: true, condition: 'GREATER_THAN', threshold: 90, severity: 'WARNING', channelIds: [], assetFilters: {}, metricType: null, cooldownMinutes: 15, evaluationWindow: 5, createdAt: new Date(), description: null, _count: { events: 0 }, events: [] };
  function setup() {
    const prisma = {
      alertChannel: { count: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((c) => c.startsWith('own-')).length) },
      asset: { findFirst: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === 'own-server' ? { id: 'own-server' } : null)) },
      alertRule: {
        create: jest.fn(async ({ data }: { data: object }) => ({ ...ruleRow, ...data })),
        update: jest.fn(async ({ data }: { data: object }) => ({ ...ruleRow, ...data })),
        findFirst: jest.fn(async ({ where }: { where: { createdById?: string } }) => (where.createdById && where.createdById !== 'author' ? null : ruleRow)),
      },
    };
    return { prisma, svc: new AlertingService(prisma as never, {} as never, {} as never) };
  }
  const base = { name: 'CPU', operator: 'gt' as const, threshold: 90 };

  it('refuses channels and servers of another organization', async () => {
    const { svc, prisma } = setup();
    await expect(svc.createRule('o1', { ...base, channelIds: ['own-1', 'theirs-9'] }, 'u1')).rejects.toThrow('channels does not exist in this organization');
    await expect(svc.createRule('o1', { ...base, assetId: 'their-server' }, 'u1')).rejects.toThrow('server does not exist in this organization');
    expect(prisma.alertRule.create).not.toHaveBeenCalled();
    await expect(svc.createRule('o1', { ...base, channelIds: ['own-1', 'own-1'], assetId: 'own-server' }, 'u1')).resolves.toBeTruthy();
  });

  it('lets a member change only the rules they made', async () => {
    const { svc, prisma } = setup();
    const member = { sub: 'someone-else', orgRole: OrgRole.MEMBER };
    await expect(svc.updateRule('r1', 'o1', { enabled: false }, member)).rejects.toThrow('someone else made');
    await expect(svc.updateRule('r1', 'o1', { channelIds: ['own-2'] }, member)).rejects.toThrow('someone else made');
    expect(prisma.alertRule.update).not.toHaveBeenCalled();
    await expect(svc.updateRule('r1', 'o1', { threshold: 95 }, { sub: 'author', orgRole: OrgRole.MEMBER })).resolves.toBeTruthy();
  });

  it('lets owners and admins change any rule of the organization', async () => {
    const { svc } = setup();
    await expect(svc.updateRule('r1', 'o1', { enabled: false }, { sub: 'boss', orgRole: OrgRole.ADMIN })).resolves.toBeTruthy();
    await expect(svc.updateRule('r1', 'o1', { enabled: false }, { sub: 'root', isSuperAdmin: true })).resolves.toBeTruthy();
  });

  it('checks channels on update too', async () => {
    const { svc } = setup();
    await expect(svc.updateRule('r1', 'o1', { channels: ['theirs-1'] }, { sub: 'author', orgRole: OrgRole.MEMBER })).rejects.toThrow('does not exist in this organization');
  });
});
