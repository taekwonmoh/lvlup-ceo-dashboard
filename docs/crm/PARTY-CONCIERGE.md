# Party concierge (Kiki)

When a birthday party is booked and paid in the CRM, that party already has a free guest RSVP page. Capacity is 25 unless the package sets another number. Kiki, the party concierge bot, finds those new paid parties, creates the short link in the TinyURL account, and emails the host.

The CRM does not create TinyURL links and does not send the host email. The switch is `crm_feature_flags.party_concierge` and starts off. Bot access must also be on, and Kiki's credential needs the `party.concierge` scope for the party schools.

## What qualifies

A party is listed only when all of these are true:

- `payment_status` is `paid`
- `status` is `booked`
- it is a host booking, not a guest RSVP
- it is not canceled
- `source` is not `gymdesk_import`
- it was created after the switch was first turned on

Existing imported parties are not queued. Turning the switch on does not backfill old parties, so hosts are not emailed twice.

## Steps for Kiki

1. `GET /v1/bot/parties/ready` with the bot token. Each row has the party id, brand, school, title, host name, host email, date, guest RSVP link, suggested alias, and whether the email can go out automatically.
2. `POST /v1/bot/parties/<id>/claim`. A second claim while the first is still open is refused. A failed job can be claimed again after the claim ends.
3. `GET /v1/bot/parties/<id>` for the host details needed for the confirmation. The guest link is `https://goninja.net/party-rsvp#<guest code>`. The private host code is not part of that link.
4. Create the short link in the TinyURL account. Do not ask the CRM to create it.
   - Go Ninja: `https://goninja.live/` plus the family last name in lowercase and the party date as `MMDD`. If that alias is taken, add `w` for Waunakee or `v` for Verona.
   - LVLUP: a plain `tinyurl.com` link.
   - The destination is the guest RSVP page only.
5. Check that the short link opens that guest page, then `POST /v1/bot/parties/<id>/short-link` with `{ "shortUrl": "https://goninja.live/sample0314", "destination": "https://goninja.net/party-rsvp#…", "alias": "sample0314" }`. A later rename keeps this same short link.
6. If the child's name is unknown, the title is `<Host Last Name> Family Birthday Party`. Rename with `POST /v1/bot/parties/<id>/rename` and `{ "title": "Riley Sample's Birthday Party" }`. The usual title is `<Child First Last>'s Birthday Party`.
7. `GET /v1/bot/parties/<id>/confirmation` returns the host email, subject, and the existing confirmation text. The short link is plain text on its own line.
8. Go Ninja: send that confirmation from the Go Ninja Gmail account, then `POST /v1/bot/parties/<id>/emailed`.
9. LVLUP: do not send. The party is marked for Mike's review. Recording a send requires `reviewedByMike: true` after that review.
10. If a step fails, `POST /v1/bot/parties/<id>/fail` with `{ "reason": "…" }`. Retry from the claim. If the host was already emailed, a second `emailed` call records the duplicate and does not ask for another send.

## Title and links

The public guest link never includes the host code or the host page. The confirmation email to the host may still include the host page, because that mail goes only to the host.
