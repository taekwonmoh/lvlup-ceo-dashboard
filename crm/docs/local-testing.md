# Local gated test stack

Run the **real** CRM backend on your Mac with synthetic data, fully gated — real
sign-in, a real Postgres database, data that persists — but **nothing charges a
card or sends an email/text**. This is for testing the real app without going live.

This is the local Node server (`src/server.ts`) + local Postgres. Production is the
Cloudflare Worker (`crm/worker`); none of this touches it.

## Prerequisites
- Postgres running locally (e.g. `brew services start postgresql@16`).
- Node 20+.
- From `crm/`, deps installed (`npm ci`).

## One command
```
cd crm
bash scripts/dev-local.sh 60      # 60 = how many synthetic members to seed
```
It drops/recreates `lvlup_crm_dev`, applies all migrations, and seeds synthetic
families/members/memberships/plans across the six schools, then prints the exact
command to start the server and the URL to open.

## Start the server (leave running)
```
CRM_DATABASE_URL="postgres://$(whoami)@127.0.0.1:5432/lvlup_crm_dev" \
CRM_ALLOW_LOCAL_TOKENS=1 CRM_TOKEN_SECRET="dev-local-secret" PORT=8787 \
node --experimental-strip-types src/server.ts
```
It prints `CRM API http://127.0.0.1:8787 (sandbox, charges disabled)`.

## Open the UI pointed at the local API
Serve the static preview (from the repo root): `python3 -m http.server 8765`, then:
```
http://127.0.0.1:8765/crm/preview/staff.html?api=http://127.0.0.1:8787
http://127.0.0.1:8765/crm/preview/member.html?api=http://127.0.0.1:8787
```
The `?api=` query points the preview's **Live** mode at your local server
(`window.CRM_API_BASE` works too). Production leaves both unset and uses the real
Worker URL, so this override is a no-op there.

### Sign in
Click **Live**, then **Sign in to the sandbox**: enter any email, read the sandbox
code it shows, enter it. You're signed in as **staff across all six schools**
(`desk: true`). The staff roster then loads the real seeded members from the DB.

## What is / isn't exercised
- **Real**: sign-in, the Postgres schema, the members/pipeline/billing/events/
  pro-shop API, data that persists across reloads.
- **Gated OFF** (unchanged): `BILLING_CHARGES_ENABLED`, `AUTHORIZENET_LIVE`,
  `AUTOMATION_DELIVERY_ENABLED`, QBO sync, webhooks — nothing is charged or sent.
- The preview is still sample-first for some views; where a view has a live path it
  uses the API above.

## Reset
Re-run `bash scripts/dev-local.sh` to wipe and reseed.

## Not production
`src/server.ts` binds `127.0.0.1` and enables permissive CORS + a local-token
sign-in bypass for testing only. Never expose it publicly. For a shareable staging
URL, deploy the Worker (`crm/worker`) — see `deploy-runbook.md` and
`secrets-and-env.md`.
