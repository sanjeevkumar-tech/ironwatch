import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { IncomingMessage } from 'http';
import * as dgram from 'dgram';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import type { AddressInfo } from 'net';
import * as tls from 'tls';
import type { Duplex } from 'stream';
import { createHash } from 'crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { PrismaService } from '../../prisma/prisma.service';
import { probePort } from '../../common/utils/network.util';
import { clientIpOf } from '../../common/utils/ip.util';
import { resolveDirectBmc } from '../../common/utils/network-policy';
import { AuditService } from '../audit/audit.service';
import { SecurityService } from '../security/security.service';
import { AgentChannel, ControlMessage, agentArpEntries, agentNetworks, agentText, parseDataFrame } from './agent-channel';

export const AGENT_WS_PATH = '/agent/ws';
const HELLO_TIMEOUT_MS = 5000;
/** A rejected token from one address is audited at most once in this window (IW-AUD-018). */
const REJECT_AUDIT_WINDOW_MS = 15 * 60_000;
const REJECT_AUDIT_MAX_IPS = 1000;
const OPEN_TIMEOUT_MS = 10_000;
/** Largest frame from an agent: data frames are TCP chunks (64 KiB) and UDP datagrams, an ARP answer about 1-2 MiB. */
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** A hello is a token, a version, a hostname and two short lists. */
const MAX_HELLO_BYTES = 64 * 1024;
/** WebSocket ping every 30 s; an agent that misses one is treated as gone (half-open TCP). */
const HEARTBEAT_MS = 30_000;

/** Node's http(s).Agent accepts the socket asynchronously through this callback */
type ConnectionCallback = (err: Error | null, stream: Duplex) => void;

export const hashAgentToken = (token: string) => createHash('sha256').update(token).digest('hex');


export type ArpEntry = { ip: string; mac: string; dev?: string };
type ArpAnswer = { ok: boolean; entries?: ArpEntry[]; msg?: string };

interface Connected {
  agentId: string;
  orgId: string;
  name: string;
  ws: WebSocket;
  channels: Map<number, AgentChannel>;
  /** UDP relays by channel: each frame from the agent is one datagram from the BMC */
  udp: Map<number, (payload: Buffer) => void>;
  pendingOpens: Map<number, { resolve: (c: AgentChannel) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
  pendingProbes: Map<number, { resolve: (ok: boolean, why?: string) => void; timer: NodeJS.Timeout }>;
  pendingArp: Map<number, { resolve: (r: ArpAnswer | null) => void; timer: NodeJS.Timeout }>;
  nextId: number;
  connectedAt: Date;
  remoteIp?: string;
  hostname?: string;
  /** TCP ports the agent says it may open (its ALLOW_PORTS); empty = not reported */
  ports: number[];
  /** Set on every pong / agent ping, cleared at each heartbeat */
  alive: boolean;
  closeReason?: string;
}

/**
 * Keeps the WebSocket connections that DC agents open to IronWatch and relays TCP through them.
 * Everything that talks to a BMC (Redfish, KVM, reachability) asks this service for a path:
 * through the server's agent when it has one, otherwise directly.
 */
@Injectable()
export class AgentTunnelService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentTunnelService.name);
  private readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES });
  private readonly agents = new Map<string, Connected>();
  private heartbeat?: NodeJS.Timeout;
  private readonly rejectAudited = new Map<string, number>();

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly security: SecurityService,
  ) {}

  onModuleInit() {
    const server = this.adapterHost.httpAdapter?.getHttpServer?.();
    if (!server?.on) {
      this.logger.warn('HTTP server not available; DC agents cannot connect');
      return;
    }
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== AGENT_WS_PATH) return;
      // Upgrades skip the Express middleware, so the IP blocklist is checked here (IW-AUD-018)
      const remoteIp = clientIpOf(req) ?? undefined;
      if (this.security.isBlocked(remoteIp)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, remoteIp));
    });
    this.heartbeat = setInterval(() => void this.tick(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
    this.logger.log(`DC agent endpoint listening on ${AGENT_WS_PATH}`);
  }

  onModuleDestroy() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const a of this.agents.values()) a.ws.close(1001, 'IronWatch shutting down');
  }

  isOnline(agentId: string) {
    return this.agents.has(agentId);
  }

  connectedSince(agentId: string) {
    return this.agents.get(agentId)?.connectedAt ?? null;
  }

  /** TCP ports the agent says it may open (its ALLOW_PORTS); empty when offline or not reported. */
  agentPorts(agentId: string): number[] {
    return this.agents.get(agentId)?.ports ?? [];
  }

  /** The agents connected right now. */
  online(): Array<{ agentId: string; orgId: string; name: string }> {
    return [...this.agents.values()].map((a) => ({ agentId: a.agentId, orgId: a.orgId, name: a.name }));
  }

  /**
   * The ARP cache of the machine the agent runs on (agent 1.3+), limited to its ALLOW_NETWORKS: which IP answers
   * from which MAC on the agent's network. null when the agent is offline or too old to answer; an error when
   * the agent answered that it cannot read the cache.
   */
  async readArp(agentId: string, timeoutMs = 8000): Promise<ArpEntry[] | null> {
    const conn = this.agents.get(agentId);
    if (!conn) return null;
    const id = conn.nextId++;
    const answer = await new Promise<ArpAnswer | null>((resolve) => {
      const timer = setTimeout(() => {
        conn.pendingArp.delete(id);
        resolve(null); // an agent before 1.3 ignores the request
      }, timeoutMs);
      conn.pendingArp.set(id, { resolve, timer });
      this.send(conn, { t: 'arp', id });
    });
    if (!answer) return null;
    if (!answer.ok) throw new Error(`DC agent "${conn.name}": ${answer.msg ?? 'could not read its ARP cache'}`);
    return answer.entries ?? [];
  }

  /** Disconnects an agent (deleted or token rotated). */
  kick(agentId: string, reason: string) {
    const conn = this.agents.get(agentId);
    if (!conn) return;
    conn.closeReason = reason;
    conn.ws.close(4401, reason);
  }

  // ── Connections from agents ────────────────────────────────────────────────

  private accept(ws: WebSocket, remoteIp?: string) {
    let conn: Connected | null = null;
    let helloSent = false;
    const helloTimer = setTimeout(() => ws.close(4401, 'no hello'), HELLO_TIMEOUT_MS);

    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (!conn) {
        if (isBinary) return ws.close(4400, 'expected hello');
        // One hello per connection: more messages before the answer are dropped, not looked up
        if (helloSent) return;
        helloSent = true;
        if (data.length > MAX_HELLO_BYTES) return ws.close(1009, 'hello too large');
        void this.handleHello(ws, data.toString('utf8'), remoteIp).then((c) => {
          clearTimeout(helloTimer);
          if (c) conn = c;
        });
        return;
      }
      if (isBinary) {
        const f = parseDataFrame(data);
        if (!f) return;
        const udp = conn.udp.get(f.ch);
        if (udp) udp(f.payload);
        else conn.channels.get(f.ch)?.deliver(f.payload);
        return;
      }
      let msg: ControlMessage;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      this.handleControl(conn, msg);
    });

    ws.on('pong', () => {
      if (conn) conn.alive = true;
    });

    ws.on('close', (code: number, reasonBuf: Buffer) => {
      clearTimeout(helloTimer);
      if (!conn) return;
      const c = conn;
      const reason = c.closeReason ?? (reasonBuf?.toString() || (code === 1006 ? 'connection lost' : `closed (${code})`));
      if (this.agents.get(c.agentId) === c) this.agents.delete(c.agentId);
      for (const ch of c.channels.values()) ch.remoteClosed(new Error('DC agent disconnected'));
      for (const p of c.pendingOpens.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('DC agent disconnected'));
      }
      for (const p of c.pendingProbes.values()) {
        clearTimeout(p.timer);
        p.resolve(false, 'DC agent disconnected');
      }
      void this.prisma.agent.update({ where: { id: c.agentId }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
      this.logger.log(`DC agent "${c.name}" disconnected: ${reason}`);
      void this.audit.log({
        orgId: c.orgId,
        action: 'AGENT_DISCONNECTED',
        resource: 'dc-agent',
        resourceId: c.agentId,
        ipAddress: c.remoteIp,
        status: code === 1000 || code === 1001 ? 'success' : 'failure',
        metadata: { name: c.name, reason, code, connectedForSec: Math.round((Date.now() - c.connectedAt.getTime()) / 1000) },
      });
    });
    ws.on('error', () => undefined);
  }

  /** True the first time in REJECT_AUDIT_WINDOW_MS that this address sends a bad token. */
  private firstRejection(ip?: string): boolean {
    const key = ip ?? 'unknown';
    const now = Date.now();
    const last = this.rejectAudited.get(key);
    if (last !== undefined && now - last < REJECT_AUDIT_WINDOW_MS) return false;
    if (this.rejectAudited.size >= REJECT_AUDIT_MAX_IPS) {
      for (const [k, t] of this.rejectAudited) if (now - t >= REJECT_AUDIT_WINDOW_MS) this.rejectAudited.delete(k);
      if (this.rejectAudited.size >= REJECT_AUDIT_MAX_IPS) this.rejectAudited.clear();
    }
    this.rejectAudited.set(key, now);
    return true;
  }

  private async handleHello(ws: WebSocket, raw: string, remoteIp?: string): Promise<Connected | null> {
    let hello: Extract<ControlMessage, { t: 'hello' }>;
    try {
      hello = JSON.parse(raw);
      if (hello.t !== 'hello' || typeof hello.token !== 'string' || hello.token.length > 256) throw new Error('bad hello');
    } catch {
      ws.close(4400, 'expected hello');
      return null;
    }
    const agent = await this.prisma.agent.findUnique({ where: { tokenHash: hashAgentToken(hello.token) } });
    if (!agent) {
      if (this.firstRejection(remoteIp)) {
        this.logger.warn(`Rejected DC agent from ${remoteIp ?? 'unknown address'}: unknown token`);
        void this.audit.log({
          action: 'AGENT_REJECTED',
          resource: 'dc-agent',
          ipAddress: remoteIp,
          status: 'failure',
          metadata: { reason: 'unknown or revoked token', hostname: agentText(hello.hostname, 120), version: agentText(hello.version, 40) },
        });
      }
      ws.close(4401, 'unknown agent token');
      return null;
    }
    // One live connection per agent: a reconnect replaces the old one
    this.agents.get(agent.id)?.ws.close(4409, 'replaced by a newer connection');

    const ports = Array.isArray(hello.ports) ? hello.ports.filter((n) => Number.isInteger(n) && n > 0 && n < 65536).slice(0, 64) : [];
    const networks = agentNetworks(hello.networks);
    const version = agentText(hello.version, 40);
    const hostname = agentText(hello.hostname, 120);
    await this.prisma.agent.update({
      where: { id: agent.id },
      data: {
        lastSeenAt: new Date(),
        version: version ?? null,
        hostname: hostname ?? null,
        remoteIp: remoteIp ?? null,
        allowedNetworks: networks,
      },
    });

    const conn: Connected = {
      agentId: agent.id,
      orgId: agent.organizationId,
      name: agent.name,
      ws,
      channels: new Map(),
      udp: new Map(),
      pendingOpens: new Map(),
      pendingProbes: new Map(),
      pendingArp: new Map(),
      nextId: 1,
      connectedAt: new Date(),
      remoteIp,
      hostname,
      ports,
      alive: true,
    };
    this.agents.set(agent.id, conn);
    this.send(conn, { t: 'welcome', agentId: agent.id, name: agent.name, heartbeatSec: HEARTBEAT_MS / 1000 });
    void this.audit.log({
      orgId: agent.organizationId,
      action: 'AGENT_CONNECTED',
      resource: 'dc-agent',
      resourceId: agent.id,
      ipAddress: remoteIp,
      metadata: { name: agent.name, hostname, version, networks, ports },
    });
    this.logger.log(`DC agent "${agent.name}" connected from ${remoteIp ?? '?'} (${hostname ?? 'unknown host'}), networks: ${networks.join(', ') || 'none'}`);
    return conn;
  }

  private handleControl(conn: Connected, msg: ControlMessage) {
    switch (msg.t) {
      case 'opened': {
        const p = conn.pendingOpens.get(msg.ch);
        const ch = conn.channels.get(msg.ch);
        if (p && ch) {
          clearTimeout(p.timer);
          conn.pendingOpens.delete(msg.ch);
          p.resolve(ch);
        }
        break;
      }
      case 'error': {
        const p = conn.pendingOpens.get(msg.ch);
        if (p) {
          clearTimeout(p.timer);
          conn.pendingOpens.delete(msg.ch);
          conn.channels.delete(msg.ch);
          p.reject(new Error(`DC agent "${conn.name}": ${agentText(msg.msg) ?? 'connection failed'}`));
        } else {
          conn.channels.get(msg.ch)?.remoteClosed(new Error(agentText(msg.msg) ?? 'connection failed'));
        }
        break;
      }
      case 'close':
        conn.channels.get(msg.ch)?.remoteClosed();
        break;
      case 'ping':
        conn.alive = true;
        this.send(conn, { t: 'pong', ts: msg.ts });
        break;
      case 'probe-result': {
        const p = conn.pendingProbes.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          conn.pendingProbes.delete(msg.id);
          p.resolve(!!msg.ok, agentText(msg.msg));
        }
        break;
      }
      case 'arp-result': {
        const p = conn.pendingArp.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          conn.pendingArp.delete(msg.id);
          p.resolve({ ok: !!msg.ok, entries: agentArpEntries(msg.entries), msg: agentText(msg.msg) });
        }
        break;
      }
      default:
        break;
    }
  }

  private send(conn: Connected, msg: ControlMessage) {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
  }

  private async tick() {
    const ids = [...this.agents.keys()];
    if (ids.length) await this.prisma.agent.updateMany({ where: { id: { in: ids } }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
    for (const a of this.agents.values()) {
      if (!a.alive) {
        // No pong and no agent ping for a whole interval: the link is dead even if TCP looks open
        a.closeReason = 'heartbeat timeout (no answer for ' + HEARTBEAT_MS / 1000 + ' s)';
        this.logger.warn(`DC agent "${a.name}": ${a.closeReason}`);
        a.ws.terminate();
        continue;
      }
      a.alive = false;
      if (a.ws.readyState === WebSocket.OPEN) a.ws.ping();
    }
  }

  private require(agentId: string): Connected {
    const conn = this.agents.get(agentId);
    if (!conn) throw new ServiceUnavailableException('The DC agent for this server is offline. Check that the agent is running in that data center.');
    return conn;
  }

  // ── Paths to BMCs ──────────────────────────────────────────────────────────

  /** Opens a TCP connection to host:port inside the agent's data center. */
  openViaAgent(agentId: string, host: string, port: number): Promise<AgentChannel> {
    const conn = this.require(agentId);
    if (conn.ports.length && !conn.ports.includes(port)) {
      return Promise.reject(
        new Error(`DC agent "${conn.name}" only opens ports ${conn.ports.join(', ')} (its ALLOW_PORTS); ${host}:${port} was refused`),
      );
    }
    const ch = conn.nextId++;
    const channel = new AgentChannel(
      ch,
      (frame) => {
        if (conn.ws.readyState !== WebSocket.OPEN) throw new Error('DC agent disconnected');
        conn.ws.send(frame, { binary: true });
      },
      (msg) => this.send(conn, msg),
      (id) => conn.channels.delete(id),
      () => conn.ws.bufferedAmount,
    );
    conn.channels.set(ch, channel);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pendingOpens.delete(ch);
        conn.channels.delete(ch);
        reject(new Error(`DC agent "${conn.name}" could not reach ${host}:${port} in time`));
      }, OPEN_TIMEOUT_MS);
      conn.pendingOpens.set(ch, { resolve, reject, timer });
      this.send(conn, { t: 'open', ch, host, port });
    });
  }

  /**
   * IPMI over LAN through the agent. UDP does not stream, so the agent gets a datagram socket to the BMC and the
   * backend a local one: whatever ipmitool sends to 127.0.0.1:<port> comes out of the agent towards host:port, and
   * the BMC's answers come back the same way. One relay per ipmitool run; close() frees both ends.
   */
  async openUdpRelay(agentId: string, host: string, port: number): Promise<{ port: number; close: () => void }> {
    const conn = this.require(agentId);
    if (conn.ports.length && !conn.ports.includes(port)) {
      throw new Error(`DC agent "${conn.name}" only opens ports ${conn.ports.join(', ')} (its ALLOW_PORTS); ${host}:${port} UDP was refused. Add ${port} to the agent's ALLOW_PORTS.`);
    }
    const ch = conn.nextId++;
    const channel = new AgentChannel(
      ch,
      (frame) => {
        if (conn.ws.readyState !== WebSocket.OPEN) throw new Error('DC agent disconnected');
        conn.ws.send(frame, { binary: true });
      },
      (msg) => this.send(conn, msg),
      (id) => conn.channels.delete(id),
      () => conn.ws.bufferedAmount,
    );
    conn.channels.set(ch, channel);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pendingOpens.delete(ch);
        conn.channels.delete(ch);
        reject(new Error(`DC agent "${conn.name}" did not open a UDP relay to ${host}:${port} in time`));
      }, OPEN_TIMEOUT_MS);
      conn.pendingOpens.set(ch, { resolve: () => resolve(), reject, timer });
      this.send(conn, { t: 'open', ch, host, port, udp: true });
    });

    const local = dgram.createSocket('udp4');
    let peer: { address: string; port: number } | null = null;
    local.on('message', (msg, rinfo) => {
      peer = { address: rinfo.address, port: rinfo.port };
      channel.write(msg);
    });
    conn.udp.set(ch, (payload) => {
      if (peer) local.send(payload, peer.port, peer.address);
    });
    await new Promise<void>((resolve, reject) => {
      local.once('error', reject);
      local.bind(0, '127.0.0.1', () => resolve());
    });
    const localPort = (local.address() as AddressInfo).port;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      conn.udp.delete(ch);
      channel.end();
      channel.destroy();
      local.close();
    };
    channel.on('close', close);
    channel.on('error', close);
    return { port: localPort, close };
  }

  /** A connected stream to host:port: through the agent when agentId is set, otherwise direct. */
  async connect(agentId: string | null | undefined, host: string, port: number): Promise<Duplex> {
    if (agentId) return this.openViaAgent(agentId, host, port);
    // Resolved once and checked; the socket goes to that address (no DNS rebinding, IW-AUD-021)
    const address = await resolveDirectBmc(host);
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: address, port });
      sock.once('connect', () => {
        sock.removeListener('error', reject);
        resolve(sock);
      });
      sock.once('error', reject);
    });
  }

  /** Is host:port reachable (TCP)? Asked from inside the DC when the server has an agent. */
  async probe(agentId: string | null | undefined, host: string, port: number, timeoutMs = 3000): Promise<boolean> {
    if (!agentId) {
      return probePort(await resolveDirectBmc(host), port, timeoutMs); // throws: private BMCs only through an agent
    }
    const conn = this.agents.get(agentId);
    if (!conn) return false;
    if (conn.ports.length && !conn.ports.includes(port)) return false; // outside the agent's ALLOW_PORTS
    const id = conn.nextId++;
    const started = Date.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        conn.pendingProbes.delete(id);
        // The agent never answered: the link to it is the problem, not the BMC
        this.logger.warn(
          `Probe ${host}:${port} via DC agent "${conn.name}": no answer in ${Date.now() - started} ms (${conn.pendingProbes.size} other probes waiting, ${conn.ws.bufferedAmount} bytes queued to the agent, socket ${conn.ws.readyState === WebSocket.OPEN ? 'open' : 'not open'})`,
        );
        resolve(false);
      }, timeoutMs + 2000);
      conn.pendingProbes.set(id, {
        resolve: (ok, why) => {
          if (!ok) this.logger.warn(`Probe ${host}:${port} via DC agent "${conn.name}" failed after ${Date.now() - started} ms: ${why ?? 'unknown'}`);
          resolve(ok);
        },
        timer,
      });
      this.send(conn, { t: 'probe', id, host, port, timeoutMs });
    });
  }

  /** https.Agent whose sockets run through the DC agent (TLS is end-to-end to the BMC). */
  httpsAgentFor(agentId: string, options: { keepAlive?: boolean; maxSockets?: number } = {}): https.Agent {
    const open = (host: string, port: number) => this.openViaAgent(agentId, host, port);
    class TunnelHttpsAgent extends https.Agent {
      override createConnection(options: https.RequestOptions & tls.ConnectionOptions, cb?: ConnectionCallback): Duplex | undefined {
        const host = String(options.host ?? options.hostname ?? '');
        const port = Number(options.port ?? 443);
        open(host, port).then(
          (stream) => {
            const socket = tls.connect({ socket: stream, rejectUnauthorized: false, servername: net.isIP(host) ? undefined : host });
            cb?.(null, socket);
          },
          (err: Error) => cb?.(err, undefined as unknown as Duplex),
        );
        return undefined;
      }
    }
    return new TunnelHttpsAgent({ rejectUnauthorized: false, keepAlive: options.keepAlive ?? false, maxSockets: options.maxSockets ?? Infinity });
  }

  /** http.Agent for BMCs that serve plain HTTP, through the DC agent. */
  httpAgentFor(agentId: string): http.Agent {
    const open = (host: string, port: number) => this.openViaAgent(agentId, host, port);
    class TunnelHttpAgent extends http.Agent {
      override createConnection(options: http.ClientRequestArgs, cb?: ConnectionCallback): Duplex | undefined {
        open(String(options.host ?? options.hostname ?? ''), Number(options.port ?? 80)).then(
          (stream) => cb?.(null, stream),
          (err: Error) => cb?.(err, undefined as unknown as Duplex),
        );
        return undefined;
      }
    }
    return new TunnelHttpAgent({ keepAlive: false });
  }
}
