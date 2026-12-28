# Tournaments

An event can be a tournament. Each person checks the events they compete in, and the server works out the price. Each tournament has its own rules. Everything here is off until an owner turns it on.

An event without active tournament rules works exactly as before. The black belt credit switch on an event (`events.tournament`) is a different thing and did not change.

## For staff

1. Make an event and pick the kind **Tournament**. For an event you already have, open Edit, change the kind to Tournament, and save. Nobody who is signed up is lost.
2. Open **Manage & roster**, then **Tournament events and prices**.
3. Pick a ready-made set, or copy another tournament. Then change any name, price, event, belt, or who it is for. It only changes this tournament. The form opens short: each part says what is in it, and opens when you press it.
4. Check **Use these events and prices for this tournament**, and save. This needs tournament sign-up to be on.

An owner turns tournament sign-up on or off on the same page. If it is turned off again, families are told to call the school. They never see the old event price.

A school lead, operations, or an owner sets prices. Everybody who can add people to an event can sign up a student. Somebody at the front desk is told who to ask. A Go Ninja event can never be a tournament. When a tournament is moved to a Go Ninja school, nobody can sign up online, and its page has one button to turn the prices off.

An Invitational is for every LVLUP school. Set **Visibility** to **All LVLUP schools** in the event. The page says so while the event is for one school only.

### The three ready-made sets

| | One tournament | Package of two | Events in the price | Extra events |
|---|---|---|---|---|
| **Intra-School**: Tigers & Beginners | $30 | none | Forms, Weapons | none |
| Intermediate & Advanced | $50 | none | Forms, Weapons, Sparring | none |
| Athlete Development | $60 | none | any event | none |
| Athlete Development Tigers | $60 | none | any event but Sparring | none |
| **Invitational**: Tigers & Beginners | $40 | $80 and a jersey | Forms, Weapons | none |
| Traditional | $60 | $120 and a jersey | Forms, Weapons, Sparring | Athlete Development $15 each ($30 for both dates). Everybody else $20 each ($40 for both dates), and one $5 fee that is not refundable. |
| **ATA Regional**: Tigers | $55 | none | Forms | $20 each |
| Base entry | $55 | none | Forms, Sparring | $20 each |

Creative and Xtreme each count as two events, Forms and Weapons. Six extra events at $20 and the $55 entry make the $175 on the fee sheet.

These are safe guesses where the fee sheet is not clear. Each one is a setting on the page:

- An Athlete Development student pays $60 at an Intra-School, even for one event.
- The $5 fee is added once for each sign-up, only when there is an extra event, and stays when there is a refund.
- White, Orange, and Yellow are Beginner. Camo, Green, and Purple are Intermediate. Blue and up are Advanced.
- Tigers do not spar, also when they are in Athlete Development. Tigers and Beginners have no extra events at the Invitational.
- Only the Invitational is open to other schools.
- Nobody gets the money of a Regional until staff pick LVLUP or the host. The set cannot be turned on before that.

### Who pays which price

The CRM decides, not the page. Athlete Development is what staff picked for the student on Memberships, or else the plan the family pays for today. Legacy counts as Athlete Development. The belt on file decides the level. With no belt on file, the family picks a group, and the roster says **Check the group**.

Staff may use another group or plan. That needs a reason. Nobody can enter an event that the group does not allow.

### The package

One payment and a spot on both dates. Both dates need a spot. If one is full, nothing is charged. All the money is on the first date, so it cannot be refunded twice. The second date shows **Paid with the package** only while that money is here. Before it is paid, after a refund, or in a card dispute, it says that. A change of events changes both dates.

The list for the second date has only tournaments that are still to come. Set the other tournament up first, with the same ready-made set.

If one date is canceled, by the family or by staff, a task says that it was half of a package and if the other date is still on.

- The package was paid: nothing about the money changes by itself. Staff decide.
- Nothing was paid yet: the date that is left becomes one tournament at its own price, without the free jersey. The register can take it there.

### Changes

Staff can change events, group, or jersey size, with a reason. The page shows the difference before it is saved. **Nothing is charged or refunded by itself.** Collect it at the register or refund it in Billing, then press **Mark as done**. If the difference is another one by then, the page says so and nothing is closed.

A change never gives back a fee that is not refundable. It never gives back more than what was paid, for example after a promo code. The roster shows what was paid and, when it is another number, the price now.

The price agreed at sign-up is kept with the sign-up, with the rules of that day. A later price change does not touch it. A change to that sign-up uses the old rules too. For an event that was added to the tournament later, the price of today is used for that event only.

A tournament sign-up cannot be moved to another event. Cancel it and sign up again.

### Roster

Next to each person is the state of the money: paid, not paid, refunded, returned by the bank, or in a card dispute.

Counts for each event and group, jersey sizes, filters, a printed roster, a printed list for each event (by group, belt, and age, with an empty place for the ring), and a spreadsheet. The roster prints on its side. It also fits on upright paper.

## For the website

Prices on the page are only for show. The server works out every price again when somebody pays, and refuses when the total is not the one the person saw.

### Is it a tournament?

`GET /v1/family/events` and `GET /v1/public/events/:slug` have `tournament` on the event only when it is one.

- Family: `{ "open": true, "payHost": false }`
- Public: `{ "open": true, "payHost": false, "visitors": true, "belts": [{ "key": "tigers", "name": "Tigers" }] }`

`memberPriceCents` and `nonMemberPriceCents` are the lowest price, so show "From $40". `open: false` means: say to call the school.

### Members: the price

`POST /v1/family/event-checkout/quote`, the same call as for any paid event, with one new field:

```json
{ "eventId": "...", "memberIds": ["A", "B"],
  "entries": {
    "A": { "group": "traditional", "events": ["forms", "sparring", "combat"], "package": true, "jerseySize": "Youth L" },
    "B": { "group": "tigers_beginners", "events": ["forms"] } } }
```

Send no `entries` the first time. The answer has the form for each student:

```json
{ "quote": null, "bankQuote": null,
  "tournament": { "people": [ {
    "memberId": "A", "name": "Riley Sample",
    "who": "member", "whoName": "Other LVLUP students", "level": "intermediate", "levelName": "Intermediate", "beltName": "Camo",
    "suggested": "traditional", "unsure": false,
    "groups": [ { "key": "traditional", "name": "Traditional", "levels": ["intermediate", "advanced"], "included": ["forms", "weapons", "sparring"], "extras": ["combat", "creative_forms"], "oneCents": 6000, "packageCents": 12000 } ],
    "events": [ { "key": "forms", "name": "Traditional Forms" } ],
    "extraCents": 2000, "extraPackageCents": 4000,
    "fee": { "name": "Processing fee", "cents": 500, "when": "extras", "per": "sign_up", "keep": true },
    "package": { "name": "2-Invitational Package", "jersey": true, "sizes": ["Youth S"], "otherDate": { "name": "Spring Invitational", "startsOn": "2027-04-10" } },
    "payHost": false } ] } }
```

- Show only `groups` of that student. Pick `suggested` first. When it is `null`, ask.
- Show a checkbox for each key in `included` (in the price) and `extras` (plus `extraCents`, or `extraPackageCents` with the package).
- `package` is `null` when there is none to sell.
- `quote` stays `null` until every student has at least one event.

Ask for the quote again after each change. Then `quote` is there, as for any event, with two additions:

- `quote.people[].entry`: `{ groupName, eventNames, package, jerseySize, lines: [{ "label": "Extra event: Combat Weapons", "cents": 2000 }], totalCents, keepCents, paidTo }`. Show each line.
- `quote.secondDate`: the other tournament, or nothing.

`feeCents` is today's card fee. `bankQuote` is the price with a bank account.

### Members: paying

`POST /v1/family/event-checkout/pay` with the same `entries`, and `key`, `expectedTotalCents`, and `methodId` or `opaqueData` as today. Use the same `key` again after a lost answer, and `GET /v1/family/event-checkout/:key` to ask what happened. `receipt.people[].entry` and `receipt.secondDate` say what was bought.

When `payHost` is true, `quote.totalCents` is 0 and the price is in `entry.totalCents`. Say that the family pays the host. Send `pay` with `expectedTotalCents: 0`, no card, and `expectedHostCents`: the sum of `entry.totalCents` the family saw. Without it, or with another number, the answer is `total_changed` and nothing is booked.

A full tournament has `full: true`. Join the waitlist as today, with `POST /v1/family/event-registrations` and `waitlist: true`. It is free, and they pick events when they get a spot.

### Members: after signing up

An event in `GET /v1/family/reservations` has `tournament` when it is a tournament sign-up:

```json
{ "groupName": "Traditional", "eventNames": ["Traditional Forms"], "jerseySize": "Youth L", "payHost": false,
  "package": true, "paidWithPackage": true,
  "otherDate": { "name": "Fall Invitational", "startsOn": "2026-11-07", "canceled": false },
  "totalCents": null, "keepCents": 500 }
```

`totalCents` is `null` on the second date, and for a login that may not see money. `keepCents` is the part that is not refundable. Say it, and say that the other date stays, before a family cancels one date.

### Visitors

`POST /v1/public/events/:slug/pay-quote` with `{ "rank": "red" }` answers with `tournament`, one person as above. Add `entry` for the price.

`POST /v1/public/events/:slug/pay` needs `child` (who competes), `birthDate` (`YYYY-MM-DD`), `school`, `rank`, and `entry`, with the fields of today. A visitor always has the visiting price. The CRM's own event page does all of this now.

### Answers to show as they are

Each one says that nothing was booked or charged.

| Code | Meaning |
|---|---|
| `pick_events` | No events were checked, or the page is an old one. |
| `wrong_group`, `wrong_event` | Not for this student. |
| `pick_size` | The package needs a jersey size. |
| `no_package` | No package for this group, or not on sale. |
| `no_group` | No group fits this student. |
| `total_changed` | The price is different now. The answer has the new `quote`. |
| `event_full` | No spot here, or on the second date of a package. |
| `call_school` | Not on sale online. |
| `sign_in` | Only for LVLUP students. |
| `pick_rank`, `bad_birth_date` | A visitor left it out. |

## For staff pages

| Call | What it does |
|---|---|
| `GET /v1/tournaments` | Is sign-up on, and which events are tournaments. |
| `POST /v1/tournaments/switch` `{ on }` | Owners only. |
| `GET /v1/events/:id/tournament` | The rules, the ready-made sets, tournaments to copy, and the ones that can be the second date, with `preset` and `isSet`. |
| `PUT /v1/events/:id/tournament` `{ version, active, rules, partnerEventId }` | Saves. `stale` when somebody else saved first. |
| `POST /v1/events/:id/tournament/quote` | What one person may enter, and the price. Writes nothing. |
| `POST /v1/events/:id/tournament/sign-up` | Signs up a student or a visitor. Charges nothing. |
| `GET /v1/events/:id/tournament/roster` | People and counts. |
| `POST /v1/events/:id/tournament/entries/:signUp` `{ entry, reason, preview }` | A change, or a look at the difference. |
| `POST /v1/events/:id/tournament/entries/:signUp/handled` `{ owedCents }` | The difference was collected or given back. `stale` when it is not that amount any more. |

## Where it lives

- `crm/src/tournament-rules.ts`: the rules as data, the three sets, and `priceEntry`, the one place a price is worked out.
- `crm/src/tournament-entries.ts`: who a student is, what they agreed to, and the second date.
- `crm/src/tournament-money.ts`: what was paid, what a change makes them owe, and what happens when one date of a package is canceled.
- `crm/src/tournament-staff.ts`: the staff calls.
- `crm/ui/tournament-desk.js`: the staff page. `crm/ui/event-pay.js`: the public page.
- `crm/migrations/267_tournaments.sql`, and `undo/267_tournaments.sql`, which refuses when somebody is signed up.
- `tournament_settings`, `tournament_rules`, `tournament_entries`, `tournament_entry_changes`, and `second_event_id` and `second_seats` on `event_orders`.

Money, the card fee, receipts, spots, the waitlist, and double presses all use today's event checkout. No new Worker variable is needed. `EVENT_REGISTRATION_ENABLED`, `EVENT_PUBLIC_BOOKING_ENABLED`, and the school's **Take payment online for events** work as before.
