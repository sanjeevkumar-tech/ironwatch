import { RetentionService, retentionDays } from './retention.service';

const DAY = 86_400_000;

/** The SQL text and the values of a tagged $executeRaw call. */
function sqlOf(call: unknown[]) {
  const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
  return { text: strings.join('?').replace(/\s+/g, ' '), values };
}

function setup(counts: number[] = []) {
  const queue = [...counts];
  const prisma = { $executeRaw: jest.fn().mockImplementation(() => Promise.resolve(queue.shift() ?? 0)) };
  return { prisma, svc: new RetentionService(prisma as never) };
}

describe('Retention of old rows (IW-AUD-073)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('reads the number of days with a default, a floor, and 0 for ever', () => {
    expect(retentionDays(undefined, 180, 30)).toBe(180);
    expect(retentionDays('', 180, 30)).toBe(180);
    expect(retentionDays('abc', 180, 30)).toBe(180);
    expect(retentionDays('-5', 180, 30)).toBe(180);
    expect(retentionDays('7', 180, 30)).toBe(30);
    expect(retentionDays('365', 180, 30)).toBe(365);
    expect(retentionDays('0', 180, 30)).toBe(0);
  });

  it('deletes old sessions, event logs and security events, keeping status history longer', async () => {
    const { prisma, svc } = setup([2, 5, 1, 3]);
    const now = Date.UTC(2026, 11, 30);

    const removed = await svc.prune(now);

    expect(removed).toEqual({ sessions: 2, eventLogs: 6, securityEvents: 3 });
    const [sessions, events, status, security] = prisma.$executeRaw.mock.calls.map(sqlOf);
    expect(sessions.text).toContain('DELETE FROM sessions');
    expect(sessions.values[0]).toEqual(new Date(now - 30 * DAY));
    // Ordinary events after 180 days, but never status changes (the uptime report reads them)
    expect(events.text).toContain('NOT (source = \'SYSTEM\' AND message LIKE ?)');
    expect(events.values).toEqual([new Date(now - 180 * DAY), 'Status changed from%', 5000]);
    // Status changes after 400 days, and never a server's newest one
    expect(status.text).toContain('PARTITION BY "assetId"');
    expect(status.text).toContain('WHERE newest > 1');
    expect(status.values[1]).toEqual(new Date(now - 400 * DAY));
    // Security events by when they were stored, so a BMC's old entries are not imported again every poll
    expect(security.text).toContain('"createdAt" <');
    expect(security.values[0]).toEqual(new Date(now - 180 * DAY));
  });

  it('works through a large backlog in batches', async () => {
    process.env.EVENT_LOG_RETENTION_DAYS = '0';
    process.env.SECURITY_EVENT_RETENTION_DAYS = '0';
    const { prisma, svc } = setup([5000, 5000, 12]);

    const removed = await svc.prune();

    expect(removed.sessions).toBe(10_012);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
  });

  it('keeps everything when every retention is 0', async () => {
    process.env.SESSION_RETENTION_DAYS = '0';
    process.env.EVENT_LOG_RETENTION_DAYS = '0';
    process.env.SECURITY_EVENT_RETENTION_DAYS = '0';
    const { prisma, svc } = setup();

    await svc.prune();

    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});
