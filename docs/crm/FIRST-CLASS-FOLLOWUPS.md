# First-class follow-ups

These journeys start only after a person reports the outcome. Staff mark Here or Did not come in the CRM. A scoped bot with `first_class.attendance` can record the same staff reply from Slack. Automatic check-in alone does not start them.

The switch is `crm_feature_flags.first_class_followups`. It starts off. No Worker binding was added. Existing automation workflows, including `book_attended`, `noshow_rebook`, `trial_kids`, `trial_adult`, and `trial_fitboxing`, stay disabled.

## What already existed

- Marking Here or Did not come records attendance, updates the lead, and puts the family on the staff call list.
- `runFirstClassMessages` can send after-class and missed messages when those school switches are on. Most of that wording is still unapproved.
- Program tags were not applied at first-class booking.

## Outcomes

| Outcome | What happens |
|---|---|
| Booked | Apply the program tag. |
| Here | Reapply the program tag. Thank-you email and SMS if that wording is approved. Start the kids, adult, or Fitboxing trial track. After one day with no family reply, create a staff task. |
| Did not come | Rebook email and SMS if that wording is approved. Staff task on day 2. Soft SMS on day 5 only if approved wording exists. Stop if they book again or start a membership. |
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

All lead and member records that share an email are one family. The email is trimmed and compared without regard to case. Once anyone on that email has a live membership, sales and trial follow-ups stop for every record on that email. The same check runs again before every scheduled message. When this switch is on, the existing after-class and missed scan also skips a family that already has a membership, and it does not send a second thank-you or rebook.

Follow-ups also stop when the family replies, rebooks, or enrolls. Opt-outs and quiet hours still apply. A repeated mark does not send the same message twice. Turning the switch on does not backfill classes that were already marked.

## Bot operator

1. Leave `first_class_followups` off until the owner turns it on.
2. A bot still needs `bot_access` and the `first_class.attendance` scope. See [BOT-ACCESS.md](BOT-ACCESS.md).
3. Record only a staff reply: Here, Did not come, or Undo. Do not mark from a guess or from automatic check-in.
4. A bot cannot send a family message. Approved wording goes out from the CRM after the mark, through the same send door as other first-class messages.
5. If the family already replied, rebooked, or enrolled, the next scheduled step stops.

## Message wording

Only owner-approved wording may be sent. The approved set is still the Dec 25, 2026 list in `APPROVED_WORDS`:

| Wording | Approved |
|---|---|
| Booking confirmation, child email and text | Yes |
| Reminder, child text | Yes |
| Did not come, child text (`missed_text:child`) | Yes |
| After-class thank-you email and SMS | No |
| Did not come email | No |
| Adult, Mini Tigers, Fitboxing, and two-child versions | No |
| Kids, adult, and Fitboxing trial follow-up copy from the automation catalog | No |
| Soft day-5 no-show SMS | Missing. No existing approved wording. |

Unapproved steps are stored and skipped. Invented text is not treated as approved.

## Release

Do not merge or deploy from this pull request.

1. Apply pull request 425 first: migrations 234, 235, 236, and 242. Keep `waiver_easy_sign`.
2. Apply `243_first_class_followups.sql` to the CRM database only. Do not apply it to Supabase project `xxyndswrierztzdbjvrd`.
3. Deploy the Worker. Do not add a Worker variable.
4. Leave `first_class_followups` off until the owner turns it on.
5. Do not turn on the old automation workflows to get these follow-ups.
6. Approve any missing wording before those messages can go out.
