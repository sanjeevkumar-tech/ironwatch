import { IntegrationsService } from './integrations.service';

describe('Billing API: suspend and terminate (IW-AUD-066)', () => {
  const asset = { id: 's1', customerId: 'c1', serviceId: null, service: null, suspendedAt: null, hostname: 'srv1' };
  function setup(overrides: Partial<typeof asset> = {}) {
    const prisma = {
      asset: { findFirst: jest.fn(async () => ({ ...asset, ...overrides })), update: jest.fn(async () => ({})) },
    };
    const access = { assertCan: jest.fn(async () => undefined) };
    const audit = { log: jest.fn(async () => undefined) };
    const ipmi = { powerAction: jest.fn(async () => ({})) };
    const shares = { endForAsset: jest.fn(async () => 0) };
    const svc = new IntegrationsService(prisma as never, access as never, audit as never, ipmi as never, shares as never, {} as never, {} as never, {} as never);
    return { svc, prisma, ipmi };
  }
  const key = (scopes: string[]) => ({ id: 'k1', organizationId: 'o1', name: 'WHMCS', scopes, customerId: null, createdById: null });

  it('refuses powerOff to a key without the power scope, before changing anything', async () => {
    const { svc, prisma, ipmi } = setup();
    await expect(svc.suspend(key(['provision']), 's1', { powerOff: true })).rejects.toThrow('power scope');
    await expect(svc.terminate(key(['provision']), 's1', { powerOff: true })).rejects.toThrow('power scope');
    expect(prisma.asset.update).not.toHaveBeenCalled();
    expect(ipmi.powerAction).not.toHaveBeenCalled();
  });

  it('switches the server off when the key has the power scope too', async () => {
    const { svc, ipmi } = setup();
    const r = await svc.suspend(key(['provision', 'power']), 's1', { powerOff: true });
    expect(r).toMatchObject({ suspended: true, power: 'off' });
    expect(ipmi.powerAction).toHaveBeenCalledWith('s1', 'o1', 'power_off');
  });

  it('still suspends without powerOff on the provision scope alone', async () => {
    const { svc, ipmi } = setup();
    await expect(svc.suspend(key(['provision']), 's1', {})).resolves.toMatchObject({ suspended: true, power: null });
    expect(ipmi.powerAction).not.toHaveBeenCalled();
  });

  it('does not terminate a server that serves no customer', async () => {
    const { svc, prisma } = setup({ customerId: null });
    await expect(svc.terminate(key(['provision', 'power']), 's1', {})).rejects.toThrow('not assigned to a customer');
    expect(prisma.asset.update).not.toHaveBeenCalled();
  });
});
