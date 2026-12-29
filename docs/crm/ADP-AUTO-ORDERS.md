# Automatic ADP and Tiger Leaders free orders

Every new ADP member gets two free Pro Shop items: a custom embroidered uniform and a Dragon combat weapon. Tiger Leaders get the same. Legacy does not. It is once per student, and it is part of the upgrade fee.

When a family sends the ADP or Tiger Leaders application on lvlupma.com, the CRM keeps the form and makes two waiting items. Staff see them on Pro Shop, Orders, on the card **Free ADP and Tiger Leaders items**. A waiting item becomes a real $0.00 order only when everything below is true. Nothing here charges, refunds or voids a card, calls a payment gateway, or sends an email or a text.

This builds on [SHOP-DISCOUNTS.md](SHOP-DISCOUNTS.md). The two free rules, the "once per student" limit, the Owed chips and Take back are that engine. This piece asks it. It keeps no second count of who already had an item.

## Switches

No new switch and no new environment variable. On means both of these are on in `crm_feature_flags`:

| Switch | Why |
|---|---|
| `adp_auto_orders` | This piece. It ships off. |
| `shop_discounts` | The free rules live there. With it off there is no rule to make an item free. |

`upgrade_flow` is only read: with it on, the upgrade fee row of the student is the fee. With it off, a school lead confirms the fee by hand.

With either switch off: the website door answers 409 `off` and saves nothing, the staff list answers `{ on: false }`, the card draws nothing, the daily step is not in the list of steps, and the Orders board has no `freeAdp` mark. Forms and items already on file stay in the database. Turning `adp_auto_orders` off is the undo.

One thing does not follow the switch: a free ADP weapon line that is already on Orders still cannot be moved to Ready for pickup or Picked up before it is received. That follows the data, so a piece cannot leave the shelf uncounted while the switch happens to be off. With the switch off the refusal says "Mark it Received first. If the piece came off the shelf, lower the count in Inventory by 1.", because the card and its Hand over button are gone then.

While the switch is off, the forms the CRM already took are hidden and have no Inventory rows on the old dashboard. The off file counts them by school. A family that sends its form again while the switch is off gets its two Inventory rows (see the shared contract below).

## Tables (migration 277)

| Table | Holds |
|---|---|
| `program_applications` | One row per form: the key, the program, the school the form said, the name and email typed, the size, the name for the back, Youth or Adult, the student it was matched to, approval, hold, the fee note. A later form of the same student points at the first with `same_as`. |
| `adp_free_items` | Two rows per form, `uniform` and `weapon`. State: `waiting`, `placed`, `had_before`, `declined`, `taken_back`. A placed row keeps its sale number `adp:<form id>:uniform` or `:weapon` and its Orders line. |
| `adp_order_settings` | One row. Whether cleared forms go on Orders automatically, the number of days after which a form is old, the combat weapon item with its Youth Dragon and Adult Dragon sizes, extra uniform sizes, and the extra Adidas cost shown to families. |

Row rules are on with no policy and no grant, like the discount tables. 277 refuses to run before 276 ("Run 276 first."). The undo file refuses while the switch is on and while any form is on file.

## What has to be true before an item is ordered

The server works this out fresh on every read and again on every try. A page is never trusted. In the order the card names them:

1. **One student is picked.** The form is matched by itself when the email belongs to a family and exactly one student of that family has the name typed. Otherwise staff pick the student. A form with no student shows at the school on the form and at every school where a family with that email has a student, so the school that can see the student can pick. The answer says which case it is (`familySchool`: `here`, `elsewhere` or null).
2. **Not two forms with different answers.** Staff pick the first or the newer one.
3. **Not on hold.** Any staff login of the school can put a student's waiting items on hold, with a note. Nothing is deleted. Only a school lead or an owner takes the hold off.
4. **Details can be used.** A uniform size from the list, a name for the back, Youth or Adult, and a Dragon combat weapon picked in Settings. A form older than the setting (60 days) asks staff to check the size once.
5. **The rule is on and covers the item**, and the item is fully free at today's prices.
6. **A school lead approved** with one tap. Any staff login can look. Only a school lead or an owner of that school can approve.
7. **The student is on ADP or Tiger Leaders**, or has a saved upgrade to it.
8. **The upgrade fee is settled.** With `upgrade_flow` on this is the fee row. When no fee is on record a school lead taps The fee is paid, with a note. An open fee cannot be confirmed away: it is taken on the student's profile.
9. **Not Adidas.** The free uniform is the standard Middleweight. A family that wants Adidas buys it at the register, where the free part comes off and they pay the difference. The weapon is still ordered. This is named last, so a form that still needs a school lead or the fee says that first.

Weapon size: what staff picked, else the birth date on file (12 or under is Youth, 13 and over is Adult), else what the form said.

**The Youth Dragon and the Adult Dragon are two sizes of the one combat weapon item** (owner, December 29, 2026). Settings picks that item twice, once with each size. Both sizes use the one free weapon rule, so a student gets one weapon whichever size it is. The shelf is counted for the item, not for each size. The card says so next to the count ("Youth and Adult together. Check the size before you hand it over.").

**The collar** (owner, December 29, 2026). The free uniform has the Leadership collar for ADP and for Tiger Leaders, at no extra cost. That collar is $0.00 on the price list. If somebody gives it a price, the uniform is no longer fully free: nothing is ordered and nothing is charged until an owner looks at it.

**The wording follows the program.** A Tiger Leaders form says "Free with Tiger Leaders" on the card, on the price line of the made to order uniform and in the notes on Orders. An ADP form says "Free with ADP".

**Tiger Leaders is not offered at DeForest** (owner, December 29, 2026). A Tiger Leaders form whose student's home school is DeForest is refused: it cannot be approved, its fee cannot be confirmed, Order now and the daily step order nothing, and the card says "Tiger Leaders is not offered at DeForest. Nothing will be ordered. A school lead declines this form." Before a student is picked it goes by the school on the form, and the card says to pick the student if the student is at another school. A school lead declines the form to close it. An ADP form of a DeForest student is an ordinary form. The door still takes such a form with its one answer (a refusal there would send the website back to its old Inventory rows, and the box a parent ticks is not always the student's school). The public read carries the sentence for families in `notOffered`, so the page can say it before a form is sent: "Tiger Leaders is not offered at DeForest. Please talk to your instructor." The website page has to show it. That is in the lvlupma.com repo.

**On hold.** A held form is not approved and its fee is not confirmed until a school lead takes the hold off (`on_hold`). On the card Take off hold is the main button of a held form. An approval given before the hold can still be taken back.

## Placing

`placeItems` in `crm/src/adp-orders.ts`. Under a lock for the student, for each item that is ready:

- It asks the discount engine for the price with `system: true`. If the limit is used up the item becomes `had_before` with the engine's sentence, and nothing is ordered.
- If the item is not fully free the item stays waiting with a reason. Nothing is ordered at a price.
- Else it writes a free sale with `recordFreeSale` (no payment row, no tax, no gateway call), saves the custom uniform or the weapon line on Orders at Needs ordering, and marks the item `placed`.

It runs right after Approve and after The fee is paid when everything else is clear and ordering by itself is on, on Order now, and in the daily step `adp_free_items` (right after `shop_discounts`) when "Put cleared forms on Orders automatically" is ticked. The daily step also matches forms whose family was added later and counts what waits.

No email is sent for the free items. The two free rules never send the free-item email.

## The shelf

Placing does not touch stock. A weapon leaves the shelf count in one of two ways:

- **Hand over from the shelf** on the card. Any staff login of that school. It takes the same stock lock a paid app order takes, so a family paying for the last piece at that moment is seen. It needs a piece free on that school's own shelf row. It sets that piece aside on the line (Received, count unchanged, history note "Set aside from the shelf"), then takes it off the count and moves the line to Picked up.
- Received, then Picked up on Orders, as for any ordered item.

A free ADP weapon line cannot go straight to Ready for pickup or Picked up from Needs ordering or Ordered (`adp_not_received`): the board would close the line and leave the piece on the count.

**Undo last step** after a hand over puts the piece back on the count and leaves the line at Received, holding that piece for this student. Handing it over again takes the one piece off again, so a mis tap never lowers the count twice. That set aside line cannot be moved back to Needs ordering or Ordered (`adp_set_aside`), because the board would take off a piece it never added.

**The register's stock step never trusts an ADP sale.** A stock list under a sale number that starts with `adp:` is refused while discounts are on, a free sale with source `adp_application` is not proof that a stock list was paid, and Take back ignores a stock list saved under an ADP number (`crm/src/shop-sales.ts`, `crm/src/shop-free-sale.ts`).

## Take back, decline, cancel

- **Decline** (school lead): every item still waiting on the form is closed with a note. Nothing was ordered. **Open again** makes it wait again. An item already on Orders is left, and the answer says who can take it back.
- **Take back** (only a person on the owner's short list): the built route `POST /v1/pro-shop/discounts/sales/<sale number>/void`. The free sale is undone, the student can be given the item again, and the item on the card becomes `taken_back`. The card sends the sale number as it is, not encoded.
- **Canceled on Orders**: the board refuses to cancel a line with a free item while discounts are on. If a line is canceled anyway, the card says it still counts as the student's free item.

## Routes

Public, for lvlupma.com only:

| Route | What |
|---|---|
| `POST /v1/public/website/program-application` | The form. See the shared contract below. |
| `GET /v1/public/website/adp-items` | What the items are worth, for the words on the form. |

Staff, under Pro Shop (`crm/src/adp-order-routes.ts`):

| Route | Who |
|---|---|
| `GET /v1/pro-shop/adp-orders?school=&show=open\|done` | Any Pro Shop staff login, for schools it can see |
| `POST /v1/pro-shop/adp-orders/:id/match` `{ memberId }` | Any staff login of the school |
| `POST .../details` `{ uniformSize, nameOnUniform, adidas, weaponSize, sizeChecked, useForm }` | Any staff login of the school |
| `POST .../approve` `{ approve }` | School lead or owner |
| `POST .../fee` `{ note }` | School lead or owner |
| `POST .../hold` `{ on, note }` | On: any staff login of the school. Off: school lead or owner |
| `POST .../order` | Any staff login of the school, once a school lead approved and everything else is clear |
| `POST .../decline` `{ note }` or `{ reopen: true }` | School lead or owner |
| `POST .../hand-over` | Any staff login of the school |
| `PUT /v1/pro-shop/adp-orders/settings` | Owners and discount managers |

Every press is written to `audit_log`. A press never carries a price.

## Shared contract with lvlupma.com

The website and the CRM are coupled by this contract, not by code. A change on one side needs the same change on the other (`functions/api/upgrade-application.js` and its form in the lvlupma-website repository).

**The door.** `POST /v1/public/website/program-application`, with `Authorization: Bearer <secret>`. The secret is the one the website already holds for `POST /v1/public/website/name`. The CRM keeps only its SHA-256 in `web_doors` under the name `lvlupma.com`, and checks it with the same function (`mayEnter` in `crm/src/web-names.ts`). There is no new secret, no new environment variable and no new binding on either side.

**The body.** JSON with eight fields. Anything else is dropped.

| Field | Meaning |
|---|---|
| `key` | 16 to 64 letters, digits, `-` or `_`. Made once per form by the website. The same key twice saves one form. |
| `program` | `adp` or `tiger-leaders` |
| `school` | `waunakee`, `eastmad`, `verona`, `deforest`, or empty. Never `eastmadison`. |
| `applicant` | The student's name as typed |
| `email` | The parent's email |
| `size` | The uniform size picked |
| `nameOnUniform` | The name for the back |
| `weaponSize` | `youth`, `adult`, or empty |

The form never asks for a card number, and the door refuses a body with one in it (`card_not_allowed`).

**The answer.** Always `{ "ok": true, "taken": true }` for a form with the right shape, whether or not the email is a family the CRM knows, whether it was sent before, and whatever is ordered later. The website learns nothing about a family from it. Other answers: 401 for a wrong or missing secret, 409 `off` while the switches are off, 400 for a body with the wrong shape, 429 when one email or the door sends too many. The website's own email to the school must not depend on this answer.

**The repeat entry.** When the CRM takes a form, the website writes no Inventory rows and marks its 30 day repeat entry `crm: true`. A later form of the same student that the CRM also takes makes no rows. One that the CRM does not take (switch off, no answer, or no secret) writes the two rows then, once, with the note "May also be in the CRM. Before you order, look at Pro Shop, Orders, Free ADP items." So turning the switch off never leaves a family that sends its form again with nothing on either side.

**The values.** `GET /v1/public/website/adp-items` answers `{ on: false }`, or five keys: `on`, `uniformCents`, `weaponYouthCents`, `weaponAdultCents`, `adidasExtraCents`, and since release 8 a sixth, `notOffered`: a list with one entry, `{ program: "tiger-leaders", school: "deforest", message }`. It is the same for everybody and says nothing about a family. The website passes keys on by name, so it has to name this one before the page can use it. A value is `null` when that item is not set up, has no price, or is no longer sold, so the form never says a free item is worth $0.00. These are catalog prices and one setting. Nothing in it is about a family, a student or stock.

## Turning it on

Prepared SQL, each file safe to run twice, none run by the build: `00-look.sql`, `07-277_adp_auto_orders.sql`, `08-owed-count.sql`, `09-weapon-items.sql`, `10-switch-adp-auto-orders-on.sql`, `10-switch-adp-auto-orders-off.sql`, `13-optional-uniform-sizes.sql`, `undo-277.sql`. The `README.md` next to them has the whole order, with the discounts and upgrade files.

1. Migration 276 and the discount files first, and `shop_discounts` on.
2. `07`, then `09` with the combat weapon filled in: the same SKU on both lines, with the Youth Dragon size on one and the Adult Dragon size on the other. The free weapon rule must cover the item.
3. `08` to see how many students would count as owed.
4. The website half is published and its `CRM_WEBSITE_SECRET` setting is there. While the switch is off this changes nothing a family or staff can see.
5. `10-switch-adp-auto-orders-on.sql`, last. It refuses unless 277 is in, `shop_discounts` is on, both rules are active with targets, and both Dragons are picked, sold and priced. Its last select also says whether the website's door row is there and whether the Middleweight uniform has a price.

To turn it off: `10-switch-adp-auto-orders-off.sql`. New forms go back to the old Inventory rows at once. The file prints, by school, how many forms still have a waiting item. Those have no Inventory rows: order them by hand, or turn the switch back on.

## Tests

`crm/test/adp-orders-db.test.ts`, `crm/test/adp-orders-ui.test.ts`, `crm/test/adp-orders-migration-db.test.ts`.
