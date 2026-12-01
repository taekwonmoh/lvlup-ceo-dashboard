# Class scheduler

Research against GymDesk’s public help, then the gap against this CRM, then what the sandbox now does. Nothing here writes GymDesk, Firebase, or a live database. `BILLING_CHARGES_ENABLED`, `AUTOMATION_DELIVERY_ENABLED`, and every other delivery flag stay `0`. The new routes return `enabled: false` and `persisted: false`.

Open the sandbox from the repo root with `python3 -m http.server 8765`.

- Staff schedule: `http://127.0.0.1:8765/crm/preview/staff.html?tab=schedule`
- Schedule manager: add `&manager=1`
- A gated class (Fitboxing): add `&demo=gate`
- Week view: add `&view=week`
- Member classes: `http://127.0.0.1:8765/crm/preview/member.html#classes`
- Member progress: `http://127.0.0.1:8765/crm/preview/member.html#profile`

Names on those pages are the Sample family. The pages do not show phone numbers.

## What GymDesk documents

Sources are the public help center and one public article. This is not a login to a LVLUP GymDesk account.

| Capability | What the docs say | Source |
|---|---|---|
| Schedule purpose | The schedule feeds the website, attendance, bookings, and membership access. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Calendar views | Grid (calendar, overlapping sessions) and list. A dropdown can show one schedule or all schedules. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Create a session | Click a day and time. Tabs: Details, Booking, Skills, Description, Settings. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Details | Title (250 characters), color, start and end time, program, one or more instructors. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Recurring event | Multiple weekdays, more than one date range, end on a date or repeat with no end. Same time, instructor, duration, and cost on every generated day. A different clock time is a separate series. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Program gate | A program on the session limits booking and check-in to memberships that include that program. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule), [Session access](https://docs.gymdesk.com/en/help/docs/session-access) |
| Booking on or off | “Available for Booking” reveals capacity, price, and visibility. One session can have several booking options. | [Make sessions bookable](https://docs.gymdesk.com/en/help/docs/booking) |
| Fee modes | Free Booking, Charge Everyone, Non-Members, or Website Booking. “Others can book for free” keeps one capacity while charging only some people. | [Make sessions bookable](https://docs.gymdesk.com/en/help/docs/booking) |
| Visibility | Members only, visitors only, managers only, member portal, or website only. Managers-only beats “show on the public schedule.” | [Make sessions bookable](https://docs.gymdesk.com/en/help/docs/booking), [Booking visibility](https://docs.gymdesk.com/en/help/docs/troubleshooting-booking-visibility) |
| Capacity and waitlist | Each booking option has a capacity. A waitlist promotes the next person when someone cancels, and emails them. Raising capacity does not pull the waitlist in. | [Make sessions bookable](https://docs.gymdesk.com/en/help/docs/booking) |
| Membership access | Unlimited, or a count of sessions or days per day, week, month, year, or purchase. Optional rollover cap and expiration. Can limit to programs and to specific sessions. | [Membership options](https://docs.gymdesk.com/en/help/docs/membership-options), [Session access](https://docs.gymdesk.com/en/help/docs/session-access) |
| Booking settings | Who may book, how far ahead, when a cancel is allowed, active-membership and program checks, card on file, document signature, no-show deduction, reminders. | [Booking settings](https://docs.gymdesk.com/en/help/docs/booking-settings) |
| Why a class is hidden | Booking disabled, session limit used up, program not on the membership, visibility, or card-on-file. | [Booking visibility](https://docs.gymdesk.com/en/help/docs/troubleshooting-booking-visibility) |
| Session count | One check-in can count as more than one session toward promotion and toward the membership’s remaining sessions. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Rank requirements | Sessions in rank, hours, days in rank, distinct training days, and skills. Ready members show on the promotion report. | [Programs and ranks](https://docs.gymdesk.com/en/help/docs/gym-programs) |
| Skills | Skills on a session can count toward promotion when the member checks in. | [Skills](https://docs.gymdesk.com/en/help/docs/skills) |
| Age | Minimum and maximum age on the session. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Attendance | Codes, name search, or a membership card. Check-in can require a booking, an active membership, and the first payment. Default check-in stays open until 45 minutes after the session ends unless limited. | [Attendance](https://docs.gymdesk.com/en/help/docs/attendance-tracking), [Session access](https://docs.gymdesk.com/en/help/docs/session-access) |
| Roster actions | Check in, cancel, rebook, medical notes, and a session note from the schedule. A time change does not message the roster. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Closure | The X on a day blocks new bookings. Existing sessions stay until someone cancels them. | [Schedule Management](https://docs.gymdesk.com/en/help/docs/schedule) |
| Privates | Book from the schedule. A recurring booking is a choice at book time. Managers-only unless clients should book online. | [Personal training](https://docs.gymdesk.com/en/help/docs/personal-training) |
| Reminders and cancel window | A public article shows a cancel window (example: 24 hours) and automatic waitlist fill. | [Schedule classes](https://gymdesk.com/blog/schedule-gym-classes-efficiently) |

## How LVLUP uses GymDesk today

From the inventory, not from a live GymDesk login:

- Each school has a recurring week plus one-off sessions (events, privates, clinics).
- A session has capacity, a fee mode (Charge Everyone or Free Booking), a price, and booking-window tabs.
- The bookings list shows members and visitors.
- A 1X or 2X plan blocks another booking once that week’s count is used.
- A private is a capacity-1 priced session.
- Cancelling a day or a class that already has bookings asks whether to keep or cancel those bookings.
- Booking a class type sets a program: Mini Tigers 3–4 (not at DeForest), Tigers 5–7, Beginners 8+, Adult, Fitboxing (Waunakee only).
- Class counts start when the membership starts. A trial class does not count. The count drives ready-to-test.
- Belt tests are sessions: All Ranks except Tigers, and Tigers. In 2027 the test is included in tuition. There is no test fee.

Open hours used by the schools: Monday–Thursday 2:00–8:30pm at every school, Friday 3:00–7:30pm at Waunakee only, Saturday 9:00am–1:00pm at every school except DeForest, closed Sunday.

## What the CRM already had

| Piece | Where | What it did |
|---|---|---|
| `class_templates` | `crm/migrations/001_core.sql`, instructor and room in `004_events_calendar.sql` | One weekday, one start time, duration, capacity. |
| `class_sessions` | `001_core.sql`, program, waitlist, ages in `006_platform.sql` | Generated rows with a status of scheduled or cancelled. |
| Hour rules and closure cancel | `crm/src/class-calendar.ts` | Builds the week inside open hours. A closure marks the row cancelled. It does not ask about bookings, and it does not split “this day” from “all future.” |
| Several programs on one class | `crm/migrations/011_schedule_booking_updates.sql` | `class_session_programs` and `class_template_programs`. One attendance can count for each program. Capacity stays on the session. |
| Booking options | same migration | Member, trial, drop-in, and paid prices. A price is not a charge. |
| No-show release | `crm/src/schedule-booking.ts` | After a grace period, a booked row with no attendance can be released and the earliest waitlist row promoted. The school has to turn the grace on. |
| Visit balance | `plans.sessions_per_period`, `session_credit_ledger` | How many visits a plan has left. Separate from belt credits. |
| Rank math | `crm/src/eligibility.ts`, `crm/src/ranks.ts` | A class count and days in rank. The count is not weighted, and it is not limited to “on or after membership start, and not a trial.” |
| Kiosk pre-select | `kiosk_sessions` | Staff pick the class the family check-in should use. |
| Staff preview | `crm/ui/staff.js` | Day strip, week time grid, month counts, a sample roster. |
| Member preview | `crm/ui/member.js` | Classes filtered only by “Taekwondo” versus “Go Ninja,” plus a black-belt flag. |

## Gap table

| Need | Before this change | After this change | Still out |
|---|---|---|---|
| Weekly recurrence with start and end, several weekdays, room, instructors, capacity, waitlist, age, rank range, program | One weekday on the template. The preview invented a fixed day. | `class_templates.weekdays`, `starts_on`, `ends_on`, and `crm/ui/class-scheduler.js` `generate`. Sample series follow the open hours above. | Drag-and-drop on the grid. Multiple named calendars. A second seasonal date range on the same series (GymDesk allows several ranges; here a new series covers a new season). |
| Edit one day, or this day and every later day | Not modeled. | `class_series_edits.scope` is `one` or `future`. A future edit ends the old piece the day before and starts a new piece. A one-day edit still wins on that date. | Email when the time changes. GymDesk does not send that either. |
| Substitute | Single instructor text. | A one-day patch stores `substitute`. The preview offers Alex Sample or Sam Preview. | A staff directory. |
| Holiday or closure, keep or cancel bookings | A closure only flipped the session to cancelled. | `class_closures.bookings_policy` is `keep` or `cancel`. The preview asks when that day already has bookings. | The public GymDesk note that a day X blocks new bookings but leaves sessions up until a person cancels them. This build follows the LVLUP prompt instead. |
| Membership or program gate | Program string on the class. Members saw every class in the broad program. | Three LVLUP tiers. Standard is any active Taekwondo membership. Athlete Development is ADP and Legacy. Legacy is Legacy only. `LEGACY_INCLUDES_ADP` is the one line that lets a Legacy membership into ADP classes. Age still applies. Fitboxing stays plan-only at Waunakee. Mini Tigers are ages 3–4 and are not seeded at DeForest. | Card-on-file, document signature, and “specific sessions inside a program” beyond the plan and program lists. |
| 1X and 2X limits | `sessions_per_period` is a visit balance, not a weekly booking cap. | `plan_booking_limits`: mini-1x is 1 per week, tigers-2x and fitboxing-2x are 2 per week, fitboxing is 1 per week. Booked, late cancel, and no-show count. An on-time cancel does not. Belt tests and seminars do not use up the cap. | Day, year, and per-purchase caps. Rollover of unused weekly spots (that rollover already exists for the visit ledger, not for this cap). |
| Drop-in price | A drop-in booking option with no eligibility check. | Non-eligible people do not see the class. Staff can book them with a reason; the price is the drop-in. Charge Everyone is the private. | An invoice. Charges stay off. |
| Staff override | Anyone the screen allowed. | Override requires a reason of at least 3 characters. The booking stores `override_reason`. It does not count toward rank. | An audit screen beyond the booking row. |
| Rank credits per class | Every present attendance counted as 1. | Template `credit_weight`, overridable on the session. Regular class 1, double session 2, open mat and open gym 0.5, seminar and belt test 0, Fitboxing 0. Competition team counts 1 toward Taekwondo. | Hours trained and distinct training days as separate requirements. Skills applied from the session. |
| Count from membership start, skip trials | Not applied in `testingEligibility`. | `rankCredits` ignores a trial visit, a visit before `membershipStartedOn`, a no-show, and a weight of 0. | Importing historical attendance. The preview uses sample credit totals. |
| Ready to test | Studio testing bands use class counts that are not these weights. | `rank_credit_rules` plus a progress bar on the member Progress tab and the member drawer. Staff Schedule shows a ready list. Skyler Sample is ready on the sample credits. Belt testing stays included with tuition. | Replacing the older studio testing bands. Both can stay until cutover. |
| Booking window and cancel cutoff | Not on the template. | `book_open_hours` (default 168), `book_close_min`, `cancel_cutoff_min` (default 120). A late cancel is status `late_cancel` and still uses a weekly spot. | Reminder email and SMS. Those flags stay off. |
| Waitlist promote | The no-show job promotes the earliest waitlist row. | `promoteWaitlist` does the same when a spot opens. The preview still joins a waitlist when the class is full. | The GymDesk quirk that raising capacity does not promote. This code promotes on cancel, not on a capacity edit. |
| Kiosk or roster check-in | Kiosk pre-select and `POST /v1/attendance`. | The session sheet has Roster check-in and Kiosk check-in. `checkInDecision` can require a booking. The preview does not write the live attendance table. | Membership-card scan and the 45-minute-after-end default from GymDesk. |
| Member app | All Taekwondo classes, or all Go Ninja classes. | Classes lists only eligible rows with spots left. Booking refuses a gate miss, a closed window, a full class, and a weekly cap. Progress shows credits and days since the last promotion. | The public website widget. |
| Mobile week | Seven squeezed columns under `overflow-x: clip`, so overlapping classes collapsed to a letter. | Under 900px the week is a stack of full-width rows. The bottom tab bar is unchanged. Desktop keeps the time grid, with each block wide enough to read the name. | A printed week. |

## Schema and API

`crm/migrations/025_class_scheduler.sql` adds the columns and tables named above. Do not apply it to a live database. Row level security is on. There is no anon policy.

Dry-run routes, staff only:

| Method | Path | What it returns |
|---|---|---|
| GET | `/v1/class-scheduler/templates` | The sample series. No writes. |
| GET | `/v1/class-scheduler/ready?asOf=YYYY-MM-DD` | Sample members whose credits and days are both met. |
| POST | `/v1/class-scheduler/occurrences` | Generated sessions for a range of at most 62 days. |
| POST | `/v1/class-scheduler/bookings` | The gate, limit, and window decision. `409` when the member cannot book. |
| POST | `/v1/class-scheduler/credits` | Credit total and, when a requirement is sent, the ready-to-test progress. |

Every body includes `enabled: false`, `persisted: false`, `charges: false`, and `sends: false`.

## Sample week

The seed is `sampleSeries()` in `crm/ui/class-scheduler.js`.

- LVLUP Monday–Thursday, and Friday at Waunakee when the time fits 3:00–7:30: Mini Tigers (not DeForest), Tigers, Beginners, Intermediate, Adult, and Forms. Those are Standard. Athlete Development and Legacy run Monday–Thursday at 7:15pm.
- `LEGACY_INCLUDES_ADP` in `crm/ui/class-scheduler.js` is the single switch. It is true, so a Legacy membership can book Athlete Development. Set it to false to keep ADP classes on the ADP plan only. Legacy classes stay Legacy-only either way.
- Fitboxing and Competition team are Waunakee only.
- Saturday, except DeForest: Mini Tigers, Tigers, Beginners, and a double session worth 2 credits. The first Saturday also has All ranks belt test and Tigers belt test, both free.
- A Wednesday private at each LVLUP school is capacity 1, priced, and visible to staff only.
- Go Ninja Waunakee and Go Ninja Verona use Little Ninjas, Junior Ninjas, Obstacle Ninjas, Ninja training, Open mat (0.5), and Advanced ninjas, plus a Saturday open gym (0.5).

## Tests

`crm/test/class-scheduler.test.ts` covers recurrence and open hours, one-day versus future edits, keep versus cancel, gates, 1X and 2X limits, credit weights, trials, membership start, the booking window, late cancel, waitlist order, and check-in. The route test checks that a guardian is refused and that the flag stays off.

Postgres-backed tests in this repo can fail in an environment with no `postgres` user. That is an environment limit, not a scheduler failure. The scheduler tests do not open a database. `npm test` from `crm/` still needs the `pg` package installed because other suites import the worker.
