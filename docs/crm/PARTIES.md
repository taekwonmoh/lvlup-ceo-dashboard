# Birthday party RSVPs

Families who book a birthday party can see who has RSVP'd any time before the party starts. This replaces the GymDesk guest-RSVP flow for the **January 1, 2027** cutover. February 2, 2027 is not the booking date. It is only a fallback morning for tuition drafts.

`PARTY_RSVP_ENABLED` stays `0` in `crm/worker/wrangler.jsonc`. `PARTY_HOST_VIEW_DAYS` is `7`. This build does not write a booking, does not charge a card, and does not send a message. Every party response has `persisted: false`, `charged: false`, `submitted: false`, and `sent: false`. Turning the flag on later still does not persist or send until a later change says so.

The sample names are the preview family (Jordan, Avery, Riley, Parker, and other Sample names). There is no live roster in this repo.

## Link choice

The guest RSVP reuses the public event link from [EVENT-LINKS.md](EVENT-LINKS.md).

| Brand | Guest RSVP |
|---|---|
| Go Ninja | `https://goninja.net/events/<slug>` |
| LVLUP | `https://lvlupma.com/events/<slug>` |

The slug is the birthday child's first name and last name run together, lowercase, with no spaces: `averysample`. That is the GymDesk shortened alias (`firstnamelastname`) in the event-slug alphabet. If that link is already used, the next one ends in `-2`, then `-3`.

The host list is not on that link. It is `https://goninja.net/party-host/<token>` or `https://lvlupma.com/party-host/<token>`. The token is unguessable and is not derived from the slug, so forwarding the RSVP link does not open the guest list. A member who is the host also sees that same list in the member app.

The websites should keep serving `/events/<slug>` as [EVENT-LINKS.md](EVENT-LINKS.md) describes. When `event` is a party (or the party payload is what the slug returns), render the RSVP page instead of the paid Book form. Do not add a second public path for the guest form. The host path is the only extra route: `/party-host/<token>`.

Working previews:

- Guest RSVP: `crm/preview/party.html?slug=averysample`
- Host list: `crm/preview/party-host.html?token=samplehostavery8c2f19ab6d704e31aa`
- Live TEST or sandbox: add `?testApi=https://<worker>.workers.dev` (or `?api=` for a permitted origin). Sample data stays the default.
- Member app (bottom tabs): `crm/preview/member.html?person=avery&host=averysample#parties`
- Staff list (bottom tabs): `crm/preview/staff.html?parties=list`

The tokens in those links are preview fixtures. They are not live secrets.

## What a booking creates

A booked party has the host family, the birthday child, the school, the date and time, the package, the guest capacity, and the brand. Brand follows the school. `goninjaW` and `goninjaV` are Go Ninja. The other four schools are LVLUP.

Guest capacity is **25** unless the package says otherwise.

| Package | Capacity |
|---|---|
| Ninja party | 12 |
| Ninja party plus cake table | 25 |
| Martial arts party | 16 |
| Martial arts party plus cake table | 25 |

The booking response includes the public slug, the host token, and the page copy. The older `POST /v1/public/goninja/bookings` route still writes a slot booking when a database is attached. This RSVP build does not add a write to that route. `POST /v1/public/parties` is the dry-run that returns the page and then forgets it. A following GET for that new slug is 404.

Sample parties that are already full use a smaller capacity (Morgan is 2, Eden is 1) so the waitlist and the contact-the-host message can be seen without twenty-five rows. Those numbers are on the booking, not a change to the package table.

## Guest RSVP

The page title is `RSVP for Avery Sample Birthday Party`. The headline is `Celebrate Avery's Birthday at Go Ninja!`. LVLUP uses the same shape: `Celebrate Riley's Birthday at LVLUP!`.

Go Ninja asks for an RSVP for each child taking part, and says socks are required and grip socks are sold on-site. LVLUP asks for an RSVP for each attendee participating in the party, and asks for comfortable clothing.

The form collects the child's first and last name, age, parent name, email, an optional allergy note, and the shared party guest waiver. The price is **Included**. There is no payment field. A phone number is rejected. A card or sandbox payment token is rejected.

Spots left are capacity minus confirmed RSVPs. A full party with `fullPolicy: "waitlist"` offers the waitlist. A full party with `fullPolicy: "contact_host"` shows "This party is full. Contact the host to ask about a spot." That message does not include the host's email or a phone number.

A guest can change or cancel their own RSVP with the token from the RSVP response, until the party starts. Cancelling a confirmed spot promotes the oldest waitlisted child. No message is sent about that.

RSVPs close when the party starts (`rsvp_closed`).

### Waiver

`requiredPartyWaivers(context)` in `crm/src/party-waiver.ts` calls `requiredWaivers` from the shared library. A guest gets the Party Guest Waiver (`birthday_waiver_guest`, template `party_guest`). A Go Ninja host gets the Go Ninja Membership Waiver (`birthday_waiver_host`). A LVLUP host gets the LVLUP Membership Waiver. `acceptPartyWaiver` runs the shared signer and stores the template version and document hash on the RSVP result. The public RSVP page scrolls that waiver and asks for initials on marked sections. The signer draws on the pad or types a name, then accepts the electronic-signature consent. A stroke that is too short is refused. The sample record keeps a PNG when the signature is drawn. It is not a second waiver system. See [WAIVERS.md](WAIVERS.md). The consent text is sample wording and is not legal advice.

## Host list

The host sees a live list from the booking until the start time:

- child first name and last initial (`Quinn S.`)
- age
- waiver signed or missing
- an allergy flag, not the note text
- RSVP time in America/Chicago
- totals: RSVP'd, capacity, waivers missing

The page has **Share RSVP link**, a QR code of that same public link, and a reminder the host can copy and then text or email themselves. The share target is the public `/events/<slug>` link, not the host token. Parent emails, parent names, and phone numbers are not on this page. There is no `sms:` or `tel:` link.

At the start time the list becomes read-only. It expires `PARTY_HOST_VIEW_DAYS` after the start (default 7, overridable per booking from 0 to 60). An expired token is `410 host_link_expired` and the guest list is not returned.

The member app shows the list when `hostMemberId` is the signed-in student. Jordan Sample, the sample parent, sees Avery, Riley, and Parker. Booking a party from the member app creates the RSVP page in the preview and opens the host list. That copy lives in this browser only.

## Staff

Today, upcoming, and started-but-not-expired parties show RSVP counts. The detail has the full guest list: child name, age, parent name, email, allergy note, waiver, and time. Check-in and waiver sheets are on that page and can be printed. Printing does not send anything.

**Preview party-guest leads** marks confirmed guests for the existing `lead_party_guest` workflow (`party_guest` tag, subject "Thanks for celebrating with us"). The response is `sent: false`, `persisted: false`, and `delivery: "not_sent"`. There is no send button. The per-school follow-up stays manual until a later change turns delivery on, and this build cannot turn it on.

## API

Local base URL is `http://127.0.0.1:8787`. Public routes do not require a token. They read the sample catalog. They do not write Postgres.

| Method | Path |
|---|---|
| POST | `/v1/public/parties` |
| GET | `/v1/public/parties/{slug}` |
| POST | `/v1/public/parties/{slug}/rsvp` |
| POST | `/v1/public/parties/{slug}/rsvp/{token}` |
| POST | `/v1/public/parties/{slug}/rsvp/{token}/cancel` |
| GET | `/v1/public/party-host/{token}` |
| GET | `/v1/public/party-booking/rsvp/{slug}` |
| POST | `/v1/public/party-booking/rsvp/{slug}` |
| GET | `/v1/public/party-booking/host/{token}` |
| GET | `/v1/parties/rsvp` |
| GET | `/v1/parties/rsvp/{id}` |
| GET | `/v1/parties/rsvp/{id}/sheets` |
| POST | `/v1/parties/rsvp/{id}/leads` |

Staff routes need a staff or admin token. A guardian is `403`. A phone field is `400 phone_not_accepted`. A payment field is `400 payment_not_accepted`.

While `CRM_PARKED=1`, public party paths stay closed unless `CRM_PARKED_ALLOWLIST` contains the opt-in token `public-party`. That token is not a Worker binding. Production stays parked with no public party access unless someone adds that token. Staff `/v1/parties` routes stay on the allowlist either way.

## Schema

`crm/migrations/026_party_rsvp.sql` adds capacity, brand, slug, host-view days, and the host-token hash on `party_bookings`, plus `party_rsvps` and a one-row `party_rsvp_settings` (default capacity 25, host list 7 days). The ordered copy is `crm/supabase/migrations/20261201000026_party_rsvp.sql`. Do not apply either file to a live database. RLS is on. There is no anon policy and no policy that opens these tables. The RSVP table has no phone column. `parent_email` is for staff. The host list does not read it.

## GymDesk parity

| GymDesk today | This build |
|---|---|
| Paid birthday party booking | Still the party booking. The guest page is a separate free RSVP. `charged` stays false. |
| Staff add a $0 guest RSVP on that session, capacity 25 unless the package says otherwise | Created with the booking. Default 25. Package capacities are in the table above. |
| Each guest child RSVPs and signs the waiver | Child, age, parent name, email, optional allergy note, shared party guest waiver with initials and a drawn or typed signature. No payment. |
| Staff shorten the link on the branded domain, alias `firstnamelastname`, and email it | `goninja.net/events/averysample` (or `lvlupma.com`). The host copies the link or the reminder. Nothing is emailed. |
| Page title `RSVP for [First Last] Birthday Party` | Same title. |
| Headline `Celebrate [First]'s Birthday at Go Ninja!` | Same headline. LVLUP names LVLUP. |
| Go Ninja: RSVP for each child, socks required, grip socks sold on-site | Same sentences. |
| LVLUP: each attendee participating, comfortable clothing | Same sentences. |
| After the party, a LEAD - PARTY GUEST follow-up per school | Staff can preview the `lead_party_guest` tag. It is not sent. |
