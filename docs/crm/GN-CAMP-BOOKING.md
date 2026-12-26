# Booking Go Ninja camps, no-school days, and Parent Night Out

Families book and pay on goninja.net. Staff book for a caller, move a child, and see what is owed back. Everything is **off** until an owner turns it on, for each program at each location. This page is the agreement between the server and the pages.

Code: `crm/src/gn-orders.ts` (money), `gn-book.ts` (website), `gn-booking-staff.ts` and `gn-places.ts` (staff), `gn-answers.ts` (allergies, pickup people, the waiver), `gn-prices.ts` (prices and switches), migration `224_gn_booking.sql`.

## The rules

| Rule | How it works |
|---|---|
| Three programs | `summer_week` Summer Camp, `no_school_day` No School Day Camp, `parent_night_out` Parent Night Out |
| Two locations | `goninjaW` Waunakee, `goninjaV` Verona. One payment is for **one** location, because each has its own bank account |
| Several weeks, several children | One payment. All or nothing: when one week is full, nothing is booked and nothing is charged |
| Spots | A spot is taken by a child on the list, or by a payment that is being checked. The website, the staff page, and the GymDesk lists all use the same number |
| Price | The server decides, on the calendar day in Wisconsin. The page sends the total it showed. If that is not today's total, nothing is charged and the new one comes back |
| Summer Camp | Waunakee $299, and $319 for camps that start on or after Aug 1. Verona $289 |
| Early price, Summer Camp only | 10% off through Dec 31, 2026. 5% off through Feb 28, 2027. Full from Mar 1. It changes at midnight Central |
| No School Day Camp | $70. $35 for a child in After School |
| Parent Night Out | $35 |
| Card fee | Added as for parties. No sales tax |
| Money back | All of it, card fee too, when the child is taken off **14 or more days** before the first day (Central calendar days, 14 counts). After that no money back, and the family can move to another date of the same program. Staff press the refund. It never happens by itself |
| An answer nobody knows | The payment is "being checked". The spots are kept, and the card is never charged again |
| Website booking closes | When the first day starts. Staff can book for a caller until the camp is over |

## Switches

In `gn_settings`, one row for each location, all off to start: `book_weeks_on`, `book_days_on`, `book_nights_on`. A program is open on the website only when **all** of this is true:

1. its switch is on, and Camps (`camps_on`) and the Go Ninja side are on,
2. the location's own card account is connected and card payments are on,
3. at least one date is opened with `bookOpen`. **Every date starts closed**, so a new date is never sold by accident.

No new environment setting. Turning a switch off never touches a child who is on a list or a private link.

## Website: `/v1/public/camp-booking`

No login. Only goninja.net and www.goninja.net may call it from a browser. Money is in cents. A page ignores every field it does not know. An error is `{ error: { code, message }, ...more }`, and the message can be shown as it is.

### `GET /switches`
```json
{ "programs": { "goninjaW": { "summer_week": false, "no_school_day": true, "parent_night_out": false }, "goninjaV": { "summer_week": false, "no_school_day": false, "parent_night_out": false } } }
```
The website keeps its maintenance notice for each program that is not `true` here, and when this does not answer.

### `GET /open?locationId=goninjaW[&kind=summer_week]`
```json
{
  "on": true, "locationId": "goninjaW", "school": "Waunakee", "today": "2027-01-04",
  "programs": [{ "kind": "summer_week", "name": "Summer Camp", "on": true, "minAge": 7, "maxAge": 17,
    "early": [{ "until": "2027-02-28", "percentOff": 5, "words": "5% off through Feb 28, 2027" }],
    "goodToKnow": ["..."] }],
  "sessions": [{ "sessionId": "uuid", "kind": "summer_week", "name": "Summer Camp Week 1", "when": "Jun 14 to Jun 18, 2027",
    "from": "2027-06-14", "to": "2027-06-18", "days": [{ "on": "2027-06-14", "start": "07:45", "end": "16:30" }], "start": "07:45", "end": "16:30",
    "left": 12, "full": false, "words": "12 spots left.",
    "listCents": 29900, "priceCents": 28405, "offWords": "5% off through Feb 28, 2027", "afterSchoolCents": null }],
  "refund": { "days": 14, "words": "Take your child off 14 or more days before the first day and you get everything back. After that there is no refund, but you can move to another date." },
  "waiver": { "version": "2027-01-04-1", "text": "..." },
  "phone": "(608) 602-4300", "text": "(608) 200-5253", "email": "contact@letsgoninja.com"
}
```
`on` is false when no program is on, and then `sessions` is empty. A full date is in the list with `full: true`. A closed or canceled date is not. `waiver: null` means the family signs at the front desk. `start` or `end` can be null: show "Time to be announced".

### `GET /pay-config?locationId=`
`{ "ready": true, "environment": "live", "apiLoginId": "...", "clientKey": "..." }` or `{ "ready": false, "message": "..." }`. The same as for parties.

### `POST /quote`
```json
{ "locationId": "goninjaW", "buyer": { "email": "a@b.c", "phone": "608-555-0123" },
  "children": [{ "ref": "a", "first": "Riley", "last": "Sample", "birthDate": "2019-05-02", "sessionIds": ["uuid", "uuid"], "afterSchool": true }] }
```
`buyer`, names, and `birthDate` can be left out while the family is still choosing. Up to 6 children and 40 places. Answer:
```json
{ "locationId": "goninjaW", "today": "2027-01-04", "lines": [{ "ref": "a", "sessionId": "uuid", "kind": "no_school_day", "name": "No School Day Camp", "when": "Fri Jan 29, 2027",
    "child": "Riley", "listCents": 7000, "offCents": 3500, "offWords": "After School price", "cents": 3500, "feeCents": 102 }],
  "subtotalCents": 3500, "cardFeeCents": 102, "taxCents": 0, "totalCents": 3602, "afterSchoolNotFound": [] }
```
**After School price.** It is given only when a child in After School has this first and last name **and** this email or phone is a parent's. Nothing has to be asked: it is found by itself. When the page asked and sent `afterSchool: true`, a child who was not found is in `afterSchoolNotFound` by `ref`, with the full price. Show: "We could not find Riley in After School with this email or phone. Check both, or call us at (608) 602-4300." The answer is the same whether the child does not exist or only the parent is wrong.

### `POST /pay`
```json
{ "key": "16 to 64 letters, digits, _ or -", "locationId": "goninjaW",
  "buyer": { "name": "Jordan Sample", "email": "a@b.c", "phone": "608-555-0123" },
  "children": [{ "ref": "a", "first": "Riley", "last": "Sample", "birthDate": "2019-05-02", "sessionIds": ["uuid"], "afterSchool": false,
    "care": { "allergies": "Peanuts", "noAllergies": false, "emergencyName": "Pat Sample", "emergencyPhone": "608-555-0124",
      "pickup": [{ "name": "Pat Sample", "phone": "608-555-0124", "relation": "Grandparent" }], "mayNot": [{ "name": "...", "note": "..." }] } }],
  "waiver": { "version": "2027-01-04-1", "signerName": "Jordan Sample", "agreed": true },
  "agreed": true, "expectedTotalCents": 3602, "opaqueData": { "dataDescriptor": "COMMON.ACCEPT.INAPP.PAYMENT", "dataValue": "..." }, "captchaToken": "" }
```
- `key` is one press of Pay. The same key again gives the same answer and never charges twice. Make a new key only after `declined`, or after an error (4xx) that says nothing was charged.
- `agreed` is the refund rule. The page shows `refund.words` next to the box.
- For each child: the allergy question must be answered, with words in `allergies` or `noAllergies: true`. Writing "None" in the words is refused, so ask for the choice. The emergency name and phone are needed. `pickup` and `mayNot` can be empty. The parent who pays can always pick up.
- `waiver` covers every child in this payment. It can be left out and signed later on the private page.
- Never send a card number. Only the token from the payment company's form.

| Answer | Body |
|---|---|
| 200 | `{ "status": "paid", "confirmation": {...} }` |
| 202 | `{ "status": "checking", "message": "...", "invoiceNumber": "cmp..." }`. Do not offer Pay again. Ask `GET /orders/:key` every few seconds |
| 402 | `{ "status": "declined", "error": { "code": "charge_declined", "message": "..." } }`. A new key and a new token to try again |

### `GET /orders/:key`
The same three answers. 404 `not_found` when nothing was charged with this key.

### The confirmation
```json
{ "invoiceNumber": "cmp...", "paidOn": "2027-01-04", "locationId": "goninjaW", "school": "Waunakee", "placeName": "Go Ninja Waunakee", "address": "...", "mapUrl": "...",
  "buyerName": "Jordan Sample",
  "children": [{ "first": "Riley", "places": [{ "itemId": "uuid", "sessionId": "uuid", "kind": "summer_week", "name": "Summer Camp Week 1", "when": "...", "from": "...", "to": "...", "start": "07:45", "end": "16:30", "status": "on", "paidCents": 3602, "wentBackCents": 0 }] }],
  "lines": [{ "label": "No School Day Camp, Fri Jan 29, 2027, Riley", "amountCents": 3500 }, { "label": "Card fee", "amountCents": 102 }], "totalCents": 3602, "methodLabel": "Visa ending 1111",
  "familyLink": "https://goninja.net/camp-spot#CODE", "goodToKnow": ["..."], "refundRule": "...",
  "phone": "...", "text": "...", "email": "...", "receiptEmail": "a@b.c" }
```
`status` of a place: `on`, `off` (taken off), or `call` (paid, and there was no spot left). With a `call` place there is also `needsCall: true` and a `message`.

### The private family page: `/family/:code`
The code is after the `#` in the link, so it is in no log. It works when booking is off.

- `GET /family/:code`: the confirmation, and for each child `id`, `last`, `answers` (only what **this family** said here, never what else is on file), `missing` (`"allergies"`, `"emergency"`, `"waiver"`), and `waiver` (`{ "signedOn", "signer" }`, `"needed"`, or `"at_desk"`). Each place has `canAskToMove`, `asked` (`{ "sessionId", "when", "note", "at" }` or null), and `refund` (`{ "daysAhead", "all": true, "words" }`). Also `waiver` with the words to sign, and `moveTo`: dates of the same programs with a spot, `{ sessionId, kind, name, when, words }`.
- `POST /family/:code/children/:childId` with `care` as above, all of it or a part. People can be added and changed. A name on "may NOT pick up" can be added here and is only taken off by staff.
- `POST /family/:code/waiver` with `{ "version", "signerName", "agreed": true }`: signs for every child on the page who has not signed.
- `POST /family/:code/move` with `{ "itemId", "sessionId" (or null), "note" }`: asks. It moves nobody and holds no spot. Staff see it and call.
- Each answers with the whole page again.

### Error codes
| Code | Status | Meaning |
|---|---|---|
| `booking_off` | 409 | This program is not open here. Show the notice |
| `not_open` | 409 | A date closed, was canceled, or began. `sessionIds` says which |
| `full` | 409 | No spot for everybody. `sessionIds` says which. Take them out and show the new total |
| `already_on` | 409 | This child is on that date already. `places: [{ ref, sessionId }]` |
| `other_location` | 409 | Dates of both locations in one payment |
| `no_price` | 409 | A date without a price. `sessionIds` says which. Call |
| `total_changed` | 409 | `quote` is the new one. Show it, then Pay with the **same** key |
| `payment_being_checked` | 409 | An earlier payment of this family is still being checked. Do not offer Pay |
| `key_in_use` | 409 | Refresh the page |
| `waiver_changed` | 409 | `waiver` has the new words |
| `school_paused` | 409 | Card payments are paused at this location |
| `no_waiver` | 409 | On the private page: there is nothing to sign online |
| `rate_limited` | 429 | Wait, or call. Paying: 8 presses in 10 minutes for one email. Quotes: 40 |
| `captcha_failed` | 403 | |
| `not_found` | 404 | No such link or payment |
| `bad_key`, `bad_location`, `bad_kind`, `bad_name`, `bad_email`, `bad_phone`, `bad_child`, `bad_birth_date`, `bad_age`, `no_places`, `too_many`, `same_twice`, `allergies_needed`, `say_no_allergies`, `emergency_needed`, `bad_people`, `too_long`, `must_agree`, `must_sign`, `bad_token`, `card_not_allowed` | 400 | What was typed. `ref` says which child, when it is about one |

## Staff: `/v1/goninja`

The side has to be on, and the login has to have the location, as for every path there.

| Path | Who | What |
|---|---|---|
| `GET booking?locationId=` | desk | Switches, prices, steps, waiver version, `may`, and `attention` |
| `PUT booking` `{ locationId, on: { summer_week: true }, waiverText }` | owner | Turn a program on or off. Save the waiver words. Refused with why: `no_card_account`, `camps_off`, `no_dates` |
| `PUT prices` `{ locationId, kind, was, prices: [{ from, cents, afterSchoolCents }], early: [{ until, percentOff }] }` | manager | The usual price, and the early steps. `from` is the first camp day the price is for, or null. `was` is `version` from the last answer |
| `POST sessions/:id/booking` `{ open }` | manager | Open or close one date on the website |
| `POST sessions/:id/price` `{ cents, afterSchoolCents, was: { cents, afterSchoolCents } }` | manager | Its own price. null is the usual one |
| `GET pay-config?locationId=` | desk with register | The card form |
| `POST orders/quote` | desk | As on the website, plus `special`. A closed date can be used too |
| `POST orders` | desk with register | Book for a caller and charge the card. As `pay`, plus the fields below |
| `GET orders/:key` | desk | What happened to a payment |
| `POST orders/:orderId/place` `{ itemId, sessionId }` | desk | A paid child without a spot gets one |
| `POST spots/:id/move` `{ version, sessionId, note }` | desk | To another date of the same program and location |
| `POST spots/:id/remove` `{ version, reason, giveBack }` | desk | As today. `giveBack`: `"rule"` (or nothing), or `"all"` (manager: we canceled) |
| `GET kids/spots?memberId=` | desk | The camps and nights of one student, for the student's page: `spots: [{ spotId, sessionId, locationId, kind, program, name, when, from, to, over, paid: { how, cents }, refund, askedToMove }]`. `refund` is the rule in words for today, or null when it was not paid by card here |
| `POST moves/:itemId/done` `{ note }` | desk | A family's question about moving is answered |

`orders` and `GET orders/:key` answer as the website does, plus `orderId`. The roster's `may` also has `giveAllBack` and `website` (a manager).

**Book for a caller.** For each child also `kidId` or `memberId` to use a child who is on file. `care` can be left out and asked later; the list then says "Nothing on file". `special` on a child: `{ "percentOff": 10, "reason": "Emailed on Dec 28" }` or `{ "cents": 25000, "reason": "..." }`. It replaces the early price, it is never added to it. The reason is kept with the child. Any desk login can give a percent that is in the early steps of that program, also one that has ended. Everything else needs a manager. The reason is needed: `reason_required`. A child with `kidId` or `memberId` keeps the name that is on file. A birth date or an `age` is needed only for a child who is new. `buyer.email` can be the school's own when a caller has none.

**What `GET booking` answers.**
```json
{ "locationId": "goninjaW", "programs": [{ "kind": "summer_week", "name": "Summer Camp", "on": false, "live": false, "canTurnOn": false, "whyNot": "...", "openDates": 0,
    "version": "...", "prices": [{ "from": null, "cents": 29900, "afterSchoolCents": null }, { "from": "2027-08-01", "cents": 31900, "afterSchoolCents": null }],
    "early": [{ "until": "2026-12-31", "percentOff": 10 }, { "until": "2027-02-28", "percentOff": 5 }] }],
  "refundDays": 14, "refundWords": "...", "waiverVersion": null, "waiverText": null, "cardFee": { "percentBps": 290, "fixedCents": 0, "passThrough": true },
  "may": { "switches": false, "prices": false, "dates": false, "book": true, "special": false },
  "attention": { "beingChecked": [], "withoutPlace": [], "movesAsked": [], "refundsOwed": [] } }
```
- `live` is what families see now: the switch is on and nothing in `whyNot` stops it.
- `beingChecked`: `{ orderId, buyerName, buyerPhone, invoiceNumber, totalCents, since, places: ["Riley, Summer Camp Week 1"] }`. Settled under Billing, Charges to check.
- `withoutPlace`: `{ orderId, itemId, child, kind, buyerName, buyerPhone, wanted, why, paidCents, paymentRef, invoiceNumber, canRefund, refundNote }`.
- `movesAsked`: `{ itemId, spotId, sessionId, version, child, buyerName, buyerPhone, from, to: { sessionId, when, words } | null, note, at }`.
- `refundsOwed`: `{ spotId, child, date, buyerName, paymentRef, invoiceNumber, refundCents, canRefund, refundNote }`. The Refund button opens the ordinary window at `POST /v1/billing/payments/:paymentRef/refund` with `amountCents`. The money comes off that child's own line.

**Who is the same child.** A payment goes on the child the desk chose, on the After School student, or on a Go Ninja child with this name and this email or phone. Otherwise the child is new. Answers are only added: a family never takes away an allergy or a "may NOT pick up" name that somebody else wrote. A pickup person who comes with a booking for a child who was here already says "added online", so staff can ask.

**The page before booking opens.** `ui/camps-desk.js` does not know `paid.how` `"card"` yet and would write "Not paid yet" beside the amount and the note "Paid by card in the CRM". Its next version has to be live before the first switch is turned on.

**Added to what is there now.** `GET sessions` has `may.booking`: this login may ask `GET booking`. The page asks only then, so it works with the Worker from before. A session has `bookOpen`, `checking` (spots kept by payments being checked, already in `taken`), `priceCents`, `ownPriceCents`, `ownAfterSchoolCents`, and `listCents`. In a roster row `paid.how` can be `"card"`, and then `row.payment` is
`{ orderId, itemId, invoiceNumber, paymentRef, paidOn, methodLabel, cents, wentBackCents, priceWords, reason, buyerName, buyerPhone, buyerEmail, familyLink, refund: { daysAhead, cents, all, words }, difference: { cents, words } | null, asked: {...} | null }`.
A card payment cannot be changed by hand (`paid_by_card`). A row in `off` has `refund: { dueCents, wentBackCents, paymentRef }` when it was paid by card.

**Moving.** The new date needs a spot. What was paid moves with the child. When the prices differ, `difference.words` says so: "Summer Camp Week 7, Aug 2 to Aug 6, 2027 costs $20.00 more than was paid. Nothing was charged." or "... $20.00 less than was paid. Nothing was given back." It is the price without the card fee, with the same discount the family had. Nothing is charged or given back by itself. A child who was moved less than 14 days before the first date has no refund later, because the family used the move instead.

`move` answers `{ row, session, from, difference }`: the row on the new date, and both dates as they are now. `place` answers `{ spotId, difference, session, attention }`, and `done` answers `{ attention }`. Refusals of `move`: `changed`, `full`, `same_date`, `other_location`, `other_program`, `already_on`, `still_here`, `canceled`, `over`. Of `place`, also `has_place` and `refunded`.

**Taking off.** `remove` also answers `refund: { cents, words, paymentRef, invoiceNumber, canRefund, refundNote }`. Until the refund is pressed it stays under `refundsOwed`.

## Money

One payment is one card charge and one key, `camp:` and the key of the press. It has one ledger line for each child and date, with its share of the card fee, and `ref_id` is the item. So one week out of three is refunded and reported exactly. Summer Camp is `gn_summer_camp`. No School Day Camp and Parent Night Out are `gn_events`.

Lost answers are finished by staff in Charges to check, by the bank's own notice, or by the daily job `camp_orders`. When money arrives and the spot is gone, the child is under `withoutPlace` and there is a payment task. The money is never lost and never counted twice.

## Turn on

1. Migration 224, then the Worker, then the pages. Nothing changes for anybody.
2. **Load the GymDesk lists first** (`GN-BRING-OVER.md`) and check the counts. Otherwise a date can be sold twice.
3. The owner reads the waiver and the words below, and saves the waiver.
4. Set the end time of every date, and the places of the nights.
5. A manager opens one date. An owner turns on one program at one location, books it with his own card, and refunds it.
6. Then the rest.

Turn off: the same switch. The notice on goninja.net comes back by itself. Paid children stay on the lists and private links keep working.
