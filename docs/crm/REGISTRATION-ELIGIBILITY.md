# Registration eligibility

A paying member cannot register for a class or an event when the family is past due. The card-on-file rule applies to class booking only while `BILLING_CHARGES_ENABLED` is `'1'`. Event registration still requires a usable saved payment method. The check runs on the server. The members site and a future app call the same endpoints, so they cannot skip it.

Nothing here charges a card, calls Authorize.net, or writes GymDesk. The audit migration is local until it is applied to a new CRM database. It is not applied to Supabase project `xxyndswrierztzdbjvrd`.

## Who is blocked

`getRegistrationEligibility(memberId)` returns `{ allowed, reasons, amountDue }`. `reasons` is a list of `past_due` and `no_payment_method`. `amountDue` is cents. Logs do not include that amount, a name, or a contact.

| Situation | Result |
|---|---|
| Unpaid draft or invoice whose due date is before today, and the one retry has passed with no successful payment | `past_due` |
| No confirmed, non-expired card or bank profile for the family at that school's merchant | `no_payment_method` while `BILLING_CHARGES_ENABLED` is `'1'`. Class booking skips this rule while the flag is `'0'` or unset. |
| `memberships.manual_payment` is true | The card rule is skipped. Past due still blocks. |
| Visitor (no billable membership), lead, or free trial (`members.status` or every billable membership is `trial`) | Allowed |
| Saved card whose expiration month is before today | Does not count as a card on file |
| Bank profile | Counts. A missing expiration does not drop it. |
| Profile shared with `payment_profile_links` for the same family, school, and merchant | Counts |

The retry is the one automatic retry, 3 days after the decline (`BILLING_DECLINE_RETRY_DELAY`). When the charge ledger stored `retry_on`, that date is the window. When `needs_staff` is set, the retry is already over. A failed row whose retry date is still today or later does not block yet.

The check reads the ledger, open invoices, billing schedules, due-billing draft lines, imported payments, and imported balances. A later successful payment for that same item clears it.

The card has to be on the merchant for the school being booked. A Waunakee class does not accept a Verona profile. `link_status` must be `confirmed`.

## Where it is enforced

- `POST /v1/class-bookings` and `POST /v1/sessions/{id}/bookings`
- Staff `POST /v1/bookings` for a member (a lead or trial seat is not blocked)
- `POST /v1/family/class-bookings` and `POST /v1/family/event-registrations`
- Public `POST /v1/public/events/{slug}/book` when the buyer is a member
- Staff `POST /v1/events/{id}/register` for a member (a walk-in guest is not blocked)

A blocked family request returns 409. The code is `past_due` or `no_payment_method`. The message is `Your account has a past-due balance` or `Please update your payment method`. Both problems use the past-due code and both sentences. The body does not include the amount.

Staff read `GET /v1/members/{id}/eligibility`. The response includes `amountDue` and `canOverride` for the desk. A family token cannot read it.

## Staff override

Owner, school lead, and ops can book anyway. Front desk and coach see the reason and cannot override. A staff token with no platform role is treated as a school lead, which can override.

The request includes `overrideReason`, 8 to 500 characters. A missing reason returns 409 `override_reason_required` with `Add a reason to book this member.` The override is a row in `registration_block_overrides` (migration 131): member id, school, class or event id, reason codes, amount, the staff reason, and the staff role. RLS is on. There is no client policy. The row does not store a card or a bank number.

## Staff desk

The sample roster and the booking screens show a **Past due** or **No card** badge. Booking a badged sample member asks for a reason before **Book anyway**.
