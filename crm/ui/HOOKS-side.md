# The two sides: LVLUP and Go Ninja

Everything here is off until `GET /v1/staff/me` answers with `sides`. Without that key nothing is drawn, no request changes, and a side saved on the device is forgotten.

| File | What it is |
|---|---|
| `side.js` (`CrmSide`) | The side and location of this device, the one table of menus (`MENU`), which pages belong to one side (`ONLY`), which pages need one location first (`ONE_PLACE`), and the switch at the logo |
| `goninja-home.js` (`CrmGoNinjaHome`) | Today on the Go Ninja side. Clicks start with `gh-` |
| `after-school.js` (`CrmAfterSchool`) | After School, Waunakee only. Clicks start with `ak-` |
| `gn-booking.js` (`CrmGnBooking`) | Booking of camps and nights: the switch for goninja.net, the prices, one date on or off the website, "Needs a look", a child who was paid for by card, moving, taking off, free credits, and the camps on a student's page. Clicks start with `gb-` |
| `gn-caller.js` (`CrmGnCaller`) | "Book for a family" (was "Book for a caller") at `#camps/book` and `#nights/book`: children, dates, the price from the server, and the card. Clicks start with `gc-` |
| `camps-desk.js` (`CrmCampsDesk`) | Camps, no-school days and Parent Night Out, the number of spots, one roster, and the paper. Clicks start with `cd-` |
| `web-asks.js` (`CrmWebAsks`) | Families who wrote on goninja.net or lvlupma.com: who to call on Today of both sides, what they asked on a lead, and where sales came from. Off until its switches are on (`docs/crm/WEB-REQUESTS.md`). Clicks start with `wr-` |
| `gn-kid.js` (`CrmGnKid`) | One child on any of those pages: allergy and pickup words, check in, picked up, and the facts form. Clicks start with `gk-` |

## Where the other files ask

- `staff.js`: `CrmSide.use(...)` once at the start, `learn(sides)` when the login answers, `settle(ui)` and `hold()` before each draw, and the block "The two sides" for the rest. `sideMoved()` drops every loaded list and asks again.
- A list request adds `CrmSide.query()` (`side=goninja`), or names one location. `both` adds nothing.
- `schoolOptions()` goes through `CrmSide.schools(...)`, so Enroll, events and leads offer the locations of this side only.
- The shop goes through `CrmSide.shopHtml(...)`. The location of a sale decides which bank account gets the money, so a sale of the other side is cleared, and one with no answer yet is said in words.

## Adding a page

1. Add a row to `MENU` in `side.js`. (The LVLUP and Both menu is `MENU_TOP` and `MENU_GROUPS` in `staff.js`: see "The menu" in `HOOKS.md`.) `where` has a letter for each menu: `r` side menu, `b` phone bar, `m` More, `f` Find.
2. If the page is for one side, add it to `ONLY`. If it needs one location, add it to `ONE_PLACE`.
3. Colors go under `html[data-side="goninja"]`, so the LVLUP side keeps its look. The side menu is one design at the end of `portal.css`. The Go Ninja side only changes its `--rail` colors.

## Rules for these pages

- A missing allergy, medical or pickup fact says "Nothing on file".
- A problem always has words or an icon, not only red.
- Every save that got no answer says so. The same press again sends the same `key` or the same `was`, so nothing is saved twice.
- `CrmSide.focusOn(id)` puts the cursor somewhere after the next draw. Use it whenever the button that was pressed goes away. With `'show'` as the second word the page also moves there, for a list that opens far below.
- Everything that saves goes through `CrmGnKid.send(ctx, path, options)`, not `ctx.api`. A list that was asked for before the save is then thrown away and read again.
- A list with Check in goes through `CrmGnKid.steady(...)`, so no child moves under a finger. `staff.js` calls `fresh()` when another page opens.
- `staff.js` calls `CrmGnKid.refresh(ctx)` every 30 seconds and when the page comes back to the front.
- A person with `barred: true` is on the "may NOT pick up" list. Use `CrmGnKid.people(list)` for anybody shown as able to pick up. It leaves them out.
- While anybody is on that list, also on another entry of the child, a name that is typed goes with `idName`, the name staff read on a photo ID. Without it the server answers `check_id` with `needId: true`. Names chosen from the list go without it, except a person with `askId`: `no_name` ("Dad"), `look` (Marc Parent), or `new` (put on file today). `noName: true` in the answer means the box starts empty. The server decides, and `askId` is only for the words on the page.
- When the name in that box changes, both ticks are cleared (`renamed` in `gn-kid.js`). The box and the ticks have `data-fresh`, so the page never shows another name than the one it sends.
- `may.pickupNames` is false for an instructor login. It counts only while somebody is on "may NOT pick up": then that login cannot add or change a pickup name.
- `added: { by, at }` on a parent or a pickup name is who put it on file. The server sends it only while somebody is on that list.
- "Keep typing" goes through `CrmGnKid.keepTyping(ctx)`. It puts the cursor back in the box it was in, so a box of a form has an id that starts with `gk-f-` or `cd-f-`.
- A phone number is plain text on these pages, never a link.
- `CrmGnKid.noteHtml(kid)` shows "Other note". Use it wherever the allergies of a child are shown.
- **Back.** `side.js` adds one step to the browser for each Go Ninja page. Something open on top (a sheet, a child's page, Enroll, Find, one party, one conversation) gets one extra step with the same address, so Back closes that first, also on the first page after the CRM opens. A Go Ninja form asks by itself when something is typed. For the others `side.js` asks "Close without saving?". A new thing that fills the page needs its back button in `INSIDE` there. Both and the LVLUP side have the Back of `staff.js` (`go`, `syncAddress`, and its `popstate`), which adds a step for a page, a student, a class and an event. On the Go Ninja side `sideSteps()` in `staff.js` turns all three off: `go(hash)` only writes the address, and `side.js` does the steps. An entry that the other sides wrote is never opened on the Go Ninja side, only its address is.
- **A new day.** `newDay()` in `staff.js` runs with the 30-second refresh, only for a login with the two sides.
- `CrmGnKid.dirty()` and `CrmCampsDesk.dirty()` say if something is typed and not saved.
- **Parties.** `partyCtx()` hands the location at the top over as `place` (empty outside the Go Ninja side). With one location there, the board follows it and has no location buttons of its own. A booking that is open keeps its own location and says so.
- **Settings.** `settingsCtx()` hands over `ninja`. A field with `lvlup: true` and the Memberships page are then left out. They are still in Both.
- **While camps are off** the no-school days are not in the CRM. `CrmAfterSchool.breaksHtml(ctx)` says so wherever children of the day are counted.
- A box with `data-fresh` takes its text from the page's own state and is not filled again after a draw. `data-select` selects its text when the cursor arrives.
- **What a family gets back.** The page never works it out. A row has `rule` or `payment.refund` from the server, and `GET booking` has `refundRules`, one line for each program. An older Worker sends one `refundWords`, and then the page shows that.
- **Refund windows.** `CrmTransactionsDesk` reads the payment again when a refund window opens and sends `wentBackCents`, what had gone back at that moment. A page that opens the window itself passes `about.wentBackCents` with what it showed.
- **Booking needs the new Worker.** `CrmGnBooking.ready(ctx)` is true when `GET sessions` says `may.booking`. Until then no button, price or tag of `gn-booking.js` and `gn-caller.js` shows, and nothing new is asked.
- **A price is never worked out on the page.** It comes from `orders/quote`, and the payment sends that total back. A total that changed is shown again and not charged.
- **A payment has one key.** `campPay` in this tab keeps the key and the location, before the payment is sent. A lost answer is looked up with it. The name of the family and the card are never kept.
- `CrmGnBooking.askButton(ctx, kid, name)` is the "Call the parent on file" button of a child with answers that wait. `CrmGnBooking.backButtons(ctx, one)` are "Put back" and "Another date" of a paid child who was taken off. Both give '' when there is nothing to press.
- `CrmGnKid.toldWords(one, people)` says what was typed online and is not checked. With `people` it leaves out what does not matter at the door. `twinWords` and `twinNot` do it for another line that may be the same child, and `waiverTold(kid)` for a waiver a stranger signed. A person with `toldNot: true` was named online as may NOT pick up: show it, and let nobody go before `checked` is saved. `CrmGnKid.sureParents(kid)` leaves out a parent who is not checked. Never show the others as able to pick up.
- A name typed online as may NOT pick up, with no answer yet, turns on the photo ID rule of the pickup window too (`guarded` in `gn-kid.js`, `isGuarded` in `src/gn-kids.ts`). `person.added.by` is `Online` for somebody a family typed on goninja.net.
- The refund window (`transactions-desk.js`) sends `itemId`, `anyway: true` when more is given than `owedCents`, and `everybody: true` for the whole payment. For a child who stays on the list it sends `keepsSpot: true`, after the person checked the box. With an API from before it works without them.
- `CrmTransactions.openRefund(ctx, { ..., itemId, amountCents, keepsSpot: true, reason })` opens the window for a part while the child keeps the spot. It answers with words when that is not possible, and those have to be shown. `CrmGnBooking.partButton(ctx, row, may)` is the button for it on the sign-up of a child, or ''. It needs `may.giveBackPart` from the roster.
- `CrmGnKid.halfName(name)` stops only what is surely no name ("Dad", "Avery's dad"). It never stops a name that `isFullName` in `src/gn-words.ts` takes, and a test compares both. The server decides the rest.
- **A refund is pressed by a person.** The pages open the refund window of `transactions-desk.js`. When it closes, `staff.js` calls `CrmGnBooking.refundClosed()`, and what is still owed is read again.
