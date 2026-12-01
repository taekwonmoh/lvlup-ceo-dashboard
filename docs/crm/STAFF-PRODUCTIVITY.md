# I have time

A staff member says how long they have. My Shift fills that window with the most pressing, highest-value work from the same Daily, Weekly, Monthly, and Cycle lists, then gives points for checking it off. The points are a daily score and a weekly score.

This is a preview on the staff desk (`crm/preview/staff.html`, `crm/ui/task-pool.json`, `crm/ui/productivity.js`, `crm/ui/staff.js`). The same math lives in `crm/src/productivity.ts` for a later API. `PRODUCTIVITY_ENABLED` stays `0`. The route does not write Firebase, GymDesk, Postgres, or Supabase project `xxyndswrierztzdbjvrd`. Nothing is charged and nothing is sent to QuickBooks. The live desk task API is unchanged.

Sample names only: Alex Moss, Ellis Park, Rowan Blake, Harper Quinn, and Micah Lane. They are not a real roster.

## Where it sits

The phone bar is Today, Members, Schedule, My Shift, and More. More opens Financials & Billing and Messages. The desktop rail still lists those pages on their own.

My Shift, top to bottom:

1. Clock in / Clock out, with the shift timer.
2. **I have time.** The window starts as the minutes left on today's sample shift after the classes that person teaches. Quick buttons are 10, 20, 30, 60, and 90 minutes, plus 1 hour, 2 hours, and 3 hours. Custom minutes are a whole number from 5 to 480.
3. The Daily, Weekly, Monthly, and Cycle checklists. These are the existing list items, not a new pool.
4. **Log what I did**, for work the person already chose (a booster lesson, a repair, and the same categories).
5. Done today.
6. For a lead, ops, or admin: review of logged work, team time today, and the Owner / Grok Bot queue.
7. My shifts this week, then a pay-period preview. The payroll file does not update QuickBooks.

Today keeps a Clock in chip and an **I have 20 min** shortcut. Both open My Shift. The Tasks control on Today does the same.

Checking a row in the time plan or on a sheet uses the same claim. It is done in both places and the points land once for that period.

## Weights

Tune these in `categoryWeights` inside `crm/ui/task-pool.json`. Regenerate `crm/ui/task-pool-data.js` from that file so the preview matches. Each task stores a `weightKey`. The number on the task is this table.

| Key | Default | Used for |
|---|---|---|
| `atRisk` | 5 | Outreach to students who missed 2 or more weeks, stoplight, boosters |
| `upgrades` | 5 | Renewals, Black Belt Club, Leadership, AD, Legacy, belt-test readiness |
| `trial` | 4 | Trial and lead follow-up, including 30-day calls |
| `outreach` | 4 | Other outreach on the lists (birthdays, family notes) |
| `cleaning` | 3 | Mats, lobby, restrooms, equipment. Overdue cleaning rises fast. |
| `booster` | 5 | A logged booster lesson. Same tier as at-risk outreach. |
| `repair` | 3 | A logged repair. Same tier as cleaning. |
| `social` | 2 | Social posts, signage, reviews. Below outreach, above routine other work. |
| `other` | 1 | Open, close, coverage, handoff, and the rest of the front-desk list. |

## What stays off the instructor list

Only billing, reports, data entry, ordering, campaigns, and executive review (timesheets) leave the instructor pool. They show to a lead, ops, or admin as **Owner / Grok Bot**, labeled handled by executives or automation. Instructors do not see that queue, and those rows are not in the time plan.

Social posts stay in the instructor pool. So do opening, closing, and the other front-desk rows that are not one of the exclusions above.

The catalog is the Daily, Weekly, Monthly, and Cycle lists already in the staff dashboard, including the LVLUP cycle grid, the LVLUP cycle checklist, the Go Ninja cycle grid, and the front-desk lists. As-needed reference rows that are not scored on those sheets are not in the catalog. The full table of every list task, with category, minutes, weight, and in or out of the pool, is in the pull request.

## Ranking

Eligible tasks match the role, the brand, and the school, are scheduled for this date (a Monday-only photo does not appear on Tuesday), fit in the minutes, and are not already claimed for this period.

Rank is `urgency × weight / minutes`. The plan takes the highest rank that still fits, then the next, until the window is full.

Urgency:

- Due today is 3. A future due date is 1. An overdue non-cleaning task is `3 + days late`, capped at 8 extra days.
- Overdue cleaning is `4 + 2 × days late`, capped at 6 days, so a late mat or bathroom climbs past social and routine work quickly.
- An at-risk signal adds 3. A trial or lead signal adds 2.

Cleaning that repeats each week is due Monday, so it is overdue from Tuesday and climbs through the week. Daily, weekly, monthly, and cycle rows still regenerate on the next period. The sheets stay visible. The time plan does not add a second set of lists.

## Points

```
base = estimated minutes × value weight
on time (done on or before the due date) = round(base × 6 / 5)    // +20%
overdue (done after the due date)         = round(base × 9 / 10)   // −10%
no due date                               = base
```

Open the school is 8 minutes at weight 1: base 8, on time 10, overdue 7. A logged item has no due date, so it scores `minutes ×` the category weight.

A claim key is `staff + task + period`. The period is the day, the Monday of the week, the `YYYY-MM` month, the cycle start plus the cycle week, or `once`. While that claim exists, another check awards 0. Clearing the check removes those points. The next period can earn the task again.

Logged work is stored on the same preview record. It shows in Done today and adds to the score immediately, marked **Needs review**. A lead, ops, or admin can approve it, change the minutes (the points follow the same weight), or reject it so the points come off. A repair can flag a follow-up for that manager. Nothing is sent.

## Scores

| Score | What it adds up |
|---|---|
| Today | Checklist points plus logged points for this person today. |
| This week | Monday through Sunday, including logs that were not rejected. |
| Target | 500 points. |
| Last 4 weeks | The current week and the three before it. |
| Team time today | For a lead, ops, or admin: scheduled or clocked-in sample minutes, and how the recommended work splits across Outreach, Upgrades, Cleaning, Social, and Other. |

## Preview storage

The block lives on `lvlupCrmPreviewV1`, field `productivity`, with the rest of the desk. An older preview record keeps the chosen person and any logs. Awards for task ids that no longer exist are rebuilt from the sample seed. Other desk fields are left alone. Reset sample data builds the block again.

## API design

`GET /v1/desk/productivity?locationId=waunakee&minutes=20&role=lead&asOf=2026-11-30`

Staff token. Returns the catalog, the plan, `weeklyTarget`, the weight table, and the formula. `enabled` follows `PRODUCTIVITY_ENABLED` and is false while that var is `0`. `persisted`, `stored`, and `charges` are false. `qbo` is `"0"`.

`POST /v1/desk/productivity` with `{ action: "preview-award", locationId, taskId, staffId, onDate, claims }` returns the points for that one check. It does not keep the claim. Turning the flag on does not turn on a write. There is no database table in this build.

Phone fields and card numbers are rejected, same as the other desk forms.

## Data model, not applied

Do not run this against a live database. It is the shape a later migration would use.

```sql
-- Design only. Do not apply.
create table staff_productivity_tasks (
  id text primary key,
  title text not null,
  category text not null,
  weight_key text not null,
  cadence text not null,
  estimate_minutes integer not null check (estimate_minutes > 0),
  value_weight integer not null check (value_weight >= 0),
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

The unique key is the repeat rule. This preview keeps the claim in the browser and drops the award from the sum when the box is cleared.
