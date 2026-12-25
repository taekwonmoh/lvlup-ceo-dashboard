# GymDesk Export — Migration Runbook (`mig-export`)

The one-time GymDesk data pull that the CRM cutover consumes. This is the
**export surface** spec: exactly which GymDesk admin exports to request, what
columns each file must carry, the file/format expectations, and the order the
downstream `mig-*` imports read them. It **moves no data and calls no network** —
the parsers here take export text and return typed rows. The actual load into
Postgres is owned by the later `mig-*` items.

> **Cards cannot be exported.** GymDesk does not release stored card/bank
> numbers in any admin export, and this spec never asks for them. Moving the
> on-file payment methods is decided separately in **`mig-cards`** (an
> Authorize.net CIM profile hand-off, not a CSV). Nothing in this export carries
> a PAN; a card-like value found in a billing column is flagged, not stored.

---

## 0. TL;DR

1. From the GymDesk admin, pull the exports in the table below. Do a first pass
   on 13 January, a delta on 15 January, and a final pull at the freeze, after
   billing is paused in GymDesk. Include former and inactive members, and confirm
   Go Ninja Verona (a real zero is a result). After GymDesk is cancelled on
   18 January 2027 it is not readable. The files and the row-count manifest stay
   on the box, outside git.
2. Save each as UTF-8 **CSV or TSV** (both are accepted). Keep the header row.
3. Every file is keyed by the **numeric GymDesk member id** (`member_id`) so the
   entities join. Households also carry a `household_id`.
4. Hand the files to the `mig-*` importers in the order in §3. Members first;
   everything else references member ids.

The parsers live in [`src/gymdesk-export.ts`](../src/gymdesk-export.ts) (new
entities) and [`src/gymdesk.ts`](../src/gymdesk.ts) (members, attendance, leads,
CIM matching — already built, not duplicated). Each parser returns
`{ rows, rejected }`: malformed rows are flagged with a reason and a 1-based row
number, never silently dropped.

---

## 1. The required exports

| # | GymDesk export | File (suggested) | Parser | Entity |
|---|---|---|---|---|
| 1 | Members / Students | `gymdesk-members.csv` | `parseMembersCsv` (`gymdesk.ts`) | members |
| 2 | Accounts / Families (guardians) | `gymdesk-guardians.csv` | `parseGuardiansCsv` | households / guardians |
| 3 | Emergency contacts | `gymdesk-emergency-contacts.csv` | `parseEmergencyContactsCsv` | emergency contacts |
| 4 | Recurring billing / memberships | `gymdesk-billing-schedules.csv` | `parseBillingSchedulesCsv` | recurring billing schedules |
| 5 | Account balances & credits | `gymdesk-balances.csv` | `parseBalancesCsv` | balances & prepaid credits |
| 6 | Attendance / check-ins | `gymdesk-checkins.csv` | `parseCheckinsCsv` | attendance / check-ins |
| 7 | Belt / rank history | `gymdesk-rank-history.csv` | `parseRankHistoryCsv` | belt / rank history |
| 8 | Payments / transactions | `gymdesk-payments.csv` | `parsePaymentHistoryCsv` | payment history |
| 9 | Bookings, including trials | `gymdesk-bookings.csv` | `parseBookingsCsv` | bookings |
| 10 | Leads and trials | `gymdesk-leads-export.csv` | `parseLeadsCsv` | leads |
| 11 | Member notes | `gymdesk-notes.csv` | `parseMemberNotesCsv` | notes |
| 12 | Pro shop sales | `gymdesk-pro-shop.csv` | `parseProShopCsv` | pro shop |
| 13 | Signed waivers (reference only) | `gymdesk-waiver-documents.csv` | `parseWaiverDocumentsCsv` | waiver archive keys |
| 14 | Email unsubscribe and SMS opt-out | `gymdesk-opt-outs.csv` | `parseOptOutsCsv` | suppressions |

Representative synthetic fixtures for every file live in
[`fixtures/`](../fixtures) (`gymdesk-*.csv`). They contain no real member PII and
are what the tests parse.

---

## 2. Required columns per file

Header names are matched **case-insensitively** and accept common aliases
(e.g. `member_id` / `student_id`, `location` / `school`, `phone` / `mobile` /
`cell`). **Required** columns must be present and non-empty or the row is
flagged; **optional** columns may be absent entirely.

Dates may be US `M/D/YYYY` or ISO `YYYY-MM-DD` (normalized to ISO). Money may
include `$`, thousands commas, a leading `-`, or accounting `( )` for a credit.

### 1. Members (`gymdesk-members.csv`) — existing

Required: `member_id` (numeric GymDesk id, 4–12 digits), `first_name`.
Optional: `last_name`, `status`, `joined`, `rank`, `email`, `location`, `plan`,
`amount`. See `gymdesk.ts`/`import-job.ts`; this runbook does not restate the
member/billing load, which is already built.

`status` includes former and inactive members. `importStaging` still creates
live memberships for `active` and `hold` only. Everyone else is recorded by
`importGymdeskArchive` in `imported_former_members`, with no membership and no
billing schedule. Class tiers in the export are Standard, ADP, and Legacy.
Leadership is not a class tier. ATA numbers are not imported by this loader.

### 2. Guardians / households (`gymdesk-guardians.csv`)

Required: `household_id` (a.k.a. `account_id`/`family_id`); a name
(`first_name`+`last_name`, or a combined `guardian_name`); **and** at least one
of `email` / `phone`.
Optional: `relationship`, `is_primary`, `location`, `member_ids` (the student
ids in the household, separated by `,` `;` or `|`). Multiple guardians on one
household are separate rows sharing the `household_id`.

### 3. Emergency contacts (`gymdesk-emergency-contacts.csv`)

Required: `member_id` (the student), a name (`contact_name`, or
`first_name`+`last_name`), and `phone`.
Optional: `relationship`, `email`, `priority` (integer). A student may have
several rows.

### 4. Recurring billing schedules (`gymdesk-billing-schedules.csv`)

Required: `member_id`, `frequency` (e.g. `monthly`), `amount`.
Optional: `plan`, `next_bill_on`, `payment_method_type` (kept as the raw
GymDesk label — classification into card/bank/manual happens in the staging
import, not here), `status`, `discount_bps`, `location`. **No card numbers.**

### 5. Account balances & prepaid credits (`gymdesk-balances.csv`)

Full-export folder names: `balances.csv`, `balances-*.csv`, `open-balances.csv`,
or `account-balances.csv`. One file per school folder.

Required: at least one of `member_id` / `household_id` (`Member ID` is accepted).
Optional: `balance` (also `open balance`, `amount owed`, `balance due`,
`amount due`; positive = owed, negative or `( )` = account credit; a missing
balance is treated as `0`), `prepaid_credits` (stored prepaid / session-pack
credit, normalized to a non-negative amount), `as_of` (`As Of`), `location`.
A `--tier full` load records the owed amount even when that person is not a
live member. `--tier parked` counts the rows and does not load them.

### 6. Attendance / check-ins (`gymdesk-checkins.csv`)

Full-export folder names: `attendance.csv`, `attendance-YYYY-MM.csv`, or
`checkins-YYYY-MM.csv`. `attendance-summary.csv` is a rollup and is not loaded.

Required: `member_id` (`Member ID`) and a readable `date` (`Date`, or
`Checked In` as `M/D/YYYY h:mma`).
Optional: `class` / `session`, `program`, `instructor`, `location` / `school`,
`type`. A minimal members-only export (just `member_id` + `date`, like
`fixtures/gymdesk-attendance.csv`) is accepted; the richer columns are kept
when present. Ask GymDesk for one row per check-in, not a count.

### 7. Belt / rank history (`gymdesk-rank-history.csv`)

Full-export folder names: `rank-history.csv`, `rank-history-*.csv`,
`ranks-history.csv`, or `belt-history.csv`. This is one row per award, not the
current belt on the member roster and not `rank-promotions-*.csv` (that file
is member ids grouped by program and is not history).

Required: `member_id` (`Member ID`) and a `rank` / `belt` label.
Optional: `awarded_on` (`Date`, `Awarded On`, `Promotion Date`), `program`,
`type` (defaults to `promotion`), `instructor`, `location`. One row per award;
order within a member is preserved.

Labels that are not already a canonical rank are matched through
`gymdesk_rank_label_map`. Pass the approved map with `--rank-map`
(`raw_label,program,canonical_rank_id`). The file stays outside git. A label
that still does not match is stored with `resolved` false and listed in the
manifest `rankUnmapped` array (label and count, no member id). The live list
of non-canonical labels is not committed.

### 8. Payments (`gymdesk-payments.csv`)

Full-export file: `payments-all.csv`. It must include declined and refunded
rows, not only paid rows. Filtered files (`payments-refunded.csv`,
`payments-scheduled.csv`, and the pending, overdue, and canceled files) are
loaded only when `payments-all.csv` is absent, so a refund is not dropped and
is not counted twice.

The GymDesk payments export columns are `Scheduled`, `Charge Date`
(`MM/DD/YYYY`), `Member ID`, `Name`, `Description`, `Invoice #`, `Status`,
`Type`, `Amount`, `Tax`, `Processing Fee`, `Total`, `Refunded`, `Billed to`,
`Transaction ID`, `Payment Class`, `Sign-up Channel`. `Name` links through
`Member ID` and is not stored again. `Transaction ID` is the idempotency key
per school: a second row with the same id updates the first, and a refunded
row wins over a paid row with that id. Declines and refunds are kept. A
card-like value is rejected. Rows for former members are kept.

A flat file may instead use `member_id`, `date`, and `amount`, plus optional
`status`, `kind`, `method` (the words "Payment Card" or "Bank Account", never
a card or account number), `reference`, and `location`.

### 9. Bookings (`gymdesk-bookings.csv`)

Required: a readable `date`, and either `member_id` or `lead_id`.
Optional: `class`, `kind` (`member` or `trial`), `status`, `location`. A trial
may have a lead id and no member id.

### 10. Leads and trials (`gymdesk-leads-export.csv`)

Required: `lead_id`, a known `location`, and a guardian or child name.
Optional: `email`, `child_age`, `source`, `status`, `trial_on`. A trial date or
a trial status marks the row as a trial. Sample files use `@example.test`
addresses and do not include a phone column.

### 11. Notes (`gymdesk-notes.csv`)

Required: `member_id`, a readable `date`, and a `body`.
Optional: `author`, `location`. A `tel:` or `sms:` link is rejected.

### 12. Pro shop (`gymdesk-pro-shop.csv`)

Required: a readable `date`, an item name or sku, and `amount`.
Optional: `member_id` (blank is a walk-up), `qty`, `status`, `location`. This
is a sales record. It does not create a class tier.

### 13. Waiver documents (`gymdesk-waiver-documents.csv`)

Required: `member_id`, `signed_on`, and `document_ref`.
Optional: `template`, `minor`, `signer_role`, `location`. `document_ref` is an
archive key such as `box/waivers/sample-10000001`. A signed date with no
reference is rejected. The PDF stays in the off-git archive. A minor waiver is
stored as `minor_21_year` so the retention floor is visible. No PDF bytes are
loaded into Postgres.

### 14. Opt-outs (`gymdesk-opt-outs.csv`)

Required: `channel` (`email` or `sms`) and `address`.
Optional: `reason`, `location`, `member_id`. The loader upserts
`message_suppressions` so an address that already opted out stays suppressed.
It does not send a message. Sample SMS rows use a fictional `+15555550100`
number. Do not put a `tel:` or `sms:` link in the file.

---

## 3. Order downstream imports consume them

The files are loaded in dependency order, because everything keys off the member
and household ids created first:

1. **`mig-members`** — members (file 1) + guardians/households (file 2). Creates
   members, families, guardians, and the identity crosswalk every other entity
   joins to.
2. **`mig-members`** (same item) — emergency contacts (file 3), attached to the
   members from step 1.
3. **`mig-schedules`** — recurring billing schedules (file 4), onto the
   memberships. Gated OFF; nothing bills.
4. **`mig-balances`** — account balances & prepaid credits (file 5).
5. **`mig-history`** — attendance/check-ins (file 6) and belt/rank history
   (file 7) for members `importStaging` kept.
6. **`mig-archive`** — payments, bookings, leads and trials, notes, pro shop,
   waiver references, and opt-outs (files 8–14), plus former members and their
   check-ins and rank awards. This extends the earlier loaders. It does not
   replace them and it does not create billing memberships for former members.
7. **`mig-cards`** — the on-file payment methods. **Not a CSV from this export**;
   an Authorize.net CIM hand-off, decided separately.
8. **`mig-validate`** — re-parses the whole set and reconciles counts per entity
   and per location against GymDesk, including the archive categories.

## 4. Location ids

Every `location` / `school` value is mapped to a **canonical loc id** by
`locationIdFromName` (shared from `gymdesk.ts`): `waunakee`, `eastmad`,
`verona`, `deforest`, `goninjaW`, `goninjaV`. "East Madison" maps to `eastmad`
(**never** `eastmadison`). An unrecognized location leaves the id blank rather
than guessing; `mig-validate` surfaces blanks.

## 5. Format expectations

- UTF-8, CSV or TSV (auto-detected per file), header row kept. A leading BOM is
  tolerated.
- Quoted fields, escaped `""`, and CRLF line endings are handled.
- Blank lines are ignored.
- Files are **untrusted export data**: keep each pull in its own directory and
  pass paths to the parsers; the parsers never execute file content.
- No card/bank account numbers appear in any file (see the note at the top).

## 6. Validation (`mig-validate`)

The final migration step is a **read-only** reconciliation, exposed as
`GET /v1/platform/migration/validate` (finance/owner only). It re-parses the
export (source of truth) and reads the additive `imported_*` record tables, then
reports — **per location and company-wide** — source total, migrated total,
delta, and PASS/FAIL for:

- **member count** — in-scope export members vs. the loaded members
  (identity crosswalk).
- **recurring billing $** — export schedule amounts vs.
  `imported_billing_schedules`.
- **account balances $** — signed balance + creditable, export vs.
  `imported_account_balances`.
- **CIM link coverage** — every imported member has a reconciliation record;
  linked vs. unlinked (by `unlinked_reason`), plus orphan CIM profiles.
- **attendance / rank rows** — export vs. `imported_checkins` /
  `imported_rank_history`, for active and hold members.
- **archive counts** — former members, payments, bookings, leads, notes, pro
  shop, waiver document references, email opt-outs, SMS opt-outs, and former
  members' check-ins and rank rows. Former and inactive members are included.
  The comparison is exact. `GET /v1/platform/migration/safe-to-cancel` reads
  these counts. It does not delete data and it does not cancel GymDesk.

Tolerance is **exact** for counts and **zero-cent** for dollar totals. It rolls
up, as explicit FAILs, the loader outcomes it does not recompute: a schedule
flagged `reconciliation='conflict'` (with the member id), and any parser rows
dropped as rejected. Unlinked CIM families and unresolved belts are surfaced for
review. The endpoint **only reads** — it never migrates, charges, or flips a
gate (`crm/src/mig-validate.ts`: `computeSourceTotals` and
`buildReconciliationReport` are pure; only `readMigratedTotals` touches the DB,
through plain SELECTs).

## 7. Loader next bill, schedule gaps, and `--refresh`

`crm/scripts/gymdesk-load.ts` is dry-run unless `--commit`. The first CRM draft still steps from `last_paid_on` onto or after 2027-01-01. It does not move earlier than GymDesk's `next_payment_date` when that date is already on or after the cutover. Yearly and every-6-month prepaid lines keep a 2028 next payment. A 2027 rate file's first charge does not replace that later date. An override with ignore-GymDesk-next may still name its own date.

A recurring row with a blank frequency, a blank member name, or an unknown frequency is rejected with the row number and the GymDesk member id. If that person is still an active roster membership, the reject file also lists `no_billing_schedule`. The row is not stored as every 4 weeks and the skip is not silent. `prepaid` maps to yearly. `twice a year` and `semi annually` map to every 6 months.

`--refresh` upserts GymDesk history by school and source id and then reconciles, inside the load transaction:

| Table | Missing from the new export |
|---|---|
| `imported_payments` | kept. One still waiting to be paid (scheduled, pending, overdue, upcoming) is set to `canceled` |
| `imported_bookings` | deleted, this school, `gymdesk_ref` only |
| `imported_checkins` and `imported_former_checkins` | deleted, this school, `gymdesk_ref` only |
| `imported_leads` | `status` set to `inactive` |
| `imported_pro_shop_sales` | kept |

A dry run with `CRM_TEST_DATABASE_URL` prints inserted, updated, and removed counts and rolls back. Without that URL the dry run says the database was not read. Commit applies the same counts. A payment or shop row that comes back under another id (its transaction number is known now, or its row number moved) updates the stored row, and a blank in the export never clears a stored value. Live `charges`, `attendance`, `bookings`, and `leads` are not deleted. A row that did not come from GymDesk is not deleted. The command does not charge and it does not deploy.

`--exported-on YYYY-MM-DD` is the day somebody downloaded the files. It is saved with the load. A school's first billing run charges nobody until the CRM can tell that every GymDesk payment from before the start date is here. It takes one load of this command, or one merged payment history file (section 8), whose own payments go back at least 31 days before the start date. A load without a payment file, or with only the newest days in it, proves nothing. The report says `paymentsFrom` and the first day. The files must also be made on the start date or later, and one of these shows it:

- the load brought a payment GymDesk really took or tried (paid, refunded, declined, or waiting with a transaction number), dated on the start date or later. Rows that are only planned, and canceled rows, never count
- it was loaded with `--exported-on` on the start date or later. That is refused when the files have no payment in them

Every payment row has to come in too. A row with no amount, no member id, no date, or a person who is not in the files is left out, and it could be a tuition payment. The report then says `paymentsSkipped` and how many, and `--reject-file` lists them. Until that is 0 the load proves nothing, whichever way the day is shown. Look each row up in GymDesk. Fix the file, or enter what is missing, and load again with `--payment-rows-checked` and the number from the report.

A load from before December 25, 2026 did not count the rows it left out, so it does not count, and neither do payments put in some other way. Load the files once more with this command.

A payment that was still scheduled in the files, for a day before the start, shows that the files are older than somebody said. Then nobody is charged there either. So make the export on the start date or later, load it with all payments, and pass the real day. Give the day of the download, never the day of the load.

The load report ends with one line for each student staff should look at, by GymDesk member id:

| Line | Meaning |
|---|---|
| `canceledHere` | Canceled in the CRM, still active in GymDesk. The load leaves the student canceled. Stop the plan in GymDesk, or reactivate the student in the CRM and load again. A plan the CRM does not know is also asked about under Billing, Billing run. |
| `planDropped` | GymDesk no longer lists this plan, so the CRM stopped it too. A family who paid ahead has to be kept: see the price and date marks (`crm_amount_owned`, `crm_date_owned`). |
| `pickPlan` | GymDesk replaced a plan the CRM bills. Billing run asks which one is right. |

## 8. Complete payment history

`crm/scripts/gymdesk-history.ts` reads GymDesk's own payments and Sales exports so payments can be checked after GymDesk is closed. It only adds or fills in `imported_payments`, `imported_shop_orders`, `imported_shop_order_lines`, and the two `gymdesk_history_*` tables, and marks an `imported_pro_shop_sales` row as replaced when the full order is here. It deletes nothing and changes no schedule, price, bill date, membership, status, opt-out, or note.

Files, one folder outside the repo, all downloaded the same day. A folder anywhere under `/Users/mikemoh` is refused as "inside the code folder", because that whole folder is a git folder. Use one under `/private/tmp`:

| Name | GymDesk page |
|---|---|
| `<school>-payments.csv` | Payments, all dates, all statuses, Export |
| `<school>-sales-direct.csv` and `<school>-sales-online.csv` | Sales, the Direct list and the Online list, Export |
| `<school>-sales.csv` | in place of those two, when one file has every sale |

GymDesk's own columns for both exports are known and need no options. The Sales export has no order number, staff, time, or price per item, so those stay blank. Any other unknown or missing column stops the run and every one is listed. Say what it is with `--map "sales:Column=field"`, leave it out with `--ignore "sales:Column"`, or say the file has none with `--without "sales:field"`.

One file can have both "Income Category" and "Payment Class". The run stops, because both look like the category. Leave out "Income Category". Never leave out "Payment Class": the CRM reads it to tell tuition from shop and event money.

The files of December 24, 2026 are named `-shop-direct` and `-shop-online`. These lines copy them out of the git folder under the right names, look at them, and write the SQL. Run them in zsh in the `crm` folder, after the Worker with migration 185 is live and after `04-keep_prepaid_and_stopped.sql`:

```
OUT=/private/tmp/gymdesk-load; umask 077; mkdir -p $OUT/files
for f in /Users/mikemoh/COWORK/gymdesk-exports-2026-12-24/*.csv; do n=$(basename $f); cp $f $OUT/files/${n/-shop-/-sales-}; done
node --experimental-strip-types scripts/gymdesk-history.ts --dir $OUT/files --exported-on 2026-12-24 --ignore "payments:Income Category"
node --experimental-strip-types scripts/gymdesk-history.ts --dir $OUT/files --exported-on 2026-12-24 --ignore "payments:Income Category" --sql-out $OUT/sql
```

Compare the counts of the first command with GymDesk before the second one. Delete `/private/tmp/gymdesk-load` when everything is loaded: it holds names and payments.

That folder has Waunakee, East Madison, Verona, and DeForest. The two Go Ninja schools have no history files yet. Download theirs before GymDesk is closed; they can be loaded on another day. Do not give Go Ninja Waunakee or Go Ninja Verona a billing start date before their payments are loaded: without them nobody there can be charged, and nobody can see what a family already paid. Until then Transactions says their history has not been loaded yet.

The first command only says what is in the files. The second writes numbered SQL files, each under 700 KB and each one transaction. Run them in order in the SQL editor. A `rows` file only stores what the export says. A `finish` file matches, adds, and attaches, and stops with nothing changed when an earlier file was not run or a later export is already in. Running any of them again changes nothing. No file has to be cut into pieces: paste each one whole. The last file, `check`, only reads. It answers about a thousand rows and the parts to read by eye come last, so set the editor's row limit to no limit and download the answer. Look for any "1 not covered" line and any line of part 2 that does not say yes, then read parts 3 to 5. `--compare` does the same on the test copy and undoes it, and `--commit` keeps it there. Both need `CRM_TEST_DATABASE_URL` and `--expect-host`.

A payment is matched one row to one row on school, transaction, invoice, member number, status, and amount, then on invoice, member number, and day when one side has no transaction number, then on member number, day, and amount when neither side has a number. When something changed, or one side does not name the person, a pair is made only when there is nothing to choose between. Two different member numbers or two different transaction numbers never match. The rules are one list, `PAYMENT_PASSES` in `src/gymdesk-payment-pairs.ts`, used by this loader and by `--refresh`. An invoice number alone never matches.

An order is matched by its order number if the file has one, then by invoice, transaction, and buyer, never by its place in the file. Orders on two invoices are two orders, even on one charge. An order is the same sale as a payment only when the transaction and the invoice agree, or the total when one of them has no invoice. An older shop row that says whose it was is replaced only by that student's or family's order for the same item, on the same day.

A payment that a school refresh wrote after the day the files were downloaded only has its blanks filled, so an older file never takes back a refund.

A payment is attached to a student by GymDesk's member number only. An order is attached by member number, then by a payment with the same transaction number, then by an email only one family has, then by an older shop row of the same day and item whose name agrees. A name alone attaches nothing, and those are listed for staff.

The history is complete through the day before the files were downloaded, and only when the payments and all of the shop sales are loaded with no unreadable row, and the CRM has no paid or refunded row from before the first day in the files (a date filter was left on). Billing, then Transactions shows that date, the first day of each list, and the comparison to owners and managers (`GET /v1/billing/gymdesk-history`).
