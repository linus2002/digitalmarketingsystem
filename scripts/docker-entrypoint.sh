#!/bin/sh
# Container start: check the settings, bring the database up to date, create the first admin on an empty database,
# then run the API. Runs under tini (PID 1), which passes the stop signal on.
set -e

# Started as root only to make the upload and log folders writable for the node user (a host folder mounted there
# arrives owned by root), then this script starts again as node: migrations, the seed and the API never run as root.
if [ "$(id -u)" = "0" ]; then
  node_uid=$(id -u node)
  for d in /app/server/uploads "${LOG_DIR:-/app/logs}"; do
    mkdir -p "$d"
    if [ "$(stat -c %u "$d")" != "$node_uid" ]; then
      echo "Giving $d to the node user."
      chown -R node:node "$d" || echo "Warning: couldn't change the owner of $d; uploads or logs may fail to save." >&2
    fi
  done
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi

cd /app/server

# Same check the API does at start, but here so a missing database fails loudly before anything else.
if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is not set. Point it at your PostgreSQL database (see DEPLOY.md)." >&2
  exit 1
fi

# Settings first: a missing secret or an unsafe production setting stops here with its own message, instead of being
# retried as if the database weren't ready.
if ! node -e "import('/app/server/dist/config/env.js').catch((e) => { console.error(e); process.exit(1); })"; then
  echo "The settings above need fixing in Coolify's Environment Variables (see DEPLOY.md)." >&2
  exit 1
fi

# Applies new migrations (safe on every start). PostgreSQL may still be starting: try for about a minute, but only
# while it can't be reached (exit code 75 from migrate.js). Any other failure (wrong password, a failing migration)
# stops at once.
tries=0
while :; do
  code=0
  node dist/db/migrate.js || code=$?
  [ "$code" -eq 0 ] && break
  if [ "$code" -ne 75 ]; then
    echo "Database migrations failed (see the message above). Check DATABASE_URL and the database." >&2
    exit 1
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge 20 ]; then
    echo "Couldn't reach PostgreSQL. Check DATABASE_URL and that the database is running." >&2
    exit 1
  fi
  echo "Database not ready yet; trying again in 3 seconds..."
  sleep 3
done

# First start only: the seed creates the admin from ADMIN_EMAIL / ADMIN_PASSWORD and the default settings.
# It is skipped once any user exists, so deleted defaults are never put back.
USERS=$(node --input-type=module -e "
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const r = await c.query('SELECT count(*)::int AS n FROM users');
console.log(r.rows[0].n);
await c.end();
")
if [ "$USERS" = "0" ]; then
  # Without a first admin nobody could sign in: stop with a clear message rather than start an app no one can use.
  # Same rule as the seed (server/src/db/seed.ts), using the same settings parser.
  if ! node --input-type=module -e "
const { env } = await import('/app/server/dist/config/env.js');
process.exit(env.ADMIN_EMAIL && env.ADMIN_PASSWORD.length >= 12 ? 0 : 1);
"; then
    echo "The database is empty, so the first admin must be created: set ADMIN_EMAIL and ADMIN_PASSWORD" >&2
    echo "(12 or more characters) in Coolify's Environment Variables and redeploy. Remove ADMIN_PASSWORD after" >&2
    echo "the first sign-in." >&2
    exit 1
  fi
  echo "Empty database: creating the first admin and default settings."
  node dist/db/seed.js
fi

# The supervisor restarts the API after a crash and leaves a note that becomes an alert for the admins.
exec node ../scripts/supervise.mjs node dist/index.js
