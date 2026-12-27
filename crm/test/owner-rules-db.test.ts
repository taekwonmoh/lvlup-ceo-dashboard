/**
 * Two rules about who a person is, over the real routes and database. Only an owner
 * records cash or a paper check. Only a manager or an owner cancels a class or closes a
 * day. Every refused call must leave the tables as they were. Invented people only.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { actorFromStaffRow, presetAccess } from '../src/staff-access.ts';
import { canCancelClass, canTakeCash } from '../src/owner-rules.ts';
import { firebaseActor } from '../src/firebase-identity.ts';
import { FAMILY, MEMBER, TODAY, call, clearMoney, closeDesk, coach, desk, login, manager, openDesk, owner, plainLead, pool, saveCard } from './money-desk.ts';

const everything = Object.fromEntries(Object.keys(presetAccess('owner')).map(key => [key, true]));
/** Every switch on does not make somebody an owner. */
const allSwitches = login({ email: 'busy@example.test', canFinance: true, platformRole: 'school_lead', access: everything });
/** An owner login limited to one school is a manager there. */
const oneSchoolOwner = login({ email: 'one@example.test', canFinance: true, platformRole: 'school_lead', access: everything });
const ops = login({ email: 'ops@example.test', canFinance: true, platformRole: 'ops', access: everything });
const NOT_OWNERS = { manager, plainLead, desk, coach, allSwitches, oneSchoolOwner, ops };

const day = (n: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
const count = async (table: string) => Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n);
async function answer(who: string, method: string, path: string, body?: unknown, env: Record<string, string> = {}) {
  try {
    const res = await call(who, method, path, body, { env });
    return { status: res.status, body: res.body, code: res.body?.error?.code as string | undefined, message: String(res.body?.error?.message || '') };
  } catch (err: any) {
    if (!err.status) throw err;
    return { status: err.status as number, body: null as any, code: err.code as string, message: String(err.message) };
  }
}
const cash = (over: Record<string, unknown> = {}) => ({
  method: 'cash', paidOn: TODAY, memberId: MEMBER, lineItems: [{ category: 'tuition', amountCents: 5000, description: 'Tuition' }], ...over,
});

before(() => openDesk('crm_owner_rules'));
beforeEach(async () => {
  await clearMoney();
  for (const table of ['pro_shop_returns', 'pro_shop_sale_stock', 'installment_payments', 'installment_plans', 'declined_card_rescues', 'bookings', 'class_sessions', 'class_closures', 'class_templates']) await pool.query(`delete from ${table}`);
});
after(closeDesk);

test('who counts as an owner for cash, and as a lead for classes', () => {
  const row = (firebase_role: string, access_preset: string | null, schools: string[] = []) =>
    actorFromStaffRow({ email: 'x@example.test', firebase_role, dash_role: null, can_finance: true, active: true, access_preset, schools } as any, 0)!;
  const claim = (crm: Record<string, unknown>) => firebaseActor({ email: 'x@example.test', exp: 9999999999, claims: { crm } } as any);
  const table: Array<[string, any, boolean, boolean]> = [
    ['owner, every school', row('admin', 'owner'), true, true],
    ['staff login with the owner preset, every school', row('staff', 'owner'), true, true],
    ['owner preset limited to one school', row('admin', 'owner', ['waunakee']), false, true],
    ['admin login with the manager preset and no school list', row('admin', 'manager'), true, true],
    ['manager', row('staff', 'manager', ['waunakee']), false, true],
    ['instructor', row('staff', 'instructor', ['waunakee']), false, false],
    ['front desk', row('staff', 'front_desk', ['waunakee']), false, false],
    ['saved login with no role', row('staff', null, ['waunakee']), false, false],
    ['staff claim with no role', claim({ role: 'staff', locationIds: ['waunakee'] }), false, false],
    ['staff claim marked school lead', claim({ role: 'staff', platformRole: 'school_lead', locationIds: ['waunakee'] }), false, true],
    ['ops claim', claim({ role: 'staff', platformRole: 'ops', locationIds: ['waunakee'] }), false, false],
    ['admin claim', claim({ role: 'admin' }), true, true],
  ];
  assert.deepEqual(table.map(([name, who]) => [name, canTakeCash(who), canCancelClass(who)]), table.map(([name, , money, cancel]) => [name, money, cancel]));
});

test('only an owner records cash or a check: tuition, a walk-in, an event, a sale, and a check number', async () => {
  const bodies = [
    cash(), cash({ method: 'check', checkNumber: '101' }), cash({ memberId: undefined, locationId: 'waunakee' }),
    cash({ lineItems: [{ category: 'camp', amountCents: 5000, description: 'Camp' }] }),
    cash({ register: true, saleKey: 'sale-key-000001', expectedTotalCents: 5000 }),
  ];
  for (const [name, who] of Object.entries(NOT_OWNERS)) {
    for (const body of bodies) {
      const res = await answer(who, 'POST', '/v1/pos/manual-payment', body);
      assert.equal(res.status, 403, name + ' ' + JSON.stringify(res));
    }
  }
  const said = await answer(manager, 'POST', '/v1/pos/manual-payment', cash());
  assert.deepEqual([said.code, said.message], ['owner_only_cash', 'Only an owner can record cash or a paper check. Nothing was recorded.']);
  assert.equal(await count('manual_payments'), 0);
  assert.equal((await answer(owner, 'POST', '/v1/pos/manual-payment', cash())).body.persisted, true);
  assert.equal((await answer(owner, 'POST', '/v1/pos/manual-payment', cash({ method: 'check', checkNumber: '101', lineItems: [{ category: 'tuition', amountCents: 6000, description: 'Tuition' }] }))).body.persisted, true);
  assert.equal(await count('manual_payments'), 2);
});

test('a refused cash sale is refused before it is saved, and card and no-charge sales are not', async () => {
  const sale = (method: string, key: string, action = 'start') => ({ action, saleKey: key, locationId: 'waunakee', buyerName: 'Guest', method, lines: [] });
  const item = (await pool.query(`insert into pro_shop_items (sku, name, description, brand, category, price_cents, fulfillment_modes) values ('hair-bow-t', 'Hair Bow', 'Sample', 'lvlup', 'Gear', 2000, array['studio_pickup']) returning id`)).rows[0].id;
  const lines = [{ itemId: item, name: 'Hair Bow', qty: 1 }];
  for (const method of ['cash', 'check']) {
    for (const action of ['start', 'finish']) {
      const res = await answer(manager, 'POST', '/v1/pro-shop/sales/stock', { ...sale(method, 'sale-key-' + method + action, action), lines });
      assert.equal(res.code, 'owner_only_cash', JSON.stringify(res));
    }
  }
  assert.equal(await count('pro_shop_sale_stock'), 0);
  for (const method of ['card', 'none']) assert.equal((await answer(manager, 'POST', '/v1/pro-shop/sales/stock', { ...sale(method, 'sale-key-' + method), lines })).status, 200);
  assert.equal((await answer(owner, 'POST', '/v1/pro-shop/sales/stock', { ...sale('cash', 'sale-key-cash1'), lines })).status, 200);
});

test('only an owner gives back cash or a check, and everyone still sees the payment', async () => {
  await answer(owner, 'POST', '/v1/pos/manual-payment', cash());
  const list = await answer(manager, 'GET', '/v1/billing/transactions');
  const row = list.body.transactions[0];
  assert.deepEqual([row.canRefund, /^cash/i.test(row.method)], [false, true]);
  assert.equal((await answer(owner, 'GET', '/v1/billing/transactions')).body.transactions[0].canRefund, true);
  const back = { amountCents: 5000, reason: 'Paid twice', idempotencyKey: 'refund-key-0000000000001', confirm: true };
  const path = `/v1/billing/payments/${row.paymentRef}/refund`;
  assert.equal((await answer(manager, 'POST', path, back)).code, 'owner_only_cash');
  assert.equal(await count('manual_payments'), 1);
  const done = await answer(owner, 'POST', path, back);
  assert.equal(done.status, 201, JSON.stringify(done));
});

test('only an owner marks a plan payment paid by hand, or undoes it', async () => {
  const plan = (await pool.query(`insert into installment_plans (member_id, total_cents, status) values ($1, 5000, 'scheduled') returning id`, [MEMBER])).rows[0].id;
  const payment = (await pool.query(`insert into installment_payments (plan_id, seq, due_date, amount_cents, status) values ($1, 1, $2::date, 5000, 'scheduled') returning id`, [plan, TODAY])).rows[0].id;
  const path = `/v1/installment-plans/payments/${payment}`;
  const state = async () => (await pool.query(`select status from installment_payments where id = $1`, [payment])).rows[0].status;
  assert.equal((await answer(manager, 'POST', path + '/close', { outcome: 'paid' })).code, 'owner_only_cash');
  assert.equal(await state(), 'scheduled');
  assert.equal((await answer(owner, 'POST', path + '/close', { outcome: 'paid' })).status, 200);
  assert.equal((await answer(manager, 'POST', path + '/reopen')).code, 'owner_only_cash');
  assert.equal(await state(), 'paid');
  assert.equal((await answer(owner, 'POST', path + '/reopen')).status, 200);
  assert.equal(await state(), 'scheduled');
});

test('a login learns what it may do from /v1/staff/me', async () => {
  const may = async (who: string) => { const me = (await answer(who, 'GET', '/v1/staff/me')).body; return [me.canTakeCash, me.canCancelClass, me.moneySchools]; };
  assert.deepEqual(await may(owner), [true, true, null]);
  assert.deepEqual(await may(manager), [false, true, null]);
  for (const who of [desk, coach, ops]) assert.deepEqual(await may(who), [false, false, null]);
});

test('a card still works for the front desk', async () => {
  const card = await saveCard(FAMILY, 'waunakee', '1');
  const res = await answer(desk, 'POST', '/v1/pos/charge', {
    memberId: MEMBER, locationId: 'waunakee', paymentMethodId: card, category: 'retail', amountCents: 2000, description: 'Hair Bow', idempotencyKey: 'card-key-000001',
  });
  assert.notEqual(res.code, 'owner_only_cash');
});

const SCHEDULE = { SCHEDULE_BUILDER_ENABLED: '1', BOOKING_ENABLED: '1' };
const CLASS = {
  locationId: 'waunakee', program: 'taekwondo', title: 'Kids', weekdays: [0, 1, 2, 3, 4, 5, 6], startLocal: '17:00', durationMin: 45,
  capacity: 20, waitlistCapacity: 4, instructors: ['Casey Coach'], startsOn: TODAY,
};
async function makeClass() {
  const made = await answer(owner, 'POST', '/v1/schedule/templates', { ...CLASS, from: TODAY, through: day(10) }, SCHEDULE);
  assert.equal(made.status, 201, JSON.stringify(made));
  const session = (await pool.query(`select id from class_sessions where template_id = $1 and occurrence_on = $2::date`, [made.body.id, day(3)])).rows[0].id;
  return { template: made.body.id as string, session: session as string };
}

test('only a manager or an owner cancels a class, closes a day, or puts either back', async () => {
  const { session } = await makeClass();
  const canceled = async () => Number((await pool.query(`select count(*)::int as n from class_sessions where status = 'cancelled'`)).rows[0].n);
  const one = `/v1/schedule/sessions/${session}`;
  const closeIt = { locationId: 'waunakee', on: day(3), reason: 'Weather' };
  for (const [name, who] of Object.entries({ desk, coach, ops })) {
    for (const [path, body] of [[one + '/cancel', { reason: 'Weather' }], [one + '/restore', {}], ['/v1/schedule/close-day', closeIt], ['/v1/schedule/open-day', closeIt]] as const) {
      const res = await answer(who, 'POST', path, body, SCHEDULE);
      assert.deepEqual([res.status, res.code], [403, 'lead_only'], name + ' ' + path + ' ' + JSON.stringify(res));
    }
  }
  assert.equal(await canceled(), 0);
  assert.equal(await count('class_closures'), 0);
  for (const who of [manager, plainLead, owner]) {
    assert.equal((await answer(who, 'POST', one + '/cancel', { reason: 'Weather' }, SCHEDULE)).status, 200);
    assert.equal(await canceled(), 1);
    assert.equal((await answer(who, 'POST', one + '/restore', {}, SCHEDULE)).status, 200);
    assert.equal((await answer(who, 'POST', '/v1/schedule/close-day', closeIt, SCHEDULE)).status, 200);
    assert.equal(await canceled(), 1);
    assert.equal((await answer(who, 'POST', '/v1/schedule/open-day', closeIt, SCHEDULE)).status, 200);
    assert.equal(await canceled(), 0);
  }
  const away = login({ platformRole: 'school_lead', locationIds: ['verona'] });
  assert.notEqual((await answer(away, 'POST', '/v1/schedule/close-day', closeIt, SCHEDULE)).status, 200, 'a manager of another school cannot');
});

test('ending a weekly class, or bringing one back, takes a manager with or without the calendar', async () => {
  const { template } = await makeClass();
  const live = async () => Number((await pool.query(`select count(*)::int as n from class_sessions where status = 'scheduled'`)).rows[0].n);
  const saved = async () => (await pool.query(`select weekdays, starts_on::text, ends_on::text, active, location_id, week_of_month, title from class_templates where id = $1`, [template])).rows[0];
  const both = { ...CLASS, applyTo: 'future', from: day(1) };
  const edit = (who: string, body: Record<string, unknown>) => answer(who, 'PATCH', `/v1/schedule/templates/${template}`, body, SCHEDULE);
  const lower = { desk: login({ email: 'desk@example.test', platformRole: 'front_desk', locationIds: ['waunakee', 'verona'] }), coach, ops };
  const was = await saved();
  const on = await live();
  for (const [name, who] of Object.entries(lower)) {
    for (const drop of [{ active: false }, { weekdays: [1, 2, 3] }, { endsOn: day(2) }, { endsOn: day(90) }, { startsOn: day(5) }, { weekOfMonth: 1 }]) {
      for (const base of [CLASS, both]) {
        const res = await edit(who, { ...base, ...drop });
        assert.deepEqual([res.status, res.code], [403, 'lead_only'], name + ' ' + JSON.stringify(drop));
        assert.match(res.message, /takes classes off the calendar/);
      }
    }
  }
  assert.equal((await edit(lower.desk, { ...CLASS, locationId: 'verona' })).code, 'lead_only', 'moving it to another school ends it here');
  assert.deepEqual([await saved(), await live()], [was, on], 'nothing was saved');
  for (const who of Object.values(lower)) {
    for (const base of [CLASS, both]) assert.equal((await edit(who, { ...base, title: 'Kids class', capacity: 25 })).status, 200, 'an ordinary edit still works');
  }

  // A manager ends it: by the last day, by a weekday, and by turning it off. Nobody else brings it back.
  for (const end of [{ endsOn: day(2) }, { weekdays: [new Date(day(1) + 'T12:00:00Z').getUTCDay()] }, { active: false }]) {
    assert.equal((await edit(manager, { ...both, ...end })).status, 200);
    const left = await live();
    assert.ok(left < on, JSON.stringify(end));
    for (const [name, who] of Object.entries(lower)) {
      for (const base of [CLASS, both]) {
        const res = await edit(who, base);
        assert.deepEqual([res.status, res.code], [403, 'lead_only'], name + ' ' + JSON.stringify(end));
        assert.match(res.message, /puts back classes/);
      }
      // Fixing the name of a class that is ending leaves it ending.
      assert.equal((await edit(who, { ...both, ...end, title: 'Kids class' })).status, 200, name);
    }
    assert.equal(await live(), left);
    assert.equal((await edit(manager, both)).status, 200);
    assert.equal(await live(), on, 'a manager brings it back');
  }
});

test('editing a class is not a way around it', async () => {
  const { template } = await makeClass();
  const live = async () => Number((await pool.query(`select count(*)::int as n from class_sessions where status = 'scheduled'`)).rows[0].n);
  const was = await live();
  const edit = (who: string, body: Record<string, unknown>) => answer(who, 'PATCH', `/v1/schedule/templates/${template}`, { ...CLASS, applyTo: 'future', from: day(1), ...body }, SCHEDULE);
  for (const who of [desk, coach]) {
    for (const body of [{ weekdays: [1] }, { endsOn: day(2) }, { active: false }]) {
      const res = await edit(who, body);
      assert.notEqual(res.status, 200, JSON.stringify([body, res]));
    }
  }
  assert.equal(await live(), was);
  assert.equal((await edit(desk, { title: 'Kids class' })).status, 200, 'a change that takes no class away still works');
  assert.equal(await live(), was);
  assert.equal((await edit(manager, { endsOn: day(2) })).status, 200);
  assert.ok(await live() < was);
});
