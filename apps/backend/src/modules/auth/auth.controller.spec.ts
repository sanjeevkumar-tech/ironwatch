import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';

import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import type { JwtPayload } from './interfaces/jwt-payload.interface';

// ---------------------------------------------------------------------------
// Mock AuthService
// ---------------------------------------------------------------------------

const tokenPair = { accessToken: 'access.jwt', refreshToken: 'raw-refresh', expiresIn: 900 };

const authResult = {
  user: {
    id: 'user-1',
    email: 'alice@example.com',
    username: 'alice',
    firstName: 'Alice',
    lastName: 'Smith',
    isSuperAdmin: false,
    mfaEnabled: false,
    avatarUrl: null,
  },
  tokens: tokenPair,
  requiresMfa: false,
  organizations: [],
};

const authServiceMock = {
  login: jest.fn().mockResolvedValue(authResult),
  refreshTokens: jest.fn().mockResolvedValue(tokenPair),
  logout: jest.fn().mockResolvedValue(undefined),
  getMe: jest.fn().mockResolvedValue({ ...authResult.user, organizations: [] }),
  setupMfa: jest.fn().mockResolvedValue({
    secret: 'SECRET',
    qrCodeUrl: 'data:image/png;base64,QR',
    backupCodes: ['BACKUP1'],
  }),
  verifyAndEnableMfa: jest.fn().mockResolvedValue({ backupCodes: ['BACKUP1'] }),
  disableMfa: jest.fn().mockResolvedValue(undefined),
};

// ---------------------------------------------------------------------------
// Fake Request / Response helpers
// ---------------------------------------------------------------------------

function fakeRes() {
  const cookies: Record<string, unknown> = {};
  return {
    cookie: jest.fn((name: string, value: unknown) => { cookies[name] = value; }),
    clearCookie: jest.fn(),
    _cookies: cookies,
  };
}

function fakeReq(overrides: Partial<{ ip: string; headers: Record<string, string>; cookies: Record<string, string> }> = {}) {
  return {
    ip: '127.0.0.1',
    method: 'POST',
    headers: { 'user-agent': 'jest-test' },
    cookies: {},
    ...overrides,
  };
}

const mockJwtPayload: JwtPayload = {
  sub: 'user-1',
  email: 'alice@example.com',
  username: 'alice',
  isSuperAdmin: false,
  sessionId: 'session-1',
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('AuthController', () => {
  let controller: AuthController;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }])],
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: authServiceMock },
        {
          provide: Reflector,
          useValue: { getAllAndOverride: jest.fn().mockReturnValue(false) },
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  // -------------------------------------------------------------------------
  // POST /auth/login
  // -------------------------------------------------------------------------

  describe('login()', () => {
    it('returns auth result with tokens on valid credentials', async () => {
      const req = fakeReq();
      const res = fakeRes();

      const result = await controller.login(
        { login: 'alice', password: 'password123' },
        req as any,
        res as any,
      );

      expect(result.tokens).toEqual(tokenPair);
      expect(result.user.email).toBe('alice@example.com');
      expect(authServiceMock.login).toHaveBeenCalledWith(
        { login: 'alice', password: 'password123' },
        '127.0.0.1',
        'jest-test',
      );
    });

    it('sets access_token and refresh_token cookies on success', async () => {
      const req = fakeReq();
      const res = fakeRes();

      await controller.login({ login: 'alice', password: 'pass' }, req as any, res as any);

      expect(res.cookie).toHaveBeenCalledWith(
        'access_token',
        tokenPair.accessToken,
        expect.objectContaining({ httpOnly: true }),
      );
      expect(res.cookie).toHaveBeenCalledWith(
        'refresh_token',
        tokenPair.refreshToken,
        expect.objectContaining({ httpOnly: true }),
      );
    });

    it('does not set cookies when MFA is required (requiresMfa:true)', async () => {
      authServiceMock.login.mockResolvedValueOnce({
        ...authResult,
        requiresMfa: true,
        tokens: null,
      });
      const res = fakeRes();

      await controller.login({ login: 'alice', password: 'pass' }, fakeReq() as any, res as any);

      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('propagates UnauthorizedException from AuthService', async () => {
      authServiceMock.login.mockRejectedValueOnce(new UnauthorizedException('Invalid credentials'));

      await expect(
        controller.login({ login: 'alice', password: 'bad' }, fakeReq() as any, fakeRes() as any),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  // -------------------------------------------------------------------------
  // POST /auth/refresh
  // -------------------------------------------------------------------------

  describe('refresh()', () => {
    it('returns new token pair and sets access_token cookie', async () => {
      const res = fakeRes();
      const result = await controller.refresh(
        { refreshToken: 'raw-refresh' },
        fakeReq() as any,
        res as any,
      );

      expect(result.accessToken).toBe(tokenPair.accessToken);
      expect(res.cookie).toHaveBeenCalledWith(
        'access_token',
        tokenPair.accessToken,
        expect.objectContaining({ httpOnly: true }),
      );
    });

    it('rejects with 401 when no refresh token is provided (body or cookie)', async () => {
      const res = fakeRes();

      await expect(
        controller.refresh({} as any, fakeReq() as any, res as any),
      ).rejects.toThrow(UnauthorizedException);
      expect(authServiceMock.refreshTokens).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // POST /auth/logout
  // -------------------------------------------------------------------------

  describe('logout()', () => {
    it('returns a success message', async () => {
      const res = fakeRes();
      const result = await controller.logout(mockJwtPayload, {}, { cookies: { refresh_token: 'rt-1' } } as any, res as any);

      expect(result).toEqual({ message: 'Logged out successfully' });
    });

    it('calls AuthService.logout with the user id and session id', async () => {
      const res = fakeRes();
      await controller.logout(mockJwtPayload, {}, { cookies: { refresh_token: 'rt-1' } } as any, res as any);

      expect(authServiceMock.logout).toHaveBeenCalledWith('user-1', 'session-1', undefined, 'rt-1');
    });

    it('clears the access_token and refresh_token cookies', async () => {
      const res = fakeRes();
      await controller.logout(mockJwtPayload, {}, { cookies: { refresh_token: 'rt-1' } } as any, res as any);

      expect(res.clearCookie).toHaveBeenCalledWith('access_token');
      expect(res.clearCookie).toHaveBeenCalledWith('refresh_token', { path: '/api/v1/auth' });
    });
  });

  // -------------------------------------------------------------------------
  // GET /auth/me
  // -------------------------------------------------------------------------

  describe('getMe()', () => {
    it('returns the current user profile', async () => {
      const result = await controller.getMe(mockJwtPayload);

      expect(result.email).toBe('alice@example.com');
      expect(authServiceMock.getMe).toHaveBeenCalledWith('user-1');
    });
  });

  // -------------------------------------------------------------------------
  // POST /auth/mfa/setup
  // -------------------------------------------------------------------------

  describe('setupMfa()', () => {
    it('returns secret and qrCodeUrl', async () => {
      const result = await controller.setupMfa(mockJwtPayload);

      expect(result.secret).toBe('SECRET');
      expect(result.qrCodeUrl).toContain('data:image');
    });
  });

  // -------------------------------------------------------------------------
  // POST /auth/mfa/verify
  // -------------------------------------------------------------------------

  describe('verifyMfa()', () => {
    it('returns backup codes after successful MFA verification', async () => {
      const result = await controller.verifyMfa(mockJwtPayload, { code: '123456' });

      expect(result.backupCodes).toEqual(['BACKUP1']);
      expect(authServiceMock.verifyAndEnableMfa).toHaveBeenCalledWith('user-1', '123456');
    });
  });
});

describe('AuthController: the web UI keeps the session in cookies only (IW-AUD-008, IW-AUD-017)', () => {
  const rotated = { accessToken: 'access.2', refreshToken: 'raw-refresh-2', expiresIn: 900, refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000) };
  const service = {
    ...authServiceMock,
    login: jest.fn().mockResolvedValue({ ...authResult, tokens: rotated }),
    refreshTokens: jest.fn().mockResolvedValue(rotated),
    ldapLogin: jest.fn().mockResolvedValue({ ...authResult, tokens: rotated }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const controller = new AuthController(service as any);
  const web = { 'user-agent': 'Mozilla/5.0', 'x-requested-with': 'IronWatch' };

  it('gives the web UI only the lifetime: the tokens stay in httpOnly cookies', async () => {
    const res = fakeRes();
    const result = await controller.login({ login: 'alice', password: 'pw' }, fakeReq({ headers: web }) as any, res as any);
    expect(result.tokens).toEqual({ expiresIn: 900 });
    expect(res._cookies).toMatchObject({ access_token: 'access.2', refresh_token: 'raw-refresh-2' });
  });

  it('still returns the tokens to the phone app and scripts (no app header)', async () => {
    const result = await controller.login({ login: 'alice', password: 'pw' }, fakeReq() as any, fakeRes() as any);
    expect(result.tokens).toEqual({ accessToken: 'access.2', refreshToken: 'raw-refresh-2', expiresIn: 900 });
  });

  it('sets the rotated refresh token as the new cookie on every refresh, for as long as it lives', async () => {
    const res = fakeRes();
    const result = await controller.refresh({}, fakeReq({ headers: web, cookies: { refresh_token: 'raw-refresh' } }) as any, res as any);
    expect(result).toEqual({ expiresIn: 900 });
    const refreshCall = res.cookie.mock.calls.find((c: unknown[]) => c[0] === 'refresh_token');
    expect(refreshCall?.[1]).toBe('raw-refresh-2');
    expect((refreshCall?.[2] as { maxAge: number; path: string }).path).toBe('/api/v1/auth');
    expect((refreshCall?.[2] as { maxAge: number }).maxAge).toBeGreaterThan(29 * 86_400_000);
  });

  it('refuses a refresh by the cookie alone from a page that is not the app', async () => {
    await expect(controller.refresh({}, fakeReq({ cookies: { refresh_token: 'victim-refresh' } }) as any, fakeRes() as any)).rejects.toThrow(/did not come from the IronWatch app/);
    expect(service.refreshTokens).not.toHaveBeenCalledWith('victim-refresh', expect.anything());
  });

  it('accepts a refresh token in the body (the phone app) without the header', async () => {
    const result = await controller.refresh({ refreshToken: 'a'.repeat(128) }, fakeReq() as any, fakeRes() as any);
    expect(result).toMatchObject({ accessToken: 'access.2', refreshToken: 'raw-refresh-2' });
  });

  it('sets the refresh cookie for directory (LDAP) sign-in too', async () => {
    const res = fakeRes();
    await controller.ldapLogin({ username: 'alice', password: 'pw' } as any, fakeReq({ headers: web }) as any, res as any);
    expect(res._cookies).toMatchObject({ access_token: 'access.2', refresh_token: 'raw-refresh-2' });
  });
});

describe('AuthController: the LDAP test cannot probe internal ports (IW-AUD-022)', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const controller = new AuthController({} as any);
  const body = (host: string, port: number) => ({ host, port, bindDn: 'cn=x', bindPassword: 'y' });

  it('refuses loopback, the Docker network and metadata in production', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.OUTBOUND_ALLOW_PRIVATE;
    await expect(controller.testLdap(body('127.0.0.1', 6379))).rejects.toThrow(/private or internal address/);
    await expect(controller.testLdap(body('localhost', 5432))).rejects.toThrow(/private or internal address/);
    await expect(controller.testLdap(body('169.254.169.254', 80))).rejects.toThrow(/private or internal address/);
    await expect(controller.testLdap(body('203.0.113.9', 70000))).rejects.toThrow(/port must be/);
  });

  it('gives one answer for every network failure, not the socket error', async () => {
    process.env.OUTBOUND_ALLOW_PRIVATE = 'true';
    const res = await controller.testLdap(body('127.0.0.1', 1));
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/^Could not connect to the LDAP server over TLS or sign in/);
    expect(res.message).not.toMatch(/ECONNREFUSED|refused|timeout/i);
  });
});
