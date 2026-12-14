# DC Agents: private BMC networks in any data center

Your BMCs (iDRAC, iLO and others) sit on private management networks inside Yotta, CtrlS, NTT,
Iron Mountain and other data centers. They stay private. IronWatch runs on a cloud VPS and reaches
them only through a **DC agent** that dials out from inside each data center:

```
Browser ──HTTPS :443──► IronWatch VPS (nginx → NestJS → Bull workers, PostgreSQL, Redis)
                              ▲
                              │ outbound WSS :443, token-authenticated, heartbeat every 30 s
                              │ (started by the agent; the DC opens no inbound port)
                        DC agent  e.g. 10.10.1.20   ── private LAN/VLAN ──►  BMC e.g. 10.10.1.50
                                                       Redfish 443 · VNC 5900-5902 only
```

- There is **no route from the VPS to any 10.x / 172.16-31.x / 192.168.x address**.
  `PRIVATE_BMC_REQUIRES_AGENT=true` (the production default) makes IronWatch refuse direct
  connections, probes and discovery scans into private ranges; servers on those ranges must have
  a DC agent under **Reached via**.
- TLS to the BMC is end-to-end: IronWatch speaks HTTPS to the BMC *through* the agent, which only
  relays encrypted bytes.
- The agent opens TCP connections only to `ALLOW_NETWORKS` and only on `ALLOW_PORTS`
  (default `443,5900,5901,5902`). The host firewall script enforces the same at kernel level.

## Protocol and security

| Requirement | How |
|---|---|
| Agent authentication | 256-bit random token (`iwa_…`), shown once, stored only as a SHA-256 hash. First frame must be `hello` with the token within 5 s, or the socket is closed (4401). |
| Transport | WSS through nginx `/agent/ws`; the agent verifies the IronWatch certificate. A self-signed or private-CA certificate is trusted with `NODE_EXTRA_CA_CERTS=/path/ca.pem` (still checked). `AGENT_INSECURE_TLS=1` (no check) is refused unless IronWatch is on the same machine (`https://127.0.0.1:…`). |
| Token | `AGENT_TOKEN` (systemd: a root-only `EnvironmentFile`) or `AGENT_TOKEN_FILE`. Agent 1.6+ refuses `--token`: command lines are visible to every user in `ps`. |
| IPMI over LAN | Agent 1.2+ relays UDP: `open` with `udp: true` gives the agent a datagram socket to the BMC (port 623 must be in ALLOW_PORTS); each frame is one datagram each way. ipmitool on the IronWatch server talks to a local relay port. |
| ARP cache | Agent 1.3+ answers `arp` with the ARP cache of the machine it runs on (Linux `/proc/net/arp`), only for addresses inside its ALLOW_NETWORKS: which IP answers from which MAC. IronWatch asks every 5 minutes and shows it on the IP address pages ("On the network"); nothing is sent to the BMCs for it. |
| Command authentication | Commands (`open`, `probe`, `close`, `arp`) are accepted only on an authenticated agent connection and only for servers of that agent's organization that a logged-in user is allowed to operate. One live connection per agent; a second one replaces the first. |
| Command timeout | Opening a BMC connection: 10 s. Reachability probe: requested timeout + 2 s. Redfish request: 15 s. |
| Result reporting | `opened` / `error` (with the reason, e.g. *not in ALLOW_NETWORKS*) / `close` per channel, `probe-result` per probe. Users see the reason in the UI. |
| Heartbeat and disconnect detection | Server pings every 30 s and drops an agent that misses a full interval (detected a frozen agent with open TCP in 37–58 s in tests). The agent pings too and reconnects when IronWatch stops answering for 90 s or a handshake gets no answer within 15 s. |
| Reconnect | Exponential backoff 1 s → 30 s with jitter; 60 s after a rejected token. |
| Token rotation / delete | **New token** or **Delete** disconnects the running agent at once; its old token is rejected afterwards. |
| Audit log | `AGENT_CONNECTED` / `AGENT_DISCONNECTED` (with reason: heartbeat timeout, token replaced, …) / `AGENT_REJECTED`; `AGENT_CREATE` / `AGENT_TOKEN_ROTATE` / `AGENT_DELETE`; every BMC operation (`BMC_POWER`, `BMC_SEL_READ`, `BMC_INVENTORY_REFRESH`, `KVM_SESSION_OPEN`, …) with user, IP, result, duration and path `via DC agent "…"` or `direct`. Sensor polling is not audited (it runs every few minutes for every server). |

## Before you start

IronWatch must run on a **public HTTPS address** such as `https://ironwatch.example.com`
(see [deploy/PRODUCTION.md](deploy/PRODUCTION.md)).

The agent machine (a small Linux VM, jump host or spare server in the DC) needs:
Node.js 22+, outbound HTTPS to the IronWatch domain, and access to the BMC VLAN on TCP 443
(Redfish) and, for the KVM console, 5900-5902. No inbound ports.

## Adding a data center

1. Open **DC Agents** → **Add agent**. Name it after the site, e.g. `Yotta NM1 Mumbai`.
2. Enter the IronWatch address and the BMC networks of that DC as they really are
   (e.g. `10.10.1.0/24`). Nothing in IronWatch assumes particular addresses.
3. Copy the **Linux (systemd)** command and run it on the agent machine. The service runs as an
   unprivileged dynamic user with a read-only file system.
4. Lock the agent machine down (recommended):

   ```bash
   sudo BMC_NETWORKS="10.10.1.0/24" IRONWATCH_HOST=ironwatch.example.com \
        ADMIN_NETWORKS="10.10.0.0/24" STRICT_EGRESS=1 bash agent-firewall.sh
   ```

   ([scripts/deploy/agent-firewall.sh](../scripts/deploy/agent-firewall.sh)) allows the BMC
   networks only on TCP 443 and 5900-5902 (`ALLOW_IPMI=1` adds UDP 623), outbound only to
   IronWatch:443, DNS and NTP with `STRICT_EGRESS=1`, and inbound only SSH from `ADMIN_NETWORKS`.
   Re-run it if the IronWatch IP changes.
5. On the DC network side, let the BMC VLAN accept management traffic only from the agent's IP
   (switch ACL or DC firewall). BMCs keep no route to the internet.
6. The agent turns green within seconds. Add servers by BMC IP; **Reached via** picks the agent
   whose networks contain that IP.

## What works through an agent

| Through the agent | Not through the agent |
|---|---|
| Power on / off / reset (Redfish) | IPMI over LAN (UDP 623): IronWatch uses Redfish instead automatically |
| Sensors: temperature, fans, voltages, power | Network discovery scans of private ranges (refused; add servers by IP) |
| Hardware inventory (CPU, DIMMs, drives, NICs, PSUs, firmware) | Virtual media and firmware upload (the BMC would have to download from IronWatch) |
| SEL / event log, BMC login history | |
| KVM console (VNC 5900-5902) | |
| BMC web console: the iLO / iDRAC / XClarity web UI incl. its HTML5 remote console, on port 9443 (button **Open BMC web console**) | |
| Reachability monitoring and live status | |

Give every server behind an agent a **Redfish** credential (all current iDRAC, iLO, XCC, OpenBMC).

## Running it by hand

```bash
IRONWATCH_URL=https://ironwatch.example.com \
AGENT_TOKEN=iwa_... \
ALLOW_NETWORKS=10.10.1.0/24 \
ALLOW_PORTS=443,623,5900,5901,5902 \
node ironwatch-agent.mjs
```

The program is served at `/api/v1/agents/script`; the source is
`apps/backend/agent/ironwatch-agent.mjs` (no dependencies).

## Troubleshooting

| Symptom | Cause |
|---|---|
| Agent log: `IronWatch rejected this agent` | Wrong or replaced token. Issue a new token and restart. |
| Agent exits: `AGENT_INSECURE_TLS=1 is refused` | Save IronWatch's certificate (PEM) on the agent machine, set `NODE_EXTRA_CA_CERTS` to it and remove `AGENT_INSECURE_TLS`. |
| Agent exits: `--token is not accepted` | Move the token to `AGENT_TOKEN` or `AGENT_TOKEN_FILE`. |
| Agent log: `self-signed certificate` / `unable to verify the first certificate` | IronWatch's certificate is not publicly trusted: use `NODE_EXTRA_CA_CERTS` (above). |
| Agent log: `no answer from IronWatch within 15 s` | IronWatch restarting or unreachable; it keeps retrying. Check `curl https://<domain>/health` from the agent machine. |
| Server error: `… is a private address … only through a DC agent` | The server has no agent under **Reached via**. |
| Server error: `… is not in this agent's ALLOW_NETWORKS` / `ALLOW_PORTS` | Extend the agent's settings and restart it. |
| Server error (503): `The DC agent for this server is offline` | Agent stopped or its link is down; `systemctl status ironwatch-agent`, `journalctl -u ironwatch-agent`. |
| Agent never connects behind a proxy | The proxy must pass WebSockets on `/agent/ws` (nginx config included). |
| Firewall drops | `journalctl -k | grep ironwatch-agent` on the agent machine. |

## BMC web console (port 9443)

**Open BMC web console** opens the BMC's own web interface through IronWatch, also for private
addresses. IronWatch creates a console session for the logged-in user, the new tab follows a one-time
link (valid 60 s) to `https://<IronWatch host>:9443`, and every request and WebSocket of that tab is
relayed through the server's DC agent. Details:

- Sessions end after 30 minutes without activity or 8 hours in total, or when closed.
- IronWatch's own login cookies are never forwarded to a BMC, and a BMC cannot overwrite them.
- The BMC pages run on their own origin (port 9443, or their own name such as `console.ironwatch.webyne.com`),
  separate from the IronWatch UI. All consoles share that one origin, so when a console starts and ends the
  browser is told to drop what earlier BMC pages left there (`Clear-Site-Data: "cache", "storage"`, their
  cookies expired), BMC pages may not install service workers, and the console cookie is `__Host-` (IW-AUD-016).
- Opening and closing are audited (`BMC_CONSOLE_OPEN` / `BMC_CONSOLE_CLOSE`, with path and request count).
- Without a console name, browsers reach `https://<IronWatch host>:9443` directly. Docker publishes 9443
  past ufw, so it is open to the internet without a ufw rule. With a console name in front (host nginx
  -> `127.0.0.1:9443`, see deploy/DOMAIN.md), set `BMC_CONSOLE_BIND=127.0.0.1` so 9443 is not public.
  One BMC console per browser at a time works reliably (BMC cookies are per host).

