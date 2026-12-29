/**
 * Everybody in a membership category, and proof that a category never touches a bill.
 * Real Postgres, a pretend card network, invented people and prices.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planBillingRun } from '../src/billing-plan.ts';
import { chicagoToday } from '../src/dates.ts';
import { importStaging, type StagingMember } from '../src/import-job.ts';
import { withTx } from '../src/query.ts';
import { ENV, makeWorld, type Kid, type KidInput, type World } from './billing-world.ts';

const TODAY = chicagoToday();
const ago = (days: number) => new Date(Date.parse(TODAY) - days * 86400000).toISOString().slice(0, 10);
const MIGRATION = readFileSync(new URL('../migrations/200_membership_categories.sql', import.meta.url), 'utf8');
const FOUR = 'every_4_weeks';

let w: World;
let owner = '';
let manager = '';
let desk = '';
let ids: Record<string, string>;

before(async () => { w = await makeWorld('crm_membership_placement_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query('truncate member_categories, membership_name_categories');
  const login = (role: string, access: Record<string, boolean>, locationIds = ['waunakee', 'goninjaW']) => w.login({ role: 'staff', platformRole: role, email: `${role}@example.test`, locationIds, canFinance: access.revenue === true, access });
  owner = w.login();
  manager = login('school_lead', { revenue: true, billing: true });
  desk = login('front_desk', { pos: true });
  const sell = async (name: string, cents: number, interval: string, program = 'taekwondo') => (await w.one(
    `insert into plans (location_id, name, program, amount_cents, interval, offered) values ('waunakee', $1, $2, $3, $4::plan_interval, true) returning id::text as id`, [name, program, cents, interval],
  )).id as string;
  ids = {
    std: await sell('2027 Standard (Black Belt Journey)', 22000, FOUR), std6: await sell('2027 Standard (Black Belt Journey) - 6 months prepaid', 120000, 'every_6_months'),
    adp: await sell('2027 Athlete Development (ADP)', 27000, FOUR, 'leadership'), mini: await sell('2027 Mini-Tigers', 11000, 'monthly', 'mini_tigers'),
  };
});

/** Another membership for a student who has one. */
async function addPlan(kid: Kid, planName: string, cents: number, cadence = FOUR, over: { schedule?: boolean; location?: string } = {}): Promise<{ membership: string; schedule: string }> {
  const location = over.location || 'waunakee';
  const plan = await w.plan(location, planName, cents, cadence);
  const membership = (await w.one(
    `insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on, next_bill_on, autopay_method, gymdesk_member_id)
     values ($1, $2, $3, 'active', 'gymdesk', '2025-02-01', '2025-02-01', '2027-01-01', 'card', $4) returning id::text as id`, [kid.family, location, plan, kid.gymdesk],
  )).id;
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [membership, kid.member]);
  const schedule = over.schedule === false ? '' : (await w.one(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ($1, $1, $2, $3, $4, $5, $6, 'active', 'card', '2027-01-01', '2027-01-01') returning id::text as id`, [location, kid.gymdesk, membership, planName, cents, cadence],
  )).id;
  return { membership, schedule };
}
const kid = (name: string, planName: string, cents = 15000, cadence = FOUR, over: KidInput = {}) => w.kid({ name, planName, cents, cadence, ...over });
const noBill = (name: string, over: KidInput = {}) => kid(name, 'Standard', 0, 'monthly', { schedule: false, card: false, ...over });
const page = async (who = owner, school = 'waunakee') => (await w.call(who, 'GET', '/v1/enroll/memberships?locationId=' + school)).body.placement;
const place = (body: Record<string, unknown>, who = owner, school = 'waunakee') => w.call(who, 'POST', `/v1/settings/${school}/placements`, body);
const card = (view: any, key: string) => view.cards.find((row: any) => row.key === key);
const first = (list: any[]) => list.map(person => person.name.replace(' Sample', '')).sort();
/** The card a person is on, and the price line. */
const where = (view: any, name: string) => {
  for (const one of view.cards) {
    for (const row of one.sale) if (row.people?.some((p: any) => p.name.startsWith(name))) return [one.key, 'sale'];
    for (const row of one.other || []) if (row.people.some((p: any) => p.name.startsWith(name))) return [one.key, row.pays.map((p: any) => `${p.cents} ${p.interval}`).join(' + ') || 'no bill'];
  }
  return view.notPlaced.some((row: any) => row.people.some((p: any) => p.name.startsWith(name))) ? ['not placed'] : null;
};
const person = (view: any, name: string) => [...view.cards.flatMap((c: any) => [...c.sale, ...(c.other || [])]), ...view.notPlaced].flatMap((row: any) => row.people || []).find((p: any) => p.name.startsWith(name));

test('each membership counts its people once, and each price for sale the ones who pay exactly that', async () => {
  await kid('Ana', 'Black Belt Journey — Flex Fees', 22000);
  await kid('Ben', 'Black Belt Journey — Flex', 22000);
  await kid('Cal', 'Grandfathered Monthly Standard Membership', 22000, 'monthly');
  await kid('Dee', 'Grandfathered Monthly Standard Membership', 15000, 'monthly');
  await kid('Eli', 'MPK Grandfathered Membership', 15000, 'monthly');
  await kid('Fay', '1x Basic Membership', 9000, 'monthly');
  // A canceled membership, a trial, and somebody at another school are not members here.
  await kid('Gus', 'Black Belt Journey — Flex', 22000, FOUR, { status: 'cancelled' });
  await kid('Hal', 'Black Belt Journey — Flex', 22000, FOUR, { status: 'trial' });
  await kid('Ivy', 'Black Belt Journey — Flex', 22000, FOUR, { location: 'eastmad' });
  await kid('Jon', 'LVLUP Fitboxing : Unlimited', 6000);
  const view = await page();
  const std = card(view, 'standard');
  assert.equal(view.members, 7);
  assert.deepEqual([std.name, std.members], ['Standard (Black Belt Journey)', 6]);
  assert.deepEqual(std.sale.map((row: any) => [row.planId, first(row.people)]), [[ids.std, ['Ana', 'Ben']], [ids.std6, []]], 'the rhythm has to match too');
  assert.deepEqual(std.other.map((row: any) => [row.pays[0].cents, row.pays[0].words, row.members, row.names]), [
    [9000, 'a month', 1, ['1x Basic Membership']],
    [15000, 'a month', 2, ['Grandfathered Monthly Standard Membership', 'MPK Grandfathered Membership']],
    [22000, 'a month', 1, ['Grandfathered Monthly Standard Membership']],
  ], 'cheapest first, and one line for one price');
  assert.deepEqual([card(view, 'fitboxing').name, card(view, 'fitboxing').members, card(view, 'fitboxing').sale], ['Fitboxing', 1, []], 'its own membership with nothing for sale');
  assert.equal(card(view, 'legacy'), undefined);
  // The button that puts an old price up for sale still has its row.
  const row = await w.one('select id::text as id from plans where name = $1', ['1x Basic Membership']);
  assert.equal(std.other[0].planId, row.id);
});

test('an add-on moves the person up and is part of what they pay, and Fitboxing next to it is only noted', async () => {
  const ana = await kid('Ana', 'Grandfathered Monthly Standard Membership', 21500);
  await addPlan(ana, 'LVLUP - ADP Add-On', 5500);
  const ben = await kid('Ben', 'LVLUP Athlete Development Program', 25000);
  await addPlan(ben, 'Legacy Upgrade', 3000, 'monthly');
  const cal = await kid('Cal', 'Black Belt Journey — Flex', 22000);
  await addPlan(cal, 'LVLUP Fitboxing : 1X / Week', 4000);
  await addPlan(cal, 'Competition Team', 5000);
  const view = await page();
  assert.equal(view.members, 3);
  assert.deepEqual(where(view, 'Ana'), ['adp', 'sale'], '$215 and $55 are the $270 for sale');
  assert.deepEqual(person(view, 'Ana').notes, ['Grandfathered Monthly Standard Membership $215.00 every 4 weeks + LVLUP - ADP Add-On $55.00 every 4 weeks']);
  assert.deepEqual(where(view, 'Ben'), ['legacy', '25000 every_4_weeks + 3000 monthly']);
  assert.deepEqual(where(view, 'Cal'), ['standard', 'sale']);
  assert.deepEqual(person(view, 'Cal').notes, ['Also Competition Team $50.00 every 4 weeks', 'Also LVLUP Fitboxing : 1X / Week $40.00 every 4 weeks']);
  assert.equal(card(view, 'fitboxing'), undefined);
  assert.equal(card(view, 'adp').members + card(view, 'legacy').members + card(view, 'standard').members, 3, 'nobody twice');
});

test('one bill for two students counts both, and an add-on at another school still counts', async () => {
  const ana = await kid('Ana', 'Black Belt Journey — Flex', 30000);
  const ben = (await w.one(`insert into members (family_id, location_id, first_name, last_name, status) values ($1, 'waunakee', 'Ben', 'Sample', 'active') returning id`, [ana.family])).id;
  await w.pool.query('insert into membership_members (membership_id, member_id) values ($1, $2)', [ana.membership, ben]);
  const cal = await kid('Cal', 'Black Belt Journey — Flex', 22000);
  await addPlan(cal, 'LVLUP - ADP Add-On', 5500, FOUR, { location: 'verona' });
  const view = await page();
  assert.equal(card(view, 'standard').other[0].members, 2);
  assert.deepEqual(person(view, 'Ana').notes, ['One bill together with Ben Sample']);
  assert.deepEqual(where(view, 'Cal'), ['adp', '22000 every_4_weeks'], 'the price is what this school bills');
  assert.match(person(view, 'Cal').notes[0], /LVLUP - ADP Add-On \$55\.00 every 4 weeks, at .*Verona/);
  assert.equal(card(await page(owner, 'verona'), 'adp').members, 1);
});

test('the price is the one on the next bill, and a name nobody wrote is not the Standard membership', async () => {
  const ana = await kid('Ana', 'Black Belt Journey — Flex', 20000);
  await w.pool.query(`update imported_billing_schedules set rate_2027_cents = 22000, rate_effective_on = '2027-01-01' where id = $1`, [ana.schedule]);
  await noBill('Ben');
  await kid('Cal', 'Standard', 8000);
  await kid('Dee', 'Supplemental payment', 2500);
  // Enrolled here on something the school sells: the word is a real name then.
  const eli = await kid('Eli', 'Standard', 8000);
  await w.pool.query('update memberships set gymdesk_member_id = null where id = $1', [eli.membership]);
  const view = await page();
  assert.deepEqual(where(view, 'Ana'), ['standard', 'sale']);
  assert.deepEqual(where(view, 'Eli'), ['standard', '8000 every_4_weeks']);
  assert.deepEqual(view.notPlaced.map((row: any) => [row.key, row.name, row.members]), [['', '', 2], ['supplemental payment', 'Supplemental payment', 1]]);
  assert.deepEqual([person(view, 'Ben').notes, person(view, 'Cal').notes], [['No bill here'], ['$80.00 every 4 weeks']]);
});

/** Every kind of name at once, some with add-ons, a hold, cash, and no bill. */
async function everybody(): Promise<Kid[]> {
  const names = ['Black Belt Journey — Flex', 'Grandfathered Monthly Leadership Membership', 'Grandfathered Monthly LEGACY Membership', '2. Tiger Leaders Team Fees', 'LVLUP - Mini-Tigers 1X Membership', 'LVLUP Fitboxing : Unlimited', 'Supplemental payment', 'Standard'];
  const kids: Kid[] = [];
  for (const [i, planName] of names.entries()) kids.push(await kid(`Kid${i}`, planName, 9000 + i * 1000, i % 2 ? 'monthly' : FOUR, { cash: i === 3, dueOn: i === 4 ? '2026-12-30' : '2027-01-01' }));
  await addPlan(kids[0], 'LVLUP - ADP Add-On', 5500);
  await addPlan(kids[1], 'Black Belt Journey — Flex', 7000);
  kids.push(await kid('Held', 'Black Belt Journey — Flex', 12000, FOUR, { status: 'hold' }), await noBill('Free'), await kid('East', 'Black Belt Journey — Flex', 13000, FOUR, { location: 'eastmad' }));
  return kids;
}
/** Every row of every table, except the ones a placement writes. */
const snapshot = async () => {
  const tables = await w.rows(`select tablename as name from pg_tables where schemaname = 'public' and tablename not in ('member_categories', 'membership_name_categories', 'audit_log') order by 1`);
  const out: Record<string, string> = {};
  for (const { name } of tables) out[name] = (await w.one(`select coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as sum from "${name}" t`)).sum;
  return out;
};
const SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV'];
/** The whole billing plan: the first morning, and every bill until June. */
const billing = async () => {
  const say = async (input: object) => { const plan = await planBillingRun(w.pool as any, { locationIds: SCHOOLS, env: ENV as any, ...input } as any); return { ...plan, schools: [...plan.schools] }; };
  return JSON.stringify([await say({ on: '2027-01-01' }), await say({ on: '2027-06-30', since: '2027-01-01' })]);
};

test('placing everybody changes nothing that is billed: same plan, same rows, same charges', async () => {
  const kids = await everybody();
  const plan = await billing();
  const [morning, ahead] = JSON.parse(plan);
  const due = morning.lines.filter((line: any) => line.action === 'charge').map((line: any) => line.totalCents).sort();
  assert.ok(due.length >= 5 && ahead.lines.length > 40, 'a real plan to compare');
  const rows = await snapshot();
  const list = (await w.call(owner, 'GET', '/v1/enroll/plans?locationId=waunakee&old=1')).body;
  const others = ['legacy', 'adp', 'tiger_leaders', 'standard', 'mini_tigers', 'fitboxing'];
  for (const [i, one] of kids.entries()) {
    const out = await place({ members: [{ memberId: one.member, category: others[i % others.length] }] }, owner, one.name === 'East' ? 'eastmad' : 'waunakee');
    assert.equal(out.status, 200, JSON.stringify(out.body));
  }
  assert.equal((await place({ name: 'Black Belt Journey — Flex', category: 'legacy' })).status, 200);
  assert.equal((await place({ name: 'Supplemental payment', category: 'standard' })).status, 200);
  const view = await page();
  assert.deepEqual(view.notPlaced, [], 'everybody is placed');
  assert.equal(await billing(), plan);
  assert.deepEqual(await snapshot(), rows);
  assert.deepEqual((await w.call(owner, 'GET', '/v1/enroll/plans?locationId=waunakee&old=1')).body, list);
  await w.at('2027-01-01').run();
  assert.deepEqual(w.charges.map(row => row.cents).sort(), due, 'and the morning run charges what the plan said before anybody was placed');
});

test('only reads happen when the page is opened', async () => {
  await everybody();
  const rows = await snapshot();
  await page();
  assert.deepEqual(await snapshot(), rows);
  assert.equal((await w.one('select count(*)::int as n from member_categories')).n, 0);
});

test('a choice by hand stays after a later load and a new guess, and can be undone', async () => {
  const row: StagingMember = {
    memberId: '10000901', firstName: 'Load', lastName: 'Sample', status: 'active', joined: '2025-01-01', rank: '', email: 'load@example.test', locationId: 'waunakee',
    plan: 'Black Belt Journey — Flex', amountCents: 20000, nextBillOn: '2027-01-05', paidThroughOn: null, prepaid: false, discountBps: 0, discountBlank: true, billingCadence: FOUR,
    lastPaidOn: null, manualPayment: false, cardOnFile: true, autopayMethod: 'card', paymentMethodOnFile: true, noPaymentMethod: false, firebaseFamilyId: null, firebaseFamilyScheme: '',
    firebaseStudentKey: 'waunakee:10000901', subscriptionId: 'sub-10000901', explicitNextBillOn: '2027-01-05',
  };
  const load = (over = {}) => withTx(w.pool as any, async client => { await importStaging(client as any, { members: [{ ...row, ...over }], profiles: [], holds: [], waivers: [], rejected: [] }); });
  await load();
  const id = (await w.one(`select id::text as id from members where first_name = 'Load'`)).id;
  assert.equal(where(await page(), 'Load')![0], 'standard');
  assert.equal((await place({ members: [{ memberId: id, category: 'tiger_leaders' }] })).status, 200);
  await load();
  await load({ plan: 'LVLUP Athlete Development Program', amountCents: 25000 });
  await w.pool.query(MIGRATION);
  const view = await page();
  assert.equal(where(view, 'Load')![0], 'tiger_leaders');
  assert.equal(person(view, 'Load').byHand, true);
  const log = await w.one(`select actor_email, entity_id::text as id, detail from audit_log where action = 'membership_category_set'`);
  assert.deepEqual([log.actor_email, log.id, log.detail], ['owner@example.test', id, { from: null, to: 'tiger_leaders', suggested: false }]);
  assert.equal((await place({ members: [{ memberId: id, category: null }] })).status, 200);
  assert.equal(where(await page(), 'Load')![0], 'adp', 'the name decides again');
});

test('a whole row with a name is placed once, for people who get that name later too', async () => {
  await kid('Ana', 'Supplemental payment', 2500);
  assert.equal((await place({ name: 'supplemental payment Fees', category: 'standard' })).status, 200);
  await kid('Ben', 'Supplemental Payment', 3000);
  const view = await page();
  assert.deepEqual([where(view, 'Ana')![0], where(view, 'Ben')![0]], ['standard', 'standard']);
  assert.deepEqual(view.byName.map((row: any) => [row.name, row.categoryName]), [['supplemental payment', 'Standard (Black Belt Journey)']]);
  assert.equal((await place({ name: 'Standard', category: 'standard' })).body.error.code, 'no_name', 'a word nobody wrote never places everybody who comes later');
  assert.equal((await place({ name: 'Supplemental payment', category: null })).status, 200);
  assert.deepEqual(where(await page(), 'Ana'), ['not placed']);
});

test('the latest paid tuition is suggested, and one press places only the sure ones that are still true', async () => {
  const [ana, ben, cal, dee, eli] = [await noBill('Ana'), await noBill('Ben'), await noBill('Cal'), await noBill('Dee'), await noBill('Eli')];
  const paid = (one: Kid, on: string, words: string, over: Record<string, unknown> = {}) => w.pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, status, kind, description) values ('waunakee', $1, $2, $3, $4::date, 9000, $5, $6, $7)`,
    [one.gymdesk, over.member === null ? null : one.member, `ref-${one.name}-${on}-${words}`, on, over.status || 'paid', over.kind || 'tuition', words]);
  await paid(ana, ago(40), 'Grandfathered Monthly Standard Membership Fees', { member: null });
  await paid(ana, ago(5), 'ADP sparring gear', { kind: 'retail' });
  await paid(ana, ago(3), 'LVLUP Athlete Development Program Fees', { status: 'failed' });
  await paid(ben, ago(900), 'Legacy Training Team Fees');
  await paid(cal, ago(20), 'Tiger Leaders Team Fees');
  await paid(eli, ago(20), 'Tiger Leaders Team Fees');
  await w.deskPaid(dee.family, ago(10), 9000, { memberId: dee.member, lines: [{ category: 'tuition', description: '2027 Mini-Tigers', amountCents: 9000 }] });
  const view = await page();
  const says = (name: string) => { const s = person(view, name).suggestion; return s && [s.category, s.name, s.from, s.sure]; };
  assert.deepEqual(says('Ana'), ['standard', 'Standard (Black Belt Journey)', 'Grandfathered Monthly Standard Membership', true], 'a failed payment and a shop sale do not count');
  assert.deepEqual(says('Ben'), ['legacy', 'Legacy', 'Legacy Training Team', false], 'too old to be sure');
  assert.equal(says('Cal')![0], 'tiger_leaders');
  assert.equal(says('Dee')?.[0], 'mini_tigers', 'tuition taken at the desk counts too');
  // Somebody places Eli by hand while this page is still open.
  await place({ members: [{ memberId: eli.member, category: 'adp' }] });
  const all = [ana, ben, cal, eli].map(one => ({ memberId: one.member, category: person(view, one.name).suggestion.category }));
  const out = await place({ suggested: true, members: all });
  assert.deepEqual([out.status, out.body.placed], [200, 2], JSON.stringify(out.body));
  const then = await page();
  assert.deepEqual(['Ana', 'Ben', 'Cal', 'Eli'].map(name => where(then, name)![0]), ['standard', 'not placed', 'tiger_leaders', 'adp']);
});

test('who may look, who sees amounts, and who may move somebody', async () => {
  const ana = await kid('Ana', 'Black Belt Journey — Flex', 22000);
  await kid('Ben', 'Black Belt Journey — Flex', 17777);
  await noBill('Cal');
  const east = await kid('Dee', 'Black Belt Journey — Flex', 22000, FOUR, { location: 'eastmad' });
  const seen = await page(desk);
  const std = card(seen, 'standard');
  assert.deepEqual([std.members, first(std.people), std.other], [2, ['Ana', 'Ben'], undefined]);
  assert.deepEqual(std.sale.map((row: any) => [row.members, row.people]), [[1, undefined], [0, undefined]], 'not who pays which price');
  assert.doesNotMatch(JSON.stringify(seen), /177\.77|17777/);
  assert.equal(card(await page(manager), 'standard').other[0].pays[0].cents, 17777);
  assert.equal((await w.call(desk, 'GET', '/v1/enroll/memberships?locationId=eastmad')).status, 404);
  const move = { members: [{ memberId: ana.member, category: 'adp' }] };
  for (const who of [desk, manager]) assert.equal((await place(move, who)).status, 403);
  assert.equal((await place(move, '')).status, 401);
  assert.deepEqual([(await place({ members: [{ memberId: east.member, category: 'adp' }] })).body.error.code, (await place({ members: [{ memberId: ana.member, category: 'gold' }] })).body.error.code,
    (await place({ members: [] })).body.error.code, (await place({ members: [{ memberId: ana.member }] })).body.error.code], ['not_here', 'bad_category', 'no_members', 'bad_category']);
  assert.equal((await w.one('select count(*)::int as n from member_categories')).n, 0);
  assert.equal(where(await page(), 'Ana')![0], 'standard');
});

test('a membership sold under a name of its own is its own category', async () => {
  const made = await w.call(owner, 'POST', '/v1/settings/waunakee/plans', { changes: { name: '2027 Adults', program: 'taekwondo', priceCents: 14000, interval: FOUR } });
  assert.equal(made.status, 201);
  await kid('Ana', 'Adults Fees', 14000);
  const ben = await kid('Ben', 'Black Belt Journey — Flex', 14000);
  assert.equal((await place({ members: [{ memberId: ben.member, category: 'own:adults' }] })).status, 200);
  const view = await page();
  assert.deepEqual([card(view, 'own:adults').name, first(card(view, 'own:adults').sale[0].people)], ['Adults', ['Ana', 'Ben']]);
  assert.ok(view.choices.some((row: any) => row.key === 'own:adults' && row.name === 'Adults'));
});

test('Go Ninja lists what people are on and sorts nobody', async () => {
  await kid('Ana', 'GoNinja After School Program 2026-2027', 30000, 'monthly', { location: 'goninjaW' });
  const ben = await kid('Ben', 'Standard', 0, 'monthly', { location: 'goninjaW', schedule: false, card: false });
  const view = await page(owner, 'goninjaW');
  assert.deepEqual([view.sorts, view.members, view.choices], [false, 2, []]);
  assert.deepEqual(view.cards.map((row: any) => [row.name, row.members, row.sale.length]), [['GoNinja After School Program 2026-2027', 1, 0]]);
  assert.equal(view.notPlaced[0].members, 1);
  assert.equal((await place({ members: [{ memberId: ben.member, category: 'standard' }] }, owner, 'goninjaW')).body.error.code, 'go_ninja');
});

test('the migration runs twice, starts empty, and lets a member be removed', async () => {
  const ana = await kid('Ana', 'Black Belt Journey — Flex', 22000);
  await place({ members: [{ memberId: ana.member, category: 'adp' }] });
  await w.pool.query(MIGRATION);
  await w.pool.query(MIGRATION);
  assert.equal((await w.one('select category from member_categories')).category, 'adp');
  await assert.rejects(w.pool.query(`insert into member_categories (member_id, category, location_id, picked_by) values ($1, 'gold', 'waunakee', 'x')`, [ana.member]), /check/);
  const rls = await w.rows(`select relrowsecurity as on from pg_class where relname in ('member_categories', 'membership_name_categories')`);
  assert.deepEqual(rls.map(row => row.on), [true, true]);
});

test('a login with one school never reads what another school bills or calls its plan', async () => {
  const lead = w.login({ role: 'staff', platformRole: 'school_lead', email: 'one@example.test', locationIds: ['waunakee'], canFinance: true, access: { revenue: true, billing: true, settings: true } });
  const front = w.login({ role: 'staff', platformRole: 'front_desk', email: 'front@example.test', locationIds: ['waunakee'], canFinance: false, access: { pos: true } });
  const ana = await kid('Ana', 'Black Belt Journey — Flex', 22177, FOUR, { location: 'verona' });
  await addPlan(ana, 'LVLUP - ADP Add-On', 5500);
  const ben = await kid('Ben', 'Odd Verona Deal', 12345, FOUR, { location: 'verona' });
  await addPlan(ben, 'Standard', 0, 'monthly', { schedule: false });
  await w.pool.query(`insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, status, kind, description) values ('verona', $1, $2, 'v-1', $3::date, 9000, 'paid', 'recurring', 'Legacy Training Team Fees')`, [ben.gymdesk, ben.member, ago(9)]);
  for (const who of [lead, front]) {
    const view = await page(who);
    assert.equal(card(view, 'adp').members, 1, 'the other plan still counts for the membership');
    assert.doesNotMatch(JSON.stringify(view), /221\.77|22177|123\.45|12345|Flex|Odd Verona|Legacy Training/);
    const one = [...card(view, 'adp').people || [], ...(card(view, 'adp').other || []).flatMap((row: any) => row.people)][0];
    assert.ok(one.notes.includes('Also has a membership at another school'), JSON.stringify(one.notes));
  }
  assert.deepEqual((await page(lead)).notPlaced.map((row: any) => [row.key, row.members]), [['', 1]], 'not under the name another school uses');
  assert.match(JSON.stringify(person(await page(), 'Ana').notes), /Black Belt Journey — Flex \$221\.77 every 4 weeks, at/, 'a login with both schools still reads it');
  assert.match(JSON.stringify(person(await page(), 'Ben').notes), /Odd Verona Deal/);
});

test('a plan change after a choice by hand moves the student, and a choice after that holds again', async () => {
  const ana = await noBill('Ana');
  const legacy = (await w.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('waunakee', '2027 Legacy', 'leadership', 28000, 'every_4_weeks', true) returning id::text as id`)).id;
  assert.equal((await place({ members: [{ memberId: ana.member, category: 'standard' }] })).status, 200);
  // She has no bill, so the change would start one at the full price. The owner says what she pays.
  const asked = await w.call(owner, 'POST', `/v1/memberships/${ana.membership}/transfer`, { toPlanId: legacy, effectiveOn: TODAY });
  assert.deepEqual([asked.status, asked.body.error?.code, asked.body.currentAmountCents], [409, 'price_required', null], JSON.stringify(asked.body));
  const changed = await w.call(owner, 'POST', `/v1/memberships/${ana.membership}/transfer`, { toPlanId: legacy, effectiveOn: TODAY, amountCents: 28000 });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const view = await page();
  assert.deepEqual(where(view, 'Ana'), ['legacy', 'sale']);
  assert.equal(person(view, 'Ana').byHand, undefined);
  assert.equal((await place({ members: [{ memberId: ana.member, category: 'adp', was: 'legacy' }] })).status, 200);
  assert.equal(where(await page(), 'Ana')![0], 'adp');
  // A change that waits for a later day has not happened yet: the choice stays.
  const later = await w.call(owner, 'POST', `/v1/memberships/${ana.membership}/transfer`, { toPlanId: ids.std, effectiveOn: ago(-9) });
  assert.deepEqual([later.status, later.body.waiting], [200, true], JSON.stringify(later.body));
  assert.equal(where(await page(), 'Ana')![0], 'adp');
});

test('a move to another school, or to another way of paying for the same membership, keeps a choice by hand', async () => {
  const verona = (await w.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('verona', '2027 Standard (Black Belt Journey)', 'taekwondo', 22000, 'every_4_weeks', true) returning id::text as id`)).id;
  const veronaAdp = (await w.one(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ('verona', '2027 Athlete Development (ADP)', 'leadership', 27000, 'every_4_weeks', true) returning id::text as id`)).id;
  const move = async (one: Kid, body: Record<string, unknown>) => {
    const out = await w.call(owner, 'POST', `/v1/memberships/${one.membership}/transfer`, { effectiveOn: TODAY, ...body });
    assert.equal(out.status, 200, JSON.stringify(out.body));
  };
  const [ana, ben, cal] = [await kid('Ana', 'Black Belt Journey — Flex', 22000), await noBill('Ben'), await noBill('Cal')];
  // Ben and Cal have no bill, so the owner enters the price with each change.
  await move(ben, { toPlanId: ids.std, amountCents: 22000 });
  for (const one of [ana, ben, cal]) assert.equal((await place({ members: [{ memberId: one.member, category: 'legacy' }] })).status, 200);
  await move(ana, { toPlanId: verona, toLocationId: 'verona' });
  const there = await page(owner, 'verona');
  assert.equal(where(there, 'Ana')![0], 'legacy');
  assert.equal(person(there, 'Ana').byHand, true);
  // More at the next payment than they pay now, so the owner enters the price with it.
  await move(ben, { toPlanId: ids.std6, amountCents: 120000 });
  assert.equal(where(await page(), 'Ben')![0], 'legacy', '6 months prepaid is the same membership');
  // From a plan with no name to a real one, and from Standard to ADP: the new plan decides.
  await move(cal, { toPlanId: ids.std, amountCents: 22000 });
  assert.deepEqual([where(await page(), 'Cal')![0], person(await page(), 'Cal').byHand], ['standard', undefined]);
  await move(ana, { toPlanId: veronaAdp, amountCents: 27000 });
  assert.deepEqual([where(await page(owner, 'verona'), 'Ana')![0], person(await page(owner, 'verona'), 'Ana').byHand], ['adp', undefined]);
});

/** A lead and a front desk login that have only this school. */
const onlyAt = (school: string) => [
  w.login({ role: 'staff', platformRole: 'school_lead', email: 'one@example.test', locationIds: [school], canFinance: true, access: { revenue: true, billing: true, settings: true } }),
  w.login({ role: 'staff', platformRole: 'front_desk', email: 'front@example.test', locationIds: [school], canFinance: false, access: { pos: true } }),
];

test('at Go Ninja only the plans of the school itself make a card', async () => {
  const ana = await kid('Ana', 'Secret Verona Camp Deal', 12345, 'monthly', { location: 'goninjaV' });
  await addPlan(ana, 'Standard', 0, 'monthly', { schedule: false, location: 'goninjaW' });
  const ben = await kid('Ben', 'Another Secret Deal', 12345, 'monthly', { location: 'goninjaV' });
  await addPlan(ben, 'Zebra After School', 30000, 'monthly', { location: 'goninjaW' });
  for (const who of [...onlyAt('goninjaW'), owner]) {
    const view = await page(who, 'goninjaW');
    assert.deepEqual(view.cards.map((row: any) => [row.name, row.members]), [['Zebra After School', 1]]);
    assert.deepEqual(view.notPlaced.map((row: any) => [row.name, first(row.people)]), [['', ['Ana']]]);
    if (who !== owner) {
      assert.doesNotMatch(JSON.stringify(view), /secret|123\.45|12345/i);
      assert.ok(person(view, 'Ana').notes.includes('Also has a membership at another school'));
    }
  }
  assert.match(JSON.stringify(person(await page(owner, 'goninjaW'), 'Ana').notes), /Secret Verona Camp Deal \$123\.45 a month, at/, 'a login with both schools still reads it');
  assert.deepEqual((await page(owner, 'goninjaV')).cards.map((row: any) => row.name).sort(), ['Another Secret Deal', 'Secret Verona Camp Deal']);
});

test('a membership only another school sells makes no card here, whoever was placed in it there', async () => {
  const sell = (school: string) => w.pool.query(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ($1, 'Secret Adults', 'taekwondo', 14000, 'every_4_weeks', true)`, [school]);
  await sell('verona');
  const both = async (name: string, planName: string) => { const one = await kid(name, planName, 12345, FOUR, { location: 'verona' }); await addPlan(one, 'Standard', 0, 'monthly', { schedule: false }); return one; };
  const [ana, ben] = [await both('Ana', 'Odd deal'), await both('Ben', 'Supplemental payment')];
  assert.equal((await place({ name: 'Odd deal', category: 'own:secret adults' }, owner, 'verona')).status, 200);
  assert.equal((await place({ members: [{ memberId: ben.member, category: 'own:secret adults' }] }, owner, 'verona')).status, 200);
  assert.equal(card(await page(owner, 'verona'), 'own:secret adults').members, 2);
  for (const who of [...onlyAt('waunakee'), owner]) {
    const view = await page(who);
    assert.deepEqual([view.cards.filter((row: any) => row.key.startsWith('own:')), view.notPlaced.map((row: any) => [row.name, first(row.people)])], [[], [['', ['Ana', 'Ben']]]]);
    assert.equal(person(view, 'Ben').byHand, undefined);
    if (who !== owner) assert.doesNotMatch(JSON.stringify(view), /secret|odd deal|supplemental/i);
  }
  // Once this school sells it too, it is a membership here.
  await sell('waunakee');
  assert.deepEqual(first(card(await page(), 'own:secret adults').other[0].people), ['Ana', 'Ben']);
  // A new name on the price list does not lose who the school placed itself.
  await w.pool.query(`update plans set name = 'Grown-ups' where name = 'Secret Adults'`);
  assert.deepEqual([where(await page(owner, 'verona'), 'Ben')![0], where(await page(), 'Ben')], ['own:secret adults', ['not placed']]);
  assert.ok(ana.member);
});

test('Fitboxing next to a plan with no name waits to be placed, with the suggestion for that plan', async () => {
  const paid = (one: Kid, on: string, words: string) => w.pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, status, kind, payment_class, description) values ('waunakee', $1, $2, $3, $4::date, 6900, 'paid', 'recurring', 'Recurring', $5)`,
    [one.gymdesk, one.member, `ref-${one.name}-${on}`, on, words]);
  const ana = await kid('Ana', 'LVLUP Fitboxing : Unlimited', 6900, 'monthly');
  await addPlan(ana, 'Standard', 0, 'monthly', { schedule: false });
  await paid(ana, ago(60), 'Grandfathered Monthly LEGACY Membership');
  await paid(ana, ago(3), 'LVLUP Fitboxing : Unlimited');
  const ben = await kid('Ben', 'LVLUP Fitboxing : Unlimited', 6900, 'monthly');
  await addPlan(ben, 'Standard', 21500, 'monthly');
  await paid(ben, ago(3), 'LVLUP Fitboxing : Unlimited');
  const cal = await kid('Cal', 'LVLUP Fitboxing : Unlimited', 6900, 'monthly');
  await addPlan(cal, 'Competition Team', 5000, 'monthly');
  const view = await page();
  assert.deepEqual(view.notPlaced.map((row: any) => [row.key, first(row.people)]), [['', ['Ana', 'Ben']]], 'never under the Fitboxing name, where one press would place every Fitboxing student');
  assert.deepEqual([person(view, 'Ana').suggestion.category, person(view, 'Ana').suggestion.sure], ['legacy', true]);
  assert.deepEqual(person(view, 'Ana').notes, ['No bill here', 'Also LVLUP Fitboxing : Unlimited $69.00 a month']);
  assert.deepEqual([person(view, 'Ben').suggestion, person(view, 'Ben').notes], [undefined, ['$215.00 a month', 'Also LVLUP Fitboxing : Unlimited $69.00 a month']], 'what they paid for Fitboxing says nothing about the other bill');
  assert.deepEqual(where(view, 'Cal'), ['fitboxing', '6900 monthly'], 'a team fee has a name');
  assert.equal((await place({ suggested: true, members: [{ memberId: ana.member, category: 'legacy' }] })).body.placed, 1);
  assert.equal((await place({ members: [{ memberId: ben.member, category: 'standard', was: null }] })).status, 200);
  let then = await page();
  assert.deepEqual([where(then, 'Ana'), where(then, 'Ben')], [['legacy', 'no bill'], ['standard', '21500 monthly']]);
  assert.deepEqual(person(then, 'Ben').notes, ['Also LVLUP Fitboxing : Unlimited $69.00 a month']);
  // Staff can also say Fitboxing is all it is. The other bill is still not the price of it.
  assert.equal((await place({ members: [{ memberId: ben.member, category: 'fitboxing', was: 'standard' }] })).status, 200);
  then = await page();
  assert.deepEqual([where(then, 'Ben'), person(then, 'Ben').notes], [['fitboxing', '6900 monthly'], ['Also No membership name $215.00 a month']]);
});

test('something bought once is never a sure suggestion, and does not hide the tuition before it', async () => {
  const [ana, ben] = [await noBill('Ana'), await noBill('Ben')];
  const paid = (one: Kid, on: string, kind: string, words: string) => w.pool.query(
    `insert into imported_payments (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, status, kind, payment_class, description) values ('waunakee', $1, $2, $3, $4::date, 9000, 'paid', lower($5), $5, $6)`,
    [one.gymdesk, one.member, `ref-${one.name}-${on}`, on, kind, words]);
  await paid(ana, ago(120), 'Recurring', 'Tiger Leaders Team Fees');
  await paid(ana, ago(10), 'Other', 'Leadership uniform');
  await paid(ben, ago(10), 'Other', 'Basic sparring gear set');
  const view = await page();
  assert.deepEqual([person(view, 'Ana').suggestion.category, person(view, 'Ana').suggestion.sure], ['tiger_leaders', true]);
  assert.deepEqual([person(view, 'Ben').suggestion.category, person(view, 'Ben').suggestion.sure], ['standard', false]);
  assert.equal((await place({ suggested: true, members: [{ memberId: ben.member, category: 'standard' }] })).body.placed, 0);
});

test('a bill with no name is part of what somebody pays next to an add-on', async () => {
  const ana = await kid('Ana', 'Standard', 21500);
  await addPlan(ana, 'LVLUP - ADP Add-On', 5500);
  const view = await page();
  assert.deepEqual(where(view, 'Ana'), ['adp', 'sale'], '$215 and $55 are the $270 for sale');
  assert.deepEqual(person(view, 'Ana').notes, ['No membership name $215.00 every 4 weeks + LVLUP - ADP Add-On $55.00 every 4 weeks']);
});

test('a bill that is not joined to a membership never hides the name of one', async () => {
  const loose = (one: Kid, planName: string, cents: number) => w.pool.query(
    `insert into imported_billing_schedules (location_id, merchant_location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, payment_method_type, gymdesk_next_bill_on, crm_next_bill_on)
     values ('waunakee', 'waunakee', $1, null, $2, $3, 'every_4_weeks', 'active', 'card', '2027-01-01', '2027-01-01')`, [one.gymdesk, planName, cents]);
  const ana = await kid('Ana', 'Legacy Training Team', 0, FOUR, { schedule: false });
  await loose(ana, 'Black Belt Journey — Flex', 22000);
  const ben = await kid('Ben', 'Black Belt Journey — Flex', 0, FOUR, { schedule: false });
  await loose(ben, 'Black Belt Journey — Flex Fees', 22000);
  const cal = await noBill('Cal');
  await loose(cal, 'Tiger Leaders Team', 24000);
  const dee = await kid('Dee', 'Black Belt Journey — Flex', 22000);
  await addPlan(dee, 'Legacy Upgrade', 3000, FOUR, { schedule: false });
  await loose(dee, 'Legacy Upgrade Fees', 3000);
  const view = await page();
  assert.deepEqual(where(view, 'Ana'), ['legacy', '22000 every_4_weeks']);
  assert.deepEqual(person(view, 'Ana').notes, ['Black Belt Journey — Flex $220.00 every 4 weeks + Legacy Training Team (no bill here)']);
  assert.deepEqual([where(view, 'Ben'), person(view, 'Ben').notes], [['standard', 'sale'], []], 'one membership and its own bill are one line');
  assert.deepEqual([where(view, 'Cal'), person(view, 'Cal').notes], [['tiger_leaders', '24000 every_4_weeks'], []]);
  assert.deepEqual(where(view, 'Dee'), ['legacy', '25000 every_4_weeks']);
});

test('a page left open does not undo what somebody else placed, and a whole row skips who has left', async () => {
  const kids = [await noBill('Ana'), await noBill('Ben'), await noBill('Cal'), await noBill('Dee')];
  const [ana, ben, cal, dee] = kids;
  assert.equal((await place({ members: [{ memberId: ben.member, category: 'legacy', was: null }] })).status, 200);
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [cal.membership]);
  const all = await place({ whole: true, members: kids.map(one => ({ memberId: one.member, category: 'standard', was: null })) });
  assert.deepEqual([all.status, all.body.placed, all.body.kept, all.body.gone], [200, 2, 1, 1]);
  assert.deepEqual([...all.body.memberIds as string[]].sort(), [ana.member, dee.member].sort());
  const view = await page();
  assert.deepEqual(['Ana', 'Ben', 'Dee'].map(name => where(view, name)![0]), ['standard', 'legacy', 'standard']);
  const one = await place({ members: [{ memberId: ben.member, category: 'standard', was: null }] });
  assert.deepEqual([one.status, (one.body as any).error.code], [409, 'moved_since']);
  // Taking the row back leaves out whoever was moved after it.
  assert.equal((await place({ members: [{ memberId: dee.member, category: 'adp', was: 'standard' }] })).status, 200);
  const back = await place({ whole: true, members: [ana, dee].map(row => ({ memberId: row.member, category: null, was: 'standard' })) });
  assert.deepEqual([back.body.placed, back.body.kept], [1, 1]);
  const after = await page();
  assert.deepEqual(['Ana', 'Ben', 'Dee'].map(name => where(after, name)![0]), ['not placed', 'legacy', 'adp']);
  // The same for a plan name.
  await kid('Eli', 'Supplemental payment', 2500);
  assert.equal((await place({ name: 'Supplemental payment', category: 'standard', was: null })).status, 200);
  assert.equal((await place({ name: 'Supplemental payment', category: 'adp', was: null })).status, 409);
  assert.equal(where(await page(), 'Eli')![0], 'standard');
});

test('large saves at the same moment in opposite order all finish', async () => {
  const ids: string[] = (await w.rows(
    `with f as (insert into families (display_name) select 'Many ' || n from generate_series(1, 120) n returning id),
          p as (insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', 'Standard', 'taekwondo', 0, 'monthly') returning id),
          m as (insert into members (family_id, location_id, first_name, last_name, status) select id, 'waunakee', 'Many', 'Sample', 'active' from f returning id, family_id),
          s as (insert into memberships (family_id, location_id, plan_id, status, biller, started_on, anchor_on) select f.id, 'waunakee', p.id, 'active', 'gymdesk', '2025-01-01', '2025-01-01' from f, p returning id, family_id)
     insert into membership_members (membership_id, member_id) select s.id, m.id from s join m on m.family_id = s.family_id returning member_id::text as id`)).map(row => row.id);
  assert.equal(ids.length, 120);
  const save = (list: string[], category: string) => place({ members: list.map(memberId => ({ memberId, category })) });
  const out = (await Promise.all(Array.from({ length: 16 }, (_, i) => save(i % 2 ? ids : [...ids].reverse(), i % 2 ? 'adp' : 'standard')))).map(row => row.status);
  assert.deepEqual(out, Array(16).fill(200));
  assert.equal((await w.one('select count(distinct category)::int as n from member_categories')).n, 1);
});

test('a login that does not see money gets only what is for sale, and no old price can be read next to a name', async () => {
  await kid('Ana', 'Supplemental payment', 2577);
  const list = async (who: string, school = 'waunakee') => (await w.call(who, 'GET', '/v1/enroll/memberships?locationId=' + school)).body as any;
  const seen = await list(desk);
  assert.deepEqual(seen.plans.map((row: any) => row.id).sort(), Object.values(ids).sort());
  assert.doesNotMatch(JSON.stringify(seen), /2577|25\.77/);
  assert.ok((await list(owner)).plans.some((row: any) => row.priceCents === 2577));
  // Nothing is for sale at Go Ninja, so the desk enrolls from the old list, as before.
  await kid('Ben', 'After School', 30000, 'monthly', { location: 'goninjaW' });
  assert.equal((await list(desk, 'goninjaW')).plans.length, (await list(owner, 'goninjaW')).plans.length);
});
