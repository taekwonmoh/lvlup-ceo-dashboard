/**
 * Staff CRM audit fixes: historical KPIs, paid revenue, member list mapping,
 * leads totals, token refresh, compose FAB, and live copy.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GYMDESK_PAYMENT_ROWS, GYMDESK_SHOP_ROWS, LEDGER_ROWS } from '../src/collected-revenue.ts';
import { attritionPct, reconstructActiveMonths } from '../src/desk-live.ts';

const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

test('active students reconstruct backwards from the current headcount', () => {
  const months = ['2026-10', '2026-11', '2026-12'];
  const enrolled = new Map([['2026-11', 4], ['2026-12', 3]]);
  const cancels = new Map([['2026-11', 1], ['2026-12', 2]]);
  const active = reconstructActiveMonths(10, months, enrolled, cancels);
  assert.deepEqual(active, [6, 9, 10]);
  assert.equal(attritionPct(2, 10), 16.7);
  assert.equal(attritionPct(0, 0), 0);
});

test('desk today counts paid revenue and historical enrollments from started_on', () => {
  const src = read('../src/desk-live.ts');
  // Today adds up the shared rows. A row that is not paid is worth nothing.
  assert.match(src, /\[GYMDESK_PAYMENT_ROWS, GYMDESK_SHOP_ROWS, LEDGER_ROWS\]\.map\(/);
  assert.match(GYMDESK_PAYMENT_ROWS, /case when \(?lower\([^)]*ip\.status[^=]*= 'paid'/);
  assert.match(GYMDESK_SHOP_ROWS, /case when lower\(s\.status\) = 'paid' then [\s\S]* else 0 end as cents[\s\S]*from imported_pro_shop_sales/);
  assert.match(LEDGER_ROWS, /where lower\(mp\.status\) = 'paid'/);
  for (const sql of [src, GYMDESK_PAYMENT_ROWS, GYMDESK_SHOP_ROWS, LEDGER_ROWS]) assert.equal(sql.includes('from pro_shop_orders'), false);
  assert.match(src, /ms\.started_on/);
  // Who left is one rule, shared with How we are doing.
  assert.match(src, /leftSql\('\$4::date'\)/);
  assert.match(read('../src/students-now.ts'), /imported_former_members/);
  assert.match(src, /reconstructActiveMonths/);
  assert.equal(src.includes('index === months.length - 1 ? members : 0'), false);
  assert.match(src, /joined_on/);
  assert.match(src, /coalesce\(joined_on, trial_on, \(imported_at at time zone 'America\/Chicago'\)::date\)/);
});

test('members list is one row per student and includes amount and card status', () => {
  const store = read('../src/store.ts');
  const staff = read('../ui/staff.js');
  assert.match(store, /select distinct on \(m\.id\)/);
  assert.match(store, /p\.amount_cents/);
  assert.match(store, /card_expired/);
  assert.match(staff, /card: row\.cardExpired \? 'expired' : 'ok'/);
  assert.equal(staff.includes("card: 'ok'"), false);
  assert.match(staff, /chip\('hold', 'Hold'\)/);
  assert.match(staff, /chip\('cancelled', 'Canceled'\)/);
});

test('live drawer copy, family, attendance, and payments are wired', () => {
  const staff = read('../ui/staff.js');
  const live = read('../ui/live-desk-data.js');
  assert.equal(staff.includes("who.live ? 'No pinned note on the sandbox yet.'"), false);
  assert.match(staff, /No pinned note yet/);
  assert.match(staff, /\/v1\/desk\/members\//);
  assert.match(staff, /Payment history/);
  assert.match(live, /profileFamilyHtml: function \(who, ui\)/);
  assert.match(staff, /The CRM did not answer. The roster could not be loaded/);
});

test('schedule pull covers more than 41 days and leads return a total', () => {
  const staff = read('../ui/staff.js');
  const desk = read('../src/desk-live.ts');
  assert.equal(staff.includes('rules.addDays(from, 41)'), false);
  assert.match(staff, /rules\.addDays\(store\.today, wide \? 75 : 7\)/);
  assert.match(desk, /total: liveCount \+ importedCount/);
  assert.match(staff, /liveLeadsTotal/);
});

test('Firebase ID tokens refresh and every live call can send the bearer', () => {
  const portal = read('../ui/portal.js');
  assert.match(portal, /getIdToken\(!!force\)/);
  assert.match(portal, /res\.status === 401/);
  assert.match(portal, /headers\.authorization = 'Bearer ' \+ bearer/);
  assert.match(portal, /45 \* 60 \* 1000/);
});

test('compose FAB sits above the tab bar and badges do not cover icons', () => {
  const css = read('../ui/portal.css');
  assert.match(css, /\.compose-fab \{[^}]*bottom:\s*calc\(96px \+ env\(safe-area-inset-bottom/s);
  assert.match(css, /\.nav-ico \.nav-badge \{[^}]*top:\s*-2px/s);
  assert.equal(css.includes('bottom: calc(78px + env(safe-area-inset-bottom'), false);
});

test('billing summary reads imported payments and the payments ledger', () => {
  const live = read('../src/financials-live.ts');
  const routes = read('../worker/src/routes.ts');
  const staff = read('../ui/staff.js');
  const rule = read('../src/collected-revenue.ts');
  // One rule for every page: the summary reads collected-revenue.ts, which reads both.
  assert.match(live, /from '\.\/collected-revenue\.ts'/);
  assert.match(rule, /from imported_payments/);
  assert.match(rule, /from manual_payments/);
  assert.match(routes, /liveFinancialsSummary/);
  assert.doesNotMatch(staff, /BILLING_CHARGES_ENABLED=/);
});

test('pro shop sales history reads imported_pro_shop_sales', () => {
  const shop = read('../src/shop-sales-history.ts');
  const ui = read('../ui/pos-desk.js');
  assert.match(shop, /imported_pro_shop_sales/);
  assert.match(shop, /parts\[2\] !== 'sales'/);
  assert.match(ui, /\/v1\/pro-shop\/sales/);
  assert.match(ui, /tab\('sales', 'Sales'\)/);
});
