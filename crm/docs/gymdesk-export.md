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

1. From the GymDesk admin, pull the exports in the table below — **once, at the
   cutover freeze**, after billing is paused.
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

Required: at least one of `member_id` / `household_id`.
Optional: `balance` (positive = owed, negative or `( )` = account credit; a
missing balance is treated as `0`), `prepaid_credits` (stored prepaid /
session-pack credit, normalized to a non-negative amount), `as_of`, `location`.

### 6. Attendance / check-ins (`gymdesk-checkins.csv`)

Required: `member_id` and a readable `date`.
Optional: `class`, `program`, `instructor`, `location`. A minimal members-only
export (just `member_id` + `date`, like `fixtures/gymdesk-attendance.csv`) is
accepted; the richer columns are kept when present.

### 7. Belt / rank history (`gymdesk-rank-history.csv`)

Required: `member_id` and a `rank`/`belt` label (kept raw — canonical rank
resolution happens in the history import via `ranks.ts`).
Optional: `awarded_on`, `program`, `type` (defaults to `promotion`),
`instructor`. One row per award; order within a member is preserved.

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
   (file 7).
6. **`mig-cards`** — the on-file payment methods. **Not a CSV from this export**;
   an Authorize.net CIM hand-off, decided separately.
7. **`mig-validate`** — re-parses the whole set and reconciles counts per entity
   and per location against GymDesk.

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
  `imported_rank_history`.

Tolerance is **exact** for counts and **zero-cent** for dollar totals. It rolls
up, as explicit FAILs, the loader outcomes it does not recompute: a schedule
flagged `reconciliation='conflict'` (with the member id), and any parser rows
dropped as rejected. Unlinked CIM families and unresolved belts are surfaced for
review. The endpoint **only reads** — it never migrates, charges, or flips a
gate (`crm/src/mig-validate.ts`: `computeSourceTotals` and
`buildReconciliationReport` are pure; only `readMigratedTotals` touches the DB,
through plain SELECTs).
