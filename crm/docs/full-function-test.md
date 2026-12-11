# Full-function test on the test copy

Use this on the parked test Worker, loaded with real members, before the 31 December launch. It does not turn charging on, and it does not point messages at real families.

Do not put a key, an address, a phone number, or a member record in git. Set the values on the Worker only.

## Safe defaults

Every new variable defaults so that nothing is delivered:

| Variable | Default | Meaning |
|---|---|---|
| `EMAIL_DELIVERY_ENABLED` | `0` | Email provider is not called |
| `SMS_DELIVERY_ENABLED` | `0` | SMS provider is not called |
| `AUTOMATION_DELIVERY_ENABLED` | `0` | Journey steps and staff broadcasts stay dry-run |
| `OUTBOUND_MODE` | `test` | Not live. Recipients must be on the outbound list |
| `OUTBOUND_ALLOWED_RECIPIENTS` | empty | Empty denies every recipient while restricted |
| `OUTBOUND_REDIRECT_EMAIL` | empty | No redirect inbox. Redirect mode drops email |
| `OUTBOUND_REDIRECT_PHONE` | empty | No redirect number. Redirect mode drops SMS |
| `RESEND_FROM_<SCHOOL>` | unset | School From. Suffixes: `WAUNAKEE`, `EASTMAD`, `VERONA`, `DEFOREST`, `GONINJAW`, `GONINJAV` |
| `RESEND_REPLY_TO_<SCHOOL>` | unset | School reply inbox. Unset uses that school's From |
| `TWILIO_MESSAGING_SERVICE_LVLUP` | empty | Messaging Service for Waunakee, East Madison, Verona, and DeForest |
| `TWILIO_MESSAGING_SERVICE_GONINJA` | empty | Messaging Service for Go Ninja Waunakee and Go Ninja Verona |
| `TWILIO_MESSAGING_SERVICE_SID` | empty | Shared fallback when that school's brand service is unset. If this is empty too, SMS is not sent |
| `CRM_PARKED` | `1` on the test copy | Staff sign-in stays on `CRM_PARKED_ALLOWLIST` |

`CRM_PARKED_ALLOWLIST` is only the admin login list. It does not allow a message to be delivered. Delivery uses `OUTBOUND_ALLOWED_RECIPIENTS`.

`0`, unset, and any value other than `1` keep a delivery flag off. Off means the provider is not called and the existing dry-run row is what you get.

## Who can receive a message

A message is restricted when `CRM_PARKED=1` or `OUTBOUND_MODE` is not `live`. Both the email sender and the SMS sender call the same guard.

- Emails are compared case-insensitively.
- Phones are normalized to E.164 before the check.
- An empty `OUTBOUND_ALLOWED_RECIPIENTS` denies every recipient.
- `OUTBOUND_MODE=live` on an unparked Worker is the only mode that can reach a real family. Do not set that on the test copy.

`OUTBOUND_MODE=redirect` rewrites every recipient to `OUTBOUND_REDIRECT_EMAIL` or `OUTBOUND_REDIRECT_PHONE`. That target must also be on `OUTBOUND_ALLOWED_RECIPIENTS`. If the target is missing or not on the list, the message is dropped. The subject and body are prefixed with `[TEST for <masked original>]`, for example `j***@g***.com` or `***-1234`. The outbound log stores that masked original. It does not store the full address. Redirect SMS still uses the Messaging Service of the original school, not a service chosen from the redirect number.

SMS is posted to the Twilio Messages API with `MessagingServiceSid`. The school on the message picks the brand the same way `RESEND_FROM_<SCHOOL>` picks an email From: Waunakee, East Madison, Verona, and DeForest use `TWILIO_MESSAGING_SERVICE_LVLUP`. Go Ninja Waunakee and Go Ninja Verona use `TWILIO_MESSAGING_SERVICE_GONINJA`. If that brand var is empty, `TWILIO_MESSAGING_SERVICE_SID` is used. If neither is set, the provider is not called and the log reason is `sms_sender_unset`. `SMS_DELIVERY_ENABLED`, `AUTOMATION_DELIVERY_ENABLED` (journey steps and broadcasts), `OUTBOUND_ALLOWED_RECIPIENTS` (empty denies every recipient), and `OUTBOUND_MODE` still apply before any send.

Any other non-live mode prefixes the subject and body with `[TEST]` and still requires the original recipient to be on `OUTBOUND_ALLOWED_RECIPIENTS`.

## What actually sends

These paths use the outbound queue, then the guard:

- Journey and automation steps, including a new-lead email
- Payment receipts and failed-payment notices
- Dunning notices on a later attempt
- Class booking confirmations and class reminders
- Trial confirmations
- Camp confirmations and party confirmations
- Staff broadcasts

Journey steps and broadcasts also require `AUTOMATION_DELIVERY_ENABLED=1`. Receipts, confirmations, reminders, and dunning use `EMAIL_DELIVERY_ENABLED` and `SMS_DELIVERY_ENABLED`. Consent, a hard suppression, and quiet hours (21:00–08:00 America/Chicago for member SMS) still apply. A staff sign-in code is not held for quiet hours and is not blocked by a member opt-out.

Templates fill member, guardian, plan, and class fields when those values are on the record.

## Idempotency

The key is `template:entity:occurrence`, trimmed to 160 characters. One class session, one invoice attempt, and one broadcast are different occurrences.

A `sent`, `suppressed`, or `deferred` row blocks a repeat of that same key. A `dropped` or `failed` row does not. A test drop, including an allowlist drop or a missing redirect target, does not stop a later send of that same occurrence once the guard allows it.

## View as family

While the copy is parked, an allowlisted admin or staff login may send `X-CRM-View-As-Family: <family uuid>` or `?viewAsFamily=<family uuid>` on a member-portal request. The request is then read and written as that family. Each use writes an audit row `view_as_family`. The header is ignored when the copy is not parked, when the caller is not on `CRM_PARKED_ALLOWLIST`, or when the caller is not staff or admin.

The member preview has a **View as family** field and honors `?viewAsFamily=` on the page. Live calls from that page send the header. A non-uuid is refused for an eligible admin. It is not a way to open the portal while signed out.

## Suggested pass

1. Park the test Worker. Leave every delivery flag at `0`. Confirm a journey, a receipt, a reminder, and a broadcast stay dry-run.
2. Put only the inboxes and numbers you control on `OUTBOUND_ALLOWED_RECIPIENTS`. Leave `OUTBOUND_MODE` at `test`.
3. Turn on `EMAIL_DELIVERY_ENABLED` and send one receipt to an address on that list. Confirm a different address is a log row with reason `allowlist` and is not delivered.
4. Set `OUTBOUND_MODE=redirect`, set the redirect inbox and number, and put those targets on the list. Send a class confirmation and a journey step. The message arrives only at the redirect target, the banner names the masked original, and the log stores that mask.
5. Turn the flags back to `0` when the pass is done. Leave `OUTBOUND_MODE` off `live` until the production Worker on launch day.
