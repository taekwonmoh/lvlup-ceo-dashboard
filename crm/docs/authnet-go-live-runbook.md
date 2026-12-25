# Authorize.net Production Go-Live / Certification Runbook

**Status: documentation only.** This file changes no application code and flips no
flag. It is the procedure for whoever runs the GymDesk → CRM payment cutover.

**The code as shipped cannot charge a real card.** Every piece below targets the
Authorize.net **sandbox** endpoint only, and the whole stack is gated OFF by default.
Flipping to live is the separate, final `pay-gates` step and is **gated on the
owner's (Mike's) explicit sign-off** — see [§5](#5-go-live-cutover-sequence). Because
the code *hard-refuses* live mode (there is no production endpoint constant in
`crm/src/authorize.ts` and `authorizeMode()` throws before any network call),
`pay-gates` also entails real code changes to permit live, reviewed separately.

Payment PRs this runbook ties together (all merged to `main`, all sandbox-only,
all gated off):

| PR | What it shipped |
|----|-----------------|
| [#132](https://github.com/taekwonmoh/lvlup-ceo-dashboard/pull/132) | Real sandbox charge path — `submitCharge` / `attemptCharge` |
| [#133](https://github.com/taekwonmoh/lvlup-ceo-dashboard/pull/133) | Accept.js capture → stored CIM profile — `createCimProfile`, `card-guard.ts`, `payment_profiles` |
| [#134](https://github.com/taekwonmoh/lvlup-ceo-dashboard/pull/134) | Recurring tuition charge run — `runScheduledCharges`, migration `028_billing_charge_runs` |
| [#135](https://github.com/taekwonmoh/lvlup-ceo-dashboard/pull/135) | Dunning / retry ladder — `dunning-run.ts`, `dunning.ts`, migration `029_billing_dunning` |
| [#136](https://github.com/taekwonmoh/lvlup-ceo-dashboard/pull/136) | Inbound webhook reconciliation — `authnet-webhook.ts`, migration `030_billing_webhook_events` |
| [#137](https://github.com/taekwonmoh/lvlup-ceo-dashboard/pull/137) | Masked card-on-file read — `fetchCustomerProfile` |

> Where this runbook states a test card number, response code, or Authorize.net
> dashboard label, **confirm the current value against Authorize.net's own docs**
> before you rely on it — those values drift. They are marked *(confirm)* below.

---

## 1. Architecture of the sandbox payment stack

Six shipped pieces, in the order money would flow:

```
  Member browser (crm/ui/member.js)
    └─ Accept.js (sandbox jstest.authorize.net/v1/Accept.js)
         tokenizes the PAN in-browser → opaque data token
         (the card number never reaches our server)
                │  POST opaque token only
                ▼
  (2) CAPTURE → VAULT      createCimProfile (authorize.ts)
         POST createCustomerProfileRequest to the sandbox
         → { customerProfileId, customerPaymentProfileId }
         storeVaultedProfile (payment-link.ts) → payment_profiles row
                │
                ▼
  (3) RECURRING CHARGES    runScheduledCharges (recurring-billing.ts)
         per due membership → selectCimProfile → attemptCharge
         → records outcome in billing_charge_runs (migration 028)
            charged | failed | payment_method_missing | skipped_already_charged | dry_run
                │ (failed)                              │ (settle / reversal)
                ▼                                       │
  (4) DUNNING LADDER       dunning-run.ts / dunning.ts   │
         advanceDunning → billing_dunning (migration 029)│
         retries day 0 / +3 / +7 / +14, then exhausted   │
                                                          ▼
  (5) INBOUND WEBHOOKS     handleAuthnetWebhook (authnet-webhook.ts)
         Authorize.net → POST /v1/webhooks/authnet
         verify X-ANET-Signature (HMAC-SHA512) → store in
         billing_webhook_events (migration 030) → reconcile:
         settle → confirmed; refund/void/returned/held → reopen dunning

  (6) MASKED READ          fetchCustomerProfile (authorize.ts)
         GET /v1/me/payment-methods → brand •••• last4 · exp MM/YY
         (read-only; no PAN ever returned or logged)
```

Charge path (1) `charge-gate.ts` wraps `submitCharge`; `card-guard.ts`
(`findCardPayload` / `CARD_KEYS`) refuses any raw card number server-side on every
write path. The vault (2), recurring run (3), dunning (4), webhook (5), and read
(6) all reuse that same gate and the same `payment_profiles` rows.

---

## 2. Every env var / flag

All server flags are worker secrets (never committed). The two Accept.js values are
**public** client-side config. Gate behavior below is quoted from the code.

| Var | What it does | Default | Exact gate behavior when unset / wrong |
|-----|--------------|---------|----------------------------------------|
| `AUTHORIZENET_MODE` | Selects sandbox vs live. | `sandbox` (via `(env.AUTHORIZENET_MODE \|\| 'sandbox')`) | `authorizeMode()` in `authorize.ts`: a value other than `sandbox` that is not `live` → `CrmError(400,'bad_mode')`. `live` → throws (see next row). |
| `AUTHORIZENET_LIVE` | Must be `1` even to *acknowledge* live. The code still refuses to call live. | unset | In `authorizeMode()`: `mode==='live' && env.AUTHORIZENET_LIVE !== '1'` → `CrmError(403,'live_disabled','… AUTHORIZENET_LIVE=1 is required even to acknowledge live mode.')`. If `mode==='live'` *and* `LIVE==='1'` → `CrmError(403,'live_network_disabled','Live mode was acknowledged. This build still does not call Authorize.net.')`. **There is no live endpoint constant — live can never reach the network in this build.** |
| `BILLING_CHARGES_ENABLED` | Master kill switch for anything that moves money (charge, vault a card, recurring run). | unset (off) | `submitCharge` / `createCimProfile` (authorize.ts) and `guardCharge` (charge-gate.ts): `!env \|\| env.BILLING_CHARGES_ENABLED !== '1'` → **synchronous** `CrmError(403,'charges_disabled')` before any network. `runScheduledCharges` marks every due item `dry_run` and never calls `attemptCharge`. **Not** required for the masked read (§ `fetchCustomerProfile`). |
| `AUTHORIZENET_API_LOGIN_ID` | Sandbox merchant API Login ID used on the real POST. | unset | Missing either credential → `CrmError(500,'gateway_credentials_missing')` before the POST, in `submitCharge` / `createCimProfile` / `fetchCustomerProfile`. |
| `AUTHORIZENET_TRANSACTION_KEY` | Sandbox merchant Transaction Key. Secret. | unset | As above. Only ever sent on the real POST; in every preview / log request `buildChargeProfileRequest`/`buildGetCustomerProfileRequest` default it to the `[secret]` placeholder, and the worker auto-redacts it (`_KEY` rule). |
| Accept.js **public client key** | Client-side tokenization key. Read by `member.js` from `window.CRM_ACCEPT.clientKey` via `CrmUi.acceptConfig()`. | unset → fixture-token fallback (preview still works, nothing stored) | `member.js` ~L1044: `Accept.dispatchData({ authData: { clientKey, apiLoginID }, cardData })`. **Public** value — NOT the transaction key. |
| Accept.js **api login id** | Client-side, paired with the client key for `dispatchData`. Read from `window.CRM_ACCEPT.apiLoginId`. | unset → fixture-token fallback | Same `authData` object. Public. |
| `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` | HMAC key for inbound `X-ANET-Signature` verification. | unset | `handleAuthnetWebhook` (authnet-webhook.ts): no key → **route answers 404** (`not_found`) and exposes nothing. With a key, a bad signature → 401 `bad_signature` before any parse or side-effect. |
| `BILLING_CHARGE_SINK` | Test hook. When `=== 'mock'`, `prepareCharge` / `prepareCreateProfile` hand the built request to an injected `sink` instead of the network. | unset | Only fires on `prepareCharge`/`prepareCreateProfile` (the no-network preview builders), never on `attemptCharge`/`submitCharge`. Harmless in production; leave unset. |

The source types are `SubmitChargeEnv` (`authorize.ts`) and `ChargeEnv`
(`charge-gate.ts`) — both carry `AUTHORIZENET_MODE`, `AUTHORIZENET_LIVE`,
`BILLING_CHARGES_ENABLED`, `AUTHORIZENET_API_LOGIN_ID`,
`AUTHORIZENET_TRANSACTION_KEY`, the per-account `__<ACCOUNT>` variants (below), and
`ChargeEnv` adds `BILLING_CHARGE_SINK`.

### 2.1 Six merchant accounts (multi-account routing)

There are **six** Authorize.net accounts, one per school. The canonical map is
`MERCHANT_ROUTES` in `crm/src/billing.ts` (and mirrored for display in
`financials.ts` `MERCHANT_META` and in the front-end `CrmUi.merchantAccountFor`):

| Account id | School that drafts on it |
|------------|--------------------------|
| `waunakee` | LVLUP Waunakee |
| `eastmad` | LVLUP East Madison |
| `verona` | LVLUP Verona |
| `deforest` | LVLUP DeForest |
| `goninja_waunakee` | Go Ninja Waunakee (`goninjaW`) |
| `goninja_verona` | Go Ninja Verona (`goninjaV`) |

Every charge, refund, and card-vault is routed to the correct account from the
member's school: `merchantAccountFor(locationId).merchantLocationId` →
`submitCharge`/`submitRefund`/`createCimProfile` resolve that account's
credentials. `recurring-billing` passes the member's `locationId` automatically;
`member-billing` self-pay/card routes to the account the stored CIM profile already
lives under.

**Per-account credential vars** — suffix the base var with `merchantEnvSuffix`
(uppercased account id, underscores kept). The unsuffixed base var is the
fallback for any account with no suffixed var (so a single-account setup still
works). Names only. Values stay out of git. The six slots are:

- `AUTHORIZENET_API_LOGIN_ID__WAUNAKEE`, `__EASTMAD`, `__VERONA`, `__DEFOREST`, `__GONINJA_WAUNAKEE`, `__GONINJA_VERONA`
- `AUTHORIZENET_TRANSACTION_KEY__WAUNAKEE`, `__EASTMAD`, `__VERONA`, `__DEFOREST`, `__GONINJA_WAUNAKEE`, `__GONINJA_VERONA`
- `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__WAUNAKEE`, `__EASTMAD`, `__VERONA`, `__DEFOREST`, `__GONINJA_WAUNAKEE`, `__GONINJA_VERONA`

`merchantCredentials(env, merchantLocationId)` in `authorize.ts` does the lookup;
a missing credential for a routed account **fails closed** with
`gateway_credentials_missing` (it never falls through to another account's keys).

**Webhooks** — each account has its own Signature Key. Two supported setups:
1. One shared endpoint `POST /v1/webhooks/authnet`: set every account's
   `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__<ACCOUNT>` (and/or the global). A delivery
   is accepted if it verifies against **any** configured key (`webhookSignatureKeys`).
2. Per-account endpoint `POST /v1/webhooks/authnet/<account>`: only that account's
   `__<ACCOUNT>` key (plus the global fallback) is tried. Register each account's
   webhook at its own path.

**Accept.js (public, client-side)** — a card must be tokenized with the **same**
account's public keys it will be vaulted into. `window.CRM_ACCEPT` accepts either
the single-account `{ clientKey, apiLoginId }` or a multi-account shape:
`{ default: {clientKey, apiLoginId}, byAccount: { waunakee:{…}, eastmad:{…}, verona:{…}, deforest:{…}, goninja_waunakee:{…}, goninja_verona:{…} } }`.
`CrmUi.acceptConfig(merchantLocationId)` picks the member's account; `member.js`
passes the account the member's card/home school resolves to.

---

## 3. Sandbox certification procedure

Goal: exercise every gated path end-to-end against the Authorize.net **sandbox**
and record the expected outcome of each, before anyone considers production.

### 3.0 Get sandbox credentials

1. Create a free Authorize.net **sandbox** account at
   `https://developer.authorize.net/hello_world/sandbox.html` *(confirm current URL)*.
2. In the sandbox merchant interface collect:
   - **API Login ID** → `AUTHORIZENET_API_LOGIN_ID`
   - **Transaction Key** → `AUTHORIZENET_TRANSACTION_KEY` (Account → Settings →
     Security Settings → **API Credentials & Keys** → New Transaction Key) *(confirm)*
   - **Public Client Key** → Accept.js `clientKey` (same API Credentials & Keys
     page → **Manage Public Client Key**) *(confirm)*
   - **Signature Key** → `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` (same page → New
     Signature Key) *(confirm)*
3. Set the worker secrets: `BILLING_CHARGES_ENABLED=1`, `AUTHORIZENET_MODE=sandbox`,
   `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY`,
   `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY`. **Leave `AUTHORIZENET_LIVE` unset.**
4. Set client config on the member page:
   `window.CRM_ACCEPT = { clientKey: '<public client key>', apiLoginId: '<api login id>' }`.

### 3.1 (a) Accept.js capture → stored profile

- In the member app, open **Change card**, enter a sandbox test card, Save.
- Expect: Accept.js returns an opaque token; the browser POSTs **only** the token
  (card number never leaves the box); server `createCimProfile` → a
  `payment_profiles` row (`environment='sandbox'`, `link_status='confirmed'`).
- Re-saving the same card → Authorize.net `E00039` duplicate → handled as success
  with the existing `customerProfileId`.

### 3.2 (b) Charge the stored profile → approval

- Trigger `attemptCharge` against that profile for a non-trigger amount.
- Expect: Authorize.net approval, `responseCode` **1**, a `transactionId`, result
  `{ submitted:true, approved:true, mode:'sandbox', transactionId, responseCode, raw }`.

### 3.3 (c) Forced decline → specific gateway code

- Use Authorize.net's published sandbox triggers. Cards *(confirm all against
  Authorize.net's "Testing Guide")*:
  - Visa `4111 1111 1111 1111`, Mastercard `5424 0000 0000 0015`, Amex
    `370000000000002`, Discover `6011 0000 0000 0012` — any future expiry.
  - **Amount-based triggers**: certain charge amounts force a decline or error
    response code (e.g. the sandbox returns declines / AVS / CVV mismatches for
    specific dollar amounts) — look up the current amount → response-code table in
    Authorize.net's Testing Guide; do not assume a hard-coded amount here.
- Expect: a decline/error → `submitCharge` throws `CrmError` carrying the gateway
  code in `code` and `details.gatewayCode`; the row records `failed` with that
  `gatewayCode`.

### 3.4 (d) Recurring run charges + records

- Run `runScheduledCharges` with `BILLING_CHARGES_ENABLED=1` over a due membership
  that has a stored profile.
- Expect: approval → item `charged` + `transactionId`; the batch continues past any
  one decline (per-item try/catch); outcomes persisted to `billing_charge_runs`
  (migration 028). A second run on the same `invoiceNumber` → `skipped_already_charged`,
  no gateway call. A due membership with no usable profile → `payment_method_missing`.
- Sanity: with `BILLING_CHARGES_ENABLED` **unset**, the same run marks everything
  `dry_run` and touches no network.

### 3.5 (e) Forced failure drives the dunning ladder

- Make a due charge fail (decline trigger from 3.3), then advance the ladder.
- Expect, from `dunningSchedule(firstFailedOn)`:
  - attempt 1 → day 0, membership **active**
  - attempt 2 → day +3, membership **active**
  - attempt 3 → day +7, membership **past_due**
  - attempt 4 → day +14, membership **past_due** (final scheduled attempt)
  - after attempt 4 → record `exhausted`, membership `past_due` (terminal this cycle)
- A later approval → record `resolved`. `payment_method_missing` outcomes never move
  the ladder. State lands in `billing_dunning` (migration 029). No comms are sent
  (`send:false` throughout).

### 3.6 (f) Register the webhook + send an event

- Register the endpoint (see §4), then trigger / resend a sandbox event.
- Expect: `handleAuthnetWebhook` verifies `X-ANET-Signature`, dedupes on
  `notificationId`, stores to `billing_webhook_events` (migration 030), and
  reconciles: `authcapture.created` → period `confirmed`; a refund/void/returned/held
  on a `charged` period → reopen dunning (synthetic `failed`). A replayed event →
  `200` no-op (dedupe). A bad signature → `401 bad_signature`. No key set → `404`.

### 3.7 (g) Masked profile read shows the stored card

- Signed in as the member, load **Card on file** (`GET /v1/me/payment-methods`).
- Expect: `fetchCustomerProfile` returns a masked view — `Brand •••• 1111 · exp
  MM/YY · Default`. Only `last4` is derived from the gateway's already-masked
  `XXXX1111`; the raw body is never returned or logged. With no creds, it falls back
  to stored columns (brand + expiry; **no last4** — that column was dropped in
  migration 024). This read needs no `BILLING_CHARGES_ENABLED`.

---

## 4. Webhook registration

- **Endpoint URL**: `https://<host>/v1/webhooks/authnet`
  (route constant `isAuthnetWebhookPath` in `authnet-webhook.ts`:
  `POST` / `v1` / `webhooks` / `authnet`).
- **Where**: Authorize.net dashboard → Account → Settings → Business Settings →
  **Webhooks** → Add Endpoint *(confirm current menu path)*.
- **Event types to subscribe** — exactly the ones `classifyEvent` handles:
  - `net.authorize.payment.authcapture.created` → **settle** → period `confirmed`
  - `net.authorize.payment.refund.created` → **reversal** → reopen dunning
  - `net.authorize.payment.void.created` → **reversal** → reopen dunning
  - `net.authorize.payment.fraud.held` → **after_fail** → reopen dunning
  - `net.authorize.payment.fraud.declined` → **after_fail** → reopen dunning
  - `net.authorize.payment.returned` (eCheck) → **after_fail** → reopen dunning

  Any other event type → `unknown` → stored but `ignored_unknown`.
- **Signature key mapping**: the endpoint's **Signature Key** (Account → Settings →
  Security Settings → **API Credentials & Keys** → New Signature Key) is the value
  of the `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` worker secret. Authorize.net signs each
  delivery as `X-ANET-Signature: sha512=<HEX>` (uppercase HMAC-SHA512 of the raw
  body keyed by that Signature Key); `verifyWebhookSignature` recomputes it
  constant-time, tolerant of the `sha512=` prefix and hex case. **Absent key →
  route 404.**

---

## 5. Go-live cutover sequence

> **Documentation only.** This describes what the final `pay-gates` step performs.
> Flipping to live is **gated on the owner's (Mike's) explicit sign-off** and is
> **NOT done in this PR**. The current code **still hard-refuses live mode** (no
> production endpoint exists; `authorizeMode()` throws for `live`), so `pay-gates`
> must also include reviewed code changes to actually permit a live endpoint.

1. **Production credentials** — obtain the *production* Authorize.net API Login ID,
   Transaction Key, public Client Key, and Signature Key. Store them as worker
   secrets; never commit them; never paste them here.
2. **Authorize.net production certification** — complete Authorize.net's required
   production certification / go-live steps for the live account *(confirm current
   requirements with Authorize.net)*.
3. **Code change to permit live (separate review)** — add the production endpoint
   and relax the `authorizeMode()` live throw under its own flag. Review and merge
   this on its own; it is not part of the sandbox stack.
4. **Ordered flag flip** (after sign-off, in this order):
   1. Register the **production** webhook endpoint and set
      `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY` to the production Signature Key.
   2. Set production `AUTHORIZENET_API_LOGIN_ID` / `AUTHORIZENET_TRANSACTION_KEY`
      and the production Accept.js public config.
   3. `AUTHORIZENET_MODE=live`, `AUTHORIZENET_LIVE=1`.
   4. `BILLING_CHARGES_ENABLED=1` **last** — this is the switch that lets money move.
5. **Smoke test** — one real, small charge on a real card (staff card), confirm the
   approval, the `billing_charge_runs` row, the inbound `authcapture.created`
   webhook reconciling to `confirmed`, and the masked read showing the card. Refund
   that test charge.
6. **Rollback** — set `BILLING_CHARGES_ENABLED` back to unset (or `AUTHORIZENET_MODE`
   back to `sandbox`). The stack immediately returns to dry-run / sandbox: the gate
   throws `charges_disabled` before any network, `runScheduledCharges` goes back to
   `dry_run`, and nothing is charged. No deploy rollback is required to stop charging —
   the flag alone halts it.

---

## 6. Pre-flight checklist

```
Sandbox certification
[ ] Sandbox account created; API Login ID, Transaction Key, public Client Key, Signature Key collected
[ ] Worker secrets set: BILLING_CHARGES_ENABLED=1, AUTHORIZENET_MODE=sandbox, API_LOGIN_ID, TRANSACTION_KEY, WEBHOOK_SIGNATURE_KEY
[ ] AUTHORIZENET_LIVE left UNSET
[ ] window.CRM_ACCEPT = { clientKey, apiLoginId } set on member page (public values only)
[ ] (a) Accept.js capture → payment_profiles row stored (card number never left the browser)
[ ] (b) attemptCharge on that profile → approval, responseCode 1, transactionId
[ ] (c) decline trigger → failed + details.gatewayCode (values confirmed vs Authorize.net Testing Guide)
[ ] (d) runScheduledCharges → charged + billing_charge_runs row; re-run → skipped_already_charged; off → dry_run
[ ] (e) forced failure → dunning ladder day 0/+3/+7/+14 → exhausted; later approval → resolved (billing_dunning)
[ ] (f) webhook registered; event delivered; signature verified; billing_webhook_events row; reconcile correct; replay = 200 no-op
[ ] (g) GET /v1/me/payment-methods → masked Brand •••• last4 · exp MM/YY (no PAN logged)
[ ] npm test run where harness Postgres exists (DB suites; see PR notes — not runnable on dev Macs without OS postgres user)

Go-live (owner sign-off required — NOT this PR)
[ ] Owner (Mike) sign-off recorded
[ ] Production credentials obtained and stored as secrets (never committed)
[ ] Authorize.net production certification complete
[ ] Separately-reviewed code change to add live endpoint + relax authorizeMode live throw
[ ] Production webhook endpoint registered; WEBHOOK_SIGNATURE_KEY = production Signature Key
[ ] Flags flipped in order: webhook → creds → MODE=live + LIVE=1 → BILLING_CHARGES_ENABLED=1 (last)
[ ] Smoke test: one small real charge approved, reconciled, refunded
[ ] Rollback verified: unset BILLING_CHARGES_ENABLED → dry-run, no network
```

---

*Everything above is grounded in the merged sandbox code (PRs #132–#137). Test card
numbers, amount triggers, response codes, and Authorize.net dashboard menu paths are
marked “(confirm)” where they should be re-checked against Authorize.net's live docs
rather than trusted from this document.*
