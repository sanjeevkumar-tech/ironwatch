import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';

// ---------------------------------------------------------------------------
// Mock argon2 so tests don't do real hashing (ESM: register before importing
// the service that depends on it)
// ---------------------------------------------------------------------------
const argon2Mock = {
  hash: jest.fn().mockResolvedValue('hashed_token'),
  verify: jest.fn().mockResolvedValue(true),
};
jest.unstable_mockModule('argon2', () => ({ ...argon2Mock, default: argon2Mock }));

const argon2 = argon2Mock;
const { TokenService, refreshTokenHash } = await import('./token.service');
type TokenServiceT = InstanceType<typeof TokenService>;

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

const prismaMock = {
  session: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  refreshToken: {
    create: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  },
};

const jwtMock = {
  sign: jest.fn().mockReturnValue('signed.jwt.token'),
};

const configMock = {
  get: jest.fn().mockImplementation((key: string, fallback?: string) => {
    const map: Record<string, string> = {
      'jwt.secret': 'test-secret',
      'jwt.expiresIn': '15m',
      'jwt.refreshExpiresIn': '7d',
    };
    return map[key] ?? fallback;
  }),
};

describe('TokenService', () => {
  let service: TokenServiceT;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TokenService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: JwtService, useValue: jwtMock },
        { provide: ConfigService, useValue: configMock },
      ],
    }).compile();

    service = module.get(TokenService);
  });

  // -------------------------------------------------------------------------
  // generateTokenPair
  // -------------------------------------------------------------------------

  describe('generateTokenPair()', () => {
    beforeEach(() => {
      prismaMock.refreshToken.create.mockResolvedValue({ id: 'rt-1' });
    });

    it('returns access token, refresh token, and expiresIn', async () => {
      const result = await service.generateTokenPair(
        'user-1',
        'user@example.com',
        'userx',
        false,
        'org-1',
      );

      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result).toHaveProperty('expiresIn');
    });

    it('access token comes from JwtService.sign', async () => {
      const result = await service.generateTokenPair('u1', 'u@e.com', 'u', false);
      expect(result.accessToken).toBe('signed.jwt.token');
      expect(jwtMock.sign).toHaveBeenCalledTimes(1);
    });

    it('refresh token is a raw hex string (not the hash)', async () => {
      const result = await service.generateTokenPair('u1', 'u@e.com', 'u', false);
      // Raw token is a hex string; the hashed one is stored in DB
      expect(typeof result.refreshToken).toBe('string');
      expect(result.refreshToken).not.toBe('hashed_token');
    });

    it('stores only the SHA-256 of the refresh token (indexed look-up, no argon2)', async () => {
      const result = await service.generateTokenPair('u1', 'u@e.com', 'u', false);
      expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
      expect(prismaMock.refreshToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ tokenHash: refreshTokenHash(result.refreshToken), userId: 'u1' }),
        }),
      );
      expect(argon2.hash).not.toHaveBeenCalled();
    });

    it('expiresIn for a 15m access token is 900 seconds', async () => {
      const result = await service.generateTokenPair('u1', 'u@e.com', 'u', false);
      expect(result.expiresIn).toBe(900);
    });
  });

  // -------------------------------------------------------------------------
  // findActive / rotateRefreshToken (IW-AUD-006)
  // -------------------------------------------------------------------------

  describe('findActive()', () => {
    const raw = 'ab'.repeat(64);

    it('finds a token with one indexed look-up', async () => {
      prismaMock.refreshToken.findUnique.mockResolvedValue({ id: 'rt-1', isRevoked: false });
      expect(await service.findActive(raw)).toMatchObject({ id: 'rt-1' });
      expect(prismaMock.refreshToken.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { tokenHash: refreshTokenHash(raw) } }));
      expect(argon2.verify).not.toHaveBeenCalled();
    });

    it('refuses anything that is not a refresh token without asking the database', async () => {
      for (const bad of ['', 'x'.repeat(5000), 'ZZ'.repeat(64), raw + '0']) expect(await service.findActive(bad)).toBeNull();
      expect(prismaMock.refreshToken.findUnique).not.toHaveBeenCalled();
    });

    it('a revoked token is not active and the legacy scan is not run for it', async () => {
      prismaMock.refreshToken.findUnique.mockResolvedValue({ id: 'rt-1', isRevoked: true, revokedAt: new Date(), family: 'f', sessionId: null, userId: 'u1' });
      expect(await service.findActive(raw)).toBeNull();
      expect(prismaMock.refreshToken.findMany).not.toHaveBeenCalled();
    });

    it('a used token presented again later ends its whole family and its session (IW-AUD-011)', async () => {
      prismaMock.refreshToken.findUnique.mockResolvedValue({ id: 'rt-1', isRevoked: true, revokedAt: new Date(Date.now() - 5 * 60_000), family: 'fam-1', sessionId: 'sess-1', userId: 'u1' });
      expect(await service.findActive(raw)).toBeNull();
      expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({ where: { family: 'fam-1', isRevoked: false }, data: { isRevoked: true, revokedAt: expect.any(Date) } });
      expect(prismaMock.session.updateMany).toHaveBeenCalledWith({ where: { id: 'sess-1' }, data: { isActive: false } });
    });

    it('two tabs refreshing at the same moment is not treated as theft', async () => {
      prismaMock.refreshToken.findUnique.mockResolvedValue({ id: 'rt-1', isRevoked: true, revokedAt: new Date(Date.now() - 2000), family: 'fam-1', sessionId: 'sess-1', userId: 'u1' });
      expect(await service.findActive(raw)).toBeNull();
      expect(prismaMock.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.session.updateMany).not.toHaveBeenCalled();
    });

    it('still accepts a valid token from before the change, trying only a few unexpired argon2 rows', async () => {
      prismaMock.refreshToken.findUnique.mockResolvedValue(null);
      prismaMock.refreshToken.findMany.mockResolvedValue([{ id: 'old-1', tokenHash: '$argon2id$a' }, { id: 'old-2', tokenHash: '$argon2id$b' }]);
      argon2.verify.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      expect(await service.findActive(raw)).toMatchObject({ id: 'old-2' });
      const q = prismaMock.refreshToken.findMany.mock.calls[0][0];
      expect(q.where).toMatchObject({ isRevoked: false, tokenHash: { startsWith: '$argon2' } });
      expect(q.where.expiresAt.gt).toBeInstanceOf(Date);
      expect(q.take).toBeLessThanOrEqual(20);
    });
  });

  describe('rotateRefreshToken()', () => {
    const entry = { id: 'rt-old', expiresAt: new Date(Date.now() + 86400 * 1000) };

    beforeEach(() => {
      prismaMock.refreshToken.create.mockResolvedValue({ id: 'rt-new' });
    });

    it('revokes the used token and returns a new pair', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      const result = await service.rotateRefreshToken(entry, 'u1', 'u@e.com', 'u', false);
      expect(result).toHaveProperty('refreshToken');
      expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({ where: { id: 'rt-old', isRevoked: false }, data: { isRevoked: true, revokedAt: expect.any(Date) } });
    });

    it('keeps the sign-in session and the token family, and the session lives as long as the new token (IW-AUD-010)', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.session.findUnique.mockResolvedValue({ isActive: true });
      const pair = await service.rotateRefreshToken({ ...entry, family: 'fam-1', sessionId: 'sess-1' }, 'u1', 'u@e.com', 'u', false);
      expect(prismaMock.refreshToken.create.mock.calls[0][0].data).toMatchObject({ family: 'fam-1', sessionId: 'sess-1' });
      expect(jwtMock.sign.mock.calls[0][0]).toMatchObject({ sessionId: 'sess-1' });
      expect(prismaMock.session.update).toHaveBeenCalledWith({ where: { id: 'sess-1' }, data: { expiresAt: pair.refreshExpiresAt, lastSeenAt: expect.any(Date) } });
    });

    it('an ended session cannot be refreshed back to life', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.session.findUnique.mockResolvedValue({ isActive: false });
      await expect(service.rotateRefreshToken({ ...entry, family: 'fam-1', sessionId: 'sess-1' }, 'u1', 'u@e.com', 'u', false)).rejects.toThrow(/session has ended/);
      expect(prismaMock.refreshToken.create).not.toHaveBeenCalled();
    });

    it('a token used by a racing request at the same time gives no second pair', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.rotateRefreshToken(entry, 'u1', 'u@e.com', 'u', false)).rejects.toThrow('already been used');
      expect(prismaMock.refreshToken.create).not.toHaveBeenCalled();
    });

    it('throws when the token has expired', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.rotateRefreshToken({ ...entry, expiresAt: new Date(Date.now() - 1000) }, 'u1', 'u@e.com', 'u', false)).rejects.toThrow('expired');
    });
  });

  describe('pruneRefreshTokens()', () => {
    it('deletes expired tokens and revoked ones older than a day', async () => {
      prismaMock.refreshToken.deleteMany.mockResolvedValue({ count: 1083 });
      expect(await service.pruneRefreshTokens()).toBe(1083);
      const or = prismaMock.refreshToken.deleteMany.mock.calls[0][0].where.OR;
      expect(or[0].expiresAt.lt).toBeInstanceOf(Date);
      expect(or[1]).toMatchObject({ isRevoked: true });
      expect(Date.now() - or[1].createdAt.lt.getTime()).toBeGreaterThanOrEqual(24 * 3600_000 - 1000);
    });
  });

  // -------------------------------------------------------------------------
  // revokeAllUserTokens
  // -------------------------------------------------------------------------

  describe('revokeAllUserTokens()', () => {
    it('calls updateMany to revoke all non-revoked tokens for the user', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 3 });
      await service.revokeAllUserTokens('user-1');

      expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', isRevoked: false },
        data: { isRevoked: true, revokedAt: expect.any(Date) },
      });
    });

    it('can keep the tokens of the session that changed the password', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 2 });
      await service.revokeAllUserTokens('user-1', 'sess-me');
      expect(prismaMock.refreshToken.updateMany.mock.calls[0][0].where).toEqual({ userId: 'user-1', isRevoked: false, OR: [{ sessionId: null }, { sessionId: { not: 'sess-me' } }] });
    });

    it('does not throw when the user has no tokens', async () => {
      prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.revokeAllUserTokens('ghost-user')).resolves.toBeUndefined();
    });
  });
});
