# CRM Worker — Secrets & Environment Surface

**Status: documentation only.** This file provisions nothing, sets no secret, and
changes no gating. It makes the CRM Worker's env/secret surface explicit so the
production deploy (run by the owner with his own Cloudflare / Supabase / Firebase
accounts) is turn-key. It is the reference the later infra items (`inf-deploy`,
`inf-db`, `inf-auth`, `inf-monitor`, `inf-backup`) cite for "which value goes where."

The Authorize.net **payment** cutover procedure is a separate doc:
[`authnet-go-live-runbook.md`](authnet-go-live-runbook.md). This file is the
cross-provider env/secret surface and rotation runbook.

## Three buckets, one rule each

| Bucket | Where it lives | In git? |
|---|---|---|
| **(a) Public config** | `crm/worker/wrangler.jsonc` → `vars` | **Yes** — non-secret, committed |
| **(b) Secrets** | `wrangler secret put <NAME>` (encrypted at Cloudflare) | **Never** — not in git, not in `vars` |
| **(c) DB credential** | **Hyperdrive** config (holds the Supabase password) | **Never** — not in wrangler, not in git |

The single rule: a value that would let someone move money, impersonate a user, or
reach the database is bucket (b) or (c). Everything else — mode strings, feature
flags, the Firebase project id, the merchant/Supabase URLs — is bucket (a).

The deploy target is the **Worker** (`crm/worker/`). `crm/src/server.ts` is a
**local-dev-only** Node server and is never deployed; where its env handling differs
it is called out below.

---

## (a) Public config — `wrangler.jsonc` `vars`

Committed, non-secret. All of these are already present in `wrangler.jsonc` unless
noted "not in `vars`" (those default to off/empty when unset — the code treats
absence as "0/off").

| Var | Purpose | Read in | Prod guidance |
|---|---|---|---|
| `AUTHORIZENET_MODE` | `sandbox` \| `live` gate string | `authorize.ts`, `app.ts`, `sandbox-auth.ts` | **Keep `sandbox`** until the `pay-gates` phase. `live` is hard-refused by code today. |
| `AUTHORIZENET_LIVE` | Second live acknowledgement gate (*not in `vars`*) | `authorize.ts`, `charge-gate.ts` | **Keep unset / `0`** until `pay-gates`. |
| `BILLING_CHARGES_ENABLED` | Master charge switch | `authorize.ts`, `charge-gate.ts`, `billing-run.ts`, … | **MUST stay `0`** until the billing phase. `1` is the only thing that lets a charge reach the network. |
| `BILLING_CHARGE_SINK` | `mock` routes built requests to a test sink (*not in `vars`*) | `charge-gate.ts` | Leave **unset** in prod (test-only). |
| `QBO_ENABLED` | QuickBooks export surface | `qbo*.ts`, `app.ts` | **MUST stay `0`** until the QBO phase. |
| `QBO_SYNC_ENABLED` | QuickBooks write/sync | `qbo*.ts`, `app.ts` | **MUST stay `0`** until the QBO phase. |
| `AUTOMATION_DELIVERY_ENABLED` | Sends automation messages | `automations.ts`, `automation-run.ts`, `app.ts` | **MUST stay `0`**. This is the journey catalog, not receipts. | 
| `EMAIL_DELIVERY_ENABLED` | Transactional email (Resend) | `outbound.ts`, `app.ts` | **MUST stay `0`** until 31 Dec 2026. See [OUTBOUND.md](../../docs/crm/OUTBOUND.md). |
| `SMS_DELIVERY_ENABLED` | Transactional SMS (Twilio) | `outbound.ts`, `app.ts` | **MUST stay `0`** until 31 Dec 2026. |
| `OUTBOUND_MODE` | `test` (allowlist only) or `live` | `outbound.ts` | **Stay `test`** until 31 Dec 2026. `CRM_PARKED=1` still allowlists even if this is `live`. |
| `QUIET_HOURS_START` / `QUIET_HOURS_END` | Member SMS quiet hours, America/Chicago | `outbound.ts` | Default `21:00` / `08:00`. |
| `PUSH_DELIVERY_ENABLED` | Sends push notifications | `automation-run.ts`, `app.ts` | **MUST stay `0`** until the comms phase. |
| `WEBHOOK_DELIVERY_ENABLED` | Sends outbound webhooks (watchlist) | `automations.ts`, `app.ts` | **MUST stay `0`** until the comms phase. |
| `RESEND_FROM` | Shared default verified **from-address** for email (*not in `vars`*) | `email-send.ts` (`fromAddressFor`) | Non-secret verified identity. Set once a Resend domain is verified. Inert while `AUTOMATION_DELIVERY_ENABLED=0`. See [`email-resend.md`](email-resend.md). |
| `RESEND_FROM_LVLUP` | LVLUP-brand verified from-address (*not in `vars`*) | `email-send.ts` | Non-secret. Falls back to `RESEND_FROM` when unset. |
| `RESEND_FROM_GONINJA` | Go Ninja-brand verified from-address (*not in `vars`*) | `email-send.ts` | Non-secret. Falls back to `RESEND_FROM` when unset. |
| `TWILIO_ACCOUNT_SID` | Twilio Account SID (`AC…`), the Basic-auth username + URL path (*not in `vars`*) | `sms-twilio.ts` | **Not a secret** — an identifier, like a username. Pairs with the Auth Token. Inert while `AUTOMATION_DELIVERY_ENABLED=0`. See [`sms-twilio.md`](sms-twilio.md). |
| `TWILIO_MESSAGING_SERVICE_LVLUP` | LVLUP Messaging Service (`MG…`) for Waunakee, East Madison, Verona, and DeForest | `school-senders.ts`, `outbound.ts` | Non-secret. Empty in `vars`. Outbound SMS posts this as `MessagingServiceSid`. |
| `TWILIO_MESSAGING_SERVICE_GONINJA` | Go Ninja Messaging Service (`MG…`) for Go Ninja Waunakee and Go Ninja Verona | `school-senders.ts`, `outbound.ts` | Non-secret. Empty in `vars`. Same Messages API field. |
| `TWILIO_MESSAGING_SERVICE_SID` | Shared Messaging Service (`MG…`) | `sms-twilio.ts`, `outbound.ts` | Non-secret. Empty in `vars`. Used only when that school's brand var is unset. If this is empty too, SMS is not sent (`sms_sender_unset`). |
| `TWILIO_FROM_LVLUP` | LVLUP from-number (E.164) (*not in `vars`*) | `sms-send.ts` (`smsFromFor`) | Not used for outbound SMS. Outbound sends a Messaging Service SID. |
| `TWILIO_FROM_GONINJA` | Go Ninja from-number (E.164) (*not in `vars`*) | `sms-send.ts` | Not used for outbound SMS. |
| `TWILIO_INBOUND_WEBHOOK_URL` | Exact public URL Twilio signs inbound STOP/START webhooks against (*not in `vars`*) | `sms-inbound.ts` | Non-secret. Optional override: pins the signing URL when a proxy rewrites the host/scheme the Worker observes. Unset ⇒ the observed request URL is used. The route still needs `TWILIO_AUTH_TOKEN` to exist at all. See [`sms-twilio.md`](sms-twilio.md). |
| `INBOUND_EMAIL_DOMAIN` | Subdomain whose mail Resend receives, for replies in the message center (*not in `vars`*) | `school-senders.ts`, `email-inbound.ts` | Non-secret. Unset ⇒ incoming email is off. See `message-center.md`. |
| `CRM_PUBLIC_BASE_URL` | Public https origin for the email one-click unsubscribe URL (*not in `vars`*) | `unsubscribe.ts`, `email-send.ts` | Non-secret, e.g. `https://api.lvlupma.com`. The `List-Unsubscribe` URL is `<base>/v1/unsubscribe?t=…`. Absent ⇒ no https unsubscribe entry is emitted (the mailto still is). |
| `UNSUBSCRIBE_MAILTO` | Mailbox for the RFC-2369 `mailto:` unsubscribe fallback (*not in `vars`*) | `unsubscribe.ts` | Non-secret, e.g. `unsubscribe@mail.lvlupma.com`. Absent ⇒ no mailto entry is emitted. |
| `PRODUCTIVITY_ENABLED` | Productivity module | `productivity.ts` | Off by default; flip per its phase. |
| `EVENT_PUBLIC_BOOKING_ENABLED` | Public event booking | `events.ts`, `app.ts` | Off by default; flip per its phase. |
| `PARTY_RSVP_ENABLED` | Public party RSVP | `parties.ts`, `app.ts` | Off by default; flip per its phase. |
| `PARTY_HOST_VIEW_DAYS` | Host-view window (days), not a flag | `parties.ts` | Tuning value; default `7`. |
| `WAIVER_ENFORCEMENT_ENABLED` | Enforce waiver gating (*not in `vars`*) | `waiver-routes.ts`, `app.ts` | Off by default; flip per its phase. |
| `PROFILE_EDIT_ENABLED` | Member profile edit (*not in `vars`*) | `profile-routes.ts` | Off by default; flip per its phase. |
| `MEMBER_SELF_EDIT_ENABLED` | Member self-service edit (*not in `vars`*) | `profile-routes.ts` | Off by default; flip per its phase. |
| `CRM_ALLOW_LOCAL_TOKENS` | Mint local bearer tokens w/o Firebase | `app.ts`, `server.ts`, `sandbox-auth.ts` | **MUST be `0`** in prod. `1` lets anyone mint a session — dev/preview only. |
| `FIREBASE_PROJECT_ID` | Firebase project for ID-token `aud`/`iss` | `firebase-auth.ts` (via `routes.ts`) | Public identifier (`lvlup-members-app`). Not a secret. |
| `CRM_BUILD_VERSION` | Build marker surfaced on `/v1/health` `version` (*not in `vars`*) | `app.ts` (`healthBody`) | **Not a secret.** Optional; set to the build’s git SHA at deploy so health tells you which build answered. Absent → `"dev"`. See `monitoring.md`. |
| `CRM_SUPABASE_URL` / `SUPABASE_URL` | Supabase project URL, used only to **refuse** known prod project ids (*not in `vars`*) | `photos.ts` | The URL is not a secret. The DB **password** is never here — it is in Hyperdrive. |

**Browser-side public values (not Worker env):** `window.CRM_ACCEPT = { clientKey, apiLoginId }`
in the member UI (`crm/ui/portal.js` `acceptConfig`, consumed by `member.js`) is the
Authorize.net **public Accept.js client key** plus the **API Login ID** — safe to
expose to the browser by design. This is **not** the Transaction Key and must never
be confused with it. (`apiLoginId` is also supplied server-side as a secret for the
charge/CIM paths; see below.)

The staff "Add a payment method" form and the family card-update link do not need
that setting. When `merchant_accounts.client_key` is empty, the Worker asks
Authorize.net for the school's public key (`getMerchantDetailsRequest`) with the
login and transaction key it already has. If an account has no key yet, an
Authorize.net administrator creates one under Account, Settings, Security Settings,
General Security Settings, Manage Public Client Key.

---

## (b) Secrets — `wrangler secret put` (encrypted, never in git or `vars`)

Set each once per environment with `wrangler secret put <NAME> --config worker/wrangler.jsonc`
(wrangler prompts for the value; it is stored encrypted at Cloudflare and never
printed). These are the only values the Worker reads that must stay secret.

| Secret | Purpose | Read in | Notes |
|---|---|---|---|
| `AUTHORIZENET_API_LOGIN_ID` | Merchant auth `name` for charge/CIM/profile-read | `authorize.ts` | Pairs with the transaction key; treat as a secret server-side even though the same id is a public Accept.js value. |
| `AUTHORIZENET_TRANSACTION_KEY` | Merchant auth secret for every signed Authorize.net call | `authorize.ts` | **Most sensitive payment value.** Never previewed/logged — request previews carry the `[secret]` placeholder (see audit). |
| `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` | HMAC-SHA512 verify of inbound `X-ANET-Signature` | `authnet-webhook.ts` | **Absent ⇒ the webhook route returns 404** (disabled). Never echoed. |
| `CRM_TOKEN_SECRET` | HMAC for session tokens, signed photo-access tokens, and email one-click unsubscribe tokens | `auth.ts`, `sandbox-auth.ts`, `photo-sign.ts`, `profiles.ts`, `unsubscribe.ts` | Falls back to the literal `dev-only-secret` if unset — **must be a real random value in prod** or sessions / photo links / unsubscribe links are forgeable. |
| `WATCHLIST_WEBHOOK_SECRET` | Signs the outbound watchlist automation webhook | `automations.ts`, `automation-catalog.ts` | Delivery is also gated by `WEBHOOK_DELIVERY_ENABLED=0`, so this is inert until the comms phase. |
| `RESEND_API_KEY` | Bearer key for the Resend email API | `email-resend.ts`, `outbound-routes.ts` | Sent only in the `Authorization` header of the actual POST; never previewed, returned, or logged (the key name ends in `_KEY`, so `secretValues` also redacts any accidental echo). Transactional email is also gated by `EMAIL_DELIVERY_ENABLED=0`. Due 14 Dec 2026. See [OUTBOUND.md](../../docs/crm/OUTBOUND.md). |
| `TWILIO_AUTH_TOKEN` | Twilio Auth Token — Basic-auth password for the Messages API **and** the HMAC-SHA1 key verifying inbound `X-Twilio-Signature` | `sms-twilio.ts`, `sms-inbound.ts` | Sent only as the Basic-auth password of the actual POST; never previewed, returned, or logged (the name contains `TOKEN`, so `secretValues` redacts any accidental echo). Outbound delivery is gated by `AUTOMATION_DELIVERY_ENABLED=0`; the **inbound** STOP/START webhook (`POST /v1/webhooks/twilio-inbound`) is **disabled (404) whenever this is absent** and is NOT gated by the delivery flag — it receives consent regardless, so set it before publishing the number. The paired **Account SID** is a non-secret identifier (bucket a). See [`sms-twilio.md`](sms-twilio.md). |
| `RESEND_WEBHOOK_SECRET` | Verifies incoming email webhooks from Resend | `email-inbound.ts` | **Absent ⇒ the webhook route returns 404** (disabled). |

Six merchant accounts each have their own API login, transaction key, and webhook signature key. The name is the base above plus `__` and the suffix from `merchantEnvSuffix` in `authorize.ts`: `WAUNAKEE`, `EASTMAD`, `VERONA`, `DEFOREST`, `GONINJA_WAUNAKEE`, `GONINJA_VERONA`. A Go Ninja Waunakee slot is `AUTHORIZENET_API_LOGIN_ID__GONINJA_WAUNAKEE`, `AUTHORIZENET_TRANSACTION_KEY__GONINJA_WAUNAKEE`, and `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__GONINJA_WAUNAKEE`. Go Ninja Verona uses `__GONINJA_VERONA`. The per-account webhook path is `POST /v1/webhooks/authnet/<account>` with `<account>` equal to `goninja_waunakee` or `goninja_verona` (or one of the four LVLUP account ids). Values stay out of git. The unsuffixed name is only the fallback when that account's name is unset.

No Firebase **service-account / admin** secret is required by the Worker: Firebase
auth here is ID-token **verification only** (`firebase-auth.ts` verifies against
Google's public RSA certs by `kid`; the cert fetch/cache and live wiring now ship —
see [`auth.md`](auth.md)). No QuickBooks OAuth token/secret exists in the code yet — the
`QBO_*` surface is flags and fixture data only, so there is no QBO secret to set
until that phase lands.

---

## (c) DB credential — held in Hyperdrive, never in wrangler

The Supabase Postgres **password** lives inside the **Hyperdrive** config and is
never written to `wrangler.jsonc`, `.dev.vars`, or git.

| Binding / var | Where | Purpose |
|---|---|---|
| `HYPERDRIVE` (binding, id in `wrangler.jsonc`) | Cloudflare Hyperdrive config `lvlup-crm-db` | The Worker reads `env.HYPERDRIVE.connectionString`. The Hyperdrive **id is not a secret**; the connection string it yields **is** and is never logged or returned (`db.ts`). |
| `DATABASE_URL` | `crm/worker/.dev.vars` (local only) | `db.ts` fallback for `wrangler dev` when no Hyperdrive binding is present. |
| `CRM_DATABASE_URL` | local env (local Node server only) | `server.ts` pool connection string. Not used by the Worker. |

`app.ts` strips `DATABASE_URL` and any `postgres://`-valued var out of the env it
hands to route handlers, and `resolveDatabase` prefers Hyperdrive, so the raw
connection string stays inside `db.ts`/`app.ts` and never reaches a handler, a log,
or a response. **Do not** add the Supabase password to `vars` or `.dev.vars` in
production — rotate it through Hyperdrive (see rotation runbook).

---

## Local dev — `crm/worker/.dev.vars`

- `crm/worker/.dev.vars` is **already gitignored** (root `.gitignore`), so local
  secrets never get committed. Verified present in `.gitignore`.
- [`crm/worker/.dev.vars.example`](../worker/.dev.vars.example) is the committed,
  placeholder-only template. Copy it to `.dev.vars` and fill in locally:
  `cp crm/worker/.dev.vars.example crm/worker/.dev.vars`.
- Local dev sets `DATABASE_URL` (not Hyperdrive) and may set `CRM_ALLOW_LOCAL_TOKENS=1`.
  Both are dev-only; neither is how production is configured.

---

## No-leak audit

**Result: clean.** No secret is logged or returned in any Worker response. Details:

**Centralized redaction on every Worker response.**
`app.ts` computes `secretValues(env)` once per request and passes it to every
`json()` response via `sanitizeJson(body, secrets)`; error messages go through
`clientMessage(...)` (`routes.ts` `fail`). `secretValues` (`redact.ts`) collects the
Hyperdrive `connectionString` plus every env value whose **key** matches
`/(SECRET|PASSWORD|TOKEN|DATABASE_URL|CONNECTION|PRIVATE_KEY|_KEY)/i`. That covers
`CRM_TOKEN_SECRET`, `WATCHLIST_WEBHOOK_SECRET`, `AUTHORIZENET_TRANSACTION_KEY`,
`AUTHORIZENET_WEBHOOK_SIGNATURE_KEY`, `RESEND_API_KEY` (ends in `_KEY`), and
`TWILIO_AUTH_TOKEN` (contains `TOKEN`). `TWILIO_ACCOUNT_SID` is intentionally **not**
redacted — it is a non-secret identifier (the Basic-auth username and URL path), like
`AUTHORIZENET_API_LOGIN_ID`; not a leak. `redactText` also blanket-replaces any
`postgres://…` URL. So even an accidental echo of a secret value in a body or error
is replaced with `[redacted]` before it leaves the Worker.

- `AUTHORIZENET_API_LOGIN_ID` is intentionally **not** in the redaction set — it is
  the public Accept.js `apiLoginID` and is meant to be visible; it is not sensitive
  on its own. Not a leak.

**Payment path.**
- `authorize.ts` request builders default `transactionKey` to the `[secret]`
  placeholder, so any **previewed or logged** request (e.g. the `BILLING_CHARGE_SINK=mock`
  sink, `charge-gate.ts` `prepareCreateProfile`) carries `[secret]`, never the real
  key. A real key is passed **only** on the actual sandbox network submit.
- `postCharge` returns `raw: parsed` — the **Authorize.net response**, which never
  contains the request's transaction key — and it still passes through the response
  redactor. No request body (which holds the key) is ever returned.

**Webhook path.**
- `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` is used only inside `verifyWebhookSignature`
  (HMAC compute + constant-time compare) and is never placed in a response; an
  unconfigured key yields a 404, not an error that could reveal state.

**Database path.**
- `db.ts` deliberately does **not** log the pool `error` event (the client error can
  carry the URL). `app.ts` logs only `{ event: 'db_probe_failed', connected: false }`
  on a failed health probe — no connection string.
- `app.ts` `handlerEnv()` removes `DATABASE_URL` and any `postgres://`-valued var
  before handlers see the env.

**Logging.**
- Worker error logging (`routes.ts` `fail`, `redact: true`) logs the **redacted**
  message (`clientMessage`), not the raw error.
- `crm/src/server.ts` (local Node, `redact` not set) logs the raw error to stdout and
  does not run the response redactor. This is the **local-dev server only** and is
  never deployed, so it is not part of the production leak surface. (If it is ever
  deployed, it should be switched to the redacting path first — noted for `inf-deploy`.)

No code change was needed; nothing was fixed because nothing leaked.

---

## Rotation runbook

All commands are run by the owner from `crm/` with his own authenticated wrangler /
Supabase sessions. **Documented, not executed here.** `<NAME>` prompts interactively;
values are never passed on the command line.

### 1. Supabase DB password (via Hyperdrive — no code or wrangler change)
1. In the Supabase dashboard → Project Settings → Database, reset the database
   password (or rotate the pooler credential).
2. Update the **Hyperdrive** config that already points at that database. The
   password never touches wrangler or git. The id below is the **sandbox**
   config. Production rotation uses the separate production Hyperdrive id, not
   this one. Do not use this command to point the sandbox Worker at production.
   ```bash
   wrangler hyperdrive update d711e181a6bb4f869ca9ac79f69382f7 \
     --connection-string "postgres://<user>:<new-password>@<host>:<port>/<db>"
   ```
3. No redeploy is required when the binding id is unchanged. Verify with
   `GET /v1/health` → `db.connected: true`.

### 2. Authorize.net Transaction Key / API Login ID
1. In the Authorize.net Merchant Interface → Account → Security Settings → API
   Credentials & Keys, generate a **new Transaction Key** (this invalidates the old
   one after its grace period).
2. Push the new value as a Worker secret:
   ```bash
   wrangler secret put AUTHORIZENET_TRANSACTION_KEY --config worker/wrangler.jsonc
   ```
3. If the API Login ID changes, also:
   ```bash
   wrangler secret put AUTHORIZENET_API_LOGIN_ID --config worker/wrangler.jsonc
   ```
   and update the browser-side public `window.CRM_ACCEPT.apiLoginId` + `clientKey`
   to match. (These stay sandbox values until the `pay-gates` phase.)

### 3. Authorize.net webhook Signature Key
1. In the Merchant Interface → Account → Webhooks, rotate the Signature Key.
2. Push it:
   ```bash
   wrangler secret put AUTHORIZENET_WEBHOOK_SIGNATURE_KEY --config worker/wrangler.jsonc
   ```
   Until this is set the inbound webhook route is 404 (disabled) — expected.

### 4. `CRM_TOKEN_SECRET` (session / photo-token HMAC)
1. Generate a fresh random value (e.g. `openssl rand -hex 32`).
2. Push it:
   ```bash
   wrangler secret put CRM_TOKEN_SECRET --config worker/wrangler.jsonc
   ```
3. Rotating this **invalidates all existing sessions and signed photo links**
   (they must be re-issued) — rotate during a low-traffic window.

### 5. `WATCHLIST_WEBHOOK_SECRET`
1. Coordinate the new value with the receiving endpoint owner.
2. Push it:
   ```bash
   wrangler secret put WATCHLIST_WEBHOOK_SECRET --config worker/wrangler.jsonc
   ```
   Inert until `WEBHOOK_DELIVERY_ENABLED=1` (comms phase).

### 6. Firebase config
No Worker secret to rotate — the Worker verifies ID tokens against Google's public
certs and uses only the public `FIREBASE_PROJECT_ID`. If the Firebase **project**
changes, update the `FIREBASE_PROJECT_ID` var in `wrangler.jsonc` and redeploy. If a
Firebase **service-account** key is introduced later (e.g. for admin SDK use in
`inf-auth`), it becomes a bucket-(b) secret rotated via `wrangler secret put` and
must never be committed.

### 7. Resend email API key (`RESEND_API_KEY`)
1. In the Resend dashboard → API Keys, create a key (scoped to **Sending access**)
   and copy it (`re_...`). It is shown once.
2. Push it as a Worker secret:
   ```bash
   wrangler secret put RESEND_API_KEY --config worker/wrangler.jsonc
   ```
3. To rotate, create a new key, push it the same way, then delete the old key in
   Resend. Transactional email is gated by `EMAIL_DELIVERY_ENABLED` (default `0`),
   so a key swap is inert until that flag is `1` on 31 Dec 2026. The verified
   **from-addresses** (`RESEND_FROM` and `RESEND_FROM_<SCHOOL>`) are non-secret
   config, not keys — set them once the domain is verified (see
   [`email-resend.md`](email-resend.md) and [OUTBOUND.md](../../docs/crm/OUTBOUND.md)).

### 8. Twilio Auth Token (`TWILIO_AUTH_TOKEN`)
1. In the Twilio Console → Account → **API keys & tokens**, create a secondary Auth
   Token (or promote it), so you can rotate without downtime.
2. Push it as a Worker secret:
   ```bash
   wrangler secret put TWILIO_AUTH_TOKEN --config worker/wrangler.jsonc
   ```
3. Confirm sends still work, then **retire the old primary** token in the Console.
   Delivery is gated by `AUTOMATION_DELIVERY_ENABLED` anyway, so a token swap is inert
   until that flag is `1`. The **Account SID**, **Messaging Service SID**, and
   **from-numbers** are non-secret config (not keys) — set them once the 10DLC number
   is linked (see [`sms-twilio.md`](sms-twilio.md)); they can live in `wrangler.jsonc`
   `vars` or be pushed as plain vars.

### Listing / removing secrets
```bash
wrangler secret list --config worker/wrangler.jsonc          # names only, no values
wrangler secret delete <NAME> --config worker/wrangler.jsonc # remove one
```

---

## What the owner must do with his own accounts

1. Create a **new** Hyperdrive config for the Supabase **production** Postgres and
   set the connection string there (bucket c). Do not point the sandbox Hyperdrive
   id `d711e181a6bb4f869ca9ac79f69382f7` at production. Production uses Worker name
   `lvlup-crm-api-prod`. Nothing in this repo creates the config or sets the string.
2. `wrangler secret put` each bucket-(b) secret into the production Worker:
   `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY`,
   `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY`, `CRM_TOKEN_SECRET`,
   `WATCHLIST_WEBHOOK_SECRET`, and (for the comms phase) `RESEND_API_KEY` and
   `TWILIO_AUTH_TOKEN`. Verify and configure the Resend sending domain(s) and
   from-addresses per [`email-resend.md`](email-resend.md), and link the approved
   Twilio 10DLC Messaging Service / number(s) per [`sms-twilio.md`](sms-twilio.md).
3. Confirm the bucket-(a) gating stays safe in prod: `BILLING_CHARGES_ENABLED=0`,
   `AUTHORIZENET_LIVE` unset, `QBO_ENABLED=0`, `QBO_SYNC_ENABLED=0`, all
   `*_DELIVERY_ENABLED=0`, and **`CRM_ALLOW_LOCAL_TOKENS=0`**.
4. Keep the DB password out of wrangler/git; rotate it via Hyperdrive only.
