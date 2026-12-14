import { CallHandler, ExecutionContext, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { Observable, tap } from 'rxjs';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../modules/audit/audit.service';

export const AUDIT_BMC_KEY = 'audit:bmc';

export interface AuditBmcOptions {
  /** Audit action name, e.g. BMC_POWER, KVM_SESSION_OPEN */
  action: string;
  /** Route parameter holding the server (asset) id; omit for non-server resources */
  assetParam?: string;
  /** Resource name when not a server (e.g. 'dc-agent') and the route param with its id */
  resource?: string;
  idParam?: string;
  /** Body fields worth recording (never secrets) */
  bodyFields?: string[];
  /**
   * Record which body fields were sent, by name only ("ldap.bindPassword"), never their values: for
   * settings and credentials, where the values can be secrets (IW-AUD-027).
   */
  fieldNames?: boolean;
  /** Route parameter holding the organization id, for /organizations/:id routes */
  orgParam?: string;
  /** The resource is the signed-in user themselves (2-step sign-in on or off) */
  self?: boolean;
  /** Record the query string (exports: which report, which period) */
  query?: boolean;
  /** Fields of the handler's result worth recording, e.g. the role a member had before the change */
  resultFields?: string[];
}

/** Records the operation in the audit log with its outcome, duration and network path. */
export const AuditBmc = (options: AuditBmcOptions) => SetMetadata(AUDIT_BMC_KEY, options);
/** The same audit record for operations that are not on a server: identity, roles, settings, exports. */
export const Audited = AuditBmc;

/** "a", "ldap.url", "ldap.bindPassword": the names of the fields a body sets, at most two levels deep. */
export function bodyFieldNames(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const names: string[] = [];
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = Object.keys(v as Record<string, unknown>).filter((ik) => (v as Record<string, unknown>)[ik] !== undefined);
      names.push(...(inner.length ? inner.map((ik) => `${k}.${ik}`) : [k]));
    } else names.push(k);
  }
  return names.slice(0, 100);
}

type AuthedRequest = Request & { user?: { sub?: string; orgId?: string } };

@Injectable()
export class BmcAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const opts = this.reflector.get<AuditBmcOptions | undefined>(AUDIT_BMC_KEY, context.getHandler());
    if (!opts || context.getType() !== 'http') return next.handle();

    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const started = Date.now();
    const params = (req.params ?? {}) as Record<string, string>;
    const resourceId = opts.assetParam ? params[opts.assetParam] : opts.idParam ? params[opts.idParam] : opts.self ? req.user?.sub : undefined;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const detail: Record<string, unknown> = Object.fromEntries((opts.bodyFields ?? []).filter((f) => body[f] !== undefined).map((f) => [f, body[f]]));
    if (opts.fieldNames) detail.fields = bodyFieldNames(body);
    const query = req.query as Record<string, unknown> | undefined;
    if (opts.query && query && Object.keys(query).length) detail.query = Object.fromEntries(Object.entries(query).slice(0, 20).map(([k, v]) => [k, String(v).slice(0, 100)]));

    const record = (status: 'success' | 'failure', error?: unknown, result?: unknown) => {
      void (async () => {
        let path: string | undefined;
        let target: string | undefined;
        if (opts.assetParam && resourceId) {
          const asset = await this.prisma.asset
            .findUnique({ where: { id: resourceId }, select: { hostname: true, agent: { select: { name: true } } } })
            .catch(() => null);
          target = asset?.hostname ?? undefined;
          path = asset?.agent ? `via DC agent "${asset.agent.name}"` : 'direct';
        }
        const message = error instanceof Error ? error.message : undefined;
        const source = (result as { source?: string } | undefined)?.source;
        const fromResult = result && typeof result === 'object'
          ? Object.fromEntries((opts.resultFields ?? []).filter((f) => (result as Record<string, unknown>)[f] !== undefined).map((f) => [f, (result as Record<string, unknown>)[f]]))
          : {};
        await this.audit.log({
          userId: req.user?.sub,
          orgId: (opts.orgParam && params[opts.orgParam]) || req.user?.orgId,
          action: opts.action,
          resource: opts.resource ?? (opts.assetParam ? 'asset' : 'unknown'),
          resourceId: resourceId ?? (result as { id?: string } | undefined)?.id, // e.g. the agent just created
          ipAddress: req.ip,
          userAgent: req.headers['user-agent']?.slice(0, 250),
          status,
          metadata: {
            ...detail,
            ...fromResult,
            ...(target && { server: target }),
            ...(path && { path }),
            ...(source && { protocol: source }),
            ...(message && { error: message.slice(0, 500) }),
            durationMs: Date.now() - started,
          },
        });
      })();
    };

    return next.handle().pipe(
      tap({
        next: (result) => record((result as { success?: boolean } | null)?.success === false ? 'failure' : 'success', undefined, result),
        error: (err) => record('failure', err),
      }),
    );
  }
}
