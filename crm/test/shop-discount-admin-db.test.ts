/**
 * The discounts card and the report card against the real router and a real database, so what the
 * page sends is what the server takes, and what the server answers is what the page can draw.
 * Invented people only. Nothing here charges a card: the fake card network must stay silent.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { withTx } from '../src/query.ts';
import { priceSale } from '../src/sale-pricing.ts';
import { applyDiscounts, recordFreeSale, ruleBySystemKey, type SaleRecord } from '../src/shop-discount-store.ts';
import { discountedTotals } from '../src/shop-discounts.ts';
import { call, closeDesk, desk as frontDesk, FAMILY, gateway, login, MEMBER, openDesk, owner, plainLead, pool, TODAY } from './money-desk.ts';

type Row = Record<string, any>;
const SOURCE = readFileSync(new URL('../ui/shop-discount-admin.js', import.meta.url), 'utf8');
const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const flag = (on: boolean) => pool.query(`update crm_feature_flags set enabled = $1 where key = 'shop_discounts'`, [on]);
const item: Record<string, string> = {};
let weaponRule = '';

/** The page as a login sees it. Every question goes through the real router. */
function page(who: string) {
  const fields: Record<string, any> = {};
  const files: Array<{ name: string; text: string }> = [];
  const context: Record<string, any> = {
    console, Intl, Date, Promise, URLSearchParams, JSON, setTimeout: (fn: () => void) => { Promise.resolve().then(fn); return 0; },
    Blob: class { text: string; constructor(parts: string[]) { this.text = parts.join(''); } }, URL: { createObjectURL: (blob: Row) => blob.text, revokeObjectURL() {} },
    document: { getElementById: (id: string) => fields[id] || null, createElement: () => { const link: Row = { click() { files.push({ name: link.download, text: link.href }); } }; return link; } },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context, { filename: 'shop-discount-admin.js' });
  const admin = context.CrmShopDiscountAdmin;
  const sent: Array<{ method: string; path: string; body: any; status: number }> = [];
  const toasts: string[] = [];
  let busy = 0;
  const ctx: Row = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    money: (cents: number) => '$' + (cents / 100).toFixed(2), school: (id: string) => ({ name: id }), schoolId: () => 'waunakee', live: true, token: () => who, render() {},
    people: () => [{ id: MEMBER, first: 'Riley', last: 'Sample', school: 'waunakee' }], toast: (_tone: string, text: string) => { toasts.push(text); },
    api(path: string, opts?: { method?: string; body?: any }) {
      busy += 1;
      const method = opts?.method || 'GET';
      const body = opts?.body === undefined ? undefined : JSON.parse(JSON.stringify(opts.body));
      return call(who, method, path, body).then(res => {
        busy -= 1;
        sent.push({ method, path, body, status: res.status });
        return { ok: res.status >= 200 && res.status < 300, status: res.status, body: res.body };
      });
    },
  };
  /** Until the server has answered everything that was asked. By the clock, so a busy database is waited for. */
  const settle = async () => { const until = Date.now() + 15000; for (let i = 0; Date.now() < until; i += 1) { await new Promise(resolve => setImmediate(resolve)); if (!busy && i > 2) break; } };
  async function draw(which: 'card' | 'report' = 'card'): Promise<string> {
    let html = '';
    for (let round = 0; round < 3; round += 1) { html = admin[which](ctx); await settle(); }
    html = admin[which](ctx);
    for (const id of Object.keys(fields)) delete fields[id];
    return html;
  }
  const node = (attrs: Row) => ({ getAttribute: (name: string) => attrs[name] ?? null });
  return {
    admin, ctx, sent, toasts, fields, files, draw, settle,
    tap: (act: string, attrs: Row = {}) => admin.handle(act, node(attrs), ctx),
    type: (id: string, value: string) => { fields[id] = { id, value }; return admin.onInput(fields[id]); },
    tick: (id: string, on = true) => { fields[id] = { id, checked: on }; return admin.onInput(fields[id]); },
    posts: () => sent.filter(row => row.method === 'POST'),
  };
}
const inWords = (html: string) => (/<span id="pos-da-words">([^<]*)<\/span>/.exec(html) || [])[1];

before(async () => {
  await openDesk('crm_shop_discount_admin');
  const add = async (sku: string, name: string, category: string, cents: number, variants: string[]) => {
    item[sku] = String((await one(
      `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
       values ($1, $2, 'lvlup', $3, 'Sample', $4, array['studio_pickup'], $5::jsonb, 1, 20) returning id::text as id`, [sku, name, category, cents, JSON.stringify(variants)])).id);
  };
  await add('weapon', 'Combat Weapon Dragon', 'Weapons', 4500, ['Youth', 'Adult']);
  await add('tee', 'Team Tee', 'Apparel', 2500, ['S', 'M']);
  weaponRule = (await ruleBySystemKey(pool, 'adp_weapon'))!.id;
});
after(async () => {
  assert.equal(gateway.sent.length, 0, 'no card was charged');
  await closeDesk();
});

test('with the switch off the real server gives the page nothing to draw', async () => {
  const mine = page(owner);
  assert.equal(await mine.draw(), '');
  assert.equal(await mine.draw('report'), '');
  assert.deepEqual(mine.sent.map(row => [row.method, row.path, row.status]), [['GET', '/v1/pro-shop/discounts?locationId=waunakee', 200]]);
});

test('an owner sets up, changes and turns off discounts through the page, and the server takes every body', async () => {
  await flag(true);
  const mine = page(owner);
  let html = await mine.draw();
  assert.match(html, /<strong>ADP free combat weapon<\/strong> <span class="badge ok">On<\/span>/);
  assert.match(html, /<strong>ADP free custom uniform<\/strong>/);
  assert.equal(html.match(/Covers nothing now\. Choose Change and pick what it covers\./g)?.length, 2);
  assert.match(html, /<h3>Who else may set up discounts<\/h3>[\s\S]*?<p class="meta">Nobody is on the list\.<\/p>[\s\S]*<h3>Who may give by hand and take back<\/h3>[\s\S]*Nobody is on the list\. Until someone is, nobody can do these things\./);

  // A free item for anyone, once per student, on one size.
  mine.tap('pos-da-open');
  mine.tap('pos-da-new');
  mine.tick('pos-da-kind-comp');
  mine.type('pos-da-name', 'Tournament prize');
  mine.type('pos-da-item-q', 'dragon');
  await mine.draw();
  mine.tap('pos-da-add-item', { 'data-id': item.weapon, 'data-size': 'Youth' });
  mine.type('pos-da-per', '1');
  mine.type('pos-da-pieces', '1');
  mine.tick('pos-da-role-front_desk');
  const typed = inWords(await mine.draw());
  assert.equal(typed, 'Free. Only Combat Weapon Dragon in Youth. Once per student. Front desk may use it.');
  mine.tap('pos-da-save');
  html = await mine.draw();
  assert.deepEqual(mine.posts().map(row => row.status), [200]);
  assert.deepEqual(mine.toasts, ['Saved.']);
  const prize = await one(`select id::text as id, kind, applies_to, per_member_limit, pieces_per_use, apply_roles, active from shop_discount_rules where name = 'Tournament prize'`);
  assert.deepEqual([prize.kind, prize.applies_to, prize.per_member_limit, prize.pieces_per_use, prize.apply_roles, prize.active], ['comp', 'chosen', 1, 1, ['front_desk'], true]);
  // The saved discount reads exactly as the line under the form did.
  assert.ok(html.includes(`<strong>Tournament prize</strong> <span class="badge ok">On</span><small>${typed}</small><small>All LVLUP schools.</small><small>Not used yet.</small>`), html);

  // A percent code, and the same code again is refused in the server's words.
  for (const name of ['Team night', 'Team night two']) {
    mine.tap('pos-da-new');
    mine.type('pos-da-name', name);
    mine.type('pos-da-code', 'team10');
    mine.type('pos-da-percent', '10');
    mine.type('pos-da-cap', '5');
    mine.tap('pos-da-save');
    html = await mine.draw();
  }
  assert.deepEqual(mine.posts().map(row => row.status), [200, 200, 409]);
  assert.match(html, /role="alert">Another discount already uses that code\. Choose another code\. Nothing was saved\.</);
  assert.match(html, /id="pos-da-name" value="Team night two"/);
  mine.tap('pos-da-cancel');
  html = await mine.draw();
  assert.match(html, /<strong>Team night<\/strong> <span class="badge ok">On<\/span><small>Code TEAM10<\/small><small>10 percent off, at most \$5\.00 a piece\. Every item but gift cards\. Only owners and discount managers may use it\.<\/small>/);

  // The seeded ADP weapon gets what it covers, and keeps everything else.
  const before = await one(`select to_jsonb(r) - 'updated_at' - 'updated_by' as row from shop_discount_rules r where id = $1`, [weaponRule]);
  mine.tap('pos-da-edit', { 'data-id': weaponRule });
  mine.type('pos-da-item-q', 'combat');
  await mine.draw();
  mine.tap('pos-da-add-item', { 'data-id': item.weapon });
  mine.tap('pos-da-save');
  html = await mine.draw();
  assert.equal(mine.posts().at(-1)!.status, 200);
  assert.deepEqual((await one(`select to_jsonb(r) - 'updated_at' - 'updated_by' as row from shop_discount_rules r where id = $1`, [weaponRule])).row, before.row);
  assert.deepEqual((await pool.query(`select target, item_id::text as item_id, variant from shop_discount_rule_targets where rule_id = $1`, [weaponRule])).rows, [{ target: 'item', item_id: item.weapon, variant: null }]);
  assert.match(html, /Free\. Only Combat Weapon Dragon\. Only students on ADP and Tiger Leaders\. Once per student\. Front desk, instructors and school leads may use it\./);
  assert.equal(html.match(/Covers nothing now\. Choose Change/g)?.length, 1);

  // Turn off changes the one switch and nothing else, also not what it covers.
  mine.tap('pos-da-toggle', { 'data-id': weaponRule });
  html = await mine.draw();
  assert.equal(mine.posts().at(-1)!.status, 200);
  assert.deepEqual((await one(`select to_jsonb(r) - 'updated_at' - 'updated_by' as row from shop_discount_rules r where id = $1`, [weaponRule])).row, { ...before.row, active: false });
  assert.equal(Number((await one(`select count(*)::int as n from shop_discount_rule_targets where rule_id = $1`, [weaponRule])).n), 1);
  assert.match(html, /<strong>ADP free combat weapon<\/strong> <span class="badge">Off<\/span>/);
  mine.tap('pos-da-toggle', { 'data-id': weaponRule });
  await mine.draw();
  assert.deepEqual((await one(`select to_jsonb(r) - 'updated_at' - 'updated_by' as row from shop_discount_rules r where id = $1`, [weaponRule])).row, before.row);

  // What the server refuses about the form itself comes back in its words, and nothing is saved.
  mine.tap('pos-da-new');
  mine.tick('pos-da-kind-comp');
  mine.type('pos-da-name', 'Limit with no pieces');
  mine.type('pos-da-per', '1');
  mine.type('pos-da-item-q', 'tee');
  await mine.draw();
  mine.tap('pos-da-add-item', { 'data-id': item.tee });
  mine.tap('pos-da-save');
  html = await mine.draw();
  assert.equal(mine.posts().at(-1)!.status, 400);
  assert.match(html, /role="alert">Say how many pieces each time covers\. 1 means one item\. Nothing was saved\.</);
  assert.match(html, /id="pos-da-name" value="Limit with no pieces"/);
  assert.equal(Number((await one(`select count(*)::int as n from shop_discount_rules`)).n), 4);
});

test('marks and the list of discount managers are written by the server as the page asked', async () => {
  const mine = page(owner);
  await mine.draw();
  mine.tap('pos-da-marks', { 'data-id': weaponRule });
  let html = await mine.draw();
  assert.match(html, /No student is marked\./);
  mine.type('pos-da-mark-q', 'riley');
  await mine.draw();
  mine.tap('pos-da-mark-pick', { 'data-id': MEMBER });
  mine.type('pos-da-mark-note', 'Given at the gala');
  mine.tap('pos-da-mark-add');
  html = await mine.draw();
  assert.match(html, /<strong>Riley Sample<\/strong><small>Waunakee · Given at the gala · Marked by owner@example\.test/);
  assert.deepEqual(await one(`select why, note, added_by, removed_at from shop_discount_marks where rule_id = $1 and member_id = $2`, [weaponRule, MEMBER]), { why: 'hand', note: 'Given at the gala', added_by: 'owner@example.test', removed_at: null });
  assert.match(html, /1 student marked as already given\./);
  // This owner is not on the list of who may give by hand, so Still owed is not offered, and the server refuses it too.
  assert.doesNotMatch(html, /pos-da-mark-owed/);
  assert.match(html, /Only a person on the list &quot;Who may give by hand and take back&quot; can say a student is still owed\./);
  const direct = await call(owner, 'POST', '/v1/pro-shop/discounts/marks', { ruleId: weaponRule, memberId: MEMBER, action: 'remove' });
  assert.deepEqual([direct.status, direct.body.error.code], [403, 'forbidden']);
  assert.equal((await one(`select removed_at from shop_discount_marks where rule_id = $1 and member_id = $2`, [weaponRule, MEMBER])).removed_at, null);
  // The same owner, on the list and signed in with an email Google has verified: the button is there and the server takes it.
  await pool.query(`insert into shop_discount_givers (email, added_by) values ('owner@example.test', 'test')`);
  const hand = page(login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true }));
  await hand.draw();
  hand.tap('pos-da-marks', { 'data-id': weaponRule });
  assert.match(await hand.draw(), /data-act="pos-da-mark-owed" data-id=/);
  hand.tap('pos-da-mark-owed', { 'data-id': MEMBER });
  hand.tap('pos-da-mark-owed-yes', { 'data-id': MEMBER });
  html = await hand.draw();
  assert.match(html, /No student is marked\./);
  assert.ok((await one(`select removed_at from shop_discount_marks where rule_id = $1 and member_id = $2`, [weaponRule, MEMBER])).removed_at);
  await pool.query(`delete from shop_discount_givers`);

  mine.fields['pos-da-admin-email'] = { value: 'Desk@Example.test' };
  mine.tap('pos-da-admin-add');
  html = await mine.draw();
  assert.match(html, /<strong>desk@example\.test<\/strong>/);
  assert.equal((await one(`select added_by from shop_discount_admins where email = 'desk@example.test'`)).added_by, 'owner@example.test');
  mine.fields['pos-da-admin-email'] = { value: 'not an email' };
  mine.tap('pos-da-admin-add');
  assert.match(await mine.draw(), /role="alert">Type the email the person signs in with\. Nothing was saved\.</);

  // The second list, on the same card: who may give by hand and take back. The page sends it to its own route.
  mine.fields['pos-da-giver-email'] = { value: ' Giver@Example.test ' };
  mine.tap('pos-da-giver-add');
  html = await mine.draw();
  assert.match(html, /<h3>Who may give by hand and take back<\/h3>[\s\S]*<strong>giver@example\.test<\/strong>/);
  assert.deepEqual(mine.sent.filter(row => row.path.endsWith('/givers')).map(row => [row.method, row.body, row.status]), [['POST', { email: 'giver@example.test' }, 200]]);
  assert.deepEqual((await pool.query(`select email, added_by from shop_discount_givers`)).rows, [{ email: 'giver@example.test', added_by: 'owner@example.test' }]);
  assert.deepEqual((await pool.query(`select email from shop_discount_admins`)).rows, [{ email: 'desk@example.test' }]);
  mine.fields['pos-da-giver-email'] = { value: 'not an email' };
  mine.tap('pos-da-giver-add');
  assert.match(await mine.draw(), /role="alert">Type the email the person signs in with\. Nothing was saved\.</);
  mine.tap('pos-da-giver-remove', { 'data-email': 'giver@example.test' });
  assert.match(await mine.draw(), /Take giver@example\.test off the list\?/);
  mine.tap('pos-da-giver-remove-yes', { 'data-email': 'giver@example.test' });
  assert.match(await mine.draw(), /Nobody is on the list\. Until someone is, nobody can do these things\./);
  assert.equal(await one(`select 1 as here from shop_discount_givers`), undefined);
  assert.equal((await one(`select count(*)::int as n from audit_log where action = 'shop_discount_giver'`)).n, 2);

  // On the list with an email Google has verified: the card, and no say over either list.
  const manager = page(login({ email: 'desk@example.test', platformRole: 'front_desk', emailVerified: true }));
  html = await manager.draw();
  assert.match(html, /<summary data-act="pos-da-open">Discounts and free items<\/summary>/);
  assert.doesNotMatch(html, /Who else may set up discounts|Who may give by hand and take back/);
  assert.match(await manager.draw('report'), /pos-da-report/);
  // The front desk sees neither card. A school lead sees the report and not the setup.
  const front = page(frontDesk);
  assert.equal(await front.draw(), '');
  assert.equal(await front.draw('report'), '');
  const lead = page(plainLead);
  assert.equal(await lead.draw(), '');
  assert.match(await lead.draw('report'), /pos-da-report/);

  mine.tap('pos-da-admin-remove', { 'data-email': 'desk@example.test' });
  mine.tap('pos-da-admin-remove-yes', { 'data-email': 'desk@example.test' });
  assert.match(await mine.draw(), /<h3>Who else may set up discounts<\/h3>[\s\S]*?<p class="meta">Nobody is on the list\.<\/p>/);
  assert.equal(await one(`select 1 as here from shop_discount_admins`), undefined);
});

test('the report card reads a real free sale: totals, the line, the sale, the student, and the file', async () => {
  // A free weapon for one student, written the way the sale path will write it.
  const prize = String((await one(`select id::text as id from shop_discount_rules where name = 'Tournament prize'`)).id);
  const actor = { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, platformRole: 'front_desk', exp: 0 } as any;
  const lines = [{ kind: 'item' as const, category: 'retail', amountCents: 0, taxable: true, lineTotalCents: 0, refId: 'weapon', description: 'weapon', qty: 1, variant: 'Youth', stockLine: 0 }];
  const base = await priceSale(pool, { lines, locationId: 'waunakee', on: TODAY });
  const applied = await applyDiscounts(pool, { lines: base.lines, locationId: 'waunakee', on: TODAY, actor, memberId: MEMBER, asks: [{ line: 0, ruleId: prize }], saleKey: 'pos-admin-page-0001', stock: [{ itemId: item.weapon, variant: 'Youth', qty: 1 }] });
  const record: SaleRecord = {
    saleKey: 'pos-admin-page-0001', locationId: 'waunakee', memberId: MEMBER, familyId: FAMILY, buyerName: 'Riley Sample', source: 'desk',
    priced: discountedTotals(base.lines, applied.map(row => row.offCents), base.taxRateMilli), uses: applied.flatMap(row => (row.use ? [row.use] : [])), actorEmail: actor.email,
  };
  assert.deepEqual(await withTx(pool, client => recordFreeSale(client, record)), { already: false });

  const mine = page(plainLead);
  await mine.draw('report');
  mine.tap('pos-da-report');
  let html = await mine.draw('report');
  assert.equal(mine.sent.at(-1)!.path, '/v1/pro-shop/discounts/report?locationId=waunakee&groupBy=rule');
  assert.match(html, /Retail value given away<\/span><strong class="tabular">\$45\.00<\/strong><span class="meta">1 use on 1 item</);
  assert.match(html, /Free items<\/span><strong class="tabular">\$45\.00<\/strong><span class="meta">1 item at retail value</);
  assert.match(html, /<h3>By discount<\/h3><div class="sda-groups"><div class="split"><span><strong>Tournament prize<\/strong><div class="meta">1 use · 1 item · 1 free/);
  assert.match(html, /<strong>Riley Sample · Combat Weapon Dragon · Youth<\/strong><strong class="tabular">\$45\.00 off<\/strong>/);
  assert.match(html, /Waunakee · Tournament prize · By desk@example\.test<\/div><div class="meta">Free\. Retail value \$45\.00\.</);
  assert.match(html, new RegExp(`<option value="${prize}">Tournament prize</option>`));

  mine.tap('pos-da-rep-row', { 'data-key': 'pos-admin-page-0001' });
  html = await mine.draw('report');
  assert.match(html, /<strong>Sale number pos-admin-page-0001<\/strong>/);
  assert.match(html, /Riley Sample · waunakee · [A-Z][a-z]{2} \d+, \d{4}, [\d:]+ [AP]M · Sold at the register · By desk@example\.test/);
  assert.match(html, /Retail price<\/span><span class="tabular">\$45\.00[\s\S]*Taken off<\/span><span class="tabular">\$45\.00[\s\S]*Total paid<\/span><span class="tabular">\$0\.00/);

  mine.type('pos-da-rep-q', 'riley');
  await mine.draw('report');
  mine.tap('pos-da-rep-student', { 'data-id': MEMBER });
  html = await mine.draw('report');
  assert.match(html, /<strong>Riley Sample<\/strong> <button type="button" class="textbtn" data-act="pos-da-rep-student-clear">Close</);
  assert.match(html, /<strong>Tournament prize<\/strong> Given\. 1 of 1 used\. Last time [A-Z][a-z]{2} \d+, \d{4}\./);

  // Filters the server knows: by hand finds nothing, and the file has the one line.
  Object.assign(mine.fields, { 'pos-da-rep-rule': { value: 'hand' }, 'pos-da-rep-group': { value: 'staff' }, 'pos-da-rep-free': { checked: true } });
  mine.tap('pos-da-rep-search');
  html = await mine.draw('report');
  assert.equal(mine.sent.at(-1)!.status, 200);
  assert.match(html, /No discount or free item matches\./);
  mine.tap('pos-da-rep-clear');
  await mine.draw('report');
  mine.tap('pos-da-rep-csv');
  await mine.draw('report');
  assert.equal(mine.files.length, 1);
  assert.match(mine.files[0].name, /^discounts-and-free-items-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.match(mine.files[0].text, /^\ufeffDate,School,Student,Buyer,Item,Size,Count,Retail price,Amount off,Paid before tax,Free item,Discount,Code,Reason,Staff,Sale number\r\n[^\r]*,Waunakee,Riley Sample,Riley Sample,Combat Weapon Dragon,Youth,1,45\.00,45\.00,0\.00,Yes,Tournament prize,,,desk@example\.test,pos-admin-page-0001\r\n$/);
  assert.equal(mine.toasts.at(-1), 'The file has 1 line. It has students’ names in it, so keep it safe.');
  // Every question the page asked was one the server knows.
  for (const who of [mine]) assert.deepEqual(who.sent.filter(row => row.status >= 400), []);
});
