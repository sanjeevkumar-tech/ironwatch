import type { AxiosInstance } from 'axios';
import { lookup as dnsLookup } from 'dns';
import type { LookupAddress, LookupOptions } from 'dns';
import { isPrivateAddress, privateBmcRequiresAgent } from './network-policy';

/**
 * Links a BMC hands out (@odata.id, an action target, a task Location) are only paths on that same
 * BMC. A link that names another host ("https://169.254.169.254/...", "//redis:6379/") is reduced to
 * its path, so the request, with the BMC's stored login, never goes anywhere but the BMC it was
 * opened for (IW-AUD-005). Base-relative: "/redfish/v1/Systems/1" becomes "/Systems/1".
 */
export function bmcPath(link: string): string {
  let path = link.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.startsWith('//')) {
    try {
      const u = new URL(path, 'https://bmc.invalid');
      path = `${u.pathname}${u.search}`;
    } catch {
      throw new Error('The BMC gave a link IronWatch cannot read');
    }
  }
  if (/^\/redfish\/v1(?=\/|\?|$)/i.test(path)) {
    path = path.slice('/redfish/v1'.length);
    if (!path.startsWith('/')) path = `/${path}`;
  }
  return path;
}

/** host:port of a URL, with the default port spelled out, so http://h:443 and https://h are one BMC endpoint. */
export function endpointOf(u: { hostname: string; port?: string | number | null; protocol?: string | null }): string {
  const port = u.port ? String(u.port) : u.protocol === 'http:' ? '80' : '443';
  return `${u.hostname.replace(/^\[|\]$/g, '').toLowerCase()}:${port}`;
}

/**
 * Keeps an axios client on the BMC it was opened for: every request URL is reduced to a path on
 * the base URL and checked again before it is sent, and a redirect may only stay on the same
 * host and port (a BMC may move /redfish/v1 to /redfish/v1/, never to another machine).
 */
export function pinToBmc<T extends AxiosInstance>(client: T, baseUrl: string): T {
  const pinned = endpointOf(new URL(baseUrl));
  client.defaults.allowAbsoluteUrls = false;
  client.defaults.beforeRedirect = (options: Record<string, unknown>) => {
    const target = endpointOf({ hostname: String(options.hostname ?? ''), port: options.port as string | undefined, protocol: options.protocol as string | undefined });
    if (target !== pinned) throw new Error(`The BMC redirected to ${target}; IronWatch only follows redirects on the BMC itself (${pinned})`);
  };
  client.interceptors.request.use((config) => {
    if (typeof config.url === 'string') config.url = bmcPath(config.url);
    const full = new URL(client.getUri(config));
    if (endpointOf(full) !== pinned) throw new Error(`Refused a request to ${full.host}: this client only talks to the BMC at ${pinned}`);
    return config;
  });
  return client;
}

/**
 * Certificate checking for direct connections to BMCs and vCenters (IW-AUD-024). BMCs almost always
 * carry self-signed certificates, so it is off unless REDFISH_VERIFY_SSL / VMWARE_VERIFY_SSL is "true".
 * Connections through a DC agent are unaffected (the agent relays bytes; TLS still ends at the BMC).
 */
export const verifyTls = (flag: 'REDFISH_VERIFY_SSL' | 'VMWARE_VERIFY_SSL'): boolean => process.env[flag] === 'true' || process.env[flag] === '1';

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * dns.lookup for direct BMC sockets: when private BMCs must go through a DC agent, a name that
 * resolves to a private, loopback or link-local address is refused at connect time too. The
 * check before the client was built resolved the name once; this stops a name that answers
 * differently the second time (DNS rebinding).
 */
export function bmcLookup(hostname: string, options: LookupOptions | number | LookupCallback, callback?: LookupCallback): void {
  const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
  const opts: LookupOptions = typeof options === 'object' && options ? options : typeof options === 'number' ? { family: options } : {};
  dnsLookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err, opts.all ? [] : '');
    if (privateBmcRequiresAgent() && addresses.some((a) => isPrivateAddress(a.address))) {
      const e = new Error(`${hostname} resolves to a private address; IronWatch reaches private BMC networks only through a DC agent`) as NodeJS.ErrnoException;
      e.code = 'EPRIVATEBMC';
      return cb(e, opts.all ? [] : '');
    }
    if (opts.all) return cb(null, addresses);
    const first = addresses[0];
    if (!first) {
      const e = new Error(`${hostname} did not resolve`) as NodeJS.ErrnoException;
      e.code = 'ENOTFOUND';
      return cb(e, '');
    }
    cb(null, first.address, first.family);
  });
}
