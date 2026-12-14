#!/bin/sh
# Container entrypoint: apply database migrations, set up the app's own database role, create the
# first admin on an empty database, then start the API.
#
# Two database roles (IW-AUD-030):
#   MIGRATE_DATABASE_URL  the owner of the tables (DB_USER): migrations and the grants below
#   DATABASE_URL          what the API runs as: with DB_APP_USER / DB_APP_PASSWORD set, a role that
#                         can only read and write rows (no CREATE, no superuser, no COPY ... PROGRAM)
# Without DB_APP_* both are the owner, as before.
set -e

MIGRATE_URL="${MIGRATE_DATABASE_URL:-$DATABASE_URL}"

if { [ -n "${DB_APP_USER:-}" ] && [ -z "${DB_APP_PASSWORD:-}" ]; } || { [ -z "${DB_APP_USER:-}" ] && [ -n "${DB_APP_PASSWORD:-}" ]; }; then
  echo "[entrypoint] Set both DB_APP_USER and DB_APP_PASSWORD, or neither" >&2
  exit 1
fi

if [ "${SKIP_DB_SYNC:-false}" != "true" ]; then
  echo "[entrypoint] Applying database migrations (prisma migrate deploy)..."
  if ! OUT=$(DATABASE_URL="$MIGRATE_URL" npx prisma migrate deploy 2>&1); then
    echo "$OUT"
    # P3005: a database created earlier with "prisma db push" has tables but no
    # migration history. Mark the existing migrations as applied once, then retry.
    if echo "$OUT" | grep -q "P3005"; then
      echo "[entrypoint] Existing schema without migration history: syncing it, then baselining..."
      DATABASE_URL="$MIGRATE_URL" npx prisma db push --skip-generate
      for dir in prisma/migrations/*/; do
        name=$(basename "$dir")
        DATABASE_URL="$MIGRATE_URL" npx prisma migrate resolve --applied "$name" >/dev/null 2>&1 || true
      done
      DATABASE_URL="$MIGRATE_URL" npx prisma migrate deploy
    else
      exit 1
    fi
  else
    echo "$OUT" | tail -n 2
  fi
fi

if [ -n "${DB_APP_USER:-}" ]; then
  # Idempotent: creates the role once, then keeps its password and grants in step with the tables
  ident='^[a-z_][a-z0-9_]{0,62}$'
  DB_NAME_ONLY=$(node -e "console.log(decodeURIComponent(new URL(process.argv[1]).pathname.slice(1)))" "$MIGRATE_URL")
  if ! echo "$DB_APP_USER" | grep -Eq "$ident" || ! echo "$DB_NAME_ONLY" | grep -Eq "$ident"; then
    echo "[entrypoint] DB_APP_USER and the database name must be lower-case letters, digits and _" >&2
    exit 1
  fi
  echo "[entrypoint] Database role \"$DB_APP_USER\" for the API: rows only, no DDL"
  SQL_FILE=$(mktemp)
  PW_SQL=$(printf '%s' "$DB_APP_PASSWORD" | sed "s/'/''/g")
  cat > "$SQL_FILE" <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$DB_APP_USER') THEN
    CREATE ROLE "$DB_APP_USER" LOGIN;
  END IF;
END \$\$;
ALTER ROLE "$DB_APP_USER" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$PW_SQL';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE "$DB_NAME_ONLY" TO "$DB_APP_USER";
GRANT USAGE ON SCHEMA public TO "$DB_APP_USER";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "$DB_APP_USER";
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO "$DB_APP_USER";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "$DB_APP_USER";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO "$DB_APP_USER";
-- The audit trail is append-only for the API: it adds and reads rows; old rows go only through
-- prune_audit_logs(), which keeps at least 90 days (IW-AUD-061)
DO \$\$ BEGIN
  IF to_regclass('public.audit_logs') IS NOT NULL THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM "$DB_APP_USER";
  END IF;
  IF to_regprocedure('public.prune_audit_logs(integer)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.prune_audit_logs(integer) TO "$DB_APP_USER";
  END IF;
END \$\$;
SQL
  if ! npx prisma db execute --url "$MIGRATE_URL" --file "$SQL_FILE" >/dev/null 2>&1; then
    rm -f "$SQL_FILE"
    echo "[entrypoint] Could not set up the database role \"$DB_APP_USER\"" >&2
    exit 1
  fi
  rm -f "$SQL_FILE"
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
elif [ "$USER_COUNT" = "-1" ] && [ -n "${DB_APP_USER:-}" ]; then
  # Most likely DATABASE_URL does not match DB_APP_USER / DB_APP_PASSWORD
  echo "[entrypoint] The API cannot read the database as \"$DB_APP_USER\" (check DATABASE_URL); not starting" >&2
  exit 1
else
  echo "[entrypoint] Database already has $USER_COUNT user(s); skipping seed."
fi

exec "$@"
