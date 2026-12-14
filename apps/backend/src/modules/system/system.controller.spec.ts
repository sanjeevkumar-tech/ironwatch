import { ForbiddenException } from '@nestjs/common';
import { SystemController } from './system.controller';

describe('Job queues are super-admin only (IW-AUD-064)', () => {
  const jobs = { overview: jest.fn(async () => ({ scheduled: [], queues: [] })), retry: jest.fn(async () => ({ retried: true })), clearFailed: jest.fn(async () => ({ removed: 0 })) };
  const ctl = new SystemController(jobs as never, {} as never, {} as never, {} as never);
  const orgAdmin = { sub: 'u1', isSuperAdmin: false } as never;
  const root = { sub: 'u0', isSuperAdmin: true } as never;

  it('refuses an organization admin', () => {
    expect(() => ctl.jobsOverview(orgAdmin)).toThrow(ForbiddenException);
    expect(() => ctl.retry('monitoring', '1', orgAdmin)).toThrow(ForbiddenException);
    expect(() => ctl.clearFailed('monitoring', orgAdmin)).toThrow(ForbiddenException);
    expect(jobs.overview).not.toHaveBeenCalled();
    expect(jobs.retry).not.toHaveBeenCalled();
    expect(jobs.clearFailed).not.toHaveBeenCalled();
  });

  it('serves a super administrator', async () => {
    await expect(ctl.jobsOverview(root)).resolves.toEqual({ scheduled: [], queues: [] });
    await expect(ctl.retry('monitoring', '1', root)).resolves.toEqual({ retried: true });
  });
});
