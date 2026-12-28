# Release 3, the CRM side

For one person, from top to bottom. Stop at the first thing that is not as written here.

- CRM: branch `claude/crm-release3`. The families' app has its own branch, `claude/family-release3`.
- Every new switch starts off. Nothing here charges a card or writes to a family by itself.
- **Card billing is live. The timers matter more than anything else on this page.** The Worker from before the party release runs its daily jobs, billing among them, on every timer it gets. So the five minute timer may exist only together with a Worker that knows it. Going back starts with the timers, always.
- Not in this release: belt tests, moving a student to another household, split payments, holds on shared plans, the Go Ninja side of the CRM, and camps.
- No new environment variable, secret, or binding.

## 1. Before

1. Pick an evening after the last class. No deploy between 4:30 and 7:30 AM: billing runs at 6:00.
2. Open the pull requests. If main moved, merge main in and wait until every check is green again. **Do not merge yet: main is what the live pages are built from.**
3. The party release goes first. Its migrations are 198, 210, 211, and 212.
4. Take a Supabase backup.
5. Write down three things. Section 6 needs them: the version of the Worker that is live, its timers, and the last commit of main in both repos.

   ```
   curl -s https://lvlup-crm-api-prod.mike-moh.workers.dev/v1/health
   npx wrangler deployments list --name lvlup-crm-api-prod
   ```

6. Run these in the Supabase SQL editor. They only read. Keep every answer.

   | File | What to look at |
   |---|---|
   | `crm/docs/free-class-release/0-before.sql` | Rows 1 to 8 must say true. Row 19 says if 198 is in. |
   | `crm/docs/release-3/numbers-before-and-after.sql` | The money totals by school. See "Numbers that move" below. |

7. In a terminal, in the `crm` folder of the branch, with `CRM_DATABASE_URL` set to the live database. It only reads.

   ```
   npm run migrate:status
   ```

   The last line starts with "8 migration(s) pending". The eight are exactly 187, 188, 190, 192, 199, 200, 201, 202. **Do not run the command it suggests after that**: section 2 puts them in.

## 2. Database

The live CRM keeps working during and after this. Paste each file whole. Each saves everything or nothing. "lock timeout" means somebody was using the table: run the same file again. Each may run twice.

| Order | File | Migration | What it adds |
|---|---|---|---|
| 1 | `free-class-release/1-intro-credit.sql` | 187 | The $100 same-day credit, off |
| 2 | `free-class-release/2-free-class-booking.sql` | 188 | Free first classes, off |
| | `free-class-release/3-auto-check-in.sql` | 198 | Only when row 19 said no |
| 3 | `free-class-release/4-check.sql` | | Reads only. Every "ok" must be true |
| 4 | `free-class-release/5-verona-first-classes.sql` | | Verona's first classes, 12 rows |
| 5 | `release-3/4-money-per-school.sql` | 190 | Payments, school by school |
| 6 | `release-3/5-cycles.sql` | 192 | The five LVLUP cycles of 2027 |
| 7 | `release-3/6-class-limits.sql` | 199 | Classes a week, off |
| 8 | `release-3/7-membership-categories.sql` | 200 | Categories picked by hand |
| 9 | `release-3/8-new-card-at-the-desk.sql` | 201 | New cards at the register, off |
| 10 | `release-3/9-weekly-classes.sql` | 202 | Weekly classes that keep going, off |
| 11 | `release-3/10-check.sql` | | Reads only. Every "ok" must be true, or the new Worker does not go up |

Two things to know.

- 188 looks at the class names once, the first time it runs. At the four LVLUP schools it marks the known first classes. Any other class with the old open mark loses it. The old marks are only in the backup.
- `docs/crm/class-limits-check.sql` lists membership and class names the lists of 199 do not know. It reads only. It matters before somebody turns class limits on, not today.

## 3. The Worker, with its timers

1. Copy the private config into the folder of the branch. It is not in git.

   ```
   cd <the folder of the branch>/crm
   cp /Users/mikemoh/COWORK/lvlup-ceo-dashboard/crm/worker/wrangler.production.jsonc worker/
   ```

2. In the copy, the timers must be exactly these three:

   ```
   "crons": ["0 11 * * *", "0 12 * * *", "*/5 * * * *"]
   ```

   The first two are 6:00 AM in summer and in winter. The Worker lets only the right one work, and each day's billing runs once. The third checks students in and sends free class messages. It never bills.
3. `git status --short` shows nothing, and `git rev-parse HEAD` is the commit with the green tests. Write it down.
4. Try it without deploying. `--keep-vars` must always be there, or every live variable is deleted.

   ```
   npx wrangler deploy --dry-run --config worker/wrangler.production.jsonc --keep-vars --var CRM_BUILD_VERSION:$(git rev-parse HEAD)
   ```

5. Deploy: the same line without `--dry-run`. You see `lvlup-crm-api-prod` and three timers. Write down the new version id.
6. `/v1/health` shows the commit from step 3. Another one means the new Worker is not live: stop. `charges`, `mode`, and `staffRefunds` are as before.
7. Watch the Worker log for ten minutes. There is no `daily_job` line, no `timer_failed`, and no `failed` line.

The pages from before this release keep working with the new Worker.

## 4. The pages

1. Merge the CRM pull request. The staff CRM and the dashboard go live together. Every page file has one new version tag, so no old file is mixed in.
2. Open the CRM once as an owner and once as the front desk. Section 5 says what is new.
3. **LVLUP cycles, before January 2.** When the new dashboard is live, update rows 1 to 5 of `ceo/cycles` in Firebase with the prepared 2027 file. Use an update, never a set: a set would delete row 6, which is the cycle of today. When the life skill of the cycle that starts December 20, 2027 is known, it goes in row 6, not in row 1.

## 5. The website

Merge the pull request of the families' app after the pages. While booking is off at a school, `lvlupma.com/book` keeps showing GymDesk's times there. Look at all four schools.

The next morning, look at the log once: the daily jobs ran one time, at 6:00.

## What changes on screen at once, with every switch off

**Owners**
- Only the two owners can record cash or a paper check, at every school. The CRM refuses it for everybody else, not only hides it.
- In Settings, Staff access, on a person's login: "Payments at" each school. Everybody starts with what they have today.
- One page of numbers. Billing, Today, and the tax report now say the same.
- Memberships shows each student's category, and staff can correct it.

**Leads**
- They can cancel a class or close a day. Instructors, the front desk, and ops cannot.
- Cancel on an event roster asks whether to refund somebody who paid. Refund and take off is one button, for everybody who can refund today.
- They see payments, bills, and money pages only at schools where that is on for them. A family with a child at another school shows only this school's part.
- Schedule shows which weekly classes run out. An owner turns on what keeps them going. Leads and the desk see if it is on.

**Front desk**
- Today opens the class that matters now, with its list. It stays put while children walk in and right after a tap.
- Enter in the search opens a student. It no longer checks anybody in. Check in is its own button, with an Undo.
- Back goes to the page before. Typed text is asked about before it is lost.
- The register asks who is paying for each sale and never keeps the last buyer. No cash and no checks.
- When the register is loaded again while a card is being charged, it says so at once and charges nobody else until it knows the answer. Then it says if the charge went through.
- Today counts students who have been away 14 days and students with no class on record apart. The Members list has the same two lists. A student somebody snoozed or dismissed on the Retention Radar is not on Today.
- When one desk takes a check-in back, an open class list at another desk shows it within a minute.
- "First classes today" on Today, with Here, Did not come, and More.
- Attendance totals can go down a little. "Undo" after a class started now means "Did not come". "Undo" beside "Did not come" puts back what was there: a check-in only if there was one, or if automatic check-in is on for that class.

**Coaches**
- The class list shows medical notes to every instructor at that school, first classes, waivers, and who has been away. No money, unless their login has it at that school.

**Families**
- The CRM now sends their app coming payments, each payment that did not go through with the child's name, and what is on today. They see it when the new app is live.
- A Go Ninja family no longer sees belts, belt tests, belt quizzes, or LVLUP upgrades in the app. A family with children at both sees them for the LVLUP children only.
- No message goes out by itself.

**The dashboard**
- The five LVLUP cycles of 2027. A Go Ninja login reads that the dates are for the LVLUP schools.

### Numbers that move

Compare with the file from step 6 of section 1. These change because the old number was wrong.

- Past due goes down: a GymDesk row that was paid later no longer counts.
- Sales tax goes up: shop orders from GymDesk are in it now.
- "Students now" changes: it counts people with a running membership.
- "Left" can go up: people who left without a reason saved are counted.

## The switches

All are off after the release. Each works for one school at a time.

| Switch | Where | Who | Before you turn it on |
|---|---|---|---|
| Payments at a school | Settings, Staff access, the person's login | Owner | It is on for everybody. Turn it off for each person who should not see a school's payments |
| Free class booking, and each of its messages | Settings, Free classes | Owner | Follow part E of `crm/docs/free-class-release/README.md`. All four schools the same evening |
| $100 same-day credit | Memberships, Same-day intro credit | Owner | LVLUP only |
| Check students in when class starts | Settings, Class booking | Owner | First day January 2 |
| Limit classes by membership | Settings, Memberships | Owner | Run `class-limits-check.sql`, check both lists, and read who it would stop. LVLUP only |
| Take a new card at the register | Settings, Payments, Register | Owner | One school first |
| Keep weekly classes going | Schedule, Weekly classes | Owner | One school first. Verona after January 2. Shows only while `SCHEDULE_BUILDER_ENABLED` is `1` |
| Party booking on goninja.net | Party board, Settings | Owner | Part of the party release |
| Families can place their own hold | Settings, Memberships | Owner | Leave it closed. It waits for the shared-plan holds release |

While free class booking is off, staff messages offer no free class link. When it is on at a school, the link picker offers that school's own page.

## 6. Going back

Not within half an hour of midnight, and not between 4:30 and 7:30 AM.

**One thing is wrong at one school.** Turn off its switch. That is enough for everything in the table above. For free class booking, open GymDesk's booking first.

**Only the pages.** Revert the merge. The old pages work with the new Worker.

**The website.** Put back its last version. It works with the new Worker.

**The Worker.** In this order, with no step left out:

1. If free class booking is on: open first class booking in GymDesk again, turn it off here at each school, and write down the families who are booked.
2. Turn off automatic check-in, class limits, new cards at the register, and weekly classes.
3. For each person with a school's payments turned off: take away all of their money pages. The old Worker does not know "Payments at a school" and would show them every school of theirs again.
4. **Take the timers away.** In the copy of the private config write only the timers that the old Worker had, from step 5 of section 1. Without a five minute timer there, that is:

   ```
   "crons": ["0 12 * * *"]
   ```

   ```
   npx wrangler triggers deploy --config worker/wrangler.production.jsonc
   ```

   Which Worker do you go back to?
   - The party release: it knows the five minute timer, so `*/5 * * * *` may stay. `0 11 * * *` must go, or it bills at 5 AM.
   - Anything older: both must go. It would bill just after midnight, and try again every five minutes while something failed.
5. Look at the triggers in Cloudflare. A change can take 15 minutes. Wait those 15 minutes and see in the log that nothing runs every five minutes.
6. Put back the old pages, then the old Worker:

   ```
   npx wrangler rollback <version id from section 1> --name lvlup-crm-api-prod
   ```

   This does not change the timers.
7. `/v1/health` shows the old version. Watch the log for ten minutes: no `daily_job` line. The next one is the morning timer.

**The database.** Leave it. The old Worker works with every new table and column. The undo files in `crm/migrations/undo/` are for later, by hand, and stop when something is in use.

### What the older Worker does with new rows

| New row | The older Worker |
|---|---|
| A person with payments off at one school | Does not know it and shows that school's payments again. So do step 3 first |
| Cash and checks | Lets every login with the register record them again |
| A sale with a card typed in at the desk | An ordinary card payment. It shows, counts, and can be given back |
| A $100 same-day credit | An ordinary tuition credit. It lowers the next bill as promised |
| A free class a family booked | A trial booking. It shows on the class, but no reminder goes out and the family's private link stops working. Call them |
| A student the system checked in | An ordinary check-in that counts toward belts |
| A booking with a reason past the limit | An ordinary booking. Nobody is limited any more |
| A category picked by hand | Not read. It is there again with the new Worker |
| Weekly classes that were put on the calendar | They stay. No new ones are added |
| Cycle rows of 2027 | Not read |
| A paid Go Ninja party | Go back only as far as the party release. An older Worker does not know paid parties |
