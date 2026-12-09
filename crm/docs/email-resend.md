# Resend Email — Setup & Go-Live Runbook

**Status: adapter wired, flag off.** This file provisions nothing, verifies no
domain, and sets no secret. Transactional email (receipts, notices, confirmations,
staff codes) goes through `deliverOutbound` and stays off until
`EMAIL_DELIVERY_ENABLED=1`. Journey mail still uses `AUTOMATION_DELIVERY_ENABLED`,
which stays `0`. See [docs/crm/OUTBOUND.md](../../docs/crm/OUTBOUND.md). Every
account, DNS, and key step below is **Mike's**.

> **Mike already uses Resend** for his other venture (Junbi). The LVLUP / Go Ninja
> sending domains can be **added to that same Resend account** (Resend supports many
> verified domains per account); a separate account is optional, not required.

> Resend's exact DNS record hostnames and values are generated **per domain** and can
> change. Treat every record below as the shape to expect, and **confirm the current
> specifics in the Resend dashboard** (Domains → your domain) before you create them.
> Marked *(confirm in Resend)* where it matters.

---

## What the code already does (shipped here, gated off)

| Piece | File | Role |
|---|---|---|
| Provider-agnostic choke point `sendEmail` | [`crm/src/email-send.ts`](../src/email-send.ts) | The **single** place any email goes out. Enforces the delivery gate, recipient validity, and consent (marketing vs transactional). No network when the gate is off. |
| `EmailSender` interface | `crm/src/email-send.ts` | `(msg) => Promise<{ providerMessageId }>`. Any provider slots in behind this. |
| Resend adapter `sendViaResend` / `resendSender` | [`crm/src/email-resend.ts`](../src/email-resend.ts) | POSTs to `https://api.resend.com/emails` with `Authorization: Bearer <RESEND_API_KEY>`; parses `id` → `providerMessageId`; maps a non-2xx/error body to a `CrmError` with **no key or recipient PII**. |
| `fromAddressFor(env, brand)` | `crm/src/email-send.ts` | Resolves the per-brand verified from-address (`RESEND_FROM_LVLUP` / `RESEND_FROM_GONINJA`, default `RESEND_FROM`). |

**Not in this item:** wiring the Day 7 / 14 / 30 sequences or transactional emails
(receipts, failed-payment, waiver) to call `sendEmail`. That is `com-connect` /
`com-transactional`. This item is the adapter + config + runbook only.

The gate is the existing `AUTOMATION_DELIVERY_ENABLED` flag (shared with the
automation engine), which **MUST stay `0`** until the steps below are done. See
[`secrets-and-env.md`](secrets-and-env.md) for where each value lives.

---

## Config surface

| Name | Bucket | Where | Notes |
|---|---|---|---|
| `RESEND_API_KEY` | **(b) secret** | `wrangler secret put` | `re_...` sending key. Never in git or `vars`. Redacted everywhere (name ends in `_KEY`). |
| `RESEND_FROM` | (a) config | `wrangler.jsonc` vars or `.dev.vars` | Shared default verified from-address. Non-secret. |
| `RESEND_FROM_LVLUP` | (a) config | same | LVLUP-brand verified from-address. Falls back to `RESEND_FROM`. |
| `RESEND_FROM_GONINJA` | (a) config | same | Go Ninja-brand verified from-address. Falls back to `RESEND_FROM`. |
| `AUTOMATION_DELIVERY_ENABLED` | (a) config | `wrangler.jsonc` vars | The send gate. **Stays `0`** until a verified domain + a passing test send. |

A from-address is a **verified identity, not a key** — safe to commit as a `var`. The
API key is the only secret.

---

## Go-live steps — all Mike's

### 1. Add & verify the sending domain(s) in Resend  *(Mike)*
Decide the sending domains. A dedicated **subdomain** is recommended (e.g.
`mail.lvlupma.com`) so the marketing/transactional reputation is isolated from the
root domain's own mail.

1. Resend dashboard → **Domains → Add Domain** → enter the domain (e.g.
   `mail.lvlupma.com`). Repeat for Go Ninja's domain.
2. Resend shows the DNS records to add. Add them at the DNS provider for each domain
   (step 2), then click **Verify** in Resend. Verification is not instant — DNS can
   take minutes to hours to propagate.

### 2. Add the DNS records  *(Mike, at the DNS provider)*
Resend generates these **per domain**; copy the exact host/value from the dashboard.
The shapes to expect *(confirm in Resend)*:

| Purpose | Type | Host (example) | Value (example) |
|---|---|---|---|
| **SPF** (envelope sender) | `TXT` | `send.mail.lvlupma.com` *(confirm)* | `v=spf1 include:amazonses.com ~all` *(confirm — Resend sends via its own infra)* |
| **MX** (for the SPF/bounce subdomain) | `MX` | `send.mail.lvlupma.com` *(confirm)* | `feedback-smtp.<region>.amazonses.com` priority `10` *(confirm)* |
| **DKIM** (signing) | `TXT` or `CNAME` | `resend._domainkey.mail.lvlupma.com` *(confirm)* | the long public key / CNAME target Resend shows *(confirm)* |
| **DMARC** (policy) | `TXT` | `_dmarc.mail.lvlupma.com` | start at `v=DMARC1; p=none; rua=mailto:dmarc@lvlupma.com` then tighten to `p=quarantine` → `p=reject` once clean |

Notes:
- **DKIM is the one Resend requires** to send; SPF + a DMARC record are strongly
  recommended for deliverability and are effectively required by major inbox
  providers. Use the **exact** records Resend prints — do not hand-type the DKIM key.
- If the root domain already has an SPF record, do **not** add a second root SPF;
  using a dedicated send **subdomain** (as above) sidesteps that entirely.
- DMARC should point `rua` at a mailbox you actually read.

### 3. Create the API key  *(Mike)*
Resend dashboard → **API Keys → Create** → **Sending access** scope → copy the
`re_...` value (shown once).

### 4. Push the key + choose from-addresses  *(Mike, from `crm/`)*
```bash
wrangler secret put RESEND_API_KEY --config worker/wrangler.jsonc
```
Set the from-addresses to identities **on the verified domain(s)** — e.g.
`"LVLUP Martial Arts <noreply@mail.lvlupma.com>"` and the Go Ninja equivalent.
Put them in `wrangler.jsonc` `vars` (they are non-secret) or push as plain vars:
```jsonc
// worker/wrangler.jsonc → "vars"
"RESEND_FROM": "LVLUP <noreply@mail.lvlupma.com>",
"RESEND_FROM_LVLUP": "LVLUP Martial Arts <noreply@mail.lvlupma.com>",
"RESEND_FROM_GONINJA": "Go Ninja <noreply@mail.goninja...>"
```
Each `from` address's domain must be verified in Resend or the send is rejected.

### 5. Test send BEFORE flipping the gate  *(Mike)*
Keep `AUTOMATION_DELIVERY_ENABLED=0`. Confirm a send works out-of-band first — e.g.
Resend's dashboard **Send test**, or a one-off `curl` with the key:
```bash
curl -X POST https://api.resend.com/emails \
  -H "Authorization: Bearer $RESEND_API_KEY" \
  -H "Content-Type: application/json" \
  --data '{"from":"LVLUP <noreply@mail.lvlupma.com>","to":"you@yourdomain.com","subject":"Resend test","text":"hello"}'
```
A `200` with an `{"id":"..."}` and the mail landing in the inbox (not spam) is the
signal the domain is correctly authenticated.

### 6. Flip the gate — the comms cutover  *(Mike, deliberate)*
Only after 1–5 pass:
```jsonc
// worker/wrangler.jsonc → "vars"
"AUTOMATION_DELIVERY_ENABLED": "1"
```
and redeploy. This is also what `com-connect` relies on to actually send the
sequences. Until this is `1`, `sendEmail` refuses with `email_delivery_disabled` and
touches no network.

---

## Consent — enforced in code, not optional

`sendEmail` enforces consent at the choke point so a caller cannot skip it:

- **Hard suppression** (a hard unsubscribe / bounce / complaint suppression) blocks
  **every** email, transactional included → `recipient_suppressed`.
- **Marketing** email additionally requires a live opt-in
  (`notification_preferences.marketing = true`, not revoked). Without it →
  `marketing_opt_out`, even when the gate is on. This reuses the same
  `marketingSuppressed` rule the automation engine already applies.
- **Transactional** email (receipt, failed-payment, waiver, booking confirmation) is
  **exempt** from the opt-in requirement but still blocked by a hard suppression.

`com-transactional` and `com-connect` must set `kind: 'marketing' | 'transactional'`
on every send and pass the recipient's `marketingOptIn` / `hardSuppressed` state.
The opt-in source is `notification_preferences` (see
[`forms.ts`](../src/forms.ts) and `familyMarketingOptIn` in
[`automation-run.ts`](../src/automation-run.ts)).

CAN-SPAM / deliverability reminders for the template work in `com-connect`: every
**marketing** email needs a working unsubscribe and a physical mailing address;
transactional messages should not carry marketing content.

---

## Safety summary

- **Default OFF.** No email is sent unless `AUTOMATION_DELIVERY_ENABLED=1`. Gate off ⇒
  `sendEmail` throws `email_delivery_disabled` with **no network**.
- **No real key is committed.** `RESEND_API_KEY` is a `wrangler secret`; the key is
  sent only in the POST `Authorization` header and is redacted from every response
  and log.
- **No recipient PII in errors/logs.** A provider error maps to a `CrmError` carrying
  only the HTTP status and the provider's machine error name — never the raw message.
- **Consent is mandatory** and enforced at the single choke point.

---

## One-click unsubscribe (com-consent)

Marketing email carries RFC 2369 / RFC 8058 unsubscribe headers so Gmail and Apple
Mail show a native unsubscribe control. `sendEmail` adds them to a `kind: 'marketing'`
send only — a transactional receipt keeps flowing — and Resend forwards them via its
`headers` field (`src/email-resend.ts`).

- **Headers.** `List-Unsubscribe: <mailto:…?subject=unsubscribe>, <https://<base>/v1/unsubscribe?t=…>`
  and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. The https entry needs
  `CRM_PUBLIC_BASE_URL`; the mailto entry needs `UNSUBSCRIBE_MAILTO`; each is emitted
  only when configured.
- **Token.** Per-recipient, HMAC-signed with `CRM_TOKEN_SECRET` (the photo-sign
  pattern, but non-expiring so an old email's link still works). It carries the
  channel, the normalized address, and a scope; a tampered address fails verification.
- **Endpoint.** `GET|POST /v1/unsubscribe?t=<token>` (`src/unsubscribe.ts`): verify the
  token, then `scope=all` → a HARD email suppression (`message_suppressions`, blocks
  transactional too) or `scope=marketing` → revoke the softer
  `notification_preferences.marketing` only. An unsigned/forged token does nothing
  (400). A human GET gets an HTML confirmation; the RFC-8058 one-click POST gets JSON.
- **Honored on every path.** Once suppressed, `sendEmail` refuses that address for
  every kind, because the choke point consults the store via its `checkSuppressed`
  dep (wired in `automation-run.ts` and `transactional.ts`).

### What Mike sets

- `CRM_PUBLIC_BASE_URL` (e.g. `https://api.lvlupma.com`) and `UNSUBSCRIBE_MAILTO`
  (e.g. `unsubscribe@mail.lvlupma.com`, a mailbox a human/automation can watch).
- Nothing else — the token secret is the existing `CRM_TOKEN_SECRET`.
