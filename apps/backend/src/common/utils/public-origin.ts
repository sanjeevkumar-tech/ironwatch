import type { Request } from 'express';

/**
 * Public address of the web app, for links IronWatch hands out (console, shared console, portal SSO).
 * Taken from configuration, PUBLIC_APP_URL or else APP_URL, never from what the request claims: the
 * Host and X-Forwarded-Host headers come from the client, so a crafted request could otherwise get a
 * link pointing to another site (IW-AUD-052). The request is used only when neither is set (development).
 */
export function publicOrigin(req: Pick<Request, 'headers' | 'protocol'>): string {
  for (const v of [process.env.PUBLIC_APP_URL, process.env.APP_URL]) {
    const configured = v?.trim().replace(/\/+$/, '');
    if (configured && /^https?:\/\/[^/]+/i.test(configured)) return configured;
  }
  const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0].trim() || req.headers.host || 'localhost';
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0].trim() || req.protocol || 'https';
  return `${proto}://${host}`;
}
