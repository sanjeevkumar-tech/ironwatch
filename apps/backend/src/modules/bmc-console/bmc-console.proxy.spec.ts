import * as http from 'http';
import * as net from 'net';
import { BmcConsoleProxy, CONSOLE_COOKIE, bmcCookieHeader, bmcRequestHeaders, browserResponseHeaders, expireBmcCookies } from './bmc-console.proxy';

describe('BMC console header rewriting', () => {
  it('never forwards IronWatch cookies to the BMC', () => {
    expect(bmcCookieHeader('access_token=JWT; sessionKey=ilo123; __iw_console=abc; refresh_token=r')).toBe('sessionKey=ilo123');
    expect(bmcCookieHeader('access_token=JWT; __iw_console=abc')).toBeUndefined();
  });

  it('rewrites Host, Origin and Referer to the BMC and drops proxy headers', () => {
    const h = bmcRequestHeaders(
      {
        host: '163.227.190.66:9443',
        origin: 'https://163.227.190.66:9443',
        referer: 'https://163.227.190.66:9443/html/login.html?x=1',
        cookie: 'access_token=JWT; sessionKey=s',
        'x-forwarded-for': '1.2.3.4',
        connection: 'keep-alive',
        'content-type': 'application/json',
      },
      '10.12.14.4',
    );
    expect(h).toMatchObject({
      host: '10.12.14.4',
      origin: 'https://10.12.14.4',
      referer: 'https://10.12.14.4/html/login.html?x=1',
      cookie: 'sessionKey=s',
      'content-type': 'application/json',
    });
    expect(h['x-forwarded-for']).toBeUndefined();
    expect(h.connection).toBeUndefined();
  });

  it('keeps the WebSocket upgrade headers for the remote console', () => {
    const h = bmcRequestHeaders({ host: 'x', connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'k' }, '10.12.14.4', true);
    expect(h).toMatchObject({ connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'k' });
  });

  it('makes BMC redirects relative and strips cookie domains', () => {
    const h = browserResponseHeaders(
      {
        location: 'https://10.12.14.4:443/html/application.html',
        'set-cookie': ['sessionKey=abc; Path=/; Domain=10.12.14.4; Secure', 'access_token=evil; Path=/'],
        'transfer-encoding': 'chunked',
      },
      '10.12.14.4',
    );
    expect(h.location).toBe('/html/application.html');
    expect(h['set-cookie']).toEqual(['sessionKey=abc; Path=/; Secure']);
    expect(h['transfer-encoding']).toBeUndefined();
  });

  it('leaves redirects to other hosts alone', () => {
    expect(browserResponseHeaders({ location: 'https://support.hpe.com/' }, '10.12.14.4').location).toBe('https://support.hpe.com/');
  });
});

describe('BMC consoles on one shared origin (IW-AUD-016)', () => {
  let proxy: BmcConsoleProxy;
  let port: number;
  const session = { id: 'sess-1', assetName: 'srv1', host: '127.0.0.1', port: 1, agentId: null };
  const consoles = {
    redeem: jest.fn((t: string) => (t === 'good' ? session : null)),
    get: jest.fn((id?: string) => (id === 'sess-1' ? session : null)),
    close: jest.fn(),
  };

  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
      }).on('error', reject);
    });

  beforeAll(async () => {
    port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    process.env.BMC_CONSOLE_LISTEN_PORT = String(port);
    proxy = new BmcConsoleProxy(consoles as never, {} as never);
    proxy.onModuleInit();
    await new Promise((r) => setTimeout(r, 100));
  });
  afterAll(() => {
    proxy.onModuleDestroy();
    delete process.env.BMC_CONSOLE_LISTEN_PORT;
  });

  it('starts a console with a __Host- cookie and clears what the last BMC left behind', async () => {
    const res = await get('/__ironwatch/start?ticket=good', { cookie: 'SESSION=ilo-old; access_token=jwt; QSESSIONID=x' });
    expect(res.status).toBe(302);
    expect(res.headers['clear-site-data']).toBe('"cache", "storage"');
    const cookies = res.headers['set-cookie'] ?? [];
    expect(cookies).toContain('SESSION=; Path=/; Max-Age=0; Secure');
    expect(cookies).toContain('QSESSIONID=; Path=/; Max-Age=0; Secure');
    expect(cookies.some((c) => c.startsWith('access_token='))).toBe(false); // the IronWatch sign-in stays
    expect(cookies.some((c) => c.startsWith(`${CONSOLE_COOKIE}=sess-1;`) && /Path=\/;.*Secure/.test(c))).toBe(true);
  });

  it('clears the origin again when the console ends or the session is gone', async () => {
    const end = await get('/__ironwatch/end', { cookie: `${CONSOLE_COOKIE}=sess-1` });
    expect(end.headers['clear-site-data']).toBe('"cache", "storage"');
    expect(consoles.close).toHaveBeenCalledWith('sess-1', 'closed by user');
    const gone = await get('/', { cookie: `${CONSOLE_COOKIE}=nope` });
    expect(gone.status).toBe(401);
    expect(gone.headers['clear-site-data']).toBe('"cache", "storage"');
  });

  it('refuses to load a service worker for a BMC page', async () => {
    const res = await get('/sw.js', { cookie: `${CONSOLE_COOKIE}=sess-1`, 'service-worker': 'script' });
    expect(res.status).toBe(403);
  });

  it('does not pass on Clear-Site-Data or a wider service-worker scope from a BMC', () => {
    const out = browserResponseHeaders({ 'clear-site-data': '"cookies"', 'service-worker-allowed': '/', 'content-type': 'text/html' }, '10.0.0.5');
    expect(out).toEqual({ 'content-type': 'text/html' });
  });

  it('expires only BMC cookies', () => {
    expect(expireBmcCookies(`a=1; ${CONSOLE_COOKIE}=s; refresh_token=r; bad name=2`)).toEqual(['a=; Path=/; Max-Age=0; Secure']);
    expect(expireBmcCookies(undefined)).toEqual([]);
  });
});
