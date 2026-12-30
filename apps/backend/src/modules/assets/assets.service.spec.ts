import { AccessService } from '../../common/access/access.service';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { AssetStatus, AssetType } from '@prisma/client';

import { AssetsService } from './assets.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

// ---------------------------------------------------------------------------
// paginate is used internally – we let it run naturally by feeding the right
// data shape from our mocks.
// ---------------------------------------------------------------------------

const prismaMock = {
  asset: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
  },
  alertEvent: {
    count: jest.fn(),
  },
  agent: {
    findFirst: jest.fn(),
    findMany: jest.fn(async () => []),
  },
};

const auditServiceMock = {
  log: jest.fn().mockResolvedValue(undefined),
};

// ---------------------------------------------------------------------------
// Helper pagination DTO
// ---------------------------------------------------------------------------

function pagination(overrides = {}) {
  return {
    page: 1,
    limit: 10,
    skip: 0,
    sortBy: 'createdAt',
    sortOrder: 'desc' as const,
    search: undefined,
    ...overrides,
  };
}

const sampleAsset = {
  id: 'asset-1',
  organizationId: 'org-1',
  hostname: 'bmc-01.lab',
  ipAddress: '192.168.1.10',
  assetType: AssetType.IPMI_BMC,
  status: AssetStatus.ONLINE,
  vendor: 'Supermicro',
  model: 'X11DPH-T',
  serialNumber: 'SN001',
  datacenter: 'DC1',
  createdAt: new Date('2024-01-01'),
  _count: { metrics: 5, eventLogs: 2, alertEvents: 0 },
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('AssetsService', () => {
  let service: AssetsService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AssetsService,
        { provide: PrismaService, useValue: prismaMock },
        // Unrestricted access, as for an owner or a background job
        { provide: AccessService, useValue: { assetWhere: async () => ({}), assertVisible: async () => undefined, assertUnrestricted: async () => undefined } },
        { provide: AuditService, useValue: auditServiceMock },
      ],
    }).compile();

    service = module.get<AssetsService>(AssetsService);
  });

  // -------------------------------------------------------------------------
  // findAll()
  // -------------------------------------------------------------------------

  describe('findAll()', () => {
    it('returns paginated results for an org', async () => {
      prismaMock.asset.findMany.mockResolvedValue([sampleAsset]);
      prismaMock.asset.count.mockResolvedValue(1);

      const result = await service.findAll('org-1', pagination());

      expect(result.items).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(prismaMock.asset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org-1' }) }),
      );
    });

    it('returns empty list when no assets exist', async () => {
      prismaMock.asset.findMany.mockResolvedValue([]);
      prismaMock.asset.count.mockResolvedValue(0);

      const result = await service.findAll('org-1', pagination());

      expect(result.items).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it('applies search filter via OR clause', async () => {
      prismaMock.asset.findMany.mockResolvedValue([sampleAsset]);
      prismaMock.asset.count.mockResolvedValue(1);

      await service.findAll('org-1', pagination({ search: 'bmc-01' }));

      expect(prismaMock.asset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              expect.objectContaining({ hostname: expect.objectContaining({ contains: 'bmc-01' }) }),
            ]),
          }),
        }),
      );
    });

    it('applies assetType filter when provided', async () => {
      prismaMock.asset.findMany.mockResolvedValue([]);
      prismaMock.asset.count.mockResolvedValue(0);

      await service.findAll('org-1', pagination(), { type: AssetType.BMC });

      expect(prismaMock.asset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ assetType: AssetType.BMC }),
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // findOne()
  // -------------------------------------------------------------------------

  describe('findAll() default order', () => {
    it('lists servers by IP address and shows a chassis with the worst status of its nodes', async () => {
      const keys = [
        { id: 'c1', hostname: 'Supermicro chassis R1R1 U13-17', ipAddress: null, ipmiAddress: null },
        { id: 'a37', hostname: 'iDRAC 10.12.13.37', ipAddress: '10.12.13.37', ipmiAddress: null },
        { id: 'a100', hostname: 'iLO 10.12.13.100', ipAddress: '10.12.13.100', ipmiAddress: null },
        { id: 'a9', hostname: 'iLO 10.12.13.9', ipAddress: '10.12.13.9', ipmiAddress: null },
      ];
      const full = keys.map((k) => ({ ...k, assetType: k.id === 'c1' ? 'BLADE_CHASSIS' : 'SERVER', status: 'UNKNOWN' }));
      prismaMock.asset.findMany
        .mockResolvedValueOnce(keys)
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce([{ parentId: 'c1', status: 'ONLINE' }, { parentId: 'c1', status: 'OFFLINE' }]);

      const res = await service.findAll('org-1', pagination({ sortBy: undefined, sortOrder: undefined }) as never);

      expect(res.items.map((r) => r.id)).toEqual(['a9', 'a37', 'a100', 'c1']);
      expect(res.total).toBe(4);
      expect(res.items.find((r) => r.id === 'c1')?.status).toBe('OFFLINE');
    });

    it('pages after ordering', async () => {
      const keys = ['10.0.0.3', '10.0.0.1', '10.0.0.2'].map((ip) => ({ id: ip, hostname: ip, ipAddress: ip, ipmiAddress: null }));
      prismaMock.asset.findMany.mockResolvedValueOnce(keys).mockImplementationOnce(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, assetType: 'SERVER', status: 'ONLINE', ipAddress: id, ipmiAddress: null })),
      );

      const res = await service.findAll('org-1', pagination({ sortBy: undefined, limit: 2, skip: 2, page: 2 }) as never);

      expect(res.items.map((r) => r.id)).toEqual(['10.0.0.3']);
    });
  });

  describe('findOne()', () => {
    it('returns the asset with all relations included', async () => {
      prismaMock.asset.findFirst.mockResolvedValue(sampleAsset);

      const result = await service.findOne('asset-1', 'org-1');

      expect(result.id).toBe('asset-1');
      expect(prismaMock.asset.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'asset-1', organizationId: 'org-1' } }),
      );
    });

    it('throws NotFoundException when asset does not exist', async () => {
      prismaMock.asset.findFirst.mockResolvedValue(null);

      await expect(service.findOne('missing', 'org-1')).rejects.toThrow(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // create()
  // -------------------------------------------------------------------------

  describe('create()', () => {
    it('creates the asset and returns it', async () => {
      prismaMock.asset.create.mockResolvedValue(sampleAsset);

      const dto = {
        hostname: 'bmc-01.lab',
        ipAddress: '192.168.1.10',
        assetType: AssetType.IPMI_BMC,
      };

      const result = await service.create('org-1', dto as any, 'user-1');

      expect(result.id).toBe('asset-1');
      expect(prismaMock.asset.create).toHaveBeenCalledTimes(1);
    });

    it('a device named by its private IP gets that IP as BMC address and the DC agent of that network', async () => {
      prismaMock.asset.create.mockResolvedValue(sampleAsset);
      prismaMock.agent.findMany.mockResolvedValueOnce([
        { id: 'ag-other', allowedNetworks: ['10.20.0.0/16'] },
        { id: 'ag-blr', allowedNetworks: ['10.12.12.0/24', '10.12.14.0/24'] },
      ] as never);

      await service.create('org-1', { hostname: '10.12.14.153', type: AssetType.SERVER } as any, 'user-1');

      expect(prismaMock.asset.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ hostname: '10.12.14.153', ipmiAddress: '10.12.14.153', agentId: 'ag-blr' }) }),
      );
    });

    it('a device named by a public IP gets it as host address and is reached directly', async () => {
      prismaMock.asset.create.mockResolvedValue(sampleAsset);

      await service.create('org-1', { hostname: '103.118.182.128', type: AssetType.SERVER } as any, 'user-1');

      const data = (prismaMock.asset.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
      expect(data.ipAddress).toBe('103.118.182.128');
      expect(data.ipmiAddress).toBeUndefined();
      expect(data.agentId).toBeUndefined();
      expect(prismaMock.agent.findMany).not.toHaveBeenCalled();
    });

    it('writes an audit CREATE event', async () => {
      prismaMock.asset.create.mockResolvedValue(sampleAsset);

      await service.create('org-1', { hostname: 'x', ipAddress: '1.2.3.4', assetType: AssetType.IPMI_BMC } as any, 'user-1');

      expect(auditServiceMock.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'CREATE', resource: 'asset', userId: 'user-1' }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // update()
  // -------------------------------------------------------------------------

  describe('update()', () => {
    it('returns the updated asset', async () => {
      const updated = { ...sampleAsset, hostname: 'bmc-01-updated.lab' };
      prismaMock.asset.findFirst.mockResolvedValue(sampleAsset);
      prismaMock.asset.update.mockResolvedValue(updated);

      const result = await service.update('asset-1', 'org-1', { hostname: 'bmc-01-updated.lab' } as any, 'user-1');

      expect(result.hostname).toBe('bmc-01-updated.lab');
    });

    it('picks the DC agent of the network when a BMC address is given to a device without an agent', async () => {
      prismaMock.asset.findFirst.mockResolvedValue({ ...sampleAsset, agentId: null });
      prismaMock.asset.update.mockResolvedValue(sampleAsset);
      prismaMock.agent.findMany.mockResolvedValueOnce([{ id: 'ag-blr', allowedNetworks: ['10.12.14.0/24'] }] as never);

      await service.update('asset-1', 'org-1', { ipmiAddress: '10.12.14.153' } as any, 'user-1');

      expect(prismaMock.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ ipmiAddress: '10.12.14.153', agentId: 'ag-blr' }) }),
      );
    });

    it('leaves "Reached via" alone when the operator chose it or the device already has an agent', async () => {
      prismaMock.asset.findFirst.mockResolvedValue({ ...sampleAsset, agentId: 'ag-old' });
      prismaMock.asset.update.mockResolvedValue(sampleAsset);

      await service.update('asset-1', 'org-1', { ipmiAddress: '10.12.14.153' } as any, 'user-1');

      expect(prismaMock.agent.findMany).not.toHaveBeenCalled();
      const data = (prismaMock.asset.update.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
      expect(data.agentId).toBeUndefined();
    });

    it('writes an audit UPDATE event', async () => {
      prismaMock.asset.findFirst.mockResolvedValue(sampleAsset);
      prismaMock.asset.update.mockResolvedValue(sampleAsset);

      await service.update('asset-1', 'org-1', {} as any, 'user-1');

      expect(auditServiceMock.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'UPDATE', resource: 'asset' }),
      );
    });

    it('throws NotFoundException when the asset does not exist', async () => {
      prismaMock.asset.findFirst.mockResolvedValue(null);

      await expect(
        service.update('missing', 'org-1', {} as any, 'user-1'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // remove()
  // -------------------------------------------------------------------------

  describe('remove()', () => {
    it('deletes the asset and returns a success message', async () => {
      prismaMock.asset.findFirst.mockResolvedValue(sampleAsset);
      prismaMock.asset.delete.mockResolvedValue(sampleAsset);

      const result = await service.remove('asset-1', 'org-1', 'user-1');

      expect(result.message).toBe('Asset deleted successfully');
      expect(prismaMock.asset.delete).toHaveBeenCalledWith({ where: { id: 'asset-1' } });
    });

    it('writes an audit DELETE event', async () => {
      prismaMock.asset.findFirst.mockResolvedValue(sampleAsset);
      prismaMock.asset.delete.mockResolvedValue({});

      await service.remove('asset-1', 'org-1', 'user-1');

      expect(auditServiceMock.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'DELETE', resource: 'asset' }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // updateStatus()
  // -------------------------------------------------------------------------

  describe('updateStatus()', () => {
    it('updates the asset status', async () => {
      const updated = { ...sampleAsset, status: AssetStatus.OFFLINE };
      prismaMock.asset.update.mockResolvedValue(updated);

      const result = await service.updateStatus('asset-1', 'org-1', AssetStatus.OFFLINE);

      expect(result.status).toBe(AssetStatus.OFFLINE);
      expect(prismaMock.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: AssetStatus.OFFLINE }) }),
      );
    });

    it('sets lastSeenAt when transitioning to ONLINE', async () => {
      prismaMock.asset.update.mockResolvedValue({ ...sampleAsset, status: AssetStatus.ONLINE });

      await service.updateStatus('asset-1', 'org-1', AssetStatus.ONLINE);

      expect(prismaMock.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: AssetStatus.ONLINE,
            lastSeenAt: expect.any(Date),
          }),
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // getStats()
  // -------------------------------------------------------------------------

  describe('getStats()', () => {
    it('returns total count and maps byStatus and byType', async () => {
      prismaMock.asset.count.mockResolvedValue(5);
      prismaMock.asset.groupBy
        .mockResolvedValueOnce([
          { status: 'ONLINE', _count: { status: 3 } },
          { status: 'OFFLINE', _count: { status: 2 } },
        ])
        .mockResolvedValueOnce([{ assetType: 'IPMI_BMC', _count: { assetType: 4 } }]);
      prismaMock.alertEvent.count.mockResolvedValue(2);

      const result = await service.getStats('org-1');

      expect(result.total).toBe(5);
      expect(result.activeAlerts).toBe(2);
      expect(result.byStatus).toEqual({ ONLINE: 3, OFFLINE: 2 });
      expect(result.byType).toEqual({ IPMI_BMC: 4 });
    });
  });
});
