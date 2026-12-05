# Parked test copy

A later, separate CRM the owner can stand up beside the systems that are
already running. It has its own database, its own Worker, and its own front
end. GymDesk, the members app, and the public site are not pointed at it and
are not changed by these files.

This repository does not create the database, the Hyperdrive config, or the
Worker, and it does not deploy. The owner does that, with credentials that
never land in git.

Sample values below are placeholders. Replace them in the owner's shell, not
in this repo.

## Config

`crm/worker/wrangler.jsonc` is the sandbox Worker. Every `*_ENABLED` flag in
it is `"0"`. `CRM_PARKED` is `"0"`. `AUTHORIZENET_MODE` is `sandbox`.

`crm/worker/wrangler.production.jsonc.example` is not loaded by wrangler. It
is the shape to copy for the test Worker: the same flags, all `"0"`, and
`CRM_PARKED` set to `"1"`. `AUTHORIZENET_MODE` stays `sandbox`. Use a new
Worker name and a new Hyperdrive id. Leave the custom-domain block commented
out.

`PULSE_DELIVERY_ENABLED` is a constant inside the staff preview script. It
stays false there. It is not a Worker variable.

CI fails if a `*_ENABLED` flag read under `crm/src` or `crm/worker` is missing
from either file or is not `"0"`.

## Who can open it

When `CRM_PARKED` is `"1"`, the Worker answers `OPTIONS` and `GET /v1/health`
(health adds `parked: true`) for anyone. Every other request needs a verified
Firebase user whose email is in `CRM_PARKED_ALLOWLIST` and whose token carries
an admin or staff claim. Those people get normal staff access on this copy,
including writes, because the copy is disposable.

The allowlist is a comma-separated list, for example
`ada@example.test,blair@example.test`. An empty list serves health only.
Guardian and member actors are refused. A local HMAC token is refused.

If email or SMS delivery is ever turned on while the copy is parked, a message
can go only to an address that is also on that allowlist.

Set the allowlist with `wrangler secret put` or the host's secret store. Do
not commit it.

## Database

Create a new database. Apply `crm/migrations` only, in lexical filename order
(`npm run migrate`). Do not apply `crm/supabase/migrations`. Do not rename an
applied migration file. See `database.md`.

The connection string stays in Hyperdrive and in the owner's shell for the
one-shot load. The load command reads `CRM_TEST_DATABASE_URL` and refuses to
run unless `--expect-host` is the host in that string. It does not take the
URL as an argument.

## Load and check

Dry-run first. The load command reads an export folder, drops payment and ATA
columns, stops if a card-like value is still present, and writes a manifest of
counts and a SHA-256. It does not print names or row contents. `--commit` is
what writes. `--tier parked` skips payment, balance, and billing-schedule
loads. `--tier full` runs those loaders after the same scrub.

```bash
cd crm
node --experimental-strip-types scripts/gymdesk-load.ts \
  --dir /path/to/export \
  --manifest /tmp/gymdesk-load-manifest.json \
  --tier parked \
  --expect-host db.example.test

CRM_TEST_DATABASE_URL='postgres://owner:secret@db.example.test:5432/postgres' \
node --experimental-strip-types scripts/gymdesk-load.ts \
  --dir /path/to/export \
  --manifest /tmp/gymdesk-load-manifest.json \
  --tier parked \
  --expect-host db.example.test \
  --commit
```

The checker prints counts and exits 1 on failure:

```bash
CRM_TEST_DATABASE_URL='postgres://owner:secret@db.example.test:5432/postgres' \
node --experimental-strip-types scripts/parked-verify.ts \
  --expect-host db.example.test \
  --health-url https://crm-test.example.test/v1/health
```

It checks that every public table has row level security, that `anon` and
`authenticated` have no grants, that payment tables are empty, that no
card-like value is stored, and that health reports `parked: true` and
`billingFlag: "0"`.

## Front end

The staff preview defaults to sample data. Pointing it at any other allowed
host shows a TEST COPY banner. The allowlist of API hosts is in the preview
script. A host that is not on that list is ignored.
