/** IW-AUD-013: production refuses the documented default admin password and short ones. */
describe('startup check of ADMIN_PASSWORD', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
    jest.resetModules();
  });

  const start = async (adminPassword: string) => {
    process.env = {
      ...env,
      NODE_ENV: 'production',
      JWT_SECRET: 'a'.repeat(40) + 'x1',
      JWT_REFRESH_SECRET: 'b'.repeat(40) + 'y2',
      ENCRYPTION_KEY: '1f'.repeat(32),
      ADMIN_PASSWORD: adminPassword,
    };
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { assertProductionSecrets } = await import('../main.secrets');
    let refused = false;
    try {
      assertProductionSecrets();
    } catch {
      refused = true;
    }
    return { refused, exit };
  };

  it('refuses the documented default and short values', async () => {
    expect((await start('Admin@NexusBMC2024!')).refused).toBe(true);
    expect((await start('short1!')).refused).toBe(true);
  });

  it('starts with a random admin password', async () => {
    expect((await start('Vq3kL9pZr2Xw8sTn4bYc6mHd')).refused).toBe(false);
  });
});

describe('startup check outside development (IW-AUD-055)', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
    jest.resetModules();
  });

  const start = async (nodeEnv: string | undefined, secrets: Record<string, string | undefined>) => {
    process.env = { ...env, ...secrets };
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { assertProductionSecrets } = await import('../main.secrets');
    try {
      assertProductionSecrets();
      return { refused: false, warn };
    } catch {
      return { refused: true, warn };
    }
  };
  const none = { JWT_SECRET: undefined, JWT_REFRESH_SECRET: undefined, ENCRYPTION_KEY: undefined, ADMIN_PASSWORD: undefined };

  it('refuses the code fallbacks when NODE_ENV is not set, or set to anything else', async () => {
    expect((await start(undefined, none)).refused).toBe(true);
    expect((await start('staging', none)).refused).toBe(true);
    expect((await start('staging', { ...none, JWT_SECRET: 'a'.repeat(40) + 'x1', JWT_REFRESH_SECRET: 'b'.repeat(40) + 'y2', ENCRYPTION_KEY: '0'.repeat(64) })).refused).toBe(true);
  });

  it('lets development run on them, with a warning', async () => {
    const r = await start('development', none);
    expect(r.refused).toBe(false);
    expect(r.warn).toHaveBeenCalledWith(expect.stringContaining('JWT_SECRET, JWT_REFRESH_SECRET, ENCRYPTION_KEY'));
  });
});
