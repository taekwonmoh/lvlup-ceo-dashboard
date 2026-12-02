# CRM Worker — Monitoring & Alerting Runbook

How the CRM Worker signals trouble, and how the owner wires those signals into
alerts. This is the `inf-monitor` half of the deploy story: the deploy runbook
(`deploy-runbook.md` §3) does the one-time "did it come up" check; this doc is the
**ongoing** "tell me when it breaks" setup.

**Nothing here provisions anything.** The code side — the structured events — ships
in this repo and is live the moment the Worker is deployed. The alert side —
Logpush, notifications, an external uptime check — is **account-gated and stays the
owner's (Mike's) step**, done in the Cloudflare dashboard with his account. Every
such step below is marked **[Mike / account]**.

Guiding posture, unchanged from the rest of the CRM Worker:

- **Additive & gated.** No feature flag changes. The events are emitted on paths
  that already run; a clean run is silent.
- **Leak-safe.** No event ever carries a card number, a CIM profile id, a token, a
  free-form error string, or a connection string. See “What is safe to alert on”.
- **Cheap.** `/v1/health` stays unauthenticated and does no new work per hit.

---

## 1. The structured events (what the Worker emits)

Every event is a **single line of JSON on stderr** (`console.error`), which
Cloudflare Workers Logs / Logpush capture as the log line. They share a common
shape: a string `event` discriminator plus a fixed set of safe scalar fields. Grep
or filter on the `event` value.

| `event` | Raised when | Severity | Source |
|---|---|---|---|
| `db_probe_failed` | `/v1/health` ran its `SELECT 1` probe and it failed (DB unreachable through Hyperdrive, bad/rotated credential, or unmigrated). | **High** — API can’t reach its database. | `worker/src/app.ts` |
| `billing_run_failures` | A recurring charge run finished with one or more **hard** gateway failures (decline/error) for a merchant location. | **High** — money didn’t collect. | `src/monitoring.ts` ← `runScheduledCharges` |
| `dunning_exhausted` | A dunning advance drove one or more retry ladders to their final scheduled attempt with no success (member terminally past-due for the cycle). | **Medium** — collection has stopped for those members. | `src/monitoring.ts` ← webhook reopen / charge run |
| `error` (redacted) | An unexpected 500 in the request path. The message is already run through the redaction pass before logging; secrets never reach it. | **Medium/High** depending on rate. | `worker/src/routes.ts` |

### Event payloads

`db_probe_failed`
```json
{ "event": "db_probe_failed", "connected": false }
```

`billing_run_failures` — one line **per failing merchant location** in a run:
```json
{ "event": "billing_run_failures", "locationId": "waunakee",
  "failedCount": 2, "paymentMethodMissingCount": 1, "chargedCount": 37,
  "runOn": "2026-12-01" }
```
- `failedCount` is **hard** failures only (a gateway decline or error). It is always
  ≥ 1 on any line that is emitted.
- `paymentMethodMissingCount` rides along for triage but does **not** on its own
  raise a line: a due member with no stored profile is a config gap already visible
  in `billing_charge_runs`, not an outage. A run with only method-missing items is
  silent here.
- `chargedCount` is how many charges in the **same** run did land — a run that is
  `failedCount: 2, chargedCount: 0` is a far bigger deal than `2` of `200`.

`dunning_exhausted`
```json
{ "event": "dunning_exhausted", "count": 1, "runOn": "2026-12-01",
  "source": "webhook",
  "records": [ { "membershipId": "m_123", "locationId": "verona",
                 "invoiceNumber": "INV-2026-12-m_123", "attempt": 4,
                 "lastGatewayCode": "2" } ] }
```
- `count` is exact; `records` is capped (50) so the line stays bounded.
- `source` is `charge_run` (nightly run) or `webhook` (an Authorize.net reopen that
  exhausted the ladder).

`error` (request-path 500)
```json
{ "code": "error", "message": "Request failed." }
```

### What is safe to alert on

The billing/dunning events are built from a **whitelist** of non-sensitive scalars:
internal ids (membership / location / invoice), integer counts, dates, and the
gateway’s short decline **code**. They deliberately omit the stored-profile id, the
charge amount’s card, and the free-form failure `reason` (which could echo an error
string). This is enforced in `src/monitoring.ts` and covered by
`test/monitoring.test.ts` (a hostile `reason` containing a fake card number and a
`postgres://` URL is asserted **absent** from the emitted line). The request-path
`error` log is separately run through the redaction pass (`worker/src/redact.ts`)
before it is written.

So: it is safe to ship these log lines to any destination (Logpush bucket, log
alert, a chat webhook) without fear of leaking PII or secrets.

---

## 2. `/v1/health` (the uptime surface)

`GET /v1/health` is unauthenticated, does one `SELECT 1`, and returns 200 with a
JSON body. It is the target for an **external** uptime check. A healthy body (fields
abbreviated — see `healthBody` in `worker/src/app.ts` for the full set):

```json
{
  "ok": true,
  "version": "dev",
  "time": "2026-12-01T06:00:00.000Z",
  "sandbox": true,
  "billingFlag": "0",
  "intendedHost": "api.lvlupma.com",
  "db": { "configured": true, "via": "hyperdrive", "connected": true }
}
```

New in `inf-monitor` (additive, back-compat — existing fields unchanged):
- **`version`** — the build that answered. Defaults to `"dev"`; set the plain var
  `CRM_BUILD_VERSION` (e.g. the short git SHA) at deploy time to confirm the right
  build is live and to spot a rollback. It is a plain `vars` entry, **never a
  secret**, and is not redacted.
- **`time`** — the Worker’s serve time (ISO 8601). Lets a checker confirm the
  response is fresh, not a cache.

**Health signals, in order of alarm:**
- Non-200, or no response → the Worker is down or mis-routed. **Page.**
- 200 but `db.connected: false` → Worker is up, database is not. This **also** emits
  `db_probe_failed`. **Alert.**
- 200 but `db.via: "none"` / `db.configured: false` → the Hyperdrive binding is
  missing. Deploy/config problem.
- A feature flag unexpectedly not `"0"` → someone turned on a gated feature. Not an
  outage, but worth a notification during this gated phase.

Do **not** authenticate this route or make it do real work; an uptime check hits it
every minute.

---

## 3. Wiring the alerts (owner / account steps)

All of §3 is done in the Cloudflare dashboard (or `wrangler`) with Mike’s account,
against the deployed `lvlup-crm-api` Worker. None of it is in this repo.

### 3.1 Workers Logs / observability  **[Mike / account]**
Observability is already enabled in `wrangler.jsonc`
(`observability.enabled: true`, `traces.enabled: true`), so once deployed the Worker
streams logs with no further code. Confirm in the dashboard: **Workers & Pages →
lvlup-crm-api → Observability / Logs**. Live-tail and run a query like
`event = "billing_run_failures"` to confirm the events show up (trigger one in
sandbox first — see §4).

### 3.2 Log-based alert on the billing/DB events  **[Mike / account]**
The high-signal events deserve a push, not just a dashboard you have to remember to
open. Two equivalent ways:

- **Workers Logs query + notification** (simplest): in Observability, save a query
  for each of `event = "db_probe_failed"`, `event = "billing_run_failures"`,
  `event = "dunning_exhausted"`, and attach a notification.
- **Logpush → your own sink** (most flexible): **Account → Logs → Logpush**, create a
  job for the Worker’s logs to an R2/S3 bucket or an HTTP endpoint, then alert from
  there (or point it at a chat webhook). The events are leak-safe (§1), so any sink
  is fine.

**Starting thresholds:**
- `db_probe_failed` → alert on **any** occurrence (≥ 1 in 5 min).
- `billing_run_failures` → alert on **any** occurrence. A charge that didn’t
  collect is always worth a look. (Noise is self-limiting: the nightly run emits at
  most one line per failing school, and only on real gateway failures.)
- `dunning_exhausted` → alert on **any** occurrence; this is the “we’ve given up
  collecting from this member” signal — usually a same-day follow-up, not a page.
- Request-path `error` → alert on a **rate**, not each one: e.g. **> 5 in 5 min** or
  an error ratio over ~1–2% of requests. A single 500 is noise; a burst is an
  incident.

### 3.3 Worker error-rate notification  **[Mike / account]**
Independent of log content: **Notifications → Add → Workers** (error-rate / CPU).
Alert when the Worker’s error rate crosses a threshold — start at **> 2% of
requests over 5 min**, or **any** sustained 5xx. This catches failures that never
reach a structured log (a thrown-before-handler crash, an OOM, a bad deploy).

### 3.4 External uptime check on `/v1/health`  **[Mike / account]**
Cloudflare’s own monitors can’t prove the Worker is reachable from the outside, so
use an **external** checker (Cloudflare Health Checks on the zone once
`api.lvlupma.com` is attached, or a third party — UptimeRobot, Better Uptime,
Pingdom, etc.). Configure:
- **URL:** `https://<worker-or-custom-domain>/v1/health` (the `workers.dev` URL
  until `api.lvlupma.com` is attached — see `deploy-runbook.md` §4).
- **Interval:** 1 min. **Method:** GET. **No auth.**
- **Healthy =** HTTP 200 **and** body contains `"ok":true`. If the checker supports
  JSON/keyword assertions, also require `"connected":true` so a DB outage (Worker up,
  database down) trips the check as well as the `db_probe_failed` alert.
- **Alert** on 2 consecutive failures (to ride out a single blip).

### 3.5 Routing  **[Mike / account]**
Point all of the above at the same destination(s) you’ll actually see — email plus a
phone-notifying channel (Cloudflare mobile app push, PagerDuty, or a Slack/webhook).
`db_probe_failed`, a down `/v1/health`, and `billing_run_failures` warrant the
phone; `dunning_exhausted` and the error-rate warning can be email/Slack.

---

## 4. Verifying the events fire (sandbox, safe)

Before trusting the alerts, confirm each event actually appears in Workers Logs —
all reproducible in **sandbox**, with charges gated off, no live money:

- **`db_probe_failed`** — point the Worker at an unreachable DB (or hit `/v1/health`
  before `inf-db` has provisioned the database) and watch for the line + a
  `db.connected:false` body.
- **`billing_run_failures` / `dunning_exhausted`** — exercised by the DB-free unit
  tests today (`test/monitoring.test.ts`, `test/authnet-recurring.test.ts`,
  `test/authnet-webhook.test.ts`). In a deployed sandbox they fire from a charge run
  that hits an Authorize.net **decline** fixture (e.g. a test card that declines) —
  the hard failure raises `billing_run_failures`, and a ladder that reaches its final
  attempt raises `dunning_exhausted`. No production flag flip is needed; the sandbox
  charge path is where this was built.
- **`/v1/health`** — `curl -s <URL>/v1/health | jq .` and confirm `version` + `time`
  are present and `db.connected` reflects reality.

---

## 5. Cross-references

- `deploy-runbook.md` §3 — the one-time post-deploy smoke test (this doc is the
  ongoing counterpart it points to as `inf-monitor`).
- `secrets-and-env.md` — env/secret surface. `CRM_BUILD_VERSION` is a **plain var**
  (not a secret); set it to the build’s git SHA at deploy time.
- `src/monitoring.ts` / `test/monitoring.test.ts` — the event emitters and their
  leak-safety tests.
- `worker/src/app.ts` (`healthBody`, `db_probe_failed`), `worker/src/redact.ts`
  (the redaction the request-path `error` log routes through).

---

## 6. What stays the owner’s, in one list

- [ ] **[Mike]** Confirm Workers Logs/observability is streaming (§3.1).
- [ ] **[Mike]** Create log-based alerts for `db_probe_failed`,
      `billing_run_failures`, `dunning_exhausted` (§3.2).
- [ ] **[Mike]** Add a Worker error-rate notification (§3.3).
- [ ] **[Mike]** Stand up an external uptime check on `/v1/health` (§3.4).
- [ ] **[Mike]** Route alerts to a channel you’ll actually see (§3.5).
- [ ] **[Mike]** (optional) Set `CRM_BUILD_VERSION` to the git SHA at deploy time.

The repo side — the events and the enriched health body — needs no further work; it
is live as soon as the Worker is deployed.
