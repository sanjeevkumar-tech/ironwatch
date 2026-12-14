import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthProvider } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { MfaService } from './mfa.service';
import { LdapService } from './ldap.service';
import { AuditService } from '../audit/audit.service';
import { SecurityService } from '../security/security.service';

// ---------------------------------------------------------------------------
// Mock argon2 to avoid slow hashing in unit tests (ESM: register the mock
// before importing anything that depends on argon2)
// ---------------------------------------------------------------------------
const argon2Mock = {
  verify: jest.fn(),
  hash: jest.fn().mockResolvedValue('$argon2id$hashed'),
};
jest.unstable_mockModule('argon2', () => ({ ...argon2Mock, default: argon2Mock }));

const argon2 = argon2Mock;
const { TokenService } = await import('./token.service');
const { AuthService } = await import('./auth.service');
type AuthServiceT = InstanceType<typeof AuthService>;

// ---------------------------------------------------------------------------
// Shared mock data
// ---------------------------------------------------------------------------

const baseUser = {
  id: 'user-1',
  email: 'alice@example.com',
  username: 'alice',
  passwordHash: '$argon2id$hashed',
  firstName: 'Alice',
  lastName: 'Smith',
  isSuperAdmin: false,
  mfaEnabled: false,
  mfaSecret: null,
  mfaBackupCodes: [],
  avatarUrl: null,
  isActive: true,
  authProvider: AuthProvider.LOCAL,
  lockedUntil: null,
  failedLoginAttempts: 0,
  lastLoginAt: null,
  lastLoginIp: null,
  memberships: [{ organizationId: 'org-1', role: 'MEMBER', organization: { id: 'org-1', name: 'Org', slug: 'org' } }],
};

const tokenPair = { accessToken: 'access.jwt', refreshToken: 'raw-refresh', expiresIn: 900 };

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

const prismaMock = {
  user: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
  },
  session: {
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  refreshToken: {
    findMany: jest.fn(),
    update: jest.fn(),
  },
};

const tokenServiceMock = {
  generateTokenPair: jest.fn().mockResolvedValue(tokenPair),
  rotateRefreshToken: jest.fn().mockResolvedValue(tokenPair),
  findActive: jest.fn(),
  revokeAllUserTokens: jest.fn().mockResolvedValue(undefined),
};

const mfaServiceMock = {
  verifyToken: jest.fn().mockReturnValue(true),
  generateSecret: jest.fn().mockReturnValue('MFASECRET'),
  generateSetupData: jest.fn().mockResolvedValue({
    secret: 'MFASECRET',
    qrCodeUrl: 'data:image/png;base64,QR',
    backupCodes: ['AAAA1111'],
  }),
  generateBackupCodes: jest.fn().mockReturnValue(['BACKUP1']),
  sealSecret: jest.fn((s: string) => `enc:v1:sealed(${s})`),
  hashBackupCode: jest.fn().mockReturnValue('hashed_backup'),
  validateBackupCode: jest.fn().mockReturnValue(0),
};

const ldapServiceMock = {
  authenticate: jest.fn(),
};

const securityServiceMock = {
  recordLoginFailure: jest.fn().mockResolvedValue(undefined),
  noteSignIn: jest.fn().mockResolvedValue(undefined),
};

const auditServiceMock = {
  log: jest.fn().mockResolvedValue(undefined),
};

const configServiceMock = {
  get: jest.fn().mockReturnValue(undefined),
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('AuthService', () => {
  let service: AuthServiceT;

  beforeEach(async () => {
    jest.clearAllMocks();

    // Default: password is valid
    argon2.verify.mockResolvedValue(true);

    // Default: session create returns an id
    prismaMock.session.create.mockResolvedValue({ id: 'session-1' });
    prismaMock.user.update.mockResolvedValue(baseUser);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: TokenService, useValue: tokenServiceMock },
        { provide: MfaService, useValue: mfaServiceMock },
        { provide: LdapService, useValue: ldapServiceMock },
        { provide: ConfigService, useValue: configServiceMock },
        { provide: AuditService, useValue: auditServiceMock },
        { provide: SecurityService, useValue: securityServiceMock },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  // -------------------------------------------------------------------------
  // login() – success path
  // -------------------------------------------------------------------------

  describe('login() – success', () => {
    beforeEach(() => {
      prismaMock.user.findFirst.mockResolvedValue({ ...baseUser });
    });

    it('returns tokens and user info on valid credentials', async () => {
      const result = await service.login({ login: 'alice', password: 'password123' });

      expect(result.tokens).toEqual(tokenPair);
      expect(result.user.email).toBe('alice@example.com');
      expect(result.requiresMfa).toBe(false);
    });

    it('calls TokenService.generateTokenPair with the user id', async () => {
      await service.login({ login: 'alice', password: 'password123' });
      expect(tokenServiceMock.generateTokenPair).toHaveBeenCalledWith(
        'user-1',
        expect.any(String),
        expect.any(String),
        expect.any(Boolean),
        'org-1', // orgId: the first active membership
        'MEMBER', // orgRole
        expect.any(Boolean),
        expect.any(String),
      );
    });

    it('writes an audit LOGIN event', async () => {
      await service.login({ login: 'alice', password: 'password123' }, '127.0.0.1');
      expect(auditServiceMock.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'LOGIN', resource: 'auth' }),
      );
    });

    it('resets failedLoginAttempts to 0 on success', async () => {
      await service.login({ login: 'alice', password: 'pass' });
      expect(prismaMock.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ failedLoginAttempts: 0 }),
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // login() – wrong password
  // -------------------------------------------------------------------------

  describe('login() – invalid password', () => {
    beforeEach(() => {
      prismaMock.user.findFirst.mockResolvedValue({ ...baseUser });
      argon2.verify.mockResolvedValue(false);
      prismaMock.user.findUnique.mockResolvedValue({ failedLoginAttempts: 0 });
    });

    it('throws UnauthorizedException', async () => {
      await expect(
        service.login({ login: 'alice', password: 'wrong' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('increments failedLoginAttempts atomically (IW-AUD-044)', async () => {
      await expect(service.login({ login: 'alice', password: 'wrong' })).rejects.toThrow();
      expect(prismaMock.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ failedLoginAttempts: { increment: 1 } }),
        }),
      );
    });

    it('reports the failed attempt with the source IP to attack detection', async () => {
      await expect(service.login({ login: 'alice', password: 'wrong' }, '203.0.113.9', 'curl/8')).rejects.toThrow();
      expect(securityServiceMock.recordLoginFailure).toHaveBeenCalledWith({
        identifier: 'alice',
        ip: '203.0.113.9',
        userAgent: 'curl/8',
        reason: 'bad_password',
      });
    });
  });

  // -------------------------------------------------------------------------
  // login() – account locked
  // -------------------------------------------------------------------------

  describe('login() – locked account', () => {
    it('throws ForbiddenException when lockedUntil is in the future', async () => {
      prismaMock.user.findFirst.mockResolvedValue({
        ...baseUser,
        lockedUntil: new Date(Date.now() + 60 * 60 * 1000),
      });

      await expect(
        service.login({ login: 'alice', password: 'any' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('answers a wrong password on a locked account like any wrong password (IW-AUD-043)', async () => {
      prismaMock.user.findFirst.mockResolvedValue({ ...baseUser, lockedUntil: new Date(Date.now() + 3_600_000) });
      argon2.verify.mockResolvedValueOnce(false);
      await expect(service.login({ login: 'alice', password: 'wrong' })).rejects.toThrow(UnauthorizedException);
    });

    it('does not lock the owner out from the address of their last sign-in (IW-AUD-044)', async () => {
      prismaMock.user.findFirst.mockResolvedValue({ ...baseUser, lockedUntil: new Date(Date.now() + 3_600_000), lastLoginIp: '198.51.100.7' });
      await expect(service.login({ login: 'alice', password: 'right' }, '203.0.113.9')).rejects.toThrow(ForbiddenException);
      await expect(service.login({ login: 'alice', password: 'right' }, '198.51.100.7')).resolves.toMatchObject({ requiresMfa: false });
    });
  });

  describe('login() – unknown account (IW-AUD-043)', () => {
    it('spends the same argon2 work as for a real account', async () => {
      prismaMock.user.findFirst.mockResolvedValue(null);
      argon2.verify.mockClear();
      await expect(service.login({ login: 'nobody', password: 'x' })).rejects.toThrow(UnauthorizedException);
      expect(argon2.verify).toHaveBeenCalledTimes(1);
    });
  });

  describe('2-step secrets at start (IW-AUD-045)', () => {
    it('encrypts secrets stored in plain text, once', async () => {
      (prismaMock.user as Record<string, jest.Mock>).findMany = jest.fn().mockResolvedValue([
        { id: 'u1', mfaSecret: 'PLAINSECRET' },
        { id: 'u2', mfaSecret: 'enc:v1:already' },
      ]);
      prismaMock.user.update.mockClear();
      await service.onModuleInit();
      expect(prismaMock.user.update).toHaveBeenCalledTimes(1);
      expect(prismaMock.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { mfaSecret: 'enc:v1:sealed(PLAINSECRET)' } });
    });
  });

  // -------------------------------------------------------------------------
  // login() – MFA required
  // -------------------------------------------------------------------------

  describe('login() – MFA flow', () => {
    const mfaUser = { ...baseUser, mfaEnabled: true, mfaSecret: 'TOTP_SECRET' };

    it('returns requiresMfa:true and no tokens when MFA code is absent', async () => {
      prismaMock.user.findFirst.mockResolvedValue(mfaUser);

      const result = await service.login({ login: 'alice', password: 'correct' });

      expect(result.requiresMfa).toBe(true);
      expect(result.tokens).toBeNull();
    });

    it('returns tokens when valid MFA code is supplied', async () => {
      prismaMock.user.findFirst.mockResolvedValue(mfaUser);
      mfaServiceMock.verifyToken.mockReturnValue(true);

      const result = await service.login({
        login: 'alice',
        password: 'correct',
        mfaCode: '123456',
      });

      expect(result.requiresMfa).toBe(false);
      expect(result.tokens).toEqual(tokenPair);
    });

    it('throws UnauthorizedException when MFA code is invalid and no backup code matches', async () => {
      prismaMock.user.findFirst.mockResolvedValue(mfaUser);
      mfaServiceMock.verifyToken.mockReturnValue(false);
      mfaServiceMock.validateBackupCode.mockImplementation(() => {
        throw new BadRequestException('Invalid backup code');
      });

      prismaMock.user.update.mockClear();
      await expect(
        service.login({ login: 'alice', password: 'correct', mfaCode: '000000' }),
      ).rejects.toThrow(UnauthorizedException);
      // A wrong 2-step code counts toward the lock like a wrong password (IW-AUD-044)
      expect(prismaMock.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: { failedLoginAttempts: { increment: 1 } } }));
    });
  });

  // -------------------------------------------------------------------------
  // login() – no organization (IW-AUD-002)
  // -------------------------------------------------------------------------

  it('refuses a correct password of someone no organization has, before 2-step sign-in and without a session', async () => {
    prismaMock.user.findFirst.mockResolvedValue({ ...baseUser, mfaEnabled: true, mfaSecret: 'S', memberships: [] });
    await expect(service.login({ login: 'alice', password: 'correct' })).rejects.toThrow(ForbiddenException);
    expect(prismaMock.session.create).not.toHaveBeenCalled();
    expect(tokenServiceMock.generateTokenPair).not.toHaveBeenCalled();
  });

  it('still lets a super admin without an organization in', async () => {
    prismaMock.user.findFirst.mockResolvedValue({ ...baseUser, isSuperAdmin: true, memberships: [] });
    expect((await service.login({ login: 'root', password: 'correct' })).tokens).toEqual(tokenPair);
  });

  it('a wrong password of such an account is still just "Invalid credentials"', async () => {
    prismaMock.user.findFirst.mockResolvedValue({ ...baseUser, memberships: [] });
    prismaMock.user.findUnique.mockResolvedValue({ failedLoginAttempts: 0 });
    argon2.verify.mockResolvedValue(false);
    await expect(service.login({ login: 'alice', password: 'wrong' })).rejects.toThrow(UnauthorizedException);
  });

  // -------------------------------------------------------------------------
  // login() – user not found
  // -------------------------------------------------------------------------

  it('throws UnauthorizedException when user does not exist', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);

    await expect(service.login({ login: 'nobody', password: 'x' })).rejects.toThrow(
      UnauthorizedException,
    );
  });

  // -------------------------------------------------------------------------
  // refreshTokens()
  // -------------------------------------------------------------------------

  describe('refreshTokens()', () => {
    const refreshEntry = {
      id: 'rt-1',
      tokenHash: 'hash',
      expiresAt: new Date(Date.now() + 86400_000),
      isRevoked: false,
      user: { ...baseUser },
    };

    beforeEach(() => {
      tokenServiceMock.findActive.mockResolvedValue(refreshEntry);
    });

    it('returns a new token pair', async () => {
      const result = await service.refreshTokens('raw-refresh-token');
      expect(result).toEqual(tokenPair);
    });

    it('looks the token up once (no argon2 scan of the table) and rotates exactly that row', async () => {
      await service.refreshTokens('raw-refresh-token');
      expect(tokenServiceMock.findActive).toHaveBeenCalledWith('raw-refresh-token');
      expect(prismaMock.refreshToken.findMany).not.toHaveBeenCalled();
      expect(argon2.verify).not.toHaveBeenCalled();
      expect(tokenServiceMock.rotateRefreshToken).toHaveBeenCalledWith(refreshEntry, 'user-1', 'alice@example.com', 'alice', false);
    });

    it('throws UnauthorizedException when the token is unknown or revoked', async () => {
      tokenServiceMock.findActive.mockResolvedValue(null);
      await expect(service.refreshTokens('bad-token')).rejects.toThrow(UnauthorizedException);
      expect(tokenServiceMock.rotateRefreshToken).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when token has expired', async () => {
      tokenServiceMock.findActive.mockResolvedValue({ ...refreshEntry, expiresAt: new Date(Date.now() - 1000) });
      await expect(service.refreshTokens('raw-token')).rejects.toThrow(UnauthorizedException);
    });

    it('refuses a switched-off account', async () => {
      tokenServiceMock.findActive.mockResolvedValue({ ...refreshEntry, user: { ...baseUser, isActive: false } });
      await expect(service.refreshTokens('raw-token')).rejects.toThrow(UnauthorizedException);
    });
  });

  // -------------------------------------------------------------------------
  // logout()
  // -------------------------------------------------------------------------

  describe('logout()', () => {
    it('revokes all tokens when logoutAll is true', async () => {
      prismaMock.session.updateMany.mockResolvedValue({ count: 1 });
      await service.logout('user-1', 'session-1', true);
      expect(tokenServiceMock.revokeAllUserTokens).toHaveBeenCalledWith('user-1');
    });

    it('deactivates the single session when logoutAll is false', async () => {
      prismaMock.session.update.mockResolvedValue({});
      await service.logout('user-1', 'session-1', false);
      expect(prismaMock.session.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'session-1' } }),
      );
    });

    it('revokes this browser\'s refresh token, but only if it belongs to the caller', async () => {
      prismaMock.session.update.mockResolvedValue({});
      tokenServiceMock.findActive.mockResolvedValue({ id: 'rt-9', userId: 'someone-else' });
      await service.logout('user-1', 'session-1', false, 'raw');
      expect(prismaMock.refreshToken.update).not.toHaveBeenCalled();
      tokenServiceMock.findActive.mockResolvedValue({ id: 'rt-1', userId: 'user-1' });
      await service.logout('user-1', 'session-1', false, 'raw');
      expect(prismaMock.refreshToken.update).toHaveBeenCalledWith({ where: { id: 'rt-1' }, data: { isRevoked: true, revokedAt: expect.any(Date) } });
    });

    it('ends the session the refresh token belongs to when the access token carries none (IW-AUD-010)', async () => {
      prismaMock.session.update.mockClear().mockResolvedValue({});
      tokenServiceMock.findActive.mockResolvedValue({ id: 'rt-2', userId: 'user-1', sessionId: 'session-7' });
      await service.logout('user-1', undefined, false, 'raw');
      expect(prismaMock.session.update).toHaveBeenCalledWith({ where: { id: 'session-7' }, data: { isActive: false } });
    });

    it('writes an audit LOGOUT event', async () => {
      prismaMock.session.update.mockResolvedValue({});
      await service.logout('user-1', 'session-1');
      expect(auditServiceMock.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'LOGOUT', resource: 'auth' }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // setupMfa()
  // -------------------------------------------------------------------------

  describe('setupMfa()', () => {
    it('returns secret and QR code URL', async () => {
      prismaMock.user.findUniqueOrThrow.mockResolvedValue({ ...baseUser, mfaEnabled: false });

      const result = await service.setupMfa('user-1');

      expect(result.secret).toBe('MFASECRET');
      expect(result.qrCodeUrl).toContain('data:image');
    });

    it('stores the generated secret on the user record', async () => {
      prismaMock.user.findUniqueOrThrow.mockResolvedValue({ ...baseUser, mfaEnabled: false });

      await service.setupMfa('user-1');

      expect(prismaMock.user.update).toHaveBeenCalledWith(
        // Encrypted at rest (IW-AUD-045)
        expect.objectContaining({ data: expect.objectContaining({ mfaSecret: 'enc:v1:sealed(MFASECRET)' }) }),
      );
    });

    it('throws BadRequestException when MFA is already enabled', async () => {
      prismaMock.user.findUniqueOrThrow.mockResolvedValue({ ...baseUser, mfaEnabled: true });

      await expect(service.setupMfa('user-1')).rejects.toThrow(BadRequestException);
    });
  });

  // -------------------------------------------------------------------------
  // verifyAndEnableMfa()
  // -------------------------------------------------------------------------

  describe('verifyAndEnableMfa()', () => {
    it('enables MFA and returns backup codes on valid TOTP token', async () => {
      prismaMock.user.findUniqueOrThrow.mockResolvedValue({
        ...baseUser,
        mfaSecret: 'TOTP_SECRET',
      });
      mfaServiceMock.verifyToken.mockReturnValue(true);

      const result = await service.verifyAndEnableMfa('user-1', '123456');

      expect(Array.isArray(result.backupCodes)).toBe(true);
      expect(result.backupCodes.length).toBeGreaterThan(0);
    });

    it('sets mfaEnabled:true in the DB', async () => {
      prismaMock.user.findUniqueOrThrow.mockResolvedValue({
        ...baseUser,
        mfaSecret: 'TOTP_SECRET',
      });

      await service.verifyAndEnableMfa('user-1', '123456');

      expect(prismaMock.user.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ mfaEnabled: true }) }),
      );
    });

    it('throws BadRequestException when MFA setup was not initiated (no secret)', async () => {
      prismaMock.user.findUniqueOrThrow.mockResolvedValue({ ...baseUser, mfaSecret: null });

      await expect(service.verifyAndEnableMfa('user-1', '123456')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException when TOTP code is invalid', async () => {
      prismaMock.user.findUniqueOrThrow.mockResolvedValue({
        ...baseUser,
        mfaSecret: 'TOTP_SECRET',
      });
      mfaServiceMock.verifyToken.mockReturnValue(false);

      await expect(service.verifyAndEnableMfa('user-1', '000000')).rejects.toThrow(
        BadRequestException,
      );
    });
  });
describe('ldapLogin()', () => {
    const dirEntry = { dn: 'uid=alice,ou=users', uid: 'alice', cn: 'Alice', mail: 'alice@example.com', memberOf: [] };
    const membership = { organizationId: 'org-1', role: 'MEMBER', organization: { id: 'org-1', name: 'Org', slug: 'org' } };

    beforeEach(() => ldapServiceMock.authenticate.mockResolvedValue(dirEntry));

    it('never signs a directory user into a local account with the same email', async () => {
      prismaMock.user.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...baseUser, authProvider: AuthProvider.LOCAL, memberships: [membership] });
      await expect(service.ldapLogin({ username: 'alice', password: 'pw' })).rejects.toThrow(ForbiddenException);
      expect(tokenServiceMock.generateTokenPair).not.toHaveBeenCalled();
    });

    it('refuses switched-off accounts and accounts no organization has added', async () => {
      prismaMock.user.findFirst.mockResolvedValueOnce({ ...baseUser, authProvider: AuthProvider.LDAP, isActive: false, memberships: [membership] });
      await expect(service.ldapLogin({ username: 'alice', password: 'pw' })).rejects.toThrow(ForbiddenException);
      prismaMock.user.findFirst.mockResolvedValueOnce({ ...baseUser, authProvider: AuthProvider.LDAP, memberships: [] });
      await expect(service.ldapLogin({ username: 'alice', password: 'pw' })).rejects.toThrow(ForbiddenException);
    });

    it('asks for the 2-step code when the account uses it', async () => {
      prismaMock.user.findFirst.mockResolvedValueOnce({ ...baseUser, authProvider: AuthProvider.LDAP, mfaEnabled: true, mfaSecret: 's', memberships: [membership] });
      await expect(service.ldapLogin({ username: 'alice', password: 'pw' })).resolves.toMatchObject({ requiresMfa: true, tokens: null });
    });

    it('signs an LDAP member in with a real session', async () => {
      prismaMock.user.findFirst.mockResolvedValueOnce({ ...baseUser, authProvider: AuthProvider.LDAP, memberships: [membership] });
      const r = await service.ldapLogin({ username: 'alice', password: 'pw' });
      expect(r.tokens).toEqual(tokenPair);
      expect(prismaMock.session.create).toHaveBeenCalled();
      expect(securityServiceMock.noteSignIn).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', via: 'LDAP' }));
      expect(tokenServiceMock.generateTokenPair).toHaveBeenLastCalledWith('user-1', 'alice@example.com', 'alice', false, 'org-1', 'MEMBER', false, 'session-1');
    });
  });
});
