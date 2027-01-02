# Go Ninja birthday parties

Families book and pay for a party on goninja.net. Staff see every party on the party board. This is only for Go Ninja Waunakee (`goninjaW`) and Go Ninja Verona (`goninjaV`), and only for birthday parties.

A party is never saved without being paid. It was paid here by card, it was paid in GymDesk before the move, or an owner wrote down that it was paid another way.

## Turning it on

Two switches have to be on, and both start off.

| Switch | Where | Who |
|---|---|---|
| `PARTY_BOOKING_ENABLED` is `1` | The Worker's settings | With a release |
| `party_settings.booking_on` for the location | Party board, Settings | An owner |

An owner can turn a location on only when it can take cards through its own Authorize.net login, it has one active price named **Ninja Party** in `party_packages`, and at least one party time is open. The account row in `merchant_accounts` also has to be on the same side of Authorize.net as the Worker: `environment` is `live` when the Worker charges live cards. If they differ, there is no card form and the location cannot be turned on, because the test card form refuses every real card. To stop online booking at once, an owner turns the location off. Guest pages, host pages, and the desk keep working.

The price comes from `party_packages`: $299 in Waunakee and $279 in Verona, the same as the GymDesk booking pages on December 25, 2026. The card fee is the one set for the location's Authorize.net account.

## The rules, and where they are kept

| Rule | Value | Kept in |
|---|---|---|
| Families book online at least | 14 days ahead | `party_settings.min_days_online` |
| The desk can book sooner, for | $50 more when it is less than 14 days | `late_days`, `late_fee_cents` |
| Everything goes back when canceled | 21 or more days ahead | `full_refund_days` |
| Kept when canceled later | $100 | `cancel_fee_cents` |
| Children on the list | 20 included, 25 at most, $5 for each one above 20, paid at the party | `src/party-words.ts` |
| Age that takes a spot | 4 and up | `src/party-words.ts` |

Days are calendar days in Wisconsin. The birthday child counts, and so does a second one.

## How a party is paid

1. The family picks a time. The page asks for the total.
2. They fill in the form. The card goes from the browser to Authorize.net, which gives back a token. Our server never sees the card number.
3. When they press Pay, one database transaction takes the time and saves the payment attempt. Then the card is charged, once.
4. The answer decides what happens next.

Each press of Pay has its own key. The same key never charges twice, also when the page is reloaded or the button is pressed again. If the total changed by even a cent, nothing is charged and the page shows the new total.

## What each state means

A time (`party_slots`):

| On the board | In the table | Meaning |
|---|---|---|
| Open | `open` | Can be booked |
| Booked | `closed`, `booked` or `gymdesk`, with a party | A party has it |
| Being checked | `closed`, `paying` | A payment for it has no clear answer yet |
| Closed | `closed`, `staff` | Staff closed it. Only staff open it again |
| Closed, GymDesk | `closed`, `gymdesk`, with no party | Taken in GymDesk, and the party is not in the CRM yet |
| Not shown | `inactive` | An old sample time |

A payment (`party_orders`):

| Status | Meaning |
|---|---|
| `checking` | Nobody knows yet. The time is held and the card is not sent again |
| `paid`, with a party | Booked |
| `paid`, `needs_time` | Paid, but the time was gone. Staff have to give it a time |
| `declined` | Not charged. The time is open again |

## When a payment has no clear answer

This happens when the answer from Authorize.net gets lost. The family sees "Your payment is being checked. Do not pay again." The time stays held.

1. Open **Billing, Charges to check**. The payment is there, with its invoice number, which starts with `pty`.
2. Look up that number in the location's own Authorize.net account.
3. If it was approved, choose that it was charged and type the transaction number. The party is booked right away, and the family's page shows it.
4. If it is not there, or it was declined, choose that it was not charged. The time opens again. Tell the family they can book again.

Do not take a second payment before this is settled. If Authorize.net sends its own notice first, the party books itself.

If money arrives for a time that somebody else has by then, the board lists it under **Paid without a time**, and staff get a task. Call the family, then pick a new time for it there. It never makes a second party. If you give the whole payment back instead, it leaves the list and the task closes. It cannot be given a time after that.

## Canceling and refunds

Canceling a party moves no money. It works out what goes back: everything the family paid, with the card fee, minus what is kept. The party then stays under **Refunds owed** until the ordinary refund in Transactions is done. A manager can type another amount to keep.

A refund of a party that is still booked asks what happens to it, from every page: cancel the booking, and open the time or keep it closed, or keep it on the schedule. The money goes first. See "A refund asks what happens to the booking" in `BILLING.md`.

The order does not matter. If an owner refunded first, that amount is taken off, and the party page and the cancel form say how much was given back already. When nothing is left, there is no refund button.

A refund that is not finished counts too: one that is still being saved, one that Authorize.net holds, and one without a clear answer. The page says which one it is, and the button for the rest waits until it is finished. When it turns out that it did not go through, its amount is back under **Refunds owed**.

The time a party leaves can be opened for others. If another time that is open, sold, or being paid for overlaps it, it stays closed, and the answer says so.

Two times that overlap can never both be sold. A time that is only closed blocks nothing. So after a party at an unusual start, such as 2:00 PM, is canceled, keep that time closed and open the normal ones around it. If 2:00 PM was opened again, close it first.

A time that GymDesk holds, or that was not clear in its list, blocks the times next to it until a manager looks. Look it up in GymDesk. If nothing is there, choose the time on the board and press **Nothing is there**. It stays closed, and the times next to it can be opened.

Adding a time every week follows the same rule. It also fills a day where the only thing in the way is a closed time, and the preview names those days. If nobody can have a party on one of them, close the new time after you add it.

Card refunds have their own switch in Billing. While it is off, the party page says so to an owner or manager. Everybody else is told to ask one.

A party that was paid in GymDesk or another way has no refund here. Give the money back where it was paid.

## Guests

The family that booked gets two links. One is for their guests. The other is their own page with the guest list.

| Link | Address | Who knows it |
|---|---|---|
| Guests | `goninja.net/p/smith0205`: the last name of the family that booked, and the month and day | Everybody they send it to. Anybody can guess it. |
| Host | `goninja.net/h/` and 12 random letters and numbers | Only the family that booked, and staff |

- Both are made once, when the party is booked or brought over. They stay the same when the party moves, is canceled, or gets another host name. So a party that moved keeps the first date in its guest link.
- When a name and date are taken, the letter of the school is added, then a number: `smith0205w`, `smith0205w2`, or `smith0205v` in Verona. This counts parties at both schools.
- Accents, hyphens, "Jr", and "III" are left out of the name. When no last name is left, a short word such as `rocket0205` is used.
- The long links from before, `goninja.net/party-rsvp#...` and `goninja.net/party-host#...`, keep working. A party without short links still shows them.
- The guest page shows the first names of the birthday children, the date, the time, the place, and how much room is left. It never shows a last name, a parent, an email, a phone, another guest, or the host link. Think of that before you add anything to it: a stranger can guess the address.
- Beside the guest link of a party that is still to come, **QR code** makes a picture to post or print. It only ever opens the guest link, never the host link. The page draws it itself (`crm/ui/qr-code.js`), so no other company is told the link. goninja.net has the same file as `js/party-qr.js`. Change both together.
- After 30 wrong links in ten minutes from one home or phone line, the short guest links do not answer there for a few minutes, not even the right one. After 300 wrong names from everybody together, no short guest link answers for a few minutes. Long links and host links always answer.
- **A stranger who guesses a guest link can also answer on it.** They can put invented children on the list. This is what limits it:
  - One home or phone line can add 12 children to one party in a day. After that the page says to call us. Two lines can still fill a list of 25, so look at a list that fills up fast.
  - To take invented children off: open the party, press **Change** on one of them, then **Take off the list**, then **Take off the whole answer**. Everybody who was sent together comes off, and whoever sent them cannot change it any more. A child who was on the list from GymDesk stays, the way GymDesk had it.
  - On a short link, a family that said yes in GymDesk has to use the email GymDesk has. With another email the child is on the list twice, the party is marked to be looked at, and the page never says that the child was listed already. Ask the family, and take one line off.
  - Somebody who knows the email of a parent and the name of the child can still answer for that family, and can see from the number of spots that the child was listed.
- A guest family adds each child and can change the list until the party starts.
- A guest family never sees other guests. The host sees first names, a last initial, ages, who signed, and that there is an allergy note. The host never sees another family's email, phone, or allergy words.
- A family that said yes in GymDesk answers once more on the new link. Each child takes over its own line on the list, by name, and on a short link only with the email GymDesk has. In the family's first answer, two more lines are taken: one with the same email, the same first name, and less of the last name, such as "Leo S", and one in the parent's own name when it is the only line with that email. The staff page then says what the line was called before.
- A line with any other name could be a brother or sister, so it is never taken, however close the names are. Both children stay on the list. The staff page says under the line nobody answered for that the same email answered for another child. Ask the family if it is the same child or one more.
- When a family changes its answer, each child keeps its own line, also when a name is fixed. If the fixed name is the one GymDesk has, that line is used, and the child is on the list once. If the family had answered for a brother or sister by mistake, that child goes back on the list as GymDesk had it.
- A family that answers again on another phone, with the same email and the same child, is told that the child is already on the list. Nothing is added.
- Some doubles cannot be seen by the CRM, such as another name together with another email. Before you ask a family to pay for more than 20 children, look for a child who is on the list twice and take the extra line off.
- What staff write about a child is a note from the desk. Only staff read it. A family never sees it or clears it, whoever answers for that child. What the family types is shown next to it. The family that booked sees only that there is a note.
- A note from the desk always names the child it was written for. If the line has another name now, the page says "This note was written for Ivy Sample, not for Leon Sample". Ask the family. Then press Change and choose who the note is about.
- When a party moves, the same links show the new time. When it is canceled, they say so.

The CRM sends no message to guests. The payment receipt still goes to whoever paid, while receipts are on.

Confirmation and reminder emails to the host stay off until all of these are true: `crm_feature_flags.party_host_emails` is on, `party_message_settings.cutoff_at` is set, the matching `party_message_templates` row is enabled, and `EMAIL_DELIVERY_ENABLED` is `1`. Bookings created before the cutoff, GymDesk imports, and canceled parties get none of these emails. Reminders use the existing 5-minute timer, at 9:00 AM America/Chicago unless `party_message_settings` says otherwise. Each school has its own invitation in `party_settings.invitation_url`. Verona's address stays 1155 Clarity Street, Suite 203, Verona, WI 53593. Migrations 317 and 318 add the switch, the cutoff, the send log, the invitations, and the template copy. They are applied by hand. Merging this change sends nothing.

**The look.** Everything a family or guest opens is on goninja.net. It carries the Go Ninja name, logo, red, black, and white, and nothing of LVLUP. The receipt does too: the sender is Go Ninja, and it gives (608) 602-4300. Set `RESEND_FROM_GONINJA` or `RESEND_FROM_GONINJAW` and `RESEND_FROM_GONINJAV` on the Worker. If only the shared `RESEND_FROM` is set, the sender's name still says Go Ninja, but the address is the shared one. The old party pages under `crm/preview/` only send people to goninja.net.

**Waivers.** An owner pastes the waiver for a location in Settings. Until then, the pages say that parents sign at the front desk, and nothing is marked as signed. Each save makes a new version, such as `2026-12-26-1`. A parent signs the version that is on the page. If it changed since they opened the page, they read the new one first. Every version's words stay in `audit_log`.

## Who can do what

| | Owner | School lead, ops | Front desk | Instructor |
|---|---|---|---|---|
| See the board and a party | yes | yes | yes | no email, phone, money, notes, or links |
| Book by card, change details, add guests | yes | yes | yes | no |
| Take off the $50, move, cancel, add or close times | yes | yes | no | no |
| Book a party that was paid another way | yes | no | no | no |
| Turn online booking on or off, change the waiver | yes | no | no | no |

Everyone sees only the locations on their login. Booking by card also needs the card payments switch on the login. Every change is saved with who made it. Signing out, or signing in as somebody else, clears every party that was open on that iPad.

## The code

| File | What it does |
|---|---|
| `src/party-book.ts` | The public booking paths |
| `src/party-guests.ts` | The guest page, the host page, and counting children |
| `src/party-staff.ts` | The party board |
| `src/party-orders.ts` | Charging, and what each answer does |
| `src/party-times.ts` | Settings, prices, and times |
| `src/party-words.ts` | Addresses, contacts, rules in words |
| `src/party-short.ts` | The two short links |

Public paths start with `/v1/public/party-booking/`. goninja.net calls them straight from the browser, so the Worker allows that website for those paths and no others. Staff paths start with `/v1/parties/`.

Paths from before this answer 410 and do nothing: everything else under `/v1/public/party-booking`, `/v1/public/goninja/slots` and `/bookings`, and the old staff paths. `party-flow.ts`, `party-flow-http.ts`, and the booking half of `parties.ts` are not reachable any more and can be deleted in a later release. `/v1/public/parties/<slug>` still answers with made-up sample parties and saves nothing.

Migrations: 210 (times and settings), 211 (payments), 212 (party details), 252 (short links), 317 (host email switch, cutoff, and send log), 318 (host email template copy). Each can run twice. The undo files are in `migrations/undo/`.

### Putting the short links live, and going back

The order matters, because a Worker from before the short links cannot open them.

1. goninja.net. It opens long links as before, and is ready for short ones.
2. The new Worker, without migration 252. It knows short links, but no party has one yet, so everybody still gets long ones. Its log says `party_short_links_failed` once for each party that is booked. That is expected now. Book one test party and look at it. Until step 3 you can go back to the Worker from before, and no family notices.
3. Migration 252, by hand. From this moment the parties to come have short links and families send them out.

**After step 3, never put a goninja.net from before the short links back either**, and never publish a branch of it that does not have them. There, every `/p/` and `/h/` address shows the front page.

**After step 3, never put a Worker from before the short links back.** Every `/p/` and `/h/` link would answer "This link does not work" until the new Worker is live again. Families who booked after step 3 have no other link. Go back to the Worker of step 2, or a later one. If an older one has to go live anyway, send each family that has a party soon its long links first.
