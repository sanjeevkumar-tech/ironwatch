import { LocationsService } from './locations.service';

const row = (over: Record<string, unknown>) => ({
  id: 'x',
  hostname: null,
  ipAddress: null,
  ipmiAddress: null,
  slot: null,
  status: 'ONLINE',
  assetType: 'SERVER',
  vendor: 'Supermicro',
  model: null,
  datacenter: 'Webyne Home Server',
  rack: 'R1R2',
  rackUnit: null,
  heightU: null,
  parentId: null,
  customer: null,
  ...over,
});

function setup(assets: ReturnType<typeof row>[]) {
  const prisma = {
    location: { findFirst: jest.fn().mockResolvedValue({ id: 'loc', name: 'Webyne Home Server', racks: [{ id: 'r1', name: 'R1R2', room: null, heightU: 42 }] }) },
    rack: { findFirst: jest.fn().mockResolvedValue({ id: 'r1', name: 'R1R2', room: null, heightU: 42, powerCapacityKw: null, notes: null, location: { id: 'loc', name: 'Webyne Home Server' } }) },
    asset: { findMany: jest.fn().mockResolvedValue(assets) },
    deviceModel: { findMany: jest.fn().mockResolvedValue([]) },
    metricReading: { findMany: jest.fn().mockResolvedValue([{ assetId: 'n5', value: 300, timestamp: new Date() }, { assetId: 'n6', value: 250, timestamp: new Date() }]) },
  };
  const access = { assetWhere: jest.fn().mockResolvedValue({}) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new LocationsService(prisma as any, access as any, { log: jest.fn() } as any);
}

describe('Locations: multi-node chassis', () => {
  const assets = [
    row({ id: 'ch', hostname: 'Supermicro chassis R1R2 U15-18', assetType: 'BLADE_CHASSIS', rackUnit: '15-18', heightU: 4, status: 'UNKNOWN' }),
    row({ id: 'n6', hostname: 'node 6', ipmiAddress: '10.12.14.220', parentId: 'ch', slot: '6', rackUnit: '15-18', status: 'CRITICAL' }),
    row({ id: 'n5', hostname: 'node 5', ipmiAddress: '10.12.14.219', parentId: 'ch', slot: '5', rackUnit: '15-18' }),
    row({ id: 'n10', hostname: 'node 10', ipmiAddress: '10.12.14.250', parentId: 'ch', slot: '10', rackUnit: '15-18' }),
    row({ id: 'solo', hostname: 'R6515', ipmiAddress: '10.12.14.227', rackUnit: '25' }),
  ];

  it('3D scene: the chassis holds its nodes by slot, takes their worst status and their power; nodes are no rack conflict', async () => {
    const scene = await setup(assets).scene('loc', 'org');
    const devices = scene.racks[0].devices;
    expect(devices.map((d) => d.id).sort()).toEqual(['ch', 'solo']);
    const ch = devices.find((d) => d.id === 'ch')! as (typeof devices)[number] & { nodes: Array<{ id: string; slot: string }> };
    expect(ch).toMatchObject({ bottom: 15, units: 4, conflict: false, status: 'CRITICAL', powerW: 550 });
    expect(ch.nodes.map((n) => n.slot)).toEqual(['5', '6', '10']);
    expect(devices.find((d) => d.id === 'solo')).not.toHaveProperty('nodes');
  });

  it('rack elevation: the chassis lists its nodes', async () => {
    const el = await setup(assets).elevation('loc', 'r1', 'org');
    const ch = el.placed.find((p) => p.asset.id === 'ch')!.asset as { status: string; nodes: Array<{ hostname: string; status: string }> };
    expect(ch.status).toBe('CRITICAL');
    expect(ch.nodes.map((n) => n.hostname)).toEqual(['node 5', 'node 6', 'node 10']);
    expect(el.placed.filter((p) => p.conflict)).toEqual([]);
  });

  it('a chassis with its own management address keeps its own status', async () => {
    const own = assets.map((a) => (a.id === 'ch' ? { ...a, ipmiAddress: '10.12.14.100', status: 'ONLINE' } : a));
    const scene = await setup(own).scene('loc', 'org');
    expect(scene.racks[0].devices.find((d) => d.id === 'ch')!.status).toBe('ONLINE');
  });
});

describe('Rack order', () => {
  it('counts R1R2 before R1R10, grouped by room', async () => {
    const { byRackName } = await import('./locations.service');
    const racks = ['R1R10', 'R1R2', 'R2R1', 'R1R1', 'R2R10', 'R2R9'].map((name) => ({ name, room: '' }));
    expect(byRackName(racks).map((r) => r.name)).toEqual(['R1R1', 'R1R2', 'R1R10', 'R2R1', 'R2R9', 'R2R10']);
    expect(byRackName([{ name: 'A1', room: 'Hall 2' }, { name: 'B1', room: 'hall 10' }, { name: 'C1', room: 'Hall 2' }]).map((r) => r.name)).toEqual(['A1', 'C1', 'B1']);
  });
});
