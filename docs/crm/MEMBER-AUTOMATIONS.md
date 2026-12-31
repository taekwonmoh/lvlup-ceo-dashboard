# Automatic messages for members

Messages and staff tasks from the first day of a membership to about day 90, class milestones, sparring gear, and upgrades. LVLUP schools only. Go Ninja children never get one. Everything starts off.

## Where things are

| File | What |
|---|---|
| `crm/src/member-automation-words.ts` | Every word a family reads, the days, and the email page. No database. |
| `crm/src/member-automations.ts` | Who is due for what, the sender, staff tasks, and what a reply does. |
| `crm/src/member-automations-desk.ts` | Settings, the 14-day list, pause, "has gear", and the tasks on Today. |
| `crm/src/member-answers.ts` | The page behind "How is it going?". |
| `crm/ui/member-automations.js` | Settings, Automations, and the tasks on Today. |
| `crm/migrations/265_member_automations.sql` | One switch name and four tables. |

It sends the way the first-class follow-ups do: the 5-minute timer, one saved row for each message, and `sendMemberNotice`. The automation catalog only makes dry runs, so it is not used. No new timer and no new Worker setting.

## Before a message goes, all of this is true

1. The main switch `member_automations` is on, this school is on, and its group is on.
2. The owner read these exact words. When any word of a group changes in the code, that group stops until the owner reads it again. The old start day stays. A send-day change outside the gear group also stops that group. A change to the gear send days alone does not change the gear wordsMark, so a live gear group keeps sending.
3. The owner checked that GymDesk's own messages are off at this school.
4. The student joined, or earned the belt, after the latest of the three switches. Somebody who was a member before is not new. A plan with the word Trial in its name is not a membership. Turning a switch off and on again sets a new day, so students already on their path do not start again.
5. It is between 10 AM and 7 PM Central.
6. `AUTOMATION_DELIVERY_ENABLED` and email sending are on, and the CRM is live.
7. The school has an address, an email address to send from (`RESEND_FROM_<SCHOOL>`, `RESEND_FROM_LVLUP`, or `RESEND_FROM`), and replies reach somebody.
8. The membership is active: no trial, hold, cancellation, or past due payment in the family, and no hold or cancel request that waits for an answer.
9. Nobody in the family unsubscribed or said STOP, nobody wrote back within 120 days of a message, nobody answered "Not so good", and staff did not pause the family.
10. The family, and the address, got no other automatic message today, from here or from the first-class follow-ups. A run holds a short database lock on the address while it checks and claims. A sign-up link a person texted does not count. The rule is kept only on this side: see "The first-class texts" below.
11. A check-in is at least 7 days after the last one for that child.
12. The student never got this message before. Each one goes once for each student, also when the first day or the belt day is corrected later.

The family is read again right before each send. A message that is too late is left out for good, never saved up.

## Good to know

- Email first. Only "Book the next class" and the quiet "Week 1" can be a text, and only with a yes to texts on record and a text sender for the school.
- Brothers and sisters who are due the same words on the same day share one email. Otherwise the second waits for another day. That also holds when they are at two schools: the message that waited longest goes first. A guide is skipped only when the brother or sister in the same program had it.
- The voice comes from the membership, then the age, then the belt. When nothing says it, the student is listed as "Program not known" and gets nothing. The Mini Tigers voice comes only from the membership or the belt, never from the age, and never at DeForest.
- An adult reads their own email. When the name of the one who pays is the student's legal or preferred first name, they are the same person. With no birth date that student gets nothing and is listed as "Add the birth date". Under 18, or when the student's email is a parent's, the parent reads it.
- Classes a week come from the class limits list. Mini Tigers with no number there count as 1. For any other plan that is not on the list, no number is written.
- Months 2 and 3 have other words when the student came fewer than 4 times in the last 30 days (3 on one class a week). Those words thank nobody for coming.
- Tiger Leaders needs 4 classes (3 on one class a week). The task for staff comes when they have them, from day 26, and the invitation at least 3 days after that.
- Tiger Leaders and Athlete Development go out, and make their task, only where the school offers a plan of that kind. Tiger Leaders never goes at DeForest. Nothing names the price: the lead gives it. The Legacy invitation is not part of this sequence and cannot send.
- The plan message uses this school's own prices for the student's own plan on that day. Standard and Standard 3x are different plans. A 6-month prepaid row and a Yearly All-In row belong with the 4-week plan of the same size. When one of the three prices is missing, there are two of one kind for that plan, or the longer plan is not lower, nothing goes and the lead gets a task.
- An email goes to the paying guardian and to the second guardian when that guardian has an address on file. The same address is written once. A text still goes to one recipient.
- A plain thank-you does not pause the family. A question, a concern, or a reply that is not clearly thanks does.
- Belts count when staff or testing gave them. A belt typed on the profile, or from the GymDesk refresh, counts only when a lower belt is on record. A belt from the first import never counts, and neither does one the student already had, or a lower one than they had. Gear and Athlete Development count from the first Yellow Belt day.
- A belt with a later record that puts the student lower was a mistake. It sends nothing more, and its open tasks go away. When the real belt comes, it counts.
- Sparring starts at Camo Belt. The sizing task goes out on the Yellow Belt day. The gear messages go out 28, 38, and 48 days after that belt, so the gear is sized and ordered in time. No message may say that sparring starts at Yellow Belt. A test reads every wording for that. The one-month message names the two belts to Beginners and Adult students only. Tigers do not spar, so their one-month message says nothing about sparring or its gear. It still tells them about weapons. Tiger Leaders do spar. A student whose membership is Tiger Leaders reads that gear is needed when sparring starts, with no belt named, as before. A Tiger and a Tiger Leader in one family get this one message apart, because the words differ.
- Gear reminders stop when the student has "has gear", or bought a gear set in the Pro Shop, at the register, or in GymDesk.
- A message the email company refused is not tried again, because it may have taken it. The lead gets a task. A message that was still going out 15 minutes later is closed as "We do not know if it went", with the same kind of task.
- A reply pauses the family, and the lead gets a task. "Keep going" on Today or in Settings starts it again. A reply that was missed as it came in, for example while the main switch was off, gets its pause and its task from the timer. What a family writes more than 120 days after the last message is not an answer to it: it is in Messages, and nothing stops.
- Opening an answer link records nothing, because mail programs open links. The family presses Send. "Not so good" is on Today at once, and pauses the family until staff tap "Keep going" on that task. An answer task has that button as long as the family is paused, whatever the reason.
- The 14-day list plans the whole family, also a brother or sister at another school. After 7 PM it starts with tomorrow. It leaves out the days of a hold that is approved and starts later, and says so under "Who is left out, and why". Two family records with one email count as one family for the one-a-day rule.
- The first-class texts: with the first-class follow-ups off, the older "We missed you", "Thanks for coming", and "unfinished booking" messages do not look here first. A family with a member and a child who is trying a class can get one of those and one of these on the same day. We accept that. The "We missed you" text is about yesterday's class, so a day later it would be wrong. With the follow-ups on, a family with a member gets neither of the first two.
- Two children in different programs who join on one day get their own emails. The family then hears from us every day for about 10 days. The owner decides if that stays.
- Tasks are for the owner, ops, and the lead of that school. They name no staff.

## To change something

- Words: `member-automation-words.ts`. The owner has to read that group again. Gear send days can move without a new read, because the gear wordsMark still uses the days that were approved with the copy.
- A new message: add a line to `MESSAGES`, and a rule in `allowed()` if not everybody gets it.
- Tests: `test/member-automations.test.ts` and `test/member-automations-ui.test.ts`.
