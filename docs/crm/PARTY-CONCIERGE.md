# Party concierge (Kiki)

When a birthday party is booked and paid in the CRM, that party already has a free guest RSVP page. Capacity is 25 unless the package sets another number. Kiki, the party concierge bot, finds those new paid parties, uses the party's own short guest link, and emails the host.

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
4. A Go Ninja party has its own short guest link from the moment it is booked, such as `https://goninja.net/p/smith0205`. It is in `guestLink` and `shortUrl`, and `linkStyle` is `goninja.net`. Use it and go on with step 6. Only when `shortUrl` is empty, create one in the TinyURL account. Do not ask the CRM to create it.
   - Go Ninja: `https://goninja.live/` plus the family last name in lowercase and the party date as `MMDD`. If that alias is taken, add `w` for Waunakee or `v` for Verona.
   - LVLUP: a plain `tinyurl.com` link.
   - The destination is `guestLink` only.
5. When you created one, check that the short link opens that guest page, then `POST /v1/bot/parties/<id>/short-link` with the claim token.
6. Rename with `POST /v1/bot/parties/<id>/rename` when the title should change. The host page shows that title. The guest page does not, because its address can be guessed and a title often has a last name. The links stay the same.
7. `GET /v1/bot/parties/<id>/confirmation?claimToken=…` returns the saved Gmail template name and the short guest link. It does not return the old confirmation text or the private host link.
   - Waunakee: `Waunakee GoNinja Party Confirmation`
   - Verona: `Verona GoNinja Party Confirmation`
   - Put the short link in the email as plain text on its own line.
8. Before sending, `POST /v1/bot/parties/<id>/sending` with the claim token. That reserves the email. Then send from the Go Ninja Gmail account, then `POST /v1/bot/parties/<id>/emailed` with the same token.
9. LVLUP: do not send until the signed-in platform owner approves that email in the CRM. A bot cannot approve it. Approval is tied to the recipient, the short link, and the content. A rename or any of those changes clears the approval. Until then the party stays waiting and is not locked in review.
10. If a step fails before the send reservation, `POST /v1/bot/parties/<id>/fail` with the claim token. That party can be claimed again.
11. If the lease ends, or `/fail` is called, after the send reservation, the party is held for review. Do not send again until the owner checks whether the host already received the email.

## Operator review

The platform owner opens Settings → Bot access. Party emails that need a decision are listed there. A bot cannot open that list.

- `needs_review`: check the sent mail. **Mark already sent** records the send and does not send again. **Allow a retry** is only after confirming the host was not emailed. The CRM never resends an uncertain email on its own.
- LVLUP waiting for approval: the owner approves the current recipient, short link, and content. After that, Kiki may reserve and send.

## Title and links

The public guest link never includes the host code or the host page. Bot responses do not include the private host link.
