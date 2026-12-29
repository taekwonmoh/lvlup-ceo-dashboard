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

## window.CrmLeadProfile (lead-profile.js), acts `lp-`

One lead, opened. A lead card on Leads or Trials, a lead in Find, and "Open lead" on a class list all call `openLead(id, hint)` in `staff.js`, which opens this file over the page that is there. The address gets `#lead/<id>`, so Back closes it. On an iPad on its side, on Leads or Trials, it draws beside the list in place of a drawer.

| Call | When |
|---|---|
| `open(ctx, id, hint)` | A lead was picked. `hint` is `{ name, parent, locationId }` from the row, shown until the lead is read. |
| `close()` | Close, Back, another page, or a student was opened. |
| `html(ctx)` | The inside of the drawer or of the side panel. `''` when no lead is open. |
| `handle(act, el, ctx)` | Every tap. Close itself is the `close` act of every profile. |
| `onInput(target, ctx)` | Typing. Returns true when the box was its own (`lp-…`). |
| `reload(ctx)` | Something about the open lead was saved somewhere else. |

`ctx`: `esc, api, render, toast, icon, today, query (the side, as the lists send it), compose (the message window, or null), openMember(id), openLead(id), enroll(leadId) or null, showInList(lead), loaded(lead), changed(lead)`.
It reads `GET /v1/leads/:id`. Edit, Close this lead and Add a note show only when the answer's `can.edit` / `can.note` say so, which needs the switch `lead_profile_edit`. Message calls `ctx.compose({ channel, replace: true, lead: { id, name, parent, locationId, hasPhone, hasEmail }, recipients: [{ memberId: id, leadId: id, name }] })`, the same call a class list makes for a first-class child.

## window.CrmLeadLists (lead-lists.js), acts `ll-`

Two pages under People, each with its own address: `#first-classes` (every first class from today on, the soonest first) and `#lead-duplicates` (leads that may be the same person, with why each group matched). Leads and Trials link to both, and the Trials this week number on Today links to the first. `staff.js` draws them from `peopleBody()` when `owns(view)` says so.

| Call | When |
|---|---|
| `owns(view)` | True for `first-classes` and `lead-duplicates`. |
| `page(ctx)` | The page for `ctx.view`. Asks the server again when the page, the school or the side changed. |
| `handle(act, el, ctx)` | Every tap. A name opens the lead's profile with `ctx.openLead`. |
| `forget()` | Drops what was loaded. |

`ctx` is `leadCtx()` in `staff.js`, which also carries `view, school (the school picker, or 'all'), side, seesContact, schoolName(id)`.
The pages read `GET /v1/leads/first-classes` and `GET /v1/leads/duplicates`. Merge shows only when the answer says `canMerge`, which needs the switch `lead_merge` and a school lead, a manager or an owner. It asks first, in the page, then sends `POST /v1/leads/merge { keepId, mergeIds }`. The event filter on the lists reads `GET /v1/leads/events`.
