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
- No `party_bookings` rows. Guest RSVPs become event registrations. Host, package, and deposit are not in the bookings export, so staff finish those from the party list.
- No ATA EZSignup comparison.

`crm/supabase/migrations` is a stale copy. This change does not add a file there. Apply `crm/migrations/144_registrations_import.sql` only, with `npm run migrate`, and only on the database that was approved.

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

One event per school, session id, and start. The same name on the same date at two times stays two events, so the registrations do not merge. `events.registered` and `waitlist_count` are set from the loaded rows. Published stays false on insert and is not cleared on a later run.

A person matches a CRM member by `firebase_student_key = gymdesk_<id>` or by `external_ids` (`system = gymdesk`, `entity_type = member`), then an existing lead, then a visitors or leads export row. A visitors or leads row that is not already a member becomes one lead (`source` `gymdesk_visitor` or `gymdesk_lead`, pipeline `new`). No marketing preference is written. A members-export row that is not already in the CRM is `person_not_found`. The import does not create members.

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
7. A paid or refunded booking payment with no booking is `paymentWithoutBooking`.
8. A test-pass CSV can mark a belt test paid when no payment matched. The link stays empty.
9. The amount comes from the payments CSV. `imported_payment_id` is set when `imported_payments.gymdesk_ref` matches the same payment. A missing archive row still keeps the amount and is noted as `payment_not_in_archive`.

## CSV shapes

One folder per school. Optional `overrides.csv` and `test-pass.csv` sit next to the school folders. Headers are matched without case sensitivity. Dates may be `M/D/YYYY` or `YYYY-MM-DD`. Times may be `HH:MM` or `h:mm AM/PM`.

`schedule.csv` (the session list, including events):

`session_id`, `schedule_id`, `name`, `instructor`, `date`, `start_time`, `end_time`, `capacity`, `waitlist_capacity`, `fee_mode`, `price`, `member_price`, `non_member_price`, `cancelled`, `program`

`fee_mode` accepts `free`, `members_free` (also `included` or `membership`), and `charge_everyone` (also `paid`). A blank capacity becomes 20 and is counted.

`bookings-upcoming.csv` uses the existing bookings reader. These twelve columns match that reader, and the folder is the school:

`School`, `Session`, `Date`, `Time`, `Instructor`, `Member ID`, `Lead ID`, `Booked On`, `Checked In`, `Source`, `Status`, `Type`

`payments-all.csv` uses the existing payments reader. Description, status, amount, charge date, member id, invoice number, and location are the columns the match uses. Do not include a card or account number. A cell that is only digits of card length stops the import.

`members.csv`, `visitors.csv`, and `leads.csv`: `person_id`, `family_key`, `guardian_name` or first and last name, `child_name`, `email`.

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

The stdout report is counts, exception totals, and the non-class session-kind table. It does not print names, contact fields, or source ids. `--plan-out` is mode 600 and holds the per-row plan as hashes, session names, dates, payment status, and amounts. It does not hold names or contact fields.

A second commit with the same files changes zero rows.

Apply order, each only after it is approved:

1. Migration 144 on the TEST database. Confirm the columns exist and no existing row changed.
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

`crm/test/fixtures/registrations-cutover` is synthetic. The report below is that fixture with batch `regs_2026-12-22`. Sixteen upcoming rows load. Six are exceptions (no session, unknown kind, person not in the CRM, member with no family, school mismatch, duplicate). One dated row is before the cutoff. Four registrations are paid (16,501 cents, including an 8,001 cent sibling payment split 4,001 and 4,000). Three are free, one is refunded, two priced rows have no payment. One payment has no booking. No money rows and no messages are written.

```json
{"dryRun":true,"written":false,"batch":"regs_2026-12-22","asOf":"2026-12-24","schools":["waunakee"],"exportRows":23,"upcomingRows":22,"skippedPast":1,"loaded":16,"parityOk":true,"rowExceptions":{"session_not_in_schedule":1,"unknown_session_kind":1,"person_not_found":1,"member_without_family":1,"school_mismatch":1,"duplicate":1},"notes":{"uneven_split":2,"payment_unmatched":2,"cancelled_session":1,"over_capacity":1},"templates":2,"sessions":5,"events":6,"offers":6,"leads":2,"bookings":6,"registrations":10,"paid":4,"free":3,"refunded":1,"unknown":2,"paidCents":16501,"testingEvents":1,"testingRegistrations":2,"paymentWithoutBooking":1,"paymentUnparsed":0,"unevenSplits":1,"ambiguousPayments":0,"recurrenceGroups":1,"capacityDefaulted":1,"sessionKindTable":[{"name":"Belt Testing","kind":"belt_test","eventType":"belt_test","rows":3},{"name":"Birthday Party","kind":"party","eventType":"party","rows":1},{"name":"Family RSVP","kind":"party","eventType":"party","rows":1},{"name":"Forms Clinic","kind":"event","eventType":"clinic","rows":1},{"name":"Mystery Meetup","kind":"unknown","eventType":"","rows":0},{"name":"No School Camp","kind":"camp","eventType":"camp","rows":1},{"name":"Winter Cup Tournament","kind":"event","eventType":"tournament","rows":3}],"inserted":0,"updated":0,"unchanged":0,"moneyWrites":0,"messages":0,"partyBookings":0,"maMemberships":0}
```

## Go Ninja

Folder names `goninja-waunakee` and `goninja-verona` map to `goninjaW` and `goninjaV`.

Name matching folds curly apostrophes to straight ones. Night out and PNO are parents-night events even when the name also says party. Drop and Shop, and a holiday party, are events of type `other`. A birthday party is a name that contains birthday or "available for booking", or an override. A renamed host party such as "Sample Host Party" needs the override file. `party_slots` only allow `open` and `closed`, so an imported party slot is `closed`. `party_bookings.status` stays `booked`. `payment_status` `paid` means the host already paid. `charged` stays false. The host token is not created.

A party payment matches on school, date, and time, not the session name, and only when that slot has exactly one paid payment and the payer is on the booking list. Guests are free RSVPs. A missing package price is `package_unmatched` and no party booking is guessed.

`--camp-pass` defaults to `single`. `per-week` adds a zero-amount registration on each camp week and points at the pass payment. An unpublished placeholder with the same school, event type, and month is updated in place. It is not cancelled and it is not deleted. Two placeholders in that month are reported as `duplicate_risk` and a new event is still inserted.

Movement Academy rows come from `movement-academy.csv`. `--ma-term-start` and `--ma-term-end` are required when that file is present. Each class label and price becomes a one-time `prepaid_term` plan. Each student in the window gets a new membership with `ends_on` set, `next_bill_on` null, and no `billing_schedules` row. `gymdesk_member_id` stays null so a $0 placeholder membership is not overwritten. There is no pickup-school column. After-school kids are enrolled full time.

The staff event roster also lists confirmed `camp_registration_items` for that event. A child already on `event_registrations` under the same name is not listed twice.

## After-school weekly rate

Each due-billing run prices a Go Ninja after-school plan at **11900** cents when that same child has an active or held (`hold`) LVLUP taekwondo membership at Waunakee, East Madison, Verona, or DeForest. Otherwise the list price is **12900** cents. The choice is stored on `due_billing_lines.rate_code` (`lvlup_member` or `standard`) and `rate_note`. A staff amount override, or a stored plan amount other than 11900 or 12900, is left as stored and `rate_code` stays null. The link is `membership_members` for the child on the after-school membership. A sibling's LVLUP membership does not change this child's rate. The due-billing job still does not submit a charge.
