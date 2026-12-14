import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as tls from 'tls';
import type { Duplex } from 'stream';
import { AgentTunnelService } from '../agents/agent-tunnel.service';
import { BmcConsoleService, ConsoleSession } from './bmc-console.service';
import { redactUrl } from '../../common/utils/redact-url';

/** __Host-: the browser keeps it to this exact host, Secure, Path=/ (no Domain to stretch it to others). */
export const CONSOLE_COOKIE = '__Host-iw_console';
const START_PATH = '/__ironwatch/start';
const END_PATH = '/__ironwatch/end';
/** IronWatch's own cookies: never forwarded to a BMC, never overwritten by one. */
const PROTECTED_COOKIES = new Set([CONSOLE_COOKIE, '__iw_console', 'access_token', 'refresh_token']);
/**
 * Every BMC console shares this one origin (IW-AUD-016). Before a console starts, after it ends and
 * when its session is gone, the browser drops what earlier BMC pages left there: storage, service
 * workers and cache. Not "cookies": that would also sign the person out of IronWatch.
 */
const CLEAR_SITE_DATA = '"cache", "storage"';

/** Set-Cookie headers that expire the cookies an earlier BMC left on the console origin. */
export function expireBmcCookies(header: string | undefined): string[] {
  const names = new Set(
    (header ?? '')
      .split(';')
      .map((c) => c.trim().split('=')[0])
      .filter((n) => n && !PROTECTED_COOKIES.has(n) && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(n)),
  );
  return [...names].map((n) => `${n}=; Path=/; Max-Age=0; Secure`);
}
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
]);

/**
 * Response headers a BMC page may not send to the browser: Clear-Site-Data could wipe the IronWatch
 * sign-in on the same host, and a wider service-worker scope would let it outlive its console.
 */
const BMC_MAY_NOT_SET = new Set(['clear-site-data', 'service-worker-allowed']);

const cookieValue = (header: string | undefined, name: string) =>
  header
    ?.split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/** The browser's cookies minus IronWatch's own (the BMC must never see an IronWatch token). */
export function bmcCookieHeader(header: string | undefined): string | undefined {
  const kept = (header ?? '')
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !PROTECTED_COOKIES.has(c.split('=')[0]));
  return kept.length ? kept.join('; ') : undefined;
}

/** Request headers as the BMC expects them: its own Host/Origin/Referer, no proxy headers. */
export function bmcRequestHeaders(headers: http.IncomingHttpHeaders, bmcHost: string, keepUpgrade = false): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    if (HOP_BY_HOP.has(k) && !(keepUpgrade && (k === 'connection' || k === 'upgrade'))) continue;
    out[k] = v;
  }
  const origin = `https://${net.isIPv6(bmcHost) ? `[${bmcHost}]` : bmcHost}`;
  out.host = net.isIPv6(bmcHost) ? `[${bmcHost}]` : bmcHost;
  if (headers.origin) out.origin = origin; // BMCs check Origin/Referer against themselves (CSRF)
  if (typeof headers.referer === 'string') {
    try {
      const r = new URL(headers.referer);
      out.referer = `${origin}${r.pathname}${r.search}`;
    } catch {
      delete out.referer;
    }
  }
  const cookie = bmcCookieHeader(typeof headers.cookie === 'string' ? headers.cookie : undefined);
  if (cookie) out.cookie = cookie;
  else delete out.cookie;
  return out;
}

/** Response headers for the browser: BMC-absolute redirects made relative, cookies without Domain. */
export function browserResponseHeaders(headers: http.IncomingHttpHeaders, bmcHost: string): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || HOP_BY_HOP.has(k) || BMC_MAY_NOT_SET.has(k)) continue;
    out[k] = v;
  }
  if (typeof headers.location === 'string') {
    const m = headers.location.match(/^https?:\/\/([^/]+)(\/.*)?$/i);
    if (m && m[1].replace(/:\d+$/, '').replace(/^\[|\]$/g, '') === bmcHost) out.location = m[2] || '/';
  }
  if (headers['set-cookie']) {
    out['set-cookie'] = headers['set-cookie']
      .filter((c) => !PROTECTED_COOKIES.has(c.split('=')[0].trim()))
      .map((c) => c.replace(/;\s*domain=[^;]*/gi, ''));
  }
  return out;
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui,sans-serif;background:#0b1220;color:#e2e8f0;display:grid;place-items:center;height:100vh;margin:0">` +
  `<div style="max-width:32rem;padding:2rem"><h1 style="font-size:1.2rem">${title}</h1><p style="color:#94a3b8;line-height:1.5">${text}</p></div>`;

/**
 * Second HTTP listener (BMC_CONSOLE_LISTEN_PORT, default 4080; nginx publishes it as :9443) that
 * relays a browser tab to one BMC's web interface. Kept apart from the API server so the BMC's
 * pages, cookies and scripts live on their own origin.
 */
@Injectable()
export class BmcConsoleProxy implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BmcConsoleProxy.name);
  private server?: http.Server;

  constructor(
    private readonly consoles: BmcConsoleService,
    private readonly tunnel: AgentTunnelService,
  ) {}

  onModuleInit() {
    const port = Number(process.env.BMC_CONSOLE_LISTEN_PORT || 4080);
    if (!port) return;
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on('upgrade', (req, socket, head) => void this.upgrade(req, socket, head));
    this.server.on('error', (err) => this.logger.error(`BMC console listener: ${err.message}`));
    this.server.listen(port, '0.0.0.0', () => this.logger.log(`BMC web console proxy listening on :${port}`));
  }

  onModuleDestroy() {
    this.server?.close();
  }

  private session(req: http.IncomingMessage): ConsoleSession | null {
    return this.consoles.get(cookieValue(req.headers.cookie, CONSOLE_COOKIE));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://console');

    if (url.pathname === START_PATH) {
      const s = this.consoles.redeem(url.searchParams.get('ticket') ?? '');
      if (!s) {
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(page('Console link expired', 'This link works once and only for a minute. Open the BMC web console again from IronWatch.'));
      }
      res.writeHead(302, {
        'set-cookie': [...expireBmcCookies(req.headers.cookie), `${CONSOLE_COOKIE}=${s.id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${8 * 3600}`],
        'clear-site-data': CLEAR_SITE_DATA,
        location: '/',
        'cache-control': 'no-store',
      });
      return res.end();
    }

    const s = this.session(req);
    if (url.pathname === END_PATH) {
      if (s) this.consoles.close(s.id, 'closed by user');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': [...expireBmcCookies(req.headers.cookie), `${CONSOLE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure`],
        'clear-site-data': CLEAR_SITE_DATA,
      });
      return res.end(page('Console closed', 'You can close this tab.'));
    }
    if (!s) {
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': expireBmcCookies(req.headers.cookie), 'clear-site-data': CLEAR_SITE_DATA });
      return res.end(page('No console session', 'This console session has ended or was never opened. Open the BMC web console again from the server page in IronWatch.'));
    }
    // No BMC page may install a service worker here: it would stay on the shared origin after the console ends
    if (req.headers['service-worker'] === 'script') {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Service workers are not allowed in the IronWatch console');
    }

    const upstream = https.request(
      {
        host: s.host,
        port: s.port,
        method: req.method,
        path: req.url,
        headers: bmcRequestHeaders(req.headers, s.host),
        agent: s.agent, // the agent decides certificate checking (REDFISH_VERIFY_SSL for direct BMCs)
        servername: net.isIP(s.host) ? undefined : s.host,
        timeout: 120_000,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.statusMessage, browserResponseHeaders(up.headers, s.host));
        up.pipe(res);
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('BMC did not answer in time')));
    upstream.on('error', (err) => {
      this.logger.warn(`Console ${s.assetName}: ${req.method} ${redactUrl(req.url ?? '')} failed: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page('BMC not reachable', `IronWatch could not reach the BMC of ${s.assetName}: ${err.message}`));
      } else {
        res.destroy();
      }
    });
    req.pipe(upstream);
  }

  /** WebSockets (e.g. the iLO / iDRAC HTML5 remote console): raw byte relay after the handshake. */
  private async upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const s = this.session(req);
    if (!s) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.on('error', () => undefined);
    let bmc: tls.TLSSocket;
    try {
      const stream = await this.tunnel.connect(s.agentId, s.host, s.port);
      bmc = tls.connect({ socket: stream, rejectUnauthorized: false, servername: net.isIP(s.host) ? undefined : s.host });
    } catch (err) {
      socket.end(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n`);
      this.logger.warn(`Console ${s.assetName}: WebSocket to BMC failed: ${err instanceof Error ? err.message : err}`);
      return;
    }
    const headers = bmcRequestHeaders(req.headers, s.host, true);
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) {
      for (const value of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${value}`);
    }
    bmc.on('secureConnect', () => {
      bmc.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) bmc.write(head);
      bmc.pipe(socket);
      socket.pipe(bmc);
    });
    const end = () => {
      bmc.destroy();
      socket.destroy();
    };
    bmc.on('error', end);
    bmc.on('close', end);
    socket.on('close', end);
  }
}
