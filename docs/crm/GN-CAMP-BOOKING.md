# Booking Go Ninja camps, no-school days, and Parent Night Out

Families book and pay on goninja.net. Staff book for a caller, move a child, and see what is owed back. Everything is **off** until an owner turns it on, for each program at each location. This page is the agreement between the server and the pages.

Code: `crm/src/gn-orders.ts` (money), `gn-book.ts` (website), `gn-booking-staff.ts` and `gn-places.ts` (staff), `gn-answers.ts` (allergies, pickup people, the waiver), `gn-prices.ts` (prices and switches), `gn-owed.ts` (what may be refunded), `gn-credits.ts` (free credits), `gn-told.ts` (answers that wait for a call), `gn-book-email.ts` (the booking email), migrations `224_gn_booking.sql` and `225_gn_book_email.sql`.

## The rules

| Rule | How it works |
|---|---|
| Three programs | `summer_week` Summer Camp, `no_school_day` No School Day Camp, `parent_night_out` Parent Night Out |
| Two locations | `goninjaW` Waunakee, `goninjaV` Verona. One payment is for **one** location, because each has its own bank account |
| Several weeks, several children | One payment. All or nothing: when one week is full, nothing is booked and nothing is charged |
| Spots | A spot is taken by a child on the list, or by a payment that is being checked. The website, the staff page, and the GymDesk lists all use the same number |
| Price | The server decides, on the calendar day in Wisconsin. The page sends the total it showed. If that is not today's total, nothing is charged and the new one comes back |
| Summer Camp | Waunakee $299, and $319 for camps that start on or after Aug 1. Verona $289 |
| Early price, Summer Camp only | 10% off through Feb 28, 2027. Full from Mar 1. It changes at midnight Central. A manager can change it under Prices and booking, also in several steps |
| No School Day Camp | $70. $35 for a child in After School |
| Parent Night Out | $35 |
| Card fee | Added as for parties. No sales tax |
| Money back, Summer Camp | All of it, card fee too, when the child is taken off **14 or more days** before the first day (Central calendar days, 14 counts). After that no money back, and the family can move to another week. A child who was moved less than 14 days before has no refund later |
| Money back, No School Day Camp and Parent Night Out | All of it, card fee too, when the child is taken off **24 hours or more before the start time** (Central, also over a clock change). With less than 24 hours: no money, and one **free credit** for another date of the same program. After the start: nothing, unless a manager gives it. When the start time is not set, the hours count from midnight at the start of that day, and staff read that |
| Money back, always | When we cancel, all of it. Staff press the refund. It never happens by itself. The child is taken off first, and the money comes off that child's own line. One function answers all of this for every page: `owedBack` in `gn-prices.ts`. It is also so for a child who was taken off **earlier** and got nothing or a credit: when we cancel that date later, see "We canceled a date" |
| Ages | Summer Camp books 6 to 17. Families are told 7 and up: public quote and pay refusals say "ages 7 and up" and never mention 6. `GET /open` keeps `minAge` 6 for the website check, and adds `displayMinAge` 7 so the page can show "Ages 7 and up". No School Day Camp and Parent Night Out stay 7 to 17. The website refuses a younger child and says to call or text. Any staff login with the desk can add a younger child by hand, at the usual or the After School price. Desk warnings stay at 6 for Summer Camp. Children from GymDesk keep their places. The youngest age is `MIN_AGE` in `gn-prices.ts`. The family-facing age is `DISPLAY_MIN_AGE`. A date with its own `gn_sessions.min_age` keeps that age; camp dates are saved with that column empty, so the program age is the one that counts. After School is a different sign-up and keeps its own ages (4 to 17). If a Summer Camp row was given `min_age` 7 by hand, see "Summer Camp from age 6" below before the new Worker goes live |
| Passes | None are sold. The ones that were sold are honored by the GymDesk load |
| Dates | Parent Night Out Feb 13, Apr 10, Apr 30, and Aug 7, at both locations. No school days in Waunakee only. Start times of the nights, and all end times, are not known yet: every page says "Time to be announced" or "End time to be announced" |
| An answer nobody knows | The payment is "being checked". The spots are kept, and the card is never charged again |
| Website booking closes | When the first day starts. Staff can book for a caller until the camp is over |

## Summer Camp from age 6

The live booking page reads `minAge` from `GET /v1/public/camp-booking/open`. It does not keep its own youngest age. Deploying the Worker is what lets a 6-year-old through, at Waunakee and at Verona. `minAge` stays 6. Families see `displayMinAge` 7. Public refusals say Summer Camp is for ages 7 and up.

Look first. This only reads:

```sql
select location_id, kind, min_age, max_age, count(*) as n
from gn_sessions
where kind = 'summer_week'
group by 1, 2, 3, 4
order by 1, 2, 3, 4;
```

Camp weeks are saved with `min_age` empty. If every Summer Camp row is empty, nothing is written to the database. If a Summer Camp row has `min_age` 7, that row keeps 7 after the Worker deploy, because a date's own age wins over the program age. Then, and only then, run this by hand in the SQL editor. **Never `npm run migrate` on production.**

```sql
begin;
set local role crm_owner;
update gn_sessions
   set min_age = null, updated_at = clock_timestamp()
 where kind = 'summer_week' and min_age = 7;
commit;
```

Leave No School Day Camp, Parent Night Out, Movement Academy, and After School as they are.

## Movement Academy: weekly classes

A fourth program, `movement_academy`, uses the same engine. Migration `305_gn_movement_academy.sql` (undo in `migrations/undo/`). It differs from the three above only as this table says.

| Rule | How it works |
|---|---|
| A class | One `gn_sessions` row for one class in one term, with one `gn_session_days` row for each weekly meeting. One sign-up is for **all** of its classes. 1 to 16 class days within 20 weeks (`MOST_CLASSES`, `CLASS_SPAN_DAYS` in `gn-words.ts`). The two-week limit stays for the other programs |
| Two classes on one day | Allowed when the start time differs. The same location, first day and start time is `date_exists` |
| Price | The class's own `gn_sessions.price_cents`. There is no program price, no early price and no After School price: `PUT prices` answers `bad_kind`. A class without a price cannot be opened or sold (`no_price`). The card fee is added as for camps. No tax. **No sibling discount** |
| Ages | Each class has `min_age` and `max_age` (either can be empty). The child must be in that band on the day of the **first** class. The program's own youngest age (4) is used only for a class with no ages. The website refuses with `bad_age`; the desk can book outside the band and the page says so |
| Money back | All of it, card fee too, when the child is taken off **24 hours or more before the first class** (`CLASS_REFUND_HOURS` in `gn-prices.ts`). After that no refund and **no credit**. When we cancel the class, all of it. `refundWords`, `inTime` and `owedBack` in `gn-prices.ts` are the only places that decide this |
| Credits | Never. `hasCredits` names No School Day Camp and Parent Night Out only. `POST credits` and `giveBack: "credit"` are refused for a class |
| Website booking closes | When the **first class starts**, on the clock in Wisconsin (owner, Dec 29, 2026): `stillBooks` in `gn-prices.ts`, asked by `onWebsite`, by `openDates` in SQL, and under the lock right before a card is charged. A class with no start time closes at the start of that day. Camps, no-school days and Parent Night Out keep their rule: the end of the day before. A manager can open or close a class for the website until it starts. Each date in the staff answers has `notBegun`. The desk can add a child until the last class, at the full price |
| Words | "Mondays, Jan 11 to Mar 1, 2027 (8 classes)" from `whenWords`. The email says "The first class is ...". The confirmation has `classDates` on each place, and the website's calendar file has one event for each class |
| Switch | `gn_settings.book_academy_on`, off to start. The same three conditions as the other switches |
| Money category | `gn_classes` |
| Staff page | Go Ninja side, "Movement Academy" (`#academy`), next to Camps and Parent Night Out: the classes with day, time, ages, price, taken and limit; "Add a class" (first class, how many weeks, time, ages, spots, price); the roster; "Book for a family". A class that is running is not under "Needs a look" on Today |
| From GymDesk | A sign-up that was paid there is a `gn_spots` row with `paid_how` `gymdesk` and `source` `gymdesk`. It counts toward the limit like every other spot, and money is given back where it was paid |

To add one class by hand (prepared SQL, in a transaction, never from this repo):

```sql
with one as (
  insert into gn_sessions (location_id, kind, name, spots, book_open, price_cents, min_age, max_age)
  values ('goninjaW', 'movement_academy', 'Ages 5-6', 10, false, 13900, 5, 6)
  returning id
)
insert into gn_session_days (session_id, on_day, start_time, end_time)
select one.id, day::date, '18:00', '18:30'
from one, generate_series('2027-01-11'::date, '2027-03-01'::date, interval '7 days') day;
```

`book_open` stays false until a manager opens the class. A name that starts with "Ages" is shown once on the website and not twice.

## Switches

In `gn_settings`, one row for each location, all off to start: `book_weeks_on`, `book_days_on`, `book_nights_on`, and `book_academy_on` for Movement Academy. A program is open on the website only when **all** of this is true:

1. its switch is on, and Camps (`camps_on`) and the Go Ninja side are on,
2. the location's own card account is connected and card payments are on,
3. at least one date is opened with `bookOpen`. **Every date starts closed**, so a new date is never sold by accident.

The booking email has its own switch, `book_email_on`, also off to start. See "The booking email".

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
  "programs": [{ "kind": "summer_week", "name": "Summer Camp", "on": true, "minAge": 6, "displayMinAge": 7, "maxAge": 17, "refundWords": "...",
    "early": [{ "until": "2027-02-28", "percentOff": 10, "words": "10% off through Feb 28, 2027" }],
    "goodToKnow": ["..."] }],
  "sessions": [{ "sessionId": "uuid", "kind": "summer_week", "name": "Summer Camp Week 1", "when": "Jun 14 to Jun 18, 2027",
    "from": "2027-06-14", "to": "2027-06-18", "days": [{ "on": "2027-06-14", "start": "07:45", "end": "16:30" }], "start": "07:45", "end": "16:30",
    "left": 12, "full": false, "words": "12 spots left.",
    "listCents": 29900, "priceCents": 26910, "offWords": "10% off through Feb 28, 2027", "afterSchoolCents": null }],
  "refund": { "days": 14, "words": "...", "rules": [{ "kinds": ["summer_week"], "name": "Summer Camp", "words": "..." }, { "kinds": ["no_school_day", "parent_night_out"], "name": "...", "words": "..." }] },
  "waiver": { "version": "2027-01-04-1", "text": "..." },
  "phone": "(608) 602-4300", "text": "(608) 200-5253", "email": "contact@letsgoninja.com"
}
```
`on` is false when no program is on, and then `sessions` is empty. A full date is in the list with `full: true`. A closed or canceled date is not. `refund.rules` has one line for each rule: show the ones of the dates that are chosen. `refund.words` is all of them in one text, for a page from before. `waiver: null` means the family signs at the front desk. `start` or `end` can be null: show "Time to be announced". Each program has `minAge` (the website check: Summer Camp 6, No School Day Camp 7, Parent Night Out 7, Movement Academy 4) and `displayMinAge` (what families are shown: Summer Camp 7, the others the same as `minAge`). Session `minAge` stays the real check.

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
**What a quote never says.** It never says that a child is on a list. The price, the lines, and the number of spots are the same for a child who is on the date and one who is not.

**After School price.** It is given only when a child in After School has this first and last name **and** this birth date **and** this email or phone is a parent's. All three are needed, and the birth date has to be on file here. Without one of them the full price is shown. Nothing has to be asked: it is found by itself. A person who knows all three can still see that the child is in After School, because the price is lower. When the page asked and sent `afterSchool: true`, a child who was not found is in `afterSchoolNotFound` by `ref`, with the full price. Show: "We could not find Riley in After School with this birth date and this email or phone. Check them, or call us at (608) 602-4300." The answer is the same whichever part is wrong.

### `POST /pay`
```json
{ "key": "16 to 64 letters, digits, _ or -", "locationId": "goninjaW",
  "buyer": { "name": "Jordan Sample", "email": "a@b.c", "phone": "608-555-0123" },
  "children": [{ "ref": "a", "first": "Riley", "last": "Sample", "birthDate": "2019-05-02", "sessionIds": ["uuid"], "afterSchool": false,
    "care": { "allergies": "Peanuts", "noAllergies": false, "medicalNotes": "Dairy-free lunch. Inhaler in the bag.", "emergencyName": "Pat Sample", "emergencyPhone": "608-555-0124",
      "pickup": [{ "name": "Pat Sample", "phone": "608-555-0124", "relation": "Grandparent" }], "mayNot": [{ "name": "...", "note": "..." }] } }],
  "waiver": { "version": "2027-01-04-1", "signerName": "Jordan Sample", "agreed": true },
  "agreed": true, "expectedTotalCents": 3602, "opaqueData": { "dataDescriptor": "COMMON.ACCEPT.INAPP.PAYMENT", "dataValue": "..." }, "captchaToken": "" }
```
- `key` is one press of Pay. The same key again gives the same answer and never charges twice. Make a new key only after `declined`, or after an error (4xx) that says nothing was charged.
- `agreed` is the refund rule. The page shows `refund.words` next to the box.
- For each child: the allergy question must be answered, with words in `allergies` or `noAllergies: true`. Writing "None" in the words is refused, so ask for the choice. The emergency name and phone are needed. `pickup` and `mayNot` can be empty. `medicalNotes` is optional: dietary restrictions, medications, or other medical notes, up to 1000 letters. An empty box, "none", or "n/a" says nothing and never takes notes off a child. Medical notes are kept as carefully as allergies: new words are added to what is on file and never replace it. For a child who was here before, the new words wait for a call like a new pickup person (see "Answers that wait for a call", part `medical`): staff see them marked "typed online, not confirmed" on the list and on the paper, and they go on file only after a parent on file said yes. Only staff take medical notes off a child. The confirmation and the quote never include medical notes, and the change log says that medical notes changed, never what they say. There is no automatic fill-in: no address gives anybody a parent's contact details or a child's notes, signed in or not.
- Parent or guardian full name, email, and mobile phone are required on `buyer`. They are saved on the payment and, when the child has none on file, on the child. A `mayNot` name needs a first and last name (`full_name_needed`, with `ref` and the `name` it means): "Dad" and "Avery parent" for the child Avery stop nobody at the door. A real name that looks like such a word, Marc Parent, is taken. The parent who pays can pick up, except when the child was here before with another parent. New pickup people and "may NOT pick up" names for such a child wait too (see "Answers that wait for a call"). The page says so next to the boxes.
- `waiver` covers every child in this payment. It can be left out and signed later on the private page.
- Never send a card number. Only the token from the payment company's form.

| Answer | Body |
|---|---|
| 200 | `{ "status": "paid", "confirmation": {...} }` |
| 202 | `{ "status": "checking", "message": "...", "invoiceNumber": "cmp..." }`. Do not offer Pay again. Ask `GET /orders/:key` every few seconds |
| 402 | `{ "status": "declined", "error": { "code": "charge_declined", "message": "..." } }`. A new key and a new token to try again |

**What Pay never says.** Pay never says that a child is on a list, or on which date. Somebody who types another family's child, and a date the child is on, gets the same 402 as for a card the bank refused: "We could not book this online. Nothing was charged. Check the card number, the date, the code, and the ZIP code, or use another card. If it does not work, call us at (608) 602-4300." The card is not charged. This is checked last, after a full date and a changed total, and every "no" takes at least 3 seconds, so the time tells nothing either. A real try keeps its spots while the bank thinks, and `GET /open` shows how many are left. So the try that is answered here keeps them just as long (`gn_orders.held_until`, a copy of a recent slow answer of the bank, up to 20 seconds), `GET /orders/:key` says `checking` until then, and a second payment hears `payment_being_checked`. The spots are free again by the clock alone: no job asks the bank about it. `GET /orders/:key` says the same words, and a family never sees the bank's own reason. The desk does.

After such a try the website books **no** date for this child for 24 hours, always with the same words. Staff see the try under Needs a look (`bookStops`) and can open it sooner. One child can be tried 6 times in 10 minutes. The 24 hours end by themselves when the child is on none of those dates any more: the earlier payment did not go through, or staff took the child off.

**What is left.** This is not perfect. The bank never hears of a try that was answered here. Somebody who tries with a card of his own, and then reads the list of tries of that card, sees that one is missing, and knows that the child is on that date. Such a person has to know the child's full name and a parent's phone number or email, learns about one date, and then the child is closed for 24 hours and staff see who typed it.

### `GET /orders/:key`
The same three answers. 404 `not_found` when nothing was charged with this key.

### The confirmation
```json
{ "invoiceNumber": "cmp...", "paidOn": "2027-01-04", "locationId": "goninjaW", "school": "Waunakee", "placeName": "Go Ninja Waunakee", "address": "...", "mapUrl": "...",
  "buyerName": "Jordan Sample",
  "children": [{ "first": "Riley", "youCanPickUp": true, "pickupWords": null,
    "pickup": [{ "name": "Pat Sample", "counts": false, "words": "We will call you before Pat Sample can pick up." }], "mayNot": [{ "name": "...", "counts": false, "words": "We will call you before this counts. If it is urgent, text (608) 200-5253 now." }],
    "places": [{ "itemId": "uuid", "sessionId": "uuid", "kind": "summer_week", "name": "Summer Camp Week 1", "when": "...", "from": "...", "to": "...", "start": "07:45", "end": "16:30", "status": "on", "paidCents": 3602, "wentBackCents": 0 }] }],
  "lines": [{ "label": "No School Day Camp, Fri Jan 29, 2027, Riley", "amountCents": 3500 }, { "label": "Card fee", "amountCents": 102 }], "totalCents": 3602, "methodLabel": "Visa ending 1111",
  "familyLink": "https://goninja.net/camp-spot#CODE", "goodToKnow": ["..."], "refundRule": "...", "refundRules": [{ "kinds": ["no_school_day"], "name": "No School Day Camp", "words": "..." }],
  "phone": "...", "text": "...", "email": "...", "receiptEmail": "a@b.c" }
```
`status` of a place: `on`, `off` (taken off), or `call` (paid, and there was no spot left). With a `call` place there is also `needsCall: true` and a `message`. When `youCanPickUp` is false, show `pickupWords`: "We will call the parent we have on file before you can pick up." `pickup` and `mayNot` are the names this family typed. When `counts` is false, show `words` next to the name. A page that does not get these fields shows what it showed before.

### The private family page: `/family/:code`
The code is after the `#` in the link, so it is in no log. It works when booking is off.

- `GET /family/:code`: the confirmation, and for each child `id`, `last`, `answers` (only what **this family** said here, never what else is on file), `missing` (`"allergies"`, `"emergency"`, `"waiver"`), `version` (of these answers), `who` (`{ pickup, mayNot, emergency }`, the same lists with `counts` and `words` as on the confirmation; `emergency` is `{ counts, words }` or null), and `waiver` (`{ "signedOn", "signer" }`, `"needed"`, or `"at_desk"`). Each place has `canAskToMove`, `asked` (`{ "sessionId", "when", "note", "at" }` or null), and `refund` (`{ "daysAhead", "all", "credit", "words", "family" }`, where `family` is the sentence for the parent). A place that was taken off with a credit has `credit` (`{ "id", "state": "open" or "used", "words" }`). A date that was booked with a credit is a place with `itemId: null`, `creditId`, `withCredit: true`, and `where` and `address`, because it can be at the other location. `creditDates` are the dates a credit can be used for: `{ sessionId, locationId, school, kind, name, date, from, start, end, left, words }`. Also `waiver` with the words to sign, and `moveTo`: dates of the same programs with a spot, `{ sessionId, kind, name, when, words }`.
  - **A waiver for each location.** Each location is another company with its own waiver, so a signature counts only for the dates there. A free credit can be used at the other location, and then the page asks for that waiver too. `waivers` is what is still to be signed: `{ version, text, locationId, school, placeName, children: ["Riley"] }`. Each child has `waivers`: `{ locationId, school, placeName, state, signedOn, signer }` with `state` `signed`, `needed`, or `at_desk`. `waiver` is the first one to sign, for a page from before.
- `POST /family/:code/children/:childId` with `{ "version", "care", "allergyGone" }`. `care` is as above, all of it or a part. People can be added and changed. A name on "may NOT pick up" can be added here and is only taken off by staff.
  - **Two pages open.** `version` is the one the page was shown. When somebody saved meanwhile, nothing is saved: 409 `changed`, "Somebody changed this just now. Look again, then save.", with `ref` (the child) and `page` (the whole newest page). The page shows the newest answers, keeps what the parent typed, and saves with the new version.
  - **An allergy goes away only with a yes.** When words of the allergy on file would be gone: 409 `allergy_on_file`, "“Peanuts” is on file. Is that not right any more?", with `ref` and `allergies`. The same save with `allergyGone: true` is the yes. The page shows the words on file and the words that were typed under each other. **Keep both** puts both in the box ("Peanuts. Bee stings"), and the parent looks it over and saves. **Use only the new words** is the yes. With "No allergies" the buttons are "Keep it" and "It is not right any more". What was typed is never dropped, and the question stays until it is answered.
  - **Two pages add the same name.** The phone number, the relation, and the note that were typed stay. A note about a name that may NOT pick up is added to the note that is there. When a payer who is not confirmed writes something about a name that is on file already, it goes in the child's note as "Typed online by ...", never next to the name.
  - **A page from before** sends no `version`. It can add things. It can never take the words of an allergy away: 409 `changed`, with the words to reload.
  - **Only what this family changed counts.** The new answers are compared with this family's own earlier ones. A pickup person staff took off, an emergency contact staff wrote down, and words staff added to an allergy stay as staff left them. The page says "Our staff took Vee Colt off the list. Call us at (608) 602-4300 to change that." Whoever is typed again as new waits for a call. While anybody may NOT pick up the child, every pickup person who is added here later waits for a call too.
- `POST /family/:code/credits/:creditId` with `{ "sessionId" }`: books a date with the free credit. Nothing is charged and there is no card fee. 409 `full`, `not_open`, or `changed` carry `page` with the dates as they are now. When this child cannot be booked for another reason the answer is `credit_no`, "We could not book this date online. Your free credit is still there. ...": it never says who is on a list.
- `POST /family/:code/waiver` with `{ "version", "locationId", "signerName", "agreed": true }`: signs the waiver of that location for every child on the page who comes there and has not signed it. Without `locationId` (a page from before) it is the location whose words have this `version`.
- `POST /family/:code/move` with `{ "itemId", "sessionId" (or null), "note" }`: asks. It moves nobody and holds no spot. Staff see it and call.
- Each answers with the whole page again.

**What the pages keep.** On `/camp-spot` several forms can be open at once: the answers of each child, a date to move, a free credit, and a waiver for each location. A new answer of the server draws the page again and empties none of them. Only the form that was saved closes. The page says what is not saved yet. On `/book-camp` a child who shares the contacts of the first child keeps the names typed for that child alone under "Who may NOT pick up". A half name or a note without a name stays there too, and Pay asks for the first and last name. Nothing about who may NOT pick up is left out without a word.

### Error codes
| Code | Status | Meaning |
|---|---|---|
| `booking_off` | 409 | This program is not open here. Show the notice |
| `not_open` | 409 | A date closed, was canceled, or began. `sessionIds` says which |
| `full` | 409 | No spot for everybody. `sessionIds` says which. Take them out and show the new total |
| `already_on` | 409 | Staff only: this child is on that date already. `places: [{ ref, sessionId }]` |
| `other_location` | 409 | Dates of both locations in one payment |
| `no_price` | 409 | A date without a price. `sessionIds` says which. Text |
| `total_changed` | 409 | `quote` is the new one. Show it, then Pay with the **same** key |
| `payment_being_checked` | 409 | An earlier payment of this family is still being checked. Do not offer Pay |
| `key_in_use` | 409 | Refresh the page |
| `waiver_changed` | 409 | `waiver` has the new words |
| `school_paused` | 409 | Card payments are paused at this location |
| `changed` | 409 | On the private page: somebody saved meanwhile. `page` is the newest one. Nothing was saved |
| `allergy_on_file` | 409 | On the private page: ask, then send `allergyGone: true` |
| `credit_no` | 409 | On the private page: the date could not be booked with the credit. The words say what to do |
| `no_waiver` | 409 | On the private page: there is nothing to sign online |
| `rate_limited` | 429 | Wait, or text. Paying: 8 presses in 10 minutes for one email, 6 for one child. Quotes: 200 in 10 minutes for one connection. The message says how many minutes to wait |
| `captcha_failed` | 403 | |
| `not_found` | 404 | No such link or payment |
| `bad_key`, `bad_location`, `bad_kind`, `bad_name`, `bad_email`, `bad_phone`, `bad_child`, `bad_birth_date`, `bad_age`, `no_places`, `too_many`, `same_twice`, `allergies_needed`, `say_no_allergies`, `emergency_needed`, `bad_people`, `full_name_needed`, `note_too_long`, `too_long`, `must_agree`, `must_sign`, `bad_token`, `card_not_allowed` | 400 | What was typed. `ref` says which child, when it is about one |

## Staff: `/v1/goninja`

The side has to be on, and the login has to have the location, as for every path there.

**Payments at the location.** An owner can take payments off a login at one location and leave them at another (Team, "Payments"). Without them at the location a path is about, the server answers like this:

- 403 `no_money_here`, and nothing is written: `PUT booking`, `PUT prices`, `sessions/:id/price`, `pay-config`, `orders/quote`, `orders`, `GET orders/:key`, `orders/:id/place`, `spots/:id/move`, `/back`, `/keep`, `/canceled`, `/remove` with `giveBack` `"all"` or `"credit"`, `moves/:id/done`, and giving, using, or ending a free credit. A credit is used only on a date where the login has payments too.
- `GET booking`: the switches, the waiver, the refund rule, and `attention.told` and `bookStops`. `may.paid` is false. No price, no card fee, and nothing else under `attention`.
- `GET sessions` and the roster: no price fields, no `payment`, `paid`, `rule`, `refund`, or credit, and no private link. `GET credits` leaves out that location. `GET kids/spots` has the date with `paid: null`.
- `remove` by the usual rule still works. The answer says nothing about money, and what is owed waits under Needs a look for somebody who has payments.
- Opening a date, the number of spots, check-in, pickup, allergies, and waivers do not ask for payments.

| Path | Who | What |
|---|---|---|
| `GET booking?locationId=` | desk | Switches, prices, steps, waiver version, `may`, and `attention` |
| `PUT booking` `{ locationId, on: { summer_week: true }, waiverText, emailOn }` | owner | Turn a program on or off. Save the waiver words. Turn the booking email on or off. Refused with why: `no_card_account`, `camps_off`, `no_dates`, `email_not_ready` |
| `PUT prices` `{ locationId, kind, was, prices: [{ from, cents, afterSchoolCents }], early: [{ until, percentOff }] }` | manager | The usual price, and the early steps. `from` is the first camp day the price is for, or null. `was` is `version` from the last answer |
| `POST sessions/:id/booking` `{ open }` | manager | Open or close one date on the website |
| `POST sessions/:id/price` `{ cents, afterSchoolCents, was: { cents, afterSchoolCents } }` | manager | Its own price. null is the usual one |
| `GET pay-config?locationId=` | desk with register | The card form |
| `POST orders/quote` | desk | As on the website, plus `special`. A closed date can be used too |
| `POST orders` | desk with register | Book for a family and charge the card. As `pay`, plus the fields below |
| `GET orders/:key` | desk | What happened to a payment |
| `POST orders/:orderId/place` `{ itemId, sessionId }` | desk | A paid child without a spot gets one |
| `POST spots/:id/move` `{ version, sessionId, note, saw }` | desk | To another date of the same program and location. After the first date is over: a manager, to a date still to come. `use_credit`: a no-school day or a night that starts in less than 24 hours is taken off, and the free credit is used for the new date |
| `POST spots/:id/remove` `{ version, reason, giveBack, saw }` | desk | As today. `giveBack`: `"rule"` (or nothing), `"all"` (manager: we canceled), or `"credit"` (manager: a free credit, also after the start) |
| `GET credits` | desk | `{ today, credits, dates, may: { end } }`: every free credit nobody used, at the locations of this login, and the dates one can be used for |
| `POST credits` `{ spotId, version, reason }` | manager | A free credit for a child who was taken off without one. For a child who was taken off a date that was booked with a credit, the same credit is open again |
| `POST spots/:id/canceled` `{ version, wentBackCents, giveBack }` | manager | The answer to `canceled` under Needs a look. `giveBack: true`: what is left of the payment is owed, and Refund is the next step (`refund` in the answer). `false`: nothing more goes back. `changed` when money went back meanwhile |
| `POST credits/:id/use` `{ sessionId }` | desk | Puts the child on another date of the same program, at either location. No charge |
| `POST credits/:id/end` `{ reason, money }` | manager | Ends a credit nobody used. With `money: true` the payment is owed back instead, and Refund is the next step |
| `POST spots/:id/back` `{ version, sessionId?, note }` | desk | A paid child who was taken off, on the list again. With `sessionId` on another date of the same program and location. What was owed back is not owed any more |
| `POST spots/:id/keep` `{ version, wentBackCents }` | desk | Money went back, and the child still comes. `wentBackCents` is what the page showed. When more went back meanwhile: `changed`. Asked again when more goes back |
| `POST told/:orderKidId` `{ version, use: ["pickup", "may_not", "emergency", "no_allergies", "payer", "waiver"], asked: true, checked: { what, with } }` | desk | A parent on file was called about what was typed online. `use` names what is right. An empty `use` uses none of it. When a "may NOT pick up" name is not used, `checked` is needed: what was checked, and with whom. Both are saved |
| `POST visits/:id/left`, as today, plus `checked: { what, with }` | desk | Needed when somebody typed online that this person may NOT pick up the child. Without it: 409 `told_may_not` with `told: [{ name, note, buyerName }]`, and nobody leaves. It is saved with the pickup and shown on the list |
| `POST book-stops/:id` `{ open }` | desk | Somebody tried to book a child again who has the date. `open: true`: it was the family, they can book online again now. `false`: not the family, the website stays closed for this child until the 24 hours are over. Answers `{ attention }` |
| `GET kids/spots?memberId=` | desk | The camps and nights of one student, for the student's page: `spots: [{ spotId, sessionId, locationId, kind, program, name, when, from, to, over, paid: { how, cents }, refund, askedToMove }]`. `refund` is the rule in words for today, or null when it was not paid by card here |
| `POST moves/:itemId/done` `{ note, askedAt }` | desk | A family's question about moving is answered. `askedAt` is `at` of the question on the page. When the family asked for something else meanwhile: `changed` |

`orders` and `GET orders/:key` answer as the website does, plus `orderId`. The roster's `may` also has `giveAllBack`, `giveBackPart` (a part back while the child stays), and `website` (a manager).

**Book for a family.** For each child also `kidId` or `memberId` to use a child who is on file. `care` can be left out and asked later; the list then says "Nothing on file". `special` on a child: `{ "percentOff": 10, "reason": "Emailed on Dec 28" }` or `{ "cents": 25000, "reason": "..." }`. It replaces the early price, it is never added to it. The reason is kept with the child. Any desk login can give a percent that is in the early steps of that program, also one that has ended. Everything else needs a manager. The reason is needed: `reason_required`. A child with `kidId` or `memberId` keeps the name that is on file. A birth date or an `age` is needed only for a child who is new. `buyer.email` can be the school's own when a caller has none.

**What `GET booking` answers.**
```json
{ "locationId": "goninjaW", "programs": [{ "kind": "summer_week", "name": "Summer Camp", "on": false, "live": false, "canTurnOn": false, "whyNot": "...", "openDates": 0,
    "version": "...", "prices": [{ "from": null, "cents": 29900, "afterSchoolCents": null }, { "from": "2027-08-01", "cents": 31900, "afterSchoolCents": null }],
    "early": [{ "until": "2027-02-28", "percentOff": 10 }] }],
  "refundDays": 14, "refundWords": "...", "refundRules": [], "waiverVersion": null, "waiverText": null, "cardFee": { "percentBps": 290, "fixedCents": 0, "passThrough": true },
  "may": { "paid": true, "switches": false, "prices": false, "dates": false, "book": true, "special": false },
  "attention": { "beingChecked": [], "withoutPlace": [], "movesAsked": [], "refundsOwed": [], "moneyBack": [], "canceled": [], "told": [], "bookStops": [] } }
```
- An owner also gets `bookEmail: { on, whyNot, sample: { subject, text } }`, the switch of the booking email and an example with made-up names.
- `live` is what families see now: the switch is on and nothing in `whyNot` stops it.
- `beingChecked`: `{ orderId, buyerName, buyerPhone, invoiceNumber, totalCents, since, places: ["Riley, Summer Camp Week 1"] }`. Settled under Billing, Charges to check.
- `withoutPlace`: `{ orderId, itemId, child, kind, buyerName, buyerPhone, wanted, why, paidCents, paymentRef, invoiceNumber, canRefund, refundNote, canGive, waitingNote }`. While a refund is on its way or nobody knows if it went through, `canGive` is false and `waitingNote` says so: no date is given until it is clear.
- `movesAsked`: `{ itemId, spotId, sessionId, version, kind, child, buyerName, buyerPhone, from, to: { sessionId, when, words } | null, note, at, wentBackCents, late }`. `late`: no money back any more, so there is none after the move either.
- `canceled`: `{ spotId, itemId, sessionId, kind, version, child, date, paidHow, leftCents, wentBackCents, buyerName, buyerPhone, invoiceNumber, canGive, words }`. The child was taken off without money back and without a credit, and then we canceled the date. `canGive` is true for a manager.
- `refundsOwed`: `{ spotId, itemId, child, date, buyerName, paymentRef, invoiceNumber, refundCents, canRefund, refundNote, waitingNote }`. The Refund button opens the ordinary window at `POST /v1/billing/payments/:paymentRef/refund` with `amountCents` and `itemId`. The money comes off that child's own line.
- `moneyBack`: `{ spotId, itemId, sessionId, kind, version, child, date, buyerName, buyerPhone, invoiceNumber, paidCents, wentBackCents, how, refund, words }`. The money went back (a refund, a canceled payment, or the bank) and the child is still on the list. Not for a part that was given with `keepsSpot`. The buttons are Keep on the list and Take off the list.
- `told`: what was typed online about a child who was here before, and nobody on file has been asked yet.
- `bookStops`: `{ id, child, buyerName, buyerPhone, buyerEmail, tries, at, until, state, closed, asked: [], words }`. `state` is looked up when the page asks: `on` (on that date), `checking` (a payment for it is still being checked), or `off` (on no list for this). With `off` the website books for the child again, `closed` is false, and there is only something to read. Call the parent on file, not the number that was typed.

**What the window said (`saw`).** A window can be open for a while. The 24 hours or the 14 days pass, somebody else gives money back, or the family asks for another week. The `version` of the spot does not change with any of that. So the page sends what the window said, and the server looks again under the same lock:

- `remove`: `saw: { cents, credit }`, the money and the credit the window promised.
- `move`: `saw: { wentBackCents, late, askedAt }`.
- `keep`, `canceled`, and a refund: `wentBackCents`. `moves/:id/done`: `askedAt`.

When it is not so any more: 409 `changed`, nothing is saved, the words say what holds now, and the answer has the newest `row` and `session`. The window shows them, and whoever pressed has to press again. A page from before sends none of this and works as it did. `credits/:id/use` and `credits/:id/end` need nothing more: the state of the credit is read in the lock. Canceling a party counts what goes back again in its own lock.

**We canceled a date.** Everybody who is on the list is owed everything, and a child who came with a credit has the credit again. Children who were taken off **before** we canceled are looked at too:

- a credit that was used up on that date is open again by itself. `cancel` answers `creditsBack`, how many.
- a credit the child got **from** that date stays open. The family can use it, or a manager ends it with `money: true`. These are not under Needs a look.
- a child who got nothing back and no credit is under `canceled`. `cancel` answers `toLookAt`, how many. A manager gives the money back, or writes that nothing goes back.

**Refunds.** `POST /v1/billing/payments/:ref/refund` reads the payment again inside its own lock, and takes more fields for a camp payment:

- `itemId`: the child and date it is for. Money goes back for a child who is **off the list**, up to what is owed for that child.
- `anyway: true`, with `itemId`: an owner or a manager gives more than is owed for a child who is off the list, for one who was taken off too late. The most is what was paid for this child. The reason is saved as always.
- `keepsSpot: true`, with `itemId`: an owner or a manager gives back a **part** for a child who is **on the list**, and the child keeps the spot. For a price difference after a move, or an early price given later. The most is one cent less than what is left for this child.
- `keptFor`, with `keepsSpot`: `"difference"` (the new date costs less) or `"price"` (a lower price, for example an early price given later). A lower price goes along when the child moves, a difference does not. So a child who got the early price back does not "cost more" on a week with the same price.
- `wentBackCents`: what had gone back for this child (or for the whole payment without `itemId`) when the window opened. When that changed, nothing is sent: `changed`, "$89.10 went back meanwhile. Look again. Nothing was sent." The page reads the payment again when the window opens and shows what went back already. `keepsSpot` and `anyway` are refused without it, because then the page is from before. It works for every other kind of payment too, when it is sent.
- `everybody: true`: the whole payment, chosen on purpose, also for the children who still come.

Without one of them the server refuses what is not clear, so a page from before cannot give a whole payment back when only one child is off the list.

| Code | When |
|---|---|
| `still_on_list` | The child still comes, and `keepsSpot` was not sent. The message says how to give a part, and to take the child off only for all of it |
| `take_off_first` | A part of a payment without a child, and nobody of it is off the list. Or `keepsSpot` with all that is left for the child |
| `changed` | Money went back since the window opened, the page is from before, or the child was taken off the list a moment ago |
| `has_credit` | The child has a free credit, or used one. A credit and the money never both. A manager ends an open credit first |
| `which_child` | More than one child is owed, or one is off and another still comes. "Reload this page and choose the child." |
| `nothing_owed` | By the rule nothing goes back for this child. An owner or a manager can still give it with `anyway` |
| `forbidden` | 403. Somebody who is not an owner or a manager gives more than is owed, or a part while the child still comes |
| `not_this_payment`, `already_back`, `refund_waiting` | Another payment, given back already, or one is on its way |

So two people cannot refund one week twice, and a refund cannot land on another week. When part of a payment went back already, what is left belongs to the children who still come, and all of it cannot go back until they are off the list.

**A part went back and the child keeps the spot.** The choice is kept with the refund itself (`keepsSpot` in the detail of its claim), so it is right too when the bank's answer comes late. Staff are not asked "Is this child still coming?" for that money. They are asked again for money that goes back any other way, for example a chargeback. After such a part the child can be moved, taken off, and put back as before, and every number is of what is left.

A refund made in Authorize.net, a chargeback, or a late bank notice is only written down. It is never refused.

**Refund in Billing.** A camp payment under Billing, Transactions has `camp: [{ itemId, child, name, date, state, paidCents, wentBackCents, leftCents, owedCents, mayGiveCents, mayKeepCents }]`. `state` is `on` (still on the list), `off`, or `no_place`. `mayGiveCents` is what this login may give for the child: more than `owedCents` only for an owner or a manager. `mayKeepCents` is the most this login may give while the child stays on the list, 0 for the front desk. Then the amount is typed, and a box "Riley Sample keeps the spot" has to be checked. The window asks which child it is for. When one child is off and another still comes, or a part can go back for a child who comes, nothing is chosen for you. Before a refund that the rule does not ask for, it says so and asks again. Every other kind of payment works as before.

**Who is the same child.** A payment goes on the child the desk chose, on the After School student, or on a Go Ninja child with this name and this email or phone. Otherwise the child is new, and staff see "Same child?" when a child with this name is on file. Two children with one name in one payment are refused (`same_twice`). Zoe and Zoë are one name. Answers are only added: a family never takes away an allergy or a "may NOT pick up" name that somebody else wrote.

**Answers that wait for a call.** A person who pays online is a stranger until a parent on file is known to be that person. When the child was here before, or may be the same as a child who was, and the payer is not a parent on file:

- the payer, the pickup people, the emergency contact, "No allergies", the waiver signature, and the "may NOT pick up" names wait. None of these people can take the child, and the pickup window says so.
- an allergy is shown at once, because it can only protect the child.
- medical notes wait (`told.medical`, part `medical` in `use`). "Give two tablets at lunch" is something staff would do, so it does not count from a stranger. Staff see the words at once, marked "typed online, not confirmed", on the list and on the printed sheet. After the call they are added to the notes on file. Nothing on file is replaced or removed, also not when the answer is "use nothing".
- the waiver counts as missing until staff use it. The list says who signed, and for which location (`waiver: { signer, on, where }`).
- a "may NOT pick up" name is shown at once, on the list, on the child's page, in After School, on the printed sheet, and in the pickup window, as typed online and not confirmed. It waits **whatever happens to the date**: also when the camp is over, the child is taken off, or the money went back. Only a person's answer ends it.
- when it is the name of a parent on file, that parent is not barred, and one press never releases the child. Staff first write what they checked and with whom. The same is true for a name typed about another line that may be the same child.
- the parent who was named is never offered as the person to call.
- the list says "Call the parent on file". Staff call, tick what is right, and press Save. Refusals: `ask_first`, `same_child_first`, `say_what`, `changed`.
- while such a name waits, the rule of the pickup window is the same as for a name that counts: everybody who is not on file since an earlier day needs a photo ID.
- what waits is saved with the booking (`gn_order_kids.waits`). A family that saves its page again asks only about what is new.
- somebody staff took off the pickup list is remembered (`gn_kids.taken_off`) and does not come back by itself, also not from another booking or from another line that is put together with this one. When the family types the person as new, the row says "Our staff took Vee Colt off the list earlier". Putting the person back on the child's page ends it.
- the family reads on the confirmation and on its private page which names do not count yet, with the number to text. A payer who is not a parent on file never learns which names are on file.

**The waiver on the lists.** `kid.waiver` is `{ on, note, at }` for the location of the list, and `kid.waivers` has one for each location that is signed. A child who signed only for Waunakee is missing one at Verona, and the list says "Signed for Waunakee, not for Verona". `PUT kids/:id` takes `waiverAt` (a location) with a waiver that is signed at the desk. In the database `gn_kids.waiver_on` is for the location of the line (`location_id`), and `gn_kids.waivers` has the other one.

**Putting two lines together.** Everything that waits comes along. When both lines are on one date and one of them came with a free credit, the payment stays with the child and the credit is open again, in either order. A person staff took off one of the two stays off, and the note says so. Refused with `refund_waiting` while a refund for one of them is on its way. Two payments stay two payments, each with its own refund.

**Added to what is there now.** `GET sessions` has `may.booking`: this login may ask `GET booking`. The page asks only then, so it works with the Worker from before. A session has `bookOpen`, `checking` (spots kept by payments being checked, already in `taken`), `priceCents`, `ownPriceCents`, `ownAfterSchoolCents`, and `listCents`. In a roster row `paid.how` can be `"card"`, and then `row.payment` is
`{ orderId, itemId, invoiceNumber, paymentRef, paidOn, methodLabel, cents, wentBackCents, priceWords, reason, buyerName, buyerPhone, buyerEmail, familyLink, refund: { daysAhead, cents, all, credit, words, family }, difference: { cents, openCents, words } | null, keptSpotCents, asked: {...} | null }`. `openCents` is what of a lower price did not go back yet. `keptSpotCents` is what went back while the child kept the spot.
A card payment cannot be changed by hand (`paid_by_card`). A row in `off` has `refund: { dueCents, wentBackCents, paymentRef }` when it was paid by card. A row has `canMove` and `rule` (`{ cents, credit, words }`: what taking off means now, also for a child who paid another way), and a row in `off` has `canPutBack`: the page shows the button only then. A manager also gets the dates that ended in the last 60 days, to move a child from there.

**Moving.** The new date needs a spot. What was paid moves with the child. When the prices differ, `difference.words` says so: "Summer Camp Week 7, Aug 2 to Aug 6, 2027 costs $20.00 more than was paid. Nothing was charged." or "... $20.00 less than was paid. Nothing was given back." After it went back the row says "$99.00 was given back, and the child kept the spot." It is the price without the card fee, with the same discount the family had. Nothing is charged or given back by itself. `difference.giveBackCents` is what this login may give back now while the child keeps the spot, or 0. The page then has the button **Give back $99.00** right after the move. Later the same is under the child on the list, **Give back a part**. Taking the child off is never the way to give a price difference back: it frees the spot. A child in Summer Camp who was moved less than 14 days before the first day has no refund later, because the family used the move instead.

`move` answers `{ row, session, from, difference }`: the row on the new date, and both dates as they are now. `place` answers `{ spotId, difference, session, attention }`, and `done` answers `{ attention }`. Refusals of `move`: `refund_waiting` (money for this child is on its way), `use_credit`, `forbidden` (the date is over and this is not a manager), `changed`, `full`, `same_date`, `other_location`, `other_program`, `already_on`, `still_here`, `canceled`, `over`. Of `place`, also `has_place` and `refunded`. Of `back`: `credit_used`, `use_credit`, `not_paid`, `refunded`, `refund_waiting`, `already_on`, `full`, `other_location`, `other_program`, `over`.

**Free credits** (`gn_credits`). A credit is a record of its own: which child, from which date, used for which date, and why. It has no end date and is good for one other date of the same program, at both locations. It is for that child only.

- It is made when a child is taken off a no-school day or a night too late, or by a manager. Also for a child whose money came in through GymDesk or at the desk.
- It is used once. The new spot has `paid.how` `"credit"`: no charge, no card fee, nothing in the ledger.
- Never the money **and** the credit. While a credit is open or used, a refund for that spot is refused (`has_credit`). When the money went back anyway (a chargeback), the credit cannot be used, and a date that was booked with it is under `moneyBack`.
- The new date is taken off 24 hours or more ahead, or we cancel it: the credit is open again. Less than 24 hours ahead: it is used up. When we cancel that date later, or a manager presses **Give the credit back**, the same credit is open again.
- The answers of the child go along. The waiver does not, when the new date is at the other location.
- A line that was closed because one child was on the list twice gives no credit (`same_child_twice`). The child still has the spot.
- Refusals: `used`, `changed`, `same_child_twice`, `same_date`, `other_program`, `already_on`, `full`, `refunded`, `refund_waiting`, `refund_owed`, `not_paid`, `reason_required`.

**Taking off.** `remove` also answers `credit` (the free credit, or null) and `refund: { cents, words, paymentRef, invoiceNumber, canRefund, refundNote }`. Until the refund is pressed it stays under `refundsOwed`.

## Money

One payment is one card charge and one key, `camp:` and the key of the press. It has one ledger line for each child and date, with its share of the card fee, and `ref_id` is the item. So one week out of three is refunded and reported exactly. Summer Camp is `gn_summer_camp`. No School Day Camp and Parent Night Out are `gn_events`. Movement Academy is `gn_classes`.

Lost answers are finished by staff in Charges to check, by the bank's own notice, or by the daily job `camp_orders`. When money arrives and the spot is gone, the child is under `withoutPlace` and there is a payment task. The money is never lost and never counted twice.

## The booking email

One email for each payment, to the person who paid, right after the payment went through. It says the first names of the children, the program, dates and times, the place, what was paid, the waiver step, the private page, the refund rule, and "reply to this email or text (608) 200-5253". The words are in `bookedWords` in `gn-book-email.ts`. It is Go Ninja only: the sender is the Go Ninja one the receipts use, and nothing in it says LVLUP or asks anybody to call. The card receipt is another email and is not changed.

- **Off** at both locations until an owner turns it on under Camps, Prices and booking, **Booking email**. The page shows an example first. `gn_settings.book_email_on`.
- Turning it on is for payments from then on. Nobody who paid before is written to.
- `gn_orders.book_email` says what happened: `sent`, `off`, `no_email` (the desk typed the school's own address), `bounced`, `not_sent`, `nothing`, or `before`. Empty: the morning job `camp_orders` tries once more, for a week.
- The same press, a page that asks again, and the morning job never send a second one. `transactional_messages` has one row for each payment, kind `camp_confirmation`.
- A payment that was being checked gets it from the next morning job, after somebody knows that the card was charged. When no spot was left it waits until the desk gives a date.
- When it cannot be sent, the payment and the list stand, and the desk gets a task to text the private page to the family.
- Without migration 225 nothing is sent, and the switch says that the database is not ready.

## Release

Nothing changes for a family in part 1. Do the parts in this order.

### 1. Put it live, switched off

1. **Branches.** The CRM part goes out with release 5 (`claude/crm-release-5`), together with the short party links. When `main` moves again, merge it first and raise the page tag. Run every test on the final merge.
   The website is another branch with its own merge. Keep `PROVIDER` in its `js/cutover.js` at `'gymdesk'`: `'crm'` opens an older camp form that knows nothing of these prices, spots, and questions.
2. **Database.** 212, 220, 221, 222, and 223 are in production already. Two files are new: `224_gn_booking.sql`, then `225_gn_book_email.sql`. Later, `309_gn_camp_medical_notes.sql` adds optional `medical_notes` on `gn_kids` and `gn_order_kids`. The Worker that is live today works with both. Every switch and every date is off.
   Paste each one into the Supabase SQL editor by hand, one at a time. **Never `npm run migrate` on production**: it would also run files that were left out on purpose, like 156.

   ```sql
   begin;
   set local role crm_owner;
   -- all of 224_gn_booking.sql here
   insert into schema_migrations (name) values ('224_gn_booking.sql') on conflict (name) do nothing;
   commit;
   ```

   Then the same with `225_gn_book_email.sql`. Look: `select name from schema_migrations where name ~ '^22[0-5]_' order by 1;` shows 220 to 225.
   This branch once had changes in 212. They are in `main`'s 212 now, and production got that finished file. To be sure, this answers 3:
   `select count(*) from information_schema.columns where table_name = 'party_rsvps' and column_name in ('desk_note', 'desk_note_for', 'listed_as');` If it does not, run `212_party_bookings.sql` again. It can run twice.
   Both files were tried on Dec 27 on an empty database with the migrations of `main` (208 files): each one twice, 224 again after 225, both undo files, and both files again. Every time the tables were the same as before.
3. **Worker.** The staff pages of today work with it. No new variable, secret, or timer. Do not put it live between 4:30 and 7:30 in the morning, when the daily jobs run.
4. **Staff pages.** With the Worker from before they show no new button.
5. **goninja.net.** It asks the Worker which programs are on. All are off, so every page keeps the notice it has today.
6. **Look.** Open goninja.net/summer-camp: the notice is there. Open Camps in the CRM as an owner: every date says "Not on the website", and Booking email says "Off".
7. **Who sees it.** The Go Ninja side is open to owners, and to logins an owner named (`GO-NINJA-SIDE.md`). The front desk cannot open Camps or Book for a family until its login is named. Do not set `open_to` to `'staff'` for this. Families can book while it says `'owners'`.
8. **Card accounts.** `whyNot` on the Prices and booking part says when a location cannot take cards. Each location needs its own Authorize.net login and key in the Worker, and its public client key. Nobody can see that from the code, so read it there before part 4.

### 2. Load the GymDesk list and compare

Do this for one location, right before it opens. If a date opens first, it can be sold twice, because the CRM does not know who booked in GymDesk.

1. **Close the camp sign-up in GymDesk for this location.** From here nobody new can come in there.
2. Export the bookings and the payments. Keep both in a private folder, never in a repository.
3. Follow `GN-BRING-OVER.md`: look, check, apply. The check prints the children on every date and changes nothing.
4. **Compare.** On the Camps page read the number on each date, and put it beside the number in GymDesk. They have to be the same, or every difference has a reason in `problems.txt` (a pass counts on every week, one child who is twice in GymDesk counts once). Do not open a date that does not match.
5. Check three children by name in each week, and every child on a pass.
6. Set the spots of each date (40 to start), the end time of every no-school day, and the start and end time of every night. The start time decides the 24 hours, so set it before a night opens.

### 3. The words

The owner reads the waiver, changes what he wants, and saves it under Camps, Booking, for each location. Without a saved waiver booking works, and families are told to sign at the front desk. A family gets the ordinary card receipt.

The owner also reads the example of the booking email there, and turns it on when the words are right. He sends himself one with his own payment in part 5, and replies to it, to see that the reply lands where the desk reads it. Without a reply address for the location (`RESEND_REPLY_TO_GONINJAW`, `RESEND_REPLY_TO_GONINJAV`) replies go to the address it was sent from. No reminder, moved, or refund message of this package exists yet, and no text.

### 4. Turn on one program at one location

Start with a no-school day in Waunakee. It is one date and a small amount.

1. A manager opens **one** date on the website.
2. An owner turns on **No School Day Camp** for **Waunakee**. If something is missing the page says what.
3. Open goninja.net on a phone and press the button for no-school days. The date is there with its price. The other programs and Verona still show the notice.

### 5. The owner's own small payment and refund

Nobody does this for the owner, and nobody else's card is used.

1. The owner books one place on goninja.net with his own card and a made-up child's name. Use a date 14 or more days away. The total is $70 and the card fee.
2. Look at five places: the confirmation, the private page behind its link, the child on the list, the payment under Billing (Go Ninja, Go Ninja Events), and the payment in this location's own Authorize.net account.
3. Take the child off on the Camps page. It says the whole amount goes back. Press **Refund**.
4. Look again: the child is under "Taken off the list", nothing is under "Still to give back", Billing shows the money back, and Authorize.net shows a canceled or refunded payment. The place is free again.
5. Do the same once in Verona before Verona opens. It has its own bank account.

If one of these is wrong, turn the switch off and stop.

### 6. The rest

One program at one location at a time. Look at "Needs a look" on the Camps page every morning of the first week, and Billing, Charges to check.

## Turn it off

The booking email has its own switch and can be off while booking is on.

To stop booking: the same switch. The notice on goninja.net comes back by itself, the next time a page is opened. A page that is open already is told "not open" when it asks for a total or presses Pay, and nothing is charged. To stop one date only, close that date. Paid children stay on the lists. Private links, refunds, moves, and Book for a family keep working. A payment that is being checked is still finished.

## Go back

1. **Turn the switches off first**, for every program and location.
2. **goninja.net:** publish the version from before. The notice was already back, so families see no change. The private links of families who paid stop opening, so write to them, or leave the site as it is.
3. **Staff pages and Worker:** go back to the version from before, the pages first. This is safe while nobody has paid. **After the first real payment do not take the Worker back**: the old one does not know that a card payment belongs to a child, so it cannot show it, move it, or say what is owed. Leave the switches off and repair it instead.
   **Not after migration 252.** From then on families hold short party links. A Worker or a goninja.net from before the short links cannot open them, so neither may come back. See "Putting the short links live, and going back" in `PARTIES.md`.
4. **The database stays as it is.** The old Worker works with migrations 224 and 225. The undo files are only for a database with no camp payment, no saved waiver, and no changed price. First `crm/migrations/undo/225_gn_book_email.sql`, then `224_gn_booking.sql`. Each one stops, and changes nothing, when there is such a record, when a switch is on, or when a booking email went out. Put the older Worker back first.

## Two notes about one person

When two notes about somebody who may NOT pick up do not fit in one, the child keeps two rows with that name (`may_not`), so nothing is lost. The list and the paper say the name once (`CrmGnKid.notNames`). The child's page shows both notes.

## Which file may import which

The payment code asks `gn-owed.ts` and `gn-paid.ts` whom a camp payment is for. Those two import no page, no price and no list (`gn-prices.ts`, `gn-sessions.ts`, `gn-places.ts`, `party-*.ts`), because the pages take payments themselves. `test/import-circle.test.ts` checks it. With a circle some files find words of another file that are not there yet, and do not start.
