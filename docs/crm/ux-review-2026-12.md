# Staff CRM usability review

Follow-up the same day: the owner asked for revenue to stay at the front of Today. Check-in moved back under the Vital Stats block and kept its name search and Enter behavior. Settings is a labeled button on the school bar for administrators, and it shows up in search.

Reviewed December 12, 2026, in the sandbox preview (`crm/preview/staff.html`) with sample data only. Walked the desk as a front-desk person and an instructor would: find a student and check them in, open a profile, look at the schedule, sell an item and make another charge, mark an order, clock in, open a failed payment, start an event, and send a message.

Staff are not technical. The flip off GymDesk is planned for December 31, 2026. This pass keeps the existing look. It does not change feature-flag defaults, charging, Authorize.net, outbound messaging, auth, or parked mode.

Screenshots of the main screens, before and after, at desktop (1440), iPad landscape (1024), and iPad portrait (768), are in the pull request.

## What a shift actually feels like

The app opens on owner charts (revenue, attrition, trial conversion) before the work of the shift. Check-in was a name box labeled “Name” with the placeholder “Riley”, under classes, under those charts. The left rail was one flat list of ten items, several named for the system (“POS”, “Door & money”, “Financials & Billing”, “Messages & Automations”, “Class pulse”). A phone hid half of them behind More, and the links `#pos`, `#schedule`, and `#events` did not open those pages after the desk had already loaded.

Pro Shop said “Dry run” and “Authorize.net” and “sandbox”. Failed payments said “dunning” and “sample ladder”. Refunds showed a developer note about the gateway. The schedule told a practice user that the list was the live one families book from. Door check-in asked for a code like `sample-riley`.

## Findings

Impact is what it costs a person at the counter on a busy night. “Fixed” means this pull request. “Later” means left alone on purpose.

| # | Impact | Finding | Status |
|---|---|---|---|
| 1 | High | Check-in was below the owner dashboard, then briefly moved above it. The owner wants revenue on the front. | Fixed as requested. Vital Stats stays first. Check-in sits under that block. Enter still checks in the one matching student. Header search still finds a student. |
| 2 | High | Nav names and one long list. “POS”, “Door & money”, “Financials & Billing”, “Messages & Automations”, and “Class pulse” do not say what to tap. | Fixed. The rail is Desk, People, and Shop & billing. Names are Today, Schedule, My Shift, Class feedback, Members, Events, Messages, Pro Shop, Door desk, and Billing. |
| 3 | High | No way to jump to a student or a page from anywhere. | Fixed. “Find a student or a page” stays in the school bar. `/` or Ctrl/Cmd+K opens it. A name offers Check in and Open. A page name opens that page. |
| 4 | High | Practice banners used developer language and sounded like something was broken: Dry run, Authorize.net, sandbox, flag names on a membership and a review link, “Cutover”, “dunning”, a refund “hook”. | Fixed on the screens a desk person hits. The register says it does not charge a card. Failed payments say “Try the card again”. The old cutover chip is “Getting ready”. |
| 5 | High | Selling took extra reading. Add was not the blue button. “Variant”, “SKU”, “Misc charge”, and “Preview” are not desk words. At 1024 the cart sat in a narrow column beside the products, and orders were a wide table. | Fixed. Add is the blue button. Size, Other charge, and No charge replace those labels. Orders is the tab name. On a tablet the cart stacks under the products and each order is a card. |
| 6 | Medium | “Lock kiosk on this class” was a full-width blue button on every class, louder than check-in. | Fixed. It is a plain button. Check-in and Clock in stay the blue actions. |
| 7 | Medium | The schedule note said the practice list was what families see. | Fixed in Demo. Live mode still says a change is what families see, because that is true there. |
| 8 | Medium | Door check-in asked for a sample code. Today’s check-in asked for a name. Two doors. | Partly fixed. The door accepts a first name (Riley) and still accepts the old sample code. The two screens are still separate. See Later. |
| 9 | Medium | Bookmarks and the browser Back button did not open Schedule, Events, Pro Shop, Messages, or Billing after the page had loaded. | Fixed. Those hashes open the page. `#messages` and `#billing` work on the first load too. |
| 10 | Medium | Empty spots were a red alert or “Nothing waiting.” | Fixed on check-in, the cart, product search, orders, and the class list. |
| 11 | Medium | A confirmation toast sat on top of the school bar and the next button. | Fixed. On the staff desk it sits at the bottom, above the phone tabs. |
| 12 | Medium | iPad landscape (1024) used a left rail with 36px rows. Portrait (768) was fine as a tab bar, but the long orange preview note ate the top of the screen. | Fixed. Rail rows are 44px and the rail stays put while the page scrolls. The staff note is one calm line: practice studio, nothing is charged or sent. The long note remains on the member preview. |
| 13 | High | Today is still an owner dashboard. Revenue, attrition, and trial conversion come right after check-in. A front desk person and an instructor do not need that to run a class. | Later. Splitting “my school today” from the owner home is a real layout change and should follow who is signed in (`dashRole`), not a single preview. |
| 14 | High | Two check-in tools. Today is a name list. Door desk is a second list with its own script. Staff will not know which one “counts”. | Later. One check-in, with the door list as the people already here. |
| 15 | Medium | Booking a trial is inside Members → pipeline, not next to + New. Creating an event is clear once you are on Events. A walk-in trial still takes too many taps. | Later. Put “Book a trial” on Today beside Enroll. |
| 16 | Medium | Door desk still has a Pro shop tab that only sends you to Pro Shop. | Later. Remove that tab so Pro Shop is the only shop. |
| 17 | Medium | The member list is a 920-row sample with repeated names and a note about a November snapshot. Search works. The page still feels like a report. | Later. A short “who is here / who is new” list, with the full roster behind a filter. |
| 18 | Medium | Messages mixes a family reply with system-email on/off switches for every school. The reply now says it does not email or text anyone. The switches still look like they send. | Later. Move those switches to Billing or settings, and label them “This message is turned on.” |
| 19 | Medium | Admin settings, GymDesk import, and plan setup still show dry-run and flag names. Owners need that. Desk staff should not land there. | Later. Keep the words, and keep the gear icon admin-only (it already is). |
| 20 | Low | The week time grid still scrolls sideways between 901px and about 1100px. Under 900px it already stacks by day. | Later. Use the stacked day list up through iPad landscape. |
| 21 | Low | Class feedback and waiver rules are under More on a phone. That is acceptable. Pro Shop is also under More, which is one extra tap at the register. Search covers it. | Later. If the register is the main iPad job, swap Events and Pro Shop in the bottom bar. |
| 22 | Low | Search and check-in rebuild the whole page on each letter, which is how the desk already searches. On a slow iPad that can feel sticky. | Later. Update the list without redrawing the rail. |

## What changed for staff

- **Today** opens with “Check someone in”. Type a first name, tap the student, or press Enter when one name matches. An expired card still stops the check-in.
- **Find a student or a page** is always next to the school picker. `/` or Ctrl/Cmd+K. Esc closes it.
- **The left rail is grouped** and uses the names above. On a phone the bottom bar is still Today, Members, Schedule, Events, and More. More lists the rest in the same groups.
- **Pro Shop** is the register. Add is blue. Other charge is the old misc charge, same fields, same payment choice, same route. Orders is the old fulfillment list. The page still says a completed sale does not charge a card, and stock at the school still updates.
- **Failed payments** reads as a card that did not go through, with “Try the card again”.
- **Getting ready** is the old cutover checklist, in plain titles. It still does not load live totals.
- **Schedule, messages, and billing** say when the practice studio is not sending or charging. Live mode is unchanged.

## What did not change

Feature-flag defaults, charging, Authorize.net, outbound email and text, sign-in, and parked mode. No migration. Nothing was deployed. The preview was not pointed at live Firebase, GymDesk, or production Supabase.

Door check-in still only updates the practice list. A first name is an extra way to find the same sample students. The old sample codes still work.

## Risks

- Staff who learned the old rail labels (“POS”, “Door & money”) need the new names. The page addresses (`#pos`, `#floor`, `#fulfillment`) still open the same screens.
- A receipt that used the “Preview” payment choice now says “No charge”. The choice itself is the same and still does not call the processor.
- The shorter practice line on the staff header no longer explains that the member preview is a different site. That longer note is still on the member preview. People testing both sites in one browser should read it there.
