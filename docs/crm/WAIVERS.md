# Waivers

Replacement for GymDesk documents and waivers, ahead of the January 1, 2027 cutover. Staff keep one library. Memberships, events, and parties pick waivers up from rules. A person signs in the browser.

Two flags default off. `WAIVER_BINDING_ENABLED` is the one that stores a real signature. While it is `0`, signing stays a dry run in this browser (and, if `WAIVER_SIGN_PERSIST_ENABLED=1`, a `dry_run=true` preview row). Nothing in this build writes Firebase, live Storage, GymDesk, or Supabase project `xxyndswrierztzdbjvrd`, and nothing is emailed or texted.

`WAIVER_ENFORCEMENT_ENABLED` stays `0`. A stored signature does not block a booking. The preview still shows the prompt so staff can see who is missing a signature.

Easy signing is a separate database switch, `crm_feature_flags.waiver_easy_sign`, and it starts off. While it is off, first-class booking and member booking stay as they are. While it is on, a family signs once per student: draw with a finger or mouse, or type initials. Initials alone are the signature. The signed copy keeps the exact text, the version, the student, the signer, the method, the drawing or the initials, and the time. The signing screen has no photo opt-out. Photo and video use is whatever the published waiver text says. A trial signature covers the trial waiver only. The membership waiver also has membership terms, so enrolling still asks for that waiver. See the release notes on the easy-sign pull request.

This is not legal advice. The consent sentence is sample ESIGN/UETA-style wording for the preview. Counsel should review the real waiver text before anyone relies on it.

## What already existed

These tables stay. This module does not replace them.

| Existing table | What it already stores |
|---|---|
| `waivers` | One signed membership row: family, member, version text, date |
| `member_documents` | A waiver, form, or other file on a member |
| `lead_waivers` | A trial or form signature, including guardian name and signature text |
| `party_waivers` | A host or guest signature on a party booking |
| `form_documents` | A form’s attached waiver, photo release, or policy |

`lead_waivers` already requires a guardian first name, last name, and signature for a minor (`crm/src/names.ts`). The new signer uses that same rule.

The Go Ninja birthday automation still records `birthday_waiver_host` and `birthday_waiver_guest`. It does not send the email. Those codes now resolve through `requiredWaivers`:

| Document code | Waiver |
|---|---|
| `birthday_waiver_host`, `goninja_waiver` | Go Ninja Membership Waiver, for the host at a Go Ninja school |
| `birthday_waiver_guest` | Party Guest Waiver |

Party RSVP calls this through `requiredPartyWaivers` in `crm/src/party-waiver.ts`. A guest signs the Party Guest Waiver during RSVP. A host signs the membership waiver for that brand. See [PARTIES.md](PARTIES.md). The host waiver follows the person, so a later party does not ask again once that version is signed. A guest waiver is per party.

## Library

Seven sample templates ship in `crm/ui/waivers.js` and in `crm/migrations/026_waivers.sql`.

| Code | Title | Brand | Attached by default |
|---|---|---|---|
| `lvlup_membership` | LVLUP Membership Waiver | LVLUP | TKD, Mini Tigers, LVLUP party host |
| `goninja_membership` | Go Ninja Membership Waiver | Go Ninja | Go Ninja membership, Go Ninja party host |
| `event_tournament` | Event/Tournament Waiver | Both | Tournament, seminar, camp, belt test, Parents' Night Out, clinic |
| `party_guest` | Party Guest Waiver | Both | Party guest |
| `fitboxing_adult` | Fitboxing/Adult Waiver | LVLUP | Fitboxing |
| `photo_release` | Photo/Media Release | Both | Optional. Not required until someone turns it on |
| `trial_class` | Trial Class Waiver | Both | Trial |

Merge fields: `{participant_name}`, `{guardian_name}`, `{date}`, `{school}`, `{brand}`.

A template has versions. Editing publishes a new version and leaves the old one in place. The signed record stores `version_id` and never moves to a later version. A new version can set **Require a new signature**. If it does, anyone on an older version shows as needing a signature. If it does not, the older signature still counts.

LVLUP Membership Waiver version 2 is the sample that requires a new signature. Riley Sample signed version 2. Parker Sample signed version 1, so Parker needs a new signature. Avery Sample has not signed the Go Ninja waiver.

Rich text in the editor is a small markup: `**bold**`, `_italic_` on its own line, and lines that start with `- `. The preview escapes HTML.

## Rules

Settings → **Waiver rules** is a matrix of type by waiver. A cell is On or Off.

Rows:

- Membership: TKD, Go Ninja, Fitboxing, Mini Tigers, Trial
- Events: Tournament, Seminar, Camp, Belt test, Parents' Night Out, Clinic
- Parties: Host, Guest

`Summer Camp` and `Parents' Night Out` use the camp and Parents' Night Out rows. The public event page still has its own waiver checkbox (`waiverRequired`). The member app and `requiredWaivers` use this matrix.

A school chip or a brand chip writes an override for that scope only. A Verona clinic can be Off while Waunakee stays On. The host row follows the brand: Go Ninja hosts get the Go Ninja waiver, LVLUP hosts get the LVLUP waiver.

**One item** is the per-membership, per-event, or per-party toggle. Add forces a waiver onto that item, including the optional photo release. Remove drops a waiver the rules would have attached. Other items keep the rule.

## Signing

The signing screen is one scrollable waiver per child, with initials or a checkbox on each marked section. The signer draws on the canvas (finger or mouse) or types a name. A minor needs a guardian first and last name and a relationship: Parent, Guardian, or Grandparent. One submit can include several children. They share one `signerGroupId`, one guardian, and one signature. Each child gets their own document hash, because the merged text is different.

The preview record stores:

- the drawn signature as a PNG when the pad was used, or the typed name
- template version id
- timestamp
- `ip` (this build stores `sample`, or a documentation address such as `203.0.113.10` when a test sends one)
- user agent, truncated, with phone-like text dropped
- SHA-256 of the merged waiver text and version id
- consent accepted

A **binding** record (`WAIVER_BINDING_ENABLED=1`, and a database pool) stores all of the following, and the route refuses with `database_unavailable` if the flag is on and there is no database:

- the exact merged waiver text that was signed, plus `version_id` and the version number
- the signer’s typed name and the drawn signature (both are required)
- for a minor, the guardian’s name and relationship (`Parent`, `Guardian`, or `Grandparent`). An adult’s relationship is blank and the typed name matches the adult
- timestamp, IP, and user agent
- `document_hash`, the SHA-256 of that exact text
- `record_hash`, a tamper-evident SHA-256 over the text, the version, the typed name, the drawn signature, the relationship, the timestamp, the IP, and the user agent. Changing any of those without the hash fails a check
- the PDF bytes and `pdf_sha256`

The PDF is downloaded at `GET /v1/waivers/signed/{id}?format=pdf`. It prints the version, the names, the relationship, the time, the IP, the user agent, both hashes, the exact text, and the drawn mark.

The consent text:

> I agree that this electronic signature is the same as a handwritten signature under the federal ESIGN Act and the Uniform Electronic Transactions Act (UETA). I can ask the school for a paper copy. This is sample text in a preview. It is not legal advice.

`printHtml` returns a print-ready HTML document for the preview. The binding PDF is the downloadable copy. The HTML remains the preview copy.

Names, waiver text, and signatures reject `tel:`, `sms:`, and phone-number shapes. Sample names only.

## `requiredWaivers(context)`

```js
requiredWaivers({
  kind: 'membership' | 'event' | 'party' | 'checkin',
  planTypes: ['tkd'],
  eventType: 'tournament',
  partyRole: 'guest',
  documentCode: 'birthday_waiver_guest',
  locationId: 'goninjaW',
  brand: 'goninja',
  subjectKind: 'party',
  subjectId: 'party-1',
  participant: { id: 'guest-sample', name: 'Guest Sample', age: 9 }
})
```

The result is `{ required, missing, resign, satisfied, prompt, enforced: false, persisted: false, dryRun: true, sends: false }`.

Staff see the same status on the member profile: **Waiver current**, **Waiver missing**, or **Waiver outdated** (signed an older version that now requires a new signature). Settings → Waiver rules → **Outstanding** lists those members. `GET /v1/waivers/outstanding` and `GET /v1/waivers/status?memberId=` return the same split. When binding storage is on, signatures in `waiver_signed_records` count toward that status.

Publishing a version with **Require a new signature** leaves the old row in place and marks anyone on an older version outdated. Publishing without that box keeps the older signature. The old row’s hash still verifies against the text that was signed.

Check-in uses the person’s membership waivers. An event or party waiver is also included when that context is present. Membership waivers follow the person. Event and party-guest waivers follow that event or party, so a signature for one party does not cover the next.

Callers:

- Member event registration and party confirm show the prompt inline.
- Staff check-in shows **Waiver missing** and can open signing. **Check in anyway** stays, because enforcement is off.
- The roster badge uses the same check. The long generated roster shows the badge on a stable sample of rows so the list is not a wall of badges. Opening a person shows the real status.
- `partyWaivers(role, locationId)` is the small helper for the party RSVP work.

## Live desk

The booking and check-in check runs when `WAIVER_ENFORCEMENT_ENABLED=1` and `waiver_settings.paused` is false. It and the missing list read the same signatures: `waiver_signed_records`, `waiver_signatures`, `imported_waiver_documents`, `member_waiver_imports`, `waivers`, and dated waiver `member_documents`. A GymDesk, paper, or converted-trial waiver counts as the first version of the membership waiver, so it shows as an older signature. `waiver_settings.accept_older` decides whether an older signature is enough. Both settings start false.

- `GET /v1/waivers/missing?locationId=` lists active students without a current waiver, at the login’s schools only.
- `GET /v1/waivers/member/{id}` and `POST /v1/waivers/member/{id}/sign` are desk signing. The name, birthday, and school come from the member record. The response says `persisted: true` only after the row is written.
- `GET /v1/waivers/settings`, and `PUT` for an admin: `{ paused, acceptOlder }`.
- `GET /v1/waivers/text`, and `PUT /v1/waivers/text/{code}` for an admin, publishes a new version. Families sign the published wording. The seeded wording is an example and has to be replaced.
- The trial class waiver and the LVLUP membership waiver can have their own wording at Waunakee, East Madison, Verona, and DeForest. `PUT` with `locationId` publishes that school only. A school with no wording of its own keeps the shared wording. Go Ninja stays on the Go Ninja waiver. The body may be up to 20,000 characters. Publishing does not ask anyone to sign again unless the owner checks that box, and it sends nothing.

## API

`WAIVER_ENFORCEMENT_ENABLED` stays off in responses (`enforced: false`) even if the variable is `1`. `WAIVER_BINDING_ENABLED` defaults off. When it is on, `POST /v1/waivers/sign` writes a binding row and returns `dryRun: false`, `binding: true`, `persisted: true`. The preview keeps library edits in this browser.

Staff (`Authorization` bearer, staff or admin):

- `GET /v1/waivers/templates`
- `GET /v1/waivers/templates/{code}`
- `POST /v1/waivers/templates/{code}` publishes a version in the response only
- `GET /v1/waivers/rules`
- `PUT /v1/waivers/rules` echoes rules and does not save them
- `POST /v1/waivers/required`
- `POST /v1/waivers/sign`
- `GET /v1/waivers/documents?memberId=avery`
- `GET /v1/waivers/signed/{id}` and `GET /v1/waivers/signed/{id}?format=pdf`
- `GET /v1/waivers/outstanding`
- `GET /v1/waivers/status?memberId=avery`
- `GET /v1/waivers/imports?memberId=avery` and `POST /v1/waivers/imports` (archive key only; the flag must be on to save)

Public, sample members only, no session:

- `POST /v1/public/waivers/required`
- `POST /v1/public/waivers/sign`
- `GET /v1/public/waivers/documents?memberId=avery`

`GET /v1/health` reports `waiverEnforcement: "0"` and `waiverBinding` (`"0"` unless `WAIVER_BINDING_ENABLED=1`).

## Schema

`crm/migrations/026_waivers.sql` adds `waiver_templates`, `waiver_template_versions`, `waiver_rules`, `waiver_item_overrides`, and `waiver_signatures`. Row level security is on. `crm_app` can select. There is no insert policy and no anon policy. `waiver_signatures.dry_run` must stay true. That table is the preview store.

`crm/migrations/110_waiver_binding_records.sql` adds `waiver_signed_records` (`dry_run` must be false) and `member_waiver_imports`. The import table stores an archive key for a GymDesk PDF, not the bytes. Both files stay in the repo until Mike applies them to the **new** CRM database. Do not apply either file to Supabase project `xxyndswrierztzdbjvrd` or any other live database. The ordered copy for the preview tables on a new empty project is `crm/supabase/migrations/20261201000026_waivers.sql`.

## What flips at cutover

1. Apply `crm/migrations/110_waiver_binding_records.sql` to the new CRM database only. Do not apply it to `xxyndswrierztzdbjvrd`, live Firebase, or GymDesk.
2. Set `WAIVER_BINDING_ENABLED=1`. New signatures then write `waiver_signed_records` with the exact text, both signature marks, the guardian relationship, the time, the IP, the user agent, both hashes, and the PDF.
3. Leave `WAIVER_ENFORCEMENT_ENABLED` at `0` until check-in should actually stop for a missing waiver. Binding storage does not block a booking.
4. Turn `WAIVER_SIGN_PERSIST_ENABLED` off once binding is on. That flag only writes preview rows.
5. Attach imported GymDesk waiver PDFs with `POST /v1/waivers/imports` and an archive key such as `archive/waivers/sample-avery.pdf`. The file itself stays outside git.
6. Counsel still reviews the real waiver text before anyone relies on a signature. The consent sentence in this repo is sample wording.

## Preview

- Staff rules: `crm/preview/staff.html#waivers` (More → Waiver rules on a phone)
- Member documents: `crm/preview/member.html?person=jordan#documents`
- Tests: `node --experimental-strip-types --test crm/test/waivers.test.ts` (no Postgres)

## Where a booking looks

| Moment | What the preview does while the flag is off |
|---|---|
| Membership or trial | Documents shows what that plan type needs |
| Event registration | A prompt names the event waiver. Register still works |
| Party host | The confirm step names the host waiver for that brand |
| Party guest RSVP | `requiredWaivers` for `birthday_waiver_guest`. The guest-list PR can switch to this |
| Check-in | Badge, inline prompt, and Check in anyway |
