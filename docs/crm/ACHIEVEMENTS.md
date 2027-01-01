# Badges (LVLUP achievements)

Switch `achievements` in `crm_feature_flags`. Off until the owner turns it on. While it is off every route answers 404 `achievements_off`, the staff menu has no Badges row, the families' app shows nothing, and the 5-minute timer reads the switch and stops.

LVLUP only. Go Ninja students have no badges, and Go Ninja classes, camps and events do not count.

A badge is virtual only. It shows in the families' app and on the staff page, and it comes with nothing to hand out: no patch, no prize, no discount. No screen and no address says anything about a reward.

## What is where

| Piece | File |
|---|---|
| The badge list and the counting rules (no database) | `crm/src/achievement-badges.ts` |
| Reading the history, saving, the routes, the timer step | `crm/src/achievements.ts` |
| Tables and the switch | `crm/migrations/312_achievements.sql`, undo in `crm/migrations/undo/`. The reward columns and `achievement_rewards` in it are not used. |
| Staff page `#badges` | `crm/ui/achievements.js`, `achievements.css`, pictures in `badge-art.js` |
| Families' page | lvlupma-website `members/crm-preview/portal-achievements.js`, pictures in `portal-badge-art.js` |
| What the families' app may ask for | lvlupma-website `functions/_lib/crm-member-proxy.js` |

## The 26 badges

- **Showing up:** first class, 25, 50, 100, 250, 500 classes.
- **Consistency:** 4, 12 and 26 weeks in a row. A week is Monday to Sunday. One missed week does not break a run (`STREAK_GRACE_WEEKS`); two in a row do.
- **Belt journey:** first new belt, 5 new belts, black belt.
- **Competitor:** 1 and 5 tournaments.
- **Community:** 1 and 5 events, a camp, a family the student's family sent who joined.
- **Character:** Respect, Leadership, Perseverance, Helping Hand. Given by a person, never counted.
- **Loyalty:** 1, 3, 5 and 10 years.

Names, wording and numbers are in `BADGES` in `achievement-badges.ts`. A new badge also needs a picture in both art files.

## How a badge is counted

Past history counts. Numbers are read from what the CRM already has:

| Number | Read from | Where it can be wrong |
|---|---|---|
| Classes | `checkins`, `attendance`, booked classes that were checked in, and `imported_checkins` (GymDesk history). One class session counts once. A visit with no class counts once a day, and not on a day that has a class. Same rule as class credit. | GymDesk history was loaded for students who were active or on hold at the move. A student who trained before GymDesk, or whose history was not loaded, starts lower. Raw check-ins are kept two years by the retention rule; once old rows are removed a recount would be lower, but a badge already earned stays. |
| Weeks in a row | The same class days. | Same as classes. A school closing for two weeks breaks every run. |
| New belts | `member_rank_events` and `imported_rank_history`, counted by belt colour (`ranks.belt_color`). A stripe step, Recommended and Decided, and a Tigers animal are the same belt as their colour, and the colour a program starts with does not count. The same colour in two programs is one belt. | A student loaded with only the belt they hold now shows few belts. Red to Red/Black, and each black belt degree after the first, is not another new belt, so the count can be low and is never high. |
| Tournaments, events, camps | `event_registrations` for LVLUP events that are over and not cancelled. Belt tests are not events. | A sign-up is counted, not who came. Go Ninja camps are not counted. |
| Friend who joined | `family_referral_awards` that were earned. Every student of the sending family gets it. | Only referrals made with the CRM's referral link. |
| Years | The earlier of the start day on the profile and the first class. | A missing start day makes it later. Time away is not taken off. |

A counted badge that was earned is never taken away by a recount.

## When the counting runs

Never on a plain page load of the staff app. A student's numbers are kept in `member_achievement_stats`.

- The family opens the app: numbers older than 30 minutes are counted again, at most 6 students a request.
- Every 5 minutes, last in the timer list: 8 students whose numbers are older than 20 hours. It does nothing to billing or the daily jobs, and it uses no new Worker variable.

## Who may do what

| | Who |
|---|---|
| See their own students' badges | The family. A student login sees only that student. No list of other families exists. |
| See a student's badges | Staff, at their schools. |
| Give or take back a character badge | A coach, a school lead or an owner. Taking back needs a reason. Both are in `audit_log`. A student holds each character badge once. |

Nothing here charges, discounts, makes a promo code or sends a message.

## Rewards were taken out

The first release had a Rewards tab for staff and a place for owners to write what a badge comes with. Both are gone, with their addresses (`/v1/achievements/rewards`, `/v1/achievements/:id/reward`, `/v1/achievements/settings`), which now answer 404 like any address that does not exist.

Migration 312 was already applied, so its reward columns on `member_achievements` (`reward_state`, `reward_text`, `reward_by`, `reward_at`) and its table `achievement_rewards` stay in the database. Nothing reads or writes them. Anything saved there before is kept and shown nowhere.

## Turning it on

1. Apply `crm/migrations/312_achievements.sql` by hand.
2. Deploy the Worker.
3. Publish the staff pages.
4. Publish lvlupma-website (the app files and the proxy).
5. Set the switch `achievements` on.

Old app with the new Worker: nothing asks for badges. New app with an old Worker, or with the switch off: the app gets 404 and shows nothing.

To undo: set the switch off. `crm/migrations/undo/312_achievements.sql` removes the tables and the switch, and with them every character badge that was given.
