#!/bin/sh
# Container entrypoint: apply database migrations, create the first admin on an
# empty database, then start the API.
set -e

if [ "${SKIP_DB_SYNC:-false}" != "true" ]; then
  echo "[entrypoint] Applying database migrations (prisma migrate deploy)..."
  if ! OUT=$(npx prisma migrate deploy 2>&1); then
    echo "$OUT"
    # P3005: a database created earlier with "prisma db push" has tables but no
    # migration history. Mark the existing migrations as applied once, then retry.
    if echo "$OUT" | grep -q "P3005"; then
      echo "[entrypoint] Existing schema without migration history: syncing it, then baselining..."
      npx prisma db push --skip-generate
      for dir in prisma/migrations/*/; do
        name=$(basename "$dir")
        npx prisma migrate resolve --applied "$name" >/dev/null 2>&1 || true
      done
      npx prisma migrate deploy
    else
      exit 1
    fi
  else
    echo "$OUT" | tail -n 2
  fi
fi

USER_COUNT=$(node -e "
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
p.user.count()
  .then((c) => { console.log(c); return p.\$disconnect(); })
  .catch(() => { console.log(-1); });
")

if [ "$USER_COUNT" = "0" ]; then
  echo "[entrypoint] Empty database: creating admin user and default organization..."
  # The image carries the seed compiled to JS (no ts-node at runtime); a dev checkout uses prisma db seed
  if [ -f dist/prisma/seed.js ]; then node dist/prisma/seed.js; else npx prisma db seed; fi
else
  echo "[entrypoint] Database already has $USER_COUNT user(s); skipping seed."
fi

exec "$@"
