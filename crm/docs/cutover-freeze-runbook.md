# Cutover freeze & hold runbook (`cut-freeze`)

The **freeze** is the short, controlled window around the GymDesk → CRM live flip during
which data stops changing in the old system so the final copy is exact, the numbers are
verified, and the flip (or a rollback) happens from a known-good, stable state.

This runbook documents the **freeze and the hold** — what to stop, in what order, what to
verify, and the go/no-go gate before the flip. It does **not** perform the flip. The flip
itself (`cut-flip`), the schedule (`cut-date`), the rollback execution (`cut-rollback`), and
the member/staff communications (`cut-comms`) are owner-run steps that need production
credentials and sign-off. Nothing in this document is automated and nothing here is live.

> **Hard rule for everything below:** every CRM feature flag ships `"0"` and stays `"0"`
> until the owner deliberately flips it. The Authorize.net path hard-refuses live mode in
> code; enabling real charging is a separate, separately-reviewed change (`pay-gates`), not
> a step in this runbook. This runbook changes no flag and deletes no data.

---

## 1. Who and what

| Role | Responsibility during the window |
|---|---|
| **Owner (Mike)** | Calls the freeze, runs the flip/rollback, owns production credentials, signs the go/no-go. |
| **HQ / finance** | Runs the reconciliation and attestation reports, confirms the dollar tie-out. |
| **School leads** | Confirm no pending edits at their location before the write-freeze. |

**Systems in scope:** GymDesk until it is cancelled, the CRM, the shared Firebase project
`lvlup-members-app` (members PWA + staff dashboard read/write the same project), QuickBooks
Online (books), and Authorize.net. Production is a separate Worker name
(`lvlup-crm-api-prod`) and a separate Hyperdrive config. The sandbox Worker
`lvlup-crm-api` and its Hyperdrive id stay on the sandbox database. Every feature flag
in this repo stays off until the owner flips it. This runbook does not deploy and does
not cancel GymDesk.

---

## 2. Preconditions — all green before the freeze begins

Do **not** start the freeze until every one of these is satisfied. Each maps to a checklist
item already built and merged (gated off); the reports named here are the evidence.

| Precondition | Evidence / how to confirm |
|---|---|
| Infra provisioned & reachable | `inf-secrets`/`inf-deploy`/`inf-db`/`inf-auth`/`inf-monitor`/`inf-backup` done; health check green (`docs/monitoring.md`); a tested restore exists (`docs/backup-and-recovery.md`). |
| A fresh, tested DB backup / PITR point | Take one immediately before the freeze (`docs/backup-and-recovery.md`). This is the rollback floor. |
| Migration data validated | `mig-validate` reconciliation PASS — counts and dollar totals match GymDesk (`src/mig-validate.ts`). |
| Parallel run reconciled | `par-reconcile` recommendation = **go** (no unresolved amount mismatches; drift within tolerance) and `par-qbo` status = **tie_out**. These are *prepared* inputs to `par-signoff`. |
| Waivers covered | `leg-waiver` coverage report: every active member `covered` (none `missing`/`needs_resign`), or the exceptions are accepted in writing. |
| Retention posture documented | `leg-retention` policy published (`docs/data-retention.md`); no deletion runs during cutover. |
| Comms drafted | Member/staff freeze + flip notices ready (`cut-comms`, owner). |
| Payments decision explicit | Once the flip happens, all billing runs on the CRM. GymDesk is not a billing system after the flip. `pay-certify`, the live charge change (`pay-gates`), and the card-vault decision (`mig-cards`) are still separate owner sign-offs. This runbook does not turn charging on. |

If any row is not green, **hold** — fix it before freezing. A freeze on unverified data is
worse than no freeze.

---

## 3. The freeze sequence

Run top to bottom. Each step is reversible until the flip. Record the clock time of each.

1. **Announce the window** (`cut-comms`, owner). Tell staff the exact minutes GymDesk and the
   member app may be read-only. Keep it short — target a low-traffic window (e.g. late
   evening), confirmed under `cut-date`.
2. **Stop writes in GymDesk.** Pause staff edits, new enrollments, and — critically — any
   scheduled billing in GymDesk so no charge fires mid-cutover. Leads confirm no in-progress
   edits at their school.
3. **GymDesk exports, including former members.** Pull the full set in
   `docs/gymdesk-export.md` (`GYMDESK_EXPORT_ENTITIES`): members and guardians (active,
   hold, and former/inactive), emergency contacts, billing schedules, balances, CIM
   profile references (identifiers only — never PANs), attendance and rank history,
   payment history, bookings, leads and trials, notes, pro shop, waiver document
   references, and email/SMS opt-outs. Do a first pass on 13 January, a delta on
   15 January (rank changes after the December testing cycle have to be in that delta),
   and a final pull at the freeze. Confirm Go Ninja Verona, including a real zero.
   Keep the files and a row-count manifest on the box, outside git. Do not commit
   member data or waiver PDFs.
4. **Final import into the CRM.** Run the import job (`src/import-job.ts`) for the frozen
   export into the already-provisioned Supabase DB. Additive, idempotent loaders — a re-run
   is safe.
5. **Validate the import — the tie-out gate.** Run `mig-validate` (`GET /v1/platform/migration/validate`).
   Counts and dollar totals must reconcile against the frozen GymDesk export. Resolve every
   conflict/rejection before continuing. Capture the result.
6. **Freeze config & schema.** No new migrations, no flag changes, no catalog/price edits
   during the window. The code on `main` is the frozen build.
7. **Final reconciliation & attestations.** Prepare the window roll-ups for the record:
   `par-reconcile` sign-off prep (go/hold/no_go), `par-qbo` tie-out (tie_out/variance/blocked),
   `leg-waiver` coverage snapshot, `leg-retention` review snapshot. These feed `par-signoff`.

At the end of the sequence the CRM holds an **exact, verified copy** of the frozen GymDesk
state, and no system is accepting writes that would diverge the two.

---

## 4. The hold — go/no-go gate (owner)

Before the flip, the owner reviews the captured evidence and makes one decision:

- **GO** → proceed to the flip (`cut-flip`).
- **HOLD** → stay frozen, fix the issue, re-verify, decide again.
- **NO-GO** → unfreeze (section 6) and reschedule; nothing was flipped, so there is nothing
  to undo beyond resuming GymDesk writes.

Go criteria for the flip: `mig-validate` PASS, `par-reconcile` = go, `par-qbo` = tie_out,
waiver coverage acceptable, a fresh backup in hand, and the rollback path (section 5)
understood. After the flip, billing runs on the CRM.

The GymDesk cancel is a later owner click, on Monday 18 January 2027, and only after
`GET /v1/platform/migration/safe-to-cancel` is green. That report is read-only. It does
not delete data and it does not cancel GymDesk. The owner reads it and is the only
person who clicks cancel.

---

## 5. Flip & rollback (owner-run — summarized here, not executed)

The flip and rollback are **owner steps**, listed so the freeze hands off cleanly. They are
not performed by this runbook.

**Flip (`cut-flip`)** — the ordered enabling of what was gated off, each its own decision:
- Member-app cutover: keep the same URL (`lvlupma.com/members.html`) and the same Firebase
  project so the member PWA needs no re-download and members stay signed in. Choose one of:
  (a) keep Firebase populated by the CRM, or (b) re-point the member app's reads at the CRM
  API. (a) is the lower-risk first move.
- Turn on CRM capabilities deliberately and one at a time, watching monitoring between each:
  `CHECKIN_ENABLED`, `BOOKING_ENABLED`, `EVENT_PUBLIC_BOOKING_ENABLED`, `PARTY_RSVP_ENABLED`,
  the delivery flags (`AUTOMATION_DELIVERY_ENABLED`, `PUSH_DELIVERY_ENABLED`,
  `WEBHOOK_DELIVERY_ENABLED`), `PRODUCTIVITY_ENABLED`, and QuickBooks (`QBO_ENABLED`, then
  `QBO_SYNC_ENABLED`).
- **Billing moves with the flip.** After the flip, every charge runs on the CRM.
  GymDesk billing is stopped and is not turned back on. Turning on real charging
  (`BILLING_CHARGES_ENABLED` and the separate `pay-gates` change) is still its own
  owner sign-off. This runbook does not flip that switch, and it does not leave
  billing in GymDesk.
- `CRM_ALLOW_LOCAL_TOKENS` stays `"0"` in production.

**Rollback (`cut-rollback`)** — fast path back if the flip misbehaves, and only while
GymDesk still exists:
- Unset `BILLING_CHARGES_ENABLED` first (the charge path dry-runs; no deploy needed), then
  the other flags, returning the CRM to its inert state.
- Re-point the member app back to Firebase reads if it was switched.
- Before the cancel click, a no-go can resume GymDesk writes (section 6). That path ends
  when GymDesk is cancelled. Cancellation deletes the GymDesk data immediately, so there
  is no GymDesk system to resume after 18 January 2027.
- The pre-freeze CRM backup / PITR point (section 2) is the data floor if the CRM DB must
  be restored. The off-git archive is the retained copy of GymDesk. Rollback is not
  "open GymDesk again" once the account has been cancelled.

---

## 6. After the decision

GymDesk is not used after 18 January 2027.

- If the flip is done and the safe-to-cancel report is green, the owner cancels GymDesk on
  Monday 18 January 2027. Cancellation deletes GymDesk data immediately. Do not plan on
  reading GymDesk after that click. The archive manifest and the files on the box are the
  retained copy. Waiver retention for minors follows `docs/data-retention.md` from that
  archive. The safe-to-cancel report does not perform the cancel.
- If the flip is not done: re-open GymDesk writes, tell staff the window is over (`cut-comms`),
  and pick a new date. Nothing in the CRM was enabled, so no CRM-side undo is required.

Record the final state, the reconciliation evidence, and the decision in the sign-off record
(`par-signoff`).

---

## 7. One-page checklist

- [ ] Preconditions all green (section 2); fresh backup taken
- [ ] Freeze announced; GymDesk writes + billing paused
- [ ] Jan 13 export, Jan 15 delta, and the final freeze export, including former members
- [ ] Final import run into the CRM DB, archive manifest stored outside git
- [ ] `mig-validate` tie-out PASS (counts + dollars, including the archive categories)
- [ ] Config/schema frozen (no migrations/flag/price changes)
- [ ] Reconciliation + attestations captured (`par-reconcile` go, `par-qbo` tie_out, waiver + retention snapshots)
- [ ] Owner go/no-go decision recorded
- [ ] (GO) flip per `cut-flip`. After the flip, billing runs on the CRM, not in GymDesk
- [ ] Safe-to-cancel report green, then the owner cancels GymDesk on 18 January 2027
- [ ] Outcome recorded in `par-signoff`. GymDesk is not kept readable after cancellation
