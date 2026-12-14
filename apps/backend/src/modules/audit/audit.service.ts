import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginationDto, paginate } from '../../common/dto/pagination.dto';

export interface AuditLogInput {
  userId?: string;
  orgId?: string;
  action: string;
  resource: string;
  resourceId?: string;
  ipAddress?: string;
  userAgent?: string;
  oldValue?: Record<string, unknown>;
  newValue?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  status?: string;
}

/** Days audit rows are kept (AUDIT_RETENTION_DAYS, default 365, at least 90; 0 keeps them for ever). */
export function auditRetentionDays(raw = process.env.AUDIT_RETENTION_DAYS): number {
  if (raw === undefined || raw.trim() === '') return 365;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return 365;
  return n === 0 ? 0 : Math.max(n, 90);
}

const ACTOR_SELECT = { id: true, email: true, username: true, firstName: true, lastName: true } as const;

/** The row with who did it: the user, or the e-mail kept after the account was deleted. */
function withActor<T extends { user: { email: string; username: string } | null; actorLabel: string | null }>(row: T) {
  return { ...row, userEmail: row.user?.email ?? row.actorLabel ?? undefined, userUsername: row.user?.username ?? undefined };
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private prisma: PrismaService) {}

  async log(input: AuditLogInput): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          userId: input.userId,
          orgId: input.orgId,
          action: input.action,
          resource: input.resource,
          resourceId: input.resourceId,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          oldValue: input.oldValue as object | undefined,
          newValue: input.newValue as object | undefined,
          metadata: (input.metadata || {}) as object,
          status: input.status || 'success',
        },
      });
    } catch (error) {
      // Audit logging should never crash the application
      this.logger.error('Failed to write audit log:', error);
    }
  }

  async findAll(
    orgId: string,
    pagination: PaginationDto,
    filters?: {
      userId?: string;
      action?: string;
      resource?: string;
      resourceId?: string;
      search?: string;
      startDate?: Date;
      endDate?: Date;
    },
  ) {
    const q = filters?.search?.trim().slice(0, 100);
    const where: Prisma.AuditLogWhereInput = {
      orgId,
      ...(filters?.userId && { userId: filters.userId }),
      ...(filters?.action && { action: { contains: filters.action, mode: 'insensitive' as const } }),
      ...(filters?.resource && { resource: filters.resource }),
      ...(filters?.resourceId && { resourceId: filters.resourceId }),
      ...(q && {
        OR: [
          { action: { contains: q, mode: 'insensitive' as const } },
          { resource: { contains: q, mode: 'insensitive' as const } },
          { ipAddress: { contains: q } },
          { actorLabel: { contains: q, mode: 'insensitive' as const } },
          { user: { is: { OR: [{ email: { contains: q, mode: 'insensitive' as const } }, { username: { contains: q, mode: 'insensitive' as const } }] } } },
        ],
      }),
      ...(filters?.startDate || filters?.endDate
        ? {
            createdAt: {
              ...(filters?.startDate && { gte: filters.startDate }),
              ...(filters?.endDate && { lte: filters.endDate }),
            },
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        include: { user: { select: ACTOR_SELECT } },
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return paginate(items.map(withActor), total, pagination);
  }

  /**
   * Daily: removes audit rows older than AUDIT_RETENTION_DAYS through the database function
   * prune_audit_logs(), the only delete the API's database role may run on the table (IW-AUD-061).
   * Afterwards the older rows exist only in database backups (BACKUP_KEEP_DAYS).
   */
  @Cron('0 40 3 * * *')
  async pruneOld(): Promise<number> {
    const days = auditRetentionDays();
    if (!days) return 0;
    try {
      const [row] = await this.prisma.$queryRaw<Array<{ removed: number }>>`SELECT prune_audit_logs(${days}::integer) AS removed`;
      const removed = Number(row?.removed ?? 0);
      if (removed) this.logger.log(`Removed ${removed} audit rows older than ${days} days`);
      return removed;
    } catch (error) {
      this.logger.warn(`Audit retention failed: ${error instanceof Error ? error.message : error}`);
      return 0;
    }
  }

  async findByResource(resource: string, resourceId: string) {
    return this.prisma.auditLog.findMany({
      where: { resource, resourceId },
      include: { user: { select: ACTOR_SELECT } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }).then((rows) => rows.map(withActor));
  }
}
