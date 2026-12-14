import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { EncryptionUtil } from './encryption.util';

/**
 * 2-step sign-in secrets and backup codes at rest (IW-AUD-045).
 *
 * The TOTP secret is stored encrypted with ENCRYPTION_KEY (AES-256-GCM), marked "enc:v1:" so a stored
 * value says how it was written: plain secrets from before keep working until the startup pass
 * encrypts them, and a later key or format can be told apart.
 *
 * Backup codes are 10 characters from a 32-letter alphabet (50 bits), shown as XXXXX-XXXXX, and kept
 * as an HMAC keyed with ENCRYPTION_KEY ("h1:..."): a copied database alone does not let anyone test
 * guesses. Codes from before (8 hex characters, plain SHA-256) are still accepted.
 */
const SECRET_PREFIX = 'enc:v1:';
const CODE_PREFIX = 'h1:';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letters, no 0/O or 1/I

function keyHex(): string {
  return process.env.ENCRYPTION_KEY || '0'.repeat(64);
}

export function isSealedMfaSecret(stored: string | null | undefined): boolean {
  return !!stored && stored.startsWith(SECRET_PREFIX);
}

export function sealMfaSecret(secret: string, key = keyHex()): string {
  return SECRET_PREFIX + EncryptionUtil.encrypt(secret, key);
}

/** The TOTP secret from what is stored: decrypted, or as is when it predates encryption. */
export function openMfaSecret(stored: string | null | undefined, key = keyHex()): string | null {
  if (!stored) return null;
  if (!isSealedMfaSecret(stored)) return stored;
  try {
    return EncryptionUtil.decrypt(stored.slice(SECRET_PREFIX.length), key);
  } catch {
    return null; // wrong ENCRYPTION_KEY: the code cannot be checked, sign-in fails closed
  }
}

export function generateBackupCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const bytes = randomBytes(10);
    const chars = [...bytes].map((b) => ALPHABET[b & 31]).join('');
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}

const normalize = (code: string) => code.toUpperCase().replace(/[\s-]/g, '');

export function hashBackupCode(code: string, key = keyHex()): string {
  const hmacKey = createHmac('sha256', Buffer.from(key, 'hex')).update('ironwatch-mfa-backup-v1').digest();
  return CODE_PREFIX + createHmac('sha256', hmacKey).update(normalize(code)).digest('hex');
}

/** Index of the stored code this input matches, or -1. */
export function matchBackupCode(input: string, stored: string[], key = keyHex()): number {
  const keyed = Buffer.from(hashBackupCode(input, key));
  const legacy = Buffer.from(createHash('sha256').update(normalize(input)).digest('hex'));
  return stored.findIndex((h) => {
    const want = Buffer.from(h);
    const got = h.startsWith(CODE_PREFIX) ? keyed : legacy;
    return want.length === got.length && timingSafeEqual(want, got);
  });
}
