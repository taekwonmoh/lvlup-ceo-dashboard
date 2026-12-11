# Twilio SMS — Setup & Go-Live Runbook

**Status: adapter wired, flag off.** This file provisions nothing, registers no
campaign, and sets no secret. Transactional SMS goes through `deliverOutbound` and
stays off until `SMS_DELIVERY_ENABLED=1`. Journey SMS still uses
`AUTOMATION_DELIVERY_ENABLED`, which stays `0`. Inbound STOP/HELP is signature-checked
and is 404 until `TWILIO_AUTH_TOKEN` is set. See
[docs/crm/OUTBOUND.md](../../docs/crm/OUTBOUND.md). Every Twilio-console step below
is **Mike's**.

> **Mike already has APPROVED Twilio accounts for this**, with **10DLC cleared on his
> side** (A2P brand + campaign registered). So the long registration/approval wait is
> already done — the remaining work is linking the approved Messaging Service / number
> to this Worker and setting the secrets. No new brand/campaign registration is
> required unless he adds a new sending number.

> Twilio's exact SIDs (Account SID `AC…`, Messaging Service SID `MG…`) and numbers are
> specific to his account — copy the exact values from the Twilio Console. Marked
> *(confirm in Twilio)* where it matters.

---

## What the code already does (shipped here, gated off)

| Piece | File | Role |
|---|---|---|
| Provider-agnostic choke point `sendSms` | [`crm/src/sms-send.ts`](../src/sms-send.ts) | The **single** place any SMS goes out. Enforces the delivery gate, E.164 recipient validity, and consent (marketing vs transactional). No network when the gate is off. |
| `SmsSender` interface | `crm/src/sms-send.ts` | `(msg) => Promise<{ providerMessageId }>`. Any provider slots in behind this. |
| Twilio adapter `sendViaTwilio` / `twilioSender` | [`crm/src/sms-twilio.ts`](../src/sms-twilio.ts) | POSTs form-encoded to `https://api.twilio.com/2010-04-01/Accounts/<AccountSid>/Messages.json` with HTTP Basic auth; **prefers `MessagingServiceSid`** over `From`; parses `sid` → `providerMessageId`; maps a non-2xx/Twilio error body to a `CrmError` with **no Auth Token or recipient number**. |
| `smsIdentityForSchool(env, locationId)` | `crm/src/school-senders.ts` | Picks `TWILIO_MESSAGING_SERVICE_LVLUP` or `TWILIO_MESSAGING_SERVICE_GONINJA` from the school, then `TWILIO_MESSAGING_SERVICE_SID`. Outbound posts that value as `MessagingServiceSid`. |

**Not in this item:** wiring the Day 7 / 14 / 30 sequences or transactional texts
(receipts, failed-payment, waiver) to call `sendSms` — that is `com-connect` /
`com-transactional`. And **inbound STOP / HELP / unsubscribe handling** (the webhook
that marks a number suppressed) is `com-consent`. This item is the adapter + config +
runbook only. The **outbound** opt-out gate is already enforced here (see Consent).

The gate is the existing `AUTOMATION_DELIVERY_ENABLED` flag (shared with email and the
automation engine), which **MUST stay `0`** until the steps below are done. See
[`secrets-and-env.md`](secrets-and-env.md) for where each value lives.

---

## Config surface

| Name | Bucket | Where | Notes |
|---|---|---|---|
| `TWILIO_AUTH_TOKEN` | **(b) secret** | `wrangler secret put` | Basic-auth password for the Messages API. Never in git or `vars`. Redacted everywhere (name contains `TOKEN`). |
| `TWILIO_ACCOUNT_SID` | (a) config | `wrangler.jsonc` vars or `.dev.vars` | `AC…`. The Basic-auth username and URL path segment. **Not a secret** — an identifier, like a username. |
| `TWILIO_MESSAGING_SERVICE_LVLUP` | (a) config | `wrangler.jsonc` vars, empty | `MG…`. Messaging Service for Waunakee, East Madison, Verona, and DeForest. Sent as `MessagingServiceSid`. |
| `TWILIO_MESSAGING_SERVICE_GONINJA` | (a) config | same | `MG…`. Messaging Service for Go Ninja Waunakee and Go Ninja Verona. |
| `TWILIO_MESSAGING_SERVICE_SID` | (a) config | same, empty | `MG…`. Shared fallback when the brand var for that school is unset. If this is empty too, outbound SMS is not sent. |
| `TWILIO_FROM_LVLUP` | (a) config | same | Not the outbound sender. Outbound SMS uses a Messaging Service. |
| `TWILIO_FROM_GONINJA` | (a) config | same | Not the outbound sender. |
| `AUTOMATION_DELIVERY_ENABLED` | (a) config | `wrangler.jsonc` vars | The send gate (shared with email). **Stays `0`** until a linked identity + a passing test send. |

The **Account SID**, **Messaging Service SID**, and **from-numbers** are identifiers /
published numbers, not keys — safe to commit as `vars`. The **Auth Token is the only
secret.**

### Messaging Service vs per-brand from-numbers

Pick one of two routings:

Outbound SMS always sends `MessagingServiceSid` and does not send `From`.

- **Per brand (what to set).** `TWILIO_MESSAGING_SERVICE_LVLUP` for Waunakee, East Madison, Verona, and DeForest. `TWILIO_MESSAGING_SERVICE_GONINJA` for Go Ninja Waunakee and Go Ninja Verona. The school on the message picks the brand the same way `RESEND_FROM_<SCHOOL>` picks an email From.
- **Shared fallback.** If that brand var is empty, `TWILIO_MESSAGING_SERVICE_SID` is used for the same `MessagingServiceSid` field.
- **Neither set.** The provider is not called. The outbound log reason is `sms_sender_unset`.

Redirect mode still uses the Messaging Service of the original school. The redirect number only changes who receives the text.

---

## Go-live steps — all Mike's

### 1. Confirm the approved 10DLC Messaging Service / number(s)  *(Mike)*
In the Twilio Console → **Messaging → Services** (and **Phone Numbers → Manage →
Active numbers**), confirm:
- The A2P **brand** and **campaign** are **approved** (they are — this was cleared).
- A **Messaging Service** exists with the approved campaign linked, and the sending
  number(s) are in that service's **Sender Pool**. *(confirm in Twilio)*
- Copy the **Messaging Service SID** (`MG…`) and, if using per-number routing instead,
  the sending number(s) in E.164 (`+1…`).

### 2. Copy the Account SID  *(Mike)*
Twilio Console dashboard → copy the **Account SID** (`AC…`). This is the Basic-auth
username and the path segment in the Messages endpoint. It is **not a secret**.

### 3. Get / rotate the Auth Token  *(Mike)*
Twilio Console → Account → **API keys & tokens** → copy the **Auth Token**. Prefer
creating a **secondary** Auth Token you can rotate without downtime (see rotation
runbook). This is the one secret.

### 4. Push the secret + choose the sending identity  *(Mike, from `crm/`)*
```bash
wrangler secret put TWILIO_AUTH_TOKEN --config worker/wrangler.jsonc
```
Set the non-secret identifiers in `wrangler.jsonc` `vars` (or push as plain vars):
```jsonc
// worker/wrangler.jsonc → "vars"
"TWILIO_ACCOUNT_SID": "AC................................",
"TWILIO_MESSAGING_SERVICE_LVLUP": "MG................................",
"TWILIO_MESSAGING_SERVICE_GONINJA": "MG................................",
// Shared fallback when a brand var above is empty. Leave empty to fail closed.
"TWILIO_MESSAGING_SERVICE_SID": ""
```

### 5. Test send BEFORE flipping the gate  *(Mike)*
Keep `AUTOMATION_DELIVERY_ENABLED=0`. Confirm a send works out-of-band first — e.g.
the Twilio Console **Messaging → Try it out → Send an SMS**, or a one-off `curl` with
the token (to your own phone):
```bash
curl -X POST "https://api.twilio.com/2010-04-01/Accounts/$TWILIO_ACCOUNT_SID/Messages.json" \
  -u "$TWILIO_ACCOUNT_SID:$TWILIO_AUTH_TOKEN" \
  --data-urlencode "To=+1608YYYYYYY" \
  --data-urlencode "MessagingServiceSid=$TWILIO_MESSAGING_SERVICE_SID" \
  --data-urlencode "Body=LVLUP test — reply STOP to opt out"
```
A `201` with a `{"sid":"SM…","status":"queued"}` and the text arriving on the handset
(not silently filtered) is the signal the campaign/number is correctly linked.

### 6. Flip the gate — the comms cutover  *(Mike, deliberate)*
Only after 1–5 pass:
```jsonc
// worker/wrangler.jsonc → "vars"
"AUTOMATION_DELIVERY_ENABLED": "1"
```
and redeploy. This single flag also turns on email and the automation engine, so flip
it only when **every** channel's go-live steps are done. Until this is `1`, `sendSms`
refuses with `sms_delivery_disabled` and touches no network.

---

## Consent — enforced in code, not optional

`sendSms` enforces consent at the choke point so a caller cannot skip it:

- **Hard suppression** (a prior STOP, a carrier block, or an "unsubscribe from
  everything" flag) blocks **every** SMS, transactional included → `recipient_suppressed`.
- **Marketing** SMS additionally requires a live opt-in
  (`notification_preferences.marketing = true`, not revoked). Without it →
  `marketing_opt_out`, even when the gate is on. This reuses the same
  `marketingSuppressed` rule email and the automation engine already apply.
- **Transactional** SMS (receipt, failed-payment, waiver, booking confirmation) is
  **exempt** from the opt-in requirement but still blocked by a hard suppression.

`com-transactional` and `com-connect` must set `kind: 'marketing' | 'transactional'`
on every send and pass the recipient's `marketingOptIn` / `hardSuppressed` state.

### STOP / HELP compliance (10DLC / CTIA)

Full **inbound** STOP/HELP/unsubscribe handling — the webhook that flips a number to
suppressed and the carrier-side auto-replies — is the separate **`com-consent`** item.
What matters for this adapter:

- Twilio provides **default STOP/HELP keyword handling** per Messaging Service (and
  sends the standard opt-out/help replies). Keep it **on** so a STOP is honored at the
  carrier even before `com-consent` wires the inbound webhook into our suppression
  state.
- Every **marketing** message must carry opt-out language (e.g. "Reply STOP to opt
  out") and, where required, the program name and message-frequency/"msg & data rates"
  disclosure. That is template work in `com-connect`; the adapter does not add it.
- Until `com-consent` lands, pass `hardSuppressed` from whatever opt-out state exists
  so the outbound gate still honors a known STOP. Default `false`.

---

## Safety summary

- **Default OFF.** No SMS is sent unless `AUTOMATION_DELIVERY_ENABLED=1`. Gate off ⇒
  `sendSms` throws `sms_delivery_disabled` with **no network**.
- **No real credentials are committed.** `TWILIO_AUTH_TOKEN` is a `wrangler secret`; it
  is sent only as the Basic-auth password of the actual POST and is redacted from every
  response and log (name contains `TOKEN`). The Account SID / Messaging Service SID /
  from-numbers are non-secret identifiers.
- **No recipient PII or token in errors/logs.** A Twilio error maps to a `CrmError`
  carrying only the HTTP status and Twilio's numeric error `code` — never the raw
  `message`, the recipient number, or the Auth Token.
- **Consent is mandatory** and enforced at the single choke point; marketing requires a
  live opt-in and any hard suppression blocks everything.

---

## Inbound STOP / START / HELP webhook (com-consent)

The receive-side half of SMS consent. Twilio POSTs every inbound text to
`POST /v1/webhooks/twilio-inbound` (`src/sms-inbound.ts`). A STOP keyword
hard-suppresses the sender's number in the unified store (`message_suppressions`,
migration 033); START lifts it; HELP is a no-op. It sends nothing and holds no card
data.

- **Keywords.** STOP family: `STOP`, `STOPALL`, `UNSUBSCRIBE`, `CANCEL`, `END`,
  `QUIT` → `suppress(sms, From)`. START family: `START`, `YES`, `UNSTOP` →
  `unsuppress(sms, From)`. `HELP`/`INFO` → no state change (the carrier auto-replies
  for a registered 10DLC campaign, so we do not send our own reply). Matching is
  case-insensitive and lenient ("STOP please" counts).
- **Disabled without the token.** The route returns **404 unless `TWILIO_AUTH_TOKEN`
  is set** — it reuses the Auth Token as the `X-Twilio-Signature` HMAC-SHA1 key. It is
  NOT gated by `AUTOMATION_DELIVERY_ENABLED`: consent must be honored even while
  outbound sending is still off, so set the token before the number goes live.
- **Signature.** `X-Twilio-Signature = base64(HMAC-SHA1(authToken, fullUrl +
  each POST param name+value concatenated in alphabetical order of the names))`. The
  handler recomputes over the parsed form params + the configured URL and compares
  **constant-time BEFORE any write**; a mismatch is 401. `fullUrl` must be the exact
  URL Twilio is configured to POST to — if a proxy rewrites the host/scheme the
  Worker observes, set `TWILIO_INBOUND_WEBHOOK_URL` to the public URL so the base
  matches what Twilio signed.
- **Response.** Empty TwiML (`<Response></Response>`) with 200, so no duplicate reply
  is sent. Repeated STOPs are idempotent (the store upserts).
- **Keep Twilio's own STOP handling ON** at the Messaging Service. For 10DLC the
  carrier honors STOP at the network layer regardless of this endpoint; this webhook
  is how the CRM *learns* about it so its own sends also stop.

### What Mike sets in Twilio

1. In the Messaging Service (or the number's Messaging config), set the inbound
   webhook ("A MESSAGE COMES IN") to `https://<api-host>/v1/webhooks/twilio-inbound`
   (HTTP POST).
2. Ensure `TWILIO_AUTH_TOKEN` is set as a `wrangler secret` (it already is for
   outbound). That alone enables the inbound route.
3. If the public URL differs from what the Worker sees behind a proxy, set
   `TWILIO_INBOUND_WEBHOOK_URL` to the exact public URL.
4. Leave Twilio's default Advanced Opt-Out ON so carrier-level STOP still applies.
