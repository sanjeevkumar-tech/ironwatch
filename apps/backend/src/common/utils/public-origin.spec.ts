import { publicOrigin } from './public-origin';

describe('publicOrigin (IW-AUD-052)', () => {
  const env = { ...process.env };
  afterEach(() => (process.env = { ...env }));
  const req = (headers: Record<string, string>) => ({ headers, protocol: 'http' }) as never;
  const forged = req({ host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' });

  it('uses the configured address, whatever the request claims', () => {
    process.env.PUBLIC_APP_URL = 'https://ironwatch.webyne.com/';
    expect(publicOrigin(forged)).toBe('https://ironwatch.webyne.com');
    delete process.env.PUBLIC_APP_URL;
    process.env.APP_URL = 'https://ironwatch.webyne.com';
    expect(publicOrigin(forged)).toBe('https://ironwatch.webyne.com');
  });

  it('ignores a configured value that is not a URL', () => {
    process.env.PUBLIC_APP_URL = 'ironwatch.webyne.com';
    process.env.APP_URL = 'https://app.example';
    expect(publicOrigin(forged)).toBe('https://app.example');
  });

  it('falls back to the request only when nothing is configured (development)', () => {
    delete process.env.PUBLIC_APP_URL;
    delete process.env.APP_URL;
    expect(publicOrigin(req({ host: 'localhost:3000' }))).toBe('http://localhost:3000');
  });
});
