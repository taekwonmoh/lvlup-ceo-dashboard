# The two sides: LVLUP and Go Ninja

Everything here is off until `GET /v1/staff/me` answers with `sides`. Without that key nothing is drawn, no request changes, and a side saved on the device is forgotten.

| File | What it is |
|---|---|
| `side.js` (`CrmSide`) | The side and location of this device, the one table of menus (`MENU`), which pages belong to one side (`ONLY`), which pages need one location first (`ONE_PLACE`), and the switch at the logo |
| `goninja-home.js` (`CrmGoNinjaHome`) | Today on the Go Ninja side. Clicks start with `gh-` |
| `after-school.js` (`CrmAfterSchool`) | After School, Waunakee only. Clicks start with `ak-` |
| `camps-desk.js` (`CrmCampsDesk`) | Camps, no-school days and Parent Night Out, the number of spots, one roster, and the paper. Clicks start with `cd-` |
| `gn-kid.js` (`CrmGnKid`) | One child on any of those pages: allergy and pickup words, check in, picked up, and the facts form. Clicks start with `gk-` |

## Where the other files ask

- `staff.js`: `CrmSide.use(...)` once at the start, `learn(sides)` when the login answers, `settle(ui)` and `hold()` before each draw, and the block "The two sides" for the rest. `sideMoved()` drops every loaded list and asks again.
- A list request adds `CrmSide.query()` (`side=goninja`), or names one location. `both` adds nothing.
- `schoolOptions()` goes through `CrmSide.schools(...)`, so Enroll, events and leads offer the locations of this side only.
- The shop goes through `CrmSide.shopHtml(...)`. The location of a sale decides which bank account gets the money, so a sale of the other side is cleared, and one with no answer yet is said in words.

## Adding a page

1. Add a row to `MENU` in `side.js`. `where` has a letter for each menu: `r` side menu, `b` phone bar, `m` More, `f` Find.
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
