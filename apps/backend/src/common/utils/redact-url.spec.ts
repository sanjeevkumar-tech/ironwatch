import { redactUrl } from './redact-url';

describe('redactUrl (IW-AUD-026)', () => {
  it.each([
    ['/api/v1/invites/3f9a0c1d2e/accept', '/api/v1/invites/[redacted]/accept'],
    ['/api/v1/invites/3f9a0c1d2e', '/api/v1/invites/[redacted]'],
    ['/api/v1/public/console/Zx9_abc-12/connect', '/api/v1/public/console/[redacted]/connect'],
    ['/kvm/ws?sessionId=abc&token=s3cret', '/kvm/ws?sessionId=[redacted]&token=[redacted]'],
    ['/__ironwatch/start?ticket=t1', '/__ironwatch/start?ticket=[redacted]'],
    ['/api/v1/auth/sso?code=xyz&state=1', '/api/v1/auth/sso?code=[redacted]&state=1'],
    ['/api/v1/assets?page=2&search=gpu', '/api/v1/assets?page=2&search=gpu'],
    ['/api/v1/assets/cmwad6njln7tnlg07eef38b1e/inventory', '/api/v1/assets/cmwad6njln7tnlg07eef38b1e/inventory'],
    ['/api/v1/x?Token=a', '/api/v1/x?Token=[redacted]'],
  ])('%s', (input, expected) => {
    expect(redactUrl(input)).toBe(expected);
  });
});
