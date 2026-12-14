import { KvmService } from './kvm.service';

describe('KVM sessions relay only to VNC (IW-AUD-015)', () => {
  const assets = { findOne: jest.fn(async () => ({ id: 'a1', ipmiAddress: '10.0.0.5', agentId: null })) };
  const tunnel = { isOnline: jest.fn(() => true), probe: jest.fn(async () => true), connect: jest.fn() };
  const prisma = { eventLog: { create: jest.fn(async () => ({})) } };
  const service = new KvmService(prisma as never, assets as never, {} as never, tunnel as never);
  const greet = (banner: string) => jest.spyOn(service as unknown as { speaksVnc: () => Promise<boolean> }, 'speaksVnc').mockResolvedValue(banner === 'RFB');

  afterEach(() => jest.restoreAllMocks());

  it.each([22, 443, 3389, 6000, 5899, 0, 65535])('refuses port %i', async (port) => {
    await expect(service.createSession('a1', 'o1', 'u1', { port })).rejects.toThrow('only to VNC ports 5900-5999');
    expect(tunnel.probe).not.toHaveBeenCalledWith(null, '10.0.0.5', port, expect.anything());
  });

  it('refuses a VNC-range port that does not greet as VNC', async () => {
    greet('SSH');
    await expect(service.createSession('a1', 'o1', 'u1', { port: 5901 })).rejects.toThrow('does not answer as a VNC server');
  });

  it('opens a session on a real VNC server', async () => {
    greet('RFB');
    const s = await service.createSession('a1', 'o1', 'u1', { port: 5901 });
    expect(s).toMatchObject({ host: '10.0.0.5', port: 5901 });
  });
});
