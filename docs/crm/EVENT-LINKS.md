# Event links

Each event has one public link. Staff can edit the slug. A new event starts from the title and the date, for example `parents-night-out-2026-12-04`. The slug is lowercase letters, numbers, and hyphens. If that link is already used, the next one ends in `-2`, then `-3`.

| Brand | Link |
|---|---|
| LVLUP | `https://lvlupma.com/events/<slug>` |
| Go Ninja | `https://goninja.net/events/<slug>` |

The brand follows the host school. `goninjaW` and `goninjaV` are Go Ninja. The other four schools are LVLUP.

## January 1, 2027

Class booking and event booking move to this CRM on **January 1, 2027**. That includes the public event page. February 2, 2027 is only a fallback morning for tuition drafts if a billing shadow interval is not clean. It is not the day booking moves.

`EVENT_PUBLIC_BOOKING_ENABLED` stays `0` in `crm/worker/wrangler.jsonc`. This build does not write a registration and does not charge a card. A book response always has `charged: false`, `submitted: false`, and `persisted: false`. `enabled` is false while the flag is off.

## What the page shows

Banner with the transparent-background logo, title, date and time, school, price or **Included**, spots left, description, and Book.

- A guest enters a parent name, a child name, the child’s age, and an email. A phone number is rejected. If the event requires a waiver, the checkbox has to be checked.
- A signed-in member is prefilled. Book, then Confirm. That is two taps. A paid event’s second tap is the sandbox confirmation. No card number is collected.
- A paid event sends an Accept.js-style `opaqueData` token on the sandbox path. The response does not charge.
- A full event offers the waitlist instead of a seat.
- The confirmation screen can download an `.ics` file for America/Chicago.

Booking options on the event are capacity, member price and guest price (0 is Included), public or members-only, eligible programs, registration open and close dates, a waiver flag, and an optional promo code. `CAMP10` is the sample code: 10% off a summer camp. It uses the same quote rules as `quoteBooking` in `crm/src/pricing.ts`.

## API

Local base URL is `http://127.0.0.1:8787`. These routes do not require a token. They read the sample catalog. They do not write Postgres.

| Method | Path |
|---|---|
| GET | `/v1/public/events/{slug}` |
| POST | `/v1/public/events/{slug}/quote` |
| POST | `/v1/public/events/{slug}/book` |

Quote body: `{ "promoCode": "CAMP10", "buyer": "member" }`. Book body for a guest:

```json
{
  "guardianName": "Jordan Sample",
  "childName": "Parker Sample",
  "childAge": "8",
  "email": "jordan.sample@example.test",
  "waiverAccepted": true,
  "promoCode": "",
  "opaqueData": { "dataDescriptor": "COMMON.ACCEPT.INAPP.PAYMENT", "dataValue": "sandbox-preview-token" }
}
```

A member sends `memberId` instead of the guest fields. The sample ids are `riley` and `avery`. A paid book without a sandbox token is `400 payment_required`. A card number is `400 card_not_accepted`. A phone field is `400 phone_not_accepted`.

Staff still use `GET /v1/events` and `GET /v1/events/{id}/registrations`. The registration names in this build are generated samples, marked `sample: true`.

## How the websites serve `/events/<slug>`

Do not edit `lvlupma-website` or `goninja-website` for this change. When those sites pick up the page:

1. Add a route for `/events/:slug`.
2. Serve the page in `crm/preview/event.html` (styles in `crm/ui/event-page.css`, behavior in `crm/ui/event-page.js`). The working preview is `crm/preview/event.html?slug=parents-night-out-2026-12-04`.
3. Read the slug from the path and call `GET /v1/public/events/{slug}`.
4. On `lvlupma.com`, if `event.brand` is `goninja`, redirect to `https://goninja.net/events/{slug}`.
5. On `goninja.net`, if `event.brand` is `lvlup`, redirect to `https://lvlupma.com/events/{slug}`.
6. Leave the book button on the dry-run response until January 1, 2027, and until `EVENT_PUBLIC_BOOKING_ENABLED` is set to `1`. Even then, this build still returns `charged: false` and `persisted: false`.

The staff preview opens the same link from Today and from Schedule → Event details, with Copy link and a QR code drawn in the browser. The member event detail has Share with that same link.

Birthday party guest RSVPs use this same `/events/<slug>` path. The slug is the child's first and last name run together (`averysample`). The host's private list is a different token URL. See [PARTIES.md](PARTIES.md).

## Schema

`crm/migrations/025_event_public_links.sql` adds `slug`, `audience`, `eligible_programs`, `waiver_required`, `description`, `start_time`, and `waitlist_count` on `events`. The ordered copy is `crm/supabase/migrations/20261201000025_event_public_links.sql`. Do not apply either file to a live database. RLS is unchanged. There is no anon policy.
