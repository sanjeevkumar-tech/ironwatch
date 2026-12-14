import { createHash } from 'crypto';
import { generateBackupCodes, hashBackupCode, matchBackupCode, openMfaSecret, sealMfaSecret } from './mfa-secret';

const KEY = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);

describe('2-step secrets and backup codes at rest (IW-AUD-045)', () => {
  it('stores the TOTP secret encrypted and reads it back', () => {
    const sealed = sealMfaSecret('JBSWY3DPEHPK3PXP', KEY);
    expect(sealed).toMatch(/^enc:v1:/);
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(openMfaSecret(sealed, KEY)).toBe('JBSWY3DPEHPK3PXP');
  });

  it('still reads a plain secret from before, and fails closed with the wrong key', () => {
    expect(openMfaSecret('JBSWY3DPEHPK3PXP', KEY)).toBe('JBSWY3DPEHPK3PXP');
    expect(openMfaSecret(sealMfaSecret('JBSWY3DPEHPK3PXP', KEY), OTHER)).toBeNull();
    expect(openMfaSecret(null, KEY)).toBeNull();
  });

  it('makes ten 50-bit backup codes without look-alike letters', () => {
    const codes = generateBackupCodes();
    expect(codes).toHaveLength(10);
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
    expect(new Set(codes).size).toBe(10);
  });

  it('keeps codes as a keyed hash: the database alone cannot test guesses', () => {
    const h = hashBackupCode('ABCDE-FGHJK', KEY);
    expect(h).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(hashBackupCode('ABCDE-FGHJK', OTHER)).not.toBe(h);
  });

  it('matches new codes however they are typed, and old 8-hex codes', () => {
    const stored = [hashBackupCode('ABCDE-FGHJK', KEY), createHash('sha256').update('1A2B3C4D').digest('hex')];
    expect(matchBackupCode('abcde fghjk', stored, KEY)).toBe(0);
    expect(matchBackupCode('ABCDEFGHJK', stored, KEY)).toBe(0);
    expect(matchBackupCode('1a2b3c4d', stored, KEY)).toBe(1);
    expect(matchBackupCode('ABCDE-FGHJM', stored, KEY)).toBe(-1);
    expect(matchBackupCode('ABCDE-FGHJK', stored, OTHER)).toBe(-1);
  });
});
