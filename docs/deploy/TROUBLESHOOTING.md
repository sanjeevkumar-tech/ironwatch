# Troubleshooting

Start with the health report on the server:

```bash
cd /opt/ironwatch && bash scripts/deploy/check.sh
cd infrastructure/docker && docker compose ps && docker compose logs --tail=100 backend
```

| Symptom | Cause and fix |
|---|---|
| Backend exits at start with *Refusing to start in production* | A secret in `.env` is missing, default or too short. The message names it. Generate with `openssl rand -hex 32`. |
| Backend restarts with *P1001 Can't reach database server* | PostgreSQL is not healthy yet or `DB_PASSWORD` changed after the first start (the volume keeps the old password). `docker compose logs postgres`. |
| Backend log: *migrate deploy … failed* | Read the Prisma error above it. Never delete the volume; fix the migration or restore a backup ([DATABASE.md](DATABASE.md)). |
| `/api/v1/health/ready` shows a queue with *no worker* | The backend's job processors did not start; `docker compose restart backend` and check its log. |
| Browser shows a certificate warning | Let's Encrypt has not succeeded yet. `docker compose logs certbot`. Needs DNS for `DOMAIN` (and `API_DOMAIN`) pointing at the VPS and port 80 open. To test without rate limits set `LETSENCRYPT_STAGING=1`. |
| Certbot: *too many certificates already issued* | Let's Encrypt rate limit (5 per week per name set). Wait, or test with staging. |
| Login page: *Cannot reach the Webyne IronWatch server* | nginx up but backend not: `docker compose ps backend`. |
| Login works, then you are logged out on every reload | `FRONTEND_URL` does not match the address in the browser, or HTTPS is terminated somewhere else without `X-Forwarded-Proto`. |
| Live updates do not arrive (status changes only after reload) | WebSocket blocked. A proxy/CDN in front must allow WebSockets on `/socket.io/`. Readiness shows `websocket.clients`. |
| HTTP 429 *Too Many Requests* | nginx rate limit. Scripts should slow down; your IP may also be auto-blocked: **Security → Blocked IPs**, and add it to `SECURITY_ALLOWLIST`. |
| *Your IP address is blocked by IronWatch security* for the whole office, sign-in page included | Unblock it from the server (below), then add the office range under **Security → Trusted IPs** or to `SECURITY_ALLOWLIST`. An address someone is signed in from is never blocked automatically, but one nobody is using at that moment can be. |
| Server stays *Offline* | Direct BMC: VPS cannot reach it on 443 (test with `curl`, see [BMC.md](BMC.md)). Private BMC: no DC agent selected, or agent offline. |
| *No Redfish credentials found for asset* | Add a REDFISH credential under the server's **Credentials** tab. |
| IPMI page: *ipmitool not found* | Only outside Docker; the backend image includes ipmitool. |
| Disk full | `docker system df`; prune old images (`docker image prune -f`); backups in `infrastructure/docker/backups`; lower `METRICS_RETENTION_DAYS`. |
| After a VPS reboot the site is down | `systemctl status docker` (must be enabled), then `docker compose ps`. Containers restart unless they were stopped by hand. |

## Useful commands

```bash
docker compose exec backend sh -c 'curl -s localhost:4000/api/v1/health/ready'   # readiness JSON
docker compose exec backend npx prisma migrate status                          # migrations
docker compose exec redis redis-cli info memory | head     # the password comes from REDISCLI_AUTH in the container
docker compose exec nginx nginx -t                                               # nginx config
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT ip, origin, \"expiresAt\" FROM blocked_ips"'   # blocked addresses
docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'     # break-glass unblock (takes effect within 30 s)
DELETE FROM blocked_ips WHERE ip = '203.0.113.5';
SQL
echo | openssl s_client -connect localhost:443 -servername "$DOMAIN" 2>/dev/null | openssl x509 -noout -issuer -dates
```
