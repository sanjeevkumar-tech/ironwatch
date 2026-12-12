/**
 * A request URL fit for a log line: one-time and bearer tokens are replaced by "[redacted]"
 * (IW-AUD-026). Covers the invite / password-reset links (/invites/:token), customer console shares
 * (/public/console/:token), and query parameters such as token, ticket, sessionId, code or key.
 */
const SECRET_PATH = /^(\/api\/v\d+)?\/(invites|public\/console)\/[^/?#]+/i;
const SECRET_PARAM = /^(token|access_token|refresh_token|ticket|session_?id|code|key|api_?key|secret|password|sig|signature)$/i;

export function redactUrl(url: string): string {
  if (!url) return url;
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  const query = q < 0 ? '' : url.slice(q + 1);
  const safePath = path.replace(SECRET_PATH, (m, api: string | undefined, kind: string) => `${api ?? ''}/${kind}/[redacted]`);
  if (!query) return safePath;
  const safeQuery = query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const name = eq < 0 ? pair : pair.slice(0, eq);
      let decoded = name;
      try {
        decoded = decodeURIComponent(name);
      } catch {
        /* keep as is */
      }
      return eq >= 0 && SECRET_PARAM.test(decoded) ? `${name}=[redacted]` : pair;
    })
    .join('&');
  return `${safePath}?${safeQuery}`;
}
