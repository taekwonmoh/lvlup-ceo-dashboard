# CRM Production Database — Readiness & Migration Runbook

How the CRM's Postgres schema gets applied to a **production** Supabase database, which
Postgres **role** the Worker and the migrator must connect as, and how to verify the
result. This is `inf-db` (infra item 3 of 6). It **provisions nothing and runs nothing
against production** — the owner (Mike) runs the steps below with his own Supabase
credentials.

Cross-references (do not duplicate those docs here):
- Secret/credential surface, incl. the DB password living in Hyperdrive:
  [`secrets-and-env.md`](./secrets-and-env.md).
- Worker deploy sequence and the "migrations applied — GATE" step:
  [`deploy-runbook.md`](./deploy-runbook.md) §1.4 and the pre-flight checklist.
- Backups / PITR: owned by **`inf-backup`** (item 6). Not covered here.

---

## 0. TL;DR

1. Create the prod Supabase project; get its **direct** (owner) connection string.
2. Apply the schema with the new CLI: `npm run migrate -- --url "<prod-owner-conn>"`
   (or set `CRM_DATABASE_URL`). The owner runs this; the repo never stores the URL.
3. Point **Hyperdrive** at the **same owner/service role**, not `anon`/`authenticated`.
4. Verify with `npm run migrate:status` and a spot-check of key tables.

The one thing that is easy to get wrong and fails **silently**: the connection **role**.
See §3.

---

## 1. The migration CLI

`crm/src/migrate-cli.ts` is a thin wrapper around the existing, idempotent runner in
`crm/src/migrate.ts` (`migrate(pool)` — per-migration transaction, tracked in a
`schema_migrations` table, re-running is a no-op). The CLI does **not** re-implement the
migration logic; it only opens a pool from an explicit target and calls `migrate`, or
reports status.

| Command | What it does | Exit code |
|---|---|---|
| `npm run migrate -- --url "<conn>"` | Apply all pending migrations (`up` is the default). | `0` applied/none-pending · `3` if something is still pending after · `1` on failure |
| `npm run migrate:status -- --url "<conn>"` | List applied vs pending (reads `schema_migrations` vs `migrations/`). Also aliased as `verify`. | `0` up to date · `3` pending remain · `1` on failure |

**Target resolution (required; no default).** The connection string comes from the first
of: `--url <conn>` → a bare positional connection string → `CRM_DATABASE_URL` →
`DATABASE_URL`. With **no** target the CLI refuses to run — it never falls back to a
baked-in or defaulted production URL.

```bash
# status / readiness check (safe — read only)
CRM_DATABASE_URL="<prod-owner-conn>" npm run migrate:status
# or
npm run migrate:status -- --url "<prod-owner-conn>"

# apply pending migrations
npm run migrate -- --url "<prod-owner-conn>"
```

**No-leak rule.** Like `worker/src/db.ts`, the CLI **never logs, echoes, or interpolates
the connection string** — not in success output, not in errors (it prints only
`err.message`, and unknown/secret-looking arguments are reported generically, never
echoed). `status`/`up` output is migration **file names and counts only**. Prefer an env
var over `--url` in shared shells so the URL does not land in your shell history.

> Runtime: `node --experimental-strip-types` (Node ≥ 22; the repo is on v24). No build
> step. The CLI uses the same `pg` dependency as the rest of `crm/`.

---

## 1a. Apply order — never rename a migration file

The CLI reads **only** `crm/migrations/*.sql`. It applies those files in
**lexical filename order** (`listMigrationFiles` sorts the names, then
`migrate` runs each one that is not already recorded). `schema_migrations.name`
is that filename. A later run skips a name that is already in the table.

`crm/supabase/migrations/` is a **stale copy**. Do not apply it. The note in
that folder says the same thing. New SQL goes in `crm/migrations/` only.

**Never rename an applied file.** The filename is the identity of the
migration. Renaming it makes the runner treat the new name as pending and run
the SQL again, while the old name stays behind as a row with no matching file
(the `[?]` line in `migrate:status`). Do not renumber a file to "fix" a gap
or a shared number. Do not edit a file that has already been applied to a
database you care about; add a new `NNN_*.sql` instead.

**Do not reuse a migration number.** One number, one new file. Four numbers
already have more than one file, from before this rule. Those filenames are
grandfathered and must stay exactly as they are:

| Number | Files (applied in this lexical order) |
|---|---|
| 016 | `016_marketing_spend_attrition.sql`, then `016_studio_ops.sql` |
| 017 | `017_cross_brand_event_visibility.sql`, then `017_growth_desk.sql` |
| 025 | `025_class_scheduler.sql`, then `025_event_public_links.sql` |
| 026 | `026_party_rsvp.sql`, then `026_profile_editing.sql`, then `026_waivers.sql` |

A new file that reuses any number, including 016, 017, 025, or 026, fails CI
(`crm/test/migration-numbers.test.ts`). A brand-new number that no file uses
yet is the next migration. Open pull requests may already be holding a
number; look before you pick one.

---

## 2. Provision the prod Supabase project

Owner-only (Mike's Supabase account):

1. Create/point at the **production** Supabase project (separate from any dev project).
2. In **Project Settings → Database**, copy the **direct connection** string
   (`postgres://postgres:<password>@db.<ref>.supabase.co:5432/postgres`) — this
   authenticates as the project **owner** role (`postgres`), which is what both the
   migrator and the Worker need (see §3).
3. The DB **password** lives **only** in the Hyperdrive config (and, for the one-shot
   migration, in the owner's shell for the length of the command) — never in wrangler
   `vars`, `.dev.vars`, or git. See `secrets-and-env.md` §(c).

This repo stores **no** prod URL and provisions nothing.

---

## 3. Connection role / RLS — the critical review

**Finding (verified against the migration SQL and against a freshly-migrated local
Postgres): the Worker's Hyperdrive connection and the migration CLI must connect as a
role that OWNS the tables or has `BYPASSRLS` — i.e. the Supabase `postgres`/service
(owner) role, NOT the `anon` or `authenticated` role.**

### Why

The billing/payment tables — `billing_charge_runs` (028), `billing_dunning` (029),
`billing_webhook_events` (030), and `payment_profiles` (024/027) — plus the consent
tables `transactional_messages` (032) and `message_suppressions` (033), each do:

```sql
alter table <t> enable row level security;   -- and NO client policy
```

Postgres row-level security behaves like this:

- A table with RLS **enabled** and **no policy** denies **all** rows to any role that is
  subject to RLS.
- The **table owner** is **not** subject to RLS **unless** `force row level security` is
  set. None of these tables set `force` — so the owner (and any `BYPASSRLS` role) reads
  and writes them normally.
- A non-owner role without `BYPASSRLS` (e.g. Supabase `authenticated`/`anon`) is fully
  subject to RLS. On these no-policy tables it gets **nothing**.

This matches the migration comments themselves — `009_profiles_tags_contacts.sql` and
`021_member_photos_journey.sql` both state: *"crm_app is the test role. The Worker uses
the owner."* `crm_app` is a `NOLOGIN NOBYPASSRLS` role the **RLS tests** switch into
(`set role crm_app`) to prove the family/school policies work; the application pool
itself connects as the **owner** (`crm` locally, the Supabase owner role in prod).

### Verification (reproduced locally on a throwaway migrated DB)

```
 relname                | rls_enabled | rls_forced | owner    policies
 billing_charge_runs    |      t      |     f      |  crm        0
 billing_dunning        |      t      |     f      |  crm        0
 billing_webhook_events |      t      |     f      |  crm        0
 payment_profiles       |      t      |     f      |  crm        0
```

- As the **owner**: `insert`/`select` on `billing_webhook_events` → **works** (1 row).
- As **`crm_app`** (non-owner, `NOBYPASSRLS`): same query → **denied / empty**.

### Failure mode if the role is wrong

If Hyperdrive (or the migrator) connects as `authenticated`/`anon` or any non-owner
`NOBYPASSRLS` role:

- **Migrations** will fail outright — creating tables, `alter table`, and the
  `schema_migrations` writes require ownership/DDL privileges that those roles lack.
- At **runtime**, reads/writes to the RLS-locked billing tables return **permission
  denied** (if no grant) or, worse, **silently nothing** (zero rows on select, zero rows
  affected on write, no error) if a bare grant exists without a policy. The recurring
  charge run would appear to succeed while persisting nothing; `/v1/health` would still
  report `db.connected: true`. This is the silent-failure trap this review exists to
  prevent.

### How that maps to Hyperdrive

- Create the Hyperdrive config from the Supabase **direct/owner** connection string
  (the `postgres://postgres:…` one from §2), **not** a PostgREST/pooler credential that
  authenticates as `authenticated`/`anon`.
- The binding id committed in `crm/worker/wrangler.jsonc`
  (`d711e181a6bb4f869ca9ac79f69382f7`) is the **sandbox** Hyperdrive config. Do not
  point that id at the production database. Production uses a new Hyperdrive config
  and the Worker name `lvlup-crm-api-prod` (`deploy-runbook.md`). The connection
  string (owner role + password) stays inside Hyperdrive, outside git. Rotate a
  config via Hyperdrive only (`secrets-and-env.md` rotation runbook).

> If Supabase RLS on `anon`/`authenticated` is ever wanted as defence-in-depth for a
> future PostgREST/edge path, that is a **separate** future change: add explicit
> policies for those roles. It does **not** change the fact that the Worker and the
> migrator connect as the owner today.

---

## 4. Apply migrations to prod (owner runs this)

```bash
cd crm
npm ci   # install pg, etc.

# 1. Readiness check first (read-only): should list every migration as pending on a new DB.
npm run migrate:status -- --url "<prod-owner-conn>"

# 2. Apply.
npm run migrate -- --url "<prod-owner-conn>"

# 3. Confirm current.
npm run migrate:status -- --url "<prod-owner-conn>"   # exits 0, "Database is up to date."
```

Re-running `up` is safe (idempotent via `schema_migrations`). A later schema change is
just a new `NNN_*.sql` file + re-running `npm run migrate`.

---

## 5. Verify

1. **Migration count** — `npm run migrate:status` prints `Applied N/N` and "Database is
   up to date." `N` equals the number of `*.sql` files in `crm/migrations/` (35 at the
   time of writing). A `[?]` row means something is recorded in `schema_migrations` with
   no matching file — investigate before deploying.
2. **Spot-check key tables** (owner connection):
   ```sql
   select to_regclass('public.locations'),
          to_regclass('public.members'),
          to_regclass('public.billing_charge_runs'),
          to_regclass('public.billing_webhook_events');     -- all non-null
   select count(*) from schema_migrations;                   -- = migration count
   ```
3. **RLS posture** (confirms the billing tables are locked as intended):
   ```sql
   select relname, relrowsecurity, relforcerowsecurity
   from pg_class
   where relname in ('billing_charge_runs','billing_dunning',
                     'billing_webhook_events','payment_profiles');
   -- relrowsecurity = t, relforcerowsecurity = f for all four
   ```
4. **Worker smoke test** — after the Worker is deployed and Hyperdrive points at this DB,
   `/v1/health` reports `db.via: "hyperdrive"`, `db.connected: true` (see
   `deploy-runbook.md` §3). Health only proves connectivity; the migration status check
   above is what proves the **schema** is present.

---

## 6. Pooling & connection limits

- **Hyperdrive** pools and multiplexes connections on Cloudflare's edge in front of
  Supabase, so many Worker isolates share a small set of origin connections.
- The Worker's own `pg.Pool` is `max: 5` per isolate (`worker/src/db.ts`,
  `createCrmPool`) with a short idle timeout — deliberately small because Hyperdrive is
  the real pooler. Do not raise it without checking Supabase's connection ceiling.
- The migration CLI opens a tiny `max: 2` pool and closes it immediately; it is a
  one-shot, not a long-running client.
- Supabase imposes a **direct**-connection limit by plan. For migrations the direct
  (owner) connection is correct and brief. For the Worker's steady-state traffic, prefer
  Hyperdrive in front of the Supabase pooler rather than many direct connections. If a
  future need arises to run the migrator through the Supabase transaction pooler, note
  that the transaction pooler does not support session-level features — the current
  migrations don't require any, but verify before switching.

---

## 7. Backups / PITR

Out of scope here — owned by **`inf-backup`** (infra item 6):
[`backup-and-recovery.md`](./backup-and-recovery.md) covers enabling Supabase
point-in-time recovery / scheduled backups, a restore drill, and the recovery runbook
(it reuses `npm run migrate:status` to verify a restored schema). This doc covers
getting the schema **in**; `inf-backup` covers not losing it.

---

## What stays the owner's to run

- Create the prod Supabase project and obtain the owner/direct connection string (§2).
- Configure Hyperdrive with that owner connection string (§3) — password in Hyperdrive
  only.
- Run `npm run migrate` against prod and verify (§4–5).
- Everything above authenticates as the Supabase **owner** role; never wire the Worker
  or the migrator to `anon`/`authenticated`.
