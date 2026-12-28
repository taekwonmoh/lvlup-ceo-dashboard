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
| 3 | The same parent phone; a card with the same brand, last four digits, and expiration |
| 2 | The same parent name; a parent who trains on the other account; the same address; the emergency contact is the other parent |
| 1 | The same bank digits; the same last name; an event or classes booked together |

- **Sure**: 5 or more, and no sign-in would see more than it does today. **Likely**: 3 or more. **Maybe**: 2.
- A last name alone never counts. School, staff, and office emails and phones never count. Neither does anything that more than five accounts share (eight for an email).
- **Ask first**, whatever the points: different parents, two parents who each pay a part, an adult with an account of their own, or a family that was kept apart before. Staff tick that they asked. Two parents who each pay a part cannot be grouped at all.

## What the join does

The check does the whole join in a transaction, looks at the result, and takes it back. The button
does the same and keeps it, and only if nothing changed since the check.

- The plan of the morning billing run is made before and after for the same bills. One difference in a price, date, credit, fee, or card stops the join.
- One account pays each school with one card. Two accounts that pay with different cards at one school are refused until staff give them the same default card. So is a student without a card who would start to pay with the other one's.
- Also refused: a payment that did not go through, one that is being taken, a waiting referral reward, and a credit for a whole family when the other account has bills.
- Parents, saved cards, sign-ups, waivers, notes, holds, and contacts come along. Payments, receipts, sent messages, and referral codes stay under the old account, which points to the new one. The pages that show them already follow that.
- A contact on the account of one student stays with that student. A no to photos or phone check-in from one account counts for all.

## Undo

For 30 days. It puts the same rows back. It refuses, with the reason, when a saved card changed, a student moved on, the account was grouped again, a membership covers students of both, or a payment since then would change a bill.

## Turning on

1. Run SQL 260. 2. Release the CRM. 3. Look at the list with the owner. 4. Turn on `family_groups`.
