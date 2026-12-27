# Website handoff for the remaining GymDesk links

lvlupma-website pull request 96 and goninja-website pull request 5 switch trials, enrollment, camps, and party booking when their site flag is `crm`. The items below stay on GymDesk in those pull requests. This CRM now has a public (or staff) endpoint and a preview page for each one.

Every flag below is `0` in `crm/worker/wrangler.jsonc` and in the production example. Leave them off. A follow-up pull request on the website repos does the wiring. Do not point production at these routes until the matching flag is turned on for a sandbox check. Nothing here writes GymDesk, Firebase, or Supabase project `xxyndswrierztzdbjvrd`. Shop and prepaid checkout can reach only the Authorize.net sandbox (`https://apitest.authorize.net`), and only when `PUBLIC_SHOP_ENABLED=1`.

Preview pages live at `https://staff.lvlupma.com/crm/preview/`. lvlupma.com proxies public reads and posts through `/api/crm-public`. goninja.net proxies through `/api/crm`. The finance snapshot is a staff route on the CRM itself.

## How a follow-up should switch a link

1. Keep the website default on GymDesk (`LVLUP_BACKEND` unset, Go Ninja `PROVIDER` stays `gymdesk`).
2. When that site flag is `crm`, replace the GymDesk URL with the page in this table.
3. Turn on the CRM flag only for the sandbox worker, after a test post that does not use a live card.

| Item | Flag | Website change |
|---|---|---|
| Public class schedule | `PUBLIC_SCHEDULE_ENABLED` | Replace `https://lvlupwaunakee.gymdesk.com/schedule`, `https://lvlupeastmadison.gymdesk.com/schedule`, `https://lvlupverona.gymdesk.com/schedule`, and `https://lvlupdeforest.gymdesk.com/schedule` (including the welcome-packet schedule URL) with `https://staff.lvlupma.com/crm/preview/schedule.html?school=waunakee` (schools `eastmad`, `verona`, `deforest`). API: `GET /api/crm-public/v1/public/schedule?school={school}` |
| Shop | `PUBLIC_SHOP_ENABLED` | Replace `https://{school}.gymdesk.com/shop` and `https://{school}.gymdesk.com/product/{slug}/{id}` with `https://staff.lvlupma.com/crm/preview/shop.html?school={school}&product={slug}`. API: `GET /api/crm-public/v1/public/shop?school={school}` and `POST /api/crm-public/v1/public/shop/checkout` |
| Prepaid passes | `PUBLIC_SHOP_ENABLED` | Replace each product URL in the table below with `https://staff.lvlupma.com/crm/preview/prepaid.html?school={school}&product={productId}`. API: GET /api/crm-public/v1/public/prepaid?school={school} and POST /api/crm-public/v1/public/prepaid/checkout |
| Members-page party widgets | `PUBLIC_PARTY_WIDGET_ENABLED` | On `members.html`, replace gym `D8gKq` with `https://staff.lvlupma.com/crm/preview/party-widget.html?gym=D8gKq` and gym `leQdd` with `https://staff.lvlupma.com/crm/preview/party-widget.html?gym=leQdd`. API: GET /api/crm-public/v1/public/party-widgets?gym=D8gKq and the same path with `gym=leQdd`. |
| Session event links (`s=`) | `PUBLIC_SESSION_LINKS_ENABLED` | Replace each `/book?…&s=` URL below with `https://lvlupma.com/events/{slug}?school={school}`. Resolve first with `GET /api/crm-public/v1/public/sessions/{sessionId}` |
| Member contact form | `PUBLIC_CONTACT_ENABLED` | Replace `https://app.gymdesk.com/contact/form` in `members-curriculum.js` with `https://staff.lvlupma.com/crm/preview/contact.html?school={school}`. API: `POST /api/crm-public/v1/public/contact` |
| Roster import and Zapier | `ROSTER_FEED_ENABLED` | Point `/api/roster-import`, the roster upsert, `roster-sync-worker`, `sync-roster.py`, and the instructor Zapier zap at `POST /api/crm/v1/integrations/roster-feed` with header `x-roster-feed-token`. The token is a Worker secret (`ROSTER_FEED_TOKEN`), not a browser value. Status page: `https://staff.lvlupma.com/crm/preview/roster-feed.html` |
| Finance snapshot | `FINANCE_SNAPSHOT_ENABLED` | The dashboard GymDesk page and Annual Tracker should read `GET /v1/finance/snapshot?month=YYYY-MM` with a finance staff token instead of `finance/gymdesk` and `finance/plannerBaseline`. Preview: `https://staff.lvlupma.com/crm/preview/finance-snapshot.html`. lvlupma.com does not render this node. |
| Go Ninja member login | `GONINJA_MEMBER_LOGIN_ENABLED` | Add a Member Login link (the site has none today; sign-in is inside the GymDesk widget) to `https://staff.lvlupma.com/crm/preview/goninja-login.html?school=goninjaW` or `goninjaV`. API: `POST /api/crm/v1/public/goninja/login/otp` and `POST /api/crm/v1/public/goninja/login/session` |
| Go Ninja printed schedules | `PUBLIC_PRINT_SCHEDULE_ENABLED` | Replace `https://goninjawaunakee.gymdesk.com/schedule` and `https://goninjaverona.gymdesk.com/schedule` when a page prints the class list. Page: `https://staff.lvlupma.com/crm/preview/schedule-print.html?school=goninjaW` (or `goninjaV`). API: `GET /api/crm/v1/public/schedule/print?school={school}` |
| Party playbook roster line | `PARTY_PLAYBOOK_ROSTER_ENABLED` | In `party.html`, change “Pull up Party Roster on Gymdesk.” to “Open the party roster.” linking to `https://staff.lvlupma.com/crm/preview/party-playbook.html?school=goninjaW` (or `goninjaV`). API: `GET /api/crm/v1/public/party-playbook/roster?school={school}` |

Schools are `waunakee`, `eastmad`, `verona`, `deforest`, `goninjaW`, `goninjaV`. East Madison stays `eastmad`. The East Madison line on these pages is `Madison, WI 53718`.

Hours on the schedule pages: Mon–Thu 2:00–8:30 PM at every school, Fri 3:00–7:30 PM at Waunakee only, Sat 9:00 AM–1:00 PM at every school except DeForest, closed Sunday.

## Prepaid product URLs to retire

2027 tuition on this catalog includes all belt tests. There is no separate belt-test fee. Checkout ignores a price sent by the browser and uses the catalog amount.

| Product | GymDesk URL today | CRM page |
|---|---|---|
| 148936 Waunakee Standard | `https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148936` | `prepaid.html?school=waunakee&product=148936` |
| 148937 Waunakee Athlete Development | `https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148937` | `prepaid.html?school=waunakee&product=148937` |
| 148939 Waunakee Legacy | `https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-legacy/148939` | `prepaid.html?school=waunakee&product=148939` |
| 148940 Waunakee Tiger Leaders | `https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-tiger-leaders/148940` | `prepaid.html?school=waunakee&product=148940` |
| 148941 Waunakee Mini-Tigers | `https://lvlupwaunakee.gymdesk.com/product/holiday-prepaid-12-months-mini-tigers/148941` | `prepaid.html?school=waunakee&product=148941` |
| 149477 Waunakee Standard, 18% | `https://lvlupwaunakee.gymdesk.com/product/x/149477` | `prepaid.html?school=waunakee&product=149477` |
| 149478 Waunakee Athlete Development, 18% | `https://lvlupwaunakee.gymdesk.com/product/x/149478` | `prepaid.html?school=waunakee&product=149478` |
| 149479 Waunakee Legacy, 18% | `https://lvlupwaunakee.gymdesk.com/product/x/149479` | `prepaid.html?school=waunakee&product=149479` |
| 148942 Verona Standard | `https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148942` | `prepaid.html?school=verona&product=148942` |
| 148943 Verona Athlete Development | `https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148943` | `prepaid.html?school=verona&product=148943` |
| 148944 Verona Tiger Leaders | `https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-tiger-leaders/148944` | `prepaid.html?school=verona&product=148944` |
| 148945 Verona Mini-Tigers | `https://lvlupverona.gymdesk.com/product/holiday-prepaid-12-months-mini-tigers/148945` | `prepaid.html?school=verona&product=148945` |
| 149474 Verona Standard, 18% | `https://lvlupverona.gymdesk.com/product/x/149474` | `prepaid.html?school=verona&product=149474` |
| 149476 Verona Athlete Development, 18% | `https://lvlupverona.gymdesk.com/product/x/149476` | `prepaid.html?school=verona&product=149476` |
| 148946 East Madison Standard | `https://lvlupeastmadison.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148946` | `prepaid.html?school=eastmad&product=148946` |
| 148947 East Madison Athlete Development | `https://lvlupeastmadison.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148947` | `prepaid.html?school=eastmad&product=148947` |
| 148948 East Madison Mini-Tigers | `https://lvlupeastmadison.gymdesk.com/product/holiday-prepaid-12-months-mini-tigers/148948` | `prepaid.html?school=eastmad&product=148948` |
| 148949 DeForest Standard | `https://lvlupdeforest.gymdesk.com/product/holiday-prepaid-12-months-standard-membership/148949` | `prepaid.html?school=deforest&product=148949` |
| 148950 DeForest Athlete Development | `https://lvlupdeforest.gymdesk.com/product/holiday-prepaid-12-months-athlete-development-program-adp/148950` | `prepaid.html?school=deforest&product=148950` |

Sold-out and hidden passes stay in the catalog and refuse checkout. The browser cannot set the price.

Checkout body (shop or prepaid): `{ school, slug or productId, email, opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue } }`. No card number. While the flag is off the response is `{ disabled: true, charged: false, persisted: false }`.

## Session ids in members-events.js

| Session | Today | CRM path |
|---|---|---|
| 1721243 | `https://lvlupwaunakee.gymdesk.com/book?date=2026-11-14&s=1721243&schedule=35063` | `/events/lvlup-invitational-november-2026?school=waunakee` |
| 1721601 | `https://lvlupwaunakee.gymdesk.com/book?date=2026-11-14&s=1721601&schedule=35063` | `/events/lvlup-invitational-bundle-2026?school=waunakee` |
| 1721319 | `https://lvlupeastmadison.gymdesk.com/book?date=2026-11-14&s=1721319&schedule=27821` | `/events/lvlup-invitational-november-2026?school=eastmad` |
| 1721593 | `https://lvlupeastmadison.gymdesk.com/book?date=2026-11-14&s=1721593&schedule=27821` | `/events/lvlup-invitational-bundle-2026?school=eastmad` |
| 1721292 | `https://lvlupverona.gymdesk.com/book?date=2026-11-14&s=1721292&schedule=27822` | `/events/lvlup-invitational-november-2026?school=verona` |
| 1721585 | `https://lvlupverona.gymdesk.com/book?date=2026-11-14&s=1721585&schedule=27822` | `/events/lvlup-invitational-bundle-2026?school=verona` |

## Party widgets

| Gym | School | Price | Page |
|---|---|---|---|
| D8gKq | Go Ninja Waunakee | $299 | `party-widget.html?gym=D8gKq` |
| leQdd | Go Ninja Verona | $279 | `party-widget.html?gym=leQdd` |

## Roster feed

`POST /v1/integrations/roster-feed` accepts `{ school, rows: [{ firstName, lastName, joined, status }] }` or a `csv` string with columns `First Name`, `Last Name`, `Joined`, `Status`. A phone column or a card column is rejected. The response is a count and a batch id, not the names. While `ROSTER_FEED_ENABLED` is off, a valid token still writes nothing.

## Finance snapshot

`GET /v1/finance/snapshot?month=YYYY-MM` requires a finance staff token. While the flag is off every amount is null. The table `website_finance_snapshot` starts empty. It is not a copy of `finance/gymdesk`.

## API lines

```
GET /api/crm-public/v1/public/schedule?school={school}
GET /api/crm-public/v1/public/shop?school={school}
GET /api/crm-public/v1/public/prepaid?school={school} and POST /api/crm-public/v1/public/prepaid/checkout
GET /api/crm-public/v1/public/party-widgets?gym=D8gKq
GET /api/crm-public/v1/public/sessions/{sessionId}
POST /api/crm-public/v1/public/contact
POST /api/crm/v1/integrations/roster-feed with header x-roster-feed-token
GET /v1/finance/snapshot?month=YYYY-MM
POST /api/crm/v1/public/goninja/login/otp and POST /api/crm/v1/public/goninja/login/session
GET /api/crm/v1/public/schedule/print?school={school}
GET /api/crm/v1/public/party-playbook/roster?school={school}
```

## Membership checkout

`POST /v1/public/enroll/quote` prices a website plan from the catalog. The browser cannot send the amount. One coupon code may come off that price. The $100 same-day intro credit is on at all four LVLUP schools, including East Madison. The quote shows the verified credit in the amount due. If the credit cannot be verified online, the quote says the school will confirm it and does not subtract it. A sign-in that belongs to another family gets the public price, not an error.

Online enrollment shows and records the selected school's membership waiver through `loadWaiverText(pool, school)`. Pull request 423 has not landed on main. Release it first, including migration 240, so each school can publish its own wording. A school with no wording of its own still uses the shared wording. Checkout rejects sample wording and rejects a signature whose version is not that school's current version. The signature is stored in `waiver_signed_records` with the school version, signed text, signer, guardian, and relationship.

`POST /v1/public/enroll/checkout` accepts an Accept.js token only. The switch is `crm_feature_flags.public_enroll_checkout`, default off.

While the switch is off, `accept-config`, `quote`, `waiver`, and `checkout` all give the same answer, `200` with `{ enabled: false, checkoutEnabled: false, disabled: true, persisted: false, charged: false, message }`. They read nothing but the switch, write nothing, and do not call Authorize.net. `GET /v1/public/enroll/plans` is not part of this and stays as it was.

When the switch is on:

- Only `waunakee`, `eastmad`, `verona`, and `deforest` enroll here. A Go Ninja school or any other id is refused.
- The school must have its `merchant_accounts` row with `tuition_billing_on` true and `billing_paused` false, and the account's sandbox or live setting must match the Worker. Charging still needs `BILLING_CHARGES_ENABLED`.
- The school's "Most to charge in one day" limit (`billing_day_cap_cents`) holds an online enrollment back. What the morning run took that day and the other online enrollments of that day count. Staff get a note when a family was stopped by it.
- The checkout must send `displayedListCents`, the list price the page showed. A missing or different price answers `409 price_changed` and nothing is charged.
- Tries are counted in the database (`public_rate_events`), with no Worker setting: a visitor 6 an hour and 12 a day, an email 5 an hour and 8 a day, a school 10 an hour. At 30 tries in one day a school closes itself until the next day, and after 5 declined or refused cards in an hour paying pauses there. Staff get a note for both. Price checks, coupon guesses (8 an hour for a visitor), and page loads have their own counts. The numbers are `ENROLL_LIMITS` in `crm/src/public-enroll-checkout.ts`. The website passes the visitor on in `x-lvlup-visitor`.
- The one-time token is charged first. The card is kept only after approval, from that same payment. A declined or refused card is never stored. If keeping the card fails, the enrollment still stands and staff get a note to ask the family for a card before the next bill.
- A known email that is not signed in, a sign-in that belongs to another family, a student who already trains there, and a payment for that student that is still open all get one answer: `409 enroll_not_online`, the same words each time.
- A payment with no clear answer, a payment that was taken but not saved, and a payment that is still being taken when the Worker stops are notes on Payments to look at for that school. The note is written before the card is touched and stays until a person closes it. Staff answer it there: "It was paid: finish enrollment" saves the enrollment with the payment already taken, and "Not paid, or given back" lets the family start again. Neither calls Authorize.net. `POST /v1/billing/online-enrollments/:taskId/finish`.
- A paid enrollment is written to the payments ledger, tied to that membership and the day it paid for, and the family gets the receipt a one-time purchase gets, through the existing receipt switches. Staff get a note that a family enrolled. No other message is sent to the family.
- The first bill of the schedule is one period after the payment.

An existing family signs in through the member portal. The student is added to that verified family. The default card stays unless the family chooses to replace it. The family discount is 30% at Waunakee and 50% at Verona, East Madison, and DeForest, starting with the third paying member. A coupon use is reserved before the charge.

The public plan list is still only plans marked On the website. Do not change a plan row that current members already pay. Publish a new website row when the public price must differ from the current member price.

Release order, later and only with owner approval:

1. Land pull request 423, apply `240_school_waiver_wording.sql`, and deploy that Worker.
2. Apply `233_public_enroll_checkout.sql`. Leave `public_enroll_checkout` off.
3. Deploy this Worker. Do not add a Worker variable for checkout.
4. In the plan catalog, for each school, publish website rows and leave existing member contracts on their current rows:
   - Waunakee Flex $224.00 every 4 weeks, Committed $1,310.40 for 6 months, All-In $2,299 yearly.
   - Verona Flex $209.00 every 4 weeks, Committed $1,222.65 for 6 months, All-In $2,099 yearly.
   - East Madison Flex $199.00 every 4 weeks, Committed $1,164.15 for 6 months, All-In $1,999 yearly.
   - DeForest Flex $199.00 every 4 weeks, Committed $1,164.15 for 6 months, All-In $1,999 yearly.
   Mini Tigers stays $119 where it is offered. Yearly All-In rows do not exist yet and must be created. Do not rewrite existing memberships.
5. Publish each school's membership waiver wording.
6. After the owner approves, turn on `crm_feature_flags.public_enroll_checkout`.

## What stays off

Contact, roster, checkout, login, printed classes, the party-roster line, and the public class grid all return `disabled: true` until their own flag is `1`. Go Ninja login accepts only an `@example.test` sandbox mailbox and does not send mail. A connection string that names a denied live project is refused before a write.
