# Free class booking: release steps

For one person, from top to bottom. Stop at the first thing that is not as written here.

- CRM: branch `claude/crm-free-class-live`. Website: branch `claude/free-class-live` in the lvlupma-website repo.
- Everything starts off. No family sees or gets anything new until part E.
- The release also carries automatic check-in (off) and the birthday marker. Both came with the branch.
- The SQL files are in `crm/docs/free-class-release/`. Paste each one whole into the Supabase SQL editor. Each saves everything or nothing, and shows its answer as a table. An error means nothing from that file was saved. "lock timeout" means somebody was using the table: run the same file again.
- Never run a GymDesk class load for Verona. Until January 2, do not edit a weekly Verona class with "all future days".
- The parties release may go first. Then migration 198 is in already, and that is fine: file 3 can still be run. Main has moved, so step 2 brings the party pages into this branch. Without that, step 12 would take them away.
- Never mark a regular class as a free first class. Members do not see or book a marked class. A first class is its own class next to the regular one.
- Do not run migrations 186 (split payments) and 189 (funnel). They are not in this release.

## A. Before

1. Pick an evening after the last class. No deploy between 4:30 and 7:30 AM Chicago.
2. Open a pull request for each branch. If main moved, merge main into the branch and wait until every test is green again. **Do not merge yet: main is what the live pages are built from.**
3. Take a Supabase backup.
4. Write down the version of the Worker that is live, and the last commit of main in both repos. Part G needs them.

   ```
   curl -s https://lvlup-crm-api-prod.mike-moh.workers.dev/v1/health
   npx wrangler deployments list --name lvlup-crm-api-prod
   ```
5. Run `0-before.sql`. It only reads. Rows 1 to 8 must say true. Keep the answer.
   - Row 19: is 198 in already? Yes and no are both fine.
   - Rows 20: the classes families will be offered.
   - Rows 21: class names that sound like a first class but are not known. A real one is marked by hand in Schedule after step 13.
   - Row 22: Verona families whose first class was canceled. They come up on Today to be called.

## B. Database

The live CRM keeps working during and after this.

6. `1-intro-credit.sql`
7. `2-free-class-booking.sql`
8. `3-auto-check-in.sql`. The new Worker needs it, even while automatic check-in is off.
9. `4-check.sql`. Every row that has an "ok" must say true. Compare rows 20 with Schedule.
10. `5-verona-first-classes.sql`. The answer is 12 rows, January 4 to 9, all "scheduled". It can be run again after its undo.

## C. Website, Worker, pages, in this order

11. Website: merge its pull request and wait until the site is built. Visitors see no change.
12. Worker. No new variable, secret, or binding.
    - The private config is not in git. Copy it into the folder of the CRM branch:

      ```
      cd <the folder of the CRM branch>/crm
      cp /Users/mikemoh/COWORK/lvlup-ceo-dashboard/crm/worker/wrangler.production.jsonc worker/
      ```

    - In the copy, make the timers `"crons": ["0 12 * * *", "*/5 * * * *"]`. The second one is new. It sends free class messages and checks students in, and never bills. If the "bills at 6 AM all year" release goes along or went before, `"0 11 * * *"` is there too.
    - `git status --short` shows nothing, and `git rev-parse HEAD` is the commit with the green tests. Write it down.
    - Try without deploying. `--keep-vars` must always be there, or every live variable is deleted.

      ```
      npx wrangler deploy --dry-run --config worker/wrangler.production.jsonc --keep-vars --var CRM_BUILD_VERSION:$(git rev-parse HEAD)
      ```

      You see the HYPERDRIVE binding, CRM_BUILD_VERSION, and "exiting now".
    - Deploy. The same line without `--dry-run`:

      ```
      npx wrangler deploy --config worker/wrangler.production.jsonc --keep-vars --var CRM_BUILD_VERSION:$(git rev-parse HEAD)
      ```

      You see `lvlup-crm-api-prod` and both timers. Write down the new version id.
    - Open `https://lvlup-crm-api-prod.mike-moh.workers.dev/v1/health`. `version` must be the commit you wrote down. Another one means the new Worker is not live: stop. `charges`, `mode`, and `staffRefunds` are as in step 4.

    From here until "Booking confirmation, email" is on for a school (step 22), the CRM emails nobody about a free class. Staff tell a family the time themselves when they book one, move one, or cancel one. The shortest way through is to do part E on the same evening.
13. CRM pages: merge the CRM pull request.

## D. Check, with every school still off

14. `/v1/public/first-classes/schools` on the production Worker answers `{"on":[]}`.
15. `lvlupma.com/book` still shows GymDesk's times for all four schools.
16. CRM, Today: "First classes today" opens. Settings, Free classes: every LVLUP school says Off.
17. The Worker log has no `failed` line for `auto_checkin` or `first_class_messages` after ten minutes.
18. The next morning: the daily jobs ran once, as always.

## E. All four schools on, in one evening (owner)

First, for each school. GymDesk is still open, so nobody notices.

19. GymDesk: export the coming bookings and the leads.
20. CRM, Settings, Free classes: "Bring them in", choose both files, "Check the list", then Add. Nobody gets a message.
    At Verona an old time moves to the first class of that day that fits the child. When none fits, the family is on Today to be called.
    A class that already started today is left out, so doing this again in the evening changes nothing about it.

Then, one school right after the other. It takes about two minutes each.

21. GymDesk: take first class booking off the public page and the widget, and stop its messages for new bookings. In the CRM press "I closed it".
22. Press "Turn on" and pick "Booking confirmation, email". Pick others only if the owner said yes to them. Their words are in `free-class-live-words.md`.
23. Press "Turn on booking". While the waiver still has sample wording the button says "Turn on booking anyway". Families then sign at the desk.

Then, once for all four.

24. After a minute open `lvlupma.com/book?location=waunakee`, `east-madison`, `verona`, and `deforest`. The times must be the ones in Schedule, with no December 31 or January 1.
25. Do steps 19 and 20 once more for each school, for anybody who booked in GymDesk in between. Nobody is added twice.
26. Book one class with a made-up name and the owner's own email and phone. See it on Today. Change the time from the private link. Then press "Not real" on Today.
27. Make the calls on Today, Verona first. Families whose time changed do not know it yet. "Already enrolled" is a child who joined before the free class: cancel the class, or press "They are still coming".

Separate switches, only when the owner wants them:
- $100 same-day credit: Settings, Memberships, "Same-day intro credit", one for each school.
- The reminder text and the missed class text also need timed messages on for the whole CRM.

## F. GymDesk booking off completely (members' classes)

This comes when families can book their own classes in the CRM, and by January 2 at the latest, because Verona's new times are only in the CRM. First classes are not part of it: step 25 did those. The full steps are in `docs/crm/GYMDESK-BOOKINGS-COPY.md`.

28. The day before: export the Bookings list of all four schools, with the same days. Run the tool, `check.sql`, then `apply.sql`. Read every LOOK line.
29. On the day: close member booking in GymDesk at all four schools.
30. Right after: make new exports and do step 28 again. Run `check.sql` one last time. New, Booked again, and Canceled must all be 0.
31. Call the Verona families the table lists as more than 45 minutes away from their old time.
32. Settings, Class booking, for each school: turn on "Check students in when class starts", First day January 2. Look at "Bookings that will not check in" on Today first, and fix those.

The exports hold names. Keep them in a private folder and never in a repo.

## G. Going back

- **One school:** open first class booking in GymDesk again (public page, widget, and its messages for new bookings). Then Settings, Free classes, "Turn off booking". It lists the families to add in GymDesk by hand. Their private links keep working.
- **Everything**, in this order. Not within half an hour of midnight, when a new billing day begins, and not between 4:30 and 7:30 AM, when the daily jobs run.
  1. GymDesk: open first class booking again at all four schools: the public page, the widget, and its messages for new bookings. Step 21 closed them, and the website shows no times while the widget is closed.
  2. CRM: turn off booking at all four schools, and automatic check-in. Each school lists the families who are booked. Add them in GymDesk by hand.
  3. Wait a minute. Open `lvlupma.com/book` for each of the four schools and see GymDesk's times. No times at all means the widget of that school is still closed: go back to 1. Do not go on before you see them: with the old Worker the website may not hear that a school is off.
  4. Take the five minute timer away first. The old Worker runs its daily jobs, with billing, on every timer it gets. In the copy of the private config from step 12 write `"crons": ["0 12 * * *"]`, and run `npx wrangler triggers deploy --config worker/wrangler.production.jsonc`. If `"0 11 * * *"` came with this release, it goes away too. If it was there before, it stays.
  5. Look at the Worker's triggers in Cloudflare. `*/5 * * * *` must be gone. A change can take 15 minutes. Wait those 15 minutes, and see in the log that nothing runs every five minutes any more.
  6. Put back the old CRM pages, then the old Worker version (`npx wrangler rollback <version id from step 4 of part A> --name lvlup-crm-api-prod`), then the old website. `/v1/health` shows the version of step 4 again. Putting back a Worker version does not change the timers.
  7. Watch the Worker log for ten minutes. There must be no `daily_job` line. The next one is the morning timer.
  Leave the database as it is: the old Worker works with it. Private links stop working, so call the families who are booked.
- **Only Verona's new first classes:** `undo-5-verona-first-classes.sql`. It stops when a family is booked in one.
- **The last bookings copy:** the `undo.sql` the tool wrote.
- File 2 takes the first class mark off classes that are not first classes. The old marks are only in the backup.
