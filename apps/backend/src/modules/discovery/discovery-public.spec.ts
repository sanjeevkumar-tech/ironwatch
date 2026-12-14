import { OrgRole } from '@prisma/client';
import { DiscoveryService, scanPorts } from './discovery.service';

describe('Scans from the IronWatch server (IW-AUD-015)', () => {
  const prisma = {
    agent: { findFirst: jest.fn() },
    discoveryJob: { create: jest.fn(async ({ data }) => ({ id: 'j1', ...data })) },
  };
  const service = new DiscoveryService(prisma as never, {} as never);
  const member = { orgRole: OrgRole.MEMBER };
  const admin = { orgRole: OrgRole.ADMIN };

  it('lets only an admin scan a public range without a DC agent', async () => {
    await expect(service.createJob('o1', { name: 'x', cidrRange: '203.0.113.0/24' }, 'u1', undefined, member)).rejects.toThrow('Only an admin');
    await expect(service.createJob('o1', { name: 'x', cidrRange: '203.0.113.0/24' }, 'u1', undefined, admin)).resolves.toMatchObject({ cidrRange: '203.0.113.0/24' });
    await expect(service.createJob('o1', { name: 'x', cidrRange: '203.0.113.0/24' }, 'u1', undefined, { isSuperAdmin: true })).resolves.toBeTruthy();
  });

  it('caps a scan from the server at a /24', async () => {
    await expect(service.createJob('o1', { name: 'x', cidrRange: '198.51.96.0/20' }, 'u1', undefined, admin)).rejects.toThrow('at most a /24');
  });

  it('keeps members scanning through a DC agent', async () => {
    prisma.agent.findFirst.mockResolvedValue({ id: 'a1', name: 'DC', allowedNetworks: [] });
    await expect(service.createJob('o1', { name: 'x', cidrRange: '10.12.14.0/24', agentId: 'a1' }, 'u1', undefined, member)).resolves.toBeTruthy();
  });

  it('checks only server-management ports', async () => {
    const job = (await service.createJob('o1', { name: 'x', cidrRange: '203.0.113.0/28', ports: [22, 25, 3389, 443, 6379] }, 'u1', undefined, admin)) as { options: { ports: number[] } };
    expect(job.options.ports).toEqual([22, 443]);
    expect(scanPorts([25, 3306])).toEqual([623, 443, 22, 80]);
    expect(scanPorts(undefined)).toEqual([623, 443, 22, 80]);
  });
});
