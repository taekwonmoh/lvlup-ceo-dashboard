# Registrations cutover

Preserve every upcoming GymDesk class booking and event registration on the Dec 24, 2026 cutover. Paid registrations come across as already paid. The import does not charge anyone and does not message anyone.

Dry-run by default. Nothing here runs on deploy. Do not point it at `ywyvprxxtbosdfsydhrg` or `xxyndswrierztzdbjvrd` without an explicit approval for that step. The script refuses those project refs unless `--allow-production` is also set.

This does not add a Worker setting. The Worker stays at its current variable limit.

## What this does not do

- No charges, invoices, invoice lines, ledger rows, event checkouts, or POS lines.
- No Authorize.net, QuickBooks, Resend, or Twilio calls, and no outbound messages.
- No eligibility or capacity rejection. A full event is still loaded and listed.
- No deletes. A re-run updates the same `gymdesk_ref` and does not insert a second row.
- No past bookings. Rows before the as-of date (default `2026-12-24`) stay in `imported_bookings`.
- Guest RSVPs become event registrations. A `party_bookings` row is written when the host is known and the school has an active package. The paid price picks the package. When no package has that price, the school's default package is used and the report notes `package_defaulted`. `charged` stays false. The host token is not created.
- No ATA EZSignup comparison.

`crm/supabase/migrations` is a stale copy. This change does not add a file there. Apply `crm/migrations/144_registrations_import.sql`, `crm/migrations/146_website_signup_members.sql`, and `crm/migrations/153_registrations_occurrence_unique.sql` only, with `npm run migrate`, and only on the database that was approved. 146 adds `members.source` and `members.import_batch` so a Website Signup can be tagged. 153 widens the imported session unique indexes so a recurring GymDesk `session_id` can keep one row per date. Neither removes rows.

## Schema

Migration 144 adds columns. It does not remove rows.

| Table | Columns |
|---|---|
| `event_registrations` | `source`, `gymdesk_ref`, `registered_at`, `amount_paid_cents`, `payment_status`, `paid_on`, `imported_payment_id`, `waitlist_position`, `import_batch` |
| `bookings` | `source`, `gymdesk_ref`, `booked_at`, `recurrence_group`, `import_batch` |
| `events` | `gymdesk_session_ref`, `import_batch` |
| `class_sessions` | `gymdesk_session_ref`, `import_batch` |

`payment_status` is `paid`, `free`, `refunded`, or `unknown`. `gymdesk_ref` is a SHA-256 of school, person, session name, date, and start time. Partial unique indexes keep a re-run on one row.

`imported_payment_id` references `imported_payments` with `ON DELETE SET NULL`. The history refresh deletes archive payment rows. The registration keeps `amount_paid_cents` and `payment_status` when that archive row goes away.

`external_ids.system` already allows `gymdesk`, and `entity_type` has no check (migrations 001, 006, and 060). Lead, class, and belt-test crosswalks use that existing constraint. Migration 144 does not widen it.

`event_registrations` still requires `family_id` when `member_id` is set. A member with no family is an exception and is not inserted. Class `bookings` do not have that check, so a class seat does not need a family.

`testing_registrations.member_id` is required. A belt-test lead gets an event registration and does not get a testing-roster row.

## Mapping

The school is the export folder (`waunakee`, `verona`, `eastmad`, `deforest`, `goninjaW`, `goninjaV`). A school column that names a different school is `school_mismatch` and is not loaded. The session name is not used to pick the school.

Session kind, first match wins. An override file replaces this for one name:

| Name contains | Kind | Event type |
|---|---|---|
| birthday, party | party | `party` |
| summer camp | camp | `summer_camp` |
| camp, no school | camp | `camp` |
| belt test, testing, midterm | belt_test | `belt_test` |
| tournament, warrior, invitational | event | `tournament` |
| clinic | event | `clinic` |
| seminar, workshop | event | `seminar` |
| parents night, pno | event | `parents_night_out` |
| rsvp, gala, private lesson | event | `other` |
| anything else | class | (class session, not an event) |

`overrides.csv` columns: `session`, `kind`. `kind` may be `class`, `event`, `belt_test`, `camp`, `summer_camp`, `party`, `tournament`, `clinic`, `seminar`, `parents_night_out`, `pno`, `other`, or `unknown`. `unknown` is reported and not loaded.

One class template groups rows that share a schedule id and start time. Each date is a `class_sessions` row. A cancelled schedule row is a session with `status = cancelled`. The booking is still loaded.

GymDesk can reuse one `session_id` on every date of a recurring row. Open "Birthday Party Available for Booking" slots do this. The importer keeps each date. A schedule row is the same occurrence only when school, `session_id`, date, and start all match. A booking matches that occurrence. When the booking carries a session id, the match is session id plus date, and the start time when that day has more than one slot. A session id with no date match is used only when that id appears once in the school schedule. The name, date, and start still match when the session id is absent.

One event per school, session id, date, and start. The same name on the same date at two times stays two events, so the registrations do not merge. `events.registered` and `waitlist_count` are set from the loaded rows for that occurrence. Published stays false on insert and is not cleared on a later run.

A person matches a CRM member by `firebase_student_key = gymdesk_<id>` or by `external_ids` (`system = gymdesk`, `entity_type = member`), then an existing lead, then a visitors or leads export row. A visitors or leads row that is not already a member becomes one lead (`source` `gymdesk_visitor` or `gymdesk_lead`, pipeline `new`), except a GymDesk Website Signup. No marketing preference is written. A members-export row that is not already in the CRM is `person_not_found`.

A Website Signup (status or type on the visitors or leads row, or status `website signup` on a Movement Academy row for that same person) becomes a family and a member instead of a lead. The member is `source` `gymdesk_website_signup`, `import_batch` is the batch label, and `external_ids` (`system = gymdesk`, `entity_type = member`) stores the GymDesk id. `firebase_student_key` is `gymdesk_<id>`. A second run finds that id and does not insert another family. Name, date of birth, and age come from the visitor or lead row when those columns are present. Guardian name, phone, and email go on `member_contacts` (`kind` `other`, relationship `guardian`) and the email is also stored on the member when it is a normal address. The import does not send a message and does not create a billing schedule. The dry-run report field `membersCreated` is that count. An adult on a kids' plan (the word adult, an age of 18 or more, or a date of birth that is 18 by the term start) is `adult_on_kids_plan` and that enrollment is not imported.

Class rows become `bookings` (`member` or `trial`). Event, camp, belt-test, and party rows become `event_registrations`. Belt tests also create `testing_events` and, for members, `testing_registrations`. Four or more upcoming bookings of the same class for one person share a `recurrence_group`. The series is one row per date.

`source` is `gymdesk_import`. `import_batch` is the `--batch` label, replaced when a later batch updates the row.

## Payment matching

Only event, camp, belt-test, and party rows carry a payment fact. Class seats do not have an amount column.

A payment counts when its description is `Booking: <session> - <date time>`, the school matches, and the status is paid or refunded. The session name match ignores case and repeated spaces. The date and the clock time have to match.

1. One payment per person on that session assigns that amount.
2. One payment for a family with several bookings on that session is split across those bookings. The family is the CRM `family_id` when the member has one, otherwise the `family_key` on the members export. The billed-to text is a name, so it is not used to guess. A remainder cent goes to the first row in `gymdesk_ref` order and the report counts `unevenSplits`.
3. More than one payment, or mixed paid and refunded, is `ambiguous_payment`. The amount is left empty.
4. A refunded match is stored as `payment_status = refunded` and the registration status is `cancelled`.
5. A priced session with no match is `payment_status = unknown`. The amount is not guessed.
6. A zero-price session with no match is `free`.
7. A paid or refunded booking payment with no booking is `paymentWithoutBooking` only when the session date in the description is on or after the as-of cutoff. Older booking payments in the all-dates billing export are not counted.
8. A test-pass CSV can mark a belt test paid when no payment matched. The link stays empty.
9. The amount comes from the payments CSV. `imported_payment_id` is set when `imported_payments.gymdesk_ref` matches the same payment. A missing archive row still keeps the amount and is noted as `payment_not_in_archive`.

## CSV shapes

One folder per school. A school folder may be a symlink. Files may sit in that folder, or in its newest `YYYY-MM-DD` subfolder. A dated folder of school folders is read the same way. `--school` also reads files placed directly in `--dir`. Optional `overrides.csv` and `test-pass.csv` sit next to the school folders. Headers are matched without case sensitivity. Dates may be `M/D/YYYY` or `YYYY-MM-DD`. Times may be `HH:MM` or `h:mm AM/PM`.

`--school` with no `schedule.csv` and no `schedule-sessions.csv`, or a school folder missing `bookings-upcoming.csv`, exits non-zero with `missing_export` and names those files. A file that parses to zero schedule rows and zero booking rows does not report `parityOk: true`.

`schedule.csv` or `schedule-sessions.csv` (the session list, including events). Either name is accepted. `schedule.csv` is used when it has rows.

Documented columns:

`session_id`, `schedule_id`, `name`, `instructor`, `date`, `start_time`, `end_time`, `capacity`, `waitlist_capacity`, `fee_mode`, `price`, `member_price`, `non_member_price`, `cancelled`, `program`

GymDesk session export columns, used when the documented name is absent:

| Export column | Maps to |
|---|---|
| `id` | `session_id` |
| `title` | `name` |
| `start` | `start_time` |
| `cost` | `price` |
| `cost_apply` | `fee_mode` |
| `parent_id` | `schedule_id` (a `0` is ignored) |
| `duration_min` plus `start` | `end_time`, when `end_time` is absent |
| `pricing_settings` | member and non-member prices |

`pricing_settings` is a JSON array of pricing tabs. Two shapes are read. A tab with `book_cost` / `book_cost_apply` / `tab_name` sets that audience's price (`Members` versus `Non-members`, visitors, or guests). A tab with no cost key (`id`, `event_id`, `create_lead`, `allow_free_for_others`, `tab_id`) is ignored for price, and the row uses `cost` / `cost_apply`. Unknown keys are ignored. A value that is not JSON is ignored the same way. `book_cost` is dollars. When both audiences have a price, member `0` and a positive non-member price is `members_free`, both zero is `free`, and both positive is `charge_everyone`. A single unlabeled price uses `book_cost_apply` when that word is one of the fee modes below.

`fee_mode` and `cost_apply` accept `free`, `members_free` (also `included`, `membership`, `members`, `non_members`), and `charge_everyone` (also `paid`, `everyone`, `all`). A blank capacity becomes 20 and is counted. A missing `waitlist_capacity` is 0. A missing `cancelled` is false. A missing `program` is taken from the title (ninja or movement, tigers, mini tigers, leadership), otherwise taekwondo, or goninja at a Go Ninja school.

`tab.waitlist` is not used as waitlist capacity. The sample rates for Movement Academy ages 5–7 ($139) and ages 8–12 ($159) are the preview catalog, not a confirmed GymDesk price.

`bookings-upcoming.csv` uses the existing bookings reader. These twelve columns match that reader, and the folder is the school:

`School`, `Session`, `Date`, `Time`, `Instructor`, `Member ID`, `Lead ID`, `Booked On`, `Checked In`, `Source`, `Status`, `Type`

An optional `Session ID` (also `session_id` or `class_id`) is kept on a `session_not_in_schedule` exception so staff can find that party. It is not a member id.

`payments-all.csv` uses the existing payments reader. Description, status, amount, charge date, member id, invoice number, and location are the columns the match uses. Do not include a card or account number. A cell that is only digits of card length stops the import. The scan skips phone and id columns: Phone, Mobile, Home Phone, Work Phone, ID, member_id, Member ID, and zip. Notes and other free-text columns are still scanned. The error does not include the cell value.

`members.csv`, `visitors.csv`, and `leads.csv` still accept `person_id`, `family_key`, `guardian_name` or first and last name, `child_name`, `email`.

The same school folder also reads split GymDesk member exports: `members-active.csv`, `members-website-signups.csv`, `members-canceled.csv`, `members-frozen.csv`, and any other `members-*.csv`. `members.csv` is still read when it is present. One row is kept per member id. An active member, or a `members.csv` row with no status, beats a frozen, website-signup, or canceled copy. When that standing matches, the row with more name, email, family, date-of-birth, and age fields wins, and a tie keeps `members.csv`. Empty fields on the winning row are filled from the other copy. A card-like cell in any of those files stops the import. `visitors.csv` still replaces a member row with the same id.

`visitors.csv` also accepts the member-export columns: `Member ID`, `First Name`, `Last Name`, `Email`, `Phone`, `Status`, `Type`, `Joined`, `Guardian First Name`. Phone is not written into the report or the plan file.

`leads.csv` begins `ID`, `First Name`, `Last Name`, `Phone`, `Email`, `Status`, and may include `Created` and guardian first and last name. Status `all` includes converted and closed rows. A booker matches a visitor before a lead. Duplicate lead ids keep the active status (`active`, `new`, `booked`, `trial`, `website signup`) over a closed or converted row, and then the later `Created` date. A website or signup booking that is not already a member becomes a lead instead of `person_not_found`.

`party-hosts.csv` is the host for each party session (the person who paid): `session_id` or `date` and `start`, plus `member_id`. When the file is present it chooses the host instead of the one-payment slot match. `charged` stays false. `payment_status` is `paid` when that host has a paid payment for the slot, and `unpaid` when they do not. The importer reads the school's active `party_packages` (a read, not a write) and matches school plus price. A package name on the schedule row narrows that match when it equals one package. Verona's list price is $279 and Waunakee's is $299. When the paid amount matches no package exactly, the school's default package is used (the list-price package when one is active, otherwise the lowest base package) and the report notes `package_defaulted`. The booking is still written. `charged` stays false. No active package at that school is `package_unmatched` and no party booking is written.

`camp-pass-holders-weeks.csv` is one holder per camp week: `member_id`, `week` (a date or `Week N`), and optional `session`. Each row becomes a zero-amount registration on that camp week, `payment_status` `paid`, with no charge. It follows the same rule as `--camp-pass per-week`.

`movement-academy-all-statuses.csv` columns: `plan`, `term`, `member_id`, `name`, `status`, and optional `price` (also `plan price`, `amount`, `cost`, `fee`), `age`, and `dob`. Included statuses are `active` and `website signup`. Each included row is a one-time `prepaid_term` membership with `ends_on` set and `next_bill_on` null. No `billing_schedules` row is created. Term dates come from `term` when it contains two dates, otherwise from `--ma-term-start` and `--ma-term-end`. Price comes from the plan price column when that cell is present, otherwise from a matching `payments-all.csv` row inside the term, otherwise from a dollar amount in the plan name, otherwise from the plan-name map. The map folds case, punctuation, the words `ages x-y` / `ages x to y`, a bare `x-y` age pair, and term dates in the name. Waunakee winter terms are $139, or $159 when the age band starts at 8. Verona is $119, or $139 when the age band starts at 8. A winter plan with no age band uses the school's younger rate. Anything still unpriced is `unpriced_plan` and is not imported. The dry-run report lists those plan names in `unpricedPlans`. An adult on a kids plan (the word adult on the name, an age of 18 or more, or a date of birth that is 18 by the term start) is `adult_on_kids_plan` and is not imported. `movement-academy.csv` (the paid-fee file) is unchanged.

`test-pass.csv`: `person_id`, `session`, `date`, `time`, `amount`.

`overrides.csv`: `session`, `kind`.

## Run

From `crm/`:

```
CRM_TEST_DATABASE_URL='postgresql://...@db.fzsnmkcayqhwsvicwppb.supabase.co:5432/postgres' \
  node --experimental-strip-types scripts/registrations-import.ts \
  --project-ref fzsnmkcayqhwsvicwppb \
  --dir /path/to/export \
  --batch regs_2026-12-22 \
  --plan-out /path/to/regs-plan.json
```

Add `--school waunakee` to read one school. Add `--as-of 2026-12-24` to change the upcoming cutoff. Add `--commit` to write. Production also needs `--allow-production`.

The stdout report is counts, exception totals, and the non-class session-kind table. It does not print names, contact fields, or source ids. A party session is shown as `Party (Sat 1:00)` (weekday and start), in the stdout table and in the plan file. `--plan-out` is mode 600 and holds the per-row plan as hashes, session names, dates, payment status, and amounts. It does not hold names or contact fields.

A second commit with the same files changes zero rows.

Apply order, each only after it is approved:

1. Migrations 144, 146, and 153 on the TEST database. Confirm the columns exist and no existing row changed. 153 replaces the session-id unique indexes with occurrence unique indexes.
2. Dry run. Review the session-kind table, the over-capacity notes, and the exception counts. Upcoming rows equal loaded rows plus row exceptions, per school.
3. Commit schedule and events, then registrations, or one commit of the whole plan. The script writes the plan in one transaction.
4. Run the verification queries below.
5. A later delta uses a new `--batch`. It updates matching refs and inserts only new ones.

Rollback of a batch is a delete of rows still labeled with that `import_batch` and `source = gymdesk_import`. That delete needs its own approval. The safer fix is to correct the mapping and run again.

## Verification

Substitute the batch label. These are read-only. Run them after a commit. Compare the money-table counts with a snapshot taken before the commit. The importer does not tag those tables, so the proof is that the counts did not change.

```sql
-- Registrations by school and payment status.
select e.location_id,
       r.payment_status,
       count(*) as rows,
       coalesce(sum(r.amount_paid_cents), 0) as paid_cents
from event_registrations r
join events e on e.id = r.event_id
where r.source = 'gymdesk_import'
  and r.import_batch = 'regs_2026-12-22'
group by 1, 2
order by 1, 2;

-- Status counts per event.
select e.location_id, e.name, e.starts_on, e.registered, e.waitlist_count,
       count(*) filter (where r.status = 'registered') as registered_rows,
       count(*) filter (where r.status = 'waitlisted') as waitlisted_rows,
       count(*) filter (where r.status = 'cancelled') as cancelled_rows,
       count(*) filter (where r.payment_status = 'free') as free_rows
from events e
left join event_registrations r on r.event_id = e.id
where e.import_batch = 'regs_2026-12-22'
group by e.id
order by e.location_id, e.starts_on, e.name;

-- Counter drift. Expect zero rows.
select e.location_id, e.name, e.registered, e.waitlist_count
from events e
where e.import_batch = 'regs_2026-12-22'
  and (
    e.registered is distinct from (
      select count(*) from event_registrations r
      where r.event_id = e.id and r.status = 'registered'
    )
    or e.waitlist_count is distinct from (
      select count(*) from event_registrations r
      where r.event_id = e.id and r.status = 'waitlisted'
    )
  );

-- Class seats per school and class.
select s.location_id, s.title, count(*) as seats,
       count(distinct b.recurrence_group) filter (where b.recurrence_group is not null) as series
from bookings b
join class_sessions s on s.id = b.session_id
where b.source = 'gymdesk_import'
  and b.import_batch = 'regs_2026-12-22'
group by 1, 2
order by 1, 2;

-- Leads created for this import. No marketing row is written for them.
select l.source, count(*)
from leads l
where l.source in ('gymdesk_visitor', 'gymdesk_lead')
group by 1;

-- Money and message tables. Snapshot these before the commit and compare.
select 'charges' as tbl, count(*) from charges
union all select 'invoices', count(*) from invoices
union all select 'invoice_lines', count(*) from invoice_lines
union all select 'ledger_entries', count(*) from ledger_entries
union all select 'event_checkouts', count(*) from event_checkouts
union all select 'outbound_message_log', count(*) from outbound_message_log;
```

Row parity is checked from the dry-run report: `loaded + rowExceptions = upcomingRows` for the files just read, and `parityOk` is true. Paid cents on `payment_status = paid` should match the sum of the matched payment amounts, including a sibling split. Refunded rows are listed by the status query. Unmatched payments are the report's `paymentWithoutBooking` count.

## Sample dry run

`crm/test/fixtures/registrations-cutover` is synthetic. The report below is that fixture with batch `regs_2026-12-22`. Sixteen upcoming rows load. Six are exceptions (no session, unknown kind, person not in the CRM, member with no family, school mismatch, duplicate). One dated row is before the cutoff. Four registrations are paid (16,501 cents, including an 8,001 cent sibling payment split 4,001 and 4,000). Three are free, one is refunded, two priced rows have no payment. One payment has no booking. A second booking payment, for a session before the cutoff, is not counted. No money rows and no messages are written.

```json
{"dryRun":true,"written":false,"batch":"regs_2026-12-22","asOf":"2026-12-24","schools":["waunakee"],"exportRows":23,"upcomingRows":22,"skippedPast":1,"loaded":16,"parityOk":true,"rowExceptions":{"session_not_in_schedule":1,"unknown_session_kind":1,"person_not_found":1,"member_without_family":1,"school_mismatch":1,"duplicate":1},"notes":{"uneven_split":2,"payment_unmatched":2,"cancelled_session":1,"over_capacity":1},"templates":2,"sessions":5,"events":6,"offers":6,"leads":2,"bookings":6,"registrations":10,"paid":4,"free":3,"refunded":1,"unknown":2,"paidCents":16501,"testingEvents":1,"testingRegistrations":2,"paymentWithoutBooking":1,"paymentUnparsed":0,"unevenSplits":1,"ambiguousPayments":0,"recurrenceGroups":1,"capacityDefaulted":1,"sessionKindTable":[{"name":"Belt Testing","kind":"belt_test","eventType":"belt_test","rows":3},{"name":"Forms Clinic","kind":"event","eventType":"clinic","rows":1},{"name":"Mystery Meetup","kind":"unknown","eventType":"","rows":0},{"name":"No School Camp","kind":"camp","eventType":"camp","rows":1},{"name":"Party (Fri 6:00)","kind":"party","eventType":"party","rows":1},{"name":"Party (Wed 3:00)","kind":"party","eventType":"party","rows":1},{"name":"Winter Cup Tournament","kind":"event","eventType":"tournament","rows":3}],"inserted":0,"updated":0,"unchanged":0,"moneyWrites":0,"messages":0,"partyBookings":0,"maMemberships":0,"membersCreated":0,"unpricedPlans":[],"sessionExceptions":[{"reason":"session_not_in_schedule","sessionId":""}]}
```

## Go Ninja

Folder names `goninja-waunakee` and `goninja-verona` map to `goninjaW` and `goninjaV`.

Name matching folds curly apostrophes to straight ones. Night out and PNO are parents-night events even when the name also says party. Drop and Shop, and a holiday party, are events of type `other`. A birthday party is a name that contains birthday or "available for booking", or an override. A renamed host party such as "Sample Host Party" needs the override file. `party_slots` only allow `open` and `closed`, so an imported party slot is `closed`. `party_bookings.status` stays `booked`. `payment_status` `paid` means the host already paid. `charged` stays false. The host token is not created.

`party-hosts.csv` names the host when it is present, ahead of the payment-slot guess. Otherwise a party payment matches on school, date, and time, not the session name, and only when that slot has exactly one paid payment and the payer is on the booking list. Guests are free RSVPs. Active `party_packages` for the school are loaded from the database and matched on price, and on package name when the schedule names one. Verona's package list price is $279. Waunakee's is $299. A paid amount that matches none of them uses that school's default package and is noted `package_defaulted`. `payment_status` is `paid` when the host's payment matched. `charged` stays false. A party row whose session is not in `schedule-sessions.csv` is `session_not_in_schedule`. The exception detail and `sessionExceptions` include that session id when the bookings file has one.

`--camp-pass` defaults to `single`. `per-week` adds a zero-amount registration on each camp week and points at the pass payment. An unpublished placeholder with the same school, event type, and month is updated in place. It is not cancelled and it is not deleted. Two placeholders in that month are reported as `duplicate_risk` and a new event is still inserted.

Movement Academy fee rows come from `movement-academy.csv`. `--ma-term-start` and `--ma-term-end` are required when that file is present, and when `movement-academy-all-statuses.csv` has a row whose `term` does not contain two dates. Each class label and price becomes a one-time `prepaid_term` plan. Each student in the window gets a new membership with `ends_on` set, `next_bill_on` null, and no `billing_schedules` row. `gymdesk_member_id` stays null so a $0 placeholder membership is not overwritten. There is no pickup-school column. After-school kids are enrolled full time. The all-statuses file is described with the other CSV shapes.

The staff event roster also lists confirmed `camp_registration_items` for that event. A child already on `event_registrations` under the same name is not listed twice.

## After-school weekly rate

Each due-billing run prices a Go Ninja after-school plan at **11900** cents when that same child has an active or held (`hold`) LVLUP taekwondo membership at Waunakee, East Madison, Verona, or DeForest. Otherwise the list price is **12900** cents. The choice is stored on `due_billing_lines.rate_code` (`lvlup_member` or `standard`) and `rate_note`. A staff amount override, or a stored plan amount other than 11900 or 12900, is left as stored and `rate_code` stays null. The link is `membership_members` for the child on the after-school membership. A sibling's LVLUP membership does not change this child's rate. The due-billing job still does not submit a charge.
