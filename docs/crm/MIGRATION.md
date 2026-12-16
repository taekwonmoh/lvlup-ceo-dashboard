# Migration from GymDesk

The goal is one charge per membership per period, on the right merchant account, without asking a parent to retype a card. This plan is a checklist. It does not run an import.

## What we can already see

From the two repos, not from a live GymDesk login:

- Member identity in our database is `students/gymdesk_{memberId}` plus `gymdesk_member_id`.
- The parent login is the email on the GymDesk export, stored only as `familyByEmail/{email-with-dots-as-commas}`, not on the student row.
- Rank is a free-text `gymdeskRank` next to a separate belt journey we own.
- Attendance imports are counts (`classes`, `lastClass`), not a row per check-in.
- Billing amounts in the dashboard are monthly aggregates, not per-member drafts.
- CIM profiles exist only at Authorize.net. A read-only check found that about half of the payment profiles are filed under a different household member's merchant customer id, often the GymDesk member id plus or minus one, and sometimes under an id that is not a member id at all. The cutover link is the payment-profile crosswalk in [BILLING.md](BILLING.md): the exact CIM customer profile id and payment profile id inside that school's own merchant account. There is no cross-merchant link. The CRM does not store or show a card number or a last four. Waunakee is reported as 363 profiles, 358 with a payment method. This change does not call Authorize.net.

## Exports to ask GymDesk for

Per school, files kept outside git:

| Export | Used for |
|---|---|
| Members | id, status, joined, plan name, price, interval, scheduled last-paid date, next payment date, paid-through, rank, home location |
| Families / guardians | member id, guardian name, email, phone, which person is the payer |
| Payment history | `payments-all.csv`. Columns: Scheduled, Charge Date (MM/DD/YYYY), Member ID, Name, Description, Invoice #, Status, Type, Amount, Tax, Processing Fee, Total, Refunded, Billed to, Transaction ID, Payment Class, Sign-up Channel. Include declines and refunds. No card data. Idempotent on Transaction ID per school. |
| Open balances | `balances.csv` (or `open-balances.csv`). Member ID, Open Balance or Amount Owed (positive = owed), Prepaid Credits, As Of. One row per member who owes or holds credit. |
| Check-ins | `attendance.csv` or `checkins-YYYY-MM.csv`. Member ID, Date or Checked In, Class, Program, Instructor. One row per visit, not a count. |
| Rank history | `rank-history.csv`. Member ID, Rank, Awarded On or Date, Program, Type, Instructor. One row per award, not only the current belt. `rank-promotions-*.csv` is ids only and is not this file. |
| Schedules | the sessions the widget parses today, so we stop scraping HTML |
| Leads not yet enrolled | so the trial board is not empty on day one |
| Prepaid balances | who already bought a 2027 year in the GymDesk shop |
| Active holds and pending cancels | so we do not draft someone GymDesk has frozen |

If GymDesk cannot export the scheduled last-paid date or the next payment date, plus paid-through, the shadow phase cannot prove we match, and that school does not cut over.

## Mapping people

Order of trust:

1. The payment-profile crosswalk on that school’s own merchant account: exact Authorize.net `customer_profile_id` and `payment_profile_id`, `method_type` `card` or `bank`, optional expiration month and year. `gymdesk_member_id` on the row names the membership. It is not used as the merchant customer id. The match stays inside one merchant. A profile from another school is rejected. The file does not contain a card number, a last-4, or a bank number. Columns and the `needs_staff_confirm` helper are in [BILLING.md](BILLING.md).
2. Firebase key `gymdesk_{id}` is the same id, so the belt journey and the family link come along.
3. Email match attaches the guardian. If both family-id schemes exist (`fam_` plus a hash, and `fam_` plus a timestamp), keep every child link and keep one family. Do not email anyone during this step.
4. Name-only match is a report, not a merge.

Unmatched buckets, written as counts plus ids, never pasted into Slack in bulk:

- GymDesk member with no CIM profile (they will need Accept.js before their first `lvlup` draft).
- CIM profile with no GymDesk member (do not charge; staff look at it).
- Profile with no payment method (the 5 of 363 at Waunakee, if that count holds).
- Firebase `bb_` row with no GymDesk id (keep the tracker; link it if the name and school are unique and staff confirm).
- Member whose email collides with a different family’s self-serve link.

DeForest uses its own merchant. Both Go Ninja schools use the Go Ninja merchant. They can sit in the crosswalk with `live_billing_enabled` false until that school cuts over.

## Parallel run

For the pilot school (Waunakee, unless Mike picks another):

1. `biller` stays `gymdesk`. The cron ignores the school.
2. Every day the engine **builds** the invoice it would have submitted and stores it as `status = draft` with `shadow = true`.
3. Compare to GymDesk’s payment export for that day: same member ids, same amounts, same people skipped for hold or prepaid. A mismatch is a bug in our calendar, not a reason to “just charge the difference.”
4. Run that comparison for a full interval (28 days if the plan is every 4 weeks). One clean interval is the bar.

During the parallel run, parents still book and still get drafted in GymDesk. Our `/book` flow can mirror a lead into the CRM without turning GymDesk’s create-lead off, so a failed CRM write does not lose a trial.

Staff keep using GymDesk for ranks and attendance in this window, and we import those on a schedule. Two writers of rank are allowed only because `member_rank_events.source` says where the row came from. The latest `staff` event wins over a later import of an older GymDesk string.

## Week of December 28, 2026

Re-run the shadow dry run on a fresh GymDesk export the week of December 28, before the December 31 cutover. January 1, 2027 billing runs on the CRM. That export must include, on every membership, the billing frequency, the payment method (`payment_method_type` on GymDesk's recurring export), and a schedule date: the scheduled last-paid date (`last_paid_on`) and/or the next payment date (`next_payment_date` or `next_bill_on`).

`last_paid_on` is the scheduled date of the last tuition draft: the date that draft was supposed to run. Load that column from the tuition schedule. A card charge date, a settlement date, and GymDesk's any-purchase Last Payment column are different dates and stay out of `last_paid_on`.

### Expected GymDesk column names

Headers are matched case-insensitively after trimming. The recurring membership export uses these names:

| What | GymDesk column | Also accepted |
|---|---|---|
| Payment method | `payment_method_type` | `payment method type`, `pay_method_type`, `pay method type`, `payment_method`, `pay_method`, `payment method` |
| Billing frequency | `billing_frequency` | `frequency`, `billing frequency` |
| Membership (marks the row billable) | `membership` | `membership_type`, `membership type`, `membership_name`, `membership name`, `membership_plan`, `membership plan` |
| Scheduled last tuition draft | `last_paid_on` | `last_paid`, `last_payment_on`, `last paid on` |
| Next payment date | `next_payment_date` | `next_bill_on`, `next payment date`, `next bill date`, `next_bill_date` |

`payment_method_type` is the payment-method column on GymDesk's recurring export. The live export uses `Payment Card` and `Bank Account`. Values are normalized case-insensitively, and `_` or `-` is treated as a space, so `Payment Card`, `ACH-manual`, and `e-check` compare as `payment card`, `ach manual`, and `e check`.

| GymDesk value | Stored as | Billing run |
|---|---|---|
| `Payment Card`, `card`, `credit card`, `debit`, `debit card`, `cc`, `card on file` | `autopay_method = card`. `manual_payment` false. | Auto-draft on a card CIM profile. `card_on_file` must be yes, or a card profile must exist. |
| `Bank Account`, `bank`, `ACH`, `eCheck`, `e-check`, `checking`, `savings` | `autopay_method = bank`. `manual_payment` false. `payment_method_on_file` is true only when `card_on_file` is yes. | Auto-draft when `card_on_file` is yes, or when a stored bank payment profile exists for that member and merchant. Otherwise the row is held for staff with the no-payment-method gate (`no_card`). Not manual. |
| `Manual`, `manual payment`, `cash`, `check`, `cheque`, `ACH manual`, `manual ACH`, `invoice`, `comp`, `offline` | `manual_payment` true. `autopay_method` null. | Blocked and listed for staff. Plain `ACH` is not in this list. |
| Blank, or any other value (`Venmo`, and the rest) | Not stored. | The row is rejected. It is not saved as a card. |

`card_on_file` is the export flag for a method on file. For a Payment Card row and for a Bank Account row, yes stores `payment_method_on_file` true, and no or blank stores false. A bank row is not on file just because the payment method type is Bank Account, ACH, or eCheck. The billing gate's `no_card` reason means no payment method on file. A bank family is drafted when `payment_method_on_file` is true or a stored bank profile (`payment_profiles.method_type = bank`) exists for that family and merchant. A card family is still blocked when `card_on_file` is no and no card profile exists. An explicit no-method flag (`payment_method_on_file` / `method_on_file` / `has_payment_method` set to no, or `no_payment_method` set to yes) stores `payment_method_on_file` false. Cash, check, and ACH manual stay manual and are not auto-drafted. An imported January draft also needs `payment_profiles.link_status = confirmed` on that school's merchant. A GymDesk member id is not used as the CIM merchant customer id at charge time. The crosswalk format is in [BILLING.md](BILLING.md). `crm/migrations/027_payment_profile_link.sql` adds the column. That file is not applied to a live database by this change.

The recurring export also uses `member_name`, `gymdesk_member_id`, and `discount`. `member_name` fills first and last when `first_name` is empty. `gymdesk_member_id` is the member id when `member_id` is empty. `discount` is not `discount_bps`. A value in `discount` does not reject the row and is not written as basis points.

A file with a frequency or membership column and no payment-method column rejects every billable row. It is not defaulted to a card. A member roster that has neither column is unchanged. The roster product column `plan` is not a membership column. `memberships.autopay_method` and `payment_profiles.method_type` are the card-versus-bank distinction (`crm/migrations/023_autopay_method.sql`). `payment_profiles` does not store a card last-4. `crm/migrations/024_drop_payment_profile_last4.sql` drops that column when it is present. Authorize.net customer and payment profile ids are the payment references. Those files are not applied to a live database by this change.

The first CRM draft is on or after January 1, 2027:

- when `last_paid_on` is present, the next draft is one interval after that scheduled date, then stepped forward by the frequency until it lands on or after January 1
- that stepped date is not earlier than GymDesk's next payment date when the next payment date is already on or after January 1. A yearly or every-6-month line with next payment 2028-01-01 stays on 2028-01-01. A 2027 rate file's first charge does not pull it forward. An override that ignores GymDesk's next draft may still use its own date
- when `last_paid_on` is absent, the GymDesk next payment date is the draft date when it is already on or after January 1, and is stepped forward by the frequency until then when it is earlier
- a membership that has a frequency and neither date is rejected, with the row number, the member id, and the reason
- a blank frequency, a blank member name on the recurring file, or a schedule whose member is not on the roster is rejected the same way. The active roster member is also listed as `no_billing_schedule` so the row is not a silent skip
- the join date is not the billing anchor, and a missing date is not filled with a hardcoded day

`crm/scripts/gymdesk-load.ts --refresh` reloads GymDesk history for the schools in the export. The stable key is the school plus the GymDesk source id (`gymdesk_ref`, or `gymdesk_lead_id` for leads). A payment whose status changed from scheduled to paid or refunded is updated. Payments, bookings, check-ins, and pro shop sales that the new export no longer has are removed from the imported tables for that school only. A missing lead is marked `inactive`. The dry run reads the test database, prints inserted, updated, and removed counts, and rolls back. Commit applies that plan in the same transaction as the load. Rows that did not come from GymDesk are not deleted. Live `charges`, `attendance`, `bookings`, and `leads` are not touched. The flag does not charge and it does not deploy.

The dry run must show:

- each membership keeps its GymDesk frequency (monthly stays monthly; weekly, every 2 weeks, every 6 months, and yearly draft on that grid)
- a member with two plans at one school keeps both
- the first CRM draft follows the schedule rule above, so December is not drafted again
- rows with no payment method on file, a manual payment (cash, check, ACH manual), or a blank GymDesk member id are blocked and listed, with a count and the source row, and are not drafted. A Bank Account row with `card_on_file` no or blank is in that held list unless a stored bank profile exists for the member and merchant
- a billable row with no payment-method column, a blank payment method, or a payment method other than a known card, bank, or manual value is rejected and is not drafted as a card
- DeForest matches the DeForest merchant. Both Go Ninja schools match the Go Ninja merchant. They are not rolled into Waunakee.

Unknown frequencies fail the row. They are not saved as every 4 weeks. Live charging stays off for that dry run.

## Cutover, one school

Do this on a morning when that school is **not** inside GymDesk’s draft window, or immediately after GymDesk’s draft for the day has finished and been recorded.

1. Export payments one last time. Set `paid_through_on` from the last successful tuition charge.
2. In GymDesk, stop the billing schedule for that school. Because there is no ARB, this is a GymDesk setting, not an Authorize.net cancel. Confirm with a member who was due tomorrow that GymDesk will not also charge them. This is the step that prevents double billing.
3. Flip `biller` to `lvlup` only for memberships whose `paid_through_on` is set and whose profile has a payment method.
4. Leave everyone else on `gymdesk` (which is now paused) and a task list: missing card, unmatched profile, unresolved hold.
5. Set `live_billing_enabled` for that location.
6. The first live cron submits only periods that start **after** `paid_through_on`.
7. For the next 48 hours, reconciliation reads both the new `trans_id`s and GymDesk’s payment list. Any member with a success in both systems for the same period is refunded on **our** side (we can see our `trans_id`) and filed as an incident. GymDesk having charged after the pause is a GymDesk-side void, done by a person in that merchant account, not by an automated script in this repo.

Rollback, before any live approval exists: set `live_billing_enabled` false and `biller` back to `gymdesk`, and turn GymDesk’s schedule back on. Rollback after an approval exists: leave `biller` on `lvlup` for anyone we successfully charged, and turn GymDesk on only for people we did not charge. The `charges` table is what makes that split possible. Do not “turn both on and sort it out.”

## Later schools

East Madison, then Verona, then DeForest, then the two Go Ninja schools, unless the unmatched report says a different order is safer. Each school has its own `live_billing_enabled` flag. Both Go Ninja schools charge the Go Ninja merchant. A bug at Verona does not pause Waunakee.

The members website stops sending that school’s trial bookings to `app.gymdesk.com` only after staff have run a week of trials in the CRM. Until then the proxy in `functions/api/gym-book.js` stays. Prepaid product URLs stay until prepaid terms are invoices in the CRM; a parent who already paid in the GymDesk shop is a `prepaid_term` membership with `paid_through_on` set, not a person we draft.

## Dashboard and members app during the bridge

- `finance/gymdesk` keeps receiving the bot snapshot for schools still on GymDesk. For a cut-over school, the Annual Tracker should prefer CRM collected totals. That code change is a later PR, and it should not delete the snapshot path.
- `/api/roster-import` and the Zapier upsert keep running for schools still on GymDesk. They should not overwrite a member whose `biller` is `lvlup`.
- `ceo/cancellationRequests` keeps receiving the public form until the Holds page reads the API. New CRM rows are mirrored there so the badge does not drop to zero.
- Belt journey, XP, and the red/black tracker stay on Firebase `students/{key}` until the members app reads rank events from the API. `firebase_student_key` is the join.

## Task sheets and the scheduler

Those stay on Firebase for this phase. The mapping and the order to move them are in [STAFF-OPS.md](STAFF-OPS.md). Do not turn off `ceo/tasks` or `ceo/timeclock` writes when the CRM import runs.

## Class and event registrations (Dec 24, 2026)

Upcoming class seats and event registrations are a separate load from the history archive. `crm/scripts/registrations-import.ts` writes `class_sessions`, `events`, `bookings`, `event_registrations`, leads for visitors who are not members, and belt-test roster rows. It does not write `charges`, `invoices`, `invoice_lines`, `ledger_entries`, `event_checkouts`, or `outbound_message_log`. Paid spots store the amount already collected and a link to `imported_payments`. The steps, the CSV shapes, and the verification queries are in [registrations-cutover.md](registrations-cutover.md). `gymdesk-load.ts --refresh` still does not touch those live tables.

## Done

GymDesk is retired when every school has `biller = lvlup`, the widget proxy is unused, the CSV buttons are gone, and one full interval has been collected with a reconciliation diff of zero unexpected double charges.
