import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { Tracked } from '../../common/ops/ops-registry';

/**
 * Days to keep rows, from an environment value: the default when unset or not a whole number,
 * never fewer than `min`, and 0 means keep for ever.
 */
export function retentionDays(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return fallback;
  return n === 0 ? 0 : Math.max(n, min);
}

/** Rows removed per statement, so a first run on a large table does not hold long locks. */
const BATCH = 5_000;
const DAY = 86_400_000;
/** The uptime report (SLA page) can look back a year and a month. */
const STATUS_HISTORY_DAYS = 400;
/** Written by AlertEngineService.recordStatusChange and read by SlaService. */
const STATUS_CHANGE = 'Status changed from%';

/**
 * Daily removal of rows nobody needs any more (IW-AUD-073), before this they grew for ever:
 * - sign-in sessions that ended or expired more than SESSION_RETENTION_DAYS (30, also the least) ago:
 *   the Security page treats an address with a session seen in the last 30 days as known;
 * - server event logs older than EVENT_LOG_RETENTION_DAYS (180), except status changes (see below);
 * - security events stored more than SECURITY_EVENT_RETENTION_DAYS (180) ago. These go by when they
 *   were stored, not when they happened: a BMC keeps old login entries, and pruning by their own time
 *   would make every poll import them again.
 * Refresh tokens, audit rows, metrics and the error log have their own jobs.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron('0 55 3 * * *')
  @Tracked('Old sessions, event logs and security events', 'daily 03:55')
  async prune(now = Date.now()) {
    const sessionDays = retentionDays(process.env.SESSION_RETENTION_DAYS, 30, 30);
    const eventDays = retentionDays(process.env.EVENT_LOG_RETENTION_DAYS, 180, 30);
    const securityDays = retentionDays(process.env.SECURITY_EVENT_RETENTION_DAYS, 180, 30);

    const removed = { sessions: 0, eventLogs: 0, securityEvents: 0 };
    if (sessionDays) {
      const before = new Date(now - sessionDays * DAY);
      removed.sessions = await this.inBatches((limit) => this.prisma.$executeRaw`
        DELETE FROM sessions WHERE id IN (
          SELECT id FROM sessions
          WHERE "expiresAt" < ${before} OR ("isActive" = false AND "lastSeenAt" < ${before})
          LIMIT ${limit})`);
    }
    if (eventDays) {
      const before = new Date(now - eventDays * DAY);
      removed.eventLogs = await this.inBatches((limit) => this.prisma.$executeRaw`
        DELETE FROM event_logs WHERE id IN (
          SELECT id FROM event_logs
          WHERE "occurredAt" < ${before} AND NOT (source = 'SYSTEM' AND message LIKE ${STATUS_CHANGE})
          LIMIT ${limit})`);
      // Status changes feed the monthly uptime report: kept at least STATUS_HISTORY_DAYS, and each
      // server's newest one for ever, which tells its status at the start of any later month.
      const statusBefore = new Date(now - Math.max(eventDays, STATUS_HISTORY_DAYS) * DAY);
      removed.eventLogs += await this.inBatches((limit) => this.prisma.$executeRaw`
        DELETE FROM event_logs WHERE id IN (
          SELECT id FROM (
            SELECT id, row_number() OVER (PARTITION BY "assetId" ORDER BY "occurredAt" DESC) AS newest
            FROM event_logs
            WHERE source = 'SYSTEM' AND message LIKE ${STATUS_CHANGE} AND "occurredAt" < ${statusBefore}
          ) old WHERE newest > 1
          LIMIT ${limit})`);
    }
    if (securityDays) {
      const before = new Date(now - securityDays * DAY);
      removed.securityEvents = await this.inBatches((limit) => this.prisma.$executeRaw`
        DELETE FROM security_events WHERE id IN (SELECT id FROM security_events WHERE "createdAt" < ${before} LIMIT ${limit})`);
    }
    if (removed.sessions || removed.eventLogs || removed.securityEvents) {
      this.logger.log(`Removed ${removed.sessions} old sessions, ${removed.eventLogs} event logs, ${removed.securityEvents} security events`);
    }
    return removed;
  }

  private async inBatches(run: (limit: number) => Promise<number>): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await run(BATCH);
      total += n;
      if (n < BATCH) return total;
    }
  }
}
