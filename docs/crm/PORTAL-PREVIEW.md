# Member portal and staff desk preview

Sandbox only. These pages do not change `index.html`, the live staff dashboard, or `api.lvlupma.com`. Orders are previews. `BILLING_CHARGES_ENABLED` stays `0`.

## Open it

From the repo root:

```bash
python3 -m http.server 8765
```

Then open:

- Member app: `http://127.0.0.1:8765/crm/preview/member.html`
- Staff desk: `http://127.0.0.1:8765/crm/preview/staff.html`
- Retention Radar: `http://127.0.0.1:8765/crm/preview/retention-radar.html`
- Go Ninja web: `http://127.0.0.1:8765/crm/preview/goninja.html`
- Chooser: `http://127.0.0.1:8765/crm/preview/index.html`

The header switches between **Member** and **Staff**, and between **Demo** and **Live**. Demo opens immediately with the Sample family and no sign-in. Live talks to `https://lvlup-crm-api.mike-moh.workers.dev`. Names in Demo are the Sample family. Nothing on these pages is a real member, and the pages do not show phone numbers.

The member app is one tap at the top to switch Riley, Avery, or Jordan. On a phone the staff desk has five tabs: Today, Members, Schedule, My Shift, and More. More opens Financials & Billing, Messages, and Class pulse. The desktop rail still lists those pages on their own. Today has a **Front Desk** | **Tasks** | **Lobby QR** switch. Front Desk opens on a full day of sample classes, plus a membership snapshot, a Clock in chip, and an **I have 20 min** shortcut. Tasks and both chips open My Shift. My Shift is the clock, **I have time**, the Daily, Weekly, Monthly, and Cycle checklists, **Log what I did**, and the next 7 days of sample shifts. The time plan and the checklists are the same list. A check in either place marks it done in both. Admin items (billing, reports, data entry, ordering, campaigns) sit in an Owner / Grok Bot queue that instructors do not see. The five staff names are fictional. Checks, logs, and points stay in this browser (`lvlupCrmPreviewV1`). The sample clock-in is a few hours before the page loads. The payroll button downloads a QuickBooks-ready preview and does not update QuickBooks. `PRODUCTIVITY_ENABLED` stays `0`.

## Count snapshot

Staff → Members, Camp, and Academy use generated sample names and the counts in `crm/preview/gymdesk-counts-2026-11-30.js`. The file is labeled **as of Nov 30, 2026 (GymDesk, approximate program split)**. A banner on those screens says **Sample names, real counts as of Nov 30, 2026**. Names are mixed from a seeded syllable list. The file has no member names, GymDesk ids, emails, or phone numbers, and the preview does not call GymDesk, Firebase, or Supabase.

Active members exclude frozen and canceled. LVLUP is 691: Waunakee 367 (317 TKD only, 25 Fitboxing only, 21 both, 4 with no program, plus 4 frozen), Verona 148 (145 TKD, 3 with no program, plus 3 frozen), East Madison 77 TKD, DeForest 99 TKD. Go Ninja Waunakee is 152: 101 Movement Academy only, 21 Movement Academy and After School Program 2026-27, 1 Movement Academy plus the 2027-28 After School waitlist, 9 After School only, 20 with no program. That is 123 Movement Academy and 30 After School Program 2026-27. Go Ninja Verona is 77, all Movement Academy.

The members list has school chips, including **All LVLUP schools**, and program chips. LVLUP chips are Active TKD, Active Fitboxing, Both, and All. Someone in both programs is listed under each program and wears a **both** badge. Go Ninja uses the same pattern for Movement Academy, After School, and Both. The list renders 40 names at a time. Today’s snapshot repeats active counts by school, TKD and Fitboxing, camper-weeks, unique campers, and upcoming Ninja Movement Academy enrollment.

Summer Camp 2026 is Members → Camp. Weekly booked counts are in the seed. Unique campers are counted from booking ids: Go Ninja Waunakee 107 / 312, Go Ninja Verona 36 / 49, Waunakee RAT Camp 48 / 48, Verona RAT Camp (Aug 17-21) 31 / 31, East Madison RAT Camp (Aug 10-14) 20 / 20. The season is 460 camper-weeks. The company unique total is 226 and is tagged **approx**, because 16 kids attended two places. DeForest has no camp row.

Ninja Movement Academy is Members → Academy. A session is current, upcoming, or past by comparing its dates with today. On Nov 30, 2026 nothing is current. Upcoming Go Ninja Waunakee sessions enroll 13 students (3, 1, 5, 3, and 1 of their capacities). Past rows are expired enrollments whose dates were not in the snapshot: 114 students. Each enrolled count opens that session’s sample list.

Schedule & Events seeds classes for Waunakee, Verona, East Madison, DeForest, Go Ninja Waunakee, and Go Ninja Verona inside LVLUP hours: Monday–Thursday 2:00–8:30p at every school, Friday 3:00–7:30p at Waunakee only, Saturday 9:00a–1:00p at every school except DeForest, closed Sunday. The day view opens on a 14-day strip. Each class shows the time, the name, the school, enrolled/capacity with a fill bar, and a waitlist count when there is one. Tapping a class opens a sample roster. The school menu filters the rows. Week is a time grid. Month shows a class count on each day. Bookings and waitlist start with sample rows from the member app, so the list is not empty.

The staff top bar has a **School** menu: All Schools, Waunakee, Verona, East Madison, DeForest, Go Ninja Waunakee, and Go Ninja Verona. The choice is stored in this browser (`lvlupStaffSchoolScope`). A signed-in sandbox session also saves it on `staff_users.ui_prefs.home_school` through `PATCH /v1/me/prefs`. A login that only has some schools sees those schools, and All Schools only when more than one is allowed. All Schools combines collected revenue, the projected month, and the goal, and lists each school in a short table. One school shows that school’s Vital Stats.

### Vital Stats trends

Today → Vital Stats opens with a **6 mo / 12 mo** switch (6 months is the default). Five cards follow: total revenue (bars), active students (line), attrition rate (line; a drop is green), new enrollments against cancels (paired bars), and trial-to-member conversion (line). Each card shows the latest month and the change from the month before. Tap a card for a larger chart with month labels. Tap or hover a month to read that month’s value. The **Today** row under the charts is unchanged: attendance, collected, projected, the month goal, and the other quick tiles.

All Schools sums active students, revenue, enrollments, cancels, and trials, then recomputes attrition and conversion from those totals. One school, including Go Ninja Waunakee and Go Ninja Verona, uses that school’s own series. A login limited to some schools only totals those schools.

The charts are drawn with inline SVG in `crm/ui/studio-ops.js`. No chart library is loaded. The latest month of **active students** is the Nov 30, 2026 snapshot in `crm/preview/gymdesk-counts-2026-11-30.js` (LVLUP 691, Go Ninja Waunakee 152, Go Ninja Verona 77, 920 altogether). Every earlier month is seeded, so a reload does not reshuffle it. Revenue, attrition, enrollments, cancels, and conversion are sample for every month, including November. The card says **Sample trend data**. Belt testing stays inside tuition. There is no test-fee line. The preview does not call the desk API for these months.

`GET /v1/studio/pulse` (and `pulse` on `GET /v1/studio/overview`) is still the one-month snapshot from `ownerPulse`. It does not return `trends`. No feature flag is turned on, and the preview does not request this shape. A later read, still with charges off, would add:

```json
{
  "trends": {
    "live": false,
    "sample": true,
    "label": "Sample trend data",
    "anchorMonth": "2026-11",
    "anchorSource": "gymdesk-counts-2026-11-30",
    "activeAnchored": true,
    "beltTestFeeCents": 0,
    "feeModel": "included_2027",
    "feeLabel": "Included with tuition",
    "charges": false,
    "sends": false,
    "scope": "all",
    "locationIds": ["waunakee", "verona", "eastmad", "deforest", "goninjaW", "goninjaV"],
    "months": [
      {
        "key": "2026-11",
        "label": "Nov",
        "yearLabel": "Nov 2026",
        "activeStudents": 920,
        "revenueCents": 0,
        "newEnrollments": 0,
        "cancels": 0,
        "trials": 0,
        "attritionPct": 0,
        "conversionPct": 0
      }
    ]
  }
}
```

`scope` is `all` or one canonical location id. `months` is oldest first and ends on `anchorMonth`. For a single school, `activeStudents` on that last month is the snapshot total for that school. For `all`, it is the sum, and `attritionPct` is cancels ÷ (active students + cancels), not an average of the school rates. `conversionPct` is new enrollments ÷ trials. `revenueCents` is an integer. `beltTestFeeCents` stays 0. `live` stays false until a real monthly source exists. Until then the numbers above for revenue and the rates are illustrative zeros, not the sample series the preview draws.

**Monthly Tuition Check** is the tuition-and-membership draft book for the current month and the next eleven. LVLUP Martial Arts is Waunakee, Verona, East Madison, and DeForest. Go Ninja is a separate figure and is not added into the LVLUP number. Pro shop, events, camps, parties, fees, and processing fees are left out. Belt testing is included with tuition and is not priced. Demo mode uses the sandbox book in `crm/src/scheduled-tuition.ts`. Live mode reads `GET /v1/reports/scheduled-tuition?location_id=&months=12` when the database is up, and the same demo book when it is not. Nothing on the card is charged.

Go Ninja web (`goninja.html`) is the branded landing and enrollment preview for Go Ninja Waunakee and Go Ninja Verona. It has three flows: the 8-week Ninja Movement Academy (`#academy`), summer camp week picking (`#camp`), and afterschool family management (`#afterschool`). Sibling prices come from `crm/lib/household-discounts.js`. Staff edit those rates on Financials & Billing (`staff.html#billing`). Names are the Sample family. Nothing on that page is charged.

`lvlupma.com/members/crm-preview` and `staff.lvlupma.com` are separate sites. Their demo data is not shared. A staff-to-parent test uses the member app on the staff host: `staff.lvlupma.com/crm/preview/member.html`. On that same host, the member app and the staff desk share one sample studio in this browser. Mark a hoodie ready on the staff desk, then open the member app on the same host and it shows **Ready for pickup at Waunakee**. Reset sample data from **More → Sandbox connection** on the member app, or **Messages → Sandbox connection** on the staff desk.

## Class pulse

Staff → **Class pulse** (`staff.html#pulse`) is a per-class check, separate from the HQ home tiles. On a phone it is under More. Send records a check for the classes selected on a chosen day. Routine asks a student after every N classes they attend. N is editable (1 to 30) and the routine can be turned off. Responses list the stars, instructor, class, school, date, and optional note, grouped all together, by instructor, or by location.

The student answers in the member app (`member.html#pulse`), also linked from Home when a check is waiting and from More → Class check. The form is stars from 1 to 5, the instructor (filled from the class, and switchable between the sample instructors), and an optional note.

`PULSE_DELIVERY_ENABLED` stays off. Recording a send stores it in this browser (`lvlupCrmPreviewV1`). Nothing is emailed or texted, and the check is not a public review. Names are the Sample family. The attendance counts on the routine screen are sample data.

## Waivers

Staff → More → **Waiver rules** (`staff.html#waivers`) is the type-by-waiver matrix. Library edits and the one-item toggles are on that same screen. Enforcement is off, so a check-in can continue after the waiver prompt.

Member → More → **Documents** (`member.html#documents`) lists signed copies and waivers that still need a signature. Avery Sample needs the Go Ninja waiver. Parker Sample signed an older LVLUP version and needs a new signature. Riley Sample’s current LVLUP waiver is already signed. One guardian can include more than one child before signing. The copy stays in this browser.

## Sandbox API

**Demo** is the default and needs no sign-in.

**Live** reads `GET /v1/pro-shop/items` from the sandbox worker. The response includes `charges: false`. Sign in from the card on Home, Pro Shop, or the staff Today page. A pasted Firebase ID token is what live calls send. Demo mode stays on the sample studio and does not call the API. The sandbox code and session token remain for a local demo; they are not sent while a Firebase ID token is saved, and local tokens stay off. Sign out clears both. Protected calls fall back to the sample studio when you are signed out, the token is refused, or the API is offline. This repo does not deploy the worker.

`GET /v1/pro-shop/items` returns the catalog.

`POST /v1/pro-shop/orders` creates a preview order. Send `studio_pickup` plus `pickupLocationId`, or `ship_to_home` plus a street, city, state, and ZIP. The response has `charged: false`.

`GET /v1/pro-shop/orders` is the family's own orders, or the staff pickup and shipping queue for their schools.

`PATCH /v1/pro-shop/orders/{id}/fulfillment` moves one step: Mark Ready for Pickup, Mark Picked Up, Mark Packed, Mark Shipped, or Mark Delivered.

## Schema

Local tests apply `crm/migrations/014_pro_shop_fulfillment.sql`.

On a new empty Supabase project only, apply `crm/supabase/migrations/20261127000014_pro_shop_fulfillment.sql`. The copy named `014_pro_shop_fulfillment.sql` is the same SQL, guarded so a lexical sort that runs it before the core schema does not fail. Do not apply it to project `xxyndswrierztzdbjvrd`.

`pro_shop_items`, `pro_shop_orders`, and `pro_shop_order_lines` have row level security and `crm_app` policies. There is no anon policy. An item can allow `studio_pickup`, `ship_to_home`, or both. Pickup moves `ordered` → `ready_for_pickup` → `picked_up`. Shipping moves `ordered` → `packed` → `shipped` → `delivered`. `charged` stays false.

East Madison is shown as Madison, WI 53718. Practice videos use a Vimeo player URL with `texttrack=false`. The upgrade screen says that belt testing is included with tuition.
