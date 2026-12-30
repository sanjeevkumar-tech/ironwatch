import { createHash, timingSafeEqual } from 'crypto';

/**
 * Compares two secrets in constant time (IW-AUD-074). Both are hashed first, so neither the
 * content nor the length of the expected value shows in how long the comparison takes.
 */
export function safeEqual(expected: string, given: unknown): boolean {
  if (typeof given !== 'string' || !expected) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(given).digest();
  return timingSafeEqual(a, b);
}
