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
- For a start without internet the device keeps names, home schools, the places and open punches (`lvlupClockCopy`). It keeps a
  PIN only of people who typed theirs on that device. Anybody else is told to write their time on paper until the internet is
  back. So on a new iPad, everybody signs in once while there is internet.
- A lead without any school on their login changes only their own shifts, as in classic. An empty list of schools from the CRM
  server means none, never all.
- Somebody taken off the clock stays in payroll for the days they worked.
- Saving a time card without a change changes nothing.

## `crm/src/timeclock.ts`

An unused second clock in Postgres. Leave it off and use nothing from it. When the pages here have carried one full pay
period, remove the file, its route and its tables in a clean-up of its own. Never run two clocks.
