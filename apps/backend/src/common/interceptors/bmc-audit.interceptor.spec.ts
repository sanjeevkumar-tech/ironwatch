import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AuditBmcOptions, BmcAuditInterceptor, bodyFieldNames } from './bmc-audit.interceptor';

type Entry = { action: string; orgId?: string; resourceId?: string; status: string; metadata: Record<string, unknown> };

function run(opts: AuditBmcOptions, req: Record<string, unknown>, outcome: { result?: unknown; error?: Error }) {
  const audit = { log: jest.fn(async (_e: Entry) => undefined) };
  const reflector = { get: () => opts } as unknown as Reflector;
  const interceptor = new BmcAuditInterceptor(reflector, audit as never, {} as never);
  const ctx = {
    getHandler: () => undefined,
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ headers: {}, params: {}, query: {}, body: {}, ip: '203.0.113.5', ...req }) }),
  };
  const handler = { handle: () => (outcome.error ? throwError(() => outcome.error) : of(outcome.result)) };
  return { audit, done: lastValueFrom(interceptor.intercept(ctx as never, handler)).catch(() => undefined) };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('Audit records for identity, settings and exports (IW-AUD-027)', () => {
  it('records which settings were sent, never their values', async () => {
    const { audit, done } = run(
      { action: 'ORG_SETTINGS_UPDATE', resource: 'organization', idParam: 'id', orgParam: 'id', fieldNames: true },
      { user: { sub: 'u1', orgId: 'org-home' }, params: { id: 'org-9' }, body: { name: 'Webyne', ldap: { url: 'ldaps://dc', bindPassword: 'S3cret!' } } },
      { result: { id: 'org-9' } },
    );
    await done;
    await flush();
    const entry = audit.log.mock.calls[0][0];
    expect(entry).toMatchObject({ action: 'ORG_SETTINGS_UPDATE', orgId: 'org-9', resourceId: 'org-9', status: 'success' });
    expect(entry.metadata.fields).toEqual(['name', 'ldap.url', 'ldap.bindPassword']);
    expect(JSON.stringify(entry)).not.toContain('S3cret!');
  });

  it('records the role before and after a change', async () => {
    const { audit, done } = run(
      { action: 'MEMBER_ROLE_CHANGE', resource: 'user', idParam: 'userId', orgParam: 'id', bodyFields: ['role'], resultFields: ['previousRole'] },
      { user: { sub: 'owner' }, params: { id: 'org-1', userId: 'u2' }, body: { role: 'ADMIN' } },
      { result: { role: 'ADMIN', previousRole: 'VIEWER' } },
    );
    await done;
    await flush();
    expect(audit.log.mock.calls[0][0]).toMatchObject({ resourceId: 'u2', orgId: 'org-1', metadata: { role: 'ADMIN', previousRole: 'VIEWER' } });
  });

  it('records refused attempts as failures, with the signed-in user as the resource for 2-step changes', async () => {
    const { audit, done } = run({ action: 'MFA_DISABLE', resource: 'user', self: true }, { user: { sub: 'u7', orgId: 'org-1' }, body: { code: '123456' } }, { error: new Error('Invalid MFA code') });
    await done;
    await flush();
    const entry = audit.log.mock.calls[0][0];
    expect(entry).toMatchObject({ action: 'MFA_DISABLE', resourceId: 'u7', status: 'failure', metadata: { error: 'Invalid MFA code' } });
    expect(JSON.stringify(entry)).not.toContain('123456');
  });

  it('records which report was exported', async () => {
    const { audit, done } = run({ action: 'REPORT_EXPORT', resource: 'sla-report', query: true }, { user: { sub: 'u1', orgId: 'org-1' }, query: { month: '2026-11', format: 'xlsx' } }, { result: undefined });
    await done;
    await flush();
    expect(audit.log.mock.calls[0][0].metadata.query).toEqual({ month: '2026-11', format: 'xlsx' });
  });

  it('names nested fields two levels deep and skips undefined ones', () => {
    expect(bodyFieldNames({ a: 1, b: undefined, s: { x: 'y', z: undefined }, empty: {}, list: [1] })).toEqual(['a', 's.x', 'empty', 'list']);
    expect(bodyFieldNames(null)).toEqual([]);
  });
});
