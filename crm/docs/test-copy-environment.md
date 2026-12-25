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
(health adds `parked: true`) for anyone. Every other request needs a
signature-verified Firebase ID token. If `email_verified` is boolean `true`
and that email is in `CRM_PARKED_ALLOWLIST`, the copy treats the caller as an
admin even when the token has no `crm` claim. The Worker does not write
Firebase Auth. A token that is invalid, unverified, or not on the list is
still refused. Any other value of `CRM_PARKED`, including unset, does not
grant this.

The allowlist is a comma-separated list, for example
`ada@example.test,blair@example.test`. An empty list serves health only.
A verified email on the list is an admin on this copy. A guardian or member
token that is not on the list is refused. A local HMAC token is refused.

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

A full GymDesk export is one school folder (`--layout full-export` and `--school`).
That folder has no recurring-plan file. The Nov 29 `recurring.csv` lives in the
parent school folder. Pass it with `--recurring`. The path has to be outside
the git work tree. A phone column is checked as a phone: 10 digits, or 11
digits starting with 1, are kept as digits. Any other phone is blanked and
recorded as `phone_invalid` with the number omitted. A card-like value in any
other column still stops the load. `ATA Member Number` is blanked before the
rows are parsed.

`--exported-on YYYY-MM-DD` is the day the files were downloaded. Pass it on every
load near a school's first billing day. See section 7 of `gymdesk-export.md`.

Dry-run is the default. `--dry-run` is the same thing and cannot be combined
with `--commit`. The report ends with one line per school for payments,
balances, attendance, and ranks: rows read, rows that would be imported, and
rows skipped with reasons. It does not print names or member ids. `--tier parked`
counts payment and balance rows and does not import them. `--tier full` imports
them, including declines, refunds, and an open balance for a person who is not
a live member.

`--rank-map` is a mode-600 CSV outside the git work tree:
`raw_label,program,canonical_rank_id`. Labels that still do not match are
counted on `rankUnmapped` and listed in the manifest. The list of live GymDesk
belt labels stays out of git.

```bash
node --experimental-strip-types scripts/gymdesk-load.ts \
  --dir /path/to/lvlup-waunakee/full-2026-12-08 \
  --school waunakee \
  --layout full-export \
  --tier full \
  --manifest /tmp/gymdesk-load-manifest.json \
  --recurring /path/to/lvlup-waunakee/recurring.csv \
  --expect-host db.fzsnmkcayqhwsvicwppb.supabase.co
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
host shows a TEST COPY banner. `?api=` still only accepts the sandbox host,
`crm-test.example.test`, or localhost. A host that is not on that list is ignored.

To aim the staff desk at the parked Worker without putting that Worker's URL
in this repo, open the staff preview with `?testApi=` set to an `https` origin
whose hostname ends in `.workers.dev`. The origin is saved in this browser's
localStorage and reused on later visits. Example:

`https://staff.lvlupma.com/crm/preview/staff.html?testApi=https://your-worker.workers.dev`

Switch the data toggle to **Live** and sign in with the same Google account
the staff site uses. While that test API is saved, the page shows the TEST
COPY banner and `noindex`, including before Live is selected.

Clear it by opening the same page with an empty value (`?testApi=`) or
`?testApi=clear`. `http` URLs, other hosts, a custom port, and a name that
does not end in `.workers.dev` are ignored and do not replace a saved origin.
