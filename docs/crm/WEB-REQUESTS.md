# Requests from the two websites

What goninja.net and lvlupma.com hand to the CRM besides a booking: a question, a name, where a sale came from, a party payment that did not go through, and a guest who wants news. Migration 262. Every part has its own switch, and every switch starts off. While all are off, nothing on a staff page or a family page changes.

**Nothing here sends a message to a family.**

| Switch (`crm_feature_flags`) | What it turns on | Code |
|---|---|---|
| `goninja_ask` | The Ask Go Ninja form | `src/gn-ask.ts` |
| `website_names` | Names from lvlupma.com: chat, parent guide, backup booking form | `src/web-names.ts` |
| `order_sources` | Saves the ad or link of a party or camp payment, and shows the table | `src/order-source.ts` |
| `party_unfinished` | "Not finished" on the Parties page | `src/party-unfinished.ts` |
| `party_news` | The news box on the party guest page | `src/party-news.ts` |

`src/web-leads.ts` saves a request for all of them. `src/web-requests.ts` is what staff read. `ui/web-asks.js` draws it.

## One family, one lead

The same phone or email at the same location within 30 days goes on the open lead. Another location, a lead that is lost or enrolled, or an older one is a new lead. What is already on a lead is never written over: its phone, email and name, the ad it came from, and the note of the staff. What was typed each time, with its own ad tags, is in `web_requests`, and the card of the lead shows the last three.

The note of the lead gets one short line for a day, like "Dec 28: Asked on goninja.net". When there is no room for it in the 1000 letters of a note, the line is left out and nothing is cut. A known lead gets the ad of the request only when no ad was saved on it before.

A yes to texts is saved on the lead with the time and the exact words, and only when the phone that was typed is the phone on the lead.

## Ask Go Ninja

Called by the browser on goninja.net.

`GET /v1/public/go-ninja/ask/form` answers `{ on: true, form, textWords }` or `{ on: false }`. `textWords` goes beside the box for texts, letter for letter.

`POST /v1/public/go-ninja/ask`

| Field | |
|---|---|
| `key` | 16 to 64 letters, digits, `-` or `_`. The same press again has the same key |
| `form` | The stamp from `GET form`. Good from 3 seconds to 12 hours after it was made |
| `website` | The box nobody sees. Anything in it: `{ ok: true }`, and nothing is saved |
| `locationId` | `goninjaW` or `goninjaV` |
| `kind` | `camp`, `group`, `movement`, `party` or `other` |
| `about` | The week or program, up to 120 letters |
| `name`, `phone`, `email` | All needed |
| `childAge` | 1 to 17, or empty. Not used for a group |
| `groupSize`, `groupDate` | For a group. 1 to 500, and `YYYY-MM-DD`. Both may be empty |
| `message` | Up to 300 letters |
| `texts` | `true` only when the box was ticked |
| `utm` | `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `gclid`, `gbraid`, `wbraid`, `fbclid` |

It answers `{ ok: true }`, the same for a new family and a known one, or `{ ok: false, error: { code, message }, field }`. Codes: `off`, `wrong_site`, `press_again` (get a new stamp and send again), `busy`, `bad_key`, `bad_location`, `bad_name`, `bad_phone`, `bad_email`, `bad_childAge`, `bad_groupSize`, `bad_groupDate`, `too_long`, `card_not_allowed`.

Limits: 6 in 10 minutes and 12 a day from one place, 4 a day for one phone and for one email, 40 an hour for one location.

Staff get one email at the family email of that location in Settings, or contact@letsgoninja.com. If that email fails the request is still saved and still on Today.

## Names from lvlupma.com

Called by the server of lvlupma.com, never by a browser.

`POST /v1/public/website/name` with `Authorization: Bearer <secret>`

| Field | |
|---|---|
| `key` | 16 to 64 letters, digits, `-` or `_`. Send the same key when you try again |
| `source` | `chat`, `free-guide` or `booking-backup`. Use `booking-backup` for a call request the CRM did not answer, too |
| `school` | Waunakee, East Madison, Verona or DeForest. `east-madison` is fine |
| `name`, `email`, `phone` | A phone or an email is needed |
| `program`, `childName`, `childAge`, `preferred`, `message` | May be empty |
| `texts`, `consentWords` | A yes counts only with the words the family saw |
| `maybe` | `true` when the family may be booked already |
| `utm` | As above |

`{ ok: true }`, or 401 (secret), 409 `off`, 400 (`bad_key`, `bad_source`, `bad_school`, `no_contact`, `card_not_allowed`), 429. The guide makes a lead only. The chat and the backup form also make a call on Today.

The website must not wait for this or show an error when it fails. Its own email and its own copy stay as they are.

**The secret.** Make a long random one. Put it in the Cloudflare settings of lvlupma.com. The CRM keeps only its SHA-256, so there is no new Worker setting:

```sql
insert into web_doors (name, secret_sha256) values ('lvlupma.com', '<64 letters: the SHA-256 of the secret>')
on conflict (name) do update set secret_sha256 = excluded.secret_sha256;
```

Never put the secret in a repository. To change it, run this again and change the setting in Cloudflare.

## Where a sale came from

The page adds `utm` to the body of `POST /v1/public/party-booking/pay` and `POST /v1/public/camp-booking/pay`. It is taken out before the payment code reads the body, and saved on the order afterwards. A tag cannot change a price, refuse a payment, or change the answer.

`source` is `google`, `meta`, `website` (no tag), or the name in `utm_source`. A payment from before the switch shows as "Not saved". The table is on the Ads page, and at the end of the Leads page on the Go Ninja side. Money is shown only to a login that sees the money of those locations: what was paid, with card fees, less what went back.

## Parties not finished

Saved only when a parent pressed Pay and did not get the party: the card was declined, somebody else had just taken the time, or the payment did not go through. Name, phone, email, and the time they wanted. No card and no amount. A family that already has that time, or whose payment for it is still being checked, is not on the list, so a second press of Pay never looks like a party to sell. The row goes when the family books after the last try, online or at the desk, and it is deleted 30 days after the last try. "Called" takes it off the list until they try again.

## News for party guests

While the switch is on, `GET /v1/public/party-booking/party/:code` has `news: { words }`. Show a box that is not ticked, with those words, and send `news: true` with the answer when it is ticked. Without the tick no lead is made. It is a yes to news, not to texts.

## Turning a part on, and back off

```sql
update crm_feature_flags set enabled = true where key = 'goninja_ask';
```

1. Run migration 262. It is safe with the Worker that is live now.
2. Deploy the Worker and the staff pages.
3. For `website_names`, save the secret first (above).
4. Turn on one switch at a time and look at Today.

The staff pages say that this did not load only after the server said, since the page was opened, that a switch is on. While every switch is off, an outage of the CRM shows nothing new.

`enabled = false` stops that part at once. `migrations/undo/262_web_requests.sql` takes it all back. It stops while a switch is on or a request is stored.
