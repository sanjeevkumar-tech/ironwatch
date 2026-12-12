import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';

const VALID_DAYS = 7;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export type LinkKind = 'invite' | 'reset';

/**
 * One-time links (valid 7 days) with which a person chooses a password; only the link's hash is stored.
 * An invitation is for someone who has no IronWatch account yet (the account is created without a password);
 * a reset link is for someone who has one and lost the password: it also ends their signed-in sessions.
 */
@Injectable()
export class InvitesService {
  private readonly logger = new Logger(InvitesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /** New link for a person (an older link stops working). */
  async issue(userId: string, orgName: string, invitedBy?: string, kind: LinkKind = 'invite') {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + VALID_DAYS * 86_400_000);
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { passwordResetToken: hash(token), passwordResetExpiry: expiresAt },
      select: { email: true },
    });
    const emailed = await this.email(user.email, token, orgName, invitedBy, kind);
    return { token, expiresAt, emailed };
  }

  private async email(to: string, token: string, orgName: string, invitedBy: string | undefined, kind: LinkKind) {
    const base = (this.config.get<string>('app.url') ?? '').replace(/\/$/, '');
    if (!this.notifications?.emailConfigured || !/^https?:\/\//.test(base) || /localhost/.test(base)) return false;
    const by = invitedBy ?? 'An administrator';
    const subject = kind === 'reset' ? `Your Webyne IronWatch password (${orgName})` : `You are invited to Webyne IronWatch (${orgName})`;
    const lead = kind === 'reset' ? `${by} made a password reset link for your Webyne IronWatch account (${orgName}).` : `${by} invited you to Webyne IronWatch, ${orgName}.`;
    const ask = kind === 'reset' ? 'Choose a new password here' : 'Choose your password here';
    try {
      return await this.notifications.sendEmail(
        to,
        subject,
        [lead, '', `${ask} (the link works once, for ${VALID_DAYS} days):`, `${base}/invite/${token}`, '', 'If you did not expect this, ignore this email.'].join('\n'),
      );
    } catch (err) {
      this.logger.warn(`${kind === 'reset' ? 'Password reset' : 'Invitation'} email to ${to} failed: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  private async find(token: string) {
    if (!/^[A-Za-z0-9_-]{30,60}$/.test(token)) return null;
    const user = await this.prisma.user.findFirst({
      where: { passwordResetToken: hash(token), passwordResetExpiry: { gt: new Date() }, isActive: true, authProvider: 'LOCAL' },
      select: { id: true, email: true, firstName: true, lastName: true, passwordHash: true, memberships: { where: { isActive: true }, select: { organization: { select: { id: true, name: true } } }, take: 1 } },
    });
    return user;
  }

  /** What the link's page shows before the person sets a password; `reset` when the account already has one. */
  async describe(token: string) {
    const user = await this.find(token);
    if (!user) throw new NotFoundException('This invitation link is not valid any more. Ask your administrator for a new one.');
    return { email: user.email, firstName: user.firstName, lastName: user.lastName, organization: user.memberships[0]?.organization.name ?? null, reset: !!user.passwordHash };
  }

  async accept(token: string, input: { password: string; firstName?: string; lastName?: string }) {
    const user = await this.find(token);
    if (!user) throw new NotFoundException('This invitation link is not valid any more. Ask your administrator for a new one.');
    if (input.password.toLowerCase().includes(user.email.split('@')[0].toLowerCase())) throw new BadRequestException('The password must not contain your email name');
    const reset = !!user.passwordHash;
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await argon2.hash(input.password),
        passwordResetToken: null,
        passwordResetExpiry: null,
        emailVerified: true,
        // A reset also clears a lockout from the attempts that led to it
        failedLoginAttempts: 0,
        lockedUntil: null,
        ...(input.firstName?.trim() && { firstName: input.firstName.trim() }),
        ...(input.lastName?.trim() && { lastName: input.lastName.trim() }),
      },
    });
    // Whoever still holds the old password's sessions is signed out
    if (reset) {
      await this.prisma.refreshToken.updateMany({ where: { userId: user.id, isRevoked: false }, data: { isRevoked: true, revokedAt: new Date() } });
      // ...and their access tokens end now, not when they expire (IW-AUD-010)
      await this.prisma.session.updateMany({ where: { userId: user.id, isActive: true }, data: { isActive: false } });
    }
    void this.audit?.log({ userId: user.id, orgId: user.memberships[0]?.organization.id, action: reset ? 'PASSWORD_RESET_BY_LINK' : 'INVITE_ACCEPTED', resource: 'user', resourceId: user.id });
    return { email: user.email, reset };
  }
}
