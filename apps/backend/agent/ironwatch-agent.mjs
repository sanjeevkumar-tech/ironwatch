#!/usr/bin/env node
/**
 * Webyne IronWatch DC Agent
 *
 * Runs inside a data center (Yotta, CtrlS, NTT, Iron Mountain, ...) on any machine that can reach
 * the BMC network. It dials OUT to IronWatch over one WebSocket (HTTPS port 443), so the DC needs
 * no VPN, no port forwarding and no firewall change. IronWatch asks it to open TCP connections to
 * BMCs (Redfish 443, VNC 5900/5901) and it relays the bytes. It only connects to the networks you
 * allow with ALLOW_NETWORKS. On request it also reports this machine's ARP cache (which IP answers
 * from which MAC, Linux /proc/net/arp) for those networks, so IronWatch's IP address pages show
 * what is in use without a scan.
 *
 * Requirements: Node.js 22 or newer. No other dependencies.
 *
 * Usage:
 *   IRONWATCH_URL=https://ironwatch.example.com \
 *   AGENT_TOKEN=iwa_xxxxx \
 *   ALLOW_NETWORKS=10.12.12.0/24,10.11.12.0/24 \
 *   node ironwatch-agent.mjs
 *
 * Optional:
 *   ALLOW_PORTS=443,5900   TCP ports it may open on BMCs (default 443,5900,5901,5902: Redfish + VNC)
 *   AGENT_TOKEN_FILE=/path read the token from this file instead of AGENT_TOKEN
 *   NODE_EXTRA_CA_CERTS=/path/ca.pem   when IronWatch's certificate comes from a private CA or is
 *                          self-signed: the agent then trusts that certificate and still checks it
 *   AGENT_INSECURE_TLS=1   no certificate check at all; only accepted when IronWatch runs on this
 *                          same machine (IRONWATCH_URL https://127.0.0.1:...)
 *
 * The token is never accepted on the command line (--token): every user of the machine sees it in ps.
 */
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

const VERSION = '1.6.0';

// ── Configuration (environment variables, or --url / --allow / --ports flags) ─────────────────
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const BASE_URL = (flag('url') ?? process.env.IRONWATCH_URL ?? '').trim().replace(/\/+$/, '');
if (flag('token') !== undefined || argv.some((a) => a.startsWith('--token='))) {
  fail('--token is not accepted: every user of this machine can read it in the process list. Put the token in AGENT_TOKEN (e.g. a root-only EnvironmentFile) or in a file named by AGENT_TOKEN_FILE.');
}
function readTokenFile(path) {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch (err) {
    fail(`AGENT_TOKEN_FILE: cannot read ${path} (${err.code ?? err.message})`);
  }
}
const TOKEN = (process.env.AGENT_TOKEN_FILE ? readTokenFile(process.env.AGENT_TOKEN_FILE) : process.env.AGENT_TOKEN ?? '').trim();
const ALLOW = (flag('allow') ?? process.env.ALLOW_NETWORKS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const PORTS = (flag('ports') ?? process.env.ALLOW_PORTS ?? '443,5900,5901,5902')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n > 0 && n < 65536);

function fail(msg) {
  console.error(`[ironwatch-agent] ${msg}`);
  process.exit(1);
}
if (typeof WebSocket === 'undefined') fail(`Node.js 22 or newer is required (this is ${process.version}).`);
if (!/^https?:\/\//.test(BASE_URL)) fail('Set IRONWATCH_URL, e.g. https://ironwatch.example.com');
if (!TOKEN) fail('Set AGENT_TOKEN (shown in IronWatch when you added this agent).');
if (ALLOW.length === 0) fail('Set ALLOW_NETWORKS to the BMC networks of this DC, e.g. 10.12.12.0/24,10.11.12.0/24');

// Switching certificate checks off lets anyone on the path read the token and drive the relay (IW-AUD-050):
// only for an IronWatch on this same machine. Anything else trusts its own CA with NODE_EXTRA_CA_CERTS.
if (process.env.AGENT_INSECURE_TLS === '1') {
  const host = new URL(BASE_URL).hostname.replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (!loopback) {
    fail(
      `AGENT_INSECURE_TLS=1 is refused for ${host}: without certificate checks anyone between this DC and IronWatch can take the agent's token. ` +
        'If IronWatch uses a self-signed or private-CA certificate, save that certificate (PEM) on this machine, set NODE_EXTRA_CA_CERTS=/path/to/it and remove AGENT_INSECURE_TLS.',
    );
  }
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  console.warn('[ironwatch-agent] WARNING: certificate checks are OFF (AGENT_INSECURE_TLS=1). Accepted only because IronWatch is on this machine.');
}

const WS_URL = `${BASE_URL.replace(/^http/, 'ws')}/agent/ws`;

// ── Which addresses this agent may connect to ─────────────────────────────────────────────────
const toInt = (ip) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0) >>> 0;
const nets = ALLOW.map((c) => {
  const [ip, bits = '32'] = c.split('/');
  if (net.isIP(ip) !== 4 || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) fail(`ALLOW_NETWORKS: "${c}" is not an IPv4 network`);
  const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return { net: (toInt(ip) & mask) >>> 0, mask };
});
const allowedHost = (host) => net.isIP(host) === 4 && nets.some((n) => ((toInt(host) & n.mask) >>> 0) === n.net);
const allowedPort = (port) => PORTS.includes(Number(port));

/** Whether one of this machine's network cards is on the host's subnet (otherwise traffic goes to the default gateway). */
function onLocalNetwork(host) {
  if (net.isIP(host) !== 4) return true;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if ((a.family !== 'IPv4' && a.family !== 4) || a.internal || !a.cidr) continue;
      const bits = Number(a.cidr.split('/')[1]);
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if (((toInt(host) & mask) >>> 0) === ((toInt(a.address) & mask) >>> 0)) return true;
    }
  }
  return false;
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ── Tunnel ─────────────────────────────────────────────────────────────────────────────────────
let ws = null;
let backoff = 1000;
let heartbeatMs = 30_000;
let lastPong = 0;

// Own heartbeat: if IronWatch stops answering (dead link, server restart behind a proxy),
// drop the socket and reconnect instead of waiting for TCP to notice.
setInterval(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN || !lastPong) return;
  if (Date.now() - lastPong > heartbeatMs * 3) {
    reconnect(attempt, `no answer from IronWatch for ${Math.round((Date.now() - lastPong) / 1000)} s`);
    return;
  }
  send({ t: 'ping', ts: Date.now() });
}, 10_000).unref?.();
const channels = new Map(); // channel id -> net.Socket

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function sendData(ch, buf) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const frame = new Uint8Array(4 + buf.length);
  new DataView(frame.buffer).setUint32(0, ch);
  frame.set(buf, 4);
  ws.send(frame);
}

function closeAll(reason) {
  for (const s of channels.values()) s.destroy();
  channels.clear();
  if (reason) log(`closed all connections: ${reason}`);
}

function openChannel({ ch, host, port, udp }) {
  if (!allowedHost(host)) {
    log(`refused ${host}:${port} (not in ALLOW_NETWORKS)`);
    return send({ t: 'error', ch, msg: `${host} is not in this agent's ALLOW_NETWORKS` });
  }
  if (!allowedPort(port)) {
    log(`refused ${host}:${port} (port not in ALLOW_PORTS)`);
    return send({ t: 'error', ch, msg: `port ${port} is not in this agent's ALLOW_PORTS (${PORTS.join(',')})` });
  }
  if (udp) return openUdp({ ch, host, port });
  const sock = net.connect({ host, port });
  sock.setNoDelay(true);
  channels.set(ch, sock);
  let opened = false;
  const timer = setTimeout(() => {
    if (!opened) sock.destroy(new Error('connection timed out'));
  }, 8000);
  sock.on('connect', () => {
    opened = true;
    clearTimeout(timer);
    send({ t: 'opened', ch });
  });
  sock.on('data', (chunk) => sendData(ch, chunk));
  sock.on('error', (err) => {
    clearTimeout(timer);
    // Say plainly when the cause is this machine missing the BMC network card
    const hint = onLocalNetwork(host) ? '' : ` (this agent's machine has no network card on ${host}'s network; check its BMC network adapter)`;
    if (channels.get(ch) === sock) send({ t: 'error', ch, msg: `${host}:${port} ${err.code ?? ''} ${err.message}`.trim() + hint });
    channels.delete(ch);
  });
  sock.on('close', () => {
    clearTimeout(timer);
    if (channels.get(ch) === sock) {
      channels.delete(ch);
      send({ t: 'close', ch });
    }
  });
}

/** IPMI over LAN (UDP 623): each frame from IronWatch is one datagram to the BMC, each answer one frame back. */
function openUdp({ ch, host, port }) {
  const sock = dgram.createSocket('udp4');
  const wrap = {
    write: (buf) => sock.send(buf, port, host),
    end: () => sock.close(),
    destroy: () => {
      try {
        sock.close();
      } catch {
        // already closed
      }
    },
  };
  channels.set(ch, wrap);
  sock.on('message', (msg) => sendData(ch, msg));
  sock.on('error', (err) => {
    if (channels.get(ch) === wrap) send({ t: 'error', ch, msg: `${host}:${port}/udp ${err.code ?? ''} ${err.message}`.trim() });
    channels.delete(ch);
  });
  sock.on('close', () => {
    if (channels.get(ch) === wrap) {
      channels.delete(ch);
      send({ t: 'close', ch });
    }
  });
  send({ t: 'opened', ch });
}

function probe({ id, host, port, timeoutMs }) {
  if (!allowedHost(host) || !allowedPort(port)) return send({ t: 'probe-result', id, ok: false, msg: 'not allowed' });
  const started = Date.now();
  const sock = net.connect({ host, port });
  const done = (ok, msg) => {
    sock.destroy();
    send({ t: 'probe-result', id, ok, ms: Date.now() - started, msg });
  };
  sock.setTimeout(Math.min(Math.max(timeoutMs ?? 3000, 500), 15000), () => done(false, 'timeout'));
  sock.once('connect', () => done(true));
  sock.once('error', (err) => done(false, err.code ?? err.message));
}

/** This machine's ARP cache for the allowed networks: who answers from which MAC (Linux only). */
function arpTable({ id }) {
  let text;
  try {
    text = fs.readFileSync('/proc/net/arp', 'utf8');
  } catch (err) {
    return send({ t: 'arp-result', id, ok: false, msg: `ARP cache not readable on this host (${err.code ?? err.message}); only Linux is supported` });
  }
  const entries = [];
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6) continue;
    const [ip, , flags, mac, , dev] = f;
    if (!(parseInt(flags, 16) & 0x2) || /^(00:){5}00$/i.test(mac)) continue; // incomplete entry: no MAC yet
    if (!allowedHost(ip)) continue; // only the networks this agent is for
    entries.push({ ip, mac, dev });
  }
  send({ t: 'arp-result', id, ok: true, entries });
}

function onControl(msg) {
  switch (msg.t) {
    case 'pong':
      lastPong = Date.now();
      break;
    case 'welcome':
      backoff = 1000;
      lastPong = Date.now();
      heartbeatMs = Math.max(5, Number(msg.heartbeatSec) || 30) * 1000;
      log(`connected to IronWatch as "${msg.name}" (networks: ${ALLOW.join(', ')}; ports: ${PORTS.join(',')})`);
      break;
    case 'open':
      openChannel(msg);
      break;
    case 'close': {
      const s = channels.get(msg.ch);
      channels.delete(msg.ch);
      s?.end();
      setTimeout(() => s?.destroy(), 2000);
      break;
    }
    case 'probe':
      probe(msg);
      break;
    case 'arp':
      arpTable(msg);
      break;
    default:
      break;
  }
}

let attempt = 0; // every connection attempt gets a number; events of older attempts are ignored
let welcomed = false;

/** Abandon the current socket, whatever state it is in, and try again after a backoff. */
function reconnect(gen, reason, delay = backoff) {
  if (gen !== attempt) return; // a newer attempt is already running
  attempt++;
  welcomed = false;
  lastPong = 0;
  closeAll();
  const old = ws;
  ws = null;
  try {
    old?.close();
  } catch {
    // ignore
  }
  log(`${reason}; reconnecting in ${Math.round(delay / 1000)} s`);
  setTimeout(connect, delay + Math.floor(Math.random() * 1000)); // jitter: many agents after an outage
  backoff = Math.min(Math.max(backoff, 1000) * 2, 30_000);
}

function connect() {
  const gen = ++attempt;
  welcomed = false;
  log(`connecting to ${WS_URL} ...`);
  const sock = new WebSocket(WS_URL);
  sock.binaryType = 'arraybuffer';
  ws = sock;

  // A failed handshake (e.g. HTTP 502 while IronWatch restarts) does not always raise an
  // event on Node's WebSocket: give up on an attempt that is not welcomed in time.
  const handshake = setTimeout(() => {
    if (gen === attempt && !welcomed) reconnect(gen, 'no answer from IronWatch within 15 s');
  }, 15_000);

  sock.addEventListener('open', () => {
    if (gen !== attempt) return;
    send({ t: 'hello', token: TOKEN, version: VERSION, hostname: os.hostname(), networks: ALLOW, ports: PORTS });
  });

  sock.addEventListener('message', (ev) => {
    if (gen !== attempt) return;
    if (typeof ev.data === 'string') {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return; // ignore malformed control messages
      }
      if (msg.t === 'welcome') {
        welcomed = true;
        clearTimeout(handshake);
      }
      onControl(msg);
      return;
    }
    const buf = Buffer.from(ev.data);
    if (buf.length < 4) return;
    const s = channels.get(buf.readUInt32BE(0));
    if (s && !s.destroyed) s.write(buf.subarray(4));
  });

  sock.addEventListener('close', (ev) => {
    clearTimeout(handshake);
    if (ev.code === 4401) {
      reconnect(gen, `IronWatch rejected this agent: ${ev.reason || 'bad token'}. Check AGENT_TOKEN`, 60_000);
    } else {
      reconnect(gen, `disconnected (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`);
    }
  });

  sock.addEventListener('error', () => {
    // usually followed by 'close'; the handshake timer covers the cases where it is not
  });
}

process.on('SIGINT', () => {
  closeAll('stopping');
  process.exit(0);
});
process.on('SIGTERM', () => {
  closeAll('stopping');
  process.exit(0);
});

log(`Webyne IronWatch DC Agent ${VERSION} on ${os.hostname()}`);
connect();
