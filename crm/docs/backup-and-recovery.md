# CRM Production Database — Backup & Recovery Plan

How the CRM's **production Supabase Postgres** is backed up, how to prove a restore
actually works, and the step-by-step a real incident follows. This is `inf-backup`
(infra item **6 of 6** — the last one). It completes `database.md`'s deferral: that
doc covers getting the schema **in**; this one covers **not losing it** and getting it
**back**.

**Status: documentation only.** This file enables **no** backup, runs **no** restore,
and stores **no** connection string or secret. Enabling PITR, running a restore, and
tearing down a throwaway project are **account actions on Mike's Supabase account** —
every such step below is marked **[Mike / account]**. The only commands this repo can
actually run are the in-repo migrate CLI checks (`npm run migrate:status`), used here
to *verify* a restore someone else performed.

Cross-references (do **not** duplicate these here):
- Prod DB readiness, the migrate CLI, the owner-role/RLS finding, Hyperdrive:
  [`database.md`](./database.md) (`inf-db`). §7 of that doc defers backups to here.
- The DB password lives **only** in Hyperdrive; rotation runbook:
  [`secrets-and-env.md`](./secrets-and-env.md) §(c) and "Rotation runbook §1".
- Re-pointing Hyperdrive, the `/v1/health` smoke test, rollback levers:
  [`deploy-runbook.md`](./deploy-runbook.md) §1.2, §3, §5.
- The `db_probe_failed` signal that an outage trips, and alert wiring:
  [`monitoring.md`](./monitoring.md) §1–§3.

> **A note on Supabase specifics.** Supabase's exact backup retention windows, which
> tier unlocks daily backups vs PITR, the PITR granularity, and the console wording all
> change over time and differ by plan. Where this doc would otherwise assert a number,
> it says **"confirm against Supabase's current docs / your project's Database →
> Backups page."** Treat the procedure as stable; treat the numbers as "verify at the
> time you do it."

---

## 0. TL;DR

1. **[Mike / account]** Turn on **Point-in-Time Recovery (PITR)** for the prod project.
   For a billing system, PITR (restore to any second in the retention window) is the
   recommendation over daily-snapshot-only. PITR requires a **paid** Supabase tier —
   confirm the current tier/add-on in Supabase docs.
2. Run the **restore drill once** (§3): restore to a **new throwaway** project, point a
   scratch `DATABASE_URL` at it, `npm run migrate:status` to confirm the schema matches
   `schema_migrations`, spot-check a few row counts, then delete the throwaway.
3. Keep the real-incident **recovery runbook** (§4) and the **pre-flight checklist**
   (§5) where you'll find them under stress.

What makes recovery tractable here: the schema is 35 ordered files in `crm/migrations/`
tracked in a `schema_migrations` table, so `npm run migrate:status` gives an objective
"the schema is complete and matches the code" check against any restored database — no
guessing.

---

## 1. Supabase backup options

Supabase offers two different things. They are **not** mutually exclusive, and for a
billing database you want PITR.

### 1a. Daily automated backups (scheduled snapshots)

- **What it is:** a once-a-day logical/physical snapshot of the whole project database,
  taken and retained by Supabase automatically.
- **What it covers:** recovery to **the moment each daily snapshot was taken** — coarse
  granularity. If the snapshot runs at 02:00 and a bad delete lands at 14:00, the best
  you can do without PITR is rewind to 02:00 and lose the day's writes.
- **Retention:** tier-dependent (a rolling window of N days). **Confirm the current
  window on the project's Database → Backups page / Supabase docs** — do not rely on a
  number written here.
- **Availability:** some level of daily backup is available on paid tiers; the free tier
  historically has little or none. **Confirm current tier behavior in Supabase docs.**

### 1b. Point-in-Time Recovery (PITR) — **recommended**

- **What it is:** continuous WAL (write-ahead log) archiving on top of a base backup, so
  you can restore to **any timestamp** (down to the second) inside the retention window,
  not just to a daily snapshot boundary.
- **Why it's the right call for billing:** the CRM's billing tables change throughout the
  day — recurring charge runs write `billing_charge_runs`, webhook callbacks write
  `billing_webhook_events`, dunning advances write `billing_dunning`. A coarse daily
  snapshot can silently drop hours of financial state. PITR lets you rewind to **just
  before** a bad migration, a mis-fired charge run, or an accidental mass delete, keeping
  everything up to that instant.
- **Retention:** a configurable window (add-on dependent). **Confirm the available PITR
  retention options and granularity in Supabase docs** when you enable it. Pick a window
  comfortably longer than "how long a problem could go unnoticed" — a week is a sane
  starting target for a billing system; see RPO/RTO in §4.
- **Cost / tier:** PITR is a **paid add-on on a paid Supabase tier**. **Enabling it is
  Mike's account action** and has a monthly cost. Confirm the current pricing/tier in
  Supabase's billing page.

### Recommendation

**Enable PITR on the prod project** (which also keeps the daily snapshots underneath it),
set the retention window to at least a week, and then **run the restore drill in §3 once**
so "we have backups" is a tested claim, not an assumed one. Backups you have never
restored are a hypothesis, not a safety net.

**[Mike / account]** to enable: Supabase dashboard → the **production** project →
**Database → Backups** (or **Settings → Add-ons**) → enable **Point in Time Recovery**
and set the retention window. Nothing in this repo can do this.

---

## 2. What must be recoverable

The restore target is the whole prod Postgres database, but these are the parts whose
loss would actually hurt — verify them explicitly after any restore (§3 step 6, §4).

### Billing-critical tables

| Table | Migration | Why it's critical |
|---|---|---|
| `payment_profiles` | `001` (+ `024`, `027`) | **The token↔family links.** Maps each `family_id` + `location_id` (school merchant) to an Authorize.net **`customer_profile_id`** and **`payment_profile_id`**, plus `link_status` (`confirmed` / `needs_staff_confirm`). Lose this and you lose *which stored card at Authorize.net belongs to which family* — billing can't find a method to charge. |
| `billing_charge_runs` | `028` | Ledger of each recurring charge run (what was attempted/charged/failed per location per `runOn`). Loss = no record of what already collected → double-charge or missed-charge risk. |
| `billing_dunning` | `029` | Retry-ladder state for past-due members. Loss = dunning restarts or stalls; members get re-dunned or dropped. |
| `billing_webhook_events` | `030` | Idempotency + audit of inbound Authorize.net webhooks. Loss = replayed/duplicate webhook processing. |

### Member / household data

`families`, `members`, `memberships`, `locations`, `invoices`, and the profile/contact
tables (`001`, `006`, `009`, …). This is the backbone everything else references
(`payment_profiles.family_id` → `families.id`, etc.), so it must be restored **as one
consistent snapshot** with the billing tables — which is exactly what a PITR/snapshot
restore of the whole database gives you (a single consistent point in time). Don't try
to restore billing tables in isolation; foreign keys cross the whole schema.

### Stored cards are **not** in our database — and that's by design

Real card numbers (PANs) are **never** stored in this database. The CRM uses
Authorize.net **CIM (Customer Information Manager)**: the actual card lives in
Authorize.net's vault, and we hold only the **opaque token pair**
(`customer_profile_id` + `payment_profile_id`) in `payment_profiles`. Migration `024`
even **dropped** the stored `last4` column. So:

- **A database loss does not expose or lose real PANs** — they're at Authorize.net.
  This is a security win and shrinks our PCI surface.
- **But the token↔family *links* in `payment_profiles` are irreplaceable from our side.**
  If that table is lost and not restored, the Authorize.net vault still holds the cards,
  but we no longer know *which family/school a given CIM profile belongs to*. Rebuilding
  that mapping means re-running the cutover crosswalk (the `link_status` import from
  `027`) or staff re-confirming each family — slow and error-prone. **Treat
  `payment_profiles` as the single most recovery-critical table in the database.**

---

## 3. Restore drill (run ONCE to prove recovery works)

Do this **once**, after PITR is enabled, to prove the backups are restorable and the
verification works — **before** you ever need it for real. It touches **no production
data**: you restore into a brand-new throwaway project and delete it at the end.

> **Golden rule: never restore over prod in a drill.** Every restore here targets a
> **new, empty, throwaway Supabase project**. Prod is only ever *read* (and only for the
> optional count comparison in step 6, which you can skip).

**Legend:** **[Mike / account]** = Supabase dashboard, Mike's account. `in-repo` = a
command this repo provides, run from `crm/` in a shell.

1. **[Mike / account] Create a throwaway restore target.** In the Supabase dashboard,
   create a **new project** (e.g. `lvlup-crm-restore-drill`), same region as prod. This
   is disposable; give it a throwaway DB password you'll discard with it.

2. **[Mike / account] Restore prod's backup into it.** Use Supabase's restore flow to
   restore the **prod** project's PITR / latest daily backup into the throwaway project
   (Supabase's "restore to a new project" / clone-from-backup path — confirm the exact
   console wording in current Supabase docs). Choose a **timestamp** (PITR) a few minutes
   in the past so you're exercising point-in-time, not just the newest snapshot.
   - If Supabase's current UI only supports PITR-restore *in place* on the same project,
     the drill-safe equivalent is: restore to the throwaway project via a snapshot
     restore, or use a logical dump (`pg_dump` from prod's owner connection → `pg_restore`
     into the throwaway). The point is the **target is throwaway**, never prod.

3. **[Mike / account] Get the throwaway's owner connection string.** Project Settings →
   Database → **direct connection**
   (`postgres://postgres:<throwaway-pw>@db.<ref>.supabase.co:5432/postgres`). This is the
   **owner** role — the same role class the real DB uses (see `database.md` §3). Keep it
   only in your shell for the drill; do not write it to git or `.dev.vars`.

4. **`in-repo` Point a scratch target at the throwaway and check the schema.** From
   `crm/`, with the throwaway owner URL in an env var (so it stays out of shell history
   where possible):
   ```bash
   cd crm
   npm ci   # once, if not already installed

   # Schema verification — reads schema_migrations, writes nothing.
   CRM_DATABASE_URL="<throwaway-owner-conn>" npm run migrate:status
   ```
   **Pass =** `migrate:status` exits **0** and prints "Database is up to date." with
   `Applied 35/35` (or whatever the current migration count is — it equals the number of
   `*.sql` files in `crm/migrations/`). That proves the restored database carries the
   **complete, current schema** and the `schema_migrations` ledger came through the
   restore intact.
   - Exit **3** ("pending remain") ⇒ the restore is **missing migrations** — it predates
     some schema changes, or the restore was incomplete. Investigate before trusting it.
   - A `[?]` row (recorded in `schema_migrations` but no matching file) ⇒ the restore is
     **newer** than this checkout, or someone applied an out-of-band change. Reconcile.
   - The CLI never logs/echoes the connection string (see `database.md` §1); output is
     migration **names and counts only**.

5. **`in-repo` (optional) Prove the restored DB is writable as the owner.** Re-running
   the apply is a safe no-op on an up-to-date DB and confirms the role can actually write
   (the RLS owner-bypass from `database.md` §3 in action):
   ```bash
   CRM_DATABASE_URL="<throwaway-owner-conn>" npm run migrate   # idempotent; "none pending"
   ```

6. **[Mike / account] Spot-check the data came back.** Against the **throwaway** DB
   (Supabase SQL editor or `psql`), confirm the billing-critical and member tables exist
   and have plausible, non-zero counts:
   ```sql
   -- tables exist (all non-null)
   select to_regclass('public.payment_profiles'),
          to_regclass('public.billing_charge_runs'),
          to_regclass('public.billing_dunning'),
          to_regclass('public.billing_webhook_events'),
          to_regclass('public.families'),
          to_regclass('public.members');

   -- row counts look like prod (compare to the figures you noted from prod)
   select 'payment_profiles'    as t, count(*) from payment_profiles
   union all select 'families',        count(*) from families
   union all select 'members',         count(*) from members
   union all select 'billing_charge_runs', count(*) from billing_charge_runs;

   -- a couple of known records survived (pick real ids you can eyeball)
   select id, family_id, location_id, customer_profile_id, payment_profile_id, link_status
   from payment_profiles
   order by created_at desc
   limit 5;
   ```
   Compare the counts to prod (run the same `count(*)` queries read-only against prod, or
   to figures you recorded beforehand). Equal-or-expected ⇒ the restore is faithful.
   Confirm `payment_profiles` rows still carry their `customer_profile_id` /
   `payment_profile_id` token pair and `link_status` — those are the links §2 calls
   irreplaceable.

7. **[Mike / account] Record the result.** Note the **date**, the backup type used
   (PITR timestamp or daily snapshot), the migration count seen, and the row-count
   comparison in the pre-flight checklist (§5) — "restore drill completed + dated" is a
   checklist item precisely so this isn't a one-time memory.

8. **[Mike / account] Tear the throwaway down.** Delete the throwaway Supabase project
   (Project Settings → General → Delete project) and discard its connection string. A
   leftover clone of prod billing data is itself a liability — don't let it linger.

**Scope note:** this drill verifies **schema + data restorability**, which is what a DB
backup plan must prove. It does **not** deploy a Worker at the throwaway or flip any
feature flag — that's neither needed nor wanted (charges stay gated off everywhere; see
`deploy-runbook.md` §1.5).

---

## 4. Recovery runbook (the real incident)

When prod data is actually lost or corrupted (bad migration, errant mass delete,
corruption). The goal is to rewind prod to a known-good instant and re-verify, with the
Worker's risky surfaces staying inert throughout.

**Ordering principle:** get the Worker **off the wounded database first**, restore,
verify the schema with the same `migrate:status` check the drill used, then let the
Worker back on. **Feature flags stay OFF the entire time** — recovery is not the moment
to also be charging cards.

0. **Declare and stop the bleeding.** Confirm the incident (a `db_probe_failed` alert, a
   bad deploy, a reported data loss — see `monitoring.md` §1). **Do not** run the nightly
   charge path during recovery: the billing flags are already `0` in prod
   (`BILLING_CHARGES_ENABLED=0`, `AUTHORIZENET_MODE=sandbox`, `AUTHORIZENET_LIVE` unset —
   `deploy-runbook.md` §1.5). **Leave them `0`.** If a later phase had turned billing on,
   **set `BILLING_CHARGES_ENABLED=0` now** (the instant flag kill-switch, `deploy-runbook.md`
   §5.1) so no charge run fires against half-restored data.

1. **[Mike / account] Pick the restore point.** In Supabase, choose the PITR **timestamp**
   just **before** the damaging event (or the newest clean daily snapshot if PITR isn't
   available). Narrower is better — you want to lose as little good data as possible.

2. **[Mike / account] Restore.** Two shapes, pick per Supabase's current capabilities:
   - **In-place PITR restore** of the prod project to the chosen timestamp (fastest path
     back to the same project/ref; Hyperdrive keeps pointing at the same host). **This
     overwrites prod's current state** — only do it once you've accepted losing writes
     after the timestamp.
   - **Restore to a new project, then cut over** (safer when you want to inspect before
     committing): restore into a fresh project, verify it (steps 3–4), then re-point
     Hyperdrive at the new project's connection string. This changes the host, so it needs
     the Hyperdrive update in step 5.

3. **[Mike / account] Re-point Hyperdrive** *(only if the restore produced a new
   host/credential — skip for an in-place PITR restore to the same project).* Update the
   Hyperdrive config's connection string to the restored database's **owner/direct**
   string — exactly the `database.md` §3 / `secrets-and-env.md` "Rotation §1" procedure.
   Use the Hyperdrive id that already belongs to that database. The id below is the
   **sandbox** config. A production restore uses the production Hyperdrive id. Do not
   point the sandbox id at the production database.
   ```bash
   wrangler hyperdrive update d711e181a6bb4f869ca9ac79f69382f7 \
     --connection-string "postgres://postgres:<password>@db.<ref>.supabase.co:5432/postgres"
   ```
   The binding **id** (`d711e181a6bb4f869ca9ac79f69382f7`) is unchanged, so **no Worker
   redeploy is needed** — the Worker picks up the new string. Password stays in Hyperdrive
   only (never wrangler/git). **Must be the owner role**, not `anon`/`authenticated`, or
   the RLS-locked billing tables return nothing silently (`database.md` §3).

4. **`in-repo` Re-verify the schema** against the restored database (owner connection):
   ```bash
   cd crm
   CRM_DATABASE_URL="<restored-owner-conn>" npm run migrate:status   # exit 0, "up to date", Applied 35/35
   ```
   Exit 3 ⇒ the restore predates current migrations; apply the gap with
   `npm run migrate -- --url "<restored-owner-conn>"` (idempotent) and re-check. This is
   the objective "schema is whole" gate before letting traffic back on.

5. **Verify the Worker + DB are healthy together.** Once Hyperdrive points at the restored
   DB:
   ```bash
   curl -s <worker-URL>/v1/health | jq '.db'
   # expect: { "configured": true, "via": "hyperdrive", "connected": true }
   ```
   `db.connected: true` + the `migrate:status` pass above = connectivity **and** schema
   both proven (health alone only proves connectivity — `database.md` §5.4,
   `monitoring.md` §2). Spot-check a couple of known `payment_profiles` rows (the §3 step 6
   queries) to confirm the token↔family links are back.

6. **Confirm flags are still OFF and close out.** Re-check the gating posture
   (`deploy-runbook.md` §6 "Gating" block): `BILLING_CHARGES_ENABLED=0`, `AUTHORIZENET_LIVE`
   unset, all `*_DELIVERY_ENABLED=0`, `CRM_ALLOW_LOCAL_TOKENS=0`. Only **after** the
   database is verified whole do you resume normal operations; re-enabling any billing flag
   is a **separate, deliberate** step in its own phase, not part of recovery.

### RPO / RTO targets to aim for

- **RPO (Recovery Point Objective) — how much data you can afford to lose:** with PITR,
  target **≤ 5 minutes** (restore to seconds before the event). Without PITR (daily
  snapshots only) your RPO is **up to ~24 hours** — the gap that justifies paying for
  PITR on a billing system.
- **RTO (Recovery Time Objective) — how fast you're back):** target **≤ 1 hour** for the
  restore + Hyperdrive re-point + verify. Most of that is the Supabase restore itself;
  the in-repo verification is seconds. A rehearsed drill (§3) is what makes a 1-hour RTO
  realistic instead of aspirational.

These are **targets to design toward**, not guarantees — confirm actual Supabase restore
times for your data size during the drill and adjust.

### Defense-in-depth — a second, independent copy (optional)

PITR is the primary line. For a billing system it's reasonable to keep a **second,
independent** copy that doesn't depend on the Supabase project being healthy at all:

- **Periodic logical `pg_dump`** via the **owner** connection (owner bypasses the billing
  RLS, so a dump captures every table — `database.md` §3), stored encrypted off-platform
  (e.g. an R2/S3 bucket with lifecycle expiry):
  ```bash
  # [Mike / account] run from a trusted host; owner conn, like the migrate CLI.
  pg_dump "postgres://postgres:<password>@db.<ref>.supabase.co:5432/postgres" \
    --format=custom --no-owner --file "crm-$(date +%F).dump"
  # restore into a throwaway to validate: pg_restore -d "<throwaway-conn>" crm-YYYY-MM-DD.dump
  ```
- **Why:** it protects against the failure PITR can't — losing access to the Supabase
  project/account itself. It's also the portable path if the CRM ever migrates off
  Supabase.
- **Caveats:** a `pg_dump` holds **real billing data** (the token↔family links,
  member/household PII — though **no PANs**, those stay at Authorize.net). Encrypt it at
  rest, restrict access, set an expiry, and **never commit it to git** — same rule as
  `gymdesk_data.json` (CLAUDE.md "GymDesk finance"). This is optional and owner-run; the
  repo neither schedules nor stores it.

---

## 5. Pre-flight checklist

Copy-paste. All of §5 is **[Mike / account]** except the drill's `migrate:status` step,
which is the one in-repo command.

```text
Backups enabled
[ ] PITR enabled on the PROD Supabase project (Database → Backups / Add-ons)
[ ] PITR retention window set (target ≥ 7 days; confirm available options in Supabase docs)
[ ] Daily automated backups confirmed present underneath PITR (tier-dependent)

Restore drill (do once, then re-date if the schema changes materially)
[ ] Restored a backup into a NEW throwaway project (never over prod)
[ ] npm run migrate:status against the throwaway → exit 0, "up to date", Applied N/N
[ ] Spot-checked row counts vs prod (payment_profiles, families, members, billing_charge_runs)
[ ] Confirmed payment_profiles rows kept customer_profile_id / payment_profile_id / link_status
[ ] Throwaway project DELETED and its connection string discarded
[ ] Drill DATE + backup type + migration count recorded: ____________________

Recovery readiness
[ ] RPO/RTO targets agreed (PITR: RPO ≤ 5 min, RTO ≤ 1 hr) and realistic for the data size
[ ] Hyperdrive re-point command on hand (id d711e181a6bb4f869ca9ac79f69382f7, OWNER conn)
[ ] Billing flags confirmed OFF and known to stay OFF during any recovery
[ ] (optional) Periodic encrypted pg_dump second copy set up + its restore validated once

Recovery contacts
[ ] Who holds the Supabase account / can run a restore: ____________________
[ ] Who holds the Cloudflare account / can re-point Hyperdrive: ____________________
[ ] Authorize.net merchant contact (if token↔family links need re-confirmation): __________
[ ] Where alerts land (db_probe_failed, billing_run_failures — see monitoring.md §3.5): ______
```

---

## 6. What stays the owner's (Mike's), in one list

Nothing in this repo performs any of these; each needs Mike's own Supabase/Cloudflare
accounts:

1. **Enable PITR** (and set retention) on the prod Supabase project — a paid add-on
   (§1).
2. **Run the restore drill once** into a throwaway project and record the result (§3),
   then delete the throwaway.
3. In a real incident: **pick the restore point, restore, re-point Hyperdrive** at the
   restored **owner** connection, and verify (§4). Keep billing flags **off** throughout.
4. (optional) Stand up the **encrypted off-platform `pg_dump`** second copy and validate
   its restore once (§4 defense-in-depth).
5. Keep the **recovery contacts** list (§5) current.

The repo side is already in place: the 35-file migration set, the `schema_migrations`
ledger, and `npm run migrate:status` give an objective schema-verification gate for any
restored database. This doc is the procedure around them.
