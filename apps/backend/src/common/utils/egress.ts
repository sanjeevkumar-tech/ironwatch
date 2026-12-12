import { BadRequestException } from '@nestjs/common';
import { lookup as dnsLookup, promises as dns } from 'dns';
import type { LookupAddress, LookupOptions } from 'dns';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';
import { isPrivateAddress } from './network-policy';

/**
 * Addresses an admin types for outbound calls (webhook and Slack URLs, an LDAP server to test) may not
 * point back into the networks around this server: loopback, the Docker network (database, Redis),
 * cloud metadata or private ranges (IW-AUD-022). On by default in production. Set
 * OUTBOUND_ALLOW_PRIVATE=true only when IronWatch itself runs inside the network those targets live in.
 */
export function privateEgressBlocked(): boolean {
  const v = process.env.OUTBOUND_ALLOW_PRIVATE;
  if (v === undefined || v === '') return process.env.NODE_ENV === 'production';
  return !(v === 'true' || v === '1');
}

const refusal = (what: string) =>
  new BadRequestException(`${what} points at a private or internal address. IronWatch sends only to public Internet addresses.`);

const bare = (host: string) => host.trim().replace(/^\[|\]$/g, '');

/**
 * The address to connect to for `host`, checked against the policy: an IP literal as it is, a name
 * resolved once (every address it answers with must be public). Connect to the returned address, so a
 * name that answers differently a second time (DNS rebinding) cannot reach an internal one.
 */
export async function resolveEgressHost(host: string, what = 'This address'): Promise<string> {
  const h = bare(host);
  if (!h) throw new BadRequestException(`${what} has no host`);
  if (isIP(h)) {
    if (privateEgressBlocked() && isPrivateAddress(h)) throw refusal(what);
    return h;
  }
  if (!privateEgressBlocked()) return h;
  let addresses: LookupAddress[];
  try {
    addresses = await dns.lookup(h, { all: true });
  } catch {
    throw new BadRequestException(`${what}: the host name ${h} does not resolve`);
  }
  if (!addresses.length) throw new BadRequestException(`${what}: the host name ${h} does not resolve`);
  if (addresses.some((a) => isPrivateAddress(a.address))) throw refusal(what);
  return addresses[0].address;
}

/** Checks an outbound URL before it is saved or called: http(s) only and, in production, a public host. */
export async function assertEgressUrl(raw: unknown, what = 'This URL'): Promise<URL> {
  let u: URL;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    throw new BadRequestException(`${what} is not a valid URL`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new BadRequestException(`${what} must start with https:// or http://`);
  // WHATWG URL already turned "0x7f000001" and "2130706433" into 127.0.0.1 and "[::ffff:127.0.0.1]" into hex
  await resolveEgressHost(u.hostname, what);
  return u;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup for outbound sockets: the policy is checked again on the answer the socket actually uses. */
export function egressLookup(hostname: string, options: LookupOptions | number | LookupCallback, callback?: LookupCallback): void {
  const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
  const opts: LookupOptions = typeof options === 'object' && options ? options : typeof options === 'number' ? { family: options } : {};
  dnsLookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err, opts.all ? [] : '');
    if (privateEgressBlocked() && addresses.some((a) => isPrivateAddress(a.address))) {
      const e = new Error(`${hostname} resolves to a private or internal address`) as NodeJS.ErrnoException;
      e.code = 'EPRIVATEEGRESS';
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

const httpAgent = new http.Agent({ lookup: egressLookup });
const httpsAgent = new https.Agent({ lookup: egressLookup });

/**
 * Request options for a call to an admin-supplied URL: sockets that re-check the address, no proxy
 * from the environment and no redirects (a public URL that redirects to http://127.0.0.1 is not followed).
 */
export const egressRequestOptions = () => ({ httpAgent, httpsAgent, proxy: false as const, maxRedirects: 0, timeout: 15000 });
