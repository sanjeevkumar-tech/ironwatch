# Environment variables (production)

All production settings live in `infrastructure/docker/.env`, created from
`infrastructure/docker/.env.docker` by `scripts/deploy/deploy.sh`. Keep it mode 600 and never
commit it (it is git-ignored). After changing a value: `docker compose up -d` (recreates only the
affected containers). `NEXT_PUBLIC_*` values are baked into the frontend at build time, so changing
those needs `docker compose build frontend`.

## Required

| Variable | Example | Notes |
|---|---|---|
| `DOMAIN` | `ironwatch.example.com` | Main site. DNS A record → VPS. |
| `API_DOMAIN` | `api.ironwatch.example.com` | Optional API subdomain; must have DNS too if set. |
| `FRONTEND_URL` | `https://ironwatch.example.com` | CORS origin and `APP_URL` for links (invites, push, portal). One URL. Behind a shared host nginx see [DOMAIN.md](DOMAIN.md). |
| `BACKEND_PUBLIC_URL` | `https://ironwatch.example.com` | Where BMCs download ISOs/firmware. |
| `DB_PASSWORD` | 48 hex chars | `openssl rand -hex 24` |
| `DB_APP_USER` / `DB_APP_PASSWORD` | `ironwatch_app` / 48 hex chars | The role the API connects as: read and write rows only (no CREATE, ALTER, DROP, extensions or `COPY ... PROGRAM`). The backend creates it and its grants at start. Set both or neither; without them the API uses `DB_USER`. |
| `REDIS_PASSWORD` | 48 hex chars | `openssl rand -hex 24`. Written into a redis config file inside the container, not onto its command line, so keep it to letters and digits. |
| `APP_URL` / `PUBLIC_APP_URL` | `https://ironwatch.example.com` | The address links handed out by IronWatch point to (console, shared console, portal sign-in). `PUBLIC_APP_URL` wins when set; the request's Host header is used only when neither is set (development). |
| `JWT_SECRET` | 96 hex chars | `openssl rand -hex 48`. ≥ 32 chars or the backend refuses to start. |
| `JWT_REFRESH_SECRET` | 96 hex chars | Different from `JWT_SECRET`. |
| `ENCRYPTION_KEY` | 64 hex chars | `openssl rand -hex 32`. Encrypts stored BMC passwords and alert tokens. **Back it up; changing it makes saved credentials unreadable.** |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | | First admin, created only on an empty database. |
| `LETSENCRYPT_EMAIL` | `ops@example.com` | Expiry notices from Let's Encrypt. |

## HTTPS

| Variable | Default | Notes |
|---|---|---|
| `COMPOSE_PROFILES` | `letsencrypt` | Starts the certbot service. Empty = keep the self-signed certificate. |
| `HSTS_MAX_AGE` | `0` | Set `31536000` once every name browsers reach (app and BMC console) has a trusted certificate; see [DOMAIN.md](DOMAIN.md) section 5. |
| `BMC_CONSOLE_BIND` | `0.0.0.0` | Address the nginx container publishes the BMC console port on. `127.0.0.1` when a console name in front (host nginx) reaches it locally; Docker publishes past ufw, so `0.0.0.0` makes 9443 public. |
| `BMC_CONSOLE_PUBLIC_URL` | empty | Public address of the BMC web console listener when it has its own name (`https://console.ironwatch.webyne.com`). Empty = `<request host>:BMC_CONSOLE_PORT` (9443). |
| `TLS_COMMON_NAME`, `TLS_SAN` | from `DOMAIN` | Names in the temporary self-signed certificate. |
| `LETSENCRYPT_STAGING` | empty | `1` to test against the Let's Encrypt staging CA (no rate limits, untrusted cert). |
| `HTTPS_REDIRECT_SUFFIX` | empty | Only for non-standard ports, e.g. `:8443`. |

## Ports and network

| Variable | Default | Notes |
|---|---|---|
| `HTTP_PORT` / `HTTPS_PORT` | `80` / `443` | Published by nginx on all interfaces. |
| `BACKEND_PORT` / `BACKEND_BIND` | `4000` / `127.0.0.1` | Backend direct port, localhost only. `0.0.0.0` only if LAN BMCs must download media; firewall it then. |
| `DB_PORT`, `REDIS_PORT` | `5432`, `6379` | Bound to `127.0.0.1` (for SSH tunnels / pg tools). |
| `DOCKER_SUBNET` | `172.20.0.0/16` | Change if it overlaps a BMC or office network. |

## Behaviour

| Variable | Default | Notes |
|---|---|---|
| `PRIVATE_BMC_REQUIRES_AGENT` | `true` | Private BMC addresses (10.x, 172.16-31.x, 192.168.x, 100.64.x) are reached only through DC agents: no direct connection, probe or discovery scan from the VPS. Set `false` only when IronWatch itself runs inside the BMC network or behind a separately secured VPN. |
| `MONITORING_INTERVAL_SECONDS` | `300` | How often every server's BMC is polled. |
| `METRICS_RETENTION_DAYS` | `30` | Sensor history kept. |
| `AUDIT_RETENTION_DAYS` | `365` | Audit log rows kept; at least 90, `0` keeps them for ever. Pruned nightly through the database function `prune_audit_logs`; with `DB_APP_USER` set, the API's role cannot change or delete audit rows otherwise. Older rows exist afterwards only in backups (`BACKUP_KEEP_DAYS`), so export first if you must keep them longer. |
| `SESSION_RETENTION_DAYS` | `30` | Ended or expired sign-in sessions are deleted after this many days (at least 30: the Security page treats an address with a session in the last 30 days as known). |
| `EVENT_LOG_RETENTION_DAYS` | `180` | Server event history kept; at least 30, `0` keeps it for ever. Status changes, which the monthly uptime report reads, are kept at least 400 days, and each server's newest one always. |
| `SECURITY_EVENT_RETENTION_DAYS` | `180` | Security events (failed sign-ins, BMC logins, scans) kept, counted from when IronWatch stored them; at least 30, `0` keeps them for ever. |
| `METRICS_TOKEN` | empty | Prometheus endpoint `/api/v1/metrics` (only inside the Docker network; nginx returns 404 for it). Empty: off in production. Set a long random value and send it as `Authorization: Bearer <token>` from the scraper. |
| `REDFISH_VERIFY_SSL` | `false` | Most BMCs use self-signed certificates. |
| `SECURITY_AUTO_BLOCK` | `true` | Block attacking IPs automatically. |
| `SECURITY_ALLOWLIST` | empty | Office/VPN IPs or CIDRs never blocked. **Add your own IP.** |
| `SECURITY_IP_LOOKUP` | `true` | Owner/country lookup via rdap.org, a third-party service: it receives the public IP addresses shown on the Security page (attackers, but also the addresses your own team signs in from) and nothing else. Answers are cached. Mention it in your privacy notice, or set `false` to keep the addresses in-house (reverse DNS still works). |
| `BACKUP_INTERVAL_HOURS` / `BACKUP_KEEP_DAYS` | `24` / `14` | Database dumps in `infrastructure/docker/backups`. |
| `TZ` | `Asia/Kolkata` | Time zone for backup names and alert times. |
| `LOG_LEVEL` | `info` | `debug` only while troubleshooting. |

## Email alerts (optional)

| Variable | Example | Notes |
|---|---|---|
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | `smtp.gmail.com` / `587` / `false` | `SMTP_SECURE=true` for port 465 (TLS from the start). |
| `SMTP_REQUIRE_TLS` | `true` | On 587/25 the server must offer STARTTLS, or no mail (and no password) is sent. `false` only for a lab relay. |
| `SMTP_USER` | `alerts@yourcompany.com` | |
| `SMTP_PASSWORD` | Gmail **App Password** | Not the normal account password. |
| `SMTP_FROM_EMAIL` | empty | Empty = send as `SMTP_USER`. |

## Directory sign-in (LDAP, outside Docker)

| Variable | Default | Notes |
|---|---|---|
| `LDAP_URL` | `ldap://localhost:389` | `ldaps://host:636` for TLS from the start. |
| `LDAP_TLS` | `false` | `true`: StartTLS on an `ldap://` URL before any password is sent. |
| `LDAP_ALLOW_PLAINTEXT` | `false` | Plain `ldap://` without `LDAP_TLS` is refused (passwords in clear). `true` only for a lab directory. |

A directory with a private CA: give the backend `NODE_EXTRA_CA_CERTS=/path/ca.pem`; certificates are always checked.

Telegram, WhatsApp, Slack and webhook channels need no environment variables; they are set up
under **Alerts → Channels** and their tokens are stored encrypted in the database.

## Push notifications to the Android app (optional)

| Variable | Meaning |
|---|---|
| `FCM_SERVICE_ACCOUNT_B64` | A Firebase service-account JSON (role *Firebase Cloud Messaging API Admin*), base64-encoded. Empty = push to phones is off; browsers (Web Push) are unaffected. |
| `FCM_SERVICE_ACCOUNT` | Alternative: the path of that JSON file inside the backend container. |

The app side needs the same Firebase project's `google-services.json` at build time (`~/ironwatch-android/` on the
build server). Step by step: [MOBILE-PUSH.md](../MOBILE-PUSH.md).
