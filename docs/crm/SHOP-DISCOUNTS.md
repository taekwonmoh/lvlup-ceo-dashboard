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
| `shop_free_email` | The email for a free order. Built later. A rule sends it only when its own "Email the family" is ticked. |

Turning `shop_discounts` off is the undo. Rules, marks and records stay in the database.

## Tables (migration 276)

| Table | Holds |
|---|---|
| `shop_discount_rules` | One discount: percent off, dollars off, or free. Who it is for, where, when, how often, who may use it. |
| `shop_discount_rule_targets` | What a rule covers: a category, a product group, an item, one size of an item, or a custom uniform or belt. |
| `shop_discount_admins` | The discount managers, by sign-in email. Only owners change this list. |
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
| An owner of every school | owner | Everything, and change the list of discount managers. |
| On the discount manager list, with an email Google has verified | manager | Make and change rules, use every rule, give a discount by hand, go over a limit, mark students, see the report. |
| School lead, ops, an owner limited to some schools | school lead | Use a rule that lists school leads. See the report for their own schools. |
| Front desk | front desk | Use a rule that lists the front desk. |
| Instructor with the Pro Shop switch on the login | instructor | Use a rule that lists instructors. |
| A login nobody gave a job | front desk | The same as the front desk, also when the CRM guesses it is a lead. |

A discount by hand (percent, dollars, or free) and a use over a limit both need a typed reason of 3 to 200 letters and are written to the audit log.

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
| `GET /v1/pro-shop/discounts?locationId=&memberId=` | Shop staff | The rules this login may use here, in words. With a student: what they are still owed. Managers also get every rule and the lists to build one. |
| `POST /v1/pro-shop/discounts` | Owner, discount manager | Make or change a rule and what it covers. |
| `POST /v1/pro-shop/discounts/admins` | Owner | Add or remove a discount manager. |
| `GET` and `POST /v1/pro-shop/discounts/marks` | Owner, discount manager | "Mark as given" and "Still owed". |
| `POST /v1/pro-shop/discounts/quote` | Shop staff | The price of a cart with its discounts. Writes nothing. The page never sends a price. |
| `GET /v1/pro-shop/discounts/report` | Owner, discount manager, school lead | Totals, groups by rule, staff, school or month, the lines, one student, and a download. |
| `GET /v1/pro-shop/discounts/sales/:saleKey` | Shop staff of that school | One discounted or free sale. |

## Audit

| Action | When |
|---|---|
| `shop_discount_rule` | A rule was made or changed. Holds the rule before and after. |
| `shop_discount_admin` | A discount manager was added or removed. |
| `shop_discount_mark` | A student was marked as given, or as still owed. |
| `shop_manual_discount` | A discount by hand, or a use over a limit. |
| `shop_free_sale` | A sale that came to $0.00. |

## The two rules that come with it

**ADP free combat weapon** and **ADP free custom uniform**: free, for students on ADP, once per student, one piece, for the front desk, instructors and school leads. They cover nothing until someone says which items. The prepared SQL finds the Dragon combat weapon by name, and a discount manager can pick it on the screen. Neither sends an email.

## Release

Prepared files, in order. Nobody runs them from the repository.

1. `01-check-before.sql`. Read only.
2. `02-276_shop_discounts.sql`. Then deploy the Worker and pages with every switch off.
3. `03-seed-adp-rule-targets.sql` and `04-baseline-marks.sql`. The second one marks today's ADP and Legacy students as "given before the CRM kept track", so they do not all count as owed.
4. `06-switch-shop-discounts-on.sql`. The owner says yes first.

`05-old-gymdesk-codes.sql` is read only and lists the codes GymDesk sales used in 2026, with no person in it, so the owner can say which ones to make again. `undo-276.sql` refuses while a switch is on or while anything a person did would be lost.

## Tests

`crm/test/shop-discounts.test.ts` (the math), `crm/test/plan-tier.test.ts` (the membership test), `crm/test/shop-discounts-migration-db.test.ts` (the migration and its undo), `crm/test/shop-discounts-db.test.ts` (rules, roles, limits, the record, the report). `crm/test/shop-discount-app-orders-db.test.ts` and `crm/test/shop-discount-app-orders-ui.test.ts` (discounts on and app orders on at one school: the two never mix).
