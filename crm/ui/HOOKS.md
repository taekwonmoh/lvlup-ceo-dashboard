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

## window.CrmShopDiscountAdmin (shop-discount-admin.js), acts `pos-da-`

**`CrmShopDiscountAdmin`** (`shop-discount-admin.js`): the card "Discounts and free items" on Pro Shop Inventory (`card(ctx)`) and the report card with the same name on Pro Shop Sales (`report(ctx)`). Both are an empty string until the server says discounts are on and this login may see them. `pos-desk.js` passes it every tap whose `data-act` starts with `pos-da-` and every input whose id starts with `pos-da-`. Call `changed()` after a sale with a discount or a take back, and `reset()` when the register page resets. "Still owed" on the marks shows only when the list answer has `mayHand`. After a change to the list of who may give by hand it calls `CrmShopDiscountCart.changed()` itself, so the register asks again what this login may do.

`ctx` is `adminCtx(ctx)` in `pos-desk.js`: the Pro Shop `ctx` plus `schools()` (the schools of this login) and `openDiscountSale(saleKey)` (opens that sale on the Sales tab through `CrmSalesDesk.openFree`).

## window.CrmUpgradePromoAdmin (upgrade-promo-admin.js), acts `pos-up-`

The card "Upgrade promotions" on Pro Shop Inventory, right under "Discounts and free items" (`card(ctx)`, the plain Pro Shop `ctx`). It asks `GET /v1/upgrade-promos` once per person. It is an empty string until the server says the switch `upgrade_promos` is on and this login is an owner or a person who sets up discounts. `pos-desk.js` passes it every tap whose `data-act` starts with `pos-up-` and every input whose id starts with `pos-up-`, and calls `reset()` when the register page resets. Staff pick a promotion in the Upgrade step of Change membership (`plan-change.js`, key `up-promo`), which sends only its id.

## window.CrmShopDiscountCart (shop-discount-cart.js), acts `pos-dc-`

Discounts at the register. Called by `pos-desk.js`, never by `staff.js`. It asks `GET /v1/pro-shop/discounts` once per person, school and student. While the switch `shop_discounts` is off the answer is `{ on: false }`: `on()` is false, the page is not drawn again, nothing else is asked, and the register is the page it was before. Without this file the register is that page too.

The server decides every price. This file sends items, counts, sizes, and which discount goes on which line. It never sends a price or an amount for a rule.

| Call | When |
|---|---|
| `on(ctx, schoolId, memberId)` | Every draw of the register and every sale. True only after the server said discounts are on. |
| `price(ctx, shop)` | The server's price for a cart with a discount or a code (`POST /v1/pro-shop/discounts/quote`), as `{ state, body, message }`. Null for a cart with neither: the register then adds it up itself. |
| `forSale(ctx, shop)` | At the tap on the charge button: `{ lines, discounts, promoCode, active, body }`, or `{ problem }` when the sale cannot start yet. |
| `lineHtml(ctx, shop, index)` | Under a cart line: the Discount button, or the discount on it with Remove discount. |
| `owedHtml(ctx, shop)` | Above the items: what the student still has coming, as chips. |
| `codeHtml(ctx, shop)` | The promo code box with Apply. The box keeps the id `pos-promo`. |
| `waitHtml(ctx, quote)` | While the price is on its way, or when the server refused the discount. |
| `sheetHtml(ctx, shop)` | The Discount sheet and the size picker, drawn over the cart. |
| `handle(act, el, ctx, shop)`, `onInput(target)` | Every tap that starts with `pos-dc-` and every box whose id does. |
| `takePending()`, `dropPending()` | The owed discount that waits for a custom uniform being built. |
| `saleOver()`, `changed()`, `reset()` | A sale was put away. A discount was used or taken back. Another person signed in. |

`shop` is `discountShop(ctx)` in `pos-desk.js`. A discount is kept on its own cart line as `line.discount`, so the place of a line in the cart is its place in the stock list (`stockLine`). On the two money routes `discounts[n].line` counts the lines that are sent, and an item priced $0.00 is not sent.

A sale that comes to $0.00 goes: stock `start` with `free: true`, `POST /v1/pro-shop/discounts/free-sale`, stock `finish`. No card is called. The plain "No charge" way to pay is not offered while discounts are on.

`CrmSalesDesk` shows a free sale and the discounts of a paid sale (`openFree(ctx, saleKey)`, acts `pos-sales-free…`), with Take back only when the server says `mayTakeBack` (a login on the list "Who may give by hand and take back").

While discounts are on, a cart with items has the class `sdc-fit` and two boxes: `#pos-cart-scroll.sdc-scroll` (the items, the code box, the ways to pay, the small print) and `.sdc-foot` (the totals, the sale note, the charge button, and the one line of a free sale). The foot never scrolls away, so the button covers no line. With the switch off the cart has neither box and is the one from before. `mayManual` in the list answer is the same list: only then does the Discount sheet show "Other discount", and "Give it even when the limit is used up" only when a rule of that line is in the answer's `usedUp`.

## window.CrmAdpOrders (adp-orders.js), acts `pos-adp-`

The Free ADP and Tiger Leaders items card on Pro Shop, Orders: the forms from lvlupma.com and their two free items. `pos-desk.js` is not edited for it. It draws `card(ctx)` above the orders when this hook exists, and passes it every tap (`handle(act, el, ctx)`) and every box (`onInput(target)`) that starts with `pos-adp-`. The script tag sits before `pos-desk.js` in both pages.

| Call | What it does |
|---|---|
| `card(ctx)` | The card as HTML. An empty string in sample mode (`ctx.live` is not true), before the first answer, when the server says `{ on: false }`, and on any answer that is not the card's. It asks `GET /v1/pro-shop/adp-orders?school=<id or all>&show=<open or done>` once per person, school and tab, and again after `changed()` or a press. |
| `handle(act, el, ctx)` | True when the act starts with `pos-adp-`. A press the server did not offer in `may` is not sent. |
| `onInput(target)` | Keeps what was typed in a `pos-adp-` box. True only for the student search, which draws again. |
| `changed()` | The next draw reads the list again. The card stays on the page meanwhile. |
| `reset()` | Forgets everything. The card also does this by itself when the person in the token changes. |

It uses `ctx.live`, `ctx.api`, `ctx.render`, `ctx.esc`, `ctx.money`, `ctx.schoolId`, `ctx.school`, `ctx.token` and `ctx.findPeople`. It sends only what was picked or typed: a student id, a size, a name, Youth or Adult, a tick, a note. It never sends a price, a value or a state. The one amount is in Settings, "Extra Adidas cost shown to families": words for the form, it prices nothing.

It draws nothing and asks nothing on the Go Ninja side (`CrmSide.now() === 'goninja'`). Every box has `data-caret`, and so has each form block (`pos-adp-form-<id>`), so `noteCursor` in staff.js keeps the cursor there while the page is drawn again. A list that did not load keeps the heading and the tabs, with a Try again button (`pos-adp-retry`).

Every button comes from the server: `application.may.*` for the form, `item.mayHandOver` for the weapon, `may.settings` for Settings. A refusal is shown as the server wrote it. No answer is shown as "No answer came back. Refresh the page and look before you try again." and nothing is said to have happened.

After a press that worked, the card calls `CrmShopDiscountCart.changed()` and `CrmShopDiscountAdmin.changed()` when they exist, so the Owed chips and the report are read again. When a line on Orders moved (Approve, The fee is paid, Order now, Hand over from the shelf, Take back) it reads the Orders list again through the built act: `CrmPosDesk.handle('pos-desk-retry', null, ctx)`.

Take back posts to the built route `/v1/pro-shop/discounts/sales/<sale number>/void` with the sale number as it is (`adp:<form id>:uniform` or `:weapon`). The colons are not encoded: the router does not decode a path part, so an encoded number answers "That sale was not found."

On Orders, a line the server marks `freeAdp: true` cannot be moved to Ready for pickup or Picked up before it is received. The server refuses both as well (`adp_not_received`).

## window.CrmUpgradeDesk (upgrade-desk.js), acts `ud-`

Payments of a membership upgrade: the upgrade fee, a year paid in full, the rest of a prepaid year, and the background check reminder. The server keeps them as rows. Nothing collects one by itself.

| Call | When |
|---|---|
| `html(ctx, who, methods, desk)` | On a live profile, above the payment plans. It draws the Upgrade payments card from `desk.upgradeFlow.upgrades` and returns `''` when that key is absent, which is how the server says the upgrade switch is off. |
| `dueHtml(ctx)` | Payments to fix, after `CrmPlanDesk.dueHtml`. Upgrade payments to take, from `GET /v1/upgrades/due`. A 404 draws nothing. |
| `handle(act, el, ctx)` | Every tap, after `plan-`. |
| `reset()` | Forgets what it holds. |

`ctx` is `moneyCtx()` in `staff.js`. On the profile it also has `owner`, true for an owner login. `methods` are the saved cards and bank accounts of the family, as the payment plans get them.
A payment is taken in two steps: `POST /v1/upgrades/:upgradeId/dues/:dueId/take` with `quote: true` shows the amount, the card or bank fee and the total, then the press sends only `paymentMethodId` and `expectedTotalCents` (and `checkedInvoice` after the server asked about an earlier charge). This file never sends an amount, a category or a key. The other calls are `.../close`, `/v1/upgrades/:upgradeId/fee-discount`, `/v1/memberships/:id/upgrade-year`. The Upgrade step itself is in `plan-change.js` and is drawn only when a transfer preview carries `upgrade`.

**An upgrade fee that is not paid when a student leaves the program** (owner, December 29, 2026: "Ask me each time"). The server stops the change for everybody but an owner (`409 fee_unpaid`, with `unpaidFee` and `askOwner: true`). `plan-change.js` shows that sentence as it comes. For an owner the transfer preview carries `unpaidFee` (`dueId`, `cents`, `programName`, `state`, `message`, `tick`): the confirm step draws the message and a box with key `fee`, and the save sends `unpaidFee: { dueId, decision: 'stays_open' }` only when the box is ticked. `plan-change.js` decides nothing about the fee: taking it and closing it stay on the Upgrade payments card.

**Families cannot step down** (owner, December 29, 2026). Staff move a membership down with Change membership. The members app has no route for it: `GET /v1/me/upgrade` (upgrade-family.ts) only reads. It answers `changeBack`, the finished lines to show ("To change back to the standard membership, email us at …", one for each school with a student in ADP, Tiger Leaders or Legacy), and `offer`.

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
The pages read `GET /v1/leads/first-classes` and `GET /v1/leads/duplicates`. Merge shows only when the answer says `canMerge`, which needs the switch `lead_merge` and a school lead or an owner. An office manager (`ops`), the front desk and a login nobody gave a role do not get it. It asks first, in the page, then sends `POST /v1/leads/merge { keepId, mergeIds }`. The event filter on the lists reads `GET /v1/leads/events`.

## window.CrmPriceSheet (price-sheet.js), acts `ps-`

The price sheet, at `#prices`, on both sides. In no menu and never asked for until `CrmTools.flag('price_sheet')` is true. Every amount comes from `GET /v1/desk/price-sheet?locationId=` (`src/price-sheet.ts`). The page works out no price and no percent, and saves nothing.

| Call | When |
|---|---|
| `on()` | The switch is on. `tabAllowed('prices')` in `staff.js` reads it, and so does the Go Ninja menu in `side.js`. |
| `page(ctx)` | The page. It follows the school at the top. With "All schools" it shows its own school buttons. |
| `handle(act, el, ctx)` | Every tap. |
| `reset()` | Another person signed in. |

`ctx` is `priceCtx()` in `staff.js`: `esc, api, render, live, scope(), schools()`.

## window.CrmBadges (achievements.js), acts `bg-`, and window.CrmBadgeArt (badge-art.js)

Badges (LVLUP achievements), at `#badges`, in the LVLUP menu only. In no menu and never asked for until `CrmTools.flag('achievements')` is true. Everything comes from `/v1/achievements` (`src/achievements.ts`, and `docs/crm/ACHIEVEMENTS.md`): the badge list with names and words, one student's badges, and what this login may do (`canAward`). The page works out nothing. A badge is virtual only: nothing on the page is about a reward, and nothing on it charges, discounts or sends.

| Call | When |
|---|---|
| `on()` | The switch is on. `tabAllowed('badges')` in `staff.js` reads it. |
| `page(ctx)` | The page: Students (find one, give or take back a character badge), All badges (the list, read only). |
| `handle(act, el, ctx)` | Every tap. The search box listens for typing by itself and redraws only the list under it. |
| `reset()` | Another person signed in. |

`ctx` is `priceCtx()` in `staff.js`: `esc, api, render, live, scope()`.

`CrmBadgeArt.svg(key, size)` draws one badge as an SVG string. An unknown key draws a plain medal. The block between `BADGE-ART-CORE-START` and `BADGE-ART-CORE-END` is the same text as in lvlupma-website `members/crm-preview/portal-badge-art.js`. `test/achievements-ui.test.ts` here and `portal-achievements.test.js` there check it against the same fingerprint, so change both files and both fingerprints together.

## window.CrmLifeLinks (lifelinks.js), acts `lfl-`

LifeLinks (nominations for LVLUP students, in place of the paper form), at `#lifelinks`, in the LVLUP menu only, under People. In no menu and never asked for until `CrmTools.flag('lifelinks')` is true. Everything comes from `/v1/lifelinks` (`src/lifelinks.ts`, and `docs/crm/LIFELINKS.md`): the four categories with their colours, the lists, the counts, the limits, and what this login may do (`canDecide`). The page works out nothing. Nothing on it charges, discounts or sends.

| Call | When |
|---|---|
| `on()` | The switch is on. `tabAllowed('lifelinks')` in `staff.js` reads it. |
| `count()` | Nominations waiting at the school on screen, for the menu row. 0 until the first answer is back. |
| `pull(ctx, again)` | Asks for the counts. `staff.js` calls it when it draws the menu row and when the school changes. It asks once for each school unless `again` is true, and never while the switch is off. |
| `page(ctx)` | The page: To review (approve, decline), Clips to hand out, History, and Add a nomination (find a student, category, reason). |
| `handle(act, el, ctx)` | Every tap. The search box and the reason box listen for typing by themselves, so the keyboard stays up and what was typed is kept. |
| `reset()` | Another person signed in. |

`ctx` is `priceCtx()` in `staff.js`: `esc, api, render, live, scope()`. The logo is `ui/lifelinks-logo.png`.

## The menu (`staff.js`)

One table draws the LVLUP and Both menu everywhere: the side menu of a computer, the narrow strip and the wide menu of an iPad, and More on a phone.

- `MENU_TOP` are the rows that are always there: Today, Class schedule, Messages, Staff.
- `MENU_GROUPS` are People, Programs and Money. A closed group shows the sum of the counts inside it. The group that holds the open page is open. What somebody opened or closed by hand is kept in this browser under `lvlupStaffMenuGroups`.
- `menuItem(id)` is one row, or null when this login does not have it. A group with no row is not drawn. Add a page there and in one of the two lists, and nowhere else.
- **Staff** is one row for the time clock and the staff schedule, at `#staff` (`staffPage`). While the switch `staff_schedule` is off it links `/#clock` and `/classic.html#schedule`, each in a new tab, as the two menu rows did. While it is on, it lists `clock.html`, My schedule, Time off, Staff schedule and Hours, and each of those pages has the same list above it (`staffTabs`). Their addresses did not change.
- The Go Ninja side keeps its own table (`MENU` in `side.js`), with the same single Staff row.
