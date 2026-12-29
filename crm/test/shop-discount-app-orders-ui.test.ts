/**
 * The Pro Shop page with discount rules on and an order from the members app on the same screen.
 * The real pos-desk.js, sales-desk.js and shop-discount-cart.js with a stand-in server.
 *
 * The register shows both notes for one student: what the app order already paid for, and what a
 * discount still owes. "Refund and cancel" on Orders opens the refund of the app order, also when
 * the record of a free sale was left open on the Sales tab. Invented people only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register, SAM, type Call } from './pos-register-harness.ts';

type Row = Record<string, any>;
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ok = (body: Row) => ({ ok: true, status: 200, body });
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

const at = (qty: number) => ({ stockQty: qty, locations: [{ locationId: 'waunakee', qty }] });
const item = (n: number, name: string, label: string, priceCents: number, category: string): Row => ({
  id: uid(n), sku: 'sku-' + n, name, brand: 'lvlup', category, priceCents, lowStockAt: 1, active: true, productGroup: null, variants: label ? [{ label }] : [], gymdeskProductId: String(n), ...at(5),
});
const WEAPON_ID = uid(5);
const ITEMS = [item(1, 'Sparring Gloves', 'M', 4000, 'Sparring'), item(5, 'Dragon combat weapon', 'Size 1', 4500, 'Weapons')];
const WEAPON_RULE = {
  id: uid(502), name: 'ADP free combat weapon', kind: 'comp', words: 'Free. Once per student.', hasCode: false, appliesTo: 'some', audience: 'everyone', planGroups: [],
  targets: [{ target: 'item', category: null, productGroup: null, itemId: WEAPON_ID, variant: null, customProduct: null, customStyle: null }],
  needsStudent: true, perMemberLimit: 1, piecesPerUse: 1, reasonRequired: false, systemKey: 'adp_weapon',
};

/** A free sale at the register, and its record. */
const FREE_KEY = 'pos-11111111-2222-4333-8444-555555555555';
const FREE_ROW = {
  id: 'free:' + FREE_KEY, paymentRef: null, source: 'crm', soldOn: '2027-01-05', locationId: 'waunakee', buyerName: 'Sam Sample', itemName: 'Dragon combat weapon · Size 1', qty: 1, amountCents: 0, taxCents: 0,
  totalCents: 0, method: 'free', methodLabel: 'No charge', last4: null, status: 'paid', soldBy: 'Dee Desk', refundedCents: 0, waitingCents: 0,
  discount: { saleKey: FREE_KEY, retailCents: 4500, discountCents: 4500, discountNames: ['ADP free combat weapon'], discountReasons: [], takenBack: false },
};
const FREE_RECORD = {
  on: true, mayTakeBack: true,
  sale: { saleKey: FREE_KEY, locationId: 'waunakee', memberId: SAM, studentName: 'Sam Sample', buyerName: 'Sam Sample', source: 'desk', listCents: 4500, offCents: 4500, paidCents: 0, taxCents: 0, totalCents: 0,
    status: 'done', actorEmail: 'desk@example.test', emailStatus: 'sent', createdAt: '2027-01-05T21:05:00Z', settledAt: '2027-01-05T21:05:00Z' },
  uses: [{ id: uid(601), stockLine: 0, ruleId: WEAPON_RULE.id, ruleName: 'ADP free combat weapon', kind: 'comp', itemName: 'Dragon combat weapon', variant: 'Size 1', qty: 1, listCents: 4500, offCents: 4500, paidCents: 0,
    reason: null, overLimit: false, actorEmail: 'desk@example.test', status: 'applied', voidBy: null, voidAt: null, voidReason: null, orderKey: 'sale:' + FREE_KEY + ':0', orderLineId: null, orderStatus: null }],
};

/** An order the same family paid in the app. Its gloves wait on Orders. */
const APP_REF = uid(700);
const APP_KEY = 'app:0123456789abcdef0123456789abcdef0123';
const APP_LINE = {
  id: uid(60), buyerName: 'Sam Sample', itemName: 'Sparring Gloves', variant: 'M', locationId: 'waunakee', soldOn: '2027-01-05', status: 'received', note: 'Paid in the app. Set it aside for pickup.', kind: 'sold_short', qty: 1,
  itemId: uid(1), actor: 'desk@example.test', statusAt: '2027-01-05T21:05:00Z', fromSale: true, fromApp: true, stockAddedQty: 1, stockRemovedQty: 0,
  appOrder: { number: 1042, leftCents: 4220, paymentRef: APP_REF, lineNo: 1, canRefund: true },
};
const APP_SALE = {
  paymentRef: APP_REF, soldOn: '2027-01-05', soldAt: '2027-01-05T21:05:00Z', locationId: 'waunakee', buyerName: 'Sam Sample', memberId: SAM, method: 'card', methodLabel: 'Visa ending 1111', last4: '1111',
  receiptNumber: 'ABCD1234', soldBy: '', note: 'Ordered in the app by the family', itemsSaved: true, taxCents: 220, feeCents: 0, totalCents: 4220, leftCents: 4220, waitingCents: 0,
  lines: [{ lineNo: 1, description: 'Sparring Gloves · M', qty: 1, amountCents: 4000, totalCents: 4220, refundedQty: 0 }],
  held: [{ id: '1', lineNo: 1, itemId: uid(1), name: 'Sparring Gloves', variant: 'M', qty: 1, priceCents: 4000, owed: 1 }], returns: [], saleKey: APP_KEY, stockWaiting: false, stockSaved: true,
  canRefund: true, refundNote: '', canEmail: true, email: 'sam@example.test',
};

function shop() {
  const gets: string[] = [];
  const desk = register({ items: ITEMS, files: ['shop-groups.js', 'sales-desk.js', 'shop-discount-cart.js', 'pos-desk.js'], answer: (call: Call) => {
    if (!call.body) gets.push(call.path);
    const [path, query = ''] = call.path.split('?');
    if (path === '/v1/pro-shop/discounts') {
      const memberId = new URLSearchParams(query).get('memberId');
      return ok({
        on: true, locationId: 'waunakee', role: 'owner', mayManage: true, mayManual: true, freeEmailOn: true, rules: [WEAPON_RULE],
        ...(memberId ? { member: { id: memberId, name: 'Sam Sample' }, owed: memberId === SAM ? [{ ruleId: WEAPON_RULE.id, name: 'Free Dragon combat weapon', kind: 'comp', left: 1, targets: WEAPON_RULE.targets, systemKey: 'adp_weapon' }] : [] } : {}),
      });
    }
    if (path === '/v1/pro-shop/app-orders') return ok({ lines: new URLSearchParams(query).get('memberId') === SAM ? [{ number: 1042, name: 'Sparring Gloves', variant: 'M', qty: 1, status: 'received', orderedOn: '2027-01-05' }] : [] });
    if (path === '/v1/pro-shop/desk') return ok({ lines: [APP_LINE], more: false });
    if (path === '/v1/pro-shop/sales/unfinished') return ok({ sales: [] });
    if (path === '/v1/pro-shop/sales/till') return ok({ day: '2027-01-05', types: [] });
    if (path === '/v1/pro-shop/sales') return ok({ total: 1, totalCents: null, openReturns: [], sales: [FREE_ROW] });
    if (path === '/v1/pro-shop/discounts/sales/' + FREE_KEY) return ok(FREE_RECORD);
    if (path === '/v1/pro-shop/sales/' + APP_REF) return ok({ sale: APP_SALE });
    return null;
  } });
  desk.context.URLSearchParams = URLSearchParams;
  const change = (act: string, id: string, value: string) => desk.desk.onInput({ target: { value, getAttribute: (name: string) => (name === 'data-act' ? act : id) } });
  return { ...desk, gets, change };
}

test('the register shows what the app order already paid for and what a discount still owes, each once', async () => {
  const page = shop();
  await page.draw();
  page.tap('pos-member', { 'data-id': SAM });
  const html = await page.draw();
  const text = words(html);
  assert.match(text, /Sam has an order from the app that is already paid: Sparring Gloves · M\. Do not ring it up again\./);
  assert.match(text, /Owed/);
  assert.match(text, /Free Dragon combat weapon/);
  assert.equal((html.match(/pos-app-owed/g) || []).length, 1);
  // The paid order is a note. Only the discount is something to tap.
  const note = html.slice(html.indexOf('pos-app-owed'), html.indexOf('</p>', html.indexOf('pos-app-owed')));
  assert.doesNotMatch(note, /data-act=/);
  assert.equal(page.calls.length, 0, 'nothing was sent');
});

test('Refund and cancel on Orders opens the refund of the app order, also when a free sale record was left open on Sales', async () => {
  const page = shop();
  await page.draw();
  // Staff read the record of a free sale on the Sales tab and leave it open.
  page.tap('pos-tab', { 'data-tab': 'sales' });
  await page.draw();
  page.tap('pos-sales-free', { 'data-key': FREE_KEY });
  let html = await page.draw();
  assert.match(html, /aria-label="Discount record"/);
  assert.match(words(html), /Free sale Sam Sample/);

  // On Orders they cancel the gloves the family paid for in the app, and are asked about the money.
  page.tap('pos-tab', { 'data-tab': 'fulfillment' });
  html = await page.draw();
  assert.match(words(html), /Paid in the app Order 1042/);
  page.change('pos-desk-one', APP_LINE.id, 'canceled');
  html = await page.draw();
  assert.match(words(html), /This was paid in the app\. What about the money\?/);
  page.tap('pos-desk-refund', { 'data-id': APP_LINE.id });
  html = await page.draw();

  // The Sales tab shows the app order with Refund items open and the pickup answer set. The free sale record is closed.
  assert.doesNotMatch(html, /aria-label="Discount record"/);
  assert.equal(page.gets.filter(path => path === '/v1/pro-shop/sales/' + APP_REF).length, 1);
  const text = words(html);
  assert.match(text, /Sparring Gloves · M/);
  assert.match(text, /What happens to the pickup\?/);
  assert.match(html, /id="pos-back-order-0-cancel" value="cancel" checked/);
  assert.doesNotMatch(text, /ADP free combat weapon|Discounts on this sale/);
  assert.equal(page.calls.length, 0, 'nothing is sent until staff go through the form');
});
