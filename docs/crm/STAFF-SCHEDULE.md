# Staff schedule, time off, hours and the clock

The records stay in Firebase under `ceo/timeclock/*`. The CRM pages and the classic dashboard read and write the same
records in the same shapes, so both can be used side by side. Nothing is copied. The one thing in Postgres is the
switch `staff_schedule` (migration 270). No Firebase rule changes: `ceo/timeclock` is open today because the clock
works with nobody signed in.

## Pages

| Address | Who | What |
|---|---|---|
| `/crm/clock.html` | anybody, with a PIN | clock in and out, own shifts, cover, time off |
| `/crm/#my-schedule` | every staff login | own shifts, cover, the posted team week |
| `/crm/#time-off` | every staff login | ask, own requests and days. A lead or owner also answers and sees the calendar |
| `/crm/#staff-schedule` | owners, operations, leads in their schools | plan, copy, move, post |
| `/crm/#hours` | owners and operations | forgotten clock-outs, time sheets, payroll |

A login gets the smaller of its CRM role and its `staff/{email}` record. A login is linked to a name on the clock by the
`email` of `ceo/timeclock/staff/{id}`. `/#clock` still opens the classic clock.

## Same as classic, on purpose

`crm/test/staff-clock-rules.test.ts` runs the real script of `classic.html` and `clock-rules.js` on the same invented
records, and compares what they save and add up: shifts, copy, post, cover, requests, approve and the paid-day row,
who shows at which school, hours over midnight, the two clock changes, a forgotten clock-out, and the payroll file.

The paid-day row of a request has one fixed id, `p_` and the id of the request, in both pages (`tcApprovedPtoWrite` in classic).
So two managers who approve the same request at once count its days once, and a no always takes them back. Rows from before
have an id of their own. `ptoLogged` on the request still names the row.

## Different from classic, on purpose

- Every change is one save, all or nothing. Classic writes some of them in two steps.
- Two people at once: a shift or a time card that somebody else changed while its box was open is not written over. The box
  says what changed. Classic writes it over.
- A time card with another start works out the end again, as classic does, so the end can move to another day. A moved end
  gets the star. The end stays with its seconds when it is the same minute. More than 16 hours is refused.
- Taking away or refusing time off that was approved and paid gives the paid days back.
- An approved cover keeps the job on the shift ("Front desk"). A cover for a shift that is gone is refused. If the shift was
  changed after the offer, the page says so, and yes gives the shift as it is now. Classic gives the old times.
- Copy last week says which shifts land on approved time off, and can leave them out. In the box of a shift, "The same shift
  on more days" cannot be ticked on such a day.
- Only a posted shift can be offered, and only once. A lead answers only for their schools.
- A punch gets the time of the press, not the time the location was found. The press is on the device before the place is
  looked up. After a reload in that moment a press of less than 2 minutes ago is finished, an older clock out is written down
  with the mark for a manager, and an older clock in is shown in a red box and not written down.
- Clock-in answers belong to the person who pressed. If they left the page, a refused one is a red box with their name on the
  page with the names, until somebody presses it. A clock out that was not used, because there was another end already, too.
- OK on the schedule notice is kept for each person on the clock (`tcNoticeSeen_{ts}_{staffId}`). On a CRM page it is
  `tcNoticeSeen_{ts}`, as in classic.
- With no internet a punch is kept on the device and sent later. If the place is not known it is marked for a manager.
  Classic refuses it. A device that has location turned off is still refused.
- One person in on two devices is one punch. A kept punch is sent only with a connection, and all punches of the person are
  read in the same step (a Firebase transaction on `entries/{id}`). If they are in already, the earlier start stays and the
  clock out goes to that punch. If they were in and out in those hours already, nothing is added, and a red box says so until
  somebody presses it.
- Two punches of one person at the same time, which the old clock can still make, have the star on Time sheets and are named
  in "Look at" on Payroll. They count twice, as in classic, until a manager takes one away. The file for the bookkeeper is the
  same as from classic and has no mark for it, so look at the page before saving the file.
- The device keeps how far its clock is off. A press from before the connection is put right when it is sent. If the time
  moved by more than a minute, or nobody could check it, the punch gets the star, and `inClock` or `outClock: true` so the
  time card says "The device had the wrong time". Classic does not read these two fields.
- Copy last week looks again when the button is pressed. If somebody changed one of the two weeks, the box is drawn again
  with the new numbers and nothing is saved.
- `crm/clock-sw.js` keeps the clock page and its files on the device, so it opens after a restart without internet. It is for
  `/crm/clock.html` only. With internet the newest page always comes first.
- For a start without internet the device keeps names, home schools, the places, open punches and how far its clock is off
  (`lvlupClockCopy`). It keeps a PIN only of people who typed theirs on that device. Anybody else is told to write their time on paper until the internet is
  back. So on a new iPad, everybody signs in once while there is internet.
- A lead without any school on their login changes only their own shifts, as in classic. An empty list of schools from the CRM
  server means none, never all.
- Somebody taken off the clock stays in payroll for the days they worked.
- Saving a time card without a change changes nothing.

## Setting up an iPad for the clock

1. With internet, open `/crm/clock.html` in Safari and add it to the Home Screen. Open it from there from now on. Safari can
   throw away what a page keeps when the page was not opened for about a week; a page on the Home Screen is kept.
2. Leave it open for a minute. Then everybody presses their name and types their PIN once.
3. Test it: turn on airplane mode, close the clock, open it again. The names must be there. Turn airplane mode off.
4. Put a line on paper next to it: "If this page does not open, write your name and your time here, and tell a manager."

A device that never opened the clock cannot start it without internet. The paper is for that, and for a broken iPad.

## `crm/src/timeclock.ts`

An unused second clock in Postgres. Leave it off and use nothing from it. When the pages here have carried one full pay
period, remove the file, its route and its tables in a clean-up of its own. Never run two clocks.
