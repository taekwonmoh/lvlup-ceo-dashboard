# CRM Worker — Production Deploy Runbook

**Status: documentation only.** This file deploys nothing, attaches no domain, sets
no secret, and lifts no gate. It is the turn-key procedure the owner runs — with his
own authenticated Cloudflare session — to ship the CRM Worker (`crm/worker/`) to
production. Every command here is executed by the owner; nothing in this repo runs it.

The deploy target is the **Worker** (`crm/worker/`, `wrangler.jsonc`). `crm/src/server.ts`
is a **local-dev-only** Node server and is never deployed.

**Prerequisite doc:** secrets are a prerequisite, not covered again here. See
[`secrets-and-env.md`](secrets-and-env.md) for the full env/secret inventory, the
no-leak audit, and the rotation runbook. This runbook cites it; it does not duplicate
the inventory.

**Current safety posture (do not change as part of a deploy):** in
[`../worker/wrangler.jsonc`](../worker/wrangler.jsonc), `workers_dev: true`, there is
**no `route`/`routes`/custom-domain block** (the guard comment: *"Do not add a route
or custom domain. api.lvlupma.com stays unattached."*), and every feature flag in
`vars` is `0` (`AUTHORIZENET_MODE: "sandbox"`, `CRM_ALLOW_LOCAL_TOKENS: "0"`). That
file is the sandbox Worker. A production deploy copies
`worker/wrangler.production.jsonc.example` to a separate config, keeps the same flag
posture (all off, no custom domain), and uses Worker name `lvlup-crm-api-prod` plus
a new Hyperdrive id. Attaching `api.lvlupma.com` is a separate, deliberate, owner-only
step (§4).

---

## 1. Prerequisites

Work from `crm/` with an authenticated wrangler session. Confirm each before deploying:

1. **Cloudflare account + login.**
   ```bash
   wrangler login          # opens a browser; authorizes this machine
   wrangler whoami         # confirm the account the Worker will deploy into
   ```
   The sandbox Worker name is `lvlup-crm-api` (from `wrangler.jsonc`). Production uses
   a different name, `lvlup-crm-api-prod`. Do not deploy production by reusing the
   sandbox Worker.

2. **A separate production Hyperdrive config.**
   The committed `worker/wrangler.jsonc` binds `HYPERDRIVE` to id
   `d711e181a6bb4f869ca9ac79f69382f7`. That id is the sandbox config. Do not point it
   at the production database. `wrangler hyperdrive update d711e181a6bb4f869ca9ac79f69382f7`
   would move the sandbox Worker onto production.

   Production gets its own Hyperdrive config and its own Worker name
   (`lvlup-crm-api-prod`). Copy `worker/wrangler.production.jsonc.example`, put the new
   Hyperdrive id in that copy, and deploy that file. This repository does not create
   the config, the Worker, or the database. The production connection string lives
   inside the new Hyperdrive config, never in wrangler or git (bucket (c) in
   `secrets-and-env.md`).

   ```bash
   wrangler hyperdrive list
   # The sandbox id d711e181a6bb4f869ca9ac79f69382f7 must still be the sandbox database.
   # Production is a different id. Do not update the sandbox id to point at prod.
   ```

3. **Secrets set (per `secrets-and-env.md` §b).** Set each bucket-(b) secret once into
   the production Worker — wrangler prompts for the value, stores it encrypted, and
   never prints it:
   ```bash
   wrangler secret put AUTHORIZENET_API_LOGIN_ID         --config worker/wrangler.production.jsonc
   wrangler secret put AUTHORIZENET_TRANSACTION_KEY      --config worker/wrangler.production.jsonc
   wrangler secret put AUTHORIZENET_WEBHOOK_SIGNATURE_KEY --config worker/wrangler.production.jsonc
   wrangler secret put CRM_TOKEN_SECRET                  --config worker/wrangler.production.jsonc
   wrangler secret put WATCHLIST_WEBHOOK_SECRET          --config worker/wrangler.production.jsonc
   ```
   - **`CRM_TOKEN_SECRET` is prod-critical.** If unset, the code falls back to the
     literal `dev-only-secret`, which makes **all session tokens and signed photo
     links forgeable**. Generate a real random value: `openssl rand -hex 32`, then
     `wrangler secret put CRM_TOKEN_SECRET`. This must not be skipped.
   - The Authorize.net secrets stay **sandbox** values until the separate `pay-gates`
     / go-live phase ([`authnet-go-live-runbook.md`](authnet-go-live-runbook.md)).
     `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` may be left unset initially — the inbound
     webhook route simply returns 404 (disabled) until it exists.
   Verify (names only, no values):
   ```bash
   wrangler secret list --config worker/wrangler.production.jsonc
   ```

4. **Migrations applied to the prod DB — GATE.** The Worker expects its schema to
   already exist in the prod Supabase Postgres. Applying migrations to prod is covered
   by [`database.md`](./database.md) (`inf-db`): run `npm run migrate` against the prod
   **owner** connection, then `npm run migrate:status` to confirm "up to date". Do not
   run the first production deploy against an unmigrated database — `/v1/health` will
   report `db.connected: true` but data routes will fail on missing tables. Treat
   `inf-db` complete as a hard gate before relying on any `/v1` data route. Note
   (`database.md` §3): the Hyperdrive connection must use the Supabase **owner**/service
   role, not `anon`/`authenticated` — the RLS-locked billing tables return nothing to a
   non-owner role.

5. **Feature flags confirmed OFF for the initial deploy.** The initial production
   deploy ships with every gate off, matching the committed `vars`:
   `BILLING_CHARGES_ENABLED=0`, `AUTHORIZENET_MODE=sandbox`, `QBO_ENABLED=0`,
   `QBO_SYNC_ENABLED=0`, all `*_DELIVERY_ENABLED=0`, `EVENT_PUBLIC_BOOKING_ENABLED=0`,
   `PARTY_RSVP_ENABLED=0`, and **`CRM_ALLOW_LOCAL_TOKENS=0`**. Do not flip any flag as
   part of standing up the deploy. `AUTHORIZENET_LIVE` stays unset. Each flag is turned
   on later, deliberately, in its own phase.

---

## 2. Deploy sequence

Run from `crm/`.

1. **Validate the config and bundle (no deploy):**
   ```bash
   npm run worker:dry-run
   ```
   This is `wrangler deploy --dry-run --config worker/wrangler.jsonc --outdir …`. It
   builds the bundle and prints the bindings **without uploading**. Expect a green run
   that lists the `HYPERDRIVE` binding and every `vars` entry at its gated value
   (`BILLING_CHARGES_ENABLED ("0")`, `CRM_ALLOW_LOCAL_TOKENS ("0")`, `AUTHORIZENET_MODE
   ("sandbox")`, …). If any flag shows a non-`0` value, **stop** — the config drifted.

2. **Deploy the production Worker, not the sandbox Worker:**
   ```bash
   wrangler deploy --config worker/wrangler.production.jsonc
   ```
   `worker/wrangler.production.jsonc` is the owner's copy of
   `worker/wrangler.production.jsonc.example` (the `.example` file is not a deploy
   config). Its `name` is `lvlup-crm-api-prod` and its Hyperdrive id is the new
   production config. Do not deploy `worker/wrangler.jsonc` as production: that file
   is the sandbox Worker `lvlup-crm-api` and the sandbox Hyperdrive id.

   The production file needs both daily timers and the one every 5 minutes:
   `"crons": ["0 11 * * *", "0 12 * * *", "*/5 * * * *"]`.
   Automatic billing starts at 6:00 AM in Wisconsin, which is one of the two, depending on
   the season. New timers can take 15 minutes to work and one can be missed until then, so
   do not deploy between 4:30 and 7:30 AM. Git does not keep this file, so check it in the
   folder you deploy from. The check has to pass, not be skipped:
   ```bash
   node --experimental-strip-types --test --test-name-pattern="real production file" test/daily-timer.test.ts
   ```
   After the deploy, look in Cloudflare that all three are there: Worker → *Settings* → *Trigger Events*.

   Because `workers_dev: true` and **no custom domain is attached**, this ships to the
   `workers.dev` subdomain first — the Worker answers at
   `https://lvlup-crm-api-prod.<your-subdomain>.workers.dev`, **not** at `api.lvlupma.com`.
   That is intended for the initial deploy. Attaching the custom domain is §4.

3. **Read the output / confirm the version.** The `wrangler deploy` output prints:
   - the uploaded size and the **workers.dev URL** the Worker is now reachable at,
   - the **Current Version ID** (a uuid) — record it; §5 rollback refers to it,
   - the same binding list the dry-run showed. Re-confirm `HYPERDRIVE` is bound and the
     flags are all `0` / `sandbox`.
   ```bash
   wrangler deployments list --config worker/wrangler.production.jsonc   # history + the live version id
   ```

---

## 3. Smoke test after deploy

Confirm the Worker is healthy **without turning on any gated feature.** Use the
workers.dev URL from §2 (replace `<URL>` below).

1. **Health / readiness + DB reachability via Hyperdrive:**
   ```bash
   curl -s <URL>/v1/health | jq .
   ```
   Expect `ok: true`, every flag field at its off value (`charges: false`,
   `qbo: false`, `sandbox: true`, `billingFlag: "0"`, `automationDelivery: "0"`, …),
   `intendedHost: "api.lvlupma.com"`, and a `db` object. **DB reachable through
   Hyperdrive** means:
   ```json
   "db": { "configured": true, "via": "hyperdrive", "connected": true }
   ```
   - `via: "hyperdrive"` confirms the binding resolved (not the local `database_url`
     fallback).
   - `connected: true` confirms a live `SELECT 1` succeeded through Hyperdrive.
   - `connected: false` with `configured: true` ⇒ Hyperdrive reaches Cloudflare but the
     DB probe failed (bad/rotated credential, DB unreachable, or — if `inf-db` has not
     run — effectively an empty schema; the probe itself only needs connectivity).
   - `configured: false` / `via: "none"` ⇒ the Hyperdrive binding is missing; revisit
     §1.2.

2. **`/v1` routes answer.** A couple of unauthenticated/edge checks (full route
   exercise belongs to later phases and to `inf-monitor`):
   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' <URL>/v1/health        # 200
   curl -s -o /dev/null -w '%{http_code}\n' <URL>/v1/me            # 401 (auth required) — route is live, not 404
   ```
   A `401` from an authed route is a healthy signal: the Worker is routing `/v1/*`,
   not that the deploy failed. A `404` on `/v1/health` would mean the wrong Worker /
   URL.

3. **Deeper health monitoring is `inf-monitor`.** A scheduled uptime/readiness check,
   alerting, and a fuller probe suite are covered by **`monitoring.md`** (the
   `inf-monitor` item) — the structured alertable events the Worker emits
   (`db_probe_failed`, `billing_run_failures`, `dunning_exhausted`, the redacted
   `error`), how to wire Cloudflare log/error-rate alerts, and the external uptime
   check on `/v1/health`. This section is only the one-time manual confirmation that
   the deploy came up. (The health body now also carries `version` + `time`; set the
   plain var `CRM_BUILD_VERSION` to the build’s git SHA to see which build answered.)

**Do not** flip a feature flag to "test" the deploy. The health route already proves
the Worker, Hyperdrive, and DB are wired without enabling billing, QBO, delivery, or
local tokens.

---

## 4. Attaching the custom domain `api.lvlupma.com` (owner-only, guarded)

> **This is the step the current guard comment forbids by default.** Until the owner
> deliberately does this, the Worker stays on `workers.dev` and `api.lvlupma.com`
> remains unattached. `wrangler.jsonc` must **not** carry a `route`/`routes` block in
> the committed config — doing so is exactly what the guard warns against.

Do this only when going live, after §1–§3 are green. Two equivalent ways:

**Option A — Cloudflare dashboard (no repo change, easiest to reverse).**
1. Cloudflare dashboard → the `lvlupma.com` zone → **Workers Routes** (or the Worker →
   *Settings* → *Domains & Routes* → *Add Custom Domain*).
2. Add a **Custom Domain** `api.lvlupma.com` bound to the `lvlup-crm-api-prod` Worker.
   Cloudflare provisions the DNS record and edge cert automatically. (A *route* like
   `api.lvlupma.com/*` also works but requires the DNS record to exist; a Custom Domain
   is the cleaner choice for a dedicated API host.)
3. Re-run the §3 smoke test against `https://api.lvlupma.com/v1/health`.

**Option B — in the production wrangler file (version-controlled, deploy to apply).** Only if the
owner wants the route in the config. Add, replacing the guard comment, a block such as:
```jsonc
// Owner-only, go-live step. Present only when api.lvlupma.com should be attached.
"routes": [
  { "pattern": "api.lvlupma.com", "custom_domain": true }
]
```
then `wrangler deploy --config worker/wrangler.production.jsonc`. **Note:** committing this
reverses the current guard and means every subsequent deploy attaches the domain — only
do it when that is the intent. Until then the committed config stays route-free.

The CORS allow-list in `app.ts` already permits `https://staff.lvlupma.com` and
localhost; if a browser origin beyond those needs the API cross-origin, that is a
code change, not a wrangler step.

---

## 5. Rollback

Two independent levers — a **feature flag** is the fast one and needs no redeploy; a
**version rollback** reverts the deployed code/config.

1. **Flags are the instant kill switch (no redeploy).** Every risky surface is gated
   by a `vars` flag, and the code treats a flag's absence/`0` as off. Setting a flag
   back to `0` (or unsetting `AUTHORIZENET_LIVE`) **instantly returns to the current
   dry-run behavior** — the same posture the payments phase shipped under (sandbox,
   gated OFF, "flip the flag off and the charge path is inert"; see
   [`authnet-go-live-runbook.md`](authnet-go-live-runbook.md) and `secrets-and-env.md`).
   The initial deploy already has all flags `0`, so there is nothing to turn off at
   first — this is the posture to return to if a later phase's flag misbehaves.

**Before 2 or 3, set the timers back, if the older version has no `src/daily-timer.ts`.**
Such a version starts the daily jobs, billing too, at every timer it gets, whatever the timer
is for. Left with both daily timers it bills at 5:00 AM in winter, and an hour later it tries
again what was left or had stopped. Left with a timer that goes off every few minutes, it
bills just after midnight. A rollback does not change the timers, so do this first:

- Worker → *Settings* → *Trigger Events*: leave only `0 12 * * *` and remove every other timer.
  The version that is live now still bills once a day with it.
- Set `"crons": ["0 12 * * *"]` in `worker/wrangler.production.jsonc` too. Git does not keep
  that file, so checking out an older commit does not change it, and every deploy sets the
  timers it lists.
- Wait 15 minutes, then roll back. Do none of this between 4:30 and 7:30 AM.

Billing then starts at 6:00 AM in winter and 7:00 AM in summer. Going forward again, put the
timers back in the file before you deploy.

2. **Roll back the deployed version** (reverts code **and** the bundled `vars`):
   ```bash
   wrangler deployments list --config worker/wrangler.production.jsonc     # find the prior good version id
   wrangler rollback [<version-id>] --config worker/wrangler.production.jsonc
   ```
   `wrangler rollback` with no id rolls back to the immediately previous version; pass a
   specific version id to target an earlier one. This is instant and does not rebuild.

3. **Redeploy a known-good commit** (when the fix is in the source, not just a prior
   version): set the timers back first if that commit has no `src/daily-timer.ts` (see above),
   check out the good commit, and `wrangler deploy --config worker/wrangler.production.jsonc`
   again.

**Detaching the domain** (undo §4): remove the Custom Domain/route in the Cloudflare
dashboard, or delete the `routes` block and redeploy. The Worker falls back to
`workers.dev` and `api.lvlupma.com` stops serving it.

---

## 6. Pre-flight checklist

Copy-paste before every production deploy. All boxes checked = safe to `wrangler deploy`.

```text
Secrets & DB
[ ] wrangler whoami shows the correct Cloudflare account
[ ] Production uses Worker name lvlup-crm-api-prod and its own Hyperdrive id
[ ] Sandbox Hyperdrive id d711e181a6bb4f869ca9ac79f69382f7 still points at the sandbox database
[ ] wrangler secret list shows: AUTHORIZENET_API_LOGIN_ID, AUTHORIZENET_TRANSACTION_KEY,
    CRM_TOKEN_SECRET, WATCHLIST_WEBHOOK_SECRET
    (AUTHORIZENET_WEBHOOK_SIGNATURE_KEY optional until webhooks phase → route is 404 if absent)
[ ] CRM_TOKEN_SECRET is a REAL random value (openssl rand -hex 32), NOT dev-only-secret
[ ] inf-db migrations applied to the prod database — `npm run migrate:status` shows "up to date" (hard gate; see database.md), via the owner role

Gating (must all be OFF)
[ ] AUTHORIZENET_MODE = sandbox   and   AUTHORIZENET_LIVE unset
[ ] BILLING_CHARGES_ENABLED = 0
[ ] QBO_ENABLED = 0   and   QBO_SYNC_ENABLED = 0
[ ] AUTOMATION_DELIVERY_ENABLED = 0, PUSH_DELIVERY_ENABLED = 0, WEBHOOK_DELIVERY_ENABLED = 0
[ ] EVENT_PUBLIC_BOOKING_ENABLED = 0, PARTY_RSVP_ENABLED = 0
[ ] CRM_ALLOW_LOCAL_TOKENS = 0

Config & validation
[ ] wrangler.jsonc has NO route/routes/custom_domain block (api.lvlupma.com stays unattached)
[ ] workers_dev = true
[ ] wrangler.production.jsonc has both daily timers, 0 11 * * * and 0 12 * * *, and */5 * * * * (the check in §2 step 2 passes)
[ ] it is not between 4:30 and 7:30 AM (the daily jobs start at 6:00 AM)
[ ] npm run worker:dry-run is GREEN and shows every flag at 0 / sandbox

After deploy
[ ] recorded the Current Version ID (for rollback)
[ ] Trigger Events in Cloudflare shows both daily timers and the one every 5 minutes
[ ] GET /v1/health → ok:true, db.via "hyperdrive", db.connected true, all flags off
[ ] GET /v1/me → 401 (route live, auth enforced)
```

---

## Account-gated steps that remain the owner's

Nothing in this repo performs any of these; each needs the owner's own credentials:

1. `wrangler login` / choosing the Cloudflare account.
2. Provisioning / pointing **Hyperdrive** at the prod Supabase Postgres (bucket (c)).
3. `wrangler secret put` for the five bucket-(b) secrets — especially a real
   `CRM_TOKEN_SECRET`.
4. Applying DB migrations to prod (**`inf-db`**).
5. Running `wrangler deploy`.
6. Attaching `api.lvlupma.com` (§4) — the guarded go-live step.
7. Any later feature-flag flip (billing, QBO, delivery, bookings) in its own phase.
