#!/usr/bin/env bash
# Bring up a LOCAL, fully-gated CRM test stack on this Mac:
#   real API server + local Postgres (real schema) + synthetic seed.
# Nothing charges a card or sends an email/text — every money/send flag stays off.
# NOT for production. See crm/docs/local-testing.md.
set -euo pipefail
cd "$(dirname "$0")/.."

DB="${CRM_DEV_DB:-lvlup_crm_dev}"
export CRM_DATABASE_URL="${CRM_DATABASE_URL:-postgres://$(whoami)@127.0.0.1:5432/$DB}"
MEMBERS="${1:-60}"
PORT="${PORT:-8787}"

echo "▸ Postgres check…"
pg_isready >/dev/null 2>&1 || { echo "Postgres is not running. Start it (e.g. brew services start postgresql@16) and retry."; exit 1; }

echo "▸ (Re)creating $DB and applying migrations…"
dropdb --if-exists "$DB"
createdb "$DB"
npm run migrate >/dev/null
echo "  schema ready."

echo "▸ Seeding $MEMBERS synthetic members…"
node --experimental-strip-types scripts/seed-dev.mjs "$MEMBERS"

cat <<EOF

✅ Database ready: $CRM_DATABASE_URL

Start the gated API server (leave this running):

  CRM_DATABASE_URL="$CRM_DATABASE_URL" \\
  CRM_ALLOW_LOCAL_TOKENS=1 CRM_TOKEN_SECRET="dev-local-secret" PORT=$PORT \\
  node --experimental-strip-types src/server.ts

Then open the preview pointed at it (also run a static server for the UI, e.g.
\`python3 -m http.server 8765\` from the repo root):

  http://127.0.0.1:8765/crm/preview/staff.html?api=http://127.0.0.1:$PORT

In the preview: click **Live**, then **Sign in** — enter any email, use the
sandbox code it shows, and you're in as staff across all six schools.
Charges and all delivery stay OFF.
EOF
