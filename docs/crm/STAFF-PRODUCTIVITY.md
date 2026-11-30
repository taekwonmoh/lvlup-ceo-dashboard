# I have time

A staff member says how long they have. The Tasks screen fills that window with the highest-priority work, then gives points for checking it off. The points are a daily score and a weekly score.

This is a preview on the staff desk (`crm/preview/staff.html`, `crm/ui/productivity.js`, `crm/ui/staff.js`). The same math lives in `crm/src/productivity.ts` for a later API. `PRODUCTIVITY_ENABLED` stays `0`. The route does not write Firebase, GymDesk, Postgres, or Supabase project `xxyndswrierztzdbjvrd`. Nothing is charged and nothing is sent to QuickBooks.

Sample names only: Alex Moss, Ellis Park, Rowan Blake, Harper Quinn, and Micah Lane. They are not a real roster.

## Picker

Tasks → **I have time**. Quick buttons: 10, 20, 30, 60, and 90 minutes, plus 1 hour (the 60-minute button), 2 hours, and 3 hours. **Custom minutes** accepts a whole number from 5 to 480. The plan shows the minutes it used and the minutes still open.

**Working as** switches the sample person. The school is the school selected in the top bar. On All Schools, the plan uses that person's home school.

## What a task carries

Every sheet row and every sample backlog row has:

| Field | Meaning |
|---|---|
| `minutes` | Estimated minutes. |
| `weight` | Value, 1 to 5. Retention and trial follow-up sit higher than a routine tidy. |
| `priority` | Tie-break. 1 is the tighter one. |
| `cadence` | `daily`, `weekly`, `monthly`, `cycle`, or `once`. |
| `roles` | Empty means every role. Otherwise the person's role must be listed. An admin sees every role. |
| `school` | Empty means every school. Otherwise the task belongs to one canonical location id. |
| due date | End of the period, or today plus `dueOffset` for a one-off. |

The sheet rows are the existing Daily, Weekly, Monthly, and Cycle tasks (open, bathroom photo, training floor, close, garbage, mop, birthday invites, publish next week, roster sync, past-due drafts, book a party). The sample backlog adds overdue trial follow-ups, a lead follow-up, a cleaning pass, prop prep, and a social post. A one-off typed on the desk is 15 minutes and value 2, due in its chosen period, at the school on screen.

## Recommender

Eligible tasks match the role and the school, fit inside the minutes you picked, and are not already claimed for this period.

Three bands, in order. A later band does not start until the earlier band has taken what fits.

1. **Overdue.** Due date is before today.
2. **Due today.**
3. **Later.** Due after today. Weekly rows are due Sunday. Monthly rows are due the last day of the month. A cycle row is due on the last day of its 8-week cycle (cycles count from 2026-10-19).

Inside a band, a 0/1 knapsack fills the minutes still open. It prefers, in order:

1. Higher total value (`weight` added up).
2. Higher value per minute (`round(weight * 1000 / minutes)` added up).
3. More of the window used.
4. A stable task id, so the same inputs always return the same plan.

The line under each task says why it was picked: `overdue`, `due today`, `high value`, or `fits the time`. Value 4 or 5 adds "high value" to the due-date reason. The header shows the total minutes, for example `79 of 90 minutes`.

## Points

```
base = estimated minutes × value weight
on time (done on or before the due date) = round(base × 6 / 5)    // +20%
overdue (done after the due date)         = round(base × 9 / 10)   // −10%
no due date                               = base
```

Examples for Open the school (8 minutes, value 2, base 16): on time is 19, overdue is 14. The overdue score is smaller, and it is still most of the points. Finishing late counts.

A claim key is `staff + task + period`. The period is the day, the Monday of the week, the `YYYY-MM` month, the cycle start date, or `once`. While that claim exists, another check awards 0. Clearing the check removes those points from the score. The claim stays, so checking the same recurring task again in that period does not add a second award. The next period can earn the task again. A one-off earns at most once.

Points are stored on the award row for the day the box was checked (America/Chicago date already on the preview as `store.today`).

## Scores

| Score | What it adds up |
|---|---|
| Today | Points earned today by this person. |
| This week | Points from Monday through Sunday. |
| Target | 500 points. A full week of the daily sheet plus the weekly rows lands past it. A light week sits under it. |
| Last 4 weeks | The current week and the three before it. |

The bar stops at 100%. The number can read past 500, and the line says **Target met**. Under the target the line is **Nice start**, **On the way**, **Almost there**, or **A fresh start**. The words are about the work added, not a ranking.

A school lead, ops login, or admin also sees **How the week is going**: the five sample people, each with a bar and the same pace words. Front desk and instructors see their own week. The list is ordered by points so a lead can spot who has had a full week. It does not label anyone last.

## Preview storage

The block lives on the sample studio key `lvlupCrmPreviewV1`, field `productivity`, the same localStorage record as the rest of the desk. Reset sample data builds it again. The seed gives each person a few finished tasks across the last four weeks, including one strong week for Alex Moss that clears 500. Today's open, bathroom, and floor checks for Alex match the sample clock-in initials `AM`.

## API design

`GET /v1/desk/productivity?locationId=waunakee&minutes=20&role=lead&asOf=2026-11-30`

Staff token. Returns the catalog, the plan, `weeklyTarget`, and the formula. `enabled` follows `PRODUCTIVITY_ENABLED` and is false while that var is `0`. `persisted`, `stored`, and `charges` are false. `qbo` is `"0"`.

`POST /v1/desk/productivity` with `{ action: "preview-award", locationId, taskId, staffId, onDate, claims }` returns the points for that one check. It does not keep the claim. Turning the flag on does not turn on a write. There is no database table in this build.

Phone fields and card numbers are rejected, same as the other desk forms.

## Data model, not applied

Do not run this against a live database. It is the shape a later migration would use.

```sql
-- Design only. Do not apply.
create table staff_productivity_tasks (
  id text primary key,
  title text not null,
  cadence text not null,
  estimate_minutes integer not null check (estimate_minutes > 0),
  value_weight integer not null check (value_weight between 1 and 5),
  priority integer not null,
  roles text[],
  location_id text,
  due_on date
);

create table staff_productivity_awards (
  id uuid primary key default gen_random_uuid(),
  staff_user_id text not null,
  task_id text not null references staff_productivity_tasks (id),
  period_key text not null,
  earned_on date not null,
  points integer not null check (points >= 0),
  timing text not null,
  unique (staff_user_id, task_id, period_key)
);
```

The unique key is the repeat rule. A cleared check deletes the award row and leaves a claim, or the award row stays with the points removed from the visible score, so the unique key still blocks a second insert. This preview keeps the claim in the browser and drops the award from the sum.
