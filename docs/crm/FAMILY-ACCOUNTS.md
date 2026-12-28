# Family accounts

Three parts, each with its own switch in `crm_feature_flags`. All start off, and off means the
family app and the API answer as before. SQL: `253_family_accounts.sql` (undo in `migrations/undo`).

| Switch | What it adds | Code |
|---|---|---|
| `family_logins` | A parent gives another adult a sign-in, newsletters, or both | `family-logins.ts`, `family-contacts.ts` |
| `message_choices` | "Messages and calendar": each sign-in chooses for itself, and gets a private calendar link | `message-choices.ts`, `class-reminder-emails.ts`, `family-calendar.ts` |
| `family_links` | "Add a family member who already trains here", and an adult leaving a family | `family-links.ts`, `family-money.ts` |

The emails and their wording: `family-account-mail.ts`. Pages leave a row, and the 5-minute timer sends it.

- A send that fails is tried again after 5 and 15 minutes, 1, 4, 12, and 24 hours. After that, or after two days, it is given up. **Family requests** lists every email that never went out.
- "Added", "removed", and "may we join your account" go out after an unsubscribe too. Only an address that bounced is held. The parent who pays also reads the changes of the last month on the profile page.
- One address gets one invite a day at most, whoever asks. A family has ten tries a day, and turning something on again counts.

## Added sign-ins

- A person on the contact list (`member_contacts`) can get a row in `family_logins`. Sign-in looks it up on every request (`parent-identity.ts`), so taking it away counts from the next one.
- They act as a parent: every student, bookings, and paying with the saved cards. They cannot add, change, remove, or choose a card, and they cannot place a hold. That stays with the parents on file.
- A parent can have children on two records. An added person sees the children of one of them. The page says which, and the same person can be added to the other one too.
- Paying parent: adds, removes, and may let somebody else do both. Another parent adds. A student never does. Nobody can remove the paying parent, who is not on this list.
- An email that somebody else in the CRM uses opens nothing (`needs_staff`). The parent sees the same "waiting" as always. Staff see it on Family requests. A student's own email on another account can never be allowed, because a parent sign-in opens every account its email is on.
- Two parents who each pay a part (`payment_splits`): only staff add a sign-in, and that person sees no payments, no price, and no bill date.
- Newsletters start after a yes from their own inbox, or after the first sign-in. A no is kept for the address: a parent, staff, or a first sign-in cannot undo it, and nobody asks again. A yes takes back an earlier unsubscribe, but never a stop that staff set or an address that bounced.

## Messages and calendar

- Never chosen means what happened before. Nobody gets a reminder who did not turn it on.
- Reminders need four things: this switch, scheduled sending in Settings, email delivery, and `AUTOMATION_DELIVERY_ENABLED`. When one is off, the page says reminders have not started.
- They go out from 4 to 8 PM Chicago for tomorrow's classes, one for each student, class, and address. The booking is read again right before each email. Each one is claimed in `class_reminder_claims` first, so two timer runs cannot both send it.
- A scheduled newsletter asks again right before each copy. Somebody who said no or was removed since then is skipped, and the row says why.
- A "no" to newsletters counts even when the switch is turned off later.
- The calendar link: the database keeps a hash and a random part, never the link. Each read looks the sign-in up again. After `CRM_TOKEN_SECRET` changes, a link keeps working, but the page cannot show it again and offers a new one.

## Family links

- The answer is always the same. Five tries a day for one sign-in, and five for one student.
- The other account's own adult answers. A student of 18 or older answers for themself, from their own email. A name or birthday that found nobody does not block a corrected one.
- Whoever asked never counts as the yes, also with another address of theirs. A parent there who has not said yes always sends it to staff, and can still say no until staff finish it.
- Only an adult with no email, who is the only student there with one parent of the same name, can answer as that parent. Staff confirm it is one person.
- Joined by itself only when nothing is in the way. Otherwise it waits on **Family requests** (People menu). Red items must be settled first. The others need a look.
- A bill can move only when both accounts already pay with the very same saved card, because one household pays each school with one card.
- After a join the old parents are taken off (`family_link_requests.detached` keeps who). A GymDesk load does not put them back. A student with an email of their own still signs in and sees only themself. The join undoes itself if any old sign-in would see more.
- Photos and event sign-ups go with the student, so an email about a waitlist spot reaches the household they are in now. Event payments stay on the old record. From the contact list only emergency and pickup contacts come along, with phone and email hidden. The rest stays on the old record, and the request says who.
- An adult who leaves is kept apart from the old parents in the same way.
- When staff merge two records with their own tool, everybody on the contact list comes along and keeps their sign-in.
- There is no undo button for a join. Use `detached` and the household history in `profile_audit`.

## Turning on

1. Run SQL 253. 2. Release the CRM. 3. Release the website (allowed calls and two pass-through addresses).
4. Approve the wording. 5. Turn on one switch at a time: `message_choices`, `family_logins`, `family_links`.
