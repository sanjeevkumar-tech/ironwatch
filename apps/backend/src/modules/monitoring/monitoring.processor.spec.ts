import { MonitoringProcessor, describeFault, nextStatus } from './monitoring.processor';

describe('status after a health check', () => {
  const now = Date.parse('2026-10-31T15:16:46Z');
  const grace = 300 * 1.5 * 1000 + 30_000; // 5-minute checks: 8 minutes
  const minutesAgo = (m: number) => new Date(now - m * 60_000);

  it('answers: online, or degraded with a critical sensor', () => {
    expect(nextStatus({ previous: 'OFFLINE', reachable: true, critical: false, lastSeenAt: minutesAgo(30), graceMs: grace, now })).toBe('ONLINE');
    expect(nextStatus({ previous: 'ONLINE', reachable: true, critical: true, lastSeenAt: minutesAgo(5), graceMs: grace, now })).toBe('DEGRADED');
  });

  it('one missed check keeps the server online (the 10.12.14.58 flapping)', () => {
    // Seen at the check 5 minutes ago, no answer now: still ONLINE, no alert
    expect(nextStatus({ previous: 'ONLINE', reachable: false, critical: false, lastSeenAt: minutesAgo(5), graceMs: grace, now })).toBe('ONLINE');
    expect(nextStatus({ previous: 'DEGRADED', reachable: false, critical: false, lastSeenAt: minutesAgo(5), graceMs: grace, now })).toBe('DEGRADED');
  });

  it('two missed checks in a row make it offline', () => {
    expect(nextStatus({ previous: 'ONLINE', reachable: false, critical: false, lastSeenAt: minutesAgo(10), graceMs: grace, now })).toBe('OFFLINE');
  });

  it('a server never seen, or already offline, is offline at once', () => {
    expect(nextStatus({ previous: 'UNKNOWN', reachable: false, critical: false, lastSeenAt: null, graceMs: grace, now })).toBe('OFFLINE');
    expect(nextStatus({ previous: 'OFFLINE', reachable: false, critical: false, lastSeenAt: minutesAgo(1), graceMs: grace, now })).toBe('OFFLINE');
  });

  it('a check that could not read the sensors neither clears nor invents a fault', () => {
    // 10.12.14.15: P_VBAT Critical on every reading; a check where Redfish timed out must not show it "recovered"
    expect(nextStatus({ previous: 'DEGRADED', reachable: true, critical: null, lastSeenAt: minutesAgo(5), graceMs: grace, now })).toBe('DEGRADED');
    expect(nextStatus({ previous: 'ONLINE', reachable: true, critical: null, lastSeenAt: minutesAgo(5), graceMs: grace, now })).toBe('ONLINE');
    expect(nextStatus({ previous: 'OFFLINE', reachable: true, critical: null, lastSeenAt: minutesAgo(30), graceMs: grace, now })).toBe('ONLINE');
    // A fresh reading without faults is the recovery
    expect(nextStatus({ previous: 'DEGRADED', reachable: true, critical: false, lastSeenAt: minutesAgo(5), graceMs: grace, now })).toBe('ONLINE');
  });

  it('names the failed sensor the way the event history and the Health alert show it', () => {
    expect(describeFault({ name: 'P_VBAT', status: 'Critical', value: 0, unit: 'V' })).toBe('P_VBAT Critical (0 V)');
    expect(describeFault({ name: 'System Board Fan1A', status: 'Critical', value: 0, unit: 'RPM' })).toBe('System Board Fan1A Critical (0 RPM)');
    expect(describeFault({ name: 'PSU2', status: 'Failed', value: NaN })).toBe('PSU2 Failed');
  });

  it('maintenance is never changed by a check', () => {
    expect(nextStatus({ previous: 'MAINTENANCE', reachable: true, critical: false, lastSeenAt: null, graceMs: grace, now })).toBe('MAINTENANCE');
    expect(nextStatus({ previous: 'MAINTENANCE', reachable: false, critical: false, lastSeenAt: null, graceMs: grace, now })).toBe('MAINTENANCE');
  });
});

describe('chassis without a management address', () => {
  it('is not polled, so it is never marked offline (its nodes are polled one by one)', async () => {
    const prisma = { asset: { findUnique: jest.fn().mockResolvedValue({ id: 'ch', assetType: 'BLADE_CHASSIS', ipAddress: null, ipmiAddress: null, hostname: 'Supermicro chassis R1R2 U15-18' }), update: jest.fn() } };
    const credentials = { findByAsset: jest.fn() };
    const p = new MonitoringProcessor(prisma as never, credentials as never, ...(Array(8).fill({}) as []));
    await expect(p.collect({ data: { assetId: 'ch' } } as never)).resolves.toEqual({ skipped: 'chassis without a management address' });
    expect(credentials.findByAsset).not.toHaveBeenCalled();
    expect(prisma.asset.update).not.toHaveBeenCalled();
  });
});
