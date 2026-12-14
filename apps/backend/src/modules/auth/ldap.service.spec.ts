import { UnauthorizedException } from '@nestjs/common';
import { escapeFilter, LdapService, ldapTlsOptions, ldapTransport } from './ldap.service';

describe('LDAP', () => {
  it('escapes search filter values', () => {
    expect(escapeFilter('alice')).toBe('alice');
    expect(escapeFilter('*')).toBe(String.raw`\2a`);
    expect(escapeFilter(')(uid=*')).toBe(String.raw`\29\28uid=\2a`);
    expect(escapeFilter(String.raw`a\b`)).toBe(String.raw`a\5cb`);
  });

  it('refuses an empty password before contacting the directory', async () => {
    const svc = new LdapService({ get: (k: string, d?: unknown) => (k === 'ldap.enabled' ? true : d) } as never);
    await expect(svc.authenticate('alice', '')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  describe('transport (IW-AUD-062)', () => {
    it('uses TLS: ldaps:// directly, ldap:// only with StartTLS, plain only when allowed for a lab', () => {
      expect(ldapTransport('ldaps://dc1.corp.example:636', false, false)).toBe('ldaps');
      expect(ldapTransport('LDAPS://dc1.corp.example', true, false)).toBe('ldaps');
      expect(ldapTransport('ldap://dc1.corp.example:389', true, false)).toBe('starttls');
      expect(ldapTransport('ldap://dc1.corp.example:389', false, false)).toBe('refused');
      expect(ldapTransport('ldap://127.0.0.1:389', false, true)).toBe('plain');
    });

    it('checks the certificate against the directory host, not localhost', () => {
      expect(ldapTlsOptions('ldap://dc1.corp.example:389')).toEqual({ host: 'dc1.corp.example', servername: 'dc1.corp.example', minVersion: 'TLSv1.2' });
      expect(ldapTlsOptions('ldap://10.1.2.3:389')).toEqual({ host: '10.1.2.3', minVersion: 'TLSv1.2' });
    });

    it('refuses to sign in over plain ldap:// before contacting the directory', async () => {
      const cfg: Record<string, unknown> = { 'ldap.enabled': true, 'ldap.url': 'ldap://dc1.corp.example:389', 'ldap.tls': false, 'ldap.allowPlaintext': false };
      const svc = new LdapService({ get: (k: string, d?: unknown) => (k in cfg ? cfg[k] : d) } as never);
      // A real directory call would fail differently (and slowly): this one fails at once
      const started = Date.now();
      await expect(svc.authenticate('alice', 'secret')).rejects.toThrow('LDAP authentication failed');
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });
});
