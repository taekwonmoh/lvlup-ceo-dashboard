# First-class follow-ups

These journeys start only after a person reports the outcome. Staff mark Here or Did not come in the CRM. A scoped bot with `first_class.attendance` can record the same staff reply from Slack. Automatic check-in alone does not start them.

The switch is `crm_feature_flags.first_class_followups`. It starts off. No Worker binding was added. Existing automation workflows, including `book_attended`, `noshow_rebook`, `trial_kids`, `trial_adult`, and `trial_fitboxing`, stay disabled.

## What already existed

- Marking Here or Did not come records attendance, updates the lead, and puts the family on the staff call list.
- `runFirstClassMessages` can send after-class and missed messages when those school switches are on. Most of that wording is still unapproved.
- Program tags were not applied at first-class booking.
- GymDesk first-class bookings were imported into the CRM. Those rows keep `bookings.source = 'gymdesk_import'` and `bookings.gymdesk_ref`.

## Outcomes

| Outcome | What happens |
|---|---|
| Booked | Apply the program tag. |
| Here | Reapply the program tag. Thank-you email and SMS if that wording is approved. Start the kids, adult, or Fitboxing trial track. After one day with no family reply, create a staff task. |
| Did not come | Rebook email and SMS if that wording is approved. Staff task on day 2. Soft SMS on day 5. Stop if they book again, reply, or start a membership. |
| Enrolled | Apply the program tag only. No thank-you, trial, or no-show follow-up. |
| Undo | Cancel pending follow-ups for that booking. |

Program tags:

| Class | Tags |
|---|---|
| Mini Tigers | `PROGRAM - MINI TIGERS` |
| Tigers | `PROGRAM - TIGERS` |
| Beginners, ages 8+, Kids & Teens | `PROGRAM - BEGINNERS` |
| Adult | `PROGRAM - ADULT` and `VOICE - ADULT` |
| Fitboxing | `PROGRAM - FITBOXING` |

Other `PROGRAM - *` tags on that profile are replaced. Unrelated tags stay.

## Family rule

All lead and member records that share an email are one family. The email is trimmed and compared without regard to case. Shared addresses include `leads.email`, `leads.secondary_email`, `guardians.email`, `guardians.secondary_email`, and `guardians.email_2`. Once anyone on that email has a live membership, sales and trial follow-ups stop for every record on that email. The same check runs again before every scheduled message. While the switch is on, the existing after-class and missed scan sends nothing, so that family is not messaged by it either. While the switch is off, that scan sends to the same families as before this feature: it reads only the switch, not the membership or the GymDesk hold.

Follow-ups also stop when the family replies, rebooks, or enrolls. Opt-outs and quiet hours still apply. A repeated mark does not send the same message twice. Turning the switch on does not backfill classes that were already marked.

## GymDesk transition

GymDesk still runs its own automations for families already in progress. The CRM does not read or write live GymDesk.

An imported first class still records attendance and still gets the program tag. It does not start a CRM thank-you, trial track, rebook message, day-5 text, or staff follow-up task. The same hold applies when that lead, or another lead on the same family email, has an imported booking, a `gymdesk_lead` source, or a GymDesk `external_ids` row. Rebooking a missed GymDesk class in the CRM does not start CRM follow-ups. If the hold lookup fails, nothing is sent.

While the switch is on, the existing after-class and missed scan sends nothing, so they are not messaged twice. While the switch is off, the hold changes nothing: the existing scan sends as it did before.

Staff of that school can place or release a hold from Today, under GymDesk follow-up hold, while `first_class_followups` is on. The email is stored trimmed and lowercase. A hold at one school still stops CRM follow-ups for that family at the other schools. School staff see and release only their own school's holds. The owner can see every school. A coach cannot place a hold. The owner can release automatic GymDesk suppression for one family. That does not restart old messages.

A text that waited overnight is checked again in the morning before it goes out: the switch, enrollment, a reply, a rebook, undo, a GymDesk hold, an opt-out, and approved wording.

A new first class booked in the CRM, with no import marker and no hold, can start the CRM follow-ups once the switch is on.

## Bot operator

1. Leave `first_class_followups` off until the owner turns it on.
2. A bot still needs `bot_access` and the `first_class.attendance` scope. See [BOT-ACCESS.md](BOT-ACCESS.md).
3. Record only a staff reply: Here, Did not come, or Undo. Do not mark from a guess or from automatic check-in.
4. A bot cannot send a family message. Approved wording goes out from the CRM after the mark, through the same send door as other first-class messages.
5. If the family already replied, rebooked, or enrolled, the next scheduled step stops.
6. An imported GymDesk booking, or a family on a hold, records the mark and the tag only.

## Message wording

Only owner-approved wording may be sent. `APPROVED_WORDS` is still the Dec 25, 2026 live set: child booking confirmation email and text, child reminder text, and child missed text. Those can still go out on the existing paths while `first_class_followups` is off.

Mike approved the rest of the first-class wording on Dec 27, 2026, including the day-5 text. That set is `FOLLOWUP_APPROVED_WORDS`. Existing live paths send it only when `first_class_followups` is on. The new journey sends the thank-you, missed, and day-5 messages only while that switch is on.

Fitboxing booking confirmation, after Mike's change:

`We'll loan you gloves, or you can bring your own or purchase ours before class.`

Day-5 text:

Child: `Hi Dana, just checking in. If Ava still wants to try a class, reply and we'll find a time that works. - Team LVLUP`

Adult: `Hi Dana, just checking in. If you still want to try a class, reply and we'll find a time that works. - Team LVLUP`

The trial catalog copy is approved as wording, and the workflows `book_attended`, `noshow_rebook`, `trial_kids`, `trial_adult`, and `trial_fitboxing` stay disabled. The new journey records the trial step and does not send the catalog messages, so a family does not get both the thank-you and a catalog after-class email.

Unapproved steps are stored and skipped. Invented text is not treated as approved.

## Release

Do not merge or deploy from this pull request.

Safe order across the open pull requests:

1. Apply pull request 425 first: migrations 234, 235, 236, and 242. Keep `waiver_easy_sign`.
2. Apply `243_first_class_followups.sql`. It widens the feature-flag check and keeps every key already on the table, including `newsletter_studio` if migration 250 already ran. A second run of 243 is safe.
3. Apply pull request 428 migration 250. That file now keeps `first_class_followups` on the key check.
4. A second run of 242 keeps every flag key already on the table, including `first_class_followups`.
5. Deploy the Worker. Do not add a Worker variable.
6. Leave `first_class_followups` off until the owner turns it on.
7. Do not turn on the old automation workflows to get these follow-ups.
8. Approve any missing wording before those messages can go out.
9. Leave GymDesk automations on for families already in progress until those journeys finish. Hold any family the import markers miss.
