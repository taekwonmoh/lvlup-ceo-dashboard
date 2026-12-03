# CRM Data-Retention Policy & Candidate Report

How long each class of data the CRM holds is kept, the legal basis for that period,
and how it would eventually be disposed of — plus a **read-only report** that counts
how many records are past their retention window today. This is `leg-retention` (the
last fully-buildable item of the **Legal** phase).

**Status: policy + a read-only report. Performs NO deletion.** This build documents the
schedule and **reports candidates** only. It executes **no** purge, **no** delete, and
**no** anonymization of any record. Actual disposition of past-window records is
**out of scope here** and left to a **future, separately-reviewed, owner-gated step**.
Nothing here is live, flips no gate, and adds no feature flag.

The report and its attestation live behind the **finance scope** (admin or
`access.finance`), the same gate as GymDesk finance and the waiver coverage report.

Cross-references:
- The report code and the single source of truth for the schedule:
  [`../src/retention-report.ts`](../src/retention-report.ts) (`RETENTION_SCHEDULE`).
- The counts-only attestation table:
  [`../migrations/050_retention_review_snapshots.sql`](../migrations/050_retention_review_snapshots.sql).
- Backups / restore (a separate concern from retention):
  [`backup-and-recovery.md`](./backup-and-recovery.md).

---

## 1. The retention schedule

Periods are **conservative floors** — "keep at least this long." The *disposition* is
what a **future owner-gated step** would do once a record is past its window; this build
never performs it. Age is measured from the **governing timestamp** named per class.

| Data class | Table(s) | Retention period | Legal basis / rationale | Disposition |
|---|---|---|---|---|
| **Liability waivers / signed documents** | `waiver_signatures` (+ `lead_waivers`, `party_waivers`), and the Firebase waiver mirror | **~21 years** (floor) from signing | Liability defense. A **minor's** personal-injury claim can toll until the age of majority **plus** the statute of limitations, so a waiver signed for a young child may need to be kept ~21 years. **Never purge a minor's waiver early.** | `purge` (only once well past the floor) |
| **Financial records — receipts** | `receipts` (+ `receipt_line_items`) | **7 years** | Tax/accounting records — IRS period of limitations floor; keep source documents for audit. | `purge` |
| **Financial records — adjustments / refunds / credits** | `account_adjustments`, `ledger_entries` | **7 years** | Same tax/audit basis as receipts; the ledger side of the same transactions. | `purge` |
| **Member / guardian PII after a member leaves** | `members`, `guardians`, `families`, `member_contacts` | **3 years** after the member leaves | Data minimization — personal data is not kept indefinitely after the relationship ends. Anonymize so aggregate history (counts, revenue by period) survives. | `anonymize` |
| **Communications — consent / opt-out (suppression list)** | `message_suppressions` | **Indefinite** (retained) | STOP/unsubscribe records must be honored indefinitely (TCPA / CAN-SPAM). Deleting a suppression would risk re-contacting someone who opted out. **Never a disposition candidate.** | `retain` |
| **Communications — send logs** | `communication_log`, `transactional_messages` | **2 years** | Deliverability and dispute/audit history; not needed long-term once the window passes. | `purge` |
| **Raw check-ins / attendance** | `checkins` (+ `imported_checkins`), and the Firebase check-in mirror | **2 years** | Operational detail. After the window, keep the **counts** (attendance by period) and drop **who** attended. | `anonymize` |
| **Internal review / parallel-run records** | `shadow_billing_runs`, `parallel_reconciliation_signoffs`, `qbo_parallel_reconciliations`, `dry_run_events` | **1 year** after the cutover window | Working artifacts of the GymDesk→CRM cutover (shadow billing, reconciliation, QBO tie-out). Short-lived once go-live is certified. | `purge` |

> **Disposition meanings.** `purge` = delete the record. `anonymize` = strip the
> personal identifiers but keep the de-identified row for aggregates. `retain` = keep
> for the life of the business (never a candidate). **This build does none of these** —
> it only reports how many records are past the window for each class.

### Notes on the timestamp basis

- **Member PII** is measured from `members.created_at` filtered to a **left** status
  (`cancelled` / `inactive`). The schema has **no `left_on` column** yet, so an active
  member is never a candidate and a departed member's age is taken from `created_at` as
  a **conservative proxy**. When a real "membership ended" date lands, point the clock
  at it. An active member is **never** reported.
- **Receipts** run from `occurred_on` (the service/transaction date), not `created_at`.
- All other classes run from the natural event timestamp (`signed_at`, `checked_in_at`,
  `created_at`, `updated_at`) named in `RETENTION_SCHEDULE`.
- A record **exactly at** the window edge is still **within** the window; only records
  strictly older are candidates. A record with **no usable timestamp** is surfaced on
  its own and **never** flagged as past.

---

## 2. Firebase holds some of the same data

The CRM shares the Firebase project `lvlup-members-app` with the dashboard and the
members site. Some of the same classes live there too — notably **waivers**,
**check-ins/attendance**, and **member PII** (student/guardian records). They are
covered by the **same schedule above**. This report reads only the CRM Postgres tables;
when disposition is eventually built, the Firebase copies must be disposed of on the
same clock. Do not purge one side and leave the other.

---

## 3. The read-only report

`src/retention-report.ts` is finance-scoped and **non-destructive**. It issues **only**
`select count(*)` queries over the data-class tables.

- **`GET /v1/retention/report`** — per class, counts `total`, `pastWindow` (candidates),
  `unknown` (no timestamp), and `withinWindow`, plus the disposition, retention period,
  rationale, and the computed cutoff. Optional `?class=<key>` narrows to one class;
  optional `?locationId=<school>` scopes location-scoped classes to one school (classes
  that can't be bounded to a single school — consent, send logs, waivers — are surfaced
  but marked skipped in a scoped view). An all-schools view needs full-school access.
- **`POST /v1/retention/snapshot`** — recomputes the counts and UPSERTs a
  **counts-only** attestation into `retention_review_snapshots`, keyed on
  `(taken_on, scope)`, so the cutover / owner's sign-off can cite "as of `<date>`, N
  records past their retention window, by class." The row stores **tallies only** — no
  record id, no member identity, no PII.

Neither endpoint deletes, updates, or anonymizes anything, charges a card, calls a
gateway, or flips a gate. A card/phone payload is rejected up front.

---

## 4. Disposition is a future, gated step (NOT built here)

When the business is ready to actually dispose of past-window records, that work is a
**separate, owner-gated step** with its own review. It will need, at minimum:

1. A dry-run that lists exact record ids per class (not just counts) for a named cutoff.
2. Per-class executors: `purge` (hard delete), `anonymize` (null/scrub PII, keep the
   de-identified row), honoring foreign keys and the Firebase mirror.
3. A hold/exception list (legal hold, open dispute, active minor waiver) that blocks a
   record from disposition regardless of age.
4. An audit log of what was disposed, when, by whom, and against which snapshot.
5. Owner sign-off on a dated snapshot before any destructive run, gated behind a new
   flag that ships **off**.

None of that exists in this build, by design.
