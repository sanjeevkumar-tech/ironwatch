import { clientIpOf, isTrustedProxy } from './ip.util';

const req = (remoteAddress: string, xff?: string) => ({ socket: { remoteAddress }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });

describe('clientIpOf (WebSocket upgrades, IW-AUD-018)', () => {
  it('uses X-Forwarded-For from our own nginx in the Docker network', () => {
    expect(clientIpOf(req('::ffff:172.22.0.2', '203.0.113.7'))).toBe('203.0.113.7');
    expect(clientIpOf(req('127.0.0.1', '198.51.100.1, 203.0.113.7'))).toBe('203.0.113.7');
  });

  it('ignores X-Forwarded-For from a direct internet client', () => {
    expect(clientIpOf(req('203.0.113.9', '10.0.0.1'))).toBe('203.0.113.9');
  });

  it('falls back to the peer when the header is missing or junk', () => {
    expect(clientIpOf(req('172.22.0.2'))).toBe('172.22.0.2');
    expect(clientIpOf(req('172.22.0.2', 'not-an-ip'))).toBe('172.22.0.2');
  });

  it('trusts the same peers as Express (loopback, uniquelocal)', () => {
    expect(['127.0.0.1', '::1', '10.1.2.3', '172.31.255.1', '192.168.1.1', 'fd00::1'].every(isTrustedProxy)).toBe(true);
    expect(['172.32.0.1', '100.64.0.1', '169.254.1.1', '8.8.8.8'].some(isTrustedProxy)).toBe(false);
  });
});
