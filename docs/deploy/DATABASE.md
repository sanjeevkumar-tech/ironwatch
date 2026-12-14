# Database: migrations, backups and restore

## Migrations

The schema is `apps/backend/prisma/schema.prisma`; migrations live in
`apps/backend/prisma/migrations/`. On every start the backend container runs
`prisma migrate deploy`, which applies migrations that have not run yet and never drops data
on its own.

A database created earlier with `prisma db push` (no migration history) is detected (Prisma error
P3005). The container then syncs it to the schema once and marks the existing migrations as
applied, after which normal migrations take over.

### Making a schema change (developer machine)

```bash
cd apps/backend
# edit prisma/schema.prisma, then:
npx prisma migrate dev --name short_description   # creates prisma/migrations/<timestamp>_short_description
git add prisma/migrations && git commit
```

Deploying the new code (`scripts/deploy/deploy.sh`) applies it on the server automatically.
Check what ran:

```bash
docker compose exec backend npx prisma migrate status
```

### Verify tables and relations

```bash
docker compose exec postgres psql -U nexusbmc nexusbmc -c '\dt'
docker compose exec backend sh -c \
  'npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code' \
  && echo "database matches the schema"
```

## Database roles (IW-AUD-030)

`DB_USER` owns the tables: the backend runs the migrations as that role (`MIGRATE_DATABASE_URL`).
With `DB_APP_USER` and `DB_APP_PASSWORD` in `.env`, the API itself connects as that second role,
which can only read and write rows: a bug or injection in the API cannot change the schema, create
functions or run programs on the database server. The backend creates the role at every start
(idempotent) and grants it the tables, including tables later migrations add.

To switch an existing server over, add both to `.env` and restart the backend:

```bash
echo "DB_APP_USER=ironwatch_app" >> .env
echo "DB_APP_PASSWORD=$(openssl rand -hex 24)" >> .env
docker compose up -d --no-deps backend
docker compose logs backend | grep entrypoint      # ... Database role "ironwatch_app" for the API
```

To go back, remove the two lines and restart the backend; the role stays and does no harm.

## Backups

The `db-backup` service writes `infrastructure/docker/backups/nexusbmc-YYYYMMDD-HHMMSS.dump`
(PostgreSQL custom format, compressed) right after start and then every `BACKUP_INTERVAL_HOURS`
(24), deleting dumps older than `BACKUP_KEEP_DAYS` (14).

```bash
docker compose run --rm -e BACKUP_ONCE=1 db-backup     # backup now
ls -lh backups/
```

**Keep a copy off the server.** A backup on the same disk does not survive losing the VPS. For
example, from your own machine every day:

```bash
rsync -az root@<VPS IP>:/opt/ironwatch/infrastructure/docker/backups/ ./ironwatch-backups/
```

Also keep `ENCRYPTION_KEY` from `.env` somewhere safe (a password manager). Without it the
restored BMC credentials and alert tokens cannot be decrypted.

### Who can read the dumps, and encryption (IW-AUD-028)

A dump holds every stored BMC password (encrypted with `ENCRYPTION_KEY`, which sits in `.env` on the
same server). The backup service therefore makes every dump private to the owner of the
`backups/` folder (the deploy user, which copies and restores them): mode `0600`, folder `0700`, nobody
else on the host can read them. Older dumps (world-readable, owned by root) are fixed at its next start.

To encrypt the dumps, make an [age](https://age-encryption.org) key pair **on your own machine**, not on
the server, and keep the private key with `ENCRYPTION_KEY` in the password manager:

```bash
age-keygen -o ironwatch-backup-key.txt     # prints the public key: age1...
```

Put only the public key in the server's `.env` and restart the service:

```bash
BACKUP_AGE_RECIPIENT=age1...                # in infrastructure/docker/.env
docker compose up -d --no-deps db-backup
docker compose run --rm -e BACKUP_ONCE=1 db-backup   # writes backups/nexusbmc-<date>.dump.age
```

From then on dumps are `.dump.age`. If encryption is set and fails, the backup fails; it is never
written unencrypted instead. Someone who copies the server's disk then has neither the database
nor the means to open its backups. To restore, decrypt on the machine with the private key,
copy the `.dump` to the server and run the restore script:

```bash
age -d -i ironwatch-backup-key.txt nexusbmc-20261001-020000.dump.age > nexusbmc-20261001-020000.dump
```

Off-site copies are not automated yet (`OFFSITE_BACKUP_TARGET` is only reported on the checklist).
Pull them as above, and once a quarter restore one into a scratch database to prove it works:

```bash
docker run -d --rm --name iw-restore-test -e POSTGRES_PASSWORD=x postgres:16-alpine
docker cp nexusbmc-<date>.dump iw-restore-test:/tmp/r.dump
docker exec iw-restore-test pg_restore -U postgres -d postgres --no-owner /tmp/r.dump
docker exec iw-restore-test psql -U postgres -c 'select count(*) from assets'
docker stop iw-restore-test
```

## Restore

```bash
cd /opt/ironwatch
bash scripts/deploy/restore-db.sh infrastructure/docker/backups/nexusbmc-20261001-020000.dump
```

The script asks for confirmation, takes a safety backup of the current database, stops the
backend, restores with `pg_restore --clean`, and starts the backend again (which re-applies any
newer migrations).

Restoring on a **new** server: deploy as usual, copy the same `ENCRYPTION_KEY` (and ideally
the whole `.env`) from the old server before the first start, copy the dump over, then run the
restore script.
