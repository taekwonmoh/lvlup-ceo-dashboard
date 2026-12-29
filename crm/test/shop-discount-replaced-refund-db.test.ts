/**
 * A free item that was let go and replaced: a card was declined for a cart with a free item, and the same
 * sale number was then paid at full price for another cart. The old free row stays in the record as
 * "replaced". It is not a free piece of the sale that was paid, so a refund of the paid piece has to find
 * that piece's place in the sale and its line on Orders.
 * Real database, real router, pretend Authorize.net. Invented people only. No network.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { call, clearMoney, closeDesk, desk, gateway, MEMBER, openDesk, owner, pool, saveCard, TODAY, FAMILY } from './money-desk.ts';

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const good = async (res: Promise<{ status: number; body: any }>) => { const got = await res; assert.equal(got.status, 200, JSON.stringify(got.body)); return got.body; };

type Line = { kind: 'item'; category: 'retail'; refId: string; description: string; amountCents: number; qty: number; variant: string; stockLine: number };
const item: Record<string, string> = {};
const names: Record<string, string> = { rare: 'Combat Weapon Rare', tee: 'Team Tee' };
const cart = (...lines: Array<[sku: string, variant: string]>): Line[] => lines.map(([sku, variant], index) => ({
  kind: 'item', category: 'retail', refId: sku, description: `${names[sku]} · ${variant}`, amountCents: 1, qty: 1, variant, stockLine: index,
}));
const stock = (who: string, action: string, saleKey: string, over: Record<string, unknown> = {}) => call(who, 'POST', '/v1/pro-shop/sales/stock', { action, saleKey, ...over });
const start = (who: string, saleKey: string, lines: Line[], method: string) => stock(who, 'start', saleKey, {
  method, locationId: 'waunakee', buyerName: 'Riley Sample', lines: lines.map(line => ({ itemId: item[line.refId], name: names[line.refId], variant: line.variant, qty: line.qty })),
});

before(async () => {
  await openDesk('crm_shop_replaced_refund_rvw');
  await clearMoney();
  for (const [sku, cents, variants] of [['rare', 4500, ['Youth']], ['tee', 2500, ['M']]] as const) {
    item[sku] = String((await one(
      `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
       values ($1, $2, 'lvlup', 'Weapons', 'Sample', $3, array['studio_pickup'], $4::jsonb, 1, 0) returning id::text as id`, [sku, names[sku], cents, JSON.stringify(variants)])).id);
  }
  // None of the weapon on the shelf, so a sold one goes on Orders. Tees are there.
  await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', 0), ($2, 'waunakee', 5)`, [item.rare, item.tee]);
  await pool.query(`update crm_feature_flags set enabled = true where key = 'shop_discounts'`);
});
after(closeDesk);

test('a free item that was replaced after a decline does not hide the paid piece from its refund', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '0001');
  const rule = String((await good(call(owner, 'POST', '/v1/pro-shop/discounts', {
    locationId: 'waunakee', name: 'Free weapon', code: '', kind: 'comp', appliesTo: 'chosen', brand: 'lvlup', locationIds: [], audience: 'anyone', planGroups: [],
    perMemberLimit: null, totalLimit: null, piecesPerUse: null, startsOn: null, endsOn: null, applyRoles: ['front_desk', 'coach', 'school_lead'],
    reasonRequired: false, emailFamily: false, active: true, targets: [{ target: 'item', itemId: item.rare }],
  }))).id);
  const key = 'pos-replaced-0000000001';

  // First try: the weapon free and a tee, on a card that is declined. $25.00 and $1.38 tax.
  const both = cart(['rare', 'Youth'], ['tee', 'M']);
  await good(start(desk, key, both, 'card'));
  gateway.answer = 'decline';
  const declined = await call(desk, 'POST', '/v1/pos/charge', {
    memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, lineItems: both, idempotencyKey: key, expectedTotalCents: 2638, discounts: [{ line: 0, ruleId: rule }],
  });
  assert.equal(declined.body.charged, false, JSON.stringify(declined.body));
  gateway.answer = 'approve';

  // Then the same sale number is paid in cash for the weapon alone, at full price: $45.00 and $2.48 tax.
  const weapon = cart(['rare', 'Youth']);
  await good(start(owner, key, weapon, 'cash'));
  const paid = await call(owner, 'POST', '/v1/pos/manual-payment', {
    register: true, saleKey: key, memberId: MEMBER, locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems: weapon, expectedTotalCents: 4748,
  });
  assert.equal(paid.body?.persisted, true, JSON.stringify(paid.body));
  assert.deepEqual((await pool.query(`select stock_line, status, void_by, paid_cents from shop_discount_uses where sale_key = $1`, [key])).rows,
    [{ stock_line: 0, status: 'void', void_by: 'system:replaced', paid_cents: 0 }]);
  await good(stock(owner, 'finish', key));
  const orderKey = `sale:${key}:0`;
  assert.equal((await one(`select status from pro_shop_desk_lines where request_key = $1`, [orderKey])).status, 'needs_ordering');

  // The refund finds the paid weapon as the piece of this sale, with its size and its line on Orders.
  const ref = String((await one(`select payment_ref from manual_payments where claim_key = 'cash:' || $1 and entry_type = 'payment' limit 1`, [key])).payment_ref);
  const sale = (await good(call(owner, 'GET', `/v1/pro-shop/sales/${ref}`))).sale;
  assert.deepEqual(sale.held.map((piece: any) => [piece.name, piece.variant]), [['Combat Weapon Rare', 'Youth']]);
  await good(call(owner, 'POST', `/v1/pro-shop/sales/${ref}/refund`, {
    returnKey: 'return-replaced-00000001', lines: [{ from: sale.held[0].id, qty: 1 }], expectedCents: 4748, restock: true, reason: 'Changed mind', confirm: true,
  }));
  // The piece the shop still owed is not owed any more.
  assert.equal((await one(`select status from pro_shop_desk_lines where request_key = $1`, [orderKey])).status, 'canceled');
});
