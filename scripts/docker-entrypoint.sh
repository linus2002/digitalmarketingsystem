#!/bin/sh
# Container start: bring the database up to date, create the first admin on an empty database, then run the API.
set -e
cd /app/server

# Same check the API does at start, but here so a missing database fails loudly before anything else.
if [ -z "$DATABASE_URL" ]; then
  echo "DATABASE_URL is not set. Point it at your PostgreSQL database (see DEPLOY.md)." >&2
  exit 1
fi

# Applies new migrations (safe on every start). PostgreSQL may still be starting: try for up to a minute.
tries=0
until node dist/db/migrate.js; do
  tries=$((tries + 1))
  if [ "$tries" -ge 20 ]; then
    echo "Couldn't reach PostgreSQL or apply migrations. Check DATABASE_URL and that the database is running." >&2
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
  echo "Empty database: creating the first admin and default settings."
  node dist/db/seed.js
fi

# The supervisor restarts the API after a crash and leaves a note that becomes an alert for the admins.
exec node ../scripts/supervise.mjs node dist/index.js
