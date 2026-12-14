import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { AuthProvider, OrgRole } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { TokenService, TokenPair } from './token.service';
import { MfaService } from './mfa.service';
import { isSealedMfaSecret } from '../../common/utils/mfa-secret';
import { LdapService } from './ldap.service';
import { AuditService } from '../audit/audit.service';
import { SecurityService } from '../security/security.service';

import { LoginDto, LdapLoginDto } from './dto/login.dto';
import type { JwtPayload } from './interfaces/jwt-payload.interface';

export interface AuthResult {
  user: {
    id: string;
    email: string;
    username: string;
    firstName: string | null;
    lastName: string | null;
    isSuperAdmin: boolean;
    mfaEnabled: boolean;
    avatarUrl: string | null;
  };
  tokens: TokenPair;
  requiresMfa: boolean;
  organizations: Array<{
    id: string;
    name: string;
    slug: string;
    role: OrgRole;
  }>;
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private readonly MAX_FAILED_ATTEMPTS = 5;
  private readonly LOCKOUT_MINUTES = 30;
  /** A real argon2 hash to verify against when the account does not exist (same work, same timing). */
  private dummyHash?: Promise<string>;

  constructor(
    private prisma: PrismaService,
    private tokenService: TokenService,
    private mfaService: MfaService,
    private ldapService: LdapService,
    private configService: ConfigService,
    private auditService: AuditService,
    private security: SecurityService,
  ) {}

  async validateUser(login: string, password: string) {
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [{ email: login.toLowerCase() }, { username: login }],
        authProvider: { in: [AuthProvider.LOCAL, AuthProvider.LDAP] },
      },
    });

    if (!user || !user.passwordHash) return null;

    // Check if account is locked
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new ForbiddenException(
        `Account is temporarily locked. Try again after ${user.lockedUntil.toISOString()}`,
      );
    }

    const isValid = await argon2.verify(user.passwordHash, password);

    if (!isValid) {
      await this.incrementFailedAttempts(user.id);
      return null;
    }

    // Reset failed attempts on success
    await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });

    return user;
  }

  /** 2-step secrets stored before IW-AUD-045 were plain text: encrypt them once at start. */
  async onModuleInit() {
    try {
      const plain = (await this.prisma.user.findMany({ where: { mfaSecret: { not: null } }, select: { id: true, mfaSecret: true } })).filter((u) => !isSealedMfaSecret(u.mfaSecret));
      for (const u of plain) {
        await this.prisma.user.update({ where: { id: u.id }, data: { mfaSecret: this.mfaService.sealSecret(u.mfaSecret!) } });
      }
      if (plain.length) this.logger.log(`Encrypted the 2-step sign-in secret of ${plain.length} account(s)`);
    } catch (err) {
      this.logger.warn(`Could not encrypt stored 2-step secrets: ${err instanceof Error ? err.message : err}`);
    }
  }

  async login(
    loginDto: LoginDto,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<AuthResult> {
    const identifier = (loginDto.login || loginDto.email || loginDto.username || '').trim();
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { email: identifier.toLowerCase() },
          { username: identifier },
        ],
        isActive: true,
      },
      include: {
        memberships: {
          where: { isActive: true },
          include: { organization: true },
        },
      },
    });

    // An unknown account costs the same argon2 work as a known one, and every wrong password gets the
    // same answer: neither the timing nor a "locked" reply tells whether an account exists (IW-AUD-043)
    if (!user || !user.passwordHash) {
      this.dummyHash ??= argon2.hash(crypto.randomBytes(16).toString('hex'));
      await argon2.verify(await this.dummyHash, loginDto.password).catch(() => false);
      this.reportLoginFailure(identifier, ipAddress, userAgent, 'unknown_user');
      throw new UnauthorizedException('Invalid credentials');
    }

    const isValidPassword = await argon2.verify(user.passwordHash, loginDto.password);
    if (!isValidPassword) {
      await this.incrementFailedAttempts(user.id);
      this.reportLoginFailure(identifier, ipAddress, userAgent, 'bad_password');
      throw new UnauthorizedException('Invalid credentials');
    }

    // Only someone who knows the password learns that the account is locked. The lock does not apply
    // from the address of the last successful sign-in, so failed attempts from elsewhere cannot lock
    // the owner out (IW-AUD-044).
    if (user.lockedUntil && user.lockedUntil > new Date() && !(ipAddress && ipAddress === user.lastLoginIp)) {
      this.reportLoginFailure(identifier, ipAddress, userAgent, 'locked');
      throw new ForbiddenException(`Account is locked until ${user.lockedUntil.toISOString()} after repeated failed sign-ins`);
    }

    // Someone no organization has (any longer) is not let in: without an organization nothing would limit
    // what they see. Checked after the password, so it does not reveal which accounts exist.
    if (!user.memberships.length && !user.isSuperAdmin) {
      throw new ForbiddenException('No organization has added you (any longer). Ask an IronWatch administrator.');
    }

    // Validate MFA if enabled
    if (user.mfaEnabled) {
      if (!loginDto.mfaCode) {
        // Return partial response indicating MFA is required
        return {
          user: this.formatUser(user),
          tokens: null as unknown as TokenPair,
          requiresMfa: true,
          organizations: [],
        };
      }

      const isValidMfa = this.mfaService.verifyToken(loginDto.mfaCode, user.mfaSecret!);
      if (!isValidMfa) {
        // Check if it's a backup code
        try {
          const codeIndex = this.mfaService.validateBackupCode(
            loginDto.mfaCode,
            user.mfaBackupCodes,
          );
          // Remove used backup code
          const updatedCodes = [...user.mfaBackupCodes];
          updatedCodes.splice(codeIndex, 1);
          await this.prisma.user.update({
            where: { id: user.id },
            data: { mfaBackupCodes: updatedCodes },
          });
        } catch {
          // A wrong 2-step code counts like a wrong password (IW-AUD-044)
          await this.incrementFailedAttempts(user.id);
          this.reportLoginFailure(identifier, ipAddress, userAgent, 'bad_mfa');
          throw new UnauthorizedException('Invalid MFA code');
        }
      }
    }

    // Get the org to use for the token
    const orgId = loginDto.organizationId || user.memberships[0]?.organizationId;
    const orgMembership = user.memberships.find((m) => m.organizationId === orgId);

    // Create session
    const sessionToken = crypto.randomBytes(32).toString('hex');
    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        token: sessionToken,
        userAgent,
        ipAddress,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    // Generate token pair
    const tokens = await this.tokenService.generateTokenPair(
      user.id,
      user.email,
      user.username,
      user.isSuperAdmin,
      orgId,
      orgMembership?.role,
      user.mfaEnabled,
      session.id,
    );

    // Update last login
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        lastLoginAt: new Date(),
        lastLoginIp: ipAddress,
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    });

    // Owner/admin from an address never used before: alert (before this sign-in is recorded)
    await this.security.noteSignIn({ userId: user.id, orgId, ip: ipAddress, email: user.email, role: orgMembership?.role, isSuperAdmin: user.isSuperAdmin, via: 'password' });

    // Audit log
    await this.auditService.log({
      userId: user.id,
      orgId,
      action: 'LOGIN',
      resource: 'auth',
      resourceId: user.id,
      ipAddress,
      userAgent,
      metadata: { provider: user.authProvider },
    });

    return {
      user: this.formatUser(user),
      tokens,
      requiresMfa: false,
      organizations: user.memberships.map((m) => ({
        id: m.organization.id,
        name: m.organization.name,
        slug: m.organization.slug,
        role: m.role,
      })),
    };
  }

  /**
   * Exchanges a one-time portal link made by the billing system (WHMCS "Log in to panel") for a session. Works once,
   * within 60 seconds, only for an active CUSTOMER member without 2-step sign-in.
   */
  async ssoLogin(rawToken: string, ipAddress?: string, userAgent?: string): Promise<AuthResult> {
    const invalid = new UnauthorizedException('This sign-in link is not valid or has expired. Open the panel again from your billing account.');
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(rawToken ?? '')) throw invalid;
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const row = await this.prisma.portalSsoToken.findUnique({ where: { tokenHash } });
    if (!row || row.usedAt || row.expiresAt < new Date()) throw invalid;
    // Mark used first: of two parallel uses only one wins
    const claimed = await this.prisma.portalSsoToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
    if (!claimed.count) throw invalid;

    const user = await this.prisma.user.findFirst({
      where: { id: row.userId, isActive: true },
      include: { memberships: { where: { isActive: true }, include: { organization: true } } },
    });
    const membership = user?.memberships.find((m) => m.organizationId === row.organizationId);
    if (!user || user.isSuperAdmin || user.mfaEnabled || membership?.role !== OrgRole.CUSTOMER || !membership.customerId) throw invalid;

    const session = await this.prisma.session.create({
      data: { userId: user.id, token: crypto.randomBytes(32).toString('hex'), userAgent, ipAddress, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
    });
    const tokens = await this.tokenService.generateTokenPair(user.id, user.email, user.username, false, row.organizationId, membership.role, false, session.id);
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), lastLoginIp: ipAddress } });
    await this.auditService.log({ userId: user.id, orgId: row.organizationId, action: 'LOGIN', resource: 'auth', resourceId: user.id, ipAddress, userAgent, metadata: { provider: 'billing-sso', apiKeyId: row.apiKeyId } });
    return {
      user: this.formatUser(user),
      tokens,
      requiresMfa: false,
      organizations: [{ id: membership.organization.id, name: membership.organization.name, slug: membership.organization.slug, role: membership.role }],
    };
  }

  ldapEnabled() {
    return this.ldapService.isEnabled;
  }

  async ldapLogin(
    dto: LdapLoginDto & { mfaCode?: string },
    ipAddress?: string,
    userAgent?: string,
  ): Promise<AuthResult> {
    let ldapUser: Awaited<ReturnType<LdapService['authenticate']>>;
    try {
      ldapUser = await this.ldapService.authenticate(dto.username, dto.password);
    } catch (err) {
      this.reportLoginFailure(`ldap:${dto.username}`, ipAddress, userAgent, 'bad_password');
      throw err;
    }
    const include = { memberships: { where: { isActive: true }, include: { organization: true } } } as const;

    // Only accounts that came from LDAP: a directory entry must never take over a local account with the same email
    let user = await this.prisma.user.findFirst({ where: { authProvider: AuthProvider.LDAP, externalId: ldapUser.uid }, include });
    if (!user) {
      const sameEmail = await this.prisma.user.findFirst({ where: { email: ldapUser.mail.toLowerCase() }, include });
      if (sameEmail && sameEmail.authProvider !== AuthProvider.LDAP) {
        this.reportLoginFailure(`ldap:${dto.username}`, ipAddress, userAgent, 'locked');
        throw new ForbiddenException('This email belongs to an IronWatch account that signs in with a password; use Local sign-in');
      }
      user =
        sameEmail ??
        (await this.prisma.user.create({
          data: {
            email: ldapUser.mail.toLowerCase(),
            username: ldapUser.uid,
            firstName: ldapUser.givenName || null,
            lastName: ldapUser.sn || null,
            isActive: true,
            authProvider: AuthProvider.LDAP,
            externalId: ldapUser.uid,
            emailVerified: true,
          },
          include,
        }));
    }
    if (!user.isActive) throw new ForbiddenException('This account is switched off');
    if (!user.memberships.length && !user.isSuperAdmin) {
      throw new ForbiddenException('Your directory account is recognised, but no organization has added you yet. Ask an IronWatch administrator.');
    }

    // 2-step sign-in applies to LDAP accounts too
    if (user.mfaEnabled) {
      if (!dto.mfaCode) return { user: this.formatUser(user), tokens: null as unknown as TokenPair, requiresMfa: true, organizations: [] };
      if (!user.mfaSecret || !this.mfaService.verifyToken(dto.mfaCode, user.mfaSecret)) {
        await this.incrementFailedAttempts(user.id);
        throw new UnauthorizedException('Invalid MFA code');
      }
    }

    const orgMembership = user.memberships.find((m) => m.organizationId === dto.organizationId) ?? user.memberships[0];
    const orgId = orgMembership?.organizationId;
    const session = await this.prisma.session.create({
      data: { userId: user.id, token: crypto.randomBytes(32).toString('hex'), userAgent, ipAddress, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
    });
    const tokens = await this.tokenService.generateTokenPair(user.id, user.email, user.username, user.isSuperAdmin, orgId, orgMembership?.role, user.mfaEnabled, session.id);

    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date(), lastLoginIp: ipAddress } });
    await this.security.noteSignIn({ userId: user.id, orgId, ip: ipAddress, email: user.email, role: orgMembership?.role, isSuperAdmin: user.isSuperAdmin, via: 'LDAP' });
    await this.auditService.log({ userId: user.id, orgId, action: 'LOGIN', resource: 'auth', resourceId: user.id, ipAddress, userAgent, metadata: { provider: 'LDAP' } });

    return {
      user: this.formatUser(user),
      tokens,
      requiresMfa: false,
      organizations: user.memberships.map((m) => ({ id: m.organization.id, name: m.organization.name, slug: m.organization.slug, role: m.role })),
    };
  }


  async refreshTokens(rawRefreshToken: string, _ipAddress?: string): Promise<TokenPair> {
    // One indexed look-up instead of argon2 over up to 1000 stored tokens (IW-AUD-006)
    const entry = await this.tokenService.findActive(rawRefreshToken);
    if (!entry) throw new UnauthorizedException('Invalid refresh token');
    if (entry.expiresAt < new Date()) throw new UnauthorizedException('Refresh token has expired');

    const user = entry.user;
    if (!user.isActive) throw new UnauthorizedException('User account is inactive');

    return this.tokenService.rotateRefreshToken(entry, user.id, user.email, user.username, user.isSuperAdmin);
  }

  /** Changes the caller's password; every refresh token and every other session stops working. */
  async changePassword(userId: string, currentPassword: string, newPassword: string, sessionId?: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } });
    if (!user.passwordHash) throw new BadRequestException('This account signs in through LDAP or SSO; change the password there');
    if (!(await argon2.verify(user.passwordHash, currentPassword))) throw new BadRequestException('The current password is not correct');
    if (currentPassword === newPassword) throw new BadRequestException('Choose a password different from the current one');
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await argon2.hash(newPassword), failedLoginAttempts: 0, lockedUntil: null } });
    // This browser stays signed in; every other session and its tokens end
    await this.tokenService.revokeAllUserTokens(userId, sessionId);
    await this.prisma.session.updateMany({ where: { userId, ...(sessionId && { id: { not: sessionId } }) }, data: { isActive: false } });
    await this.auditService.log({ userId, action: 'PASSWORD_CHANGE', resource: 'auth', resourceId: userId });
  }

  async logout(userId: string, sessionId?: string, logoutAll = false, rawRefreshToken?: string): Promise<void> {
    // The refresh token of this browser must stop working, or it could mint new access tokens
    if (rawRefreshToken && !logoutAll) {
      const entry = await this.tokenService.findActive(rawRefreshToken);
      if (entry && entry.userId === userId) {
        await this.prisma.refreshToken.update({ where: { id: entry.id }, data: { isRevoked: true, revokedAt: new Date() } });
        // Access tokens refreshed before this change carry no session id: the refresh token knows it
        sessionId ??= entry.sessionId ?? undefined;
      }
    }

    if (logoutAll) {
      await this.tokenService.revokeAllUserTokens(userId);
      await this.prisma.session.updateMany({
        where: { userId },
        data: { isActive: false },
      });
    } else if (sessionId) {
      await this.prisma.session.update({
        where: { id: sessionId },
        data: { isActive: false },
      }).catch(() => {/* session may not exist */});
    }

    await this.auditService.log({
      userId,
      action: 'LOGOUT',
      resource: 'auth',
      resourceId: userId,
    });
  }

  async setupMfa(userId: string): Promise<{ secret: string; qrCodeUrl: string; backupCodes: string[] }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mfaEnabled) {
      throw new BadRequestException('MFA is already enabled');
    }

    const secret = this.mfaService.generateSecret();
    const setupData = await this.mfaService.generateSetupData(user.email, secret);

    // Store secret temporarily (not activated until verified)
    await this.prisma.user.update({
      where: { id: userId },
      data: { mfaSecret: this.mfaService.sealSecret(secret) },
    });

    return setupData;
  }

  async verifyAndEnableMfa(userId: string, code: string): Promise<{ backupCodes: string[] }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });

    if (!user.mfaSecret) {
      throw new BadRequestException('MFA setup not initiated');
    }

    if (!this.mfaService.verifyToken(code, user.mfaSecret)) {
      throw new BadRequestException('Invalid MFA code');
    }

    const backupCodes = this.mfaService.generateBackupCodes();
    const hashedCodes = backupCodes.map((c) => this.mfaService.hashBackupCode(c));

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        mfaEnabled: true,
        mfaBackupCodes: hashedCodes,
      },
    });

    return { backupCodes };
  }

  async disableMfa(userId: string, code: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });

    if (!user.mfaEnabled || !user.mfaSecret) {
      throw new BadRequestException('MFA is not enabled');
    }

    if (!this.mfaService.verifyToken(code, user.mfaSecret)) {
      throw new BadRequestException('Invalid MFA code');
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        mfaEnabled: false,
        mfaSecret: null,
        mfaBackupCodes: [],
      },
    });
  }


  async getMe(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: {
        memberships: {
          where: { isActive: true },
          include: { organization: true },
        },
      },
    });

    return {
      ...this.formatUser(user),
      organizations: user.memberships.map((m) => ({
        id: m.organization.id,
        name: m.organization.name,
        slug: m.organization.slug,
        logoUrl: m.organization.logoUrl,
        role: m.role,
      })),
    };
  }

  /** Feeds attack detection; never delays or breaks the login response. */
  private reportLoginFailure(
    identifier: string,
    ip: string | undefined,
    userAgent: string | undefined,
    reason: 'unknown_user' | 'bad_password' | 'bad_mfa' | 'locked',
  ) {
    void this.security
      .recordLoginFailure({ identifier, ip, userAgent, reason })
      .catch((err) => this.logger.warn(`Security recording failed: ${err instanceof Error ? err.message : err}`));
  }

  /** One atomic increment, so parallel attempts cannot each read the same count (IW-AUD-044). */
  private async incrementFailedAttempts(userId: string): Promise<void> {
    const { failedLoginAttempts } = await this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: { increment: 1 } },
      select: { failedLoginAttempts: true },
    });
    if (failedLoginAttempts >= this.MAX_FAILED_ATTEMPTS) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { lockedUntil: new Date(Date.now() + this.LOCKOUT_MINUTES * 60 * 1000) },
      });
    }
  }

  private formatUser(user: {
    id: string;
    email: string;
    username: string;
    firstName: string | null;
    lastName: string | null;
    isSuperAdmin: boolean;
    mfaEnabled: boolean;
    avatarUrl: string | null;
  }) {
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      firstName: user.firstName,
      lastName: user.lastName,
      isSuperAdmin: user.isSuperAdmin,
      mfaEnabled: user.mfaEnabled,
      avatarUrl: user.avatarUrl,
    };
  }
}
