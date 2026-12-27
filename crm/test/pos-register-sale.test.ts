/**
 * Ringing up a live sale. The server half charges a saved method it looked up itself. The
 * register half takes the money first, then moves stock, and never says "nothing was
 * charged" when a card may have been. Fake gateway and invented people only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { handlePosCharge } from '../src/pos-charge.ts';
import { memoryClaimStore } from '../src/gateway-claim.ts';
import type { Actor } from '../src/auth.ts';

const MEMBER = '00000000-0000-4000-8000-0000000000c1';
const VISA = '00000000-0000-4000-8000-0000000000d1';
const BANK = '00000000-0000-4000-8000-0000000000d2';
const BOW = '00000000-0000-4000-8000-0000000000e1';
const staff: Actor = { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
const ENV = {
  POS_CHARGES_ENABLED: '1', BILLING_CHARGES_ENABLED: '1', AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID: 'sandbox-login', AUTHORIZENET_TRANSACTION_KEY: 'sandbox-transaction-key-123',
  PAYMENT_DUNNING_ENABLED: '1',
};
const visa = { id: VISA, customer_profile_id: '910000020', payment_profile_id: '810000012', method_type: 'card', brand: 'Visa', last4: '1111', exp_month: 8, exp_year: 2099, is_default: true, shared: false };
const bank = { ...visa, id: BANK, payment_profile_id: '810000013', method_type: 'bank', brand: null, last4: '6789', exp_month: null, exp_year: null, is_default: false };

function database(methods: Record<string, unknown>[], tax: Record<string, unknown>[] = []) {
  return {
    async query(sql: string) {
      if (/from members/.test(sql)) return { rows: [{ location_id: 'waunakee', family_id: '00000000-0000-4000-8000-0000000000a1' }], rowCount: 1 };
      if (/from payment_profiles/.test(sql)) return { rows: methods, rowCount: methods.length };
      if (/from sales_tax_settings/.test(sql)) return { rows: tax, rowCount: tax.length };
      return { rows: [], rowCount: 0 };
    },
  };
}
const reply = (transactionResponse: object, resultCode = 'Ok') => (async () => new Response(JSON.stringify({ transactionResponse, messages: { resultCode } }))) as unknown as typeof fetch;
const approved = reply({ responseCode: '1', transId: '60000001' });

function charge(over: Record<string, unknown> = {}, opts: { methods?: Record<string, unknown>[]; tax?: Record<string, unknown>[]; fetch?: typeof fetch; store?: ReturnType<typeof memoryClaimStore>; actor?: Actor } = {}) {
  return handlePosCharge({
    method: 'POST', parts: ['v1', 'pos', 'charge'], actor: opts.actor || staff, env: ENV,
    db: database(opts.methods || [visa], opts.tax), store: opts.store || memoryClaimStore(), fetch: opts.fetch || approved,
    body: {
      memberId: MEMBER, locationId: 'waunakee', paymentMethodId: VISA, idempotencyKey: 'pos-sale-0001', expectedTotalCents: 633,
      lineItems: [{ kind: 'item', category: 'retail', description: 'Hair Bow', amountCents: 600 }], ...over,
    },
  }) as Promise<{ status: number; body: any }>;
}

test('a sale charges the saved card with sales tax and no processing fee, and names the card', async () => {
  const sent: string[] = [];
  const watch = (async (_url: string, init: RequestInit) => { sent.push(String(init.body)); return (approved as any)(); }) as unknown as typeof fetch;
  const res = await charge({ customerProfileId: '1', paymentProfileId: '2' }, { fetch: watch });
  assert.equal(res.status, 200);
  assert.equal(res.body.charged, true);
  assert.equal(res.body.methodLabel, 'Visa ending 1111');
  assert.equal(res.body.priced.totalCents, 633);
  assert.equal(res.body.priced.feeCents, 0);
  assert.equal(res.body.taxCents, 33);
  assert.match(sent[0], /"6\.33"/);
  assert.match(sent[0], /810000012/, 'the saved ids are used, not the ones in the request');
  assert.equal((await charge({ paymentMethodId: BANK, expectedTotalCents: 633 }, { methods: [visa, bank] })).body.methodLabel, 'Bank account ending 6789');
});

test('sales tax follows the item and the school setting', async () => {
  const misc = (over: object) => [{ kind: 'misc', category: 'private_lessons', description: 'Lesson', amountCents: 5000, ...over }];
  assert.equal((await charge({ lineItems: misc({}), expectedTotalCents: 5000 })).body.taxCents, 0, 'a lesson is not taxed');
  assert.equal((await charge({ lineItems: misc({ taxable: true }), expectedTotalCents: 5275 })).body.taxCents, 275);
  assert.equal((await charge({ lineItems: misc({ kind: 'event', category: 'events', taxable: true }), expectedTotalCents: 5000 })).body.taxCents, 0);
  assert.equal((await charge({ expectedTotalCents: 634 }, { tax: [{ rate_milli: 5625, proshop_on: true }] })).body.taxCents, 34, 'a saved rate wins');
  assert.equal((await charge({ expectedTotalCents: 600 }, { tax: [{ rate_milli: 5500, proshop_on: false }] })).body.taxCents, 0);
});

test('nothing is charged for a method, total, card, or school that does not check out', async () => {
  const never = (async () => { throw new Error('the gateway must not be called'); }) as unknown as typeof fetch;
  const refused = (over: Record<string, unknown>, code: string, opts = {}) => assert.rejects(
    () => charge(over, { fetch: never, ...opts }), (err: { code?: string }) => { assert.equal(err.code, code); return true; },
  );
  await refused({ paymentMethodId: BANK }, 'method_not_found');
  await refused({ paymentMethodId: 'pm_visa_4242' }, 'method_not_found');
  await refused({ expectedTotalCents: 600 }, 'total_changed');
  await refused({ expectedTotalCents: undefined }, 'total_changed');
  await refused({ idempotencyKey: undefined }, 'idempotency_required');
  await refused({ locationId: 'verona' }, 'forbidden');
  await refused({}, 'no_saved_method', { methods: [] });
  await refused({}, 'card_expired', { methods: [{ ...visa, exp_year: 2020 }] });
  await refused({ paymentMethodId: 'default' }, 'choose_method', { methods: [visa, { ...bank, is_default: true }] });
});

test('a decline is final, and an unclear answer is never called a decline or charged again', async () => {
  const store = memoryClaimStore();
  const declined = await charge({}, { store, fetch: reply({ responseCode: '2', errors: [{ errorCode: '2', errorText: 'This transaction has been declined.' }] }) });
  assert.equal(declined.status, 402);
  assert.match(declined.body.error.message, /The bank did not approve Visa ending 1111\. Nothing was charged\. Try another card\./);
  assert.equal(store.rows.get('pos-sale-0001')?.retryOn ?? null, null, 'no later retry');

  const lost = memoryClaimStore();
  let calls = 0;
  const drop = (async () => { calls += 1; throw new Error('socket closed'); }) as unknown as typeof fetch;
  for (let i = 0; i < 2; i += 1) {
    const res = await charge({}, { store: lost, fetch: drop });
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'charge_unconfirmed');
    assert.equal(res.body.charged, false);
  }
  assert.equal(calls, 1);
});

// ---- The register -----------------------------------------------------------------------

type Call = { path: string; body?: any };
function register(answer: (call: Call) => unknown, school = 'waunakee', fields?: Record<string, { value: string; checked?: boolean }>) {
  const calls: Call[] = [];
  const context: Record<string, any> = { CRM_LIVE_DESK: true, console, crypto: globalThis.crypto, Intl, Date, Promise };
  context.globalThis = context;
  context.window = context;
  if (fields) context.document = { getElementById: (id: string) => fields[id] || null, querySelector: () => null, querySelectorAll: () => [] };
  vm.createContext(context);
  for (const file of ['shop-groups.js', 'pos-desk.js']) vm.runInContext(readFileSync(new URL('../ui/' + file, import.meta.url), 'utf8'), context);
  const desk = context.CrmPosDesk;
  const bow = { id: BOW, sku: 'hair-bow', name: 'Hair Bow', brand: 'lvlup', category: 'Accessories', priceCents: 600, stockQty: 5, locations: [{ locationId: 'waunakee', qty: 5 }], variants: [], gymdeskProductId: '77' };
  const toasts: string[] = [];
  const ctx = {
    esc: (value: unknown) => String(value ?? ''), money: (cents: number) => '$' + (cents / 100).toFixed(2),
    people: () => [{ id: MEMBER, first: 'Riley', last: 'Sample', school: 'waunakee' }],
    schoolId: () => school, live: true, token: () => 'token', render() {}, toast: (_tone: string, text: string) => { toasts.push(text); },
    api(path: string, opts?: { body?: unknown }) {
      const call = { path, body: opts?.body };
      if (path === '/v1/shop/inventory') return Promise.resolve({ ok: true, body: { items: [bow] } });
      if (path.startsWith('/v1/payment-methods')) {
        return Promise.resolve({ ok: true, body: { methods: [{ id: VISA, label: 'Visa ending 1111', methodType: 'card', expMonth: 8, expYear: 2099, isDefault: true }] } });
      }
      if (path.startsWith('/v1/pos/categories')) return Promise.resolve({ ok: true, body: { categories: [], taxRateMilli: 5500 } });
      if (!/pos\/|adjust/.test(path)) return Promise.resolve({ ok: false, status: 404, body: {} });
      calls.push(call);
      return Promise.resolve(answer(call));
    },
  };
  const tap = (act: string, id = '') => desk.handle(act, { getAttribute: (name: string) => (name === 'data-id' ? id : null) }, ctx);
  const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); return desk.page(ctx) as string; };
  return { calls, toasts, tap, settle };
}
const paid = { ok: true, status: 200, body: { charged: true, methodLabel: 'Visa ending 1111', invoiceNumber: 'posabc', priced: { feeCents: 0 } } };

async function ringUp(desk: ReturnType<typeof register>, pay: string) {
  await desk.settle();
  desk.tap('pos-add', BOW);
  desk.tap('pos-member', MEMBER);
  desk.tap('pos-pay', pay);
  await desk.settle();
  return desk.settle();
}

test('the register shows which card and the full total, charges it, then moves stock', async () => {
  const desk = register(() => paid);
  const before = await ringUp(desk, 'card');
  assert.match(before, /Visa ending 1111/);
  assert.match(before, /Expires 08\/99 · Default/);
  assert.match(before, /Sales tax \(5\.5%\).*\$0\.33/);
  assert.doesNotMatch(before, /processing fee/i);
  assert.match(before, /Charge \$6\.33 to Visa ending 1111/);
  desk.tap('pos-checkout');
  desk.tap('pos-checkout');
  const after = await desk.settle();
  assert.deepEqual(desk.calls.map(call => call.path), ['/v1/pos/charge', '/v1/shop/inventory/adjust'], 'a second tap does nothing');
  assert.match(desk.calls[0].body.idempotencyKey, /^pos-[0-9a-f-]{36}$/);
  assert.equal(desk.calls[0].body.paymentMethodId, VISA);
  assert.equal(desk.calls[0].body.expectedTotalCents, 633);
  assert.match(after, /\$6\.33 charged to Visa ending 1111/);
  assert.match(after, /<h2>Done</); assert.doesNotMatch(after, /pos-line/);
  assert.doesNotMatch(after, /[Ss]andbox|[Pp]ractice|TEAM10|Nothing was charged/);
});

test('a charge that went through is never reported as not charged when stock fails', async () => {
  const desk = register(call => (call.path === '/v1/pos/charge' ? paid : { ok: false, status: 409, body: {} }));
  await ringUp(desk, 'card');
  desk.tap('pos-checkout');
  const html = await desk.settle();
  assert.match(html, /charged to Visa ending 1111\. Stock did not update for Hair Bow/);
  assert.match(html, /<h2>Done</); assert.doesNotMatch(html, /pos-line/);
});

test('a dropped connection keeps the same sale number, and a decline moves no stock', async () => {
  let answer: unknown = { offline: true };
  const desk = register(() => answer);
  await ringUp(desk, 'card');
  desk.tap('pos-checkout');
  const unsure = await desk.settle();
  assert.match(unsure, /We do not know yet if this went through/);
  assert.match(unsure, /Start a new sale/);
  desk.tap('pos-checkout');
  await desk.settle();
  assert.equal(desk.calls[0].body.idempotencyKey, desk.calls[1].body.idempotencyKey);

  answer = { ok: false, status: 402, body: { charged: false, error: { message: 'Visa ending 1111 was not charged.' } } };
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /Hair Bow/);
  desk.tap('pos-checkout');
  await desk.settle();
  assert.notEqual(desk.calls[2].body.idempotencyKey, desk.calls[3].body.idempotencyKey);
  assert.equal(desk.calls.some(call => /adjust/.test(call.path)), false);
});

test('a cash sale is recorded as income before stock moves', async () => {
  const desk = register(call => (/manual/.test(call.path) ? { ok: true, status: 200, body: { persisted: true, paymentRef: 'abcdef12-0000', taxCents: 33, totalCents: 633 } } : { ok: true, body: {} }));
  assert.match(await ringUp(desk, 'cash'), /Record \$6\.33 cash/);
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /\$6\.33 cash recorded/);
  assert.deepEqual(desk.calls.map(call => call.path), ['/v1/pos/manual-payment', '/v1/shop/inventory/adjust']);
  const { method, memberId, locationId, note, lineItems, register: rung, expectedTotalCents } = desk.calls[0].body;
  assert.deepEqual([method, memberId, locationId, note], ['cash', MEMBER, 'waunakee', 'Hair Bow']);
  // The server works out the sales tax, so there is no tax line. The total on the screen goes along to be checked.
  assert.equal(lineItems.map((line: any) => `${line.kind} ${line.description} ${line.amountCents} ${line.taxable}`).join(), 'item Hair Bow 600 true');
  assert.deepEqual([rung, expectedTotalCents], [true, 633]);
});

test('cash is called recorded only when the server saved the tax and total on the screen', async () => {
  // The Worker from before this change saves the sale without its tax, and answers with no totals.
  for (const amounts of [{}, { taxCents: 0, totalCents: 600 }]) {
    const desk = register(call => (/manual/.test(call.path) ? { ok: true, status: 201, body: { persisted: true, paymentRef: 'abcdef12-0000', ...amounts } } : { ok: true, body: {} }));
    await ringUp(desk, 'cash');
    desk.tap('pos-checkout');
    const html = await desk.settle();
    assert.doesNotMatch(html, /cash recorded/);
    assert.match(html, /payment was saved, but the saved amount may not be \$6\.33/);
    assert.match(html, /<h2>Done</); assert.doesNotMatch(html, /pos-line/, 'it is saved, so it must not be rung up again');
  }
});

test('when the first try went through for another total, the paid items cannot be charged again', async () => {
  let answer: unknown = { offline: true };
  const desk = register(() => answer);
  await ringUp(desk, 'card');
  desk.tap('pos-checkout');
  await desk.settle();
  desk.tap('pos-add', BOW);
  answer = { ok: false, status: 409, body: { error: { code: 'earlier_sale_charged', message: 'The first try went through: $6.33 was charged to Visa ending 1111 for Hair Bow. This different total was not charged.' } } };
  desk.tap('pos-checkout');
  const html = await desk.settle();
  assert.match(html, /\$6\.33 was charged/);
  assert.match(html, /Ring up only what was not in the first try/);
  assert.match(html, /Start a new sale/);
  assert.match(html, /Cart is empty/);
  desk.tap('pos-checkout');
  await desk.settle();
  assert.equal(desk.calls.length, 2, 'another tap sends no charge');
  // The extra item is a new sale with its own number.
  answer = paid;
  desk.tap('pos-add', BOW);
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /\$6\.33 charged to Visa/);
  assert.notEqual(desk.calls[2].body.idempotencyKey, desk.calls[0].body.idempotencyKey);
  assert.equal(desk.calls[2].body.expectedTotalCents, 633);
});

test('a sale moved to another buyer or school after an unclear try stays stopped', async () => {
  let answer: unknown = { offline: true };
  const desk = register(() => answer);
  await ringUp(desk, 'card');
  desk.tap('pos-checkout');
  await desk.settle();
  answer = { ok: false, status: 409, body: { error: { code: 'key_in_use', message: 'That sale number was used for another sale.' } } };
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /Start a new sale/);
  desk.tap('pos-checkout');
  await desk.settle();
  assert.equal(new Set(desk.calls.map(call => call.body.idempotencyKey)).size, 1, 'no new sale number, so the server keeps refusing');
});

test('a guest card sale and a sale with no school are stopped', async () => {
  const desk = register(() => paid);
  await ringUp(desk, 'card');
  desk.tap('pos-guest');
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /Choose how they are paying first/, 'the card went with the member');
  desk.tap('pos-pay', 'card');
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /Choose the member whose card/);
  const everywhere = register(() => paid, 'all');
  await ringUp(everywhere, 'cash');
  everywhere.tap('pos-checkout');
  assert.match(await everywhere.settle(), /Choose the school making the sale/);
  assert.equal(desk.calls.length + everywhere.calls.length, 0);
});

test('an earlier charge with no answer is asked about after a reload, and only a second tap charges', async () => {
  let answer: unknown = { ok: false, status: 409, body: { charged: false, earlierInvoice: 'posfirst', error: { code: 'earlier_charge_unclear', message: 'An earlier charge has no answer yet. Nothing was charged this time.' } } };
  const desk = register(call => (call.path === '/v1/pos/charge' ? answer : paid));
  await ringUp(desk, 'card');
  desk.tap('pos-checkout');
  const html = await desk.settle();
  assert.match(html, /An earlier charge has no answer yet/);
  assert.match(html, /We checked\. Charge \$6\.33 again/);
  assert.equal(desk.calls[0].body.checkedInvoice, undefined);
  answer = paid;
  desk.tap('pos-checkout');
  assert.match(await desk.settle(), /charged to Visa ending 1111/);
  assert.equal(desk.calls[1].body.checkedInvoice, 'posfirst');
});

const UNCLEAR = { ok: false, status: 409, body: { charged: false, earlierInvoice: 'posfirst', error: { code: 'earlier_charge_unclear', message: 'An earlier charge has no answer yet. Nothing was charged this time.' } } };

test('Other charge says somebody checked before it charges the same card again', async () => {
  let answer: unknown = UNCLEAR;
  const fields = { 'pos-misc-desc': { value: 'Replacement card' }, 'pos-misc-amt': { value: '15.00' }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: '' } };
  const desk = register(() => answer, 'waunakee', fields);
  await desk.settle();
  desk.tap('pos-member', MEMBER);
  desk.tap('pos-pay', 'card');
  desk.tap('pos-misc');
  await desk.settle();
  desk.tap('pos-misc-save');
  assert.match(await desk.settle(), /data-act="pos-misc-save">Charge \$15\.00 to Visa ending 1111</);
  desk.tap('pos-misc-save');
  const html = await desk.settle();
  assert.match(html, /An earlier charge has no answer yet/);
  assert.match(html, /data-act="pos-misc-save">We checked\. Charge \$15\.00 again</);
  assert.equal(desk.calls[0].body.checkedInvoice, undefined);

  // Another amount is another charge: nobody has checked anything about it.
  fields['pos-misc-amt'].value = '20.00';
  desk.tap('pos-misc-save');
  assert.doesNotMatch(await desk.settle(), /We checked/);
  desk.tap('pos-misc-save');
  assert.match(await desk.settle(), /We checked\. Charge \$20\.00 again/);
  assert.equal(desk.calls[1].body.checkedInvoice, undefined);
  answer = paid;
  desk.tap('pos-misc-save');
  await desk.settle();
  assert.equal(desk.calls[2].body.checkedInvoice, 'posfirst');
});

test('changing the sale drops "We checked", and the server is asked again', async () => {
  for (const change of [['pos-add', BOW], ['pos-remove', ''], ['pos-guest', ''], ['pos-school', 'verona'], ['pos-pay', 'cash'], ['pos-saved', VISA]]) {
    const desk = register(call => (call.path === '/v1/pos/charge' ? UNCLEAR : { ok: false, status: 409, body: {} }));
    await ringUp(desk, 'card');
    desk.tap('pos-checkout');
    assert.match(await desk.settle(), /We checked\. Charge \$6\.33 again/);
    desk.tap(change[0], change[1]);
    assert.doesNotMatch(await desk.settle(), /We checked|An earlier charge has no answer/, change[0]);
    if (change[0] !== 'pos-add') continue;
    desk.tap('pos-checkout');
    await desk.settle();
    assert.deepEqual([desk.calls[1].body.expectedTotalCents, desk.calls[1].body.checkedInvoice], [1266, undefined]);
  }
});

test('taking cash after a card charge with no answer keeps a warning until the sale is over', async () => {
  const desk = register(call => (call.path === '/v1/pos/charge' ? UNCLEAR
    : /manual/.test(call.path) ? { ok: true, status: 200, body: { persisted: true, paymentRef: 'abcdef12-0000', taxCents: 33, totalCents: 633 } } : { ok: true, body: {} }));
  await ringUp(desk, 'card');
  desk.tap('pos-checkout');
  await desk.settle();
  desk.tap('pos-pay', 'cash');
  assert.match(await desk.settle(), /card may already have been charged\. Look for posfirst in Authorize\.net before you take cash/);
  desk.tap('pos-pay', 'check');
  assert.match(await desk.settle(), /before you take a check/);
  desk.tap('pos-guest');
  assert.doesNotMatch(await desk.settle(), /may already have been charged/, 'somebody else is paying');
  desk.tap('pos-member', MEMBER);
  desk.tap('pos-pay', 'cash');
  assert.match(await desk.settle(), /may already have been charged/);
  desk.tap('pos-checkout');
  const after = await desk.settle();
  assert.match(after, /\$6\.33 cash recorded/);
  assert.doesNotMatch(after, /may already have been charged/);
});

test('a sample item somebody made into a real one is sold, and an untouched sample is not shown', async () => {
  const context: Record<string, any> = { CRM_LIVE_DESK: true, console };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  for (const file of ['shop-groups.js', 'pos-desk.js']) vm.runInContext(readFileSync(new URL('../ui/' + file, import.meta.url), 'utf8'), context);
  const row = (more: object) => ({ id: 'x', sku: 'bo-staff', name: 'Bo Staff', gymdeskProductId: '', ...more });
  const kept = (more: object) => context.CrmPosDesk.gymdeskCatalog([row(more)]).length;
  assert.deepEqual([kept({ sample: true }), kept({ sample: false, name: 'Bo Staff, 5 foot' }), kept({}), kept({ gymdeskProductId: '7' })], [0, 1, 0, 1]);
});

test('the register says when a receipt reached nobody, and offers to type an address', async () => {
  const ref = '00000000-0000-4000-8000-0000000000f1';
  const ring = async (receiptEmail: string) => {
    const desk = register(call => (call.path === '/v1/pos/charge' ? { ...paid, body: { ...paid.body, paymentRef: ref, receiptEmail } } : { ok: true, status: 200, body: {} }));
    await ringUp(desk, 'card');
    desk.tap('pos-checkout');
    return desk.settle();
  };
  assert.match(await ring('no_email'), new RegExp(`no email on file, so no receipt was sent.*data-act="tx-receipt" data-ask="1" data-ref="${ref}"`, 's'));
  assert.match(await ring('bounced'), /The email on file does not work.*data-act="tx-receipt"/s);
  const sent = await ring('sent');
  assert.match(sent, /The receipt was emailed\./);
  const slow = await ring('sending');
  assert.match(slow, /The receipt email is still going out\./);
  assert.doesNotMatch(slow, /data-act="tx-receipt"/, 'a second one now could arrive twice');
  assert.doesNotMatch(sent + await ring('off'), /data-act="tx-receipt"/);
});
