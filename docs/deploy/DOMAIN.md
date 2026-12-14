# A domain in front of IronWatch when another nginx already owns ports 80/443

`PRODUCTION.md` describes the normal setup: IronWatch's own nginx listens on 80/443 and its
certbot container fetches the certificate. On a VPS that already runs other sites on 80/443
through the **host** nginx (apt package, `systemctl status nginx`), IronWatch stays on
8080/8443 with its self-signed certificate and the host nginx fronts it on the real domain.
That is how `ironwatch.webyne.com` was set up on the lab VPS on 2026-11-23.

## 1. DNS

One A record, no CDN proxy (Cloudflare "DNS only"), no AAAA unless the VPS has IPv6:

| Type | Name | Value | TTL |
|------|------|-------|-----|
| A | `ironwatch` | VPS public IP | 300 |

Check from anywhere: `nslookup ironwatch.webyne.com`.

## 2. Host nginx site

`/etc/nginx/sites-available/ironwatch.webyne.com` (written as HTTP only; certbot adds TLS):

```nginx
map $http_upgrade $iw_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    listen [::]:80;
    server_name ironwatch.webyne.com;
    server_tokens off;               # "Server: nginx", no version / OS

    client_max_body_size 0;          # firmware / ISO uploads
    proxy_request_buffering off;

    location / {
        proxy_pass https://127.0.0.1:8443;   # IronWatch's own nginx (self-signed, not verified)
        proxy_http_version 1.1;

        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host  $host;

        proxy_set_header Upgrade    $http_upgrade;          # socket.io, /agent/ws, KVM, console
        proxy_set_header Connection $iw_connection_upgrade;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
        proxy_buffering off;                                # SSE and downloads
    }
}
```

`X-Forwarded-For` is set to `$remote_addr` on purpose: the client cannot smuggle its own
header. IronWatch's nginx trusts it from the host (`set_real_ip_from 127.0.0.1` and the
Docker range in `nginx/nginx.conf`), so its rate limits and "server itself only" rules
(`/api/v1/health/ready`) see the real client, and it passes exactly that address on to the
backend (trusted IPs, backend rate limits, audit log). Do not send `$proxy_add_x_forwarded_for`
here: the client could then put any address in front.

Security headers (X-Frame-Options, HSTS, ...) are set once, by IronWatch's nginx; do not add
them in this block too.

Enable and get the certificate (as root):

```bash
ln -sf /etc/nginx/sites-available/ironwatch.webyne.com /etc/nginx/sites-enabled/ironwatch.webyne.com
nginx -t && systemctl reload nginx
certbot --nginx -d ironwatch.webyne.com --redirect -n
nginx -t && systemctl reload nginx
```

certbot rewrites the file: TLS listeners with `/etc/letsencrypt/live/ironwatch.webyne.com/`
and an HTTP→HTTPS redirect. Renewal is the host's `certbot.timer`; nothing in IronWatch
takes part.

## 3. IronWatch `.env`

Only one value changes, then `docker compose up -d backend`:

| Variable | Value | Why |
|----------|-------|-----|
| `FRONTEND_URL` | `https://ironwatch.webyne.com` | Becomes `APP_URL` (invite links, push links, portal links, the TLS checklist item) and `CORS_ORIGIN`. One URL only, no comma list, because `APP_URL` must be a single address. |

These stay on the IP on purpose (plus the two console values from section 5):

| Variable | Stays | Why |
|----------|-------|-----|
| `BACKEND_PUBLIC_URL` | `https://<ip>:8443` | BMCs fetch firmware images and virtual-media ISOs from here; most BMCs have no DNS. |
| `DOMAIN`, `TLS_*` | IP | IronWatch's own nginx and its self-signed certificate are internal now. |
| `HSTS_MAX_AGE` | `31536000` | Raise it only after section 5: HSTS applies per host name (all ports) and `includeSubDomains` covers `console.ironwatch.webyne.com`, so every name a browser reaches must have a trusted certificate first. The backend sends the same header through helmet anyway. |
| DC agent `IRONWATCH_URL` | `https://127.0.0.1:8443` | Same host; nothing to change. For agents elsewhere use the domain. |

The old `https://<ip>:8443` keeps working (IronWatch's nginx is `default_server`).

## 4. Checks after the switch

```bash
echo | openssl s_client -connect ironwatch.webyne.com:443 -servername ironwatch.webyne.com 2>/dev/null | openssl x509 -noout -issuer -enddate
curl -sI http://ironwatch.webyne.com/ | head -1                                  # 301 to https
curl -s https://ironwatch.webyne.com/api/v1/health
curl -s "https://ironwatch.webyne.com/socket.io/?EIO=4&transport=polling" | head -c 40   # 0{"sid":...
```

Then in the browser: login, a server page (live sensors come over socket.io), a KVM session
(WebSocket), and Settings → Health checklist (TLS item green).

## 5. Console on its own name (done 2026-11-24)

BMC web consoles (iLO, iDRAC, ...) used to open on `https://<host>:9443` with the self-signed
certificate. They now open on `https://console.ironwatch.webyne.com`, fronted by the same host nginx.

1. DNS: `A console.ironwatch 163.227.190.66`, DNS only (grey cloud). In Cloudflare the Name
   field is `console.ironwatch`, the zone is appended. Note the zone has a proxied `*.webyne.com`
   wildcard, so a wrong or missing name still answers with Cloudflare IPs; check with
   `dig +short console.ironwatch.webyne.com @tony.ns.cloudflare.com` and expect the VPS IP.
2. Second host nginx site, `/etc/nginx/sites-available/console.ironwatch.webyne.com`: a copy of
   the block in section 2 with `server_name console.ironwatch.webyne.com`, its own map name
   (`$iwc_connection_upgrade`) and `proxy_pass https://127.0.0.1:9443;`. Enable, `nginx -t`,
   reload, then `certbot --nginx -d console.ironwatch.webyne.com --redirect -n`
   (certificate until 2027-02-22, renewed by the host certbot timer).
3. `.env`, then `docker compose up -d backend nginx`:

| Variable | Value | Why |
|----------|-------|-----|
| `BMC_CONSOLE_PUBLIC_URL` | `https://console.ironwatch.webyne.com` | `consoleBaseUrl()` builds console links from it instead of `<host>:BMC_CONSOLE_PUBLIC_PORT`. |
| `HSTS_MAX_AGE` | `31536000` | Both names now have Let's Encrypt certificates. |

Checks:

```bash
echo | openssl s_client -connect console.ironwatch.webyne.com:443 -servername console.ironwatch.webyne.com 2>/dev/null | openssl x509 -noout -issuer -enddate
curl -sI http://console.ironwatch.webyne.com/ | head -1      # 301 to https
curl -sI https://console.ironwatch.webyne.com/ | head -1     # 401 from the console proxy (no ticket) is right
```

Then open a BMC web console from a server page: the address bar shows
`console.ironwatch.webyne.com` with a padlock. The old `https://<ip>:9443` answers too until
`BMC_CONSOLE_BIND=127.0.0.1` is set in `.env` (then `docker compose up -d nginx`): the host nginx reaches
the console on 127.0.0.1 only, so 9443 need not be public (IW-AUD-034).
A browser that visited the name before the certificate was issued may have cached the
mismatch; a reload fixes it.
