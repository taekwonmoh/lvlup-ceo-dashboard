# Rank refresh, black belt midterms, and Legacy progress

Dry-run by default. Nothing here runs on deploy, and nothing writes to GymDesk or Firebase.

The Dec 10 loader stored the belt and the program backwards, and it dropped every Ranks line that had no ages clause. `parseGymdeskRankLine` keeps the belt (`Green - Decided`, `Level 1 - Connector`) and takes the program from a known suffix (`Taekwondo`, `Tigers`, `Mini Tigers`, `Movement Academy`, `MPK Ranks`, `LVLUP Legacy`, `ATA Instructor Certification`). `Tiger Leadership Team` is recorded and is not a ladder rank. A line with no bracket date is rejected.

Current rank is the latest `awarded_on`. The same day uses the higher `ranks.sort_order`, then the event id.

## TEST rehearsal (Fri Dec 18)

Worker `lvlup-crm-test`. Database `fzsnmkcayqhwsvicwppb`. Do not point this at `ywyvprxxtbosdfsydhrg` or `xxyndswrierztzdbjvrd`.

`RANK_REFRESH_ENABLED` ships as `"0"` in both Worker configs, so the refresh routes answer 404. For the rehearsal, set that one variable to `1` on `lvlup-crm-test` only. Do not commit the `1`.

Apply migrations `crm/migrations/142_rank_refresh_midterms.sql` and `crm/migrations/143_legacy_progress.sql` to the TEST database before the rehearsal. Do not apply them to production until each write is approved on its own.

Staff dry-run (writes nothing):

```
POST /v1/rank-refresh
Authorization: Bearer <staff token>
{
  "projectRef": "fzsnmkcayqhwsvicwppb",
  "commit": false,
  "members": [
    {
      "gymdeskId": "42",
      "locationId": "waunakee",
      "exportStatus": "active",
      "ranksCell": "Green - Decided - Taekwondo (Ages 8-Adult) [12/9/2026]"
    }
  ]
}
```

The response is counts plus unresolved belt labels. `stopped: true` means an unresolved label is on a live member. Apply (`"commit": true`) returns 409 and writes nothing while `stopped` is true. A waived label is `waiveLabels: ["mystery belt"]`. The same natural key (`member`, rank, award date) is skipped on a second run.

The box script reads a Members export and prints the same counts. It does not print member ids or contact fields.

```
CRM_TEST_DATABASE_URL='postgresql://...@db.fzsnmkcayqhwsvicwppb.supabase.co:5432/postgres' \
  node --experimental-strip-types scripts/rank-refresh.ts \
  --project-ref fzsnmkcayqhwsvicwppb \
  --school waunakee \
  --members /path/to/members-active.csv
```

Repeat for `eastmad`, `verona`, `deforest`, `goninjaW`, and `goninjaV`. Add `--commit` only after the dry-run report has `stopped: false`. Production also needs `--allow-production`, and only after a separate approval. The script refuses when the URL's project ref is not `--project-ref`.

What a commit writes:

- `insert` into `member_rank_events` with `source = 'gymdesk_refresh'`, skipping a row that already has that member, rank, and date
- `update` of `members.rank_label` and `members.program_label` when the new text differs
- `is_current = false` on the old `imported_rank_history` rows
- alias rows in `gymdesk_rank_label_map` from the rank catalog

It does not remove rows, and it does not write `member_belt_status`.

## Midterms

Migration 142 adds `black_belt_progress`, `black_belt_midterms`, and `black_belt_link_review`. The reader GETs `students.json` on `lvlup-members-app-default-rtdb.firebaseio.com` and does not write Firebase. A node links by GymDesk id (`members.firebase_student_key = gymdesk_<id>`), otherwise by one exact name and school.

A tracker node with no school is Waunakee. `crm/src/midterm-match-config.ts` is the checked-in list the script and `POST /v1/midterm-refresh` both use. It stores names and canonical school ids only.

- School by name: Heather Lee Nilles and Mario Sanchez match at Verona. That school replaces a blank school and a school already on the node. The roster name uses the tracker split: the last word is the surname (`Heather Lee` + `Nilles`).
- First-name aliases, same last name: tracker Emily Smith matches member Em Smith, and tracker Andy Roszkowski matches member Andrew Roszkowski. The alias does not run backwards. Two members at that school, one under each spelling, stay ambiguous.

`bb.archived` marks a former student. Those nodes are not linked. They are not inserted into `black_belt_link_review`: migration 142's reason check is `unmatched`, `ambiguous`, `no_school`, `no_name`, and `unknown_rank`, and a former student is not a link to resolve. The dry-run report counts them as `skipped_archived` and does not list them as unmatched. `--commit` clears an open review row for that source key, so a node that used to be unmatched does not stay open. An unrecognized school string, a missing name, an ambiguous name, an unknown belt rank, and a name that still matches nobody stay on the review list and are not linked.

```
POST /v1/midterm-refresh
{ "projectRef": "fzsnmkcayqhwsvicwppb", "commit": false, "students": { } }
```

Or, from a snapshot file:

```
CRM_TEST_DATABASE_URL='postgresql://...@db.fzsnmkcayqhwsvicwppb.supabase.co:5432/postgres' \
  node --experimental-strip-types scripts/midterm-refresh.ts \
  --project-ref fzsnmkcayqhwsvicwppb \
  --snapshot /path/to/students.json
```

`--firebase-url https://lvlup-members-app-default-rtdb.firebaseio.com` reads with GET. Put the database secret in `FIREBASE_DATABASE_SECRET`, not in the command. `--commit` upserts progress by `source_key`, inserts a midterm by `entry_hash`, clears `superseded_at` if that hash returns, and sets `superseded_at` when a hash leaves the snapshot. A second night with the same snapshot inserts nothing new. Staff read `GET /v1/members/<uuid>/black-belt` (points and the last midterm). That read is not behind the refresh flag.

Migration 163 adds `classes_done`, `approved`, `tag`, and `test_date` on `black_belt_progress`, plus `black_belt_tournaments`. Staff add, edit, and supersede midterms from the live CRM card. A family login can add or supersede a tournament and can update Red / Black stripes, classes, and registered. A family login cannot set approved, rank, tag, test date, or midterms. Degree targets stay 36 / 75 / 115, with 36 / 70 / 100 grandfathering.

```
node --experimental-strip-types scripts/sync-firebase-black-belt-extras.mjs \
  --project-ref fzsnmkcayqhwsvicwppb \
  --snapshot students.json
```

`--bb-board` reads `https://lvlupma.com/api/bb-board`. The script is dry-run unless `--apply` is passed. The printed report is counts only.

A fixture dry-run (no database, no Firebase) reports the new reason beside the existing review reasons. Five nodes linked: a blank school at Waunakee, Heather Lee Nilles and Mario Sanchez at Verona, Emily Smith to Em Smith, and Andy Roszkowski to Andrew Roszkowski. Two archived nodes, including one with a GymDesk id, are `skipped_archived` and are absent from `review`.

```json
{
  "dryRun": true,
  "written": false,
  "nodes": 10,
  "linked": 5,
  "review": [
    { "sourceKey": "bb_ambiguous", "reason": "ambiguous", "locationId": "waunakee", "candidateCount": 2 },
    { "sourceKey": "bb_bad_school", "reason": "no_school", "locationId": "", "candidateCount": 0 },
    { "sourceKey": "bb_unmatched", "reason": "unmatched", "locationId": "waunakee", "candidateCount": 0 }
  ],
  "reviewCount": 3,
  "unmatchedActive": 1,
  "skippedArchived": 2,
  "skipped": [
    { "sourceKey": "bb_archived_id", "reason": "skipped_archived", "locationId": "waunakee" },
    { "sourceKey": "bb_former", "reason": "skipped_archived", "locationId": "waunakee" }
  ],
  "reasons": {
    "unmatched": 1,
    "ambiguous": 1,
    "no_school": 1,
    "no_name": 0,
    "unknown_rank": 0,
    "skipped_archived": 2
  },
  "inserts": 1,
  "restores": 0,
  "supersede": 0,
  "invalidEntries": 0
}
```

## Legacy levels and collars

The live tracker is the Legacy portal (`legacy.html` on the members site), not the GymDesk rank cell. It stores each trainee at `legacy/students/{key}`: `level` (1–9), older `collarLevel` (0–3), and `levelDates`. The portal has no school field. It runs at Waunakee, so a node with no school matches there. GymDesk `LVLUP Legacy` lines still resolve through the rank parser (`Level 1 - Connector`, `Line Leader`, `Greeter`, and the other portal job titles that do not collide with a different catalog name).

Collars, lowest to highest, are Red, Red/Black, Black/Red/Black, and Black. Black is earned by finishing level 9. Levels 7–9 wear Black/Red/Black until then.

```
POST /v1/legacy-refresh
{ "projectRef": "fzsnmkcayqhwsvicwppb", "commit": false, "students": { } }
```

```
CRM_TEST_DATABASE_URL='postgresql://...@db.fzsnmkcayqhwsvicwppb.supabase.co:5432/postgres' \
  node --experimental-strip-types scripts/legacy-refresh.ts \
  --project-ref fzsnmkcayqhwsvicwppb \
  --snapshot /path/to/legacy-students.json
```

`--firebase-url https://lvlup-members-app-default-rtdb.firebaseio.com` reads GET `/legacy/students.json`. `--commit` upserts `legacy_progress` by `source_key`. A second night updates the same row. Unmatched and ambiguous nodes go to `legacy_link_review` and are not linked. Staff read `GET /v1/legacy/roster?school=waunakee`.

In the staff app, Members has a Legacy chip that stacks with the school and program/status chips. More → Legacy roster (`#legacy`) lists the practice roster from Level 9 down to Level 1, then the same students by collar from Black down to Red. A student with no level or collar is Unassigned. Names open the member profile. The practice data is synthetic.
