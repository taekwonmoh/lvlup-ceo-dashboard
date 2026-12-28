# LVLUP CRM and member platform (phase 0)

Design only. Nothing in this folder is deployed, and nothing here is applied to Firebase, Supabase, GymDesk, or Authorize.net.

Mike Moh wants to replace GymDesk with a CRM and member platform that the staff dashboard (`staff.lvlupma.com`, this repo), the members area of [lvlupma.com](https://github.com/taekwonmoh/lvlupma-website), and future iPhone and Android apps all share. Six Authorize.net merchant accounts cover the six schools: Waunakee, East Madison, Verona, DeForest, Go Ninja Waunakee, and Go Ninja Verona. GymDesk already stores cards as Authorize.net CIM profiles and runs the billing schedule itself. There are no Authorize.net ARB subscriptions. The new system can charge those profiles, and it has to own the schedule.

## Read this first

| Doc | What it is |
|---|---|
| [CURRENT-STATE.md](CURRENT-STATE.md) | Every way the dashboard and the website touch GymDesk today, plus the backends they already use. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | The target platform: stack, auth, API, mobile, security, and the phased roadmap. |
| [DATA-MODEL.md](DATA-MODEL.md) | Schools, families, members, ranks, attendance, billing objects. |
| [BILLING.md](BILLING.md) | The billing engine: schedules, proration, holds, retries, receipts, refunds, webhooks. |
| [REGISTRATION-ELIGIBILITY.md](REGISTRATION-ELIGIBILITY.md) | Past-due and no-card blocks on class and event registration, and the staff override. |
| [MIGRATION.md](MIGRATION.md) | How to leave GymDesk without double-billing. |
| [schema/001_init.sql](schema/001_init.sql) | Draft Postgres schema. Not applied anywhere. |
| [api/openapi.yaml](api/openapi.yaml) | Draft HTTP contract for the dashboard, the website, and the apps. |
| [MEMBERS-API.md](MEMBERS-API.md) | Endpoints the lvlupma.com members area will call, including promo codes on a booking. |
| [MEMBER-PHOTOS.md](MEMBER-PHOTOS.md) | Household avatars, gallery photos, moderation, and the digital scrapbook. |
| [STAFF-OPS.md](STAFF-OPS.md) | How task sheets and the staff scheduler work today, and how they move into this model without a cutover. |
| [STAFF-PRODUCTIVITY.md](STAFF-PRODUCTIVITY.md) | "I have time" recommender and the weekly points score. Preview only. The flag stays off. |
| [`crm/`](../../crm/) | The runnable backbone: migrations, API, fixtures, and tests. |
| [platform-runbook.md](platform-runbook.md) | Local run, the provisioning steps Mike must approve, and the cutover checklist. |
| [ROADMAP.md](ROADMAP.md) | What is in Phase 1 (this code) and what waits for Phase 2. |
| [RANK-JOURNEY.md](RANK-JOURNEY.md) | Belt ladder from the catalog, and career rows that still need sign-off. |
| [rank-refresh.md](rank-refresh.md) | GymDesk ranks, black belt midterms, and Legacy progress. Dry-run by default. Flag stays off. |
| [registrations-cutover.md](registrations-cutover.md) | Dec 24 class bookings and event registrations. Dry-run importer. No charges and no messages. |
| [WEBSITE-EMBEDS.md](WEBSITE-EMBEDS.md) | Guest trial and Go Ninja party contracts. |
| [WEBSITE-HANDOFF.md](WEBSITE-HANDOFF.md) | Public pages for the GymDesk links the website switch still leaves behind. Flags stay off. |
| [GEOFENCE-CHECKIN.md](GEOFENCE-CHECKIN.md) | Opt-in geofence check-in and one-scan family check-in. |
| [QUICKBOOKS.md](QUICKBOOKS.md) | Three-company mapping and the offline export. |
| [FAMILY-AND-EVENTS.md](FAMILY-AND-EVENTS.md) | Family switcher, ledger, events, and dry-run messages. |
| [PROFILES.md](PROFILES.md) | Staff and parent profile edits, households, and the dry-run audit. Flags stay off. |
| [EVENT-LINKS.md](EVENT-LINKS.md) | Shareable event URLs, the public booking page, and the January 1 booking cutover. |
| [PARTIES.md](PARTIES.md) | Birthday party guest RSVPs, the private host list, and the GymDesk handoff. Dry-run only. |
| [TOURNAMENTS.md](TOURNAMENTS.md) | Tournament events, prices, the two-date package, the roster, and the API the website uses. Off until an owner turns it on. |
| [AUTOMATIONS-AND-MESSAGING.md](AUTOMATIONS-AND-MESSAGING.md) | Canonical journey automations and two-way family messaging. Dry-run only. |
| [OUTBOUND.md](OUTBOUND.md) | Resend and Twilio for receipts, the one 3-day retry notice, class and trial confirmations, and staff codes. Flags stay off until 31 Dec 2026. |
| [ROLLOVER-CREDITS-REFERRALS.md](ROLLOVER-CREDITS-REFERRALS.md) | Prepaid rollover, tuition credits, and the referral reward. Drafts only. |
| [GYMDESK-PARITY.md](GYMDESK-PARITY.md) | Gus’s GymDesk inventory as a built / planned checklist. Unverified items stay marked. |
| [GYMDESK-UPDATES-WAVE1.md](GYMDESK-UPDATES-WAVE1.md) | Wave 1 profiles, tags, and forms. Dry-run only. |
| [GYMDESK-UPDATES-WAVE2.md](GYMDESK-UPDATES-WAVE2.md) | Wave 2 schedule, billing preview, and templates. Dry-run only. |
| [CLASS-SCHEDULER.md](CLASS-SCHEDULER.md) | GymDesk class-schedule research, the gap against this CRM, and the sandbox scheduler. |
| [CLASS-LIMITS.md](CLASS-LIMITS.md) | How many classes a week each membership gives, which classes are only for ADP, Legacy, Tiger Leaders, or the Competition Team, how open seats go to the waitlist, and the switch for each LVLUP school. |
| [FINANCIALS.md](FINANCIALS.md) | Spark-style Financials screen: metric definitions, LVLUP additions, and the open questions. |
| [PORTAL-PREVIEW.md](PORTAL-PREVIEW.md) | How to open the member portal and the staff front-desk preview. |
| [WAIVERS.md](WAIVERS.md) | Waiver templates, attachment rules, and signing. Binding records stay behind `WAIVER_BINDING_ENABLED`, which defaults off. |
| [BOT-ACCESS.md](BOT-ACCESS.md) | Scoped bot credentials, newsletters, participant email, and selected session copy. Switches stay off. |
| [PARTY-CONCIERGE.md](PARTY-CONCIERGE.md) | How Kiki processes a newly paid birthday party. The switch stays off. |
| [FAMILY-ACCOUNTS.md](FAMILY-ACCOUNTS.md) | Added sign-ins, message choices, the calendar link, and joining family accounts. Three switches, all off. |
| [FAMILY-GROUPS.md](FAMILY-GROUPS.md) | The page that finds one family on separate accounts and groups them. The switch stays off. |
| [FIRST-CLASS-FOLLOWUPS.md](FIRST-CLASS-FOLLOWUPS.md) | Follow-ups after a person reports a first-class outcome. The switch stays off. |
| [NEWSLETTER-STUDIO.md](NEWSLETTER-STUDIO.md) | Visual newsletters with images in the body. The `newsletter_studio` switch starts off. |

## Decision in one paragraph

Put the new system of record in a **new** Supabase Postgres project. Do not put it in Supabase project `xxyndswrierztzdbjvrd` (that database is a separate training app, and it is production). Expose one Cloudflare Worker API. Keep Firebase Auth for the first releases so staff Google sign-in and parent email-link sign-in keep working. Charge existing CIM profiles from a billing worker that knows which school’s merchant account to use. Store profile ids, never card numbers. Ship the member apps with Expo (React Native) against the same API.

## Open questions for Mike

These block a build. They do not block this design.

1. **GymDesk exports.** Which of these can we download, per school, without member lists landing in git: members (id, status, joined, rank, plan, family), guardians and emails, attendance, payment history (dates and amounts, not cards), leads, the class schedule, and prepaid balances? The website already expects a Members CSV (`First Name`, `Last Name`, `Joined`, `Status`) and a check-ins export.
2. **Authorize.net, six accounts.** Waunakee, East Madison, Verona, DeForest, Go Ninja Waunakee (`goninja_waunakee`), and Go Ninja Verona (`goninja_verona`) (`MERCHANT_ROUTES`). Each school bills on its own account. DeForest does not bill on Waunakee. A read-only CIM check found that a GymDesk member id is often not the merchant customer id, so the payment link is the crosswalk in [BILLING.md](BILLING.md): the exact customer profile id and payment profile id inside that merchant. There is no cross-merchant link, and the CRM does not store or show a card number or a last four. Still open: who can create a **sandbox** API login, transaction key, and signature key for each confirmed merchant. Production keys stay out of git and out of this repo.
3. **Billing cadence.** Updated 2026-12-10. Imported memberships keep the GymDesk frequency on the membership (weekly, every 2 weeks, every 4 weeks, monthly, every 6 months, yearly). The plan-name rule (Mini-Tigers and grandfathered plans monthly, every other new plan every 4 weeks) is only the default for a plan created in the CRM with no interval of its own. An import schedules the first draft from the scheduled last-paid date, then keeps GymDesk's next payment date when that date is already on or after the cutover and the stepped date would be earlier. The join date is not that anchor.
4. **DeForest merchant.** DeForest drafts on its own Authorize.net account. The dashboard’s gross-versus-split warning is still open: MyStudio collections and the MPK split are not in the GymDesk snapshot.
5. **Go Ninja merchant.** Each Go Ninja school has its own Authorize.net account: Go Ninja Waunakee drafts on `goninja_waunakee` and Go Ninja Verona drafts on `goninja_verona`, not on Waunakee or Verona and not on a shared Go Ninja account. The brand on reports stays Go Ninja. After-school tuition is weekly. Cards and bank accounts both draft on Tuesday. That weekday is `merchant_draft_weekdays` for the merchant, not a hardcoded bank day. With no row, the membership date is kept. Parties and camps are still not in the members-app roster.
6. **Hold fee and notice.** The public hold form stores a request only. A $15 monthly hold fee is a draft and is not charged. Notice is 30 calendar days from the written request, and days already on hold do not count. The CRM schedule uses that reading and can switch the clock to the approval date, or add prior hold days, without a code change (`HOLD_CANCEL_NOTICE_ANCHOR`, `HOLD_CANCEL_HOLD_DAYS_EXTEND`). The prorated final charge stays off. Still open: the fee amount, per student or per family, the proration denominator, whether a paid hold fee is credited against notice-period tuition, whether the 30 days should start at approval instead of the request, and the effective date. Nothing should start charging until Mike signs that policy. The form keeps writing Firebase until `HOLD_CANCEL_CRM_ENABLED` is turned on.
7. **Failed drafts.** After how many retries should a student keep training, and when should the membership pause? Suggested default is in [BILLING.md](BILLING.md) and is not a decision.
8. **Family across schools.** A family with a child in Waunakee and a child in Verona must be charged on two merchant accounts. Confirm that is acceptable, and whether a second guardian (not the GymDesk receipt email) should be able to sign in on day one.
9. **ATA.** Rank checks on the dashboard say “GymDesk vs ATA”, and applications include “Register in ATA”. ATA EZSignup stays untouched. Should belt testing registration remain there, with this platform only recording the result?
10. **What we retire last.** Member class booking, prepaid shop links, and the front-desk POS habit all live in GymDesk today. Which of those must work in the new system before the first school stops drafting in GymDesk?
11. **Task sheets.** Decided for the first screen: Daily, Weekly, Monthly, and Cycle. Sign-off and did-not-work wait. Proof types (note, count, photo, automatic) are still open.
12. **Seat versus clock id.** A task seat (`ash`, `sueK`) is not always the clock id (`tc_ash`). Is there a table that pairs them, or should staff confirm each pair during import?
13. **Hours.** Decided. Pay hours are clock-in and clock-out. Scheduled shifts are shown only for comparison.
14. **Promo stacking.** The engine allows a code to be marked stackable. Should a percent code and a fixed code on the same clinic be allowed in practice, or should the first codes you create all be non-stacking?
15. **Curriculum.** Decided. One cycle calendar feeds Home and the curriculum view. A program and a rank pick the level. Videos are grouped by that cycle’s theme.

## Hard rules for every later phase

- No card numbers, CVV, or magnetic data in Postgres, Firebase, logs, or git.
- No live charge, even for a dollar, until a school is explicitly cut over. Sandbox and recorded mocks until then.
- No member PII or ATA numbers committed to this repo. Imports run from files that stay outside git.
- Dashboard behavior does not change in the phase 0 pull request.
- Supabase project `xxyndswrierztzdbjvrd` is not migrated, altered, or used as the CRM.
