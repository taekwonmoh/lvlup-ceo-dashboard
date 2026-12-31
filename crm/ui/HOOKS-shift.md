# My shift: how these pages plug in

Files, in the order `crm/index.html` loads them, before `staff.js`:

| File | What it is |
|---|---|
| `clock-people.js` | The special cases of the schedule, in one list. `classic.html` reads the same file. |
| `clock-rules.js` | `CrmClockRules`. No page and no network: shapes of the records, hours, paid days, who may do what. |
| `clock-store.js` | `CrmClockStore`. One listener on `ceo/timeclock`, saves, the presses that wait for a place, and the punches that wait for the internet. |
| `shift-desk.js` | `CrmShiftDesk`. The pages for the Staff row of the menu (`finds()`, drawn by `staffPage` and `staffTabs` in `staff.js`), the page, the boxes, keeping what somebody types. |
| `staff-schedule.js`, `time-off.js`, `hours.js`, `clock-setup.js` | The pages. Each calls `CrmShiftDesk.add(id, {html, acts, sets})`. |
| `clock-kiosk.js` | Only on `crm/clock.html`. |
| `../clock-sw.js` | Keeps `crm/clock.html` and its files for a start without internet. It reads the file names from the page itself, so a new file there needs nothing here. |

- `staff.js` calls `use(ctx)` before each draw, `keep()` before it replaces the page, and `restore()` after. The page
  is one kept element, so an open box, the cursor and the scroll stay when the CRM draws again.
- Every class and `data-act` starts with `sft-`. `sf-`, `ss-` and `sd-` belong to others.
- On the device: `lvlupClockPressed` (presses that are not a punch yet, or were refused), `lvlupClockWaiting` (punches on their
  way), `lvlupClockCopy` (what the clock needs to start without internet, and how far the time of the device is off; no emails, and PINs only of who used that device).
- `use({allowed})`: null is every school, an empty list is none.
- Switch: `staff_schedule` in `crm_feature_flags`. Off means no menu rows, no pages, and the old clock link with a
  "Staff schedule" link next to it (`/classic.html#schedule`).
- Who sees Hours is one line: `HOURS` in `shift-desk.js`.
