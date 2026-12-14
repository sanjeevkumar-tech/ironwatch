import { Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import jwt from 'jsonwebtoken';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service';
import { AccessService } from '../../common/access/access.service';

/** How often every open socket is checked again: session, account and membership (IW-AUD-046). */
const RECHECK_MS = 60_000;

interface TokenClaims {
  sub: string;
  orgId?: string;
  isSuperAdmin?: boolean;
  sessionId?: string;
}

/** What a socket was let in with, checked again every minute. */
interface SocketGrant {
  userId: string;
  orgId: string;
  sessionId?: string;
  isSuperAdmin: boolean;
}

/**
 * CORS for the polling transport: the UI's own origins (CORS_ORIGIN) and clients that send no Origin
 * (the phone app, scripts). Was "*" (IW-AUD-046). The UI talks to /socket.io on its own host, which
 * needs no CORS at all.
 */
export function socketCorsOrigin(origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) {
  if (!origin) return cb(null, true);
  const allowed = (process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  cb(null, allowed.includes(origin.replace(/\/+$/, '')));
}

/** One cookie from a Cookie header ("a=1; access_token=x" → x). */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Org-scoped real-time channel. The web UI connects with its session cookie (it keeps no token in
 * JavaScript, IW-AUD-008) and `query: { orgId }`; the phone app and scripts send `auth: { token }` or
 * a Bearer header (see apps/frontend/src/hooks/use-socket.ts).
 */
@WebSocketGateway({ cors: { origin: socketCorsOrigin, credentials: true } })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
  @WebSocketServer() server: Server;
  private readonly logger = new Logger(EventsGateway.name);
  private readonly recheck = setInterval(() => void this.revalidate(), RECHECK_MS);

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    @Optional() private readonly access?: AccessService,
  ) {
    this.recheck.unref?.();
  }

  onModuleDestroy() {
    clearInterval(this.recheck);
  }

  async handleConnection(client: Socket) {
    let token = (client.handshake.auth?.token as string | undefined) || this.bearerFromHeader(client);
    if (!token) {
      // The cookie is sent by any page of the same site (the BMC console subdomain too): accept it only
      // from the IronWatch origin, like the CORS rule for the API (cross-site WebSocket hijacking)
      const cookie = cookieValue(client.handshake.headers.cookie, 'access_token');
      if (cookie && this.originAllowed(client)) token = cookie;
      else if (cookie) this.logger.warn(`Rejected socket ${client.id}: cookie sign-in from origin ${client.handshake.headers.origin ?? '(none)'}`);
    }
    if (!token) {
      client.disconnect(true);
      return;
    }

    let claims: TokenClaims;
    try {
      claims = jwt.verify(token, this.configService.get<string>('jwt.secret') ?? '', {
        issuer: 'nexusbmc',
        audience: 'nexusbmc-users',
      }) as TokenClaims;
    } catch {
      this.logger.debug(`Rejected socket ${client.id}: invalid token`);
      client.disconnect(true);
      return;
    }

    const requested = (client.handshake.query?.orgId as string | undefined) || claims.orgId;
    const orgId = requested && requested !== 'null' && requested !== 'undefined' ? requested : claims.orgId;
    if (!orgId) {
      client.disconnect(true);
      return;
    }

    const member = claims.isSuperAdmin
      ? null
      : await this.prisma.organizationMember
          .findFirst({ where: { userId: claims.sub, organizationId: orgId, isActive: true }, select: { role: true } })
          .catch(() => null);
    // Only members of the organization (or super admins) get its events
    if (!claims.isSuperAdmin && !member) {
      this.logger.warn(`Rejected socket ${client.id}: user ${claims.sub} is not a member of org ${orgId}`);
      client.disconnect(true);
      return;
    }
    const grant: SocketGrant = { userId: claims.sub, orgId, sessionId: claims.sessionId, isSuperAdmin: !!claims.isSuperAdmin };
    // The same checks as every API request: a signed-out session or a suspended account gets no events
    if (!(await this.stillAllowed(grant))) {
      client.disconnect(true);
      return;
    }

    client.data.userId = claims.sub;
    client.data.orgId = orgId;
    client.data.grant = grant;
    // Results of this person's own actions (e.g. a power command that finished later)
    void client.join(`user:${claims.sub}`);
    // Customers, and members limited to some servers, do not get organization-wide events: they would
    // reveal servers outside what they may see (IW-AUD-065)
    const limited = member?.role === 'CUSTOMER' || (await this.isLimited(claims, orgId, member?.role));
    if (!limited) void client.join(`org:${orgId}`);
    this.logger.debug(`Socket ${client.id} joined org:${orgId}`);
  }

  /** Session active, account active, membership active: what the JWT strategy checks on each request. */
  private async stillAllowed(g: SocketGrant): Promise<boolean> {
    try {
      const user = await this.prisma.user.findUnique({ where: { id: g.userId }, select: { isActive: true } });
      if (!user?.isActive) return false;
      if (g.sessionId) {
        const session = await this.prisma.session.findUnique({ where: { id: g.sessionId }, select: { isActive: true, expiresAt: true } });
        if (!session || !session.isActive || session.expiresAt < new Date()) return false;
      }
      if (g.isSuperAdmin) return true;
      const m = await this.prisma.organizationMember.findFirst({ where: { userId: g.userId, organizationId: g.orgId, isActive: true }, select: { role: true } });
      return !!m;
    } catch {
      return true; // a database hiccup does not throw everyone out; the next round checks again
    }
  }

  private async isLimited(claims: TokenClaims, orgId: string, role?: string): Promise<boolean> {
    if (!this.access || claims.isSuperAdmin) return false;
    try {
      return !(await this.access.load(claims.sub, orgId, role ?? 'VIEWER', false)).unrestricted;
    } catch {
      return true;
    }
  }

  /** Every minute: sockets of signed-out sessions, suspended accounts or removed members are closed (IW-AUD-046). */
  async revalidate() {
    const sockets = this.server?.sockets?.sockets;
    if (!sockets?.size) return;
    for (const s of [...sockets.values()]) {
      const g = s.data?.grant as SocketGrant | undefined;
      if (g && !(await this.stillAllowed(g))) {
        this.logger.log(`Closing socket ${s.id} of user ${g.userId}: session, account or membership ended`);
        s.disconnect(true);
      }
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`Socket ${client.id} disconnected`);
  }

  emitToOrg(orgId: string, event: string, payload: unknown) {
    this.server?.to(`org:${orgId}`).emit(event, payload);
  }

  emitToUser(userId: string, event: string, payload: unknown) {
    this.server?.to(`user:${userId}`).emit(event, payload);
  }

  /** The page's origin is the IronWatch UI: listed in CORS_ORIGIN, or the host the socket was opened on. */
  private originAllowed(client: Socket): boolean {
    const origin = client.handshake.headers.origin;
    if (!origin) return false;
    const allowed = this.configService
      .get<string>('app.corsOrigin', 'http://localhost:3000')
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    if (allowed.includes(origin.replace(/\/+$/, ''))) return true;
    try {
      return new URL(origin).host === client.handshake.headers.host;
    } catch {
      return false;
    }
  }

  private bearerFromHeader(client: Socket): string | undefined {
    const header = client.handshake.headers.authorization;
    return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
  }
}
