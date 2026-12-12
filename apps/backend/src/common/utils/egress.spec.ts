import axios from 'axios';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { assertEgressUrl, egressRequestOptions, privateEgressBlocked, resolveEgressHost } from './egress';

/** IW-AUD-022: webhook / Slack URLs and the LDAP test may not point back into the server's own networks. */
describe('outbound (egress) policy', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });
  const production = () => {
    process.env.NODE_ENV = 'production';
    delete process.env.OUTBOUND_ALLOW_PRIVATE;
  };

  it('is on in production and can be switched off for an install inside the target network', () => {
    production();
    expect(privateEgressBlocked()).toBe(true);
    process.env.OUTBOUND_ALLOW_PRIVATE = 'true';
    expect(privateEgressBlocked()).toBe(false);
    process.env.NODE_ENV = 'development';
    delete process.env.OUTBOUND_ALLOW_PRIVATE;
    expect(privateEgressBlocked()).toBe(false);
  });

  it.each([
    'http://127.0.0.1:6379/',
    'http://0x7f000001/', // URL() reads it as 127.0.0.1
    'http://2130706433/',
    'http://0.0.0.0:5432/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::1]:3001/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.12.14.190/',
    'http://localhost:3001/api/v1/health',
  ])('refuses %s in production', async (url) => {
    production();
    await expect(assertEgressUrl(url, 'The webhook URL')).rejects.toThrow(/private or internal address/);
  });

  it('refuses other schemes and names that do not resolve', async () => {
    production();
    await expect(assertEgressUrl('file:///etc/passwd')).rejects.toThrow(/https:\/\/ or http:\/\//);
    await expect(assertEgressUrl('gopher://example.com/')).rejects.toThrow(/https:\/\/ or http:\/\//);
    await expect(assertEgressUrl('not a url')).rejects.toThrow(/not a valid URL/);
    await expect(assertEgressUrl('https://no-such-host.invalid/hook')).rejects.toThrow(/does not resolve/);
  });

  it('lets public addresses through', async () => {
    production();
    await expect(assertEgressUrl('https://203.0.113.7/hooks/abc')).resolves.toBeInstanceOf(URL);
    await expect(resolveEgressHost('8.8.8.8', 'The LDAP server')).resolves.toBe('8.8.8.8');
    await expect(resolveEgressHost('127.0.0.1', 'The LDAP server')).rejects.toThrow(/The LDAP server points at a private/);
  });

  describe('on the socket', () => {
    let server: http.Server;
    let port: number;
    beforeAll(async () => {
      server = http.createServer((req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: 'http://127.0.0.1:1/' });
          return res.end();
        }
        res.end('ok');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => new Promise((r) => server.close(r)));

    it('refuses a name that resolves to an internal address when the socket connects (DNS rebinding)', async () => {
      production();
      const err = await axios.get(`http://localhost:${port}/`, egressRequestOptions()).catch((e: unknown) => e);
      expect((err as { code?: string }).code).toBe('EPRIVATEEGRESS');
    });

    it('does not follow a redirect', async () => {
      process.env.OUTBOUND_ALLOW_PRIVATE = 'true';
      const err = await axios.get(`http://localhost:${port}/redirect`, egressRequestOptions()).catch((e: unknown) => e);
      expect(axios.isAxiosError(err) && err.response?.status).toBe(302);
    });
  });
});
