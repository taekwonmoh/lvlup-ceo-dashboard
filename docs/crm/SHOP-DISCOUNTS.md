# Pro Shop discounts and free items

Owners make their own discounts and codes and choose which items each one covers. Staff use them at the register. Every use is on record with the retail price, the amount off, the rule, the reason and the person.

No old GymDesk promo code is carried over. Nothing here reads `PROMO_CODES_ENABLED` or the old `shop_promo_codes` table.

**State of the build.** This file describes the first piece: the tables, the math, the rules, the limits, the record, the rule routes and the report. The register sale, the receipts, the two staff screens and the automatic ADP orders are separate pieces that build on it.

## Switches

All three live in `crm_feature_flags` and start off. There is no environment variable.

| Switch | What it turns on |
|---|---|
| `shop_discounts` | Rules, codes, free items, the report. While it is off every discount route answers `{ on: false }` or 409 `discounts_off`, and the register, the Sales tab and Inventory work as before. |
| `adp_auto_orders` | Automatic free ADP orders from an application. Built later. |
| `shop_free_email` | The email for a free order. It stays off. A rule sends it only when its own "Email the family" is ticked. The two free ADP and Tiger Leaders rules never send it, whatever this switch says: the welcome email covers those items. |

Turning `shop_discounts` off is the undo. Rules, marks and records stay in the database.

## Tables (migration 276)

| Table | Holds |
|---|---|
| `shop_discount_rules` | One discount: percent off, dollars off, or free. Who it is for, where, when, how often, who may use it. |
| `shop_discount_rule_targets` | What a rule covers: a category, a product group, an item, one size of an item, or a custom uniform or belt. |
| `shop_discount_admins` | The discount managers, by sign-in email. Only owners change this list. |
| `shop_discount_givers` | Who may give by hand and take back, by sign-in email. A second, shorter list. It starts empty. Only owners change it. |
| `shop_discount_marks` | "This student already had it", for a rule with a per-student limit. |
| `shop_discount_sales` | One row for a sale that has a discount or is free: list price, amount off, paid, tax, total. |
| `shop_discount_uses` | One row for each discounted line of that sale. |

Row rules are on with no policy and no grant. The Worker reads these tables as their owner.

The money tables are not changed. A discounted sale is saved in `manual_payments` at the discounted price, as a promo code sale always was. **A free item writes no payment row at all**: the ledger refuses a $0 payment, and every revenue, sales tax and drawer page reads that table. So those pages stay right without any change, and `shop_discount_sales` and `shop_discount_uses` are the one place that says what was given away.

## Kinds of rule

| Kind | Amount off a line |
|---|---|
| Percent | `floor(list × percent ÷ 100)`. An optional cap is for each piece. |
| Dollars off each piece | `min(price of one, amount) × count`. |
| Dollars off the sale | `min(amount, the lines it is on)`, once for the sale, shared over those lines so the parts add up. |
| Free | The whole price, or a cap for each piece. |

A cap is a dollar amount, or "the price of a standard uniform" of one style (`cap_style`). The second kind reads today's price list each time, so nobody has to change the rule when the price changes. A custom uniform that costs more than the standard one is free up to that price, and the family pays the rest.

Tax is 5.5% of what is left to pay on taxable lines, worked out once for the sale. There is no card fee on a Pro Shop sale. Cents are whole numbers.

- A free $45.00 weapon and a $25.00 shirt: tax $1.38, total $26.38.
- 15 percent off a $39.99 hoodie: $5.99 off, $34.00 left, tax $1.87, total $35.87.

One line can have one discount. A discount picked for a line wins. A typed code then goes on the other lines it covers. A line whose amount off comes to 0 has no discount and no record.

## What a rule covers

- "Every item" covers the whole shop but gift cards. Gift cards never take a discount.
- A free rule always names its products: items, sizes, or a custom uniform or belt. It cannot follow a category or a product group, because moving one item into that category would make it free.
- A size has to be one the item really has. The page's text is never trusted.
- A rule that covers nothing that is sold now is not offered at the register, and the manager screen says "Covers nothing now."

## Who may do what

| Login | Reads as | May |
|---|---|---|
| An owner of every school | owner | Make and change rules, use every rule, mark students as already given, see the report, and change both lists of people. |
| On the discount manager list, with an email Google has verified | manager | Make and change rules for every school, also when the login works at one school (owner, December 29, 2026). Use every rule, mark students as already given, see the report. |
| School lead, ops, an owner limited to some schools | school lead | Use a rule that lists school leads. See the report for their own schools. |
| Front desk | front desk | Use a rule that lists the front desk. |
| Instructor with the Pro Shop switch on the login | instructor | Use a rule that lists instructors. |
| A login nobody gave a job | front desk | The same as the front desk, also when the CRM guesses it is a lead. |

### Who may give by hand and take back

Four things are not part of any job above. Only a login on the list **Who may give by hand and take back** (`shop_discount_givers`) can do them:

1. Give a discount or a free item by hand, with no rule (percent, dollars, or free).
2. Give a rule's item again after its limit is used up.
3. Say a marked student is still owed ("Still owed"). Taking a mark off lets the rule give its item to that student once more, so it is giving again. It also needs an owner or a discount manager, because the marks are on the manager screen.
4. Take a free item back.

Being an owner or a discount manager does not grant any of the four. The owner's answer was that one named person does this, so it is a list of people and not a job. The list starts empty. While a login is not on it the server refuses all four, for owners too, with: "Only a person on the list "Who may give by hand and take back" can do this. An owner changes that list on Inventory." The page does not offer them either: no "Other discount", no "Give it even when the limit is used up", no "Still owed", no Take back. Marking a student as already given only takes away, and stays with owners and discount managers.

A login that is taken off the list while a page is open is told so by the server at the next tap. The register reads its list again, the marks card reads its list again, and the record on the Sales tab is read again, so the page stops offering what the server will refuse.

Making and changing rules stays with owners and discount managers, as the owner said. That is still a way to give: a manager can raise a rule's limit, or make a new free rule for one student. Every rule change is in the audit log with the rule before and after, and the card on Inventory says so in its words: "A new discount can be a free item, so add only people you trust with that."


Like the discount manager list, a login counts only with an email Google has verified, and never while it is viewing as someone else. Being on the list gives nothing else: a front desk login on it still cannot make a rule or see the report. Nobody is signed in on an automatic order, so it can never go by hand or over a limit.

Only an owner of every school changes the list: on Pro Shop, Inventory, in the card "Discounts and free items", under its own heading below the discount managers. No email is written in the repository. The prepared file `12-who-gives-by-hand.sql` adds one person from a line the releaser fills in by hand.

A discount by hand and a use over a limit both need a typed reason of 3 to 200 letters and are written to the audit log. So does a Take back.

At the register the list answer carries `mayManual` (this login is on the list) and `usedUp` (the rules whose limit is used up, in all or for the student named). "Give it even when the limit is used up" shows only on a line that has such a rule, and only to a login on the list. A rule with no limit never shows it.

## Who a rule is for, and how often

A rule can be for anyone, for members, for students on some memberships, or for one student. It can have a limit per student, a limit in all, and a number of pieces each time.

**On a membership** means: a live plan in that group, or a saved change to a plan in that group that has not started yet. The second half matters. An ADP upgrade keeps the old plan for two more months, and those are the months the student comes for the free weapon. `src/plan-tier.ts` holds this one test, as code (`onTier`) and as SQL text (`TIER_SQL`) for the prepared SQL files. A test holds that they agree.

**One use** is one rule on one sale, however many lines. A use that is held while a card is charged counts. A hold nobody will finish stops counting after 15 minutes when there is no card claim that may have been paid and no payment. A mark counts as one use.

The limits are checked when the cart is priced and again, under a lock, when the record is written. Two registers cannot both get the last use.

## The record of a sale

| Path | What is written |
|---|---|
| Card | The uses are held right before the charge. Approved: applied. Declined: void. Not known: left held. |
| Cash or check | Applied, in the same transaction as the money row. |
| $0.00 | Done, in the same transaction as the stock move. No card call and no payment row. |

A sale number that is finished is never reused for another cart. The same request twice writes once.

A daily step is the safety net: a held sale whose payment is in the ledger for the same amounts becomes done, one that is over an hour old with no card claim becomes void, and one with an unclear card claim is left alone. Equal totals are not enough. Every paid use has to find its own ledger line by item, count and amount, and every use has to match the entry of the stock list it points at. A discount that was let go and then replaced by a sale with no discount under the same sale number is marked `system:replaced` and never comes back.

A use is joined to its ledger line by item, count and amount, never by the item alone. Two lines of the same item, one discounted and one not, stay apart on the receipt, on the Sales tab and in a refund.

**A free item on Orders is not canceled there.** With the switch on, Cancel on Pro Shop, Orders is refused for an open line of a register sale that is a free item on record (`409 free_item_on_record`): "This is a free item on record. Canceling it here would leave it counted as given. Use Take back on the Sales tab. Nothing was changed." Canceling it there would leave the student with no item and not owed one either. Take back cancels the line and takes the use off the record together. Every other step on Orders is as it was, and with the switch off no discount table is read. A line an app order made is not part of this.

A sale that asks for a discount is refused with `sale_changed` when its stock list holds a piece that no line of the bill names. The card path checks after the discounts are held and lets them go. The cash path checks under the lock of the stock row. A register sale with no discount is not checked. That is as on main. A discounted line that was paid for and refunded whole is no longer a use, so its limit is free again. A free item is never voided by a refund. Only "Take back" does that.

## Orders from the members app

An order a family pays in the members app (its sale number starts `app:`) never gets a discount. It is priced as before: the catalog price and the sales tax, one charge. The family routes pass no code and no discount to the price, and ignore one a changed page sends.

No discount table is read for an app order. Its receipt, its row and its page on the Sales tab, its refund, and its Update stock skip the lookup by sale number. The register cannot save a sale, a free sale, or a Take back under an app order's number, and its items are never the base of a register discount.

The two share one shelf count. A piece held for an app order stays in the count until Picked up. A free item at the register comes off the count at the sale, as any register sale does. The register does not look at the pieces held for app orders when it takes stock. That is as on main.

Letting a family type a code in the app is a later piece. The app order tables cannot hold a discount or a $0.00 order today.

## Routes

All under `/v1/pro-shop/discounts`, behind the register's own door.

| Route | Who | What |
|---|---|---|
| `GET /v1/pro-shop/discounts?locationId=&memberId=` | Shop staff | The rules this login may use here, in words, whether this login may give by hand, and which limits are used up. With a student: what they are still owed, their first name and their age in whole years (for the size hint, never the birth date). Managers also get every rule and the lists to build one. Owners also get both lists of people. |
| `POST /v1/pro-shop/discounts` | Owner, discount manager | Make or change a rule and what it covers. |
| `POST /v1/pro-shop/discounts/admins` | Owner | Add or remove a discount manager. |
| `POST /v1/pro-shop/discounts/givers` | Owner | Add or remove a person who may give by hand and take back. |
| `GET` and `POST /v1/pro-shop/discounts/marks` | Owner, discount manager. "Still owed" also needs the list of who may give by hand. | "Mark as given" (`action: add`) and "Still owed" (`action: remove`, `403 forbidden` for a login that is not on the list). |
| `POST /v1/pro-shop/discounts/quote` | Shop staff | The price of a cart with its discounts. Writes nothing. The page never sends a price. |
| `GET /v1/pro-shop/discounts/report` | Owner, discount manager, school lead | Totals, groups by rule, staff, school or month, the lines, one student, and a download. |
| `GET /v1/pro-shop/discounts/sales/:saleKey` | Shop staff of that school | One discounted or free sale. `mayTakeBack` is true only for a login on the list of who may give by hand. |
| `POST /v1/pro-shop/discounts/free-sale` | Shop staff | A sale that comes to $0.00. A line given by hand or over a limit needs a login on that list. |
| `POST /v1/pro-shop/discounts/sales/:saleKey/void` | On the list of who may give by hand | Take back. |

## Audit

| Action | When |
|---|---|
| `shop_discount_rule` | A rule was made or changed. Holds the rule before and after. |
| `shop_discount_admin` | A discount manager was added or removed. |
| `shop_discount_giver` | A person was added to or removed from the list of who may give by hand and take back. |
| `shop_discount_mark` | A student was marked as given, or as still owed. |
| `shop_manual_discount` | A discount by hand, or a use over a limit. |
| `shop_free_sale` | A sale that came to $0.00. |
| `shop_price_zero` | A price that was more than $0.00 was typed down to $0.00 on Pro Shop, Inventory (owner, December 29, 2026: "Yes, log it"). Holds who, the item (`sku`, `name`, `sizes`), `oldPriceCents`, and `via` (`item` for one item, `product` for a whole product, one row for each size that had a price). Written in the transaction of the price change, only while `shop_discounts` is on. The register never takes a typed price for a shop item: it reads the price of the item, and an other charge has to be more than $0.00. So the item form is the one place a price can be typed to $0.00. The sale itself is the `shop_free_sale` row. |

## The two rules that come with it

**ADP free combat weapon** and **ADP free custom uniform**: free, for students on ADP **and for Tiger Leaders** (`plan_groups {adp, tigers}`), once per student, one piece, for the front desk, instructors and school leads. Legacy is not included. The names stay "ADP free ...". The words under each name say who it covers: "Only students on ADP and Tiger Leaders. Once per student." A student who is on both is still one student and gets one of each.

They cover nothing until someone says which items. The prepared SQL finds the Dragon combat weapon by name, and a discount manager can pick it on the screen.

- **Uniform.** Free up to today's price of the standard ATA Middleweight uniform (`cap_style = ata-mid`). A pricier uniform costs the difference: an Adidas uniform that is $50.00 more costs the family $50.00 plus sales tax.
- **Weapon size.** Age 12 or under gets the Youth Dragon, 13 and over the Adult Dragon. Staff still choose the size. When the CRM knows the student's birth date, the sheet where the size is picked says so in one line: "Sam is 11. Age 12 or under gets the Youth size." The same line is on the Discount sheet of a weapon that is already in the cart. The server sends the age in whole years and nothing else.
- **No email.** Neither rule emails the family. The welcome email covers both items. The server refuses to save "Email the family" on either one, the form does not offer the tick, and the free order email leaves them out even when another rule on the same sale sends it: that sale's email names the other free items only.

## Release

Prepared files, in order. Nobody runs them from the repository.

1. `01-check-before.sql`. Read only.
2. `02-276_shop_discounts.sql`. Then deploy the Worker and pages with every switch off.
3. `03-seed-adp-rule-targets.sql`.
4. `04-baseline-marks.sql`, right before the switch. It marks students as "given before the CRM kept track", so they do not all count as owed. It always marks the students on ADP today and on Legacy today. It stops until the owner's two answers are typed into the two lines marked ANSWER, each yes or no: are the students on Tiger Leaders today marked, and are the students with only a saved change that has not started marked. Block 5 of file 01 has the counts for both. A student who really is still owed is set right with "Still owed" on the rule, by a person on the list of file 12.
5. `12-who-gives-by-hand.sql`, with the one sign-in email typed into the marked line. It can also wait: an owner can add the person on Inventory once discounts are on. Until someone is on the list nobody can give by hand, go over a limit, say a student is still owed, or take back.
6. `06-switch-shop-discounts-on.sql`. The owner says yes first. The new Worker and the new staff pages are both live before it. Run it while the schools are closed and ask staff to refresh the register: a page that was open before still takes a paid sale as it did, shows no discounts, and its No charge button is refused with words that say to refresh.

`11-switch-free-email-on.sql` is not part of this release. The free order email stays off.

`05-old-gymdesk-codes.sql` is read only and lists the codes GymDesk sales used in 2026, with no person in it, so the owner can say which ones to make again. `undo-276.sql` refuses while a switch is on, or while a sale, a free item or a mark is on record. It does not refuse for the two lists of people or for what the two free rules cover: those go with the tables. After 276 is run again both lists are empty, so file 03 and file 12 are run again and the discount managers are added again on the screen.

Migration 276 can be run on a database that ran an earlier copy of it, from before Tiger Leaders were added. It then widens the two free rules from ADP to ADP and Tiger Leaders, unless a person has changed that rule on the screen. The answer of file 02 says who the two rules are for.

## The register cart while discounts are on

A cart with items has two parts. The items, the code box, the ways to pay and the small print scroll. The totals (Subtotal, Discounts, sales tax, Total) and the charge button stay at the bottom, so both are in view on the desk iPad (1180 by 820) and the button never covers a line. A sale that comes to $0.00 has its own line under "Finish. Nothing to pay.": "Nothing is charged. This free sale goes on record with its discount." Its receipt is headed "Free sale receipt". With the switch off the cart is the one from before.

## Tests

`crm/test/shop-discounts.test.ts` (the math), `crm/test/plan-tier.test.ts` (the membership test), `crm/test/shop-discounts-migration-db.test.ts` (the migration and its undo), `crm/test/shop-discounts-db.test.ts` (rules, roles, limits, the record, the report). `crm/test/shop-discount-app-orders-db.test.ts` and `crm/test/shop-discount-app-orders-ui.test.ts` (discounts on and app orders on at one school: the two never mix).
