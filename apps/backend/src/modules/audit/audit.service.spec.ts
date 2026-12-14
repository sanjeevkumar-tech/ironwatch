import { OrgRole } from '@prisma/client';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { AuditController } from './audit.controller';
import { AuditService, auditRetentionDays } from './audit.service';

function setup() {
  const prisma = {
    auditLog: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({}),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ removed: 12 }]),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { prisma, svc: new AuditService(prisma as any) };
}

describe('Audit log (IW-AUD-061)', () => {
  it('is readable by administrators only', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, AuditController.prototype.findAll);
    expect(roles).toEqual([OrgRole.ADMIN]);
  });

  it('shows who did it, also after the account was deleted', async () => {
    const { prisma, svc } = setup();
    prisma.auditLog.findMany.mockResolvedValue([
      { id: 'a', action: 'LOGIN', user: { id: 'u1', email: 'pooja@webyne.com', username: 'pooja' }, actorLabel: null },
      { id: 'b', action: 'USER_DELETE', user: null, actorLabel: 'gone@webyne.com' },
      { id: 'c', action: 'AGENT_CONNECTED', user: null, actorLabel: null },
    ]);
    prisma.auditLog.count.mockResolvedValue(3);

    const res = await svc.findAll('org-1', { page: 1, limit: 25, skip: 0 } as never);

    expect(res.items.map((r) => [r.userUsername, r.userEmail])).toEqual([
      ['pooja', 'pooja@webyne.com'],
      [undefined, 'gone@webyne.com'],
      [undefined, undefined],
    ]);
  });

  it('filters by resource id and searches action, resource, address and person, within the organization', async () => {
    const { prisma, svc } = setup();
    await svc.findAll('org-1', { page: 1, limit: 25, skip: 0 } as never, { resourceId: 'asset-9', search: ' pooja ' });
    const where = prisma.auditLog.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ orgId: 'org-1', resourceId: 'asset-9' });
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { action: { contains: 'pooja', mode: 'insensitive' } },
        { actorLabel: { contains: 'pooja', mode: 'insensitive' } },
      ]),
    );
  });

  it('keeps rows 365 days by default, never fewer than 90, and for ever with 0', () => {
    expect(auditRetentionDays(undefined)).toBe(365);
    expect(auditRetentionDays('')).toBe(365);
    expect(auditRetentionDays('730')).toBe(730);
    expect(auditRetentionDays('7')).toBe(90);
    expect(auditRetentionDays('0')).toBe(0);
    expect(auditRetentionDays('-5')).toBe(365);
    expect(auditRetentionDays('abc')).toBe(365);
  });

  it('prunes old rows only through the database function', async () => {
    const { prisma, svc } = setup();
    const before = process.env.AUDIT_RETENTION_DAYS;
    process.env.AUDIT_RETENTION_DAYS = '200';
    try {
      await expect(svc.pruneOld()).resolves.toBe(12);
      const [sql, days] = prisma.$queryRaw.mock.calls[0];
      expect(sql.join('?')).toContain('prune_audit_logs(');
      expect(days).toBe(200);

      process.env.AUDIT_RETENTION_DAYS = '0';
      prisma.$queryRaw.mockClear();
      await expect(svc.pruneOld()).resolves.toBe(0);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env.AUDIT_RETENTION_DAYS;
      else process.env.AUDIT_RETENTION_DAYS = before;
    }
  });
});
