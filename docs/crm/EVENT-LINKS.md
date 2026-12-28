# Event links

Each event has one public link, `https://lvlupma.com/events/<slug>`. A family opens it in any browser, signs up, and pays there when the school takes payment online.

## Where the link comes from

- Publishing an event saves its link. A new draft made by staff has one from the start, and it follows the name and the date until the event is published. The link is the name and the date, like `parents-night-out-2026-12-04`. If that is taken, the next one ends in `-2`, then `-3`.
- Once the event is published the link never changes: not when the name or the date is edited, and not when the event goes back to a draft. Publishing writes `event_published` to `audit_log`, which is how an edit knows. A draft's link does not open.
- `migrations/251_event_links_backfill.sql` gives a link to coming events that were loaded or published before this. Run it once, by hand, after the new Worker is live. It is safe to run again, and `migrations/undo/251_event_links_backfill.sql` takes back only what it added.
- Staff screens show the link the server sends. They never make one up. With none, they say "No link yet. Publish this event to get one."

| Event | Link |
|---|---|
| Go Ninja camps, no-school days, Parent Night Out | None here. Families book on goninja.net. One with a link from before answers `409 book_on_goninja`, and the public list gives no link for it |
| Private lessons and birthday parties | None here. One with a link from before answers `404`, and it is not in the public list. A published event cannot be renamed into one |
| Members-only events and belt tests | Migration 251 leaves them out. If one has a link, a guest is told to sign in to the member app |
| Everything else | Yes, both brands |

The rules are in `src/event-share.ts`. Migration 251 repeats them in SQL.

## Who can sign up

- **Members only** is a box in the staff event editor. It saves `events.audience`. An event that is a belt test (by type, by `rank_advancement`, or by a name like "Belt Test", "Rank Test", "Testing Cycle 1", "Midterm", or "Test 4") is members only however the box is set.
- For those events the server refuses a guest, and refuses a typed student id. Only the student's own login works.
- An event with a price of 0 is free online for anyone with the link. The staff screen says so.
- A canceled event answers `409 cancelled`, "This event was canceled." Someone who paid before it was canceled can still look up their order.
- One child takes one spot. A free sign-up looks for the same email and the same child, the way a paid one does, so a parent who types their own name another way, or a guest staff added first, is not counted twice.
- An unknown link is `404`. The made-up practice events are only used by a page with no database.

## Several children

One sign-up can bring up to 6 children, each with a name and an age. Each child takes a spot and pays the event price. It is all or none: with fewer spots than children, nothing is booked and nothing is charged. A paid sign-up is one charge and one email. A promo code counts as one use.

The page shows "Add another child" only when the server sends `maxChildren`, so the page and the Worker can be released in either order.

## The page

`preview/event.html`, `ui/event-page.js`, `ui/event-page.css`, and `ui/event-pay.js` for paying. The look follows the location, not the brand column: `goninjaW` and `goninjaV` are red, black, and white with only the Go Ninja logo. People are told to text the school, never to call. The numbers are in `src/school-senders.ts` and `ui/event-pay.js`.

## API

No token is needed. A family's own login is used when it is sent.

| Method | Path | |
|---|---|---|
| GET | `/v1/public/events/{slug}` | The event |
| POST | `/v1/public/events/{slug}/quote` | Price check |
| POST | `/v1/public/events/{slug}/book` | Free sign-up, or the waitlist |
| GET | `/v1/public/events/{slug}/pay-config` | What the card form needs |
| POST | `/v1/public/events/{slug}/pay-quote` | Total with the card fee. `people` is 1 to 6. `short` is the number of spots when there are fewer than that |
| POST | `/v1/public/events/{slug}/pay` | Sign up and pay |
| GET | `/v1/public/events/{slug}/orders/{key}` | How a payment ended |

One child is `child` and `age`. Several are `children: [{ "name": "Casey Sample", "age": 9 }, ...]`. Refusals: `bad_children`, `too_many_children`, `same_child`, `event_full`, `tier_full`, `members_only`, `book_on_goninja`, `cancelled`.

Writing is behind `EVENT_PUBLIC_BOOKING_ENABLED` and `EVENT_REGISTRATION_ENABLED`. Paying also needs the school's row in `event_payment_settings`.

Birthday party guest RSVPs use this same `/events/<slug>` path. The host's private list is a different token URL. See [PARTIES.md](PARTIES.md).
