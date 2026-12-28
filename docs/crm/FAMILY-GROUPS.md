# Families to group

People who look like one family and sit on separate accounts, mostly from the GymDesk import. An owner
or a school lead looks at each one and presses "Group this family". Nothing is grouped by itself.

Switch: `family_groups` in `crm_feature_flags`, off. While it is off there is no menu line, and the CRM
is as before. SQL: `260_family_groups.sql` (undo in `migrations/undo`).

| Part | Code |
|---|---|
| Who looks like one family, and why | `src/family-groups.ts` |
| Before and after, the join, "Not a family", undo | `src/family-group-join.ts` |
| The page: People menu, `#families-to-group` | `ui/families-to-group.js`, `.css` |

## Which page to use

- **Families to group**: one home with two accounts. Every parent stays on the account.
- **Family requests** (`family-links.ts`): two homes, or a family that asked. The other parent answers, and is taken off the old account. A pair with an open request is not shown here. A pair that was told no is shown under "Ask first".
- Both join with the same function, `foldHousehold` in `profile-household-apply.ts`.

## How sure

The list is worked out fresh each time the page opens, so new sign-ups and imports are on it at once
(marked New for 14 days). Points:

| Points | Sign |
|---|---|
| 5 | The same parent email |
| 4 | One email on a parent and a student; the same saved payment method; the same student (name and birthday) twice |
| 3 | The same parent phone, unless the parents have different names; a card with the same brand, last four digits, and expiration |
| 2 | The same parent name; a parent who trains on the other account; the same address; the emergency contact is the other parent |
| 1 | The same parent phone with different parent names; the same bank digits; the same last name; an event or classes booked together |

- **Sure**: 5 or more, a last name in common (between the students, or a student and the shared parent), and no sign-in would see more than it does today. Sign-ins are compared letter for letter, students' own ones too. **Likely**: 3 or more. **Maybe**: 2.
- A last name alone never counts. School, staff, and office emails and phones never count. Neither does anything that more than five accounts share (eight for an email).
- A shared phone or email makes two parents one person only when their names allow it. An office phone, a coach's phone, or the other home's number never does.
- **Ask first**, whatever the points: different parents, a shared parent who works here, two parents who each pay a part, an adult with an account of their own, or a family that was kept apart before, also when one of the accounts is part of a third one by now. When A and C must be asked about, or are not a family, and B fits both, B is asked about too. Staff tick that they asked. Two parents who each pay a part cannot be grouped at all.

## What the join does

The check does the whole join in a transaction, looks at the result, and takes it back. The button
does the same and keeps it, and only if nothing changed since the check.

- The plan of the morning billing run is made before and after for the same bills. One difference in a price, date, credit, fee, or card stops the join.
- One account pays each school with one card. Two accounts that pay with different cards at one school are refused until staff give them the same default card. So is a student without a card who would start to pay with the other one's.
- Also refused: a payment that did not go through, one that is being taken, a referral reward that is not used up yet (also the free tuition payments of the referral links), and a credit for a whole family when the other account has bills.
- Payment emails go to the parent who pays. When that parent has no email on the account that stays (common after the GymDesk import) and one who came along has, the one with the email becomes the parent who pays. If a student's payment emails would still reach nobody, the join is refused.
- Every student's booking is checked before and after by the rules of their school. When money one account owes would block the other student, the join is refused with the amount.
- A student's own sign-in opens only that student, with nothing of the other account, and such a pair is never Sure.
- An added sign-in (FAMILY-ACCOUNTS.md) comes along. The page names who will see more, and the parent who pays gets the same email as when a sign-in is added. An undo puts the contact list back, and lets nobody back in who was taken off since.
- An account where two parents each pay a part, or did, is asked about and never joined. So is an adult who left a family account to have one of their own: staff move them on the profile.
- Names of students at a school the login cannot open are hidden in the reasons and questions too.
- Parents, saved cards, sign-ups, waivers, notes, holds, and contacts come along. Payments, receipts, sent messages, and referral codes stay under the old account, which points to the new one. The pages that show them already follow that.
- A contact on the account of one student stays with that student. A no to photos or phone check-in from one account counts for all.

## Undo

For 30 days. It puts the same rows back. Payments, refunds, receipts, and credits since the join go with the student they were for. It refuses, with the reason, when:

- a saved card changed, a student moved on, the account was grouped again, or a membership covers students of both;
- a parent who came along was taken off since, or somebody else pays now;
- a payment since then was for students of both, names no student, or was made with the other account's card;
- a bill would change.

## Turning on

1. Run SQL 260. 2. Release the CRM. 3. Look at the list with the owner. 4. Turn on `family_groups`.
