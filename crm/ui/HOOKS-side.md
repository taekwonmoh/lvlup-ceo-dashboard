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
3. Colors go under `html[data-side="goninja"]`, so the LVLUP side keeps its look.

## Rules for these pages

- A missing allergy, medical or pickup fact says "Nothing on file".
- A problem always has words or an icon, not only red.
- Every save that got no answer says so. The same press again sends the same `key` or the same `was`, so nothing is saved twice.
- `CrmSide.focusOn(id)` puts the cursor somewhere after the next draw. Use it whenever the button that was pressed goes away.
- A box with `data-fresh` takes its text from the page's own state and is not filled again after a draw. `data-select` selects its text when the cursor arrives.
