/**
 * Money per school, over the real routes and database. Somebody who works at Waunakee and
 * Verona, with payments on at Waunakee only, never gets a Verona amount: not in a list, a
 * total, a search, an export, a profile, or a message. Invented people only. The Verona
 * amounts are numbers that appear nowhere else, so any leak shows up as text.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { enforceRegistration } from '../src/registration-eligibility.ts';
import { actorForRoute, isMoneyPath, MONEY_HEADS, OPEN_HEADS } from '../src/money-schools.ts';
import { actorFromStaffRow, MONEY_KEYS } from '../src/staff-access.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { VIEW_READS } from '../src/view-as.ts';
import { call as rawCall, closeDesk, ENV, FAMILY, login, MEMBER, openDesk, owner, paidByCard, pool, TODAY, VERONA_FAMILY, VERONA_MEMBER } from './money-desk.ts';

const everything = Object.fromEntries(['revenue', 'billing', 'payroll', 'reports', 'pos', 'events', 'messaging', 'settings'].map(key => [key, true]));
const both = { email: 'two@example.test', canFinance: true, platformRole: 'school_lead', locationIds: ['waunakee', 'verona'], access: everything };
const limited = login({ ...both, moneySchools: ['waunakee'] });
const full = login(both);
const MONTH = TODAY.slice(0, 7);
/** The shapes a Verona amount can take: cents and dollars, for the price, a payment, and a refund. */
const LEAK = /76543|765\.43|65,?437|654\.37|54321|543\.21/;
/** The price on the website. Everybody may see that one. */
const LIST_PRICE = 23400;
let membership = '';
let veronaClass = '';

async function answer(who: string, method: string, path: string, body?: unknown) {
  try {
    const res = await rawCall(who, method, path, body, { env: { MEMBERSHIP_LIFECYCLE_ENABLED: '1', FAMILY_HOLDS_ENABLED: '1' } });
    return { status: res.status, body: res.body, text: JSON.stringify(res.body ?? '') + String(res.text ?? ''), code: res.body?.error?.code as string | undefined, message: String(res.body?.error?.message || '') };
  } catch (err: any) {
    if (!err.status) throw err;
    return { status: err.status as number, body: null as any, text: err.message as string, code: err.code as string, message: String(err.message) };
  }
}

before(async () => {
  await openDesk('crm_money_schools');
  for (const [family, member, school, cents] of [[FAMILY, MEMBER, 'waunakee', 15000], [VERONA_FAMILY, VERONA_MEMBER, 'verona', 76543]] as const) {
    const plan = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ($1, 'Standard', 'taekwondo', $2, 'monthly') returning id`, [school, LIST_PRICE])).rows[0].id;
    const row = (await pool.query(
      `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on)
       values ($1, $2, $3, 'past_due', 'lvlup', '2026-01-01', '2026-01-01', $4::date) returning id`, [family, school, plan, TODAY])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [row, member]);
    await pool.query(
      `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, amount_cents, billing_cadence, schedule_status, gymdesk_next_bill_on)
       values ($1, $2, $3, $4, 'monthly', 'active', $5::date)`, [school, 'gd-' + school, row, cents, TODAY]);
    if (school === 'verona') membership = String(row);
    await pool.query(
      `insert into declined_card_rescues (location_id, member_id, family_id, amount_cents, declined_on, status, invoice_number, link_nonce, link_expires_at) values ($1, $2, $3, $4, $5::date, 'open', $6, $6, now() + interval '9 days')`,
      [school, member, family, cents, TODAY, `test-nonce-000000000000-${school}`]);
  }
  await pool.query(`update members set status = 'past_due' where id = $1`, [VERONA_MEMBER]).catch(() => undefined);
  veronaClass = String((await pool.query(`insert into class_sessions (location_id, title, starts_at, ends_at, capacity) values ('verona', 'Tigers', now() + interval '1 hour', now() + interval '2 hours', 20) returning id`)).rows[0].id);
  await pool.query(`insert into bookings (session_id, member_id, kind, status) values ($1, $2, 'member', 'booked')`, [veronaClass, VERONA_MEMBER]);
  await paidByCard();
  await paidByCard({
    locationId: 'verona', merchantLocationId: 'verona', memberId: VERONA_MEMBER, familyId: VERONA_FAMILY,
    lines: [{ category: 'tuition', description: 'Tuition', amountCents: 65437 }],
  } as any);
  await pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, total_cents, status, kind, method_label)
     values ('verona', 'gd', $1, 'ref-1', $2::date, 54321, 54321, 'Paid', 'membership', 'Check')`, [VERONA_MEMBER, TODAY]);
  await pool.query(
    `insert into outbound_message_log (kind, channel, idempotency_key, location_id, member_id, status, preview, payload)
     values ('broadcast', 'email', 'staff-message:1', 'verona', $1, 'sent', 'Your payment of $765.43 did not go through.', '{"to":"other@example.test","subject":"Payment of $765.43","text":"Your payment of $765.43 did not go through."}')`,
    [VERONA_MEMBER]);
  await pool.query(
    `insert into inbound_messages (channel, from_address, location_id, body, subject, member_id, contact_name) values ('sms', '+16085550102', 'verona', 'Why was I charged $765.43?', 'About $765.43', $1, 'Avery Other')`,
    [VERONA_MEMBER]);
});
after(closeDesk);

/** Every page and export a staff login can read, with and without a school named. */
const READS = [
  '/v1/accounting/export-preview?month=' + MONTH, '/v1/accounting/sales-tax?month=' + MONTH, '/v1/accounting/export.csv?month=' + MONTH, '/v1/admin/billing', '/v1/admin/billing/attention', '/v1/admin/billing/preflight',
  '/v1/admin/billing/preview', '/v1/admin/billing/first-day', '/v1/admin/staff', '/v1/billing/card-rescue', '/v1/billing/charges-to-check', '/v1/billing/failed-payments', '/v1/billing/gymdesk-history',
  '/v1/billing/payment-tasks', '/v1/billing/transactions', '/v1/billing/transactions.csv', '/v1/billing/shadow', '/v1/card-update-links', '/v1/desk/leads', `/v1/desk/members/${VERONA_MEMBER}`, `/v1/desk/members/${MEMBER}`,
  '/v1/desk/today', '/v1/desk/vitals', `/v1/desk/view-as/${VERONA_MEMBER}`, '/v1/enroll/plans', '/v1/enroll/requests', `/v1/enroll/lead/${VERONA_MEMBER}`, `/v1/families/${VERONA_FAMILY}`, `/v1/families/${VERONA_FAMILY}/credits`,
  `/v1/families/${VERONA_FAMILY}/statements`, `/v1/families/${VERONA_FAMILY}/members`, '/v1/finance/snapshot', '/v1/financials/summary?period=month', '/v1/financials/summary?period=ytd', '/v1/giftcards', '/v1/growth/spend', '/v1/growth/summary',
  '/v1/holds', '/v1/home/summary', '/v1/hq/summary', '/v1/installment-plans', `/v1/installment-plans?memberId=${VERONA_MEMBER}`, '/v1/installment-plans/payments/due', '/v1/members', '/v1/members.csv', '/v1/members?q=Avery',
  '/v1/members?cardExpired=true', '/v1/members/search?q=Avery', '/v1/members/pipeline', `/v1/members/${VERONA_MEMBER}`, `/v1/members/${VERONA_MEMBER}/timeline`, `/v1/members/${VERONA_MEMBER}/history`, `/v1/members/${VERONA_MEMBER}/eligibility`,
  '/v1/memberships/offers', '/v1/memberships/sold', `/v1/memberships/@M/upcoming`, `/v1/memberships/@M`, `/v1/memberships/@M/lifecycle`, '/v1/messages/history', '/v1/messages/threads', '/v1/messages/conversations', '/v1/outbound/messages',
  '/v1/parallel/reconciliation', '/v1/parallel/qbo', '/v1/parties/bookings', `/v1/payment-methods?memberId=${VERONA_MEMBER}`, '/v1/payroll/run', '/v1/payroll/rates', '/v1/platform/overview', '/v1/pos/manual-payments',
  `/v1/pos/manual-payments?memberId=${VERONA_MEMBER}`, '/v1/pro-shop/orders', '/v1/pro-shop/sales', '/v1/pro-shop/sales/history', '/v1/pro-shop/sales/unfinished', '/v1/referrals', '/v1/reports/ar-aging', '/v1/reports/ar',
  '/v1/reports/income', '/v1/reports/income.csv', '/v1/reports/funnel', '/v1/reports/scheduled-tuition', '/v1/reports/members', '/v1/reports/memberships', '/v1/retention/report', '/v1/roster/alerts', '/v1/settings/waunakee', '/v1/settings/verona',
  '/v1/settings/verona/plans', '/v1/settings/verona/history', '/v1/staff/me', '/v1/studio/growth', '/v1/studio/overview', '/v1/studio/pulse', '/v1/studio/retention', '/v1/tax/report', '/v1/tuition-credits', `/v1/tuition-credits?memberId=${VERONA_MEMBER}`,
  '/v1/desk/members-list', '/v1/desk/members-list?school=verona', '/v1/desk/class-list/@S', '/v1/desk/class-list/@S?cards=1', '/v1/financials/summary?view=doing&range=month', '/v1/first-classes', '/v1/schedule/extend',
];

test('no page, list, search, total, or export shows an amount from the school where payments are off', async () => {
  const shown: string[] = [];
  const seenByFull: string[] = [];
  for (const read of READS) {
    const path = read.replace('@M', membership).replace('@S', veronaClass);
    for (const extra of ['', 'locationId=verona', 'location_id=verona', 'scope=verona', 'locationId=all', 'scope=all']) {
      const at = path + (extra ? (path.includes('?') ? '&' : '?') + extra : '');
      const mine = await answer(limited, 'GET', at);
      if (LEAK.test(mine.text)) shown.push(at + ' ' + mine.text.match(LEAK)![0]);
      if (LEAK.test((await answer(full, 'GET', at)).text)) seenByFull.push(at);
    }
  }
  assert.deepEqual(shown, []);
  // The same reads do show them to somebody with payments at both schools, so the search above looks in the right places.
  for (const path of ['/v1/billing/transactions', '/v1/financials/summary?period=month&scope=verona', '/v1/billing/card-rescue', '/v1/admin/billing/preview', `/v1/desk/members/${VERONA_MEMBER}`, '/v1/messages/history', '/v1/messages/conversations', '/v1/reports/income.csv']) {
    assert.ok(seenByFull.includes(path), path + ' shows nothing to anybody. Seen: ' + seenByFull.join(', '));
  }
});

test('a total over "all schools" is the total of the schools with payments, and nothing gives the rest away', async () => {
  const oneSchool = login({ ...both, locationIds: ['waunakee'] });
  const money = (value: unknown, out: string[] = [], at = ''): string[] => {
    if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) money(inner, out, at + '.' + key);
    else if (typeof value === 'number' && /cents|revenue|failed|pastdue|arm/i.test(at)) out.push(at + '=' + value);
    return out;
  };
  for (const path of ['/v1/financials/summary?period=month&scope=all', '/v1/financials/summary?period=ytd', '/v1/reports/income', '/v1/retention/report', '/v1/studio/growth', '/v1/billing/failed-payments', '/v1/growth/summary']) {
    const [mine, one] = [await answer(limited, 'GET', path), await answer(oneSchool, 'GET', path)];
    assert.equal(mine.status, one.status, path);
    assert.deepEqual(money(mine.body), money(one.body), path);
  }
  for (const path of ['/v1/desk/today', '/v1/desk/vitals', '/v1/hq/summary', '/v1/studio/pulse']) {
    const [mine, one, all] = [await answer(limited, 'GET', path), await answer(oneSchool, 'GET', path), await answer(full, 'GET', path)];
    assert.equal(mine.body.revenueCents, one.body.revenueCents, path);
    assert.equal(mine.body.failedPayments, one.body.failedPayments, path);
    if (path === '/v1/desk/today') assert.equal(all.body.revenueCents - mine.body.revenueCents, 65437 + 54321, 'the difference is what Verona took');
  }
});

test('asking for that school by name says why, and the other school still answers', async () => {
  for (const path of ['/v1/billing/transactions', '/v1/billing/failed-payments', '/v1/financials/summary?period=month']) {
    const join = path.includes('?') ? '&' : '?';
    const res = await answer(limited, 'GET', path + join + 'locationId=verona&scope=verona');
    assert.deepEqual([res.status, res.code], [403, 'no_money_here'], path);
    assert.equal(res.message, 'Payments at Verona are not on your login. Ask an owner if you need them.');
    assert.equal((await answer(limited, 'GET', path + join + 'locationId=waunakee&scope=waunakee')).status, 200, path);
  }
});

test('the person still sees the student there, without the money', async () => {
  const row = async (who: string) => (await answer(who, 'GET', '/v1/members')).body.members.find((one: any) => one.id === VERONA_MEMBER);
  assert.deepEqual([(await row(limited)).firstName, (await row(limited)).membershipStatus, (await row(limited)).amountCents], ['Avery', 'active', null]);
  assert.equal((await row(full)).membershipStatus, 'past_due');
  const profile = await answer(limited, 'GET', `/v1/desk/members/${VERONA_MEMBER}`);
  assert.equal(profile.status, 200);
  assert.doesNotMatch(profile.text, /past_due/);
  assert.match((await answer(limited, 'GET', `/v1/desk/members/${MEMBER}`)).text, /150|15000/);
});

test('the class list, the members list, and a profile follow the same rule', async () => {
  const listed = async (who: string) => (await answer(who, 'GET', '/v1/desk/members-list')).body.members.find((row: any) => row.id === VERONA_MEMBER);
  assert.deepEqual([(await listed(full)).priceCents, !!(await listed(limited)), (await listed(limited)).priceCents, (await listed(limited)).cardType], [76543, true, undefined, undefined]);
  const inClass = async (who: string) => (await answer(who, 'GET', `/v1/desk/class-list/${veronaClass}?cards=1`)).body.roster.find((row: any) => row.memberId === VERONA_MEMBER);
  assert.ok('cardProblem' in await inClass(full));
  assert.equal('cardProblem' in await inClass(limited), false);
  const top = async (who: string) => (await answer(who, 'GET', `/v1/desk/members/${VERONA_MEMBER}`)).body;
  assert.notEqual((await top(full)).top?.nextPayment, null);
  assert.equal((await top(limited)).top?.nextPayment ?? null, null);
  assert.doesNotMatch(JSON.stringify((await top(limited)).top ?? {}), /declin|card/i);
});

test('totals say which schools they cover', async () => {
  const mine = (await answer(limited, 'GET', '/v1/desk/today')).body;
  assert.deepEqual(mine.revenueSchools, ['waunakee']);
  assert.equal((await answer(full, 'GET', '/v1/desk/today')).body.revenueSchools, undefined);
  assert.deepEqual((await answer(limited, 'GET', '/v1/staff/me')).body.moneySchools, ['waunakee']);
});

test('nothing that moves money works at that school', async () => {
  const writes: Array<[string, string, Record<string, unknown>]> = [
    ['POST', '/v1/pos/charge', { memberId: VERONA_MEMBER, locationId: 'verona', paymentMethodId: VERONA_MEMBER, expectedTotalCents: 100, lineItems: [{ kind: 'misc', category: 'tuition', description: 'Tuition', amountCents: 100, qty: 1 }], idempotencyKey: 'money-schools-0000001' }],
    ['POST', '/v1/billing/charges', { memberId: VERONA_MEMBER, locationId: 'verona', category: 'tuition', amountCents: 100, paymentMethodId: VERONA_MEMBER, idempotencyKey: 'money-schools-0000002' }],
    ['PATCH', `/v1/memberships/${membership}`, { amountCents: 100 }],
    ['POST', `/v1/memberships/${membership}/freeze`, { from: TODAY, through: TODAY }],
    ['POST', '/v1/installment-plans', { memberId: VERONA_MEMBER, totalCents: 1000, count: 2, cadence: 'monthly' }],
    ['POST', '/v1/tuition-credits', { memberId: VERONA_MEMBER, amountCents: 1000, reason: 'Test' }],
    ['POST', `/v1/families/${VERONA_FAMILY}/credits`, { amountCents: 1000, reason: 'Test' }],
    ['PUT', '/v1/billing/receipt-settings', { locationId: 'verona', emailReceipts: true }],
  ];
  for (const [method, path, body] of writes) {
    const res = await answer(limited, method, path, body);
    assert.ok([403, 404].includes(res.status), `${method} ${path} ${res.status} ${res.text}`);
  }
  assert.equal((await pool.query(`select count(*)::int as n from billing_gateway_claims`)).rows[0].n, 0);
  assert.equal((await pool.query(`select status from memberships where id = $1`, [membership])).rows[0].status, 'past_due');
});

test('every address belongs to one list, and one nobody listed is treated as money', () => {
  const heads = new Set<string>();
  const root = new URL('../', import.meta.url);
  for (const file of [...readdirSync(new URL('src/', root)).filter(name => name.endsWith('.ts')).map(name => 'src/' + name), 'worker/src/routes.ts']) {
    for (const found of readFileSync(new URL(file, root), 'utf8').matchAll(/parts\[1\] (?:=|!)== '([a-z.-]+)'/g)) heads.add(found[1]);
  }
  assert.ok(heads.size > 90);
  assert.deepEqual([...heads].filter(head => OPEN_HEADS.has(head) === MONEY_HEADS.has(head)), []);
  assert.equal(isMoneyPath('GET', ['v1', 'something-new']), true);
});

test('people with payments at all their schools, and owners, run every route as before', () => {
  const actor = { role: 'staff', locationIds: ['waunakee', 'verona'] } as any;
  assert.equal(actorForRoute('GET', ['v1', 'billing'], actor, new URLSearchParams('locationId=verona')), actor);
  const none = { ...actor, moneySchools: [] };
  assert.throws(() => actorForRoute('GET', ['v1', 'billing'], none, new URLSearchParams()), /not on your login/);
  assert.equal(actorForRoute('GET', ['v1', 'schedule'], none, new URLSearchParams()), none);
  const row = (money_schools: string[] | undefined) => actorFromStaffRow({
    email: 'x@example.test', firebase_role: 'staff', dash_role: 'lead', can_finance: true, active: true, access_preset: 'manager', schools: ['waunakee', 'verona'], money_schools, ...Object.fromEntries(Object.keys(everything).map(key => ['access_' + key, true])),
  } as any, 0)!;
  assert.equal(row(['waunakee', 'verona']).moneySchools, undefined);
  assert.equal(row(undefined).moneySchools, undefined, 'before the migration');
  assert.deepEqual(row(['waunakee']).moneySchools, ['waunakee']);
  assert.ok(MONEY_KEYS.every(key => row([]).access![key] === false), 'payments off at every school is no payments at all');
  assert.equal(row([]).access!.events, true);
});

// ---- What a family owes, and what it paid for an event ----------------------

const nowhere = login({ ...both, moneySchools: [] });
const owes = (family: string, school: string, cents: number) => pool.query(
  `insert into imported_account_balances (location_id, gymdesk_account_key, family_id, balance_cents, owed_cents, as_of) values ($1, 'owes-' || $2::text, $2::uuid, $3, $3, '2026-01-02')`, [school, family, cents]);

test('what a family owes at a school without payments is not given away by asking about another school', async () => {
  const split = '00000000-0000-4000-8000-0000000000d3';
  const [here, there] = ['00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000e2'];
  await pool.query(`insert into families (id) values ($1)`, [split]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $3, 'waunakee', 'Finn', 'Split', 'active'), ($2, $3, 'verona', 'Gwen', 'Split', 'active')`, [here, there, split]);
  for (const [member, school] of [[here, 'waunakee'], [there, 'verona']]) {
    const plan = (await pool.query(`select id from plans where location_id = $1 limit 1`, [school])).rows[0].id;
    const row = (await pool.query(
      `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, $2, $3, 'active', 'lvlup', '2026-01-01', '2026-01-01') returning id`, [split, school, plan])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [row, member]);
  }
  await owes(VERONA_FAMILY, 'verona', 43210);
  await owes(split, 'verona', 43210);
  try {
    const paths = [VERONA_MEMBER, here, there].flatMap(id => ['', '?locationId=waunakee', '?locationId=verona'].map(query => `/v1/members/${id}/eligibility${query}`));
    for (const path of paths) {
      const all = await answer(full, 'GET', path);
      assert.deepEqual([all.body.amountDue, all.body.reasons.includes('past_due')], [43210, true], path);
      for (const who of [limited, nowhere]) {
        const mine = await answer(who, 'GET', path);
        assert.deepEqual([mine.status, mine.body.amountDue, mine.body.allowed], [200, null, false], path);
        assert.ok(mine.body.reasons.includes('account_check'), path);
        assert.doesNotMatch(mine.text, /past_due|43210|432\.10/, path);
      }
    }
    assert.doesNotMatch((await answer(nowhere, 'GET', `/v1/members/${there}/eligibility`)).text, /no_payment_method/, 'nor that there is no card');
    // A family that owes only where this login has payments is shown as before.
    await pool.query(`update imported_account_balances set location_id = 'waunakee', owed_cents = 1200 where family_id = $1`, [split]);
    const own = await answer(limited, 'GET', `/v1/members/${here}/eligibility`);
    assert.deepEqual([own.body.amountDue, own.body.reasons.includes('past_due')], [1200, true]);
    assert.equal((await answer(limited, 'GET', `/v1/members/${there}/eligibility?locationId=waunakee`)).body.amountDue, null, 'the student trains where payments are off');
  } finally {
    await pool.query(`delete from imported_account_balances where family_id = any($1::uuid[])`, [[split, VERONA_FAMILY]]);
  }
});

test('booking a student there is refused, or asks for a reason, without saying they are past due', async () => {
  await owes(VERONA_FAMILY, 'verona', 43210);
  const refused = async (actor: Record<string, unknown>) => enforceRegistration(pool as any, {
    actor: { role: 'staff', email: 'two@example.test', locationIds: ['waunakee', 'verona'], familyIds: [], memberId: null, canFinance: true, ...actor } as any,
    memberId: VERONA_MEMBER, locationId: 'verona', targetKind: 'class', targetId: VERONA_MEMBER,
  }).then(() => null, (err: any) => [err.code, err.message]);
  try {
    assert.deepEqual(await refused({ platformRole: 'front_desk', moneySchools: ['waunakee'] }), ['account_check', 'Something on this account needs a look before booking. Ask an owner.']);
    assert.deepEqual(await refused({ platformRole: 'school_lead', moneySchools: ['waunakee'] }), ['override_reason_required', 'Something on this account needs a look. Write a reason to book anyway.']);
    assert.equal((await refused({ platformRole: 'front_desk' }))![0], 'past_due');
    assert.deepEqual(await refused({ platformRole: 'school_lead' }), ['override_reason_required', 'Add a reason to book this member.']);
  } finally {
    await pool.query(`delete from imported_account_balances where family_id = $1`, [VERONA_FAMILY]);
  }
});

test('View as family shows no amount on any page when payments are off at one of its schools', async () => {
  const events = (await pool.query(
    `insert into events (name, brand, location_id, event_type, starts_on, ends_on, published, price_cents, member_price_cents, show_in_lvlup_member_portal)
     values ('Paid online', 'lvlup', 'verona', 'other', current_date + 9, current_date + 9, true, 5000, 5000, true), ('Paid at the desk', 'lvlup', 'verona', 'other', current_date + 9, current_date + 9, true, 5000, 5000, true) returning id`)).rows.map(row => row.id);
  const order = (await pool.query(
    `insert into event_orders (claim_key, event_id, location_id, merchant_location_id, family_id, buyer_email, attendees, seats, quote, total_cents, invoice_number, method_label, status)
     values ('event:view-as-money-00001', $1, 'verona', 'verona', $2, 'avery@example.test', '[]', 1, '{}', 87654, 'evsecret1', 'Visa ending 1111', 'paid') returning id`, [events[0], VERONA_FAMILY])).rows[0].id;
  await pool.query(`insert into event_registrations (event_id, member_id, family_id, status, order_id, payment_status, amount_paid_cents) values ($1, $2, $3, 'registered', $4, 'paid', 87654)`, [events[0], VERONA_MEMBER, VERONA_FAMILY, order]);
  const spot = (await pool.query(`insert into event_registrations (event_id, member_id, family_id, status) values ($1, $2, $3, 'registered') returning id`, [events[1], VERONA_MEMBER, VERONA_FAMILY])).rows[0].id;
  await paidByCard({
    locationId: 'verona', merchantLocationId: 'verona', memberId: VERONA_MEMBER, familyId: VERONA_FAMILY, invoiceNumber: 'evsecret2',
    lines: [{ category: 'event', description: 'Paid at the desk', amountCents: 98765, refId: spot }],
  } as any);
  const secret = new RegExp(LEAK.source + '|87654|876\\.54|98765|987\\.65|evsecret|ending 1111|past_due');
  const view = async (who: string) => {
    const opened = await answer(who, 'POST', '/v1/desk/view-as', { memberId: VERONA_MEMBER });
    assert.equal(opened.status, 201, opened.text);
    const token = 'Bearer ' + String(opened.body.url).split('#viewas=')[1];
    const pages: Record<string, { status: number; text: string }> = {};
    for (const pattern of VIEW_READS) {
      const id = pattern.includes('families/') ? VERONA_FAMILY : pattern.includes('events/') ? events[0] : VERONA_MEMBER;
      const path = pattern.replace('[A-Za-z0-9-]{1,80}', id);
      pages[path] = await answer(token, 'GET', path);
    }
    return pages;
  };
  const leaks = (pages: Record<string, { text: string }>) => Object.keys(pages).filter(path => secret.test(pages[path].text));
  const everythingShown = leaks(await view(full));
  for (const path of ['/v1/family/reservations', '/v1/members', '/v1/me/billing']) assert.ok(everythingShown.includes(path), path + ' of ' + everythingShown);
  const coachLogin = login({ email: 'coach@example.test', platformRole: 'coach', locationIds: ['waunakee', 'verona'] });
  for (const who of [limited, nowhere, coachLogin]) {
    const pages = await view(who);
    assert.deepEqual(leaks(pages), []);
    assert.equal(pages['/v1/family/reservations'].status, 200);
    assert.match(pages['/v1/family/reservations'].text, /Paid online.*Paid at the desk|Paid at the desk.*Paid online/, 'the sign-ups still show');
  }

  // A student from the school with payments who paid for something at the other one.
  await paidByCard({ locationId: 'verona', merchantLocationId: 'verona', lines: [{ category: 'event', description: 'Verona camp', amountCents: 98765 }] } as any);
  const camp = (await answer(limited, 'POST', '/v1/desk/view-as', { memberId: MEMBER })).body.url.split('#viewas=')[1];
  assert.equal((await answer('Bearer ' + camp, 'GET', '/v1/me/billing')).status, 403);
  for (const path of [`/v1/desk/members/${MEMBER}`, `/v1/families/${FAMILY}/statements?year=${TODAY.slice(0, 4)}`, `/v1/families/${FAMILY}/timeline`, `/v1/members/${MEMBER}/timeline`, `/v1/members/${MEMBER}/history`, `/v1/billing/transactions?memberId=${MEMBER}`, `/v1/pos/manual-payments?memberId=${MEMBER}`]) {
    assert.doesNotMatch((await answer(limited, 'GET', path)).text, /98765|987\.65/, path);
  }
  assert.match((await answer(full, 'GET', `/v1/desk/members/${MEMBER}`)).text, /98765/);
});

// ---- The saved setting, from the staff screen to a real sign-in ------------

test('an owner turns payments off at one school, and the next sign-in follows it', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const bearer = (email: string) => {
    const now = Math.floor(Date.now() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const head = part({ alg: 'RS256', kid: 'k1' }) + '.' + part({ aud: 'test-project', iss: 'https://securetoken.google.com/test-project', sub: email, email, email_verified: true, iat: now, exp: now + 600 });
    return head + '.' + createSign('RSA-SHA256').update(head).end().sign(privateKey).toString('base64url');
  };
  const web = async (path: string, over: any = pool) => {
    const res = await handleWorkerRequest(new Request('https://crm.test' + path, { headers: { authorization: 'Bearer ' + bearer('grace@example.test') } }),
      { ...ENV, FIREBASE_PROJECT_ID: 'test-project', STAFF_ACCESS_LOOKUP_ENABLED: '1' } as any, undefined, { pool: over, certProvider: { getCerts: async () => ({ k1: pem }) } as any });
    return { status: res.status, body: await res.json() as any };
  };
  const admin = async (method: string, path: string, body: unknown, who = owner) => {
    try { return await rawCall(who, method, path, body, { env: { ADMIN_SETTINGS_WRITE_ENABLED: '1', STAFF_ACCESS_LOOKUP_ENABLED: '1' } }); }
    catch (err: any) { return { status: err.status, body: { error: { code: err.code } } } as any; }
  };
  const flags = async (id: string) => (await pool.query(`select location_id, money_access from staff_location_grants where staff_id = $1 order by 1`, [id])).rows.map(row => [row.location_id, row.money_access]);
  const made = await admin('POST', '/v1/admin/staff', { email: 'grace@example.test', name: 'Grace Sample', preset: 'manager', schools: ['waunakee', 'verona'] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.staff.staffId;
  assert.deepEqual(made.body.staff.moneySchools, ['waunakee'], 'a call that does not say starts the second school without payments');
  assert.equal((await admin('PATCH', '/v1/admin/staff/' + id, { moneySchools: ['waunakee', 'verona'] })).status, 200);
  assert.equal((await web('/v1/staff/me')).body.moneySchools, null);
  assert.equal((await web('/v1/billing/transactions')).body.transactions.some((row: any) => row.locationId === 'verona'), true);

  const saved = await admin('PATCH', '/v1/admin/staff/' + id, { moneySchools: ['waunakee'] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(await flags(id), [['verona', false], ['waunakee', true]]);
  assert.deepEqual((await web('/v1/staff/me')).body.moneySchools, ['waunakee']);
  const list = (await web('/v1/billing/transactions')).body.transactions;
  assert.deepEqual([...new Set(list.map((row: any) => row.locationId))], ['waunakee']);
  assert.equal((await web('/v1/billing/transactions?locationId=verona')).body.error.code, 'no_money_here');

  // Other edits leave the answer alone. A school added later starts off, the same as on the staff screen.
  await admin('PATCH', '/v1/admin/staff/' + id, { name: 'Grace S' });
  await admin('PATCH', '/v1/admin/staff/' + id, { schools: ['waunakee', 'verona', 'deforest'] });
  assert.deepEqual(await flags(id), [['deforest', false], ['verona', false], ['waunakee', true]]);
  assert.equal((await admin('PATCH', '/v1/admin/staff/' + id, { moneySchools: ['eastmad'] })).body.error.code, 'money_out_of_scope');
  const history = JSON.stringify((await pool.query(`select changes from school_settings_history where section = 'staff'`)).rows);
  assert.match(history, /Payments at/);

  // A first school comes with its payments, and the home school is the one when several are picked at once.
  const added = async (body: Record<string, unknown>) => {
    const res = await admin('POST', '/v1/admin/staff', { name: 'New Sample', preset: 'front_desk', ...body });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.staff;
  };
  assert.deepEqual((await added({ email: 'one@example.test', schools: ['verona'] })).moneySchools, ['verona']);
  const home = await added({ email: 'home@example.test', schools: ['waunakee', 'verona'], homeSchool: 'verona' });
  assert.deepEqual(home.moneySchools, ['verona']);
  await admin('PATCH', '/v1/admin/staff/' + home.staffId, { homeSchool: null, schools: ['deforest', 'eastmad'] });
  assert.deepEqual(await flags(home.staffId), [['deforest', true], ['eastmad', false]], 'moved to other schools, so the first is a first school again');

  // A manager without payments at Verona cannot hand them to somebody else, or change a person who has them.
  const lead = login({ ...both, moneySchools: ['waunakee'] });
  const helper = (await admin('POST', '/v1/admin/staff', { email: 'helper@example.test', name: 'Helper Sample', preset: 'front_desk', schools: ['waunakee', 'verona'], moneySchools: ['waunakee'] })).body.staff.staffId;
  assert.equal((await admin('PATCH', '/v1/admin/staff/' + helper, { moneySchools: ['waunakee', 'verona'] }, lead)).status, 403);
  assert.deepEqual(await flags(helper), [['verona', false], ['waunakee', true]]);
  assert.equal((await admin('PATCH', '/v1/admin/staff/' + helper, { name: 'Helper S' }, lead)).status, 200);

  // The new code can go live before the migration: signing in and the staff list keep working, with payments everywhere.
  await pool.query(`alter table staff_location_grants rename column money_access to money_access_later`);
  try {
    assert.equal((await web('/v1/staff/me')).body.moneySchools, null);
    assert.equal((await admin('GET', '/v1/admin/staff', undefined)).status, 200);
    assert.equal((await admin('PATCH', '/v1/admin/staff/' + helper, { name: 'Helper T', schools: ['waunakee', 'verona'] })).status, 200);
    assert.equal((await admin('PATCH', '/v1/admin/staff/' + helper, { schools: ['waunakee', 'verona', 'deforest'] })).status, 200, 'a new school saves too');
    assert.equal((await admin('PATCH', '/v1/admin/staff/' + helper, { moneySchools: ['waunakee'] })).body.error.code, 'money_not_ready', 'turning one off is refused, not dropped');
  } finally {
    await pool.query(`alter table staff_location_grants rename column money_access_later to money_access`);
  }
});

test('the migration changes nobody: every saved school keeps its payments', async () => {
  const sql = readFileSync(new URL('../migrations/190_money_per_school.sql', import.meta.url), 'utf8');
  await pool.query(`alter table staff_location_grants drop column money_access`);
  await pool.query(sql);
  await pool.query(sql);
  const rows = (await pool.query(`select count(*)::int as n, count(*) filter (where money_access)::int as on_now from staff_location_grants`)).rows[0];
  assert.ok(rows.n > 0);
  assert.equal(rows.n, rows.on_now);
});

// ---- A login with one school, and a family with a child at another one too ----------------

test('a login with one school never reads what the family owes, paid, or has as credit at the other one', async () => {
  const family = '00000000-0000-4000-8000-0000000000d5';
  const child = '00000000-0000-4000-8000-0000000000e5', other = '00000000-0000-4000-8000-0000000000e6';
  const year = TODAY.slice(0, 4);
  const one = (platformRole: string, access: Record<string, boolean>) => login({ email: platformRole + '@example.test', platformRole, locationIds: ['waunakee'], canFinance: access.revenue === true, access: { ...Object.fromEntries(Object.keys(everything).map(key => [key, false])), ...access } });
  const lead = one('school_lead', everything), front = one('front_desk', { billing: true, pos: true }), teacher = one('coach', {});
  await pool.query(`insert into families (id) values ($1)`, [family]);
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status) values ($1, $3, 'waunakee', 'Hal', 'Both', 'active'), ($2, $3, 'eastmad', 'Ida', 'Both', 'active')`, [child, other, family]);
  const plan = (await pool.query(`select id from plans where location_id = 'waunakee' limit 1`)).rows[0].id;
  const row = (await pool.query(`insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) values ($1, 'waunakee', $2, 'active', 'lvlup', '2026-01-01', '2026-01-01') returning id`, [family, plan])).rows[0].id;
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [row, child]);
  await owes(family, 'eastmad', 43210);
  for (const [school, credit, paidCents, member] of [['waunakee', 71108, 20900, child], ['eastmad', 73574, 43999, other]] as const) {
    await pool.query(`insert into tuition_credits (family_id, location_id, amount_cents, remaining_cents, reason, note) values ($1, $2, $3, $3, 'manual_staff', 'Helped at camp')`, [family, school, credit]);
    await pool.query(`insert into ledger_entries (family_id, member_id, location_id, occurred_on, amount_cents, source_type, source_id, shadow) values ($1, $2, $3, $4::date, $5, 'membership', gen_random_uuid(), false)`, [family, member, school, TODAY, paidCents]);
  }
  try {
    const kinds = (body: any) => body.events.filter((event: any) => event.kind === 'ledger').length;
    const all = { owed: await answer(owner, 'GET', `/v1/members/${child}/eligibility`), credits: await answer(owner, 'GET', `/v1/families/${family}/credits`), paid: await answer(owner, 'GET', `/v1/families/${family}/statements?year=${year}`), time: await answer(owner, 'GET', `/v1/families/${family}/timeline`) };
    assert.deepEqual([all.owed.body.amountDue, all.credits.body.balanceCents, all.credits.body.credits.length, all.paid.body.totalCents, all.paid.body.creditBalanceCents, kinds(all.time.body)], [43210, 144682, 2, 64899, 144682, 2], 'an owner sees both schools');
    for (const who of [lead, front]) {
      const owed = await answer(who, 'GET', `/v1/members/${child}/eligibility`);
      assert.deepEqual([owed.status, owed.body.amountDue, owed.body.reasons.includes('past_due'), owed.body.reasons.includes('account_check')], [200, null, false, true]);
      const credits = await answer(who, 'GET', `/v1/families/${family}/credits`);
      assert.deepEqual([credits.body.balanceCents, credits.body.credits.map((credit: any) => credit.locationId)], [71108, ['waunakee']]);
      const paid = await answer(who, 'GET', `/v1/families/${family}/statements?year=${year}`);
      assert.deepEqual([paid.body.totalCents, paid.body.creditBalanceCents], [20900, 71108]);
      assert.equal(kinds((await answer(who, 'GET', `/v1/families/${family}/timeline`)).body), 1);
    }
    const owed = await answer(teacher, 'GET', `/v1/members/${child}/eligibility`);
    assert.deepEqual([owed.body.amountDue, owed.body.reasons], [null, ['account_check']]);
    assert.equal(kinds((await answer(teacher, 'GET', `/v1/families/${family}/timeline`)).body), 0, 'no payments on the login, so none here');
    // What is owed at their own school is said as before to a login with payments, and never to one without.
    await pool.query(`update imported_account_balances set location_id = 'waunakee' where family_id = $1`, [family]);
    assert.deepEqual([(await answer(front, 'GET', `/v1/members/${child}/eligibility`)).body.amountDue, (await answer(teacher, 'GET', `/v1/members/${child}/eligibility`)).body.amountDue], [43210, null]);
  } finally {
    await pool.query(`delete from imported_account_balances where family_id = $1`, [family]);
  }
});
