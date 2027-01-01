# Billing engine

Design for the Worker cron and the charge path. No merchant is called by this document. Sandbox only, until a school’s `live_billing_enabled` flag is turned on in the cutover checklist.

## What we are copying, and what we are not

GymDesk saves a card as an Authorize.net CIM profile on **that school’s** merchant account and then charges the profile on GymDesk’s own calendar. There is no ARB subscription to cancel, export, or take over. The new engine owns the calendar. Authorize.net remains the vault and the processor.

A charge is: `createTransactionRequest` with `transactionType` `authCaptureTransaction` and `profile.customerProfileId` / `paymentProfile.paymentProfileId`. The merchant authentication on that request is the location’s API login and transaction key. The client never sends those, and never sends a profile id from a different school.

## Plans and the clock

All dates are America/Chicago calendar dates.

| `plans.interval` / `memberships.billing_cadence` | Next draft |
|---|---|
| `weekly` | `anchor_on` plus 7 days. A prepaid year is 52 drafts. Go Ninja after-school uses 11900 cents when this child has an active or held LVLUP taekwondo membership, otherwise 12900 cents. See [registrations-cutover.md](registrations-cutover.md). |
| `every_2_weeks` | `anchor_on` plus 14 days. A prepaid year is 26 drafts. |
| `every_4_weeks` | `anchor_on` plus 28 days. A prepaid year is 13 drafts. A calendar month can contain two drafts. |
| `monthly` | Same day next month, clamped to a short month. A prepaid year is 12 drafts. |
| `every_6_months` | Same day six months later, clamped to a short month. A prepaid year is 2 drafts. |
| `yearly` | Same day next year. A prepaid year is 1 draft. |
| `prepaid_term` | One invoice. `next_bill_on` moves to the day after `paid_through_on`. |

Imported GymDesk memberships store `billing_cadence` from the export (`monthly`, `every 4 weeks`, `weekly`, `every 2 weeks`, `every 6 months`, `yearly`). That value is the clock. The plan-name rule does not change it. A blank or unknown frequency is rejected and is not stored as every 4 weeks.

The first draft after the January 1, 2027 cutover is one interval after `last_paid_on` when that date is present, then stepped until it is on or after the cutover. `last_paid_on` is the scheduled date of the last tuition draft. That step does not move the draft earlier than GymDesk's `next_payment_date` (or `next_bill_on`) when that date is already on or after the cutover. A yearly or every-6-month prepaid line whose GymDesk next payment is 2028-01-01 stays on 2028-01-01, including when a 2027 rate file names an earlier first charge. An override that ignores GymDesk's next draft may still use its own date. When `last_paid_on` is missing, the GymDesk next payment date is the draft date if it is already on or after the cutover, and is stepped by the cadence until then if it is earlier. A frequency with neither date rejects the row. A blank frequency is reported and is not stored as every 4 weeks. `prepaid` and `annual` map to yearly. `twice a year` and `semi annually` map to every 6 months. The join date is not the billing anchor for an import.

The plan-name rule remains only for a plan created in the CRM with no interval of its own: Mini-Tigers and grandfathered plans default to monthly, and every other new plan defaults to every 4 weeks.

For a plan created in the CRM, `anchor_on` defaults to the membership start date. Staff can set a different anchor on that membership. There is no single company anchor yet.

## Merchant routes

The charge uses the merchant account for `merchant_routes.merchant_location_id`, not a second brand.

| School | Authorize.net account | Brand on reports |
|---|---|---|
| Waunakee | Waunakee | LVLUP |
| East Madison | East Madison | LVLUP |
| Verona | Verona | LVLUP |
| DeForest | DeForest | LVLUP |
| Go Ninja Waunakee | Go Ninja Waunakee (`goninja_waunakee`) | Go Ninja |
| Go Ninja Verona | Go Ninja Verona (`goninja_verona`) | Go Ninja |

There are six Authorize.net accounts: Waunakee, East Madison, Verona, DeForest, Go Ninja Waunakee, and Go Ninja Verona. Each school drafts on its own account. DeForest does not draft on the Waunakee account. This matches `MERCHANT_ROUTES` in `crm/src/billing.ts`. A payment profile links by the exact CIM customer profile id inside that merchant account. There is no cross-merchant link. Reconciliation groups by merchant account and keeps two plans for the same member apart. It does not match on member id alone. The CRM does not store or show a card number or a last four.

Go Ninja after-school billing is weekly. The draft weekday for cards and for bank accounts comes only from `merchant_draft_weekdays` for that merchant. Go Ninja Waunakee and Go Ninja Verona both draft cards and bank accounts on Tuesday. When a merchant has no row for a payment type, the membership date is kept.

If the membership says bank and that family has no usable bank profile at the merchant, the draft uses a non-expired saved card instead. A card membership with no usable card uses a saved bank profile. The profile can be the family's own row or a same-school `payment_profile_links` row. The fee is the one for the method actually used: 2.90% card, 0.80% bank. The due line records that method and `fallback_from`, the membership method that was missing. The line is held as no saved payment only when neither a card nor a bank profile is usable. For Go Ninja after-school, the weekday is the `merchant_draft_weekdays` row for the method actually used.

## Payment profile crosswalk

A read-only check of the live Authorize.net CIM accounts found that about half of GymDesk families have the stored payment profile under a **different** household member's merchant customer id. That id is often the GymDesk member id plus or minus one, and sometimes it is not a member id we can find at all. The import must not treat `gymdesk_member_id` as `merchantCustomerId`.

The link is a CSV, one row per payment profile, applied with `importPaymentCrosswalk` (`POST /v1/imports/payment-crosswalk`, the full-export loader `--crosswalk` file, or the staging import when the loader has `paymentCrosswalkCsv`). The file stays outside the repo. It writes `payment_profiles` for that family with `link_status = confirmed`, using the exact `customer_profile_id` and `payment_profile_id` from the file. The location column is the merchant account from `MERCHANT_ROUTES`: a Go Ninja Waunakee row belongs to `goninja_waunakee` and a Go Ninja Verona row belongs to `goninja_verona`. DeForest rows belong to the DeForest account. A row whose school is not the membership's merchant is rejected as `cross_merchant` and is not stored. A full-export dry-run with no crosswalk file holds every billable line as `no_linked_profile`.

Headers are matched case-insensitively.

| Column | Required | Values |
|---|---|---|
| `location` (also `merchant`, `merchant_account`, `school`) | yes | Canonical school id or the school name (`deforest`, `DeForest`, `goninjaW`, `Go Ninja Waunakee`) |
| `gymdesk_member_id` (also `member_id`) | yes | GymDesk member id of the membership to attach. This is not looked up as a merchant customer id |
| `customer_profile_id` | yes | Authorize.net CIM customer profile id, 1–12 digits |
| `payment_profile_id` | yes | Authorize.net CIM payment profile id, 1–12 digits |
| `method_type` | yes | `card` or `bank` (GymDesk's `Payment Card` and `Bank Account` are accepted) |
| `exp_month`, `exp_year` | no | Month 1–12 and a four-digit year, or both blank |

Do not put a card number, a last-4, a CVV, or a bank account or routing number in the file. A column named `last4` (or `card_number`, `pan`, `account_number`, `routing_number`, `bank_account`) rejects the file. A 13–19 digit value in any cell rejects that row. Nothing from those cells is written. `payment_profiles` still has no PAN column and no last-4 column.

When a family has no crosswalk row, `proposeUnlinkedProfiles` can search the sandbox CIM list (`searchSandboxCustomerProfiles` in `authorize.ts`, no HTTP) for **any** GymDesk id in the household (everyone who shares the family and guardian). A hit on that school's merchant is returned as `needs_staff_confirm` and, if saved, stored with that status. It is not a link. A profile filed under an id that is only a neighbor of a member id, and that neighbor is not itself a household member, is not proposed. Staff confirm a row by putting it in the crosswalk. Live Authorize.net stays off.

A January 1 draft for an imported family with no confirmed profile on the right merchant is held. The gate report reason is `no_linked_profile`. A confirmed profile that exists only on another school's merchant is `cross_merchant` and is not charged. Charge selection reads confirmed `payment_profiles` rows for that merchant and that `method_type`. It does not call Authorize.net with the GymDesk member id, and it does not fall back to a row whose `link_status` is null or `needs_staff_confirm`.

`crm/migrations/027_payment_profile_link.sql` adds `payment_profiles.link_status`. It is numbered after the scheduler, event-link, party, waiver, and profile-editing migrations. Local tests apply that file. It is not applied to Supabase project `xxyndswrierztzdbjvrd` or any other live database, and it is not deployed. Charging stays off.

## Family discount

The 3rd paying member at a school, ordered by start date, is 30% off at Waunakee and 50% off at Verona, East Madison, and DeForest. A hold or a cancellation drops that person out of the count and the discount moves. Go Ninja Waunakee and Go Ninja Verona preview a second child at 10% and the third and later at 20%, and a camp of 3 or more weeks at 5%. The preview does not change the stored price. Imported GymDesk amounts are already net, so the loader stores `discount_bps = 0` and does not apply this percent again. A write requires a snapshot of the upcoming charges taken first.

`next_bill_on` is the date the draft runs, not the date the period ends. For a 4-week plan the period is `[next_bill_on, next_bill_on + 28 days)`.

The job runs once a day at 6:00 AM Chicago time. It also runs on demand for one membership (staff “charge now”), which uses the same function and the same idempotency key. A second click does not create a second charge.

## Daily imported-schedule runner

`crm/src/daily-recurring-billing.ts` is the cron runner for `imported_billing_schedules`. It starts at 6:00 AM in Wisconsin all year. The Worker has two timers, 11:00 UTC (6 AM in summer) and 12:00 UTC (6 AM in winter), and `crm/src/daily-timer.ts` lets only the one that lands on 6 AM work. The 5 AM one does nothing. The 7 AM one does nothing either, except on a day whose billing never started. Each invocation keeps a 10 minute budget and a cap of 450 charges, and sends up to 5 Authorize.net charges at a time, so a 400-payment day finishes in one run. Schools run side by side, and a family still goes one bill after another. When a pass pauses for time, the 5-minute timer continues the leftovers until none are left the same day. One billing record per schedule and bill date still stops a second charge. A school that already stopped for declines, a refused login, missing records, or a silent gateway is not charged again until the next morning. An owner run that pauses uses the same continuation. Migration `166_recurring_billing_runs.sql` adds `recurring_billing_config` (defaults `enabled = false`, `dry_run = true`), `recurring_billing_runs`, and `recurring_billing_items` with `UNIQUE (schedule_id, bill_date)`. No new Worker text binding is used.

A dry-run writes planned rows and does not call Authorize.net, advance `crm_next_bill_on`, or send a receipt. Live charging also needs `BILLING_CHARGES_ENABLED=1`, `AUTHORIZENET_MODE=live`, `AUTHORIZENET_LIVE=1`, and a live unpaused `merchant_accounts` row. Finance staff can preview with `POST /v1/admin/billing/run` (defaults to dry-run) and read `GET /v1/admin/billing/runs`. A live owner run answers at once with the run id, then charges in the background. The sheet polls `GET /v1/admin/billing/runs/{id}` for paid and declined counts. The first slice stays inside the HTTP `waitUntil` window; leftovers continue on the 5-minute timer. When today still has payments left, the Billing run page opens on today so Charge is on screen.

### What makes a bill or a school wait

- **GymDesk may still collect it.** A payment in GymDesk's loaded history for the same student, plan, and billing period that is not paid, refunded, canceled, or voided holds the bill. An owner answers "GymDesk collected it" or "Charge it here" under Needs attention. The answer lasts until GymDesk's row changes. It holds the bill also when the bill waits for something else, like a part that is paid. The page sends back every open payment it showed, with GymDesk's word for each (`gymdeskSeen: [{ref, status}]`), and the server refuses a charge that leaves one out. One payment close to a whole family's tuition holds each child's bill, and what is left of it after one is answered still holds the others. Once GymDesk's row is canceled or gone, a bill within its five days goes by itself; a later one can be charged from Needs attention.
- **GymDesk took one payment for the family.** It closes the children's bills only when it is those bills together to the cent, at the new or the old prices, with or without GymDesk's card or bank fee. A payment that is only close to them is a question on every one of the bills, and so is one that is plainly for something else: a down payment, a booking, an upgrade, a uniform. The question stays on the other bills after one of them is answered, whatever the answer was, until each has its own.
- **Brothers and sisters with different billing days.** A payment, paid or still open in GymDesk, is compared with all the family's plans at that school, also the ones not due yet, each at its old and its 2027 price. When it is several plans together, it holds every open bill of those plans, also one up to 20 days after the payment when the payment was near another child's bill and not near this child's bill before. When it is one child's own price to the cent, with or without GymDesk's fee, it holds nobody else's. A payment that is plainly for something else (a gala, a booking, a down payment) counts here only when it is several plans to the cent, and only for bills near its date.
- **"That payment was for something else".** An owner can say this on a bill a GymDesk payment closed or holds (`action: "not_tuition"` on `schedules/{id}/decide`). It is kept in `audit_log` as `gymdesk_payment_not_tuition`, and the payment never counts for tuition again. An open bill is then like any other: the next morning run charges it when it is on its normal day, and a late, declined, or older one waits for an owner. Every bill the payment had closed comes back under Needs attention, however old, and the answer names them (`others`). One from before the school's billing start comes back as `before_start`, which no card is charged for here, also not when it waits for another payment too. Nothing is charged by the answer itself. A bill another payment covers too stays paid, and then nothing is saved. The payment stays on the page for 90 days, under "GymDesk payments that were for something else", with who said it and when. "It was for tuition" takes it back (`action: "tuition_after_all"`, kept as `gymdesk_payment_tuition_after_all`). Then it counts again: it closes the bill, holds it, or, when the bill was charged since, is on the list of months paid twice.
- **GymDesk took another amount.** A paid GymDesk payment near the bill date that does not fit the bill is named with its amount and day, also when the bill waits for something else. The page sends those back too (`gymdeskSeen` with the status `paid`), and a charge that leaves one out is refused. A payment too early to be near the bill (up to 6 days before it weekly, 12 every two weeks, 20 for the rest) is a question too when it is the student's price to the cent and its words name the month of the bill, like "January tuition".
- **What a payment is for** (`gymdeskForSql`). A booking, a down payment, and a sign-up, registration, enrollment, or upgrade fee are for something else in any category, and so is an upgrade outside GymDesk's Recurring category, unless the words are the student's own plan name. They close no bill. They are also no second payment for a month that was charged here, so one bought after the charge does not hold the next bill.
- **Charged past a GymDesk payment.** When a person charges a bill after the page showed them a paid GymDesk payment, the `bill_charged_by_staff` audit row keeps it (`gymdeskSeen`). One that GymDesk does not call tuition is then not called a second payment for that month, and does not hold the next bill. One it does call tuition still does, because GymDesk may still be billing the student: an owner says "That payment was for something else" and does not charge past it.
- **A bill that is moved.** While GymDesk has an open or paid payment that may be for a bill, it cannot be moved to another day. A bill that was moved before that payment was loaded is also compared with the days it was moved from (`fromDays` in the `bill_date_moved` audit row, only days in the same billing period). Such a payment never closes the bill by itself. A person answers it. The list of months paid twice looks at those days too. A hold that moves a bill by days counts the same way, however long the hold is: the day in `holds.skipped_from` is an old day of the bill now due on `holds.moved_to`. A hold that keeps the billing day skips that payment, so it does not.
- **Canceled and enrolled again.** GymDesk does not know a plan made in the CRM, but it can still have a payment for the old one. An open payment for the same student, or for a family member whose GymDesk number has no plan here any more, holds the new plan's bill, as a paid one does. When it comes in after the charge, it is on the list of months paid twice, matched by the student, also when the old plan was at another school of the same brand.
- **A student who changed schools.** A GymDesk payment at the school before, for the same CRM student, holds the bill for a person when that school has no plan left for that GymDesk number. A GymDesk number alone never matches across schools.
- **GymDesk gave up on a payment.** When a month was closed with a GymDesk payment and a newer file shows any word that is not one for paid and not one for waiting (pending, scheduled, upcoming, processing, held, on hold), the live run puts the month back under Needs attention. That includes words the CRM does not know, like returned, disputed, or charged back. A refund of only a part does not. It looks back 90 days, and it is never charged by itself.
- **After GymDesk is turned off,** its open January payments keep holding bills until GymDesk's own rows say canceled and a new file is loaded. Do both within five days of the bill date, or each bill waits for a person.
- **The school's daily limit.** A bill the limit leaves is tried again the next morning, until it is more than `max_days_late` days late. Then it waits under Needs attention, and an owner can charge it there. A bill that is more than the whole limit is listed there at once, because no morning run can take it.
- **No clear default.** A family with several usable methods and not exactly one default is not charged until somebody picks the default.
- **Own login.** Tuition is charged only on the school's own `AUTHORIZENET_API_LOGIN_ID__<SCHOOL>` and `AUTHORIZENET_TRANSACTION_KEY__<SCHOOL>`. Without both, or when two accounts share a login id, the switch and the run refuse.
- **Too many bad answers.** A school's run stops after 8 declines in a row, 3 record or account errors in a row, 3 with no answer, or 1 refused login. Bills not reached stay ready. "Record not found" is never counted as the family's decline. `GET /v1/admin/billing/runs` lists runs that stopped early under `stopped` until another run gets past them at the same school, and the Billing run page shows them at the top.

**Same number, new date.** Banks often send a new card with the old number. Authorize.net compares the number and not the date, so it answers that it has that card (`E00039`) and keeps the old date. A token from Accept.js works once and does not say its date. So every page that saves a card sends the typed `expMonth` and `expYear` next to `opaqueData` (`POST /v1/payment-methods`, `POST /v1/me/payment-methods`, and `complete` on the card-update and card-rescue links). On `E00039` the CRM writes that date to the card on file with `updateCustomerPaymentProfileRequest` and the hidden number, the way Edit does, and the next run charges it. When no date was sent, or Authorize.net did not take it, and the card on file has expired: the answer has `needsDate` (the id of the card, for the page to open Edit on) and a sentence that says so, a link stays open with an error, the card does not become the default, and staff get a task for the bill the next morning. The same task comes when Authorize.net does not say which of several cards it already has. Code: `vaultMemberPaymentMethod` in `crm/src/staff-payment-vault.ts`.

**Check saved cards** on the Billing run page reads each saved method at one school's account (`getCustomerProfileRequest` only) and lists the ones that are missing, expired by the next bill, or not readable.

A staff page left open while a newer one is published asks for a reload before it moves money (`ui/version-check.js`). While a payment on that page has no answer, the reload is not offered, because only that page can ask about it again. It compares the `?v=` tags in `crm/index.html`, so change the tag of every script or style a release changes.

## Who gets drafted

All of these must be true:

- `memberships.biller = 'lvlup'`
- `locations.merchant_accounts.live_billing_enabled = true` (or the process is in sandbox and the profile is a sandbox profile)
- status is `active` or `past_due`
- status is not `hold` for a hold that covers `next_bill_on`
- `next_bill_on <= today`
- no paid or open invoice already exists for this `(membership_id, period_start)`
- `paid_through_on` is null or earlier than the period start
- the family has a payment method on file for that school’s merchant: a card profile for a card payer, or, for a bank payer, `card_on_file` yes or a stored bank profile. A Bank Account, ACH, or eCheck row with `card_on_file` no or blank and no stored bank profile is held for staff
- the membership is not marked manual (cash, check, cheque, or ACH manual). A stored bank account is not manual
- an imported row has a GymDesk member id
- an imported January draft has a **confirmed** payment profile on that school’s merchant (`link_status = confirmed`). A missing link, a `needs_staff_confirm` proposal, and a profile on another merchant are held (`no_linked_profile` or `cross_merchant`)

Rows that fail the last four are blocked and listed. They are not drafted. The charge does not look up a CIM profile by GymDesk member id.

`pending_cancel` on a flex or monthly membership does not draft again. The last day is the end of the period already paid for. The next bill is cleared. There is no partial refund. `billingDecision` uses `cancelEffectiveOn` when a schedule exists, and `cancelReceivedOn` otherwise.

## Proration

Used in three places. The denominator is a property of the plan, not a magic number in a ticket.

| Situation | Amount |
|---|---|
| New member starts mid-cycle | `amount_cents * days_remaining / interval_days`, rounded to the nearest cent, minimum one day. `interval_days` is 28 or the actual days in that calendar month, matching the plan. |
| Upgrade mid-cycle | New plan’s prorated remainder minus the old plan’s unused remainder. One invoice, two lines (`proration` can be negative as a credit line). |
| Cancellation notice | Tuition for the notice days that are not already covered by a paid period. The current public form does **not** calculate this. The unpublished draft says: regular tuition across all 30 notice days, credit a hold fee already paid for those same days, never both. That draft stays off (`billing_draft.active` is false today) until Mike sets the denominator, the fee, and the effective date. |

Until that approval, a cancellation request does not create an invoice by itself. Staff can still add a one-off invoice if they would have typed a charge into GymDesk.

## Holds and freezes

An **approved** hold with `start_on <= today <= end_on` sets membership status to `hold` and skips the daily job. It does not delete `next_bill_on`. When the hold ends, `next_bill_on` becomes the later of the stored date and the day after `end_on`, so the days on hold are not billed and are not “caught up” in a lump. That matches the line the hold email already sends: billing pauses, and the paid-through date extends by the same number of days.

A requested or denied hold does nothing to the job.

Hold fee: no invoice while `hold_fee_policy.enabled` is false. The proposed $15 is 1500 cents in the website code and is explicitly not approved. If it is later enabled, it is its own monthly (or 4-week) invoice with `kind = hold_fee`, it does not satisfy notice-period tuition, and it is credited back on overlapping notice days only under the approved draft.

A hold cannot be retroactive. The API rejects `start_on` before today for a new request, same as `/api/hold-cancel`.

## Scheduled cancellation

Staff, or an approved request, can set a future cancel date. The schedule can be moved later or undone until the effective date. On that date, execute sets the membership to `cancelled` and clears `next_bill_on`. It does not create an invoice. The unpublished prorated final charge stays off (`HOLD_CANCEL_PRORATE_FINAL` is `0`); turning that flag on only marks the charge deferred.

Flex and monthly memberships need no notice. `HOLD_CANCEL_NOTICE_DAYS` defaults to 0. Days already spent on hold are recorded and do not add a notice clock. Prepaid and other non-monthly plans keep the date staff already set.

The public form still writes Firebase while `HOLD_CANCEL_CRM_ENABLED` is `0`. When the flag is `1`, `POST /v1/public/hold-cancel` is the system of record. The CRM matches the student by school, email, and name. No match, or more than one match, stays in staff review and does not guess. A matched flex or monthly cancel is scheduled through the last day already paid, the next bill is cleared, and the family gets a confirmation email. Prepaid and other non-monthly cancels stay in review. A hold stays pending until a school lead or the owner approves or declines it. Staff see every new request and every auto-processed cancel on Today and on Members → Holds & cancellations, and can undo a cancel while the paid period is still open. A second submit of the same request does not schedule a second cancel.

## Failures, retries, dunning

The charge run allows **one** automatic retry after a decline, then flags the account for staff (`needs_staff`). It does not try a third time. That stays the behavior while `PAYMENT_DUNNING_ENABLED` is off (the default).

When `PAYMENT_DUNNING_ENABLED=1`, the run uses `BILLING_RETRY_DAYS` (default `3,7` in the Worker config) and `BILLING_NOTICE_ON` (default `first,final`). A decline on the 15th retries on the 18th and again on the 22nd. The family email goes out on the first decline and the final decline. A staff task is opened for that school. The Failed payments screen reads `billing_dunning`.

Mike set that retry at 3 days (`BILLING_DECLINE_RETRY_DELAY=3d` in the worker config). A decline on the 15th is tried again on the 18th. If that second attempt declines, the account is flagged and the run stops. An empty or invalid delay still flags immediately and does not retry. The table below is the old unsigned suggestion. `dunning.ts` still describes it. The charge run does not use it.

Processing fees are on. Waunakee’s GymDesk Billing Settings are card 2.90% and bank/eCheck debit 0.80%, each a percent of the charge, with no flat add-on. East Madison, Verona, DeForest, Go Ninja Waunakee, and Go Ninja Verona use those same numbers until each school’s settings are confirmed. Charging stays off until `BILLING_CHARGES_ENABLED=1`.

| Attempt | When | Member status |
|---|---|---|
| 1 | `next_bill_on` | stays `active` |
| 2 | +3 days | stays `active` |
| 3 | +7 days from the first attempt | `past_due` |
| 4 | +14 days from the first attempt | `past_due` |

Training access is not turned off by the engine. The schools can keep a student on the mat while the card is failing; the front desk sees the staff flag on the charge.

Dunning email (Resend), to the payer guardian:

- Attempt 1 declines: “We could not take tuition. Update the card.” Includes school, amount, and a link to Accept.js. It does not include a card number or a last-4.
- Attempt 3: same, plus “the account is past due.”
- Attempt 4: “We stopped retrying. Please call the school.”

Each notice is a `dunning_notices` row so a cron replay cannot send two emails.

A decline stores Authorize.net’s response code and a short reason (`declined`, `expired`, `profile_missing`). It does not store the processor’s full payload if that payload could echo account data.

## Receipts

A tuition receipt is emailed only to a parent who turned receipts on in their profile. A one-time purchase always emails one, and a declined tuition payment always emails the family. The rules and the switches are in [OUTBOUND.md](OUTBOUND.md).

## Refunds and voids

Staff with finance access:

- Same day, unsettled: void the `trans_id` on the same merchant. Invoice becomes `void`.
- Settled: refund, full or partial, on the same merchant. A `refunds` row and a credit line. The membership’s `paid_through_on` does not move backward on a partial refund; staff edit it if the period should be re-opened. That edit is audited.

The refund request’s idempotency key is required. A timeout that might have succeeded is resolved by reading the attempt back from Authorize.net (`getTransactionDetails`) before submitting again.

### Taking somebody off an event who paid

Cancel on an event roster asks about the money first. Somebody who paid nothing, or who is on the waitlist, comes off at one press as before. A card that was charged for the spot and has no answer yet is not "paid nothing", so the window asks then too.

There are two steps and the money goes first:

1. `POST /v1/billing/payments/:ref/refund`, the same refund as in Transactions, with the sign-up's `registrationId`. The CRM finds that person's own lines on the payment, with their share of the card fee and the tax, and refuses more than is left on them. A second press, a reload, or a second computer can never take a brother's or sister's part.
2. `POST /v1/events/:id/registrations/:regId/cancel` takes them off, gives the spot back, and adds the task about the money when there is one, all together or not at all. Asked again, it gives the same answer and no second spot.

The other way round could lose somebody their spot while the school still has their money, with nobody looking at it. This way each failure leaves something a person can see and finish:

| What happened | The money | The roster | What staff can do |
|---|---|---|---|
| Refund refused or declined | Nothing went back | Still on it | Try again, or "Take off, refund later", which puts a task on Payments to fix |
| One person's part of a payment that is still going through | Nothing went back. Authorize.net can only cancel the whole payment | Still on it | "Take off, refund later", then refund their part from Transactions, usually the next day |
| The connection dropped | Not known yet | Still on it | "Check the refund" sends the same request number, so it is never a second refund |
| Authorize.net gave no clear answer | Held, and listed under Charges to check | Still on it | "Take off the roster", which moves no money |
| Refunded, and then taking them off failed | Went back | Still on it | "Take off the roster", which moves no money. After a reload the window says it was refunded and offers no refund. A task "Refunded, and still on an event roster" waits on Payments to fix until they are off |
| Taking them off without a refund, and no answer came | Still at the school | Not known yet | Press the button again. It says what happened to the money, and there is one task, never two |
| A refund for a brother or sister is being sent at this moment | Theirs is still at the school | Still on it | "Look again" in a minute. Nobody has to open Authorize.net |
| A refund for a brother or sister on the same payment is not finished | Theirs is still at the school. Only one refund on a payment can be open | Still on it | "Take off the roster", which puts a task on Payments to fix with their own amount, or wait until the other one is answered under Charges to check |
| Taken off while their refund had no clear answer, and it did not go through. It does not matter if it was sent from the roster or from Transactions | Still at the school | Off | A task on Payments to fix says to refund it, and whoever answers it under Charges to check is told who is off already |
| Taken off while a card charge for the spot had no clear answer, and it did go through | The school has it | Off | A task on Payments to fix says to refund it |
| Somebody moved them to another event while the window was open | Nothing goes back when the refund was not sent yet | On the other event | The window goes along to that event and asks there |

`GET /v1/events/:id/registrations/:regId/cancel` only reads. It says what was paid, what is left of their part, and whether this login can refund it here. When it cannot, it says why: refunds are not on the login, cash or a check that only an owner gives back, GymDesk took the payment, or the money already went back. When there is still money and the person cannot refund it, taking them off puts one task on Payments to fix for the people who can.

For a different amount, keep the payment and then refund it in Transactions. On a payment for several people, a refund comes off the part of the ones who came off first, until nothing is left of it. Only what is over comes off the ones who are still going. With $51.50 paid for each of two children, one off and one still going, a $60.00 refund is $51.50 for the one who is off and $8.50 for the other. A refund made in Authorize.net is split the same way.

The tasks look after themselves. There is one open task for each person who is off, and it closes when all of their part went back, from the roster, from Transactions, or in Authorize.net. When only a part went back, it says how much is left. The note that somebody was refunded and is still on the roster closes when they come off, also when the family gives up the spot itself.

The refund window in Transactions sends `wentBackCents`, what it said had gone back already. When money went back in the meantime the CRM answers 409 `changed` and sends nothing, so a second person who follows the same task cannot refund the same amount again. For a payment for several people the window also says what went back already and for whom.

### A refund asks what happens to the booking

The refund window asks "After the refund" when the payment is for an event sign-up, a birthday party, or Go Ninja camp dates that are still ahead. It is the same window everywhere: Transactions, a member's page, Parties, and Camps. Tuition, the shop, and everything else get no question, and neither does an event or a party that is over.

- "Cancel the booking" takes this family's child off the list and opens the spot, or cancels their party. It is never the whole event. For a party it also asks if the time opens for others or stays closed.
- "Keep it on the schedule" changes nothing about the booking.
- When everything that is left goes back, nothing is picked in advance and the refund is not sent before somebody answered. After a part, the booking stays unless somebody says otherwise. With several children on one payment, each one is asked about.
- One child of a camp payment keeps the rules it had: a part goes back and the child keeps the spot, or the child is taken off on the Camps page first and the refund is the next step there. The question comes when the whole payment goes back.

The money goes first, then the booking:

1. `GET /v1/billing/payments/:ref/bookings` says what the payment is booked for. It only reads, for logins that can refund.
2. `POST /v1/billing/payments/:ref/refund` gets the choice along: `takesOff` with event sign-ups, `cancelsParty` with a party. It cancels nothing. It keeps the choice with the refund and leaves a task on Payments to fix in the same transaction that saves the money: "Refunded, and still on an event roster", or "Refunded, and the party is still on the calendar". A part for several people comes off whoever is taken off now, then off whoever came off before, and only what is over off the ones who stay.
3. Only after a clear yes the page calls the ordinary cancel of each booking, which keeps its history, version, spots, and rule. That closes the task.

| What happened | The money | The booking | What staff can do |
|---|---|---|---|
| Refund refused | Nothing went back | As it was | Try again. The choice is still there |
| The connection dropped | Not known yet | As it was. The choice waits, also when the window is closed and opened again | Press the button again. It is never a second refund |
| Authorize.net gave no clear answer | Listed under Charges to check | As it was | When it is answered as sent, the task says what is still to be canceled |
| Refunded, and the cancel failed | Went back | Still on the schedule, and the window says so | "Cancel the booking" tries only the cancel. After closing the window, the task waits |
| The page was closed in between | Went back | Still on the schedule | The task. For camp dates, Camps asks under Needs a look |
| Somebody moved the booking meanwhile | Went back | On its new event, day, or camp week | The window says where it is now and asks before it cancels that one |
| The refund went through and could not be saved in the payment history | Went back. The daily job saves it | As it was chosen | Nothing. The window says not to refund it again, and names no other amount |

There is one task for one booking. When somebody pressed Done on it and a later refund asks for the cancel again, it opens again. Who pressed Done before stays in the audit log.

The $100 rule of a party is worked out when the party is canceled, from what is left then. All of it back leaves nothing to keep. After a part, what the rule still owes the family stays on the list in Parties. A refund that is not saved yet, or that nobody knows the end of, counts as money that went back, as it does for events.

The CRM sends the family nothing about the cancel. The refund email is the one it always sent.

Not built: refunding everybody when a whole event is canceled. An event with people on it cannot be deleted, so today each person is taken off with this window. Moving somebody to another event keeps their payment and refunds no difference.

## Per-school routing

```
membership.location_id
    → MERCHANT_ROUTES
        → Worker secret AUTHORIZENET_API_LOGIN_ID__<SUFFIX>
        → Worker secret AUTHORIZENET_TRANSACTION_KEY__<SUFFIX>
```

`<SUFFIX>` is `merchantEnvSuffix` of the account id: `WAUNAKEE`, `EASTMAD`, `VERONA`, `DEFOREST`, `GONINJA_WAUNAKEE`, `GONINJA_VERONA`. The webhook signature key for that account is `AUTHORIZENET_WEBHOOK_SIGNATURE_KEY__<SUFFIX>`. Names only. There is no “default merchant.” A missing secret fails the attempt with `error` and pages nobody by charging a sibling school. Each Go Ninja school has its own keys.

Sandbox and live are different secrets and different profile ids. A sandbox school is not charged while `AUTHORIZENET_MODE=live`. A live school is not charged while the mode is sandbox.

A charge, refund, or void reaches Authorize.net only when `BILLING_CHARGES_ENABLED=1`. The host is the sandbox unless `AUTHORIZENET_MODE=live` and `AUTHORIZENET_LIVE=1` are both set. Those default off. Card and bank (eCheck) fees are whatever is stored on `merchant_accounts` (`card_fee_bps`, `card_fee_fixed_cents`, `ach_fee_cents`, `pass_through`). Those default to 0 and off. The run does not fill in a rate.

## Idempotency

| Action | Key |
|---|---|
| Recurring draft | `memb_{id}:period_{YYYY-MM-DD}` |
| Staff retry | same key as the invoice; a new **attempt** row, not a new invoice |
| Staff “charge now” for a one-off | caller `Idempotency-Key`, stored against the invoice |
| Refund | caller `Idempotency-Key`, required |
| Accept.js profile create | caller key; a replay returns the same profile row |

The charge function inserts the `charges` row in `pending` inside a transaction **before** the HTTP call to Authorize.net. A crash after the processor succeeds is recovered by the reconciliation job, which looks up the `trans_id` by the invoice reference we send as `order.invoiceNumber` (our invoice id, which fits Authorize.net’s 20-character field if we use a short id, or `poNumber`). If the lookup shows an approval, we mark the charge approved and do not submit again.

## Webhooks

Authorize.net can POST `net.authorize.payment.authcapture.created`, `net.authorize.payment.refund.created`, and `net.authorize.payment.void.created`. Endpoint: `POST /v1/webhooks/authnet` or `POST /v1/webhooks/authnet/<account>` (`waunakee`, `eastmad`, `verona`, `deforest`, `goninja_waunakee`, `goninja_verona`). The per-account path checks that account's signature key.

1. Read the raw body.
2. Check `X-ANET-Signature` as HMAC-SHA512 with that location’s signature key. Reject on mismatch. Do not log the body on failure.
3. Insert `webhook_events` on `notification_id`. A duplicate returns 200 and stops.
4. Find the charge by `trans_id` or by our invoice reference. Update status. Never create a charge from a webhook we do not already expect. A webhook is confirmation, not an instruction to take money.
5. Return 200 quickly. Mail and dunning happen on the cron, which notices the status change.

Webhooks get missed. A nightly job pulls settled batches per merchant (`getSettledBatchList` / `getTransactionList`) for the last three days and reconciles. That job is read-only against cards and write-only against our charge status.

## What the engine will not do

- Store or log a card number.
- Use ARB.
- Charge a membership whose `biller` is `gymdesk`.
- Charge a period covered by `paid_through_on`. A prepaid membership with rollover enabled is still skipped until `paid_through_on`. On or after that date the shadow draft follows the rollover cadence. See [ROLLOVER-CREDITS-REFERRALS.md](ROLLOVER-CREDITS-REFERRALS.md).
- Auto-complete a public-form request. A staff-scheduled cancel executes only when its effective date has arrived, and that step still creates no invoice.
- Apply the unpublished hold-fee or notice-tuition formula.
- Charge a membership with no card on file, a manual payment, or a blank GymDesk member id. Those rows are blocked and listed before the run.
- Charge an imported January draft that has no confirmed CIM profile on that school’s merchant, or use a GymDesk member id as the merchant customer id at charge time.
