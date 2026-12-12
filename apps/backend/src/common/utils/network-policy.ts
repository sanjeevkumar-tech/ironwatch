import { BadRequestException } from '@nestjs/common';
import { promises as dns } from 'dns';
import { isIP } from 'net';

/**
 * Private BMC networks are reached only through a DC agent (outbound WSS from the data center).
 * With PRIVATE_BMC_REQUIRES_AGENT=true (the production default) IronWatch never opens a direct
 * connection from the VPS to a private, loopback or link-local address, so there is no
 * "Internet -> VPS -> 10.x BMC" path. Set it to false only when IronWatch itself runs inside the
 * management network or a separately secured VPN routes those addresses.
 */
export function privateBmcRequiresAgent(): boolean {
  const v = process.env.PRIVATE_BMC_REQUIRES_AGENT;
  if (v === undefined || v === '') return process.env.NODE_ENV === 'production';
  return v === 'true' || v === '1';
}

const toInt = (ip: string) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0) >>> 0;
const inV4 = (ip: string, base: string, bits: number) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((toInt(ip) & mask) >>> 0) === ((toInt(base) & mask) >>> 0);
};

/** IPv4 ranges that are not a public host on the Internet (IW-AUD-021: 0.0.0.0/8 reaches this machine on Linux). */
const NOT_PUBLIC_V4: [string, number][] = [
  ['0.0.0.0', 8], // "this network": 0.0.0.0 connects to localhost
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

/** The 16 bytes of an IPv6 address in any spelling ("::ffff:7f00:1", "::ffff:127.0.0.1", "64:ff9b::a00:1"), or null. */
export function ipv6Bytes(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (isIP(s) !== 6) return null;
  // A trailing dotted IPv4 becomes two hex groups
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const p = dotted[2].split('.').map(Number);
    s = `${dotted[1]}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (groups.length !== 8) return null;
  return groups.flatMap((g) => {
    const n = parseInt(g || '0', 16);
    return [n >> 8, n & 0xff];
  });
}

const v4Of = (b: number[], at: number) => b.slice(at, at + 4).join('.');
const zeros = (b: number[], from: number, to: number) => b.slice(from, to).every((x) => x === 0);

/**
 * True when the address is not a public Internet host: RFC 1918, CGNAT, loopback, link-local, "this
 * network", multicast and reserved space, and every IPv6 spelling that carries one of those
 * (IPv4-mapped in hex or dotted form, IPv4-compatible, NAT64 64:ff9b::/96, 6to4 2002::/16), plus
 * IPv6 unique-local, link-local, site-local, multicast, Teredo and the local-use NAT64 prefix.
 */
export function isPrivateAddress(ip: string): boolean {
  const host = ip.trim().replace(/^\[|\]$/g, '');
  const v = isIP(host);
  if (v === 4) return NOT_PUBLIC_V4.some(([base, bits]) => inV4(host, base, bits));
  const b = ipv6Bytes(host);
  if (!b) return false;
  if (zeros(b, 0, 16)) return true; // ::
  if (zeros(b, 0, 15) && b[15] === 1) return true; // ::1
  if (zeros(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateAddress(v4Of(b, 12)); // ::ffff:a.b.c.d
  if (zeros(b, 0, 12)) return isPrivateAddress(v4Of(b, 12)); // ::a.b.c.d (IPv4-compatible)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    // 64:ff9b::/96 well-known NAT64 carries an IPv4 address; 64:ff9b:1::/48 is local-use NAT64
    return zeros(b, 4, 12) ? isPrivateAddress(v4Of(b, 12)) : b[4] === 0 && b[5] === 1;
  }
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateAddress(v4Of(b, 2)); // 6to4
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return true; // Teredo
  if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local (deprecated)
  if (b[0] === 0xff) return true; // multicast
  return false;
}

/**
 * The address to connect to for a direct (non-agent) BMC connection made by a tool that resolves the
 * name itself (ipmitool): the name is resolved once here, checked, and the checked address is used,
 * so a DNS answer that changes between the check and the connection cannot reach a private address.
 */
export async function resolveDirectBmc(host: string): Promise<string> {
  if (!privateBmcRequiresAgent()) return host;
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) {
    if (isPrivateAddress(bare)) throw privateRefusal(host);
    return bare;
  }
  let all: { address: string }[];
  try {
    all = await dns.lookup(bare, { all: true });
  } catch {
    return host; // unresolvable: ipmitool reports it
  }
  if (!all.length) return host;
  if (all.some((a) => isPrivateAddress(a.address))) throw privateRefusal(host);
  return all[0].address;
}

const privateRefusal = (host: string) =>
  new BadRequestException(
    `${host} is a private address. IronWatch reaches private BMC networks only through a DC agent: ` +
      'add an agent for that data center (DC Agents) and choose it under "Reached via" on this server.',
  );

/**
 * Throws when a direct (non-agent) connection to `host` is not allowed by policy.
 * Host names are resolved, so a name pointing at a private address is refused too.
 */
export async function assertDirectBmcAllowed(host: string): Promise<void> {
  if (!privateBmcRequiresAgent()) return;
  let addresses: string[] = [];
  if (isIP(host.replace(/^\[|\]$/g, ''))) {
    addresses = [host.replace(/^\[|\]$/g, '')];
  } else {
    try {
      addresses = (await dns.lookup(host, { all: true })).map((a) => a.address);
    } catch {
      return; // unresolvable: the connection itself will fail with a clear error
    }
  }
  if (addresses.some(isPrivateAddress)) throw privateRefusal(host);
}

// ── Picking the DC agent for an address ──────────────────────────────────────

/** True when the IPv4 address lies in the CIDR network ("10.12.14.0/24"). */
export function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw = '32'] = cidr.split('/');
  const bits = Number(bitsRaw);
  if (isIP(ip) !== 4 || isIP(base) !== 4 || !(bits >= 0 && bits <= 32)) return false;
  return inV4(ip, base, bits);
}

/** The agent whose allowed networks contain the address, most specific network first. */
export function agentForAddress<A extends { allowedNetworks: string[] }>(agents: A[], ip: string | undefined): A | undefined {
  if (!ip) return undefined;
  let best: { agent: A; bits: number } | undefined;
  for (const a of agents) {
    for (const n of a.allowedNetworks) {
      const bits = Number(n.split('/')[1] ?? 32);
      if (inCidr(ip, n) && (!best || bits > best.bits)) best = { agent: a, bits };
    }
  }
  return best?.agent;
}
