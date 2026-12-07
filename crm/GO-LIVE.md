# CRM Go-Live Checklist

The entire CRM ships **gated OFF**: every write/charge/send/delivery path is behind a
`*_ENABLED` flag defaulting to `"0"`, and the payment gateway is pinned to sandbox
(`AUTHORIZENET_LIVE="0"`). Nothing touches real money, real members, or real messages until
these are deliberately flipped.

**Principles for the flip**
- **Phased, not a single switch.** Flip by risk tier, lowest first; soak each tier before the
  next. Payments go **last**.
- **Reversible.** Every flag flips back to `"0"`. Keep the previous `wrangler` config so a
  rollback is one redeploy.
- **Certified before public money.** A controlled end-to-end charge test must pass against the
  live gateway before any public, unauthenticated money path is on.
- Owner = **you provision & decide**; I can prep code/config but will not flip live flags.

Status legend: `[ ]` not started · `[~]` in progress · `[x]` done.

---

## Phase 0 — Provisioning & credentials (yours)

Nothing below can go live until these exist. None are in the repo.

- [ ] **Authorize.net live account** — live API Login ID + Transaction Key, and the **Accept.js
      public client key** for each merchant account (per-school if separate merchant accounts).
- [ ] **Firebase prod** — project confirmed (`lvlup-members-app`), service accounts, and the
      **DB/Storage security rules** generated in `../lvlupma-website` by `build-db-rules.py` and
      deployed with `firebase deploy --only database,storage`. Include the `finance/*` and
      `ceo/*` rule blocks documented in `CLAUDE.md`.
- [ ] **Supabase (Postgres) prod** + **Cloudflare Workers / Hyperdrive** binding provisioned
      (scaffolded in-repo; not stood up).
- [ ] **Comms providers** — Twilio (SMS) and Resend (email) credentials + **sender domain auth**
      (SPF/DKIM). Per-location sender identities if used.
- [ ] **GymDesk finance bot** — Google service account (Firebase Realtime DB Admin only), key
      stored on the bot, not in git (see `CLAUDE.md` → GymDesk finance).
- [ ] **QuickBooks Online** app credentials, if QBO sync goes live.
- [ ] Store all secrets as Cloudflare **secrets** (not in `wrangler.jsonc`): `FB_APP_SECRET`,
      `FB_WEBHOOK_VERIFY_TOKEN`, Authorize.net keys, Twilio/Resend keys, webhook signing keys.

---

## Phase 1 — Deploy the platform (reads only, no writes)

- [ ] Apply all DB migrations to **prod**: `npm run migrate -- --url <prod-connection>` (review
      `migrate:status` first). Migrations are additive; confirm the fresh-DB migrate is clean.
- [ ] Deploy the Worker to prod with **every `*_ENABLED` still `"0"`** and
      `AUTHORIZENET_LIVE="0"`.
- [ ] Set `CRM_PARKED` / `CRM_ALLOW_LOCAL_TOKENS` appropriately for prod (not dev tokens).
- [ ] Smoke test: sign-in, reads, dashboards, the staff desk — all work with writes still off.
- [ ] Confirm the live DB/Storage **rules** match what's committed (a deploy from a stale branch
      silently reverts live rules — see `CLAUDE.md` drift traps).

---

## Phase 2 — Migrate the data (GymDesk → CRM)

Run while the public is still off. All importers are admin-only and idempotent; a re-run
updates, never duplicates.

- [ ] Flip `GYMDESK_IMPORT_ENABLED="1"` (import writes only; still no charges/sends).
- [ ] Import **roster** (`POST /v1/import/gymdesk`), then **classes**
      (`/v1/import/gymdesk/classes`), then **history** (`/v1/import/gymdesk/history`:
      ranks/attendance/notes/products). Dry-run preview each first.
- [ ] Push the GymDesk **finance** snapshot (`finance/gymdesk`, `finance/plannerBaseline`) via
      the bot (see `CLAUDE.md`).
- [ ] **Seed the plan catalog** with your real memberships + prices (Flex/Committed/All-In +
      Mini Tigers per school). Flip `PLAN_CATALOG_WRITE_ENABLED` to edit, then set back.
- [ ] Reconcile: member counts, active memberships, ranks, and ARM against GymDesk.
- [ ] Set `GYMDESK_IMPORT_ENABLED` back to `"0"` once migration is done.

---

## Phase 3 — Staff-facing writes (internal, no money, no public)

Flip per feature as each is verified by staff. None of these charge a card.

- [ ] Profiles & household: `PROFILE_EDIT_ENABLED`, `MEMBER_SELF_EDIT_ENABLED`.
- [ ] Attendance & scheduling: `CHECKIN_ENABLED`, `BOOKING_ENABLED`, `CLASS_SCHEDULER_ENABLED`,
      `SCHEDULE_BUILDER_ENABLED`, `TIMECLOCK_ENABLED`.
- [ ] Belts & ranks: `BELT_TESTING_ENABLED`, `RANK_EVENT_APPLY_ENABLED`,
      `RANK_SELF_SERVICE_ENABLED`.
- [ ] Ops: `EVENTS_WRITE_ENABLED`, `MEMBERS_PIPELINE_WRITE_ENABLED`, `BULK_ACTIONS_ENABLED`,
      `INCIDENTS_ENABLED`, `CONTENT_LIBRARY_ENABLED`, `ADMIN_SETTINGS_WRITE_ENABLED`,
      `GYMDESK_SETTINGS_ENABLED`, `PRODUCTIVITY_ENABLED`, `MEMBERSHIP_LIFECYCLE_ENABLED`.
- [ ] Gift cards / discounts (ledger only, no charge): `GIFT_CARDS_ENABLED`, `DISCOUNTS_ENABLED`,
      `HOUSEHOLD_DISCOUNTS_ENABLED`, `PROMO_CODES_ENABLED`.
- [ ] Waivers: `WAIVER_SIGN_PERSIST_ENABLED`, then `WAIVER_ENFORCEMENT_ENABLED`. **Relaxing the
      `waiver_signatures` `dry_run` CHECK is a separate, deliberate migration** — do it only at
      this step, certified.

---

## Phase 4 — Comms delivery (starts sending real messages)

Only after Phase 0 domain auth. Each of these turns previews into real sends.

- [ ] `AUTOMATION_DELIVERY_ENABLED`, `PUSH_DELIVERY_ENABLED`, `EMAIL_BASKETS_ENABLED`,
      `REVIEW_REQUESTS_ENABLED`, `SOCIAL_POSTING_ENABLED`, `WEBHOOK_DELIVERY_ENABLED`.
- [ ] Send yourself/a test segment a real message per channel before opening to members.
- [ ] Facebook Lead Ads: verify the webhook (signature + verify token), then `FB_LEADS_ENABLED`.

---

## Phase 5 — PAYMENTS (highest risk — certify first)

Do **not** start this phase until Phases 1–3 have soaked. This is the step held for your
sign-off + prod certification.

- [ ] **Certification charge test**: with a controlled test (your own card / a single real
      member), run one end-to-end charge against the **live** gateway in a reversible way, and
      confirm the record + reconciliation. This is the gate for everything below.
- [ ] Flip the gateway to live: `AUTHORIZENET_LIVE="1"` **and** `BILLING_CHARGES_ENABLED="1"`.
- [ ] Card on file / updates: `CARD_ON_FILE_ENABLED`, `CARD_UPDATE_LINKS_ENABLED`.
- [ ] Billing & enrollment money: `CONVERSION_BILLING_ENABLED`, `INSTALLMENTS_ENABLED`.
- [ ] Finance sync: `QBO_ENABLED`, `QBO_SYNC_ENABLED`.
- [ ] Watch the first real billing run closely; have the rollback ready.

---

## Phase 6 — Public self-serve (members of the public, unauthenticated)

These expose write/money endpoints to anyone with the URL. They need the extra protections
below **before** going on — called out in the code (`join-pages.ts`, `public-enroll.ts`).

- [ ] **Edge abuse protection** — rate limiting + a CAPTCHA/Turnstile on the public POST
      endpoints (`/v1/public/join`, `/v1/public/enroll/member`, party/camp/event booking).
- [ ] **Email verification (OTP)** on the public enroll path before it creates a member +
      vaults a card (today it trusts the submitted email matching an attended trial).
- [ ] **Accept.js live keys** wired into the join/enroll page's card step (sandbox today).
- [ ] Public lead/enroll: `JOIN_PAGES_ENABLED`, `PUBLIC_ENROLL_ENABLED`, `REFERRAL_ENABLED`.
- [ ] Public bookings: `PARTY_BOOKING_ENABLED`, `PARTY_RSVP_ENABLED`,
      `EVENT_PUBLIC_BOOKING_ENABLED`, `CAMP_REGISTRATION_ENABLED`.
- [ ] Point `lvlupma.com/join<school>` at the CRM join/enroll page (website repo
      `../lvlupma-website`, kept in sync per `CLAUDE.md`).

---

## AI features (optional, no money)

- [ ] `CONCIERGE_ENABLED` (Milo), `GROK_ATA_ENABLED` (belt-test → ATA hand-off). Both are
      preview-only until flipped; neither charges.

---

## Rollback

- Any flag → `"0"` and redeploy the Worker. `AUTHORIZENET_LIVE="0"` instantly stops all
  charging regardless of other flags.
- Keep the last-known-good `wrangler` config committed so rollback is one redeploy.
- Importers and enroll are idempotent; a bad import can be corrected by re-running, not
  unwound by hand.

---

_Flag list current as of this file's commit; `grep -oE '"[A-Z_]+_ENABLED"' worker/wrangler.jsonc`
is the source of truth. Treat any `*_ENABLED` not listed here as "leave at 0 until reviewed."_
