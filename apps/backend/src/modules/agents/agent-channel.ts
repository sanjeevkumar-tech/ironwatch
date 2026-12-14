import { isIP } from 'net';
import { Duplex } from 'stream';

/**
 * Wire protocol between IronWatch and a DC agent, over one WebSocket:
 *   text frames   JSON control messages ({ t: 'open' | 'opened' | 'close' | 'error' | 'probe' | ... })
 *   binary frames [u32 big-endian channel id][payload] carrying TCP bytes for that channel
 * Each channel is one TCP connection the agent opened inside its data center.
 */
export type ControlMessage =
  | { t: 'hello'; token: string; version?: string; hostname?: string; networks?: string[]; ports?: number[] }
  | { t: 'welcome'; agentId: string; name: string; heartbeatSec?: number }
  // Application-level heartbeat from the agent (WebSocket ping/pong covers the other direction)
  | { t: 'ping'; ts?: number }
  | { t: 'pong'; ts?: number }
  | { t: 'open'; ch: number; host: string; port: number; udp?: boolean }
  | { t: 'opened'; ch: number }
  | { t: 'close'; ch: number }
  | { t: 'error'; ch: number; msg: string }
  | { t: 'probe'; id: number; host: string; port: number; timeoutMs: number }
  | { t: 'probe-result'; id: number; ok: boolean; ms?: number; msg?: string }
  // Agent 1.3+: the ARP cache of the machine the agent runs on, limited to its ALLOW_NETWORKS
  | { t: 'arp'; id: number }
  | { t: 'arp-result'; id: number; ok: boolean; entries?: Array<{ ip: string; mac: string; dev?: string }>; msg?: string };

// ── What an agent sends is checked, not trusted (IW-AUD-049) ─────────────────

/** Text from an agent for messages, logs and the database: a string, no control characters, at most `max` long. */
export function agentText(value: unknown, max = 300): string | undefined {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return clean ? clean.slice(0, max) : undefined;
}

/** The networks in a hello: IPv4 addresses or IPv4 CIDRs only (what the agent itself accepts), at most 64. */
export function agentNetworks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const n of value) {
    if (typeof n !== 'string' || n.length > 18) continue;
    const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/.exec(n.trim());
    if (!m || isIP(m[1]) !== 4 || (m[2] !== undefined && Number(m[2]) > 32)) continue;
    const cidr = m[2] === undefined ? m[1] : `${m[1]}/${Number(m[2])}`;
    if (!out.includes(cidr)) out.push(cidr);
    if (out.length >= 64) break;
  }
  return out;
}

const MAC = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;

/** ARP rows from an agent: IPv4 address, MAC address and a short interface name; anything else is dropped. */
export function agentArpEntries(value: unknown, max = 20_000): Array<{ ip: string; mac: string; dev?: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ ip: string; mac: string; dev?: string }> = [];
  for (const e of value) {
    if (out.length >= max) break;
    if (!e || typeof e !== 'object') continue;
    const { ip, mac, dev } = e as Record<string, unknown>;
    if (typeof ip !== 'string' || isIP(ip) !== 4 || typeof mac !== 'string' || !MAC.test(mac)) continue;
    const d = typeof dev === 'string' && /^[\w.@:-]{1,32}$/.test(dev) ? dev : undefined;
    out.push(d ? { ip, mac: mac.toLowerCase(), dev: d } : { ip, mac: mac.toLowerCase() });
  }
  return out;
}

/** Bytes queued towards the agent above which a channel waits before taking more (backpressure). */
export const AGENT_QUEUE_HIGH = 4 * 1024 * 1024;
const AGENT_QUEUE_LOW = 1024 * 1024;
/** Bytes from the agent that nobody has read yet; past this the channel is closed instead of growing. */
export const CHANNEL_UNREAD_MAX = 32 * 1024 * 1024;

export function dataFrame(ch: number, payload: Buffer): Buffer {
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(ch, 0);
  return Buffer.concat([head, payload]);
}

export function parseDataFrame(frame: Buffer): { ch: number; payload: Buffer } | null {
  if (frame.length < 4) return null;
  return { ch: frame.readUInt32BE(0), payload: frame.subarray(4) };
}

/**
 * One tunnelled TCP connection, as a Duplex stream. It also carries the few socket methods
 * Node's http/https clients call (setTimeout, setNoDelay, ...), so it can stand in for a socket.
 */
export class AgentChannel extends Duplex {
  private closedRemotely = false;

  constructor(
    readonly ch: number,
    private readonly sendFrame: (frame: Buffer) => void,
    private readonly sendControl: (msg: ControlMessage) => void,
    private readonly onGone: (ch: number) => void,
    /** Bytes queued on the WebSocket to the agent (all channels); writes wait while it is high */
    private readonly queued: () => number = () => 0,
  ) {
    super({ allowHalfOpen: false });
  }

  /** Bytes arriving from the agent */
  deliver(payload: Buffer) {
    if (this.destroyed) return;
    if (!this.push(payload) && this.readableLength > CHANNEL_UNREAD_MAX) {
      // The agent sends faster than the other side reads, and the protocol cannot pause it: stop here
      this.destroy(new Error('DC agent sent more data than the connection could take'));
    }
  }

  /** The agent closed or lost the TCP connection */
  remoteClosed(err?: Error) {
    this.closedRemotely = true;
    if (err) this.destroy(err);
    else {
      this.push(null);
      this.destroy();
    }
  }

  override _read() {
    // data is pushed as it arrives from the agent
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void) {
    try {
      this.sendFrame(dataFrame(this.ch, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    } catch (err) {
      cb(err as Error);
      return;
    }
    if (this.queued() <= AGENT_QUEUE_HIGH) {
      cb();
      return;
    }
    // The link to the agent is backed up: take the next chunk only when it has drained
    const wait = () => {
      if (this.destroyed || this.queued() <= AGENT_QUEUE_LOW) cb();
      else setTimeout(wait, 20).unref?.();
    };
    setTimeout(wait, 20).unref?.();
  }

  override _final(cb: (err?: Error | null) => void) {
    if (!this.closedRemotely) this.sendControl({ t: 'close', ch: this.ch });
    cb();
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void) {
    if (!this.closedRemotely) {
      try {
        this.sendControl({ t: 'close', ch: this.ch });
      } catch {
        // agent already gone
      }
    }
    this.onGone(this.ch);
    cb(err);
  }

  // Socket-like no-ops used by http/https clients
  setTimeout(_ms: number, cb?: () => void) {
    if (cb) this.once('timeout', cb);
    return this;
  }
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}
