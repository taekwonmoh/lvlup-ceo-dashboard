/**
 * A card typed in at the register: charged once, saved like any sale, refused before any work
 * when a card number is in the request, and off until an owner turns it on. Invented people and
 * a pretend Authorize.net. No network.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { declineWords, newCardOn, readNewCard } from '../src/pos-new-card.ts';
import { walkInFromNote, walkInNameSql } from '../src/walk-in.ts';
import {
  allowRefunds, call as rawCall, clearMoney, closeDesk, coach, desk, ENV, FAMILY, gateway, login, manager, MEMBER, openDesk, owner, parent, plainLead, pool, saveCard, TODAY, VERONA_MEMBER,
} from './money-desk.ts';

/** A test number, built here so that no card number stands in a file. */
const DIGITS = '4111' + '1111'.repeat(3);
const TOKEN = 'eyJ0b2tlbiI6Im9uY2UtYXQtdGhlLWRlc2sifQ==';
const opaqueData = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: TOKEN };
const everySchool = login({ email: 'both@example.test', locationIds: ['waunakee', 'verona'], platformRole: 'front_desk' });
const veronaDesk = login({ email: 'verona@example.test', locationIds: ['verona'], platformRole: 'front_desk' });

async function ask(who: string, method: string, path: string, body?: unknown, opts: { env?: Record<string, string>; pool?: unknown } = {}): Promise<{ status: number; body: any; text?: string }> {
  try { return await rawCall(who, method, path, body, { ...opts, env: { CARD_ON_FILE_ENABLED: '1', ...opts.env } }); }
  catch (err: any) {
    if (!err?.code || !err?.status) throw err;
    return { status: err.status, body: { error: { code: err.code, message: err.message } } };
  }
}
let n = 0;
const newKey = () => `pos-new-card-${String(++n).padStart(6, '0')}`;
const shirt = { kind: 'item', category: 'retail', description: 'Team Shirt', amountCents: 3000 };
const bottle = { kind: 'item', category: 'retail', description: 'Water Bottle', amountCents: 1600 };
const walkInSale = (over: Record<string, unknown> = {}) => ({
  memberId: '', locationId: 'waunakee', idempotencyKey: newKey(), expectedTotalCents: 4853, lineItems: [shirt, bottle],
  opaqueData, card: { brand: 'Visa', last4: '1111' }, walkIn: { name: 'Kim Sample', email: '' }, ...over,
});
const sell = (who: string, over: Record<string, unknown> = {}, opts = {}) => ask(who, 'POST', '/v1/pos/charge', walkInSale(over), opts);
const turnOn = (...schools: string[]) => pool.query('update locations set desk_new_card_on = (id = any($1))', [schools]);
const ledger = async () => (await pool.query('select * from manual_payments order by recorded_at, line_no')).rows;

before(async () => {
  await openDesk('crm_pos_new_card');
  await pool.query(`update merchant_accounts set client_key = 'public-client-key', api_login_id = 'login-' || replace(location_id, '_', '-')`);
});
after(closeDesk);
beforeEach(async () => { await clearMoney(); await pool.query('delete from payment_profiles'); await turnOn('waunakee'); });

test('the migration runs twice and every school starts off', async () => {
  await pool.query('alter table locations drop column desk_new_card_on');
  assert.equal(await newCardOn(pool as any, 'waunakee'), false, 'a database without the column says off');
  assert.equal((await sell(desk)).body.error.code, 'new_card_off');
  assert.equal((await ask(owner, 'GET', '/v1/settings/waunakee')).body.sections.payments.values.deskNewCard, false);
  const sql = readFileSync(new URL('../migrations/201_desk_new_card.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  await turnOn('verona');
  await pool.query(sql);
  assert.deepEqual((await pool.query('select id from locations where desk_new_card_on')).rows, [{ id: 'verona' }], 'running it again changes no school');
  assert.equal((await pool.query(`select column_default from information_schema.columns where table_name = 'locations' and column_name = 'desk_new_card_on'`)).rows[0].column_default, 'false');
});

test('undoing the migration stops while a school has it on, and then removes only the switch', async () => {
  const undo = readFileSync(new URL('../migrations/undo/201_desk_new_card.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    await assert.rejects(client.query(undo), /STOP: new cards at the register are on/);
    await client.query('rollback');
    await turnOn();
    await client.query(undo);
    assert.equal(await newCardOn(pool as any, 'waunakee'), false);
  } finally {
    client.release();
    await pool.query(readFileSync(new URL('../migrations/201_desk_new_card.sql', import.meta.url), 'utf8'));
    await pool.query(`insert into schema_migrations (name) values ('201_desk_new_card.sql') on conflict do nothing`).catch(() => undefined);
  }
});

test('a walk-in buys $46.00: $48.53 is charged once, with sales tax and no card fee', async () => {
  const res = await sell(desk);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.charged, res.body.totalCents, res.body.taxCents, res.body.feeCents, res.body.methodLabel], [true, 4853, 253, 0, 'Visa ending 1111']);
  const [sent, ...more] = gateway.moneySent();
  assert.equal(more.length, 0);
  assert.deepEqual([sent.transactionType, sent.amount, sent.payment, sent.profile], ['authCaptureTransaction', '48.53', { opaqueData }, undefined]);
  assert.equal(gateway.sent.find(call => call.name === 'createTransactionRequest')!.login, 'login-waunakee');
  const rows = await ledger();
  assert.deepEqual(rows.map(row => [row.description, row.amount_cents, row.tax_cents, row.fee_cents, row.status, row.kind]),
    [['Team Shirt', 3000, 165, 0, 'paid', 'retail'], ['Water Bottle', 1600, 88, 0, 'paid', 'retail']]);
  assert.deepEqual([rows[0].member_id, rows[0].family_id, rows[0].customer_profile_id, rows[0].payment_profile_id, rows[0].last4, rows[0].brand, rows[0].recorded_by, rows[0].note],
    [null, null, null, null, '1111', 'Visa', 'desk@example.test', 'Walk-in: Kim Sample']);
  assert.equal(gateway.emails.length, 0, 'no email was typed, so nothing is sent');
});

test('the card token is not kept anywhere, and is not in any log', async t => {
  const said: string[] = [];
  for (const kind of ['log', 'warn', 'error', 'info'] as const) t.mock.method(console, kind, (...args: unknown[]) => { said.push(args.map(String).join(' ')); });
  await sell(desk);
  gateway.answer = 'decline';
  await sell(desk);
  gateway.answer = 'drop';
  await sell(desk);
  assert.doesNotMatch(said.join('\n'), new RegExp(TOKEN.slice(0, 20)));
  for (const table of (await pool.query(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`)).rows.map(row => row.table_name)) {
    assert.equal((await pool.query(`select 1 from "${table}" t where t::text like $1 limit 1`, [`%${TOKEN.slice(0, 20)}%`])).rowCount, 0, table);
  }
});

test('pressing Charge twice, or three times at once, makes one charge', async () => {
  const key = newKey();
  const both = await Promise.all([1, 2, 3].map(() => sell(desk, { idempotencyKey: key })));
  assert.ok(both.some(res => res.body.charged === true));
  const again = await sell(desk, { idempotencyKey: key });
  assert.deepEqual([again.status, again.body.charged, again.body.duplicate], [200, true, true]);
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await ledger()).length, 2);
});

test('a request that holds a card number is refused before anything else is looked at', async () => {
  let asked = 0;
  const watched = { query: () => { asked += 1; throw new Error('the database must not be asked'); }, connect: () => { asked += 1; throw new Error('the database must not be asked'); } };
  const NUMBER = DIGITS.replace(/\d{4}(?=\d)/g, '$& ');
  for (const over of [
    { cardNumber: DIGITS }, { card: { brand: 'Visa', last4: '1111', number: NUMBER } }, { card: { cvv: '123' } }, { opaqueData: { ...opaqueData, cardNumber: NUMBER } },
    { walkIn: { name: 'Kim Sample ' + NUMBER } }, { walkIn: { name: 'Kim', email: DIGITS + '@example.test' } },
    { lineItems: [{ ...shirt, description: `card ${NUMBER} 12/29` }] }, { promoCode: NUMBER.replaceAll(' ', '-') },
  ]) {
    assert.throws(() => readNewCard(walkInSale(over)), (err: any) => err.code === 'card_not_allowed' && !/4111/.test(err.message), JSON.stringify(over));
    const res = await sell(desk, over, { env: { POS_CHARGES_ENABLED: '0' } });
    assert.deepEqual([res.status, res.body.error.code], [400, 'card_not_allowed']);
  }
  const { handlePosCharge } = await import('../src/pos-charge.ts');
  await assert.rejects(handlePosCharge({
    method: 'POST', parts: ['v1', 'pos', 'charge'], env: ENV as any, db: watched as any, body: walkInSale({ cardNumber: DIGITS }) as any,
    actor: { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 },
  }), (err: any) => err.code === 'card_not_allowed');
  assert.equal(asked, 0);
  assert.equal(gateway.sent.length, 0);
  // A phone number or an item number is not a card number.
  assert.equal(readNewCard(walkInSale({ walkIn: { name: 'Kim Sample 608-555-0100' } }))!.walkIn!.name, 'Kim Sample 608-555-0100');
});

test('with the switch off the page is not offered it and the server refuses', async () => {
  await turnOn('verona');
  const page = (await ask(desk, 'GET', '/v1/pos/categories?locationId=waunakee&cardForm=1')).body;
  assert.deepEqual([page.newCard, page.cardForm, page.taxRateMilli], [undefined, undefined, 5500]);
  const res = await sell(desk);
  assert.deepEqual([res.status, res.body.error.code], [409, 'new_card_off']);
  assert.match(res.body.error.message, /Nothing was charged/);
  assert.equal(gateway.moneySent().length, 0);
  assert.equal((await pool.query('select 1 from billing_gateway_claims')).rowCount, 0);
});

test('with the switch on the page gets the choice, and the public form keys only when it asks', async () => {
  const page = (await ask(desk, 'GET', '/v1/pos/categories?locationId=waunakee')).body;
  assert.deepEqual([page.newCard, page.cardForm], [{ on: true, canSave: true }, undefined]);
  const form = (await ask(desk, 'GET', '/v1/pos/categories?locationId=waunakee&cardForm=1')).body.cardForm;
  assert.deepEqual([form.ready, form.apiLoginId, form.clientKey, form.message], [true, 'login-waunakee', 'public-client-key', null]);
  assert.doesNotMatch(JSON.stringify(form), /key-waunakee/, 'the private key never leaves the server');
  assert.equal((await ask(desk, 'GET', '/v1/pos/categories?locationId=waunakee', undefined, { env: { CARD_ON_FILE_ENABLED: '0' } })).body.newCard.canSave, false);
  // A school that has no card account of its own cannot take one, also with the switch on.
  await turnOn('deforest');
  assert.equal((await ask(owner, 'GET', '/v1/pos/categories?locationId=deforest')).body.newCard, undefined);
  assert.equal((await sell(owner, { locationId: 'deforest' })).body.error.code, 'new_card_off');
});

test('a login for one school cannot sell for another, or to its students', async () => {
  await turnOn('waunakee', 'verona');
  assert.deepEqual([(await sell(desk, { locationId: 'verona' })).status, (await sell(veronaDesk)).status], [403, 403]);
  assert.equal((await ask(desk, 'GET', '/v1/pos/categories?locationId=verona')).status, 403);
  const other = await sell(desk, { memberId: VERONA_MEMBER, walkIn: undefined });
  assert.deepEqual([other.status, other.body.error.code], [404, 'member_not_found']);
  assert.equal(gateway.moneySent().length, 0);
  assert.equal((await sell(everySchool, { locationId: 'verona' })).status, 200);
  assert.equal(gateway.sent.at(-1)!.login, 'login-verona', 'each school is paid into its own account');
});

test('only an owner can turn it on, for one school at a time, and only when that school takes cards', async () => {
  await turnOn();
  const read = async (school: string) => (await ask(owner, 'GET', `/v1/settings/${school}`)).body.sections.payments;
  const change = async (who: string, school: string, on: boolean) =>
    ask(who, 'PATCH', `/v1/settings/${school}/payments`, { version: (await read(school)).version, changes: { deskNewCard: on } });
  for (const who of [desk, coach, plainLead, manager]) assert.equal((await change(who, 'waunakee', true)).status, 403);
  assert.equal((await read('waunakee')).values.deskNewCard, false);
  const on = await change(owner, 'waunakee', true);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual([(await read('waunakee')).values.deskNewCard, (await read('verona')).values.deskNewCard], [true, false]);
  assert.equal((await pool.query(`select 1 from school_settings_history where location_id = 'waunakee' and changed_by = 'owner@example.test' and changes::text like '%deskNewCard%'`)).rowCount, 1);
  const refused = await change(owner, 'deforest', true);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'no_card_account']);
  assert.equal((await change(owner, 'waunakee', false)).status, 200);
  assert.equal((await sell(desk)).body.error.code, 'new_card_off');
});

test('the total is counted again here, and a request that does not add up charges nothing', async () => {
  for (const [over, code] of [
    [{ expectedTotalCents: 4600 }, 'total_changed'], [{ expectedTotalCents: undefined }, 'total_changed'], [{ idempotencyKey: '' }, 'idempotency_required'],
    [{ walkIn: { name: '  ' } }, 'name_required'], [{ walkIn: undefined }, 'name_required'], [{ walkIn: { name: 'Kim', email: 'kim' } }, 'bad_email'],
    [{ paymentMethodId: '00000000-0000-4000-8000-0000000000d1' }, 'one_card'], [{ opaqueData: {} }, 'bad_token'], [{ opaqueData: { dataDescriptor: 'x', dataValue: 'y'.repeat(9000) } }, 'bad_token'],
    [{ lineItems: [{ kind: 'misc', category: 'tuition', description: 'January', amountCents: 4853 }] }, 'student_needed'],
    [{ opaqueData: undefined }, 'member_required'],
  ] as const) assert.equal((await sell(desk, over as any)).body.error?.code, code, JSON.stringify(over));
  assert.equal(gateway.moneySent().length, 0);
  await pool.query(`update merchant_accounts set billing_paused = true where location_id = 'waunakee'`);
  assert.ok((await sell(desk)).body.error, 'a school whose card charges are paused takes none');
  assert.equal(gateway.moneySent().length, 0);
});

test('a decline says why in plain words, saves no payment, and does not touch the next try', async () => {
  gateway.answer = 'decline';
  const no = await sell(desk);
  assert.deepEqual([no.status, no.body.error.message], [402, 'The bank did not approve Visa ending 1111. Nothing was charged. Try another card.']);
  assert.equal((await ledger()).length, 0);
  assert.equal(gateway.emails.length, 0);
  assert.equal((await pool.query('select 1 from billing_staff_tasks')).rowCount, 0, 'a walk-in who was declined is not a task');
  gateway.answer = 'approve';
  assert.equal((await sell(desk)).body.charged, true);
  assert.equal(declineWords('Visa ending 1111', 'card', { failureCode: '44' }), 'Visa ending 1111 was not charged. The security code is not right. Check it and try again.');
  assert.equal(declineWords('Visa ending 1111', 'card', { failureCode: '999', failureMessage: 'Something else.' }), 'Visa ending 1111 was not charged. Something else.');
});

test('a lost answer is never called a decline, and the same card is asked about before a second charge', async () => {
  gateway.answer = 'drop';
  const key = newKey();
  const lost = await sell(desk, { idempotencyKey: key });
  assert.deepEqual([lost.status, lost.body.error.code, lost.body.unconfirmed], [502, 'charge_unconfirmed', true]);
  assert.match(lost.body.error.message, /Visa ending 1111/);
  gateway.answer = 'approve';
  assert.equal((await sell(desk, { idempotencyKey: key })).status, 502, 'the same sale asks what happened and charges nothing');
  assert.equal(gateway.moneySent().length, 1);
  // After a reload the page has a new sale number.
  const again = await sell(desk);
  assert.deepEqual([again.status, again.body.error.code, again.body.earlierInvoice], [409, 'earlier_charge_unclear', lost.body.invoiceNumber]);
  // The same card, saved on a family, is caught too. Another card or another total is not held up.
  const saved = await saveCard(FAMILY, 'waunakee', '01');
  assert.equal((await ask(desk, 'POST', '/v1/pos/charge', { ...walkInSale(), memberId: MEMBER, opaqueData: undefined, walkIn: undefined, card: undefined, paymentMethodId: saved })).body.error.code, 'earlier_charge_unclear');
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await sell(desk, { card: { brand: 'Visa', last4: '4242' } })).status, 200);
  assert.equal((await sell(desk, { checkedInvoice: lost.body.invoiceNumber })).status, 200, 'somebody looked it up');
});

const SHIRT_ID = '00000000-0000-4000-8000-00000000aa01';
/** What the register does: note the sale, take the money, and, when its answer came, finish the sale. */
async function register(over: Record<string, unknown> = {}, how: { finish?: boolean; who?: string } = {}) {
  const key = String(over.idempotencyKey ?? newKey());
  const walkIn = over.walkIn as { name: string } | undefined;
  const stock = (action: string) => ask(how.who || desk, 'POST', '/v1/pro-shop/sales/stock', {
    action, saleKey: key, locationId: 'waunakee', buyerName: walkIn?.name || 'Kim Sample', method: 'card', lines: [{ itemId: SHIRT_ID, name: 'Team Shirt', variant: 'M', qty: 1 }],
  });
  assert.equal((await stock('start')).status, 200);
  const res = await sell(how.who || desk, { ...over, idempotencyKey: key });
  if (res.body.charged && how.finish !== false) assert.equal((await stock('finish')).status, 200);
  return { ...res, key };
}
const student = { memberId: MEMBER, opaqueData: undefined, walkIn: undefined, card: undefined };

test('a charge that went through and whose answer was lost is asked about, for a new card and a saved one', async () => {
  const lost = await register({}, { finish: false });
  assert.equal(lost.body.charged, true);
  // The page was loaded again: a new sale number, and nothing on it remembers the first one.
  const again = await register();
  assert.deepEqual([again.status, again.body.error.code, again.body.charged, again.body.earlierInvoice], [409, 'earlier_charge_unclear', false, lost.body.invoiceNumber]);
  assert.match(again.body.error.message, /^This card was already charged \$48\.53 at \d{1,2}:\d{2} [AP]M for Team Shirt, Water Bottle\. Is this a second sale\? Nothing was charged this time\.$/);
  assert.deepEqual(again.body.earlierPaid, { saleKey: lost.key, hasStock: true });
  assert.equal(gateway.moneySent().length, 1);
  assert.equal((await register({ card: { brand: 'Visa', last4: '4242' } })).status, 200, 'another card is another sale');
  assert.equal((await register({ checkedInvoice: lost.body.invoiceNumber })).status, 200, 'staff said it is a second sale');
  // The first one is still not finished, so the next is asked about too. Finishing it ends that.
  assert.equal((await register()).status, 409);
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'finish', saleKey: lost.key })).body.done, true);
  assert.equal((await register()).status, 200, 'sales that were finished are never asked about');
  assert.equal(gateway.moneySent().length, 4);

  const paymentMethodId = await saveCard(FAMILY, 'waunakee', '02');
  const sibling = String((await pool.query(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Sib', 'Sample', 'active') returning id`, [FAMILY])).rows[0].id);
  const first = await register({ ...student, paymentMethodId }, { finish: false });
  assert.equal(first.body.charged, true, JSON.stringify(first.body));
  const second = await register({ ...student, paymentMethodId });
  assert.deepEqual([second.status, second.body.earlierInvoice, second.body.earlierPaid.saleKey], [409, first.body.invoiceNumber, first.key]);
  assert.equal((await register({ ...student, paymentMethodId, memberId: sibling })).status, 200, 'the same card for another student is another sale');
  assert.equal((await sell(desk, { ...student, paymentMethodId, locationId: 'waunakee', lineItems: [bottle], expectedTotalCents: 1688 })).status, 200, 'another total is another sale');
  await pool.query('delete from members where id = $1', [sibling]).catch(() => undefined);
});

test('a charged sale that was taken off the list is still asked about', async () => {
  const lost = await register({}, { finish: false });
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'drop', saleKey: lost.key })).body.dropped, true);
  const again = await register();
  assert.deepEqual([again.status, again.body.earlierPaid], [409, { saleKey: lost.key, hasStock: false }], 'nothing is left to finish');
  assert.equal(gateway.moneySent().length, 1);
});

test('a charge with no shop items is asked about for ten minutes', async () => {
  const other = { lineItems: [{ kind: 'misc', category: 'events', description: 'Replacement card', amountCents: 1500 }], expectedTotalCents: 1500 };
  const first = await sell(desk, other);
  assert.equal(first.body.charged, true, JSON.stringify(first.body));
  const again = await sell(desk, other);
  assert.equal(again.status, 409);
  assert.match(again.body.error.message, /already charged \$15\.00 at .* for Replacement card\. Is this a second sale\?/);
  assert.equal(again.body.earlierPaid.hasStock, false);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '11 minutes'`);
  assert.equal((await sell(desk, other)).status, 200);
  assert.equal(gateway.moneySent().length, 2);
});

test('money that already went back is not called a charge', async () => {
  await register({}, { finish: false });
  await allowRefunds();
  const [row] = await ledger();
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${row.payment_ref}/refund`, { idempotencyKey: newKey(), amountCents: 4853, reason: 'Rang it up wrong', confirm: true })).status, 201);
  assert.equal((await register()).status, 200);
});

test('the desk can ask what became of a sale, and asking never charges', async () => {
  const state = async (key: string, who = desk) => { const res = await ask(who, 'GET', '/v1/pos/charge?saleKey=' + encodeURIComponent(key)); return res.body.state || res.status; };
  const never = newKey();
  assert.equal(await state(never), 'none');
  const ok = await register({}, { finish: false });
  assert.equal(await state(ok.key), 'paid');
  assert.equal(await state(ok.key, veronaDesk), 404);
  gateway.answer = 'drop';
  const unclear = await sell(desk, { card: { brand: 'Visa', last4: '4242' }, idempotencyKey: 'pos-state-unclear-1' });
  assert.equal(unclear.status, 502);
  assert.equal(await state('pos-state-unclear-1'), 'unclear');
  gateway.answer = 'decline';
  await sell(desk, { card: { brand: 'Visa', last4: '4343' }, idempotencyKey: 'pos-state-declined-1' });
  assert.equal(await state('pos-state-declined-1'), 'declined');
  const cash = await ask(owner, 'POST', '/v1/pos/manual-payment', { register: true, saleKey: 'pos-state-cash-1', locationId: 'waunakee', method: 'cash', paidOn: TODAY, lineItems: [shirt], expectedTotalCents: 3165 });
  assert.equal(cash.status, 201, JSON.stringify(cash.body));
  assert.equal(await state('pos-state-cash-1'), 'paid');
  assert.equal(await state('x'), 400);
  assert.equal(await state(ok.key, parent), 403);
  assert.equal(gateway.moneySent().length, 3);
});

test('a paid sale nobody finished is listed right away, with what was charged', async () => {
  const sale = await register({ walkIn: { name: 'Reload Rae' } }, { finish: false });
  const mine = async () => (await ask(desk, 'GET', '/v1/pro-shop/sales/unfinished')).body.sales.filter((row: any) => row.saleKey === sale.key);
  assert.deepEqual(await mine(), [], 'this second a desk may still be finishing it');
  await pool.query(`update billing_gateway_claims set updated_at = now() - interval '6 seconds'`);
  const [row] = await mine();
  assert.deepEqual([row.buyerName, row.paid, row.totalCents], ['Reload Rae', true, 4853]);
});

test('a walk-in who gave an email gets the refund email, and the morning job finds them too', async () => {
  await sell(desk, { walkIn: { name: 'Dee Cline', email: 'dee@example.test' } });
  await allowRefunds();
  const refund = async () => ask(owner, 'POST', `/v1/billing/payments/${(await ledger())[0].payment_ref}/refund`, { idempotencyKey: newKey(), amountCents: 100, reason: 'Wrong size', confirm: true });
  for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully';
  const back = await refund();
  assert.deepEqual([back.status, back.body.receipt], [201, 'sent'], JSON.stringify(back.body));
  assert.deepEqual(gateway.emails.map(mail => String(mail.to)), ['dee@example.test', 'dee@example.test']);
  assert.match(JSON.stringify(gateway.emails[1]), /\$1\.00/);

  // The page closed before either receipt went out.
  await clearMoney();
  await allowRefunds();
  const { sendLateSaleReceipts } = await import('../src/sale-receipt.ts');
  const { followUpDepsFromEnv } = await import('../src/payment-followup.ts');
  await sell(desk, { walkIn: { name: 'Late Lou', email: 'lou@example.test' } });
  for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully';
  assert.equal((await refund()).status, 201);
  gateway.emails.length = 0;
  gateway.mailKeys.length = 0;
  await pool.query('delete from transactional_messages');
  await pool.query(`update manual_payments set receipt_status = null, recorded_at = now() - interval '1 hour'`);
  await pool.query(`update billing_gateway_claims set created_at = now() - interval '1 hour'`);
  assert.deepEqual(await sendLateSaleReceipts(pool as any, followUpDepsFromEnv(ENV as any, pool as any)), { found: 2, sent: 2 });
  assert.deepEqual(gateway.emails.map(mail => String(mail.to)), ['lou@example.test', 'lou@example.test']);
  assert.equal((await pool.query('select 1 from billing_staff_tasks')).rowCount, 0);
});

test('Transactions and the Sales tab name a walk-in, on the payment and on what went back', async () => {
  await sell(desk, { walkIn: { name: 'Race (Kim) Sample', email: 'race@example.test' } });
  await allowRefunds();
  for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully';
  const ref = (await ledger())[0].payment_ref;
  assert.equal((await ask(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { idempotencyKey: newKey(), amountCents: 100, reason: 'Wrong size', confirm: true })).status, 201);
  const read = async (more = '') => (await ask(owner, 'GET', `/v1/billing/transactions?from=${TODAY}&to=${TODAY}${more}`)).body.transactions.map((row: any) => [row.type, row.memberName, row.memberId]);
  const both = [['refund', 'Race (Kim) Sample (walk-in)', null], ['payment', 'Race (Kim) Sample (walk-in)', null]];
  assert.deepEqual((await read()).sort(), both.sort());
  assert.deepEqual((await read('&q=Race')).sort(), both, 'a search for the name finds both');
  assert.match((await ask(owner, 'GET', `/v1/billing/transactions?from=${TODAY}&to=${TODAY}&format=csv`)).text!, /Race \(Kim\) Sample \(walk-in\)/);
  const sales = (await ask(owner, 'GET', `/v1/pro-shop/sales?from=${TODAY}&to=${TODAY}`)).body.sales;
  assert.equal(sales[0].buyerName, 'Race (Kim) Sample');
  assert.equal((await ask(owner, 'GET', `/v1/pro-shop/sales/${ref}`)).body.sale.buyerName, 'Race (Kim) Sample');
});

test('the name in a note is read the same way here and in the database', async () => {
  for (const note of ['Walk-in: Kim Sample (kim@example.test). Promo TEN10', 'Walk-in: Kim Sample. Promo TEN10', 'Walk-in: Kim (Mom) Sample', 'Walk-in: Kim (Mom) Sample (k@example.test)', 'Walk-in: K', 'Promo TEN10', '']) {
    assert.equal((await pool.query(`select ${walkInNameSql('$1::text')} as name`, [note])).rows[0].name, walkInFromNote(note)?.name ?? null, note);
  }
});

test('a card number typed or swiped into a name, an item, or a note is refused, and no row holds it', async () => {
  const sale = (over: Record<string, unknown>) => ({
    action: 'start', saleKey: newKey(), locationId: 'waunakee', buyerName: 'Kim Sample', method: 'card',
    lines: [{ itemId: '00000000-0000-4000-8000-00000000aa01', name: 'Team Shirt', variant: 'M', qty: 1 }], ...over,
  });
  const NUMBER = DIGITS.replace(/\d{4}(?=\d)/g, '$& ');
  const SWIPE = `%B${DIGITS}^SAMPLE/KIM^29121010000000000000?`;
  const line = { itemId: '00000000-0000-4000-8000-00000000aa01', name: 'Team Shirt', variant: 'M', qty: 1 };
  const order = { locationId: 'waunakee', buyerName: 'Kim Sample', itemName: 'Team Shirt', kind: 'special' };
  for (const [path, body] of [
    ['/v1/pro-shop/sales/stock', sale({ buyerName: `Kim ${NUMBER} 12/29` })], ['/v1/pro-shop/sales/stock', sale({ buyerName: SWIPE })],
    ['/v1/pro-shop/sales/stock', sale({ lines: [{ ...line, name: `Shirt ${NUMBER}` }] })], ['/v1/pro-shop/sales/stock', sale({ action: 'finish', buyerName: `Kim ${NUMBER}` })],
    ['/v1/pro-shop/desk', { ...order, buyerName: `Kim ${NUMBER}` }], ['/v1/pro-shop/desk', { ...order, note: SWIPE }],
    ['/v1/pos/charge', { memberId: MEMBER, locationId: 'waunakee', paymentMethodId: 'x', lineItems: [{ ...shirt, description: `Shirt, ${NUMBER}` }] }],
    ['/v1/pos/manual-payment', { method: 'cash', locationId: 'waunakee', note: `card ${NUMBER}`, lineItems: [shirt] }],
  ] as const) {
    const res = await ask(owner, 'POST', path, body);
    assert.deepEqual([res.status, res.body.error?.code], [400, 'card_not_allowed'], JSON.stringify(body));
    assert.doesNotMatch(res.body.error.message, /4111/);
  }
  for (const table of ['pro_shop_sale_stock', 'pro_shop_desk_lines', 'manual_payments', 'billing_gateway_claims']) {
    assert.equal((await pool.query(`select 1 from ${table} t where t::text ~ '4111' limit 1`)).rowCount, 0, table);
  }
  assert.equal((await ask(desk, 'POST', '/v1/pro-shop/sales/stock', sale({ buyerName: 'Kim Sample 608-555-0100' }))).status, 200);
});

test('a walk-in whose charge or refund has no answer is named on Charges to check', async () => {
  const listed = async () => {
    await pool.query(`update billing_gateway_claims set updated_at = now() - interval '10 minutes'`);
    return (await ask(owner, 'GET', '/v1/billing/charges-to-check')).body.charges.map((row: any) => [row.kind, row.memberId, row.memberName, row.walkIn]);
  };
  gateway.answer = 'drop';
  await sell(desk, { walkIn: { name: 'Lost Larry', email: 'larry@example.test' } });
  assert.deepEqual(await listed(), [['unclear', null, 'Lost Larry', { email: 'larry@example.test' }]]);
  await clearMoney();
  gateway.answer = 'approve';
  await sell(desk, { walkIn: { name: 'Kim (Mom) Sample', email: '' } });
  await allowRefunds();
  for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully';
  gateway.answer = 'drop';
  const lost = await ask(owner, 'POST', `/v1/billing/payments/${(await ledger())[0].payment_ref}/refund`, { idempotencyKey: newKey(), amountCents: 100, reason: 'Wrong size', confirm: true });
  assert.equal(lost.status, 502, JSON.stringify(lost.body));
  assert.deepEqual(await listed(), [['refund', null, 'Kim (Mom) Sample', { email: null }]]);
  assert.deepEqual(walkInFromNote('Walk-in: Kim Sample (kim@example.test). Promo TEN10'), { name: 'Kim Sample', email: 'kim@example.test' });
  assert.deepEqual(walkInFromNote('Walk-in: Kim Sample. Promo TEN10'), { name: 'Kim Sample', email: null });
  assert.equal(walkInFromNote('Promo TEN10'), null);
});

test('a receipt goes to the email that was typed, once, and to nobody when it was left blank', async () => {
  const key = newKey();
  const res = await sell(desk, { idempotencyKey: key, walkIn: { name: 'Kim Sample', email: 'kim@example.test' } });
  assert.equal(res.body.receiptEmail, 'sent', JSON.stringify(res.body));
  await sell(desk, { idempotencyKey: key, walkIn: { name: 'Kim Sample', email: 'kim@example.test' } });
  assert.deepEqual(gateway.emails.map(mail => String(mail.to)), ['kim@example.test']);
  assert.equal((await ledger())[0].note, 'Walk-in: Kim Sample (kim@example.test)');
});

test('a student pays with a new card: the payment is theirs, and the charge keeps no card', async () => {
  const res = await sell(desk, { memberId: MEMBER, walkIn: undefined });
  assert.equal(res.body.charged, true, JSON.stringify(res.body));
  const rows = await ledger();
  assert.deepEqual([rows[0].member_id, rows[0].family_id, rows[0].note], [MEMBER, FAMILY, null]);
  assert.equal((await pool.query('select 1 from payment_profiles')).rowCount, 0);
});

test('the sale is in Transactions, in collected revenue, in the sales tax report, and can be refunded', async () => {
  await sell(desk);
  const book = async (more = '') => (await ask(owner, 'GET', `/v1/billing/transactions?from=${TODAY}&to=${TODAY}${more}`)).body;
  const { totals, transactions } = await book();
  assert.deepEqual(totals, { paidCents: 4853, returnedCents: 0, netCents: 4853 });
  assert.deepEqual([transactions.length, transactions[0].type, transactions[0].amountCents, transactions[0].method, transactions[0].note], [1, 'payment', 4853, 'Visa ending 1111', 'Walk-in: Kim Sample']);
  assert.equal((await book('&q=Kim')).transactions.length, 1, 'found by the name that was typed');
  const { collected, salesTax, cardFees } = (await ask(owner, 'GET', `/v1/financials/summary?scope=all&period=month&asOf=${TODAY}`)).body.tiles;
  assert.deepEqual([collected.cents, salesTax.cents, cardFees.cents], [4600, 253, 0]);
  const tax = (await ask(owner, 'GET', `/v1/accounting/sales-tax-report?from=${TODAY}&to=${TODAY}`)).body.totals;
  assert.deepEqual([tax.taxableSalesCents, tax.taxCollectedCents], [4600, 253]);
  await allowRefunds();
  const ref = (await ledger())[0].payment_ref;
  const back = await ask(owner, 'POST', `/v1/billing/payments/${ref}/refund`, { idempotencyKey: newKey(), amountCents: 4853, reason: 'First sale test', confirm: true });
  assert.equal(back.status, 201, JSON.stringify(back.body));
  assert.equal(back.body.remainingCents, 0);
  assert.equal((await pool.query('select sum(total_cents)::int as left from manual_payments')).rows[0].left, 0);
});
