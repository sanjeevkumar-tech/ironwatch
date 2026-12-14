import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from 'ldapts';
import { isIP } from 'net';
import type { ConnectionOptions } from 'tls';

/** RFC 4515 escaping, so a username cannot change the search filter (e.g. "*" or ")(uid=*"). */
export const escapeFilter = (v: string) => v.replace(/[\\*()\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));

const createClient = (opts: { url: string }) => new Client({ ...opts, timeout: 10000, connectTimeout: 10000 });

export type LdapTransport = 'ldaps' | 'starttls' | 'plain' | 'refused';

/**
 * How passwords reach the directory (IW-AUD-062): ldaps:// is TLS from the start, ldap:// with
 * LDAP_TLS=true upgrades with StartTLS before any bind. Plain ldap:// is refused unless
 * LDAP_ALLOW_PLAINTEXT=true (a lab), because bind and user passwords would cross the network in clear.
 */
export function ldapTransport(url: string, tls: boolean, allowPlaintext: boolean): LdapTransport {
  if (/^ldaps:\/\//i.test(url)) return 'ldaps';
  if (tls) return 'starttls';
  return allowPlaintext ? 'plain' : 'refused';
}

/** TLS options that check the certificate against the host in the URL (not "localhost"). */
export function ldapTlsOptions(url: string): ConnectionOptions {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    // an unparsable URL fails when connecting
  }
  return { host, ...(host && !isIP(host) && { servername: host }), minVersion: 'TLSv1.2' };
}

export interface LdapUser {
  dn: string;
  uid: string;
  cn: string;
  sn?: string;
  givenName?: string;
  mail: string;
  memberOf?: string[];
}

@Injectable()
export class LdapService {
  private readonly logger = new Logger(LdapService.name);

  constructor(private configService: ConfigService) {}

  get isEnabled(): boolean {
    return this.configService.get<boolean>('ldap.enabled', false);
  }

  async authenticate(username: string, password: string): Promise<LdapUser> {
    if (!this.isEnabled) {
      throw new UnauthorizedException('LDAP authentication is not enabled');
    }
    // An empty password is an "unauthenticated bind" that many directories accept: never allow it
    if (!password) throw new UnauthorizedException('Invalid LDAP credentials');
    // "DOMAIN\user" → "user"
    username = username.includes('\\') ? username.split('\\').pop()!.trim() : username.trim();
    if (!username || username.length > 128) throw new UnauthorizedException('Invalid LDAP credentials');

    const url = this.configService.get<string>('ldap.url') ?? '';
    const transport = ldapTransport(url, this.configService.get<boolean>('ldap.tls', false), this.configService.get<boolean>('ldap.allowPlaintext', false));
    if (transport === 'refused') {
      this.logger.error('LDAP sign-in refused: LDAP_URL is plain ldap:// without LDAP_TLS=true, so passwords would cross the network in clear. Use ldaps:// or set LDAP_TLS=true (StartTLS).');
      throw new UnauthorizedException('LDAP authentication failed');
    }
    const secure = async (c: Client) => {
      if (transport === 'starttls') await c.startTLS(ldapTlsOptions(url));
    };
    const bindDn = this.configService.get<string>('ldap.bindDn');
    const bindPassword = this.configService.get<string>('ldap.bindPassword');
    const userSearchBase = this.configService.get<string>('ldap.userSearchBase');
    const userSearchFilter = this.configService
      .get<string>('ldap.userSearchFilter', '(uid={{username}})')
      .split('{{username}}').join(escapeFilter(username));

    const client = createClient({ url });

    try {
      // Bind with service account (after StartTLS, when the URL is ldap://)
      await secure(client);
      await client.bind(bindDn!, bindPassword!);

      // Search for user
      const { searchEntries } = await client.search(userSearchBase!, {
        scope: 'sub',
        filter: userSearchFilter,
        attributes: ['dn', 'uid', 'cn', 'sn', 'givenName', 'mail', 'memberOf'],
      });

      // Exactly one entry: an ambiguous match must never pick "the first" account
      if (searchEntries.length !== 1) {
        throw new UnauthorizedException('Invalid LDAP credentials');
      }

      const userEntry = searchEntries[0];
      const userDn = userEntry.dn;

      // Unbind service account
      await client.unbind();

      // Bind with user credentials to verify password
      const userClient = createClient({ url });
      try {
        await secure(userClient);
        await userClient.bind(userDn, password);
        await userClient.unbind();
      } catch {
        throw new UnauthorizedException('Invalid LDAP credentials');
      }

      return {
        dn: userDn,
        uid: (userEntry.uid as string) || username,
        cn: userEntry.cn as string,
        sn: userEntry.sn as string | undefined,
        givenName: userEntry.givenName as string | undefined,
        mail: (userEntry.mail as string) || `${username}@ldap`,
        memberOf: Array.isArray(userEntry.memberOf)
          ? (userEntry.memberOf as string[])
          : userEntry.memberOf
            ? [userEntry.memberOf as string]
            : [],
      };
    } catch (error) {
      this.logger.error(`LDAP authentication failed for ${username}:`, error);
      if (error instanceof UnauthorizedException) throw error;
      throw new UnauthorizedException('LDAP authentication failed');
    } finally {
      try {
        await client.unbind();
      } catch {
        // Ignore unbind errors
      }
    }
  }
}
