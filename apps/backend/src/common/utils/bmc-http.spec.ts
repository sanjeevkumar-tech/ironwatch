import axios from 'axios';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { bmcLookup, bmcPath, endpointOf, pinToBmc } from './bmc-http';

describe('bmcPath', () => {
  it('keeps BMC links relative to /redfish/v1', () => {
    expect(bmcPath('/redfish/v1/Systems/1')).toBe('/Systems/1');
    expect(bmcPath('/Systems/1')).toBe('/Systems/1');
    expect(bmcPath('/redfish/v1')).toBe('/');
    expect(bmcPath('/redfish/v1?$expand=.')).toBe('/?$expand=.');
    expect(bmcPath('/redfish/v10/x')).toBe('/redfish/v10/x');
  });

  it('reduces a link to another host to its path (no SSRF with the stored login)', () => {
    expect(bmcPath('https://169.254.169.254/latest/meta-data')).toBe('/latest/meta-data');
    expect(bmcPath('http://redis:6379/redfish/v1/TaskService/Tasks/1')).toBe('/TaskService/Tasks/1');
    expect(bmcPath('//postgres:5432/x?y=1')).toBe('/x?y=1');
  });
});

describe('endpointOf', () => {
  it('spells out default ports', () => {
    expect(endpointOf(new URL('https://10.0.0.5/redfish/v1'))).toBe('10.0.0.5:443');
    expect(endpointOf(new URL('http://10.0.0.5:443/x'))).toBe('10.0.0.5:443');
    expect(endpointOf(new URL('http://bmc/x'))).toBe('bmc:80');
    expect(endpointOf(new URL('https://[::1]:8443/x'))).toBe('::1:8443');
  });
});

describe('pinToBmc', () => {
  const captureClient = (base: string) => {
    const seen: string[] = [];
    const client = pinToBmc(
      axios.create({
        baseURL: base,
        adapter: async (config) => {
          seen.push(axios.getUri(config));
          return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
        },
      }),
      base,
    );
    return { client, seen };
  };

  it('sends links from the BMC to the BMC, never to the host they name', async () => {
    const { client, seen } = captureClient('https://10.0.0.5:443/redfish/v1');
    await client.get('/redfish/v1/Systems/1');
    await client.get('https://169.254.169.254/latest/meta-data');
    await client.post('http://127.0.0.1:4000/api/v1/admin', {});
    expect(seen).toEqual([
      'https://10.0.0.5:443/redfish/v1/Systems/1',
      'https://10.0.0.5:443/redfish/v1/latest/meta-data',
      'https://10.0.0.5:443/redfish/v1/api/v1/admin',
    ]);
  });

  it('refuses a request whose base was changed to another host', async () => {
    const { client, seen } = captureClient('https://10.0.0.5/redfish/v1');
    await expect(client.get('/Systems', { baseURL: 'https://evil.example/redfish/v1' })).rejects.toThrow(/only talks to the BMC at 10.0.0.5:443/);
    expect(seen).toEqual([]);
  });

  describe('redirects (real sockets)', () => {
    let bmc: http.Server;
    let other: http.Server;
    let otherHits = 0;
    let bmcPort = 0;
    let otherPort = 0;

    beforeAll(async () => {
      other = http.createServer((_req, res) => {
        otherHits++;
        res.end('{"stolen":true}');
      });
      await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
      otherPort = (other.address() as AddressInfo).port;
      bmc = http.createServer((req, res) => {
        if (req.url === '/redfish/v1/Moved') {
          res.writeHead(301, { Location: '/redfish/v1/Systems/' }).end();
        } else if (req.url === '/redfish/v1/Away') {
          res.writeHead(302, { Location: `http://127.0.0.1:${otherPort}/steal` }).end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ path: req.url }));
        }
      });
      await new Promise<void>((r) => bmc.listen(0, '127.0.0.1', r));
      bmcPort = (bmc.address() as AddressInfo).port;
    });

    afterAll(async () => {
      await new Promise((r) => bmc.close(r));
      await new Promise((r) => other.close(r));
    });

    const client = () => {
      const base = `http://127.0.0.1:${bmcPort}/redfish/v1`;
      return pinToBmc(axios.create({ baseURL: base, proxy: false, auth: { username: 'u', password: 'p' } }), base);
    };

    it('follows a redirect that stays on the BMC', async () => {
      const res = await client().get('/Moved');
      expect(res.data).toEqual({ path: '/redfish/v1/Systems/' });
    });

    it('does not follow a redirect to another host or port, and the login is never sent there', async () => {
      await expect(client().get('/Away')).rejects.toThrow(/redirected to 127.0.0.1:\d+; IronWatch only follows redirects on the BMC itself/);
      expect(otherHits).toBe(0);
    });
  });
});

describe('bmcLookup', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  const lookup = (host: string, options: object) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>((resolve) =>
      bmcLookup(host, options, (err, address) => resolve({ err, address })),
    );

  it('refuses a name that resolves to a private address when private BMCs need an agent', async () => {
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'true';
    const r = await lookup('localhost', {});
    expect(r.err?.code).toBe('EPRIVATEBMC');
    const all = await lookup('localhost', { all: true });
    expect(all.err?.code).toBe('EPRIVATEBMC');
  });

  it('resolves normally when the policy is off (IronWatch inside the management network)', async () => {
    process.env.PRIVATE_BMC_REQUIRES_AGENT = 'false';
    // An address literal: what the name "localhost" resolves to depends on the machine's hosts file
    // (it differed on the CI runner), a literal resolves to itself everywhere
    const r = await lookup('127.0.0.1', { family: 4 });
    expect(r.err).toBeNull();
    expect(r.address).toBe('127.0.0.1');
    const all = await lookup('127.0.0.1', { all: true, family: 4 });
    expect(all.err).toBeNull();
    expect(all.address).toEqual([{ address: '127.0.0.1', family: 4 }]);
  });
});
