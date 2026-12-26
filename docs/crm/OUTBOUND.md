# Outbound email and SMS

Wired and off. Go-live is **31 December 2026**. API keys are due **14 December 2026**. This pull request does not put a key in git, does not send a message, and does not apply a migration.

Nothing here is applied to Supabase project `xxyndswrierztzdbjvrd`, live Firebase, or GymDesk. Do not deploy the Worker from this change.

The journey catalog in [AUTOMATIONS-AND-MESSAGING.md](AUTOMATIONS-AND-MESSAGING.md) stays dry-run. `AUTOMATION_DELIVERY_ENABLED` stays `0`. Receipts, notices, confirmations, and staff codes use their own flags.

## What sends

| Kind | When | Channels |
|---|---|---|
| `receipt` | A payment is recorded | Email, SMS |
| `payment_failed` | A decline. Copy says the charge retries **once**, 3 days later (`BILLING_DECLINE_RETRY_DELAY=3d`). After that retry fails, the copy says it was the one automatic retry. | Email, SMS |
| `booking_confirmation` | A class is booked | Email, SMS |
| `trial_confirmation` | A trial is booked | Email, SMS |
| `staff_2fa` | A staff sign-in code. Not held for quiet hours. Not blocked by a member opt-out. The code is not written to the log. Email goes only to the signed-in staff address. A texted code stays on the allowlist until a staff mobile is stored on the login. | Email, SMS |

`POST /v1/outbound/messages` renders the template on the server. Callers do not send a free-form body. `GET /v1/outbound/status` shows the flags, the six From lines, and whether SMS identity is configured. It does not show a key or a number.

Providers: Resend (`crm/src/email-resend.ts`) and Twilio (`crm/src/sms-twilio.ts`), behind `deliverOutbound` in `crm/src/outbound.ts`.

## Flags (all default off)

| Var | Default | Go-live |
|---|---|---|
| `EMAIL_DELIVERY_ENABLED` | `0` | `1` on 31 Dec, after a test send to the allowlist |
| `PAYMENT_RECEIPTS_ENABLED` | `0` | Every receipt email: one-time purchases, refunds, and the tuition receipts parents asked for. Also needs `EMAIL_DELIVERY_ENABLED`. See **Receipts and declined notices** below. |
| `PAYMENT_DECLINE_NOTICES_ENABLED` | `0` | Declined tuition notices, one for each declined try. Also needs `recurring_billing_config.decline_notices`, which turns on by itself when billing goes live. |
| `PAYMENT_DECLINE_SMS_ENABLED` | `0` | The same decline notice by text. Also needs `SMS_DELIVERY_ENABLED`. |
| `PAYMENT_DUNNING_ENABLED` | `0` | Retry schedule `BILLING_RETRY_DAYS` (default `3,7`) and a staff task. Off keeps the single `BILLING_DECLINE_RETRY_DELAY` retry. |
| `STAFF_REFUNDS_ENABLED` | `0` | Emergency stop for card refunds. They also need "Allow card refunds" turned on by an owner in Billing settings. |
| `SMS_DELIVERY_ENABLED` | `0` | `1` on 31 Dec, after a test send to the allowlist |
| `OUTBOUND_MODE` | `test` | `live` on 31 Dec, on the production Worker only |
| `AUTOMATION_DELIVERY_ENABLED` | `0` | Leave `0`. This is the journey catalog, not these templates. |
| `PUSH_DELIVERY_ENABLED` | `0` | Leave `0` |
| `WEBHOOK_DELIVERY_ENABLED` | `0` | Leave `0` |
| `QUIET_HOURS_START` / `QUIET_HOURS_END` | `21:00` / `08:00` | America/Chicago. Member SMS inside the window is logged `deferred` and sent by `POST /v1/outbound/flush` after the end. Email is not held. |

`0`, unset, and any value other than `1` are off. Off means the provider is not called.

## Receipts and declined notices

- **One-time purchases** (register, single charge, plan payment, event, party, lesson, tuition paid once; card, cash, or check) always email one receipt to the paying parent, or to the email an online buyer gave. A refund or a canceled charge emails its own, for tuition too: to whoever paid, and to every parent in that family with tuition receipts on, one email for each address. A payment that was canceled or given back in full before its receipt went out sends no receipt, and one that was given back in part shows how much. No family or school setting turns this off. When an online event receipt does not go out, nobody at a desk sees it, so the morning job tries again and gives staff one task if it still cannot. Code: `crm/src/sale-receipt.ts`.
- **Signed up for an event** always emails whoever signed up, or the family when staff did it: who, what, when, and where, and for a paid event the receipt in the same email. The waitlist gets its own words. Same switch as receipts (`PAYMENT_RECEIPTS_ENABLED`), and no family or school setting turns it off. Imports, sign-ups made while the switch was off, belt tests, private lessons, and birthday parties send none. The note that an email is owed is saved with the sign-up (`audit_log` `event_signup`, and a `sending` row with the key `event-signup:<id>`). When staff add somebody to an event that costs money, it waits for the desk payment, or goes out alone the next morning (`signup_emails` job). While a card payment for the spot is still being checked it waits, but not past the day before the event. Each address has its own key (`event-signup:<id>:<address hash>`), so a second try only reaches the one that missed it, and the desk gets a task when that fails too. The page and the register wait at most 8 seconds for the mail service after a payment, and the morning job sends what was left. A guest staff added who then pays online, or a guest on the waitlist, keeps the same roster row (matched by event, name, and email), so there is one spot and one email. When all of the money went back before the email went out, whoever still has the spot gets the sign-up email with no payment lines. When somebody on the payment was taken off first, the email says who the payment was for. An event with no brand and no school is sent from the family's own school. The public page only ever names the address that was typed. The address comes from the free class and party pages' own list. Code: `crm/src/event-signup-email.ts`.
- **Monthly tuition** receipts go only to parents who turned them on (`tuition_receipt_choices`, off for everyone at first). `GET` and `PUT /v1/me/receipts` for the parent (`sending` is false until receipts, declined notices, and email are all switched on, and the family page then says these emails have not started), `PUT /v1/desk/members/:id/guardians/:gid/receipts` for staff. A month the desk takes follows the same choice. A refund of tuition does not: the paying parent always gets it. When one email went to several parents and one of them did not get it, the desk is told, the next morning job sends it to that parent only, with the same key, and if it still cannot, staff get a task that names the parent. The cash and check form on a profile asks whether tuition is one month or paid once (`manual_payments.tuition_paid_once`). Tuition rung up at the register without picking the month is a one-time purchase.
- **Declined tuition** always emails the family, for each declined try and for a bank payment sent back later. When nobody can be reached, staff get a task. If a run stops before it told a family, the next live run does, before its charges (`sendLateDeclines`), or asks staff to call when the day of the next try has come. The returns check does the same for returned payments. A returned bank payment for a one-time purchase emails nobody, and its staff task says so and asks them to call. A tuition receipt the mail service did not take is tried again for 30 days, counted from the day the payment was saved, so a bill paid long after it was due still gets one. After 3 days staff get a task as well, and it closes if the receipt goes out later. The same is true when email is on and the mail service's key or the school's From address is missing: that is a failed receipt, not a skipped one, and that school also gets one task the first morning (`email-not-set-up:<school>`), which closes with the next receipt that goes out. Only email that is switched off on purpose stays quiet, and those receipts are not sent later. A parent whose address bounced gets no receipt, and staff get one task for that parent, not one a month. When staff press **Email receipt** first, the automatic receipt to that address is not sent. A family that was told their card expired, saved a new one, and was still not charged in time (the school's daily limit, a pause, or a bill that was declined before the card expired) becomes a staff task.
- **A saved card that has expired** is not tried. The family gets one email for that bill, behind the same switches, in the owner's own words (`renderExpiredCard` in `crm/src/transactional.ts`; do not reword it without him). It says "Once it's added, we'll collect the payment" and names no last day, so the CRM has to keep that true: the next morning run charges a new card while the bill is no more than `max_days_late` days late and the plan's next bill is not due yet. After that the bill waits under Billing, Billing run, Needs attention, says that the family has a payment method that works now, and an owner approves it. A bill the school's daily limit left is tried again each morning until it is late and then waits there too. One that is more than the whole limit is listed there right away. "Your Visa" is only for the parent whose card it is: the one who saved it, or the only parent in the family. Anybody else reads "the Visa". At a school that adds a card fee it says "plus the card fee". When nobody can be reached, staff get one task. A new card with the **same number** and a new date is charged too: see Same number, new date in [BILLING.md](BILLING.md). When the card is still expired the morning after somebody added one, or the bill is late and nobody did, staff get one task for the bill (`card-still-expired:<invoice>`), and it closes when a card is tried or the bill is done. **No saved card at all** is one staff task for the bill and no email. Neither happens for a school the CRM does not bill, a plan on hold or canceled, a bill of $0, or a family that pays in person.
- **Never twice.** One request takes a message before it sends it (a `sending` row in `transactional_messages`), and others asking at the same moment wait for it. When Resend is busy or its answer is lost, the CRM asks twice more within a second or two, with the same key. When a send stops half way or stays unclear, a later run sends it with the same key. Resend refuses a second email with one key for 24 hours, so 23 hours 55 minutes after the first time it was asked (`created_at` on the row) the CRM stops, and staff get a task instead. A task that a family was not told closes by itself when a later email about that bill goes out. It also closes when the bill is charged, paid, waived, or gone, and so does a task about no saved card. One call to Resend is given up after 10 seconds, which counts as unclear, and it is not asked again right then.
- The made-up addresses from the GymDesk load (`@placeholder.invalid`) are never written to. They count as no email on file.
- `manual_payments.receipt_status` says what happened. The `sale_receipts` morning job sends receipts for payments that were saved after the desk had its answer. `part_sent` means some of the parents who asked got it, and staff have a task for the others. Payments from before migration 195 say `before` and are only sent with the **Email receipt** button (Billing, Transactions). The morning job adds a staff task first and saves `receipt_status` last, so a run that stops half way looks at that payment again.
- `payment_receipt_settings` (the old per-school switch) is not used.
- Bounces come from Resend (`email.bounced`) to `/v1/webhooks/resend-inbound`. It needs `RESEND_WEBHOOK_SECRET`.

## Allowlist while parked or in test

`OUTBOUND_MODE` other than `live`, and `CRM_PARKED=1` even if mode is `live`, deliver only to `OUTBOUND_ALLOWED_RECIPIENTS`. That list is not `CRM_PARKED_ALLOWLIST` (the admin login list). Emails are compared case-insensitively. Phones are normalized to E.164. An empty list denies every recipient. Every other recipient is stored as `dropped` / `allowlist` and is not sent. Do not commit the list.

`OUTBOUND_MODE=redirect` rewrites every recipient to `OUTBOUND_REDIRECT_EMAIL` or `OUTBOUND_REDIRECT_PHONE`. The target must be on `OUTBOUND_ALLOWED_RECIPIENTS`. A missing target is `dropped` / `redirect_missing`. The subject and body are prefixed with `[TEST for <masked original>]`, and the log stores that mask. Any other non-live mode prefixes `[TEST]`.

A `dropped` or `failed` row does not consume the idempotency key. `sent`, `suppressed`, and `deferred` do. The key is template, entity, and occurrence, so a later class, attempt, or broadcast is a new send. The runbook is [crm/docs/full-function-test.md](../../crm/docs/full-function-test.md).

## Opt-out, STOP, and HELP

- A per-member opt-out, or a row in `message_suppressions`, blocks every member template on that channel. Emails about a family’s own payments are the exception: only an address that bounced (`reason = 'bounced'`) holds those back.
- `POST /v1/webhooks/twilio-inbound` verifies `X-Twilio-Signature` (HMAC-SHA1, constant-time) before it writes. `STOP` / `STOPALL` / `UNSUBSCRIBE` / `CANCEL` / `END` / `QUIT` suppress the sender. `START` / `YES` / `UNSTOP` lift it. `HELP` / `INFO` change nothing; the carrier answers HELP for a registered 10DLC campaign, and this app does not send a second reply.
- The inbound route is **404 until `TWILIO_AUTH_TOKEN` is set**. It is not gated by `SMS_DELIVERY_ENABLED`, so STOP is recorded before outbound SMS is turned on.
- Set `TWILIO_INBOUND_WEBHOOK_URL` to the exact public URL Twilio signs when a proxy rewrites the host.

## Message log

`crm/migrations/122_outbound_message_log.sql` creates `outbound_message_log`. Row level security is on. There is no client policy, so only the service role used by the Worker can read it. Apply this file with the rest of `crm/migrations/` to the **new** CRM database. Do not apply it to `xxyndswrierztzdbjvrd`.

The log stores kind, channel, school, status, a short reason, and a preview. A staff code is stored as the words "Staff sign-in code." Quiet-hours SMS keep a payload until flush, then the payload is cleared.

## Per-school From

| School | Placeholder From |
|---|---|
| LVLUP Waunakee | `LVLUP Waunakee <waunakee@mail.lvlupma.com>` |
| LVLUP East Madison | `LVLUP East Madison <eastmad@mail.lvlupma.com>` |
| LVLUP Verona | `LVLUP Verona <verona@mail.lvlupma.com>` |
| LVLUP DeForest | `LVLUP DeForest <deforest@mail.lvlupma.com>` |
| Go Ninja Waunakee | `Go Ninja Waunakee <waunakee@mail.goninjama.com>` |
| Go Ninja Verona | `Go Ninja Verona <verona@mail.goninjama.com>` |

`RESEND_FROM_WAUNAKEE`, `RESEND_FROM_EASTMAD`, `RESEND_FROM_VERONA`, `RESEND_FROM_DEFOREST`, `RESEND_FROM_GONINJAW`, and `RESEND_FROM_GONINJAV` replace a placeholder. They are not secrets. The domain in the address must be verified in Resend or the send fails. Journeys, receipts, dunning, reminders, confirmations, and broadcasts all use the From for the member or family's school.

`RESEND_REPLY_TO_<SCHOOL>` (the same six suffixes) is where replies land. When it is unset, replies use that school's From address.

SMS is sent with `MessagingServiceSid`, not a From number. The school picks the brand the same way `RESEND_FROM_<SCHOOL>` picks an email From. Waunakee, East Madison, Verona, and DeForest use `TWILIO_MESSAGING_SERVICE_LVLUP`. Go Ninja Waunakee and Go Ninja Verona use `TWILIO_MESSAGING_SERVICE_GONINJA`. A per-school `TWILIO_MESSAGING_SERVICE_SID_<SCHOOL>` still wins when it is set. If the brand var is empty, `TWILIO_MESSAGING_SERVICE_SID` is the shared fallback. If that is empty too, the provider is not called and the log reason is `sms_sender_unset`. Redirect mode still uses the Messaging Service of the original school. Numbers stay in Twilio. They are not written into this repo or into public website copy.

## Secrets and env (Mike, by 14 Dec)

Secrets, `wrangler secret put` only. Never in git, never in `vars`, never printed.

| Secret | Purpose |
|---|---|
| `RESEND_API_KEY` | Resend sending key (`re_...`), Sending access scope |
| `TWILIO_AUTH_TOKEN` | Twilio Basic-auth password and the inbound signature key |

Non-secret config. Set before either delivery flag is turned on.

| Var | Purpose |
|---|---|
| `TWILIO_ACCOUNT_SID` | `AC...`. Not a secret. |
| `TWILIO_MESSAGING_SERVICE_LVLUP` | Messaging Service for Waunakee, East Madison, Verona, and DeForest. Empty in wrangler until set |
| `TWILIO_MESSAGING_SERVICE_GONINJA` | Messaging Service for Go Ninja Waunakee and Go Ninja Verona. Empty in wrangler until set |
| `TWILIO_MESSAGING_SERVICE_SID` | Shared fallback when the brand var for that school is unset. Empty means that school does not send |
| `RESEND_FROM_*` | Verified From, if it differs from the placeholder. Per-school names are `RESEND_FROM_WAUNAKEE`, `EASTMAD`, `VERONA`, `DEFOREST`, `GONINJAW`, and `GONINJAV`. |
| `RESEND_REPLY_TO_<SCHOOL>` | Inbox for replies at that school. Unset uses the From address. |
| `CRM_PARKED_ALLOWLIST` | Mike's email and the test SMS recipient, for the test Worker |
| `TWILIO_INBOUND_WEBHOOK_URL` | Exact URL Twilio signs |
| `CRM_PUBLIC_BASE_URL`, `UNSUBSCRIBE_MAILTO` | Marketing one-click unsubscribe. These templates are transactional and do not use it. |
| `BILLING_DECLINE_RETRY_DELAY` | Already `3d` |

DNS (Mike, at the DNS host, records copied from the Resend dashboard): SPF, DKIM, and DMARC for each sending domain. Details and the rotation steps are in [crm/docs/email-resend.md](../../crm/docs/email-resend.md) and [crm/docs/sms-twilio.md](../../crm/docs/sms-twilio.md).

## A2P 10DLC — what to confirm

Mike's Twilio account is already described as approved. Before `SMS_DELIVERY_ENABLED=1`, confirm the campaign that will carry this traffic, or register one. Do not put the EIN, a sample number, or a brand id in git. Keep them in Twilio and in Mike's notes.

Provide or confirm:

1. **Brand.** Legal business name, EIN, business type, website, and the address The Campaign Registry has on the brand. One brand can cover both LVLUP and Go Ninja if that is how the approved brand was filed; otherwise one brand per legal entity.
2. **Campaign use case.** Mixed account notifications: payment receipts, a failed-payment notice, class and trial confirmations, and staff one-time codes. Not marketing. If the approved campaign is marketing-only, these templates need a separate low-volume or account-notification campaign.
3. **Sample messages.** Use the templates in `crm/src/outbound-templates.ts`. Each sample includes the school name and, for anything other than the staff code, the opt-out is the carrier STOP keyword rather than a sentence this app appends. Staff codes are one-time and are not marketing.
4. **Opt-in.** The member gave the number at enrollment and agreed to account texts. Staff codes go to the address or number of the staff member who asked for the code.
5. **Opt-out and help.** STOP and HELP are handled by the inbound webhook above, with Twilio Advanced Opt-Out left on so the carrier still answers.
6. **Throughput.** The campaign's approved daily volume, and which Messaging Service SID is attached to which of the six schools.
7. **Numbers.** The sender pool on that Messaging Service. Store the numbers in Twilio only.

## Order of operations

1. By 14 Dec: create the Resend key and confirm the Twilio auth token. Put both in Worker secrets. Verify the sending domains. Confirm the 10DLC campaign and the six sender identities. Set the allowlist on the test Worker. Point Twilio's inbound webhook at `/v1/webhooks/twilio-inbound`. Apply migration `122` to the new CRM database only.
2. On the test Worker, with `OUTBOUND_MODE=test`, set `EMAIL_DELIVERY_ENABLED=1` and send one receipt to the allowlist. Confirm a non-allowlisted address is a log row and not a delivery. Repeat for SMS. Turn the test flags back to `0` if that Worker is not the one that should keep sending to Mike.
3. On 31 Dec, on the production Worker only: `EMAIL_DELIVERY_ENABLED=1`, `SMS_DELIVERY_ENABLED=1`, `OUTBOUND_MODE=live`. Leave `AUTOMATION_DELIVERY_ENABLED` at `0`. Leave the production Worker unparked (`CRM_PARKED` unset or `0`).
