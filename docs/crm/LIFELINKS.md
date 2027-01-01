# LifeLinks (LVLUP nominations)

Switch `lifelinks` in `crm_feature_flags`. Off until the owner turns it on. While it is off every route answers 404 `lifelinks_off`, the staff menu has no LifeLinks row, the families' app shows nothing, and the table is not read.

LVLUP only: Waunakee, East Madison, Verona, DeForest. A Go Ninja student cannot be nominated and a Go Ninja login has no list.

It takes the place of the paper nomination form. The form had three things, and so does this: the student, one of four categories, and the reason.

| Category | Colour | Key |
|---|---|---|
| Community | gold | `community` |
| Home | green | `home` |
| School/Work | red | `school_work` |
| Tourney | purple | `tourney` |

An approved nomination means the student gets a LifeLink clip for their belt. That is all it means. Nothing here charges, discounts, makes a promo code, or sends an email or a text to anybody. There is no timer and no new Worker variable.

## What is where

| Piece | File |
|---|---|
| The routes, the limits, who may do what | `crm/src/lifelinks.ts` |
| The table and the switch | `crm/migrations/317_lifelinks.sql`, undo in `crm/migrations/undo/` |
| Staff page `#lifelinks` (People, LifeLinks) | `crm/ui/lifelinks.js`, `lifelinks.css`, `lifelinks-logo.png` |
| Families' page | lvlupma-website `members/crm-preview/portal-lifelinks.js`, logo `images/lifelinks-logo.png` |
| What the families' app may ask for | lvlupma-website `functions/_lib/crm-member-proxy.js` (`/v1/me/lifelinks`, GET and POST only) |

## Where a nomination stands

| On file (`status`) | The family reads | Staff list |
|---|---|---|
| `waiting` | Waiting for approval | To review |
| `approved` | Approved, and under it: Clip waiting at your school | Clips to hand out |
| `handed_out` | Clip received | History |
| `declined` | Not this time | History |

A nomination moves one way: waiting to approved or declined, and approved to handed out. Each step is saved only from the state before it, so two people answering at once cannot both win; the second is told it was already answered. There is no undo on the page.

## Who may do what

| | Who |
|---|---|
| Nominate a student, and read the family's nominations | The family, for its own LVLUP students who train now (active or on hold). A student who signs in sees and nominates only themselves. Another family's student answers "Pick one of your own LVLUP students", the same as a student who does not exist. |
| Read a family's page as staff (view-as) | Read only. Sending answers 403 `view_only`, and the app has the form switched off. |
| Enter a nomination at the desk | Any staff login, for a student at one of its LVLUP schools. It waits for approval like one from a family. |
| Approve, decline, mark a clip handed out | A coach, a school lead or an owner (the roles that give a character badge: `canAward` in `achievements.ts`), at the student's school. A login nobody gave a role may not. |
| Read the lists | Staff, at their LVLUP schools. |

Who did what: `nominated_by`, `decided_by` with `decided_at`, and `handed_by` with `handed_at` on the row, and one line in `audit_log` for each thing staff did (`lifelink_nominated` for a desk entry, `lifelink_approved`, `lifelink_declined`, `lifelink_clip_handed_out`). A family nomination has its own row and no audit line.

The family never reads a staff email, who answered, or the staff note on a declined nomination.

## Limits

- A student has at most 3 nominations waiting at a time (`WAITING_LIMIT`). The family and the desk are held to the same number. Once the school answers one, another can be sent.
- The reason is 10 to 600 characters (`REASON_MIN`, `REASON_MAX`). The table has the 600 as well.
- The staff note on a decline is optional, at most 300 characters.
- A list shows at most 200 rows.

## The menu count

People, LifeLinks shows the number waiting at the school picked at the top (or all of the login's LVLUP schools). `staff.js` asks `GET /v1/lifelinks` once for each school when it draws the row, and again after an answer.

## Turning it on

1. Apply `crm/migrations/317_lifelinks.sql` by hand.
2. Deploy the Worker.
3. Publish the staff pages.
4. Publish lvlupma-website (the app files, the logo and the proxy).
5. Set the switch `lifelinks` on.

Old app with the new Worker: nothing asks for LifeLinks. New app with an old Worker, or with the switch off: the app gets 404 and shows nothing.

To undo: set the switch off. `crm/migrations/undo/317_lifelinks.sql` removes the table and the switch, and with them every nomination and the record of which clips were handed out.
