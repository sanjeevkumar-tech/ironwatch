import { SecurityService, ipInRange, normalizeCidr } from './security.service';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

function makePrisma() {
  return {
    securityEvent: {
      create: jest.fn().mockResolvedValue({}),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
    },
    blockedIp: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockImplementation(({ create }) => Promise.resolve(create)),
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
      delete: jest.fn().mockResolvedValue({}),
    },
    alertChannel: {
      findMany: jest.fn().mockResolvedValue([{ id: 'ch', name: 'Ops Slack', type: 'SLACK', config: { webhookUrl: 'https://hooks.example/x' } }]),
    },
  };
}

function setup() {
  const prisma = makePrisma();
  const notifications = { sendAlert: jest.fn().mockResolvedValue(undefined), push: jest.fn().mockResolvedValue(undefined) };
  const intel = {
    lookup: jest.fn().mockResolvedValue({ ip: '45.148.10.22', org: 'Example Hosting Ltd', networkName: 'EX-NET', country: 'NL', reverseDns: null }),
    getMany: jest.fn().mockResolvedValue(new Map()),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = new SecurityService(prisma as any, notifications as any, intel as any);
  return { prisma, notifications, intel, svc };
}

const flush = () => new Promise((r) => setImmediate(r));

/** Sessions seen from the address: `known` in the last 30 days, `live` of them in use right now. */
const sessions = (known: number, live = 0) => ({
  count: jest.fn().mockImplementation(({ where }: { where: { isActive?: boolean } }) => Promise.resolve(where.isActive ? live : known)),
});

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('SecurityService', () => {
  describe('IronWatch login attacks', () => {
    it('records a single failed login without raising an incident', async () => {
      const { prisma, notifications, svc } = setup();
      prisma.securityEvent.findMany
        .mockResolvedValueOnce([{ target: 'admin' }]) // recent failures from this IP
        .mockResolvedValueOnce([{ sourceIp: '45.148.10.22' }]); // IPs that tried this account

      await svc.recordLoginFailure({ identifier: 'admin', ip: '45.148.10.22', reason: 'bad_password' });

      expect(prisma.securityEvent.create).toHaveBeenCalledTimes(1);
      expect(prisma.securityEvent.create.mock.calls[0][0].data).toMatchObject({
        type: 'LOGIN_FAILED',
        sourceIp: '45.148.10.22',
        target: 'admin',
      });
      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
      expect(notifications.sendAlert).not.toHaveBeenCalled();
    });

    it('does not block an address the team signs in from: the account lock is enough', async () => {
      const { prisma, svc } = setup();
      (prisma as Record<string, unknown>).session = { count: jest.fn().mockResolvedValue(3) };
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 5 }, () => ({ target: 'sanjeeb.kumar@webyne.com' })))
        .mockResolvedValueOnce([{ sourceIp: '150.129.234.34' }]);

      await svc.recordLoginFailure({ identifier: 'Sanjeeb.kumar@webyne.com', ip: '150.129.234.34', reason: 'bad_password' });

      const created = prisma.securityEvent.create.mock.calls.map((c) => c[0].data);
      expect(created.map((d) => d.type)).toEqual(['LOGIN_FAILED', 'BRUTE_FORCE']);
      expect(created[1].severity).toBe('WARNING');
      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
      expect(svc.isBlocked('150.129.234.34')).toBe(false);
    });

    it('still blocks an address the team uses when the guessing goes on (15+ tries)', async () => {
      const { prisma, svc } = setup();
      (prisma as Record<string, unknown>).session = sessions(3);
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 15 }, () => ({ target: 'admin' })))
        .mockResolvedValueOnce([{ sourceIp: '150.129.234.35' }]);

      await svc.recordLoginFailure({ identifier: 'admin', ip: '150.129.234.35', reason: 'bad_password' });

      expect(prisma.blockedIp.upsert).toHaveBeenCalled();
    });

    it('never auto-blocks an address someone is signed in from right now, but alerts (IW-AUD-047)', async () => {
      const { prisma, notifications, svc } = setup();
      (prisma as Record<string, unknown>).session = sessions(4, 1);
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 30 }, (_, n) => ({ target: `user${n}` })))
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'user29', ip: '150.129.234.38', reason: 'unknown_user' });

      const created = prisma.securityEvent.create.mock.calls.map((c) => c[0].data);
      expect(created.map((d) => d.type)).toEqual(['LOGIN_FAILED', 'PASSWORD_SPRAY']);
      expect(created[1].severity).toBe('CRITICAL');
      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
      expect(svc.isBlocked('150.129.234.38')).toBe(false);
      expect(notifications.sendAlert).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ message: expect.stringContaining('was not blocked: someone is signed in from it right now') }),
      );
    });

    it('blocks the IP and alerts after 5 failed logins (brute force)', async () => {
      const { prisma, notifications, svc } = setup();
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 5 }, () => ({ target: 'admin' })))
        .mockResolvedValueOnce([{ sourceIp: '45.148.10.22' }]);

      await svc.recordLoginFailure({ identifier: 'admin', ip: '::ffff:45.148.10.22', reason: 'bad_password' });

      const types = prisma.securityEvent.create.mock.calls.map((c) => c[0].data.type);
      expect(types).toEqual(['LOGIN_FAILED', 'BRUTE_FORCE', 'IP_BLOCKED']);
      expect(prisma.blockedIp.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { ip: '45.148.10.22' }, create: expect.objectContaining({ origin: 'auto' }) }),
      );
      expect(svc.isBlocked('45.148.10.22')).toBe(true);
      expect(notifications.sendAlert).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'SLACK' }),
        expect.objectContaining({
          severity: 'CRITICAL',
          message: expect.stringContaining('Source: Example Hosting Ltd · EX-NET · NL'),
        }),
      );
    });

    it('detects one IP trying many accounts (password spraying)', async () => {
      const { prisma, svc } = setup();
      prisma.securityEvent.findMany
        .mockResolvedValueOnce([{ target: 'admin' }, { target: 'root' }, { target: 'ops' }])
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'ops', ip: '45.148.10.22', reason: 'unknown_user' });

      const types = prisma.securityEvent.create.mock.calls.map((c) => c[0].data.type);
      expect(types).toContain('PASSWORD_SPRAY');
    });

    it('counts the e-mail, the username and other spellings of one user as one account', async () => {
      const { prisma, svc } = setup();
      (prisma as Record<string, unknown>).user = {
        findMany: jest.fn().mockResolvedValue([{ id: 'u1', email: 'admin@webyne.com', username: 'admin' }]),
      };
      prisma.securityEvent.findMany
        .mockResolvedValueOnce([{ target: 'admin' }, { target: 'Admin' }, { target: 'ADMIN@webyne.com' }])
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'ADMIN@webyne.com', ip: '45.148.10.22', reason: 'bad_password' });

      const types = prisma.securityEvent.create.mock.calls.map((c) => c[0].data.type);
      expect(types).toEqual(['LOGIN_FAILED']);
      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
    });

    it('does not block the office for a few different accounts, only warns', async () => {
      const { prisma, svc } = setup();
      (prisma as Record<string, unknown>).session = { count: jest.fn().mockResolvedValue(2) };
      prisma.securityEvent.findMany
        .mockResolvedValueOnce([{ target: 'admin' }, { target: 'pooja' }, { target: 'sanjeev@webyne.com' }])
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'pooja', ip: '150.129.234.34', reason: 'unknown_user' });

      const created = prisma.securityEvent.create.mock.calls.map((c) => c[0].data);
      expect(created.map((d) => d.type)).toEqual(['LOGIN_FAILED', 'PASSWORD_SPRAY']);
      expect(created[1].severity).toBe('WARNING');
      expect(created[1].message).toContain('admin, pooja, sanjeev@webyne.com');
      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
      expect(svc.isBlocked('150.129.234.34')).toBe(false);
    });

    it('still blocks the office address when it tries many accounts (9+)', async () => {
      const { prisma, svc } = setup();
      (prisma as Record<string, unknown>).session = sessions(2);
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 9 }, (_, n) => ({ target: `user${n}` })))
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'user8', ip: '150.129.234.36', reason: 'unknown_user' });

      expect(prisma.blockedIp.upsert).toHaveBeenCalled();
    });

    it('still blocks the office address after 15+ failures over a few accounts', async () => {
      const { prisma, svc } = setup();
      (prisma as Record<string, unknown>).session = sessions(2);
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 15 }, (_, n) => ({ target: ['admin', 'root', 'ops'][n % 3] })))
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'ops', ip: '150.129.234.37', reason: 'unknown_user' });

      expect(prisma.blockedIp.upsert).toHaveBeenCalled();
    });

    it('an earlier warning for the office does not hide the incident that blocks', async () => {
      const { prisma, svc } = setup();
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 15 }, () => ({ target: 'admin' })))
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'admin', ip: '45.148.10.23', reason: 'bad_password' });

      const dedupe = prisma.securityEvent.findFirst.mock.calls.map((c) => c[0].where);
      expect(dedupe).toContainEqual(expect.objectContaining({ type: 'BRUTE_FORCE', severity: 'CRITICAL' }));
    });

    it('never auto-blocks the local machine', async () => {
      const { prisma, svc } = setup();
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 9 }, () => ({ target: 'admin' })))
        .mockResolvedValueOnce([]);

      await svc.recordLoginFailure({ identifier: 'admin', ip: '127.0.0.1', reason: 'bad_password' });

      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
      expect(svc.isBlocked('127.0.0.1')).toBe(false);
    });

    it('does not raise the same incident twice while it is still fresh', async () => {
      const { prisma, svc } = setup();
      prisma.securityEvent.findMany
        .mockResolvedValueOnce(Array.from({ length: 6 }, () => ({ target: 'admin' })))
        .mockResolvedValueOnce([]);
      prisma.securityEvent.findFirst.mockResolvedValue({ id: 'existing-incident' });

      await svc.recordLoginFailure({ identifier: 'admin', ip: '45.148.10.22', reason: 'bad_password' });

      const types = prisma.securityEvent.create.mock.calls.map((c) => c[0].data.type);
      expect(types).toEqual(['LOGIN_FAILED']);
    });
  });

  describe('request filtering', () => {
    it('refuses requests from a blocked IP with 403', async () => {
      const { svc } = setup();
      await svc.blockIp('198.51.100.7', 'manual test', 60, 'manual');

      const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), on: jest.fn() };
      const next = jest.fn();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      svc.httpMiddleware()({ ip: '198.51.100.7', originalUrl: '/api/v1/assets', headers: {} } as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it('lets other IPs through', () => {
      const { svc } = setup();
      const res = { status: jest.fn(), json: jest.fn(), on: jest.fn() };
      const next = jest.fn();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      svc.httpMiddleware()({ ip: '203.0.113.20', originalUrl: '/api/v1/assets', headers: {} } as any, res as any, next);
      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('flags and blocks a scanner that piles up 401/404 responses', async () => {
      const { prisma, svc } = setup();
      for (let k = 0; k < 40; k++) svc.trackHttpError('45.148.10.99', 404, `/wp-admin/${k}`);
      await flush();
      await flush();
      const types = prisma.securityEvent.create.mock.calls.map((c) => c[0].data.type);
      expect(types).toContain('API_SCAN');
      expect(prisma.blockedIp.upsert).toHaveBeenCalled();
    });

    it('reports but does not block a burst of 401/404 from an address the team signs in from', async () => {
      const { prisma, svc } = setup();
      (prisma as Record<string, unknown>).session = sessions(2);
      for (let k = 0; k < 40; k++) svc.trackHttpError('150.129.234.34', 401, '/api/v1/dashboard');
      await flush();
      await flush();
      await flush();
      const scan = prisma.securityEvent.create.mock.calls.map((c) => c[0].data).find((d) => d.type === 'API_SCAN');
      expect(scan).toMatchObject({ severity: 'WARNING', message: expect.stringContaining('The address is not blocked') });
      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
    });
  });

  describe('BMC logs', () => {
    const asset = { id: 'a1', organizationId: 'org-1', hostname: 'r640-01', ipmiAddress: '103.99.38.33', ipAddress: '103.99.38.33' };

    it('stores login events from the iDRAC log with de-duplication keys', async () => {
      const { prisma, svc } = setup();
      prisma.securityEvent.createMany.mockResolvedValue({ count: 2 });

      const added = await svc.ingestBmcEntries(asset, [
        {
          logServiceId: 'Lclog',
          entries: [
            { Id: '901', MessageId: 'IDRAC.2.9.USR0031', Message: 'Unable to log in for root from 45.148.10.22 using GUI.' },
            { Id: '902', MessageId: 'IDRAC.2.9.USR0030', Message: 'Successfully logged in using root, from 103.99.38.10 and GUI.' },
            { Id: '903', Message: 'The chassis is closed while the power is off.' },
          ],
        },
      ]);

      expect(added).toBe(2);
      const rows = prisma.securityEvent.createMany.mock.calls[0][0].data;
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ type: 'BMC_LOGIN_FAILED', sourceIp: '45.148.10.22', dedupKey: 'bmc:a1:Lclog:901', target: 'root@r640-01' });
      expect(rows[1]).toMatchObject({ type: 'BMC_LOGIN_SUCCESS', sourceIp: '103.99.38.10' });
      expect(prisma.securityEvent.createMany.mock.calls[0][0].skipDuplicates).toBe(true);
    });

    it('raises a BMC brute-force incident (without blocking IronWatch access)', async () => {
      const { prisma, notifications, svc } = setup();
      prisma.securityEvent.createMany.mockResolvedValue({ count: 1 });
      prisma.securityEvent.count.mockResolvedValue(7);

      await svc.ingestBmcEntries(asset, [
        { logServiceId: 'Lclog', entries: [{ Id: '950', Message: 'Unable to log in for root from 45.148.10.22 using SSH.' }] },
      ]);

      const incident = prisma.securityEvent.create.mock.calls.map((c) => c[0].data).find((d) => d.type === 'BMC_BRUTE_FORCE');
      expect(incident).toMatchObject({ organizationId: 'org-1', assetId: 'a1', sourceIp: '45.148.10.22', severity: 'CRITICAL' });
      expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
      expect(notifications.sendAlert).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ assetHostname: 'r640-01', message: expect.stringContaining('7 failed BMC logins') }),
      );
    });

    it('flags a successful BMC login from an address that kept failing', async () => {
      const { prisma, svc } = setup();
      prisma.securityEvent.createMany.mockResolvedValue({ count: 1 });
      prisma.securityEvent.count
        .mockResolvedValueOnce(2) // failures in the last hour: below the brute-force bar
        .mockResolvedValueOnce(4); // failures in the last 24 h before this success

      await svc.ingestBmcEntries(asset, [
        { logServiceId: 'Lclog', entries: [{ Id: '960', MessageId: 'IDRAC.2.9.USR0030', Message: 'Successfully logged in using root, from 45.148.10.22 and GUI.' }] },
      ]);

      const types = prisma.securityEvent.create.mock.calls.map((c) => c[0].data.type);
      expect(types).toEqual(['BMC_SUSPICIOUS_LOGIN']);
      expect(prisma.securityEvent.create.mock.calls[0][0].data.message).toContain('after 4 failed attempts');
    });

    it('does nothing when every entry was already imported', async () => {
      const { prisma, notifications, svc } = setup();
      prisma.securityEvent.createMany.mockResolvedValue({ count: 0 });
      const added = await svc.ingestBmcEntries(asset, [
        { logServiceId: 'Lclog', entries: [{ Id: '901', Message: 'Unable to log in for root from 45.148.10.22 using GUI.' }] },
      ]);
      expect(added).toBe(0);
      expect(prisma.securityEvent.count).not.toHaveBeenCalled();
      expect(notifications.sendAlert).not.toHaveBeenCalled();
    });
  });
});

describe('trusted IPs', () => {
  it('accepts single addresses and IPv4 ranges only', () => {
    expect(normalizeCidr(' 157.20.211.248 ')).toBe('157.20.211.248');
    expect(normalizeCidr('157.20.211.0/24')).toBe('157.20.211.0/24');
    expect(normalizeCidr('157.20.211.0/4')).toBeNull(); // too wide
    expect(normalizeCidr('300.1.1.1')).toBeNull();
    expect(normalizeCidr('hello')).toBeNull();
    expect(normalizeCidr('2001:DB8::1')).toBe('2001:db8::1');
  });

  it('matches addresses inside a range', () => {
    expect(ipInRange('157.20.211.248', '157.20.211.0/24')).toBe(true);
    expect(ipInRange('157.20.212.1', '157.20.211.0/24')).toBe(false);
    expect(ipInRange('10.0.0.5', '10.0.0.5')).toBe(true);
  });
});
