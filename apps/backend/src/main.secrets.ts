/** Passwords printed in the docs and .env.example: never accepted for the first admin in production. */
export const KNOWN_DEFAULT_PASSWORDS = ['Admin@NexusBMC2024!', 'admin', 'changeme', 'password'];

/** In production, refuse to start on missing, default or short secrets instead of running insecurely. */
export function assertProductionSecrets() {
  if (process.env.NODE_ENV !== 'production') return;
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
    console.error(`[startup] Refusing to start in production:\n  - ${problems.join('\n  - ')}`);
    process.exit(1);
  }
}
