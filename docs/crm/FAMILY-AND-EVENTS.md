# Family accounts and events

## Family

Staff and parents edit profile and household fields in [PROFILES.md](PROFILES.md). That preview is a dry run and the flags stay off.

One family, one or more guardians, one or more students. Guardians dedupe by email. The GymDesk import keeps every child when two Firebase family ids share an email, and it keeps both Firebase ids on the crosswalk.

Staff and parents switch children from `GET /v1/families/{id}/switcher` without a new token. Journey, resources, and bookings take the selected member id. GymDesk documents the same idea: manage every linked member from any profile ([family accounts](https://docs.gymdesk.com/en/help/docs/family-accounts), [member app](https://docs.gymdesk.com/en/help/docs/member-app-features)).

`GET /v1/families/{id}/timeline` lists attendance, rank events, non-shadow ledger lines, linked leads, two-way messages, and dry-run automation steps. `GET /v1/members/{id}/timeline` is the same stream limited to that student plus family-level rows. Purchases, parties, and private lessons write the same ledger with both `family_id` and `member_id`.

## Events and classes

Offers are the bookable dates under an event (MyStudio’s dates/options: [Events](https://help.mystudio.io/events)). Capacity is on the session or the offer. A full session waitlists. Cancelling a booked seat promotes the oldest waitlisted booking ([class waitlist](https://help.mystudio.io/v2-classes-capacity-waitlists-reminders)).

When staff press Cancel on the roster of an event, and that person paid, the CRM asks whether to refund them. The money goes back first, then they come off. The order and every failure are in [BILLING.md](BILLING.md), under Taking somebody off an event who paid. Nothing changes for a family that gives up a spot in its own app.

Guest party booking is a separate contract in [WEBSITE-EMBEDS.md](WEBSITE-EMBEDS.md) because the host usually has no account. The guest RSVP page, the private host list, and the staff party list are in [PARTIES.md](PARTIES.md). `PARTY_RSVP_ENABLED` stays off.

## Public event links

Each event has one editable slug. Events for both brands use `https://lvlupma.com/events/<slug>`. A blank slug is built from the title and the date. A collision gets `-2`, then `-3`.

Class booking and event booking move to this CRM on **January 1, 2027**. February 2, 2027 is only a fallback morning for tuition drafts. It is not the booking cutover.

`EVENT_PUBLIC_BOOKING_ENABLED` stays `0`. The public book call is a dry run: `charged` is false, `persisted` is false, and `submitted` is false. The preview page is `crm/preview/event.html?slug=...`. The contract is [EVENT-LINKS.md](EVENT-LINKS.md).

## Money and messages that do not send

Shadow billing builds the Waunakee, East Madison, or Verona draft and compares it to a payments export: matched amounts, mismatches, people we would skip for hold or prepaid, and GymDesk charges we would not make (double-charge risk).

Dunning dates are attempt 1 on the bill date, +3 days, +7 days (`past_due`), +14 days, then stop. The preview sets `sent: false`. The older `automation_rules` rows cannot be turned on. Communication rows can only be `dry_run`. The journey catalog can name an SMS step, and that step is stored as dry-run with no destination number. Nothing is sent. See [AUTOMATIONS-AND-MESSAGING.md](AUTOMATIONS-AND-MESSAGING.md).

Statements are a year of non-shadow ledger totals with `delivery: not_sent`.

At-risk attendance is a query: recent classes at or below half of a baseline of at least four. It does not message anyone.

## Email or text the people on an event's roster

`GET` and `POST /v1/events/:id/messages`, and the same under `/v1/testing-events/:id` for a belt test (`crm/src/event-messages.ts`). Off until `event_roster_messages` is on in `crm_feature_flags` (migration 259); then the roster answers `canMessage` and the staff CRM shows Email and Text above it.

- Staff pick everyone, going, waitlist, not paid, no waiver, or names. Each phone or email gets one message that names every child it speaks for. Children of one family, and a guest who gave the same contact, are one family.
- `to` is `[{ ids, keys }]`, one row for each family with the addresses staff left ticked. An address that is off for a family is used for it only when it is ticked on that family's row. Ticked for two families, it gets one message that names the children of both.
- Going, waitlist, not paid and no waiver are looked up again at the review and at each send. Somebody who left the list is counted in `moved` and gets nothing. Names picked by hand are left alone.
- Without `confirm` it is a preview: who gets it, who does not and why, the words, and the length. Nothing is stored. With `confirm`, at most 20 families a call.
- Contacts, second email, name tags, opt-outs, quiet hours, test mode, senders and the log are the staff composer's (`staff-messages.ts`). They count as service messages. A stopped number or address is still left out. A guest who is not a student gets a text only when they agreed to texts (`leads.text_consent_at`); if not, they are held as `no_consent`, also when the phone is ticked. The public event pages do not ask for that yes today, so most guests are reached by email.
- On a belt test, a student marked as not there is not Going and not Not paid. They are in Everyone, with "Did not come" by the name. A student who is only `eligible` has not signed up and is not listed.
- `event_messages` keeps the words and `event_message_sends` one row for each address, written before the message goes out. The same words for the same event within 12 hours are one message, so a second press, a retry, or a second device sends nothing twice. The row also keeps the children it was about, a student by id and a guest by name, so a child who cancels and signs up again does not get it twice. When another child of the family signs up later, the same words go to the same address about that child only. When nobody can tell if it went out, it is kept as unclear and not sent again.
- Email comes from the event's school and the reply goes there. A text to a family of another school that shares the number is filed at the family's own school, because that is where a reply to that number is filed. A family of the other brand has no school on that number, so the text is filed at the event's school, and `matchSender` in `inbound-match.ts` files their answer at the school that texted them last.
- An email can have pictures while `email_pictures` is on (see EMAIL-PICTURES.md). They are checked before the first family is sent anything. `messages[].pictured` has the words with the picture marks, and `picturesIn` names one email of that message this login may open, which is how the page shows them.
- Not covered: birthday parties, After School, and Go Ninja camp weeks, no-school days and Parents Night Out (`gn_sessions`). Their people are in other tables.
