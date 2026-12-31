import { MaintenanceService } from './maintenance.service';

describe('MaintenanceService', () => {
  const hour = 3_600_000;
  const win = (over: Record<string, unknown>) => ({
    id: 'w',
    organizationId: 'o1',
    title: 'Work',
    startsAt: new Date(Date.now() - hour),
    endsAt: new Date(Date.now() + hour),
    scopeType: 'all',
    scopeValues: [],
    cancelledAt: null,
    ...over,
  });
  let prisma: { maintenanceWindow: Record<string, jest.Mock>; asset: Record<string, jest.Mock> };
  let service: MaintenanceService;
  const emitToOrg = jest.fn();

  beforeEach(() => {
    prisma = {
      maintenanceWindow: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn(({ data }) => Promise.resolve({ id: 'new', ...data })), findFirst: jest.fn(), update: jest.fn(({ data }) => Promise.resolve(data)) },
      asset: { count: jest.fn().mockResolvedValue(2) },
    };
    service = new MaintenanceService(prisma as never, { assertUnrestricted: jest.fn() } as never, { log: jest.fn() } as never, { emitToOrg } as never);
  });

  it('covers servers by data center, rack, tag or a list, like access policies', async () => {
    prisma.maintenanceWindow.findMany.mockResolvedValue([win({ id: 'dc', scopeType: 'datacenter', scopeValues: ['WDC-80'] }), win({ id: 'rack', scopeType: 'rack', scopeValues: ['DC2/B-14'] })]);
    expect((await service.windowFor('o1', { id: 'a', datacenter: 'wdc-80' }))?.id).toBe('dc');
    expect((await service.windowFor('o1', { id: 'b', datacenter: 'DC2', rack: 'B-14' }))?.id).toBe('rack');
    expect(await service.windowFor('o1', { id: 'c', datacenter: 'DC3' })).toBeNull();
  });

  it('lists servers down for 2+ hours in IP order, with the window that already covers them', async () => {
    const old = new Date(Date.now() - 3 * hour);
    prisma.asset.findMany = jest.fn().mockResolvedValue([
      { id: 'b', hostname: 'b', ipAddress: '10.0.0.10', ipmiAddress: null, lastSeenAt: old, createdAt: old, datacenter: 'DC2', rack: null, tags: [] },
      { id: 'a', hostname: 'a', ipAddress: '10.0.0.9', ipmiAddress: null, lastSeenAt: null, createdAt: old, datacenter: 'DC1', rack: null, tags: [] },
    ]);
    const endsAt = new Date(Date.now() + hour);
    prisma.maintenanceWindow.findMany.mockResolvedValue([win({ scopeType: 'datacenter', scopeValues: ['DC2'], endsAt })]);
    const rows = await service.longDown('o1');
    expect(rows.map((r) => r.id)).toEqual(['a', 'b']);
    expect(rows[0]).toMatchObject({ downSince: old, maintenanceUntil: null });
    expect(rows[1].maintenanceUntil).toEqual(endsAt);
    const where = prisma.asset.findMany.mock.calls[0][0].where;
    expect(where.status).toBe('OFFLINE');
    expect(where.OR[0].lastSeenAt.lt.getTime()).toBeLessThanOrEqual(Date.now() - 2 * hour);
  });

  it('refuses windows that end before they start, are over, or last too long', async () => {
    const user = { sub: 'u1' };
    const at = (h: number) => new Date(Date.now() + h * hour).toISOString();
    await expect(service.create('o1', user, { title: 'x', startsAt: at(2), endsAt: at(1), scopeType: 'all' })).rejects.toThrow('after the start');
    await expect(service.create('o1', user, { title: 'x', startsAt: at(-3), endsAt: at(-1), scopeType: 'all' })).rejects.toThrow('past');
    await expect(service.create('o1', user, { title: 'x', endsAt: at(24 * 31), scopeType: 'all' })).rejects.toThrow('at most 30 days');
    await expect(service.create('o1', user, { title: 'x', endsAt: at(1), scopeType: 'rack', scopeValues: [] })).rejects.toThrow('Choose which servers');
    await expect(service.create('o1', user, { title: 'RAM upgrade', endsAt: at(2), scopeType: 'assets', scopeValues: ['a', 'b'] })).resolves.toMatchObject({ title: 'RAM upgrade', scopeValues: ['a', 'b'] });
    expect(emitToOrg).toHaveBeenCalledWith('o1', 'maintenance:changed', {});
  });

  it('ends an active window now and cancels a planned one', async () => {
    prisma.maintenanceWindow.findFirst.mockResolvedValueOnce(win({}));
    expect(await service.end('o1', 'u1', 'w')).toHaveProperty('endsAt');
    prisma.maintenanceWindow.findFirst.mockResolvedValueOnce(win({ startsAt: new Date(Date.now() + hour), endsAt: new Date(Date.now() + 2 * hour) }));
    expect(await service.end('o1', 'u1', 'w')).toHaveProperty('cancelledAt');
  });
});
