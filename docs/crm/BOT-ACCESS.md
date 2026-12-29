# Bot access and staff tools

These switches live in `crm_feature_flags` and start off. No Worker binding was added.

| Switch | What it opens |
|---|---|
| `bot_access` | Scoped bot credentials and `/v1/bot/*` |
| `html_newsletter` | `POST /v1/messages/newsletter` |
| `participant_email` | Class and event participant lists and email |
| `session_copy` | Copying selected sessions |
| `party_concierge` | Kiki's party queue. See [PARTY-CONCIERGE.md](PARTY-CONCIERGE.md) |

Staff Google sign-in is unchanged. A bot token is not a staff login. A bot token on any staff route is refused.

## What already existed

- Staff routes required a Firebase staff sign-in. There was no bot credential.
- `POST /v1/messages/send` sent plain text up to 4,000 characters, with preview, dedupe, and opt-outs.
- `POST /v1/schedule/copy` copied every active weekly class from one school to another of the same brand.
- There was no class or event participant email that included visitor guests and split booked from attended.
- Paid Go Ninja parties already get a guest RSVP page at `https://goninja.net/party-rsvp#<guest code>` and a separate private host page. `party-flow-http.ts` and `tinyurl.ts` are not on the live booking path. The CRM still does not create TinyURL links.

## Create a bot credential

Only the platform owner can create, list, or revoke a credential. A school admin cannot. The plaintext is shown once. The database stores a SHA-256 hash.

1. Apply migrations 234, 235, 236, and 242. Leave every new switch off.
2. After review, set `crm_feature_flags.bot_access` to true.
3. An owner opens Settings → Bot access, or `POST /v1/owner/bots` with a staff sign-in:

```json
{
  "name": "Front desk helper",
  "schools": ["waunakee"],
  "scopes": ["first_class.read", "first_class.attendance"],
  "expiresAt": "2027-03-01T00:00:00.000Z"
}
```

4. Give the bot the token as `Authorization: Bearer lvlupbot_…`.
5. Revoke with `POST /v1/owner/bots/<id>/revoke`. A revoked or expired token is refused.

Allowed actions: `first_class.read`, `first_class.attendance`, `inbox.read`, `inbox.draft`, `hold_cancel.read`, `hold_cancel.request`, `messages.preview`, `messages.draft`, `schedule.prepare`, `events.prepare`, `party.concierge`, `newsletter.test`, `newsletter.send`.

`newsletter.test` sends one test copy of a newsletter to the person who made the key. `newsletter.send` lets a key ask for a newsletter to go to families, and only while the switch `newsletter_bot_send` is on. It is off. The key never sends by itself: an owner approves each newsletter in the studio first, and a key cannot approve. Both belong to the newsletter routes for a bot, which need the switch `newsletter_bot`. See [NEWSLETTER-FOR-AGENTS.md](NEWSLETTER-FOR-AGENTS.md).

A bot can read first-class bookings and mark here, absent, or undo. When `first_class_followups` is on, that mark is the staff reply that starts the follow-ups in [FIRST-CLASS-FOLLOWUPS.md](FIRST-CLASS-FOLLOWUPS.md). A bot still cannot send the family message. It can read unread inbox conversations and save a reply draft. It can read hold and cancel requests and create a pending request. It can preview a message and save a draft. It can prepare a schedule or event change. It cannot send a family message, refund, charge, cancel a membership, or place or approve a hold. It cannot create or widen its own credential.

Every bot action is written to `crm_bot_audit` and `audit_log` under `bot:<name>`.

## Newsletters

Turn on `html_newsletter`. `POST /v1/messages/newsletter` accepts HTML, a plain-text alternative, a subject, and member ids. Without `confirm: true` it only previews. HTML is sanitized. Images must be `https`. Opt-outs and `sendId` dedupe stay the same as staff email. The old plain-text send path is unchanged.

## Participant email

This did not already work. Turn on `participant_email`.

- `GET /v1/schedule/sessions/<id>/participants?group=booked|attended`
- `GET /v1/events/<id>/participants?group=booked|attended`
- `POST` the matching `/email` path to preview, then send with `confirm: true`

Canceled bookings are left out. Members and visitor guests are included. The same email is used once. Opt-outs are honored. A bot may preview. Sending stays with a signed-in person.

## Copy selected sessions

Turn on `session_copy`. `POST /v1/schedule/sessions/copy/preview` shows the plan. `POST /v1/schedule/sessions/copy` with `confirm: true` writes one-off sessions. It never deletes or overwrites a class already at the target school, skips a duplicate copy, and does not copy bookings. LVLUP and Go Ninja stay separate unless `allowCrossBrand` is true.

## Migrations with pull request 422

Production already has 232, 240, and 241. Migration 241's key check includes `waiver_easy_sign`.

Pull request 422's migration 233 rewrites that check to `profile_edit`, `member_self_edit`, and `public_enroll_checkout` only. Applied after 241, that statement fails because the `waiver_easy_sign` row is still there. Do not apply 233 as written on a database that already has 241.

Safe order:

1. Keep 241.
2. If 422 lands, first change 233 so its key check still lists `waiver_easy_sign` and every key from 234 and 236.
3. Apply 234, then 235, then 236, then 242.
4. If 233 is applied after 242 without that correction, it will fail or drop the new keys. Re-apply the key check from 242 after any later rewrite.

242 rewrites the key check to the full list, including `waiver_easy_sign`. It runs after 241, because 241 rewrites that check and would fail if the new rows were inserted earlier.

## Release

Do not merge or deploy from this pull request.

1. Apply 234, 235, 236, and 242 to the CRM database only. Do not apply them to Supabase project `xxyndswrierztzdbjvrd`.
2. Deploy the Worker. Do not add a Worker variable.
3. Leave every new switch off until the owner turns it on.
4. Create bot credentials only after `bot_access` is on.
