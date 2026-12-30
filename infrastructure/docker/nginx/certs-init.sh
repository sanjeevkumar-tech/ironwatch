#!/bin/sh
# Creates a self-signed certificate for nginx on first start, so HTTPS works out
# of the box. Existing files are never touched: put your real certificate in
# infrastructure/docker/nginx/certs/server.crt + server.key and it is used as-is.
set -e
CERT_DIR=/certs
if [ -s "$CERT_DIR/server.crt" ] && [ -s "$CERT_DIR/server.key" ]; then
  echo "[certs] Using existing certificate in $CERT_DIR"
  exit 0
fi

apk add --no-cache openssl >/dev/null
CN="${TLS_COMMON_NAME:-nexusbmc.local}"
# Comma-separated subjectAltName entries, e.g. "DNS:nexusbmc.lab,IP:10.0.0.5"
SAN="${TLS_SAN:-DNS:${CN},DNS:localhost,IP:127.0.0.1}"

openssl req -x509 -nodes -newkey rsa:2048 -days 397 \
  -keyout "$CERT_DIR/server.key" -out "$CERT_DIR/server.crt" \
  -subj "/CN=${CN}/O=Webyne IronWatch" \
  -addext "subjectAltName=${SAN}" \
  -addext "extendedKeyUsage=serverAuth"
chmod 600 "$CERT_DIR/server.key"
echo "[certs] Created self-signed certificate for ${SAN} (valid 397 days)"
