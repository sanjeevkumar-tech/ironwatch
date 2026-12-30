# Docker guide

Everything runs from `infrastructure/docker/docker-compose.yml` (project name `nexusbmc`).
Run commands from `infrastructure/docker/` on the server. Docker Compose is the only supported way to
run IronWatch: the old Kubernetes manifests and Helm chart were never kept in step and were removed.
`docker-compose.dev.yml` (developer laptop) and `docker-compose.monitoring.yml` (optional Prometheus and
Grafana) bind to 127.0.0.1 only; never start the dev file on a server.

## Services

| Service | Image | Health check | Data |
|---|---|---|---|
| `postgres` | `postgres:16-alpine` | `pg_isready` | volume `postgres_data` |
| `redis` | `redis:7-alpine` (password, AOF on, no eviction) | `redis-cli ping` | volume `redis_data` |
| `backend` | built from `apps/backend/Dockerfile` | `GET /api/v1/health/ready` (DB, Redis, workers, WebSocket) | volumes `uploads_data`, `logs_data` |
| `frontend` | built from `apps/frontend/Dockerfile` (Next.js standalone) | `GET /api/health` | none |
| `nginx` | `nginx:1.27-alpine` | `/health` + `nginx -t` | volume `nginx_logs`, `./nginx/certs` |
| `db-backup` | `postgres:16-alpine` | | `./backups` |
| `certs` | one-shot: creates a self-signed certificate if none exists | | `./nginx/certs` |
| `certbot` | profile `letsencrypt`: Let's Encrypt issue + renewal | | volumes `certbot_conf`, `certbot_www` |

Background jobs (monitoring, discovery, firmware queues) are Bull workers inside the backend
container; `/api/v1/health/ready` reports each queue's worker count and job counts.

All long-running services: `restart: unless-stopped`, json-file logs capped at 5 × 20 MB.

## Everyday commands

```bash
docker compose ps                          # status and health
docker compose logs -f backend             # follow logs (also: frontend, nginx, certbot, db-backup)
docker compose restart backend             # restart one service
docker compose up -d                       # apply .env changes
docker compose build && docker compose up -d   # rebuild after code changes (or scripts/deploy/deploy.sh)
docker compose exec backend sh             # shell in the backend container
docker compose exec postgres psql -U nexusbmc nexusbmc   # SQL shell
docker compose down                        # stop (data stays in volumes)
```

Never run `docker compose down -v` or `docker volume rm` on production: that deletes the database.

## nginx configuration

| File | Purpose |
|---|---|
| `nginx/nginx.conf` | Global settings, rate-limit zones, upstreams |
| `nginx/templates/nexusbmc.conf.template` | Server blocks for `DOMAIN` and `API_DOMAIN`; rendered at start-up into `/etc/nginx/sites/` |
| `nginx/snippets/backend-locations.conf` | `/api/`, `/socket.io/`, `/kvm/ws`, `/agent/ws` |
| `nginx/snippets/site-locations.conf` | Main site: backend routes + `/uploads/` + Next.js |
| `nginx/snippets/security-headers.conf` | Security headers and HSTS |
| `nginx/snippets/tls.conf` | TLS protocols and ciphers |

Test a change: `docker compose exec nginx nginx -t && docker compose exec nginx nginx -s reload`.

## Images

`docker compose build` builds `nexusbmc-backend:latest` and `nexusbmc-frontend:latest` from the
repository root. Both run as non-root users. The backend image includes `ipmitool` (IPMI over LAN),
`iputils` (ping for discovery) and `curl` (health check).

Free disk space from old images after updates: `docker image prune -f && docker builder prune -f --filter until=168h`.
