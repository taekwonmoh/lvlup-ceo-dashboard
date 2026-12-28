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

## Different from classic, on purpose

- Every change is one save, all or nothing. Classic writes some of them in two steps.
- Taking away or refusing time off that was approved and paid gives the paid days back.
- An approved cover keeps the job on the shift ("Front desk"). A cover for a shift that is gone is refused.
- Only a posted shift can be offered, and only once. A lead answers only for their schools.
- A punch gets the time of the press, not the time the location was found.
- With no internet a punch is kept on the device and sent later. If the place is not known it is marked for a manager.
  Classic refuses it. A device that has location turned off is still refused.
- Somebody taken off the clock stays in payroll for the days they worked.
- Saving a time card without a change changes nothing.

## `crm/src/timeclock.ts`

An unused second clock in Postgres. Leave it off and use nothing from it. When the pages here have carried one full pay
period, remove the file, its route and its tables in a clean-up of its own. Never run two clocks.
