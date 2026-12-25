# Limit classes by membership

The rule (owner, December 25, 2026), for the four LVLUP schools only:

- Standard membership (Black Belt Journey): two classes a week, and no ADP classes.
- ADP and Legacy: every class, as often as they like. Fitboxing is free for them from age 18.

Go Ninja classes are sold by the session, so nothing here touches Go Ninja.

`src/class-access.ts` is the one place with the rule. Migration 199 holds the lists, the switch, and the log.

## The switch

`locations.class_limits_on`, one for each LVLUP school, off from the start. Off means no booking, check-in, or answer changes. An owner turns it on in Settings, Memberships, after reading who it would stop in the next 14 days. Turning it on cancels nothing.

## The lists

Both are shared by all four LVLUP schools, and only an owner changes them.

- `class_access_plans`: a plan name, its group (Standard, ADP, Legacy, Fitboxing only, Other), and classes a week (blank is no limit).
- `class_access_titles`: a class title, its kind (Regular, ADP only, Fitboxing, Everybody), and whether it uses up a class.

Names are compared by `class_name_key()`, so capitals, spaces, and kinds of dash do not matter. The migration fills in a first guess, shown as "Please check" until an owner saves it. A name with no row is "Not set yet" and limits nobody. A new class series takes the kind of its title.

A student's plan names come from the active and paused billing lines, base plan and add-ons, and from the plan itself when there is no line. The best plan wins. A change of plan that waits for its day counts from that day. A trial has no limit.

## What counts

- A week is Monday to Sunday in Chicago, all LVLUP schools together.
- A booking and its check-in are one class. A check-in copied from GymDesk counts by its class name, once a day, and only on a day with no class known here.
- **A missed class counts, unless staff cancel that booking.** The booking statuses that count are `USED` in `class-access.ts`.
- These count for nothing: a canceled booking, a class the school called off, a belt test, a first class, a private lesson, a waitlist spot, and a check-in that does not say which class.
- Fitboxing has its own count and does not use up a regular class.

## Who is stopped, and how

| Way in | What happens |
|---|---|
| Family booking (`/v1/family/class-bookings`, `/v1/class-bookings`, `/v1/sessions/:id/bookings`) | Refused with the reason and what they can still do. Code `class_access`. The waitlist follows the same rule. |
| Staff booking (the same paths, and `/v1/bookings`) | 409 `class_access_reason`. Sent again with `accessReason` (3 to 200 letters), it books and is logged in `class_access_overrides`, for that student and class only. |
| Moving up from the waitlist | A student whose week is full is passed over and keeps their place, unless staff allowed them. |
| A canceled class or closed day put back | A student with no class left stays off and is named in `notRebooked`. |
| Door, kiosk, class list | Never refused. Staff get `accessNote` in the answer. |
| Class list on the desk | `accessNote` beside each student, worked out when the list is read. So it also covers check-ins the system writes by itself. |
| GymDesk copy | Bookings are copied as they are. |

Each booking takes a lock for its student first (`lockStudents`), so two presses at once cannot give a third class. **A new way to book, such as a series or a move to another class, must call `classAccessFor(..., true)` and `assertClassAccess` before it writes the seat.** To move a class, cancel the old seat first, in the same transaction.

## What the website reads

Only at a school where the switch is on:

- `GET /v1/family/schedule`: `classWeeks[]` is `{ memberId, from, to, limit, used, left }`, one for each student and week. `limit` and `left` are null when there is no limit. Each session has `access[]`: `{ memberId, allowed, reason, message, left }`.
- `POST /v1/family/class-bookings`: each result has `week`, the same shape, and `reason` when the membership is why it was refused. Show `message` as it is.

`reason` is one of `week_limit`, `adp_class`, `fitboxing_class`, `fitboxing_adult`, `birth_date`, `fitboxing_plan`.

## Settings API

- `GET /v1/settings/:school/class-access`
- `PATCH` the same path: `{ version, plans: [{ key, group, perWeek }], classes: [{ key, kind, counts }] }`
- `GET .../preview`
- `POST .../switch`: `{ on, seen }`. `seen` comes from the preview. If the list of students changed since, nothing is turned on.
