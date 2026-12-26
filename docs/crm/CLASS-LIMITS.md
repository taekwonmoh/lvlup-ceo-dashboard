# Limit classes by membership

The rule (owner, December 25, 2026), for the four LVLUP schools only:

| Membership | Classes a week | Regular | ADP | LEGACY | Tiger Leaders | Competition Team |
|---|---|---|---|---|---|---|
| Standard (Black Belt Journey) | 2, or the number in the name (1X, 3X) | yes | no | no | no | with the add-on |
| ADP | no limit | yes | yes | no | no | with the add-on |
| Legacy | no limit | yes | yes | yes | no | with the add-on |
| Tiger Leaders | no limit | yes | no | no | yes | with the add-on |

- The Competition Team is an add-on. It opens Competition Team classes and changes nothing else.
- Fitboxing is free for ADP and Legacy members from age 18. A Standard adult needs a Fitboxing plan.
- A Family Class uses up a class. A Competition Team class never does.
- A student with no plan, on a trial, or on a plan nobody has set yet has no weekly limit. LEGACY, Tiger Leaders, and Competition Team classes still need their own plan, unless the plan is not set yet.

Go Ninja classes are sold by the session, so nothing here touches Go Ninja.

`src/class-access.ts` is the one place with the rule. `src/class-seats.ts` gives open seats to the waitlist. Migration 199 holds the lists, the switch, and the log.

## The switch

`locations.class_limits_on`, one for each LVLUP school, off from the start. Off means no booking, check-in, or answer changes. An owner turns it on in Settings, Memberships, after reading who it would stop in the next 14 days. Turning it on cancels nothing.

## The lists

Both are shared by all four LVLUP schools, and only an owner changes them.

- `class_access_plans`: a plan name, its group, and classes a week (blank is no limit). Groups: `standard`, `adp`, `legacy`, `tigers` (Tiger Leaders), `competition` (the add-on), `fitboxing`, `other`, and `fee` (a certification or a booking fee, which gives nothing).
- `class_access_titles`: a class title, its kind, and whether it uses up a class. Kinds: `regular`, `adp` (ADP and Legacy), `legacy`, `competition`, `tigers`, `fitboxing`, `everybody`.

Names are compared by `class_name_key()`, so capitals, spaces, and kinds of dash do not matter. The migration fills in a first guess, shown as "Please check" until an owner saves it. A name with no row is "Not set yet" and limits nobody. A new class series takes the kind of its title. [class-limits-check.sql](class-limits-check.sql) lists the live names with no row, and the memberships with two plan names. It only reads.

A student's plan names come from the active and paused billing lines, base plan and add-ons, and from the plan itself when there is no line. The best plan wins. A change of plan that waits for its day counts from that day.

**After the last day** of a membership the student keeps the rule of the membership that ended last, with the add-ons it had at the end, until there is a new membership or a trial. An add-on or Fitboxing that is billed much later than the membership, such as once a year, never hides it.

**An add-on on the same membership as the main plan.** A change of plan renames every billing line on that membership, so the add-on is gone from that day, for billing and for classes. The check file lists these students under "two plans on one membership". Before a school is turned on, give each of those add-ons its own membership.

**Two students on one membership.** A billing line belongs to the student whose GymDesk number it has (`members.firebase_student_key` or `external_ids`), and a student with a line of their own does not get the other one's add-on. A line that belongs to nobody counts for both. When that leaves a doubt, the list in Settings ("See who this would stop") names the students. Fix it by giving each their own membership.

## What counts

- A week is Monday to Sunday in Chicago, all LVLUP schools together.
- A booking and its check-in are one class. A check-in copied from GymDesk counts by its class name, once a day, and only on a day with no class known here.
- **A missed class counts, unless staff cancel that booking.** Staff open the class on the schedule and press Cancel booking beside the student. The button is there only when the switch is on and the class counts toward a limit. The booking statuses that count are `USED` in `class-access.ts`. With the switch off, and at Go Ninja, canceling a missed class changes nothing, as before.
- These count for nothing: a canceled booking, a class the school called off, a belt test, a first class, a private lesson, a waitlist spot, and a check-in that does not say which class.
- Fitboxing has its own count and does not use up a regular class.

## Who is stopped, and how

| Way in | What happens |
|---|---|
| Family booking (`/v1/family/class-bookings`, `/v1/class-bookings`, `/v1/sessions/:id/bookings`) | Refused with the reason and what they can still do. Code `class_access`. The waitlist follows the same rule. |
| Staff booking (the same paths, and `/v1/bookings`) | 409 `class_access_reason`. Sent again with `accessReason` (3 to 200 letters), it books and is logged in `class_access_overrides`, for that student and class only. |
| Moving up from the waitlist | A student whose week is full is passed over and keeps their place, unless staff allowed them. See "Open seats" below. |
| A canceled class or closed day put back | A student with no class left stays off and is named in `notRebooked`. That is final: if the class is canceled and put back again, only the people who were in it then come back. |
| Door, kiosk, class list | Never refused. Staff get `accessNote` in the answer. |
| Class list on the desk | `accessNote` beside each student, worked out when the list is read. So it also covers check-ins the system writes by itself. |
| GymDesk copy | Bookings are copied as they are. One that was canceled here comes back with the next copy, as long as GymDesk still has it. |

**A new way to book, such as a series or a move to another class, must call `settleWaitlist` before its transaction, and `classAccessFor(..., true)` and `assertClassAccess` before it writes the seat.** To move a class, cancel the old seat first, in the same transaction.

## Open seats and the waitlist

A student who was passed over can leave a class with an open seat and a waitlist. Where the switch is on (`src/class-seats.ts`):

- When a student gets room in the week again, the classes where they wait that week are filled, the earliest class first, and in each class first come, first served. That happens when a booking is canceled, staff cancel a missed class, or the school cancels a class, a day, or part of a series.
- Every new booking first gives the open seats of that class to the students already waiting who may have one. So nobody gets ahead of them.
- A waiting student who books a class with an open seat gets it, or reads why not. On the website the button says "Take the open spot".
- Nobody moves up into a class that has begun when a booking in it is canceled.
- A new plan, a hold, a larger class, or turning the switch off fills no seat by itself. The next booking of that class does.

## One lock order

Everything that gives, frees, or puts back a seat locks in this order. Two of them at once then never block each other, overfill a class, or give a third class in a week:

1. The school's row, `for no key update`.
2. The class rows, by start time and then id, all at once.
3. The students, by id, all at once (`lockStudents`).
4. The bookings.

`lockForRoom()` does 2 and 3 for a change that frees seats, with the other classes where the same students wait. Call it first, then make the change, then `fillClasses()`. It locks nothing where the switch is off.

## What the website reads

Only at a school where the switch is on:

- `GET /v1/family/schedule`: `classWeeks[]` is `{ memberId, from, to, limit, used, left }`, one for each student and week. `limit` and `left` are null when there is no limit. Each session has `access[]`: `{ memberId, allowed, reason, message, left }`.
- `POST /v1/family/class-bookings`: each result has `week`, the same shape, and `reason` when the membership is why it was refused. Show `message` as it is.

| `reason` | Why |
|---|---|
| `week_limit` | The classes of the week are used up. |
| `adp_class` | For ADP and Legacy members. |
| `legacy_class` | For Legacy members. |
| `competition_class` | For students with the Competition Team add-on. |
| `tigers_class` | For Tiger Leaders. |
| `fitboxing_class`, `fitboxing_adult`, `birth_date` | No Fitboxing plan, under 18, or no birth date on file. |
| `fitboxing_plan` | A Fitboxing plan does not include this class. |

## Settings API

- `GET /v1/settings/:school/class-access`
- `PATCH` the same path: `{ version, plans: [{ key, group, perWeek }], classes: [{ key, kind, counts }] }`
- `GET .../preview`. `shared[]` names students on one membership whose add-on cannot be told apart.
- `POST .../switch`: `{ on, seen }`. `seen` comes from the preview. If the list of students changed since, nothing is turned on.

## Joining this with automatic check-in

`claude/crm-auto-checkin` (21ad9e7) changes the same files and is not merged here. When it is, these conflict. Keep both sides, joined like this:

| File | How to join |
|---|---|
| `crm/index.html` | Take the newer tag on each line. Give every file changed by both one new tag, and update the two tests that check for `20270101-limits`. |
| `src/booking-capacity.ts` | `bookClassSeat`: call `bookedAgain` right after the `held` check, then `assertClassAccess`. Save, then `leaveCheckinToStaff` if booked again, then return `answer(...)`. `cancelClassSeat`: `lockForRoom` first, then the check-in branch's class row lock, then the booking. Keep its rule that nobody moves up after class started, and keep `fillClasses` at the end. |
| `src/class-booking.ts` | Keep the "waiting, with a seat open" part, then `bookedAgain`, then the hold check **with** the school (`membershipFrozenOn(client, memberId, on, school)`). `leaveCheckinToStaff` goes after the new seat is saved. |
| `src/class-sessions.ts` | Keep both imports. Put `takeBackAutoCheckins` above `cancelLockedSession` with this branch's comment. Use `LOCK_SCHOOL` from the check-in branch in `closeDay` and `openDay`: it is the same lock. Take check-ins back before `fillClasses`. |
| `src/desk-live.ts` | Keep all the new columns: `missed`, `class_checkin`, `auto_checkin_note`. `missed` must also be false when `inThisClass` is true. |
| `src/door-checkin.ts` | Use `visitRefusal`, and give it the school: `membershipFrozenOn(pool, visit.memberId, visit.on, visit.locationId)`. Keep `doorNote` in the answer. |
| `src/schedule-booking.ts` | Same as `class-booking.ts`: the open seat part, then `bookedAgain`, then the hold check with the school. In `releaseNoShows`, keep `lockForRoom` first and add the check-in branch's "no check-in for this class" test to both reads. |
| `src/school-settings.ts` | Two separate checks, one after the other: the Go Ninja holds check and the owner check for automatic check-in. |
| `ui/check-in.js` | Keep the `card.note` line and the `mark-anyway` button. |
| `ui/staff.js` | Use `rosterHtml` for the state. In the label show its note, then `accessNote`. Keep `missedHtml(row, name)` after the row. |
| `test/settings-desk-ui.test.ts` | Keep all three tests. |

Then check these together, with the switch and automatic check-in both on:

- An automatic check-in locks the class for share and one booking, and no student. That fits the lock order. It must stay one booking for each transaction.
- "Did not come" sets `no_show`, so the class still counts, and Cancel booking shows. After that the booking is `cancelled`, so "Came" no longer works on it.
- A missed class can only be canceled when there is no check-in for it. The system's own check-in counts as one, so staff say "Did not come" first.
- `markCame` with `came: true` on a `no_show` seat gives no new class: it was already counted.
