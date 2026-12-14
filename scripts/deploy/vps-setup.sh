#!/usr/bin/env bash
# One-time preparation of a fresh Ubuntu 22.04/24.04 (or Debian 12) VPS for Webyne IronWatch.
# Run as root:   bash vps-setup.sh
#
# Installs Docker Engine + Compose plugin, enables Docker at boot, opens only SSH/HTTP/HTTPS
# in the firewall, turns on automatic security updates and adds swap on small machines.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "Run as root (sudo -i)"; exit 1; fi
. /etc/os-release
echo "== Preparing $PRETTY_NAME for Webyne IronWatch"

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y ca-certificates curl gnupg ufw unattended-upgrades fail2ban git unzip openssl

# ---- Docker Engine (official repository) ----
if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
# Containers have restart: unless-stopped, so starting Docker at boot brings IronWatch back
systemctl enable --now docker containerd

# ---- Firewall: SSH, HTTP (Let's Encrypt + redirect), HTTPS only ----
# PostgreSQL, Redis and the backend port are bound to 127.0.0.1 in docker-compose.yml,
# so they are not reachable from outside even though Docker manages its own iptables rules.
# The nginx container ports (HTTP_PORT, HTTPS_PORT, BMC_CONSOLE_PORT) ARE published on all addresses and
# Docker lets them past ufw. With a host nginx in front, set BMC_CONSOLE_BIND=127.0.0.1 in .env (IW-AUD-034).
SSH_PORT=$(sshd -T 2>/dev/null | awk '/^port /{print $2; exit}')
ufw default deny incoming
ufw default allow outgoing
ufw allow "${SSH_PORT:-22}/tcp" comment 'SSH'
ufw allow 80/tcp comment 'HTTP (Lets Encrypt, redirect to HTTPS)'
ufw allow 443/tcp comment 'HTTPS'
ufw --force enable

# ---- Brute-force protection for SSH ----
systemctl enable --now fail2ban

# ---- Automatic security updates ----
dpkg-reconfigure -f noninteractive unattended-upgrades

# ---- Swap on machines with less than 4 GB RAM (image builds need memory) ----
MEM_MB=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 4000 ] && ! swapon --show | grep -q .; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo "== Added 4 GB swap (RAM: ${MEM_MB} MB)"
fi

timedatectl set-timezone "${TZ:-Asia/Kolkata}" || true

echo
echo "== Done. Docker $(docker --version | awk '{print $3}' | tr -d ,), Compose $(docker compose version --short)"
ufw status verbose | sed -n '1,20p'
echo "Next: copy the IronWatch code to /opt/ironwatch and run scripts/deploy/deploy.sh"
