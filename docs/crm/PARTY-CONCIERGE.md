# Party concierge (Kiki)

When a birthday party is booked and paid in the CRM, that party already has a free guest RSVP page. Capacity is 25 unless the package sets another number. Kiki, the party concierge bot, finds those new paid parties, creates the short link in the TinyURL account, and emails the host.

The CRM does not create TinyURL links and does not send the host email. The switch is `crm_feature_flags.party_concierge` and starts off. Bot access must also be on, and Kiki's credential needs the `party.concierge` scope for the party schools.

Turning the switch on records the start time. Parties paid after that moment can be queued. A party paid while the switch is on is not skipped just because Kiki has not called yet.

## What qualifies

A party is listed, and a single-party read succeeds, only when all of these are true:

- `payment_status` is `paid`
- `status` is `booked`
- it is not canceled
- `source` is not `gymdesk_import`
- it was created after the switch was turned on

Unpaid, imported, canceled, and older parties return not found. Brand comes from the school: only `goninjaW` and `goninjaV` are Go Ninja. LVLUP schools and any other location need Mike's review.

## Steps for Kiki

1. `GET /v1/bot/parties/ready` with the bot token.
2. `POST /v1/bot/parties/<id>/claim`. The answer includes a `claimToken` for this run. A second claim while that lease is open is refused, including a second claim with the same credential. Later writes must send that token.
3. `GET /v1/bot/parties/<id>` for the host name, host email, date, and guest RSVP link. The private host link is not returned.
4. Create the short link in the TinyURL account. Do not ask the CRM to create it.
   - Go Ninja: `https://goninja.live/` plus the family last name in lowercase and the party date as `MMDD`. If that alias is taken, add `w` for Waunakee or `v` for Verona.
   - LVLUP: a plain `tinyurl.com` link.
   - The destination is the guest RSVP page only.
5. Check that the short link opens that guest page, then `POST /v1/bot/parties/<id>/short-link` with the claim token.
6. Rename with `POST /v1/bot/parties/<id>/rename` when the title should change. The guest RSVP page and the host page show that title. The links stay the same.
7. `GET /v1/bot/parties/<id>/confirmation?claimToken=…` returns the saved Gmail template name and the short guest link. It does not return the old confirmation text or the private host link.
   - Waunakee: `Waunakee GoNinja Party Confirmation`
   - Verona: `Verona GoNinja Party Confirmation`
   - Put the short link in the email as plain text on its own line.
8. Before sending, `POST /v1/bot/parties/<id>/sending` with the claim token. That reserves the email. Then send from the Go Ninja Gmail account, then `POST /v1/bot/parties/<id>/emailed` with the same token.
9. LVLUP: do not send. The party waits for Mike's review. A send reservation requires `reviewedByMike: true` after that review.
10. If a step fails before the send reservation, `POST /v1/bot/parties/<id>/fail` with the claim token. That party can be claimed again.
11. If the lease ends, or `/fail` is called, after the send reservation, the party is held for review. Do not send again until a person checks whether the host already received the email.

## Operator review

A party in `needs_review` stays off the ready list. Check the Go Ninja sent mail.

- If the host already has the email, record it only after confirming the send. Do not send a second copy.
- If the host was not emailed, a person can clear the hold and let Kiki claim the party again.

## Title and links

The public guest link never includes the host code or the host page. Bot responses do not include the private host link.
