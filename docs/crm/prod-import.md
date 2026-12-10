# One-time production GymDesk import

Load the Dec 10 GymDesk mirror into the production CRM database through the Worker’s Hyperdrive connection. This is a temporary route. Mike merges and deploys. Do not deploy it from a pull request, and delete the route after the load.

The route does not update or delete. A row that already exists on its natural key is skipped.

## Endpoint contract

Both routes are 404 unless `CRM_IMPORT_ENABLED` is exactly `1` and `CRM_IMPORT_TOKEN` is a non-empty Worker secret. A wrong or missing bearer is 401. The comparison is constant-time. The token is never logged. Row values are never logged.

`CRM_PARKED=1` does not block these routes. `app.ts` handles them before the parked allowlist. Health, the rest of `/v1`, and the parked 403 are unchanged.

### `POST /admin/import/batch`

`Authorization: Bearer <CRM_IMPORT_TOKEN>` and `Content-Type: application/json`.

```json
{ "table": "families", "rows": [ { "id": "…" } ] }
```

Limits: 500 rows and 1,000,000 bytes. Over the byte cap the Worker returns 413 `body_too_large` and does not parse the body. Over 500 rows is 400 `too_many_rows`.

Success `200`:

```json
{ "table": "families", "received": 2, "inserted": 1, "skipped": 1, "audited": true }
```

`inserted` is the Postgres `rowCount` (rows actually inserted). `skipped` is `received - inserted`, including duplicates inside the batch. `audited` is true when an `audit_log` row was written. The audit action is counts only (`batch received=… inserted=… skipped=…`). A missing audit table does not roll the batch back.

The Worker logs one line, `{"event":"prod_import_batch","table":"families","received":2,"inserted":1,"skipped":1}`.

### `GET /admin/import/counts`

Same bearer. No body. `200`:

```json
{
  "tables": { "families": 0, "members": 0 },
  "membersBySchool": {
    "waunakee": 0, "eastmad": 0, "verona": 0,
    "deforest": 0, "goninjaW": 0, "goninjaV": 0
  }
}
```

Counts only. No names, ids, or contact fields. `membersBySchool` always includes the six canonical schools and any other `location_id` that is a short identifier.

### Errors

| Status | code | When |
|---|---|---|
| 404 | `not_found` | Flag is not `1`, or the token secret is blank |
| 401 | `unauthorized` | Flag is on and the bearer does not match |
| 400 | `unknown_table`, `forbidden_table`, `unknown_column`, `forbidden_column`, `bad_value`, `too_many_rows`, `invalid_json` | The batch is refused before a write |
| 400 | `import_rejected` | Postgres rejected the rows (`22xxx` / `23xxx`). `pgCode` is set. The row is not returned |
| 413 | `body_too_large` | Body over 1MB |
| 500 | `import_role` | `SET LOCAL ROLE crm_owner` failed |
| 500 | `import_actor` | `crm_private.set_actor('import', …)` failed (identity crosswalk, and the counts read) |
| 500 | `import_failed` | Anything else. The batch is rolled back |

## What is written

One transaction per batch. If `current_user` is not `crm_owner`, the transaction runs `SET LOCAL ROLE crm_owner` and commits or rolls back before the connection returns to Hyperdrive. `SET LOCAL` does not leak onto the next request.

`identity_crosswalk` has forced row-level security. That batch, and the counts read, also call `select crm_private.set_actor('import', '', '')`. If that fails, fix the grant as `crm_owner` (or as the role that owns the function) and retry:

```sql
grant usage on schema crm_private to crm_owner;
grant execute on function crm_private.set_actor(text, text, text) to crm_owner;
```

SQL is parameterized. Table and column names come from the allowlist below, not from the request string. The statement is `INSERT … ON CONFLICT (<natural key>) DO NOTHING`. There is no `UPDATE` and no `DELETE`.

Send tables in this order. The Worker does not reorder a batch. Plans are already complete in production and are not accepted; `memberships.plan_id` has to match an id that is already in `plans`.

1. `families` — conflict `(id)`
2. `members` — conflict `(id)`. There is no GymDesk id column on `members`.
3. `guardians` — conflict `(id)`. `email` is also unique; a second id with the same email aborts that batch (`23505`) and does not update the existing guardian.
4. `guardian_families` — `(family_id, guardian_id, role)`
5. `memberships` — `(location_id, gymdesk_member_id, plan_id) WHERE gymdesk_member_id IS NOT NULL`. A null GymDesk id conflicts on `(id)` instead.
6. `membership_members` — `(membership_id, member_id)`
7. `external_ids` — `(system, entity_type, value)`. `system = authorize_cim` is rejected.
8. `identity_crosswalk` — physical table `crm_private.identity_crosswalk`, conflict `(location_id, gymdesk_member_id)`. A null `gymdesk_member_id` does not conflict in Postgres, so those rows are not idempotent.
9. `imported_billing_schedules` — the expression unique index `(location_id, gymdesk_member_id, coalesce(gymdesk_subscription_id, plan_name || ':' || amount_cents::text))`
10. `imported_leads` — `(location_id, gymdesk_lead_id)`
11. `imported_payments` — `(gymdesk_ref)`
12. `imported_pro_shop_sales` — `(gymdesk_ref)`
13. `imported_rank_history` — `(gymdesk_ref)`
14. `imported_visitors` — `(location_id, gymdesk_member_id)`
15. `imported_former_members` — `(location_id, gymdesk_member_id)`
16. `imported_former_checkins` — `(gymdesk_ref)`
17. `imported_former_rank_history` — `(gymdesk_ref)`
18. `imported_first_checkins` — `(location_id, gymdesk_member_id)`
19. `imported_bookings` — `(gymdesk_ref)`
20. `imported_checkins` — `(gymdesk_ref)`

`imported_bookings` and `imported_checkins` already have rows in production. Re-sending them skips the existing GymDesk refs and inserts only the missing ones. It does not change the rows that are already there.

Every column on those tables is accepted except the instrument and door-code columns. A batch that includes any of these is 400 `forbidden_column`, and the pusher never selects them:

`checkin_code`, `gateway_txn_ref`, `method_label`, `autopay_method`, `payment_method_type`, `customer_profile_id`, `payment_profile_id`, and any column whose name contains `cim`, `customer_profile`, or `payment_profile`.

These tables are refused entirely: `payment_profiles`, `payment_methods`, `imported_cim_links`, `imported_member_notes`.

An unknown column is 400 `unknown_column`. Omitted columns keep their database default. Every row in one request must use the same set of keys. `method_label` on `imported_payments` is not null with default `''`, so leaving it out stores the empty default and does not copy the export’s method words.

`guardians.email` and `members.firebase_student_key` stay unique. A collision that is not the conflict key aborts the batch. Nothing is overwritten.

## Worker variable cap

`lvlup-crm-api-prod` is on Workers Free. The owner’s count is 62 plain vars + 2 secrets = 64. Secrets and plain vars share that cap. Workers Paid raises it to 128 per Worker ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)).

This change adds two bindings when the load is turned on:

| Binding | Kind | Shipped state |
|---|---|---|
| `CRM_IMPORT_ENABLED` | plain var | `"0"` in `crm/worker/wrangler.jsonc` and `crm/worker/wrangler.production.jsonc.example`. Unset is also off. |
| `CRM_IMPORT_TOKEN` | secret | Not in git. Set with `wrangler secret put` for the load, then delete it. |

The example file lists more plain vars than the live Free worker (including the ads flags). Do not upload that whole file onto the Free worker. Deploying this branch’s code with the new var, plus the secret, needs two free slots or the upload fails with error 10055.

**Either** move the account to Workers Paid first and add both bindings with nothing removed, **or** stay on Free and temporarily delete two live vars that are unset-safe:

- `GROK_ATA_ENABLED` — `grok-ata.ts` enables only when the value is exactly `1`. Missing and `0` are the same.
- `CONTENT_LIBRARY_ENABLED` — `content-library.ts` uses the same check.

Do not drop `CRM_PARKED` (the prod copy is parked; a missing value would open it), `FIREBASE_PROJECT_ID`, `AUTHORIZENET_MODE`, `OUTBOUND_MODE`, `CRM_ALLOW_LOCAL_TOKENS`, the quiet-hour vars, or the hold-notice vars. If those two flags are not actually set on the live worker, the same test applies to `SOCIAL_POSTING_ENABLED` and `CONCIERGE_ENABLED`.

Slot math on Free, starting from 62 + 2:

1. Delete the two flags → 60 vars + 2 secrets.
2. Add `CRM_IMPORT_ENABLED` → 61 + 2.
3. Add `CRM_IMPORT_TOKEN` → 61 + 3 = 64.

After the load, delete the token **and** delete `CRM_IMPORT_ENABLED` (do not only set it back to `0` if you still need the two dropped flags). A missing flag is off, same as `0`. Then put the two flags back. Leaving the import var in place and restoring both flags would be 65 and would fail the upload.

The committed example keeps every existing var and adds `CRM_IMPORT_ENABLED` as `"0"`. The temporary deletes are a live-worker edit, not a change to this file.

## Runbook

Run the pusher on the operator box, against the local mirror. Do not point it at Supabase. The script refuses a URL that contains `supabase.co`, `supabase.com`, or either CRM project ref.

```bash
cd crm
export IMPORT_DATABASE_URL="postgres://…@127.0.0.1/mirror"   # local mirror only
export CRM_IMPORT_URL="https://lvlup-crm-api-prod.<account>.workers.dev"
# token in a file, mode 600. Do not export it into the shell history if you can avoid it.
export CRM_IMPORT_TOKEN_FILE="$HOME/.config/crm-import-token"
```

1. Free two slots, or move the account to Workers Paid. See above.
2. Deploy the Worker yourself (this repo does not deploy it) with `CRM_IMPORT_ENABLED` still `0`. Confirm `GET /admin/import/counts` is 404.
3. Put the secret on the production Worker, using the production wrangler config that lives outside this example file (the committed `wrangler.production.jsonc.example` is not loaded by wrangler). Do not use the sandbox `crm/worker/wrangler.jsonc`.

   ```bash
   wrangler secret put CRM_IMPORT_TOKEN --config <prod-wrangler-config>
   ```
4. Set `CRM_IMPORT_ENABLED` to `1` and deploy that var change.
5. Dry-run. This only reads the mirror and prints counts:

   ```bash
   npm run import:push -- --dry-run
   ```

6. Load:

   ```bash
   npm run import:push --
   ```

   A subset, still in FK order (it will not add the missing parents for you):

   ```bash
   npm run import:push -- --tables families,members,guardians
   ```

   The script chunks at 400 rows (max 500) and under 900KB, retries 408 / 429 / 500 / 502 / 503 / 504 and network errors, and stops on 400 or 401. A retry is safe: the conflict key is skipped, not updated. It prints `table received=… inserted=… skipped=…` and never the token or a row.

7. Verify:

   ```bash
   npm run import:push -- --verify
   ```

   This compares each table count, and member counts per school, to `GET /admin/import/counts`. A mismatch exits 1. It does not print rows.

8. Turn the route off. Set `CRM_IMPORT_ENABLED` to `0` (or delete the var if you are restoring the two dropped flags) and deploy. Then:

   ```bash
   wrangler secret delete CRM_IMPORT_TOKEN --config <prod-wrangler-config>
   ```

   Confirm `GET /admin/import/counts` is 404 again, with and without the old bearer.

## Follow-up

After the counts match and the flag and secret are gone, remove `crm/src/prod-import.ts`, the `/admin/import` branch in `crm/worker/src/app.ts`, `crm/scripts/push-import.mjs`, and `CRM_IMPORT_ENABLED` from both wrangler files. Production data stays. The route should not ship in the next release.
