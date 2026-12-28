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
