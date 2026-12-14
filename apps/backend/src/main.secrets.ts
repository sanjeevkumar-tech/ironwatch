/** Passwords printed in the docs and .env.example: never accepted for the first admin in production. */
export const KNOWN_DEFAULT_PASSWORDS = ['Admin@NexusBMC2024!', 'admin', 'changeme', 'password'];

/** Modes in which the built-in development secrets may be used; any other mode, also none, is checked. */
const RELAXED_MODES = new Set(['development', 'test']);

/**
 * Refuse to start on missing, default or short secrets instead of running insecurely. This used to apply
 * only with NODE_ENV=production, so a server started without NODE_ENV ran on the code's fallbacks (an
 * all-zero ENCRYPTION_KEY, fixed JWT secrets). Now only development and test may, with a warning (IW-AUD-055).
 */
export function assertProductionSecrets() {
  if (RELAXED_MODES.has(process.env.NODE_ENV ?? '')) {
    const fallbacks = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ENCRYPTION_KEY'].filter((n) => !process.env[n] || /^0+$/.test(process.env[n] ?? ''));
    if (fallbacks.length) console.warn(`[startup] ${process.env.NODE_ENV} mode: built-in development values for ${fallbacks.join(', ')}. Never use them on a server.`);
    return;
  }
  const problems: string[] = [];
  const weak = (name: string, min: number) => {
    const v = process.env[name] ?? '';
    if (v.length < min || /change|CHANGE_ME|secret|nexusbmc/i.test(v)) problems.push(`${name} must be a random value of at least ${min} characters`);
  };
  weak('JWT_SECRET', 32);
  weak('JWT_REFRESH_SECRET', 32);
  if (process.env.JWT_SECRET && process.env.JWT_SECRET === process.env.JWT_REFRESH_SECRET) problems.push('JWT_SECRET and JWT_REFRESH_SECRET must differ');
  if (!/^[0-9a-f]{64}$/i.test(process.env.ENCRYPTION_KEY ?? '') || /^0+$/.test(process.env.ENCRYPTION_KEY ?? '')) {
    problems.push('ENCRYPTION_KEY must be 64 hex characters (openssl rand -hex 32)');
  }
  // The first super admin is created with ADMIN_PASSWORD: never the value printed in .env.example (IW-AUD-013)
  const adminPassword = process.env.ADMIN_PASSWORD ?? '';
  if (adminPassword && (adminPassword.length < 12 || KNOWN_DEFAULT_PASSWORDS.includes(adminPassword))) {
    problems.push('ADMIN_PASSWORD must not be a documented default and needs at least 12 characters (openssl rand -base64 18)');
  }
  if (problems.length) {
    console.error(`[startup] Refusing to start (NODE_ENV=${process.env.NODE_ENV || 'unset'}):\n  - ${problems.join('\n  - ')}`);
    process.exit(1);
  }
}
