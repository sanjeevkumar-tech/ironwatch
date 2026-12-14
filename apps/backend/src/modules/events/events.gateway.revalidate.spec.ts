import jwt from 'jsonwebtoken';
import { EventsGateway, socketCorsOrigin } from './events.gateway';

const SECRET = 'test-secret-for-gateway-spec-0123456789';
const token = (claims: Record<string, unknown>) => jwt.sign(claims, SECRET, { issuer: 'nexusbmc', audience: 'nexusbmc-users' });

function makeClient(tok: string, id = 'sock1') {
  return {
    id,
    handshake: { auth: { token: tok }, query: {}, headers: {} },
    data: {} as Record<string, unknown>,
    join: jest.fn(),
    disconnect: jest.fn(),
  };
}

describe('Live updates end with the session and respect server scope (IW-AUD-046, IW-AUD-065)', () => {
  let sessionActive = true;
  let userActive = true;
  let memberActive = true;
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ isActive: userActive })) },
    session: { findUnique: jest.fn(async () => ({ isActive: sessionActive, expiresAt: new Date(Date.now() + 3_600_000) })) },
    organizationMember: { findFirst: jest.fn(async () => (memberActive ? { role: 'MEMBER' } : null)) },
  };
  let unrestricted = true;
  const access = { load: jest.fn(async () => ({ unrestricted })) };
  const gateway = new EventsGateway({ get: () => SECRET } as never, prisma as never, access as never);
  afterAll(() => gateway.onModuleDestroy());
  beforeEach(() => {
    sessionActive = userActive = memberActive = unrestricted = true;
  });

  it('refuses a socket whose session was signed out', async () => {
    sessionActive = false;
    const c = makeClient(token({ sub: 'u1', orgId: 'o1', sessionId: 's1' }));
    await gateway.handleConnection(c as never);
    expect(c.disconnect).toHaveBeenCalled();
    expect(c.join).not.toHaveBeenCalled();
  });

  it('closes open sockets once the session ends, the account is suspended or the member removed', async () => {
    const a = makeClient(token({ sub: 'u1', orgId: 'o1', sessionId: 's1' }), 'a');
    await gateway.handleConnection(a as never);
    expect(a.join).toHaveBeenCalledWith('org:o1');
    (gateway as unknown as { server: unknown }).server = { sockets: { sockets: new Map([['a', a]]) } };

    await gateway.revalidate();
    expect(a.disconnect).not.toHaveBeenCalled();

    sessionActive = false; // logout, password change, reset link
    await gateway.revalidate();
    expect(a.disconnect).toHaveBeenCalledWith(true);

    for (const end of [() => (userActive = false), () => (memberActive = false)]) {
      sessionActive = userActive = memberActive = true;
      const b = makeClient(token({ sub: 'u2', orgId: 'o1', sessionId: 's2' }), 'b');
      await gateway.handleConnection(b as never);
      (gateway as unknown as { server: unknown }).server = { sockets: { sockets: new Map([['b', b]]) } };
      end();
      await gateway.revalidate();
      expect(b.disconnect).toHaveBeenCalledWith(true);
    }
  });

  it('keeps a member limited to some servers out of organization-wide events', async () => {
    unrestricted = false;
    const c = makeClient(token({ sub: 'u3', orgId: 'o1' }));
    await gateway.handleConnection(c as never);
    expect(c.join).toHaveBeenCalledWith('user:u3');
    expect(c.join).not.toHaveBeenCalledWith('org:o1');
  });

  it('allows CORS only for the UI origins and for clients without an Origin', () => {
    process.env.CORS_ORIGIN = 'https://ironwatch.webyne.com, https://other.example/';
    const ask = (o?: string) => new Promise((r) => socketCorsOrigin(o, (_e, ok) => r(ok)));
    return Promise.all([
      expect(ask('https://ironwatch.webyne.com')).resolves.toBe(true),
      expect(ask('https://other.example')).resolves.toBe(true),
      expect(ask('https://evil.example')).resolves.toBe(false),
      expect(ask(undefined)).resolves.toBe(true),
    ]);
  });
});
