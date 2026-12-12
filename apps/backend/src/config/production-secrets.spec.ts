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
