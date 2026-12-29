# Pages of the staff desk that live in their own files

`staff.js` calls these only when their file is on the page. Without the file, nothing changes and nothing
is asked of the server. Each file is one script that sets one name on `window`, returns HTML as text, and
escapes every value with `ctx.esc`. `ctx.render()` draws again and keeps the page where it is.

An act is the `data-act` of a button. `handle(act, el, ctx)` returns true when the act was its own, so each
file starts its acts with its own letters.

## window.CrmSteady (steady.js)

`around(draw)` draws, and compares where each row with `data-steady="list|row"` was and is. A tap on a row that was somewhere else less than 400 ms ago is ignored, so a tap aimed at one child never lands on another. The same goes for a button that was not in that row before, so a double tap on Undo does not check the child in again. `render()` in `staff.js` goes through it. A file that draws a part of the page by itself calls it too. It is only the last guard: what comes after the list, like whose card has a problem, goes in a line or a column that is already there, so no row grows.

## window.CrmClassList (class-list.js), acts `cl-`

| Call | When |
|---|---|
| `html(cls, ctx)` | The list inside an open class: the class sheet, beside the calendar, and the open class on Today. It draws its own count. The title, Close, Text and Email stay in `staff.js`. |
| `handle(act, el, ctx)` | Every tap, after `ci-`. |
| `onInput(target, ctx)` | Optional. Typing anywhere. Return true when the box was its own. |
| `changed(memberId)` | Optional. A check-in, an undo, a "Did not come" or a canceled booking was saved. |

`cls` is a row of `/v1/schedule/sessions` (`id, locationId, title, date, time, dur, booked, waitlisted, capacity, instructor, status`, and today `checkedIn`).
`ctx`: `ui, esc, api, render, rules, school(id), today, now ("16:25"), where ('sheet' | 'side' | 'below' | 'today'), can(key), checkIn, toast, openMember(id), openLead(lead), compose, isOpen(sessionId), manySchools (more than one school to search), side ('' | 'lvlup' | 'goninja')`.
Use `CrmCheckIn.buttonHtml(esc, who, { sessionId })` for the button. The result and Undo show in a bar over the bottom of the screen (`CrmCheckIn.barHtml`, drawn once by `staff.js`), so a list must not show it again. A row keeps the same height before, during and after a check-in, or the next tap lands on the wrong student. The file loads and refreshes its own list, and stops when `ctx.isOpen(id)` is false or the page is hidden. On Today a person can move between two classes that start together, so keep one list for each class id. A search box with an id and `data-caret` keeps the cursor when the page is drawn again.

The list comes from `/v1/desk/class-list/:id`. A server from before it answers 404, and the page then asks for `/v1/schedule/sessions/:id/roster`: names and check-ins as before, with no marks, no walk-in and no "Check in the rest".

## window.CrmMembersList (members-list.js), acts `ml-`

| Call | When |
|---|---|
| `html(ctx)` | Members, under the heading and the Members / Leads switch. It replaces the search box, the filters and the rows. |
| `handle(act, el, ctx)` | Taps while Members is open. |
| `onInput(target, ctx)` | Optional. Typing while Members is open. Return true when the box was its own. |
| `reset()` | Another person signed in. |
| `clearLoadError()` | A new sign-in, so a list that was refused may be asked for again. |
| `off` | True after the server said it has no such list. `staff.js` then draws the search box, the filters and the rows it had before. |

`ctx`: as above, plus `scope ('all' or a school id), seesMoney, money(cents), view, setView(view), beside, manySchools, search(words, everySchool, drawn) (what the server knows now: { state, hits, more }; drawn() is called when the answer is in), searchAgain()`.
`view` is what follows `#members/` in the address. `setView` changes it without a new step for Back, so Back from a student returns to the same view. `ready` is false until the server has said which schools this login has, so nothing is loaded twice. Whose card has a problem and each next payment come from `?cards=1`, a moment after the list. Until then the page says so. The view is the list, the program and the belt, like `away~Taekwondo~Orange`. `beside` is true on an iPad held sideways with a student open next to the list: use two-line rows. A row opens a student with `data-act="open"` and `data-id`.

## window.CrmOwnerNumbers (owner-numbers.js), acts `on-`

| Call | When |
|---|---|
| `html(ctx)` | Billing, How we are doing (`#doing`). The tab, the menu entry and the Find entry show only when the file is there and the login sees revenue. |
| `morningHtml(ctx)` | Today, above the numbers, only for a login with `canFinance`. Return `''` for nothing. |
| `billingTiles(ctx, summary)` | The four numbers on Billing. |
| `reload()` | Called by `billing-run.js` when a price, a run, or a setting was saved. |
| `handle(act, el, ctx)` | Every tap. |

`ctx` is `moneyCtx()` in `staff.js`, the same as for Billing run.

## window.CrmPosCard (pos-card.js), acts `pc-`

Called by `pos-desk.js`, never by `staff.js`. Card numbers stay in this file: they go to Authorize.net only.

## window.CrmEventCancel (event-cancel.js), acts `ec-`

Taking somebody off an event roster. `open(ctx, { eventId, rid, name })` asks the CRM about the money, takes them off at once when there is none, and otherwise opens the window. `dialog(ctx)` is drawn over the event, `asking()` is the sign-up whose answer is on the way, and every Cancel button is off until it is there, and `reset()` forgets everything when another person signs in. `ctx` is `eventCancelCtx()` in `staff.js`. The refund itself is `CrmTransactions.sendRefund`, so there is one place that sends a refund and reads its answer.

## window.CrmPartyDesk (party-desk.js), acts `pd-` and `party-`

The Go Ninja party board, at `#parties`. `mine(ctx)` says which Go Ninja locations a login has, and only then do the menus and Find show it. `open()` goes to the board, `card(ctx)` is on Today, `page(ctx)` is the board, `dialog(ctx)` is drawn over every page, and `keep()` and `restore()` hold what is typed while the page is drawn again. `reset()` forgets everything when another person signs in.

## window.CrmMemberTop (member-top.js), acts `mt-`

The top of the student page and its messages. Without it the page opens with the old name line.

## window.CrmEventMessages (event-messages.js), acts `em-`

Email and Text on an event's roster, and on a belt test's. Nothing shows until the roster answers `canMessage: true`, which it does only while `event_roster_messages` is on.

| Call | When |
|---|---|
| `barHtml(ctx, on, kind, id, people)` | Above the roster. `kind` is `events` or `testing-events`. The two buttons, and what was sent before. |
| `sheetHtml(ctx)` | The window, drawn over the event. |
| `handle(act, el, ctx)` | Every tap. |
| `onInput(target, ctx)` | Typing. True for its own two boxes. |
| `keep(field)` | A name tag or a link was put into one of its boxes. |
| `drawn(ui)` | After each draw. |

`ctx` is `eventMessagesCtx()` in `staff.js`. The rules, one message for each family and never twice, are on the server: `src/event-messages.ts`.
## window.CrmTournamentDesk (tournament-desk.js), acts `tn-`

| Call | When |
|---|---|
| `mine(row)` | True for an LVLUP event that is a tournament, and for one that was moved to Go Ninja and still has to be turned off. Everything below is drawn only then. |
| `html(row, ctx)` | On the event sheet, above the ordinary roster: the prices, sign-up, changes, counts, print, and the spreadsheet. |
| `editorNote(type, id, row, edits)` | One line in the event form when its kind is Tournament. `edits` is false for a login that cannot set prices. |
| `handle(act, el, ctx)`, `onInput(target, ctx)` | Every tap and every box. |
| `typed()`, `mayLeave()` | Prices that were typed and not saved. The page asks before it closes them. |
| `reset()` | Another person signed in. |

`ctx` is `tournamentCtx(row)` in `staff.js`. `mark` changes when the ordinary roster changed, so this file loads its own again. The page never adds up a price: each one comes from `/v1/events/:id/tournament/quote` or a preview of the change. See `docs/crm/TOURNAMENTS.md`.

## window.CrmUpgradeDesk (upgrade-desk.js), acts `ud-`

Payments of a membership upgrade: the upgrade fee, a year paid in full, the rest of a prepaid year, and the background check reminder. The server keeps them as rows. Nothing collects one by itself.

| Call | When |
|---|---|
| `html(ctx, who, methods, desk)` | On a live profile, above the payment plans. It draws the Upgrade payments card from `desk.upgradeFlow.upgrades` and returns `''` when that key is absent, which is how the server says the upgrade switch is off. |
| `dueHtml(ctx)` | Payments to fix, after `CrmPlanDesk.dueHtml`. Upgrade payments to take, and Step downs to finish, from `GET /v1/upgrades/due`. A 404 draws nothing. |
| `handle(act, el, ctx)` | Every tap, after `plan-`. |
| `reset()` | Forgets what it holds. |

`ctx` is `moneyCtx()` in `staff.js`. On the profile it also has `owner`, true for an owner login. `methods` are the saved cards and bank accounts of the family, as the payment plans get them.
A payment is taken in two steps: `POST /v1/upgrades/:upgradeId/dues/:dueId/take` with `quote: true` shows the amount, the card or bank fee and the total, then the press sends only `paymentMethodId` and `expectedTotalCents` (and `checkedInvoice` after the server asked about an earlier charge). This file never sends an amount, a category or a key. The other calls are `.../close`, `/v1/upgrades/:upgradeId/fee-discount`, `/v1/memberships/:id/upgrade-year` and `/v1/upgrades/step-downs/:id/finish`. The Upgrade step itself is in `plan-change.js` and is drawn only when a transfer preview carries `upgrade`.
