/** Every date here is far ahead or long past, so the day the test runs does not matter.
 * The price sheet through the Worker: migration 306 and its undo, the switch, who may read it, and that every
 * amount is the one saved in the catalog. A local database, invented prices and nobody's name. */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { FEATURE_KEYS } from '../src/feature-flags.ts';
import { migrate } from '../src/migrate.ts';
import { LEGACY_CENTS, upgradeTuitionCents } from '../src/upgrade-rules.ts';
import { handleWorkerRequest } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

const NAME = 'crm_price_sheet_test';
const SECRET = 'test-only-secret';
const UP = readFileSync(new URL('../migrations/306_price_sheet.sql', import.meta.url), 'utf8');
const DOWN = readFileSync(new URL('../migrations/undo/306_price_sheet.sql', import.meta.url), 'utf8');
let pool: pg.Pool;

async function plan(school: string, name: string, cents: number, interval: string, more: { offered?: boolean; group?: string; perWeek?: number | null; program?: string } = {}) {
  await pool.query(`insert into plans (location_id, name, program, amount_cents, interval, offered) values ($1, $2, $3, $4, $5::plan_interval, $6)`,
    [school, name, more.program || 'taekwondo', cents, interval, more.offered !== false]);
  if (more.group) {
    await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key($1), $1, $2, $3)
      on conflict (name_key) do update set plan_group = excluded.plan_group, per_week = excluded.per_week`, [name, more.group, more.perWeek ?? null]);
  }
}

before(async () => {
  bootstrapDatabase(NAME);
  pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:${process.env.PGPORT || '5432'}/${NAME}` });
  await migrate(pool);
  await pool.query(`delete from plans`);
  // Waunakee: Standard in two sizes, each with three ways to pay. Only the plain name is on the class limits list.
  await plan('waunakee', '2027 Black Belt Journey', 22400, 'every_4_weeks', { group: 'standard', perWeek: 2 });
  await plan('waunakee', '2027 Black Belt Journey - 6 months prepaid', 131040, 'every_6_months');
  await plan('waunakee', '2027 Black Belt Journey - 12 months prepaid', 247520, 'yearly');
  await plan('waunakee', '2027 Standard 3x Membership', 26900, 'every_4_weeks', { group: 'standard', perWeek: 3 });
  await plan('waunakee', '2027 Standard 3x Membership - 6 months prepaid', 157365, 'every_6_months');
  await plan('waunakee', '2027 Standard 3x Membership - 12 months prepaid', 297245, 'yearly');
  await plan('waunakee', '2027 Mini-Tigers', 11900, 'monthly', { program: 'mini_tigers' });
  await plan('waunakee', '2027 Athlete Development Program', 27900, 'every_4_weeks', { group: 'adp' });
  await plan('waunakee', '2027 Tiger Leaders', 24900, 'every_4_weeks', { group: 'tigers' });
  await plan('waunakee', '2027 Legacy', 28900, 'every_4_weeks', { group: 'legacy' });
  await plan('waunakee', 'Fitboxing', 9900, 'monthly', { group: 'fitboxing' });
  await plan('waunakee', 'Competition Team', 15000, 'prepaid_term', { group: 'competition', offered: false });
  // An old price somebody still pays. It is active and not for sale.
  await plan('waunakee', 'Grandfathered Monthly Standard', 18900, 'monthly', { offered: false, group: 'standard', perWeek: 2 });
  // Verona sells one size only.
  await plan('verona', '2027 Black Belt Journey', 20900, 'every_4_weeks', { group: 'standard', perWeek: 2 });
  await pool.query(`insert into intro_credit_settings (location_id, is_on, amount_cents) values ('waunakee', true, 10000) on conflict (location_id) do update set is_on = true, amount_cents = 10000`);
  await pool.query(`insert into events (location_id, name, event_type, starts_on, price_cents, published) values
    ('waunakee', 'Cycle 1 belt test', 'belt_test', '2099-02-12', 6500, true), ('waunakee', 'Spring Invitational', 'tournament', '2099-03-20', 6000, true),
    ('waunakee', 'Last year''s test', 'belt_test', '2000-10-02', 5500, true)`);
  // Go Ninja Waunakee.
  await pool.query(`delete from gn_price_steps; delete from gn_prices`);
  await pool.query(`insert into gn_prices (location_id, kind, from_day, cents, after_school_cents) values
    ('goninjaW', 'summer_week', '2000-01-01', 29900, null), ('goninjaW', 'summer_week', '2099-07-26', 31900, null),
    ('goninjaW', 'no_school_day', '2000-01-01', 7000, 3500), ('goninjaW', 'parent_night_out', '2000-01-01', 3500, null)`);
  await pool.query(`insert into gn_price_steps (location_id, kind, until_day, percent_off) values ('goninjaW', 'summer_week', '2099-02-28', 10)`);
  const session = async (kind: string, name: string, first: string, days: number, own: number | null = null, ages: [number, number] | null = null) => {
    const id = (await pool.query(`insert into gn_sessions (location_id, kind, name, spots, book_open, price_cents, min_age, max_age, created_by, updated_by) values ('goninjaW', $1, $2, 40, true, $3, $4, $5, 'x', 'x') returning id`,
      [kind, name, own, ages?.[0] ?? null, ages?.[1] ?? null])).rows[0].id;
    for (let i = 0; i < days; i += 1) {
      await pool.query(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ($1, $2::date + $3::int, '09:00', '16:00')`, [id, first, kind === 'movement_academy' ? i * 7 : i]);
    }
  };
  await session('summer_week', 'Summer Camp Week 1', '2099-06-14', 5);
  await session('summer_week', 'Summer Camp Week 2', '2099-06-21', 5);
  await session('summer_week', 'Summer Camp Week 7', '2099-07-26', 5);
  await session('no_school_day', 'No School Day Camp', '2099-01-18', 1);
  await session('parent_night_out', 'Parent Night Out', '2099-01-22', 1);
  await session('movement_academy', 'Ninja Minis, Tuesdays', '2099-01-05', 8, 13900, [5, 7]);
  await session('movement_academy', 'Ninja Juniors, Thursdays', '2099-01-07', 8, 15900, [8, 12]);
  await session('summer_week', 'Last summer', '2000-06-15', 5);
  await pool.query(`insert into gn_after_school (location_id) values ('goninjaW') on conflict (location_id) do nothing`);
  await pool.query(`update party_packages set active = false where location_id = 'goninjaW'`);
  await pool.query(`insert into party_packages (location_id, name, duration_min, price_cents, deposit_cents, active) values ('goninjaW', 'Ninja Party', 105, 31900, 0, true)`);
});
after(async () => { await pool.end(); });

type Who = { owner?: boolean; schools?: string[]; role?: string };
async function get(path: string, who: Who = {}) {
  const token = await signToken({
    role: who.role || (who.owner ? 'admin' : 'staff'), platformRole: who.owner ? 'owner' : 'front_desk', email: 'desk@example.test', locationIds: who.owner ? [] : who.schools || ['waunakee', 'goninjaW'],
    familyIds: [], memberId: null, canFinance: !!who.owner,
  } as never, SECRET);
  const res = await handleWorkerRequest(new Request('https://crm.test' + path, { headers: { authorization: 'Bearer ' + token } }),
    { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as never, undefined, { pool });
  return { status: res.status, body: await res.json() as any };
}
const sheet = (school: string, who?: Who) => get('/v1/desk/price-sheet?locationId=' + school, who);
const rows = async () => (await pool.query('select key, enabled from crm_feature_flags order by key')).rows;
const allowed = async () => String((await pool.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'crm_feature_flags_key_check'`)).rows[0].def).match(/'[a-z0-9_]+'/g)!.map(one => one.slice(1, -1)).sort();

test('the switch starts off: the Worker says so and no price leaves', async () => {
  assert.ok((FEATURE_KEYS as readonly string[]).includes('price_sheet'));
  assert.equal((await rows()).find(row => row.key === 'price_sheet').enabled, false);
  assert.equal((await get('/v1/crm-flags')).body.flags.price_sheet, false);
  const off = await sheet('waunakee', { owner: true });
  assert.equal(off.status, 404);
  assert.equal(off.body.error.code, 'price_sheet_off');
  assert.doesNotMatch(JSON.stringify(off.body), /22400|cents/);
});

test('306 twice changes nothing, keeps a name another file added, and the undo takes only this switch', async () => {
  await pool.query(`alter table crm_feature_flags drop constraint crm_feature_flags_key_check`);
  await pool.query(`alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (${[...(await rows()).map(row => row.key), 'some_other_switch'].map(key => `'${key}'`).join(', ')}))`);
  const before = await rows();
  const names = await allowed();
  await pool.query(UP);
  await pool.query(UP);
  assert.deepEqual(await rows(), before);
  assert.ok((await allowed()).includes('some_other_switch'));
  await pool.query(DOWN);
  await pool.query(DOWN);
  assert.deepEqual(await rows(), before.filter(row => row.key !== 'price_sheet'));
  assert.deepEqual(await allowed(), names.filter(name => name !== 'price_sheet'));
  assert.equal((await sheet('waunakee', { owner: true })).status, 404, 'off when the row is gone');
  await pool.query(UP);
  assert.equal((await rows()).find(row => row.key === 'price_sheet').enabled, false);
});

test('on: Standard is a grid of sizes by ways to pay, read from the catalog', async () => {
  await pool.query(`update crm_feature_flags set enabled = true where key = 'price_sheet'`);
  const { status, body } = await sheet('waunakee');
  assert.equal(status, 200);
  assert.equal(body.side, 'lvlup');
  const { standard } = body.lvlup;
  assert.deepEqual(standard.sizes.map((size: any) => [size.name, size.perWeek]), [['Standard 2x', 2], ['Standard 3x', 3]]);
  assert.deepEqual(standard.sizes[1].includes, ['3 classes a week', 'Regular classes', 'No Athlete Development classes']);
  assert.deepEqual(standard.ways.map((way: any) => [way.name, ...way.cells.map((cell: any[]) => cell.map(one => one.cents))]), [
    ['Every 4 weeks', [22400], [26900]], ['6 months, paid up front', [131040], [157365]], ['12 months, paid up front', [247520], [297245]],
  ]);
  // The percent is worked out from the two saved prices: 6.5 and 13 payments every 4 weeks.
  assert.deepEqual(standard.ways[1].cells[0][0].off, { percent: 10, cents: 14560, against: 'every 4 weeks', payments: 6.5 });
  assert.deepEqual(standard.ways[2].cells[1][0].off, { percent: 15, cents: 52455, against: 'every 4 weeks', payments: 13 });
  assert.equal(standard.ways[0].cells[0][0].off, null);
  // An old price is nowhere on the sheet.
  assert.doesNotMatch(JSON.stringify(body), /Grandfathered|18900/);
  assert.deepEqual(body.lvlup.miniTigers.map((one: any) => [one.name, one.ways[0].cents, one.ways[0].pays]), [['Mini-Tigers', 11900, 'a month']]);
  assert.deepEqual(body.lvlup.extras.map((one: any) => one.name).sort(), ['Competition Team', 'Fitboxing']);
});

test('a new size in the catalog is a new column, with no change to the code', async () => {
  await plan('verona', '2027 Standard 3x Membership', 25400, 'every_4_weeks', { group: 'standard', perWeek: 3 });
  const { body } = await sheet('verona', { schools: ['verona'] });
  assert.deepEqual(body.lvlup.standard.sizes.map((size: any) => size.name), ['Standard 2x', 'Standard 3x']);
  assert.deepEqual(body.lvlup.standard.ways[0].cells.map((cell: any[]) => cell[0].cents), [20900, 25400]);
  await pool.query(`update plans set offered = false where location_id = 'verona' and name like '%3x%'`);
  assert.deepEqual((await sheet('verona', { schools: ['verona'] })).body.lvlup.standard.sizes.map((size: any) => size.name), ['Standard 2x']);
});

test('upgrades are the amounts the upgrade step charges, with who may take money off', async () => {
  const { body } = await sheet('waunakee');
  const by = Object.fromEntries(body.lvlup.upgrades.map((up: any) => [up.kind, up]));
  assert.deepEqual([by.adp.feeCents, by.adp.add, by.adp.staffOffMaxCents], [34900, { monthlyCents: 6000, fourWeekCents: 5500 }, 10000]);
  assert.deepEqual([by.tiger_leaders.feeCents, by.tiger_leaders.add, by.tiger_leaders.staffOffMaxCents], [34900, { monthlyCents: 3000, fourWeekCents: 2500 }, 10000]);
  // Legacy has its own price for each rhythm, the same two the upgrade step charges.
  assert.deepEqual([by.legacy.fourWeekCents, by.legacy.monthlyCents], [LEGACY_CENTS.every_4_weeks, LEGACY_CENTS.monthly]);
  assert.deepEqual([upgradeTuitionCents('legacy', 'every_4_weeks', 22400), upgradeTuitionCents('legacy', 'monthly', 18900)], [28900, 29900]);
  assert.deepEqual([by.legacy.feeCents, by.legacy.add, by.legacy.fourWeekCents, by.legacy.monthlyCents, by.legacy.staffOffMaxCents, by.legacy.feeOff], [20000, null, 28900, 29900, 0, 'An owner only']);
  assert.equal(by.adp.forSale[0].ways[0].cents, 27900);
  assert.deepEqual(by.adp.promos, []);
});

test('the Tiger Leaders card shows only at a school that sells Tiger Leaders', async () => {
  const kinds = async (school: string) => (await sheet(school, { schools: [school] })).body.lvlup;
  assert.deepEqual((await kinds('waunakee')).upgrades.map((up: any) => up.kind), ['adp', 'tiger_leaders', 'legacy']);
  assert.deepEqual((await kinds('waunakee')).tigerLeaderToAdp, { monthlyCents: 3000, fourWeekCents: 3000 });
  // Verona has no Tiger Leaders membership in this catalog, and an old one that is not for sale does not count.
  await plan('verona', 'Tiger Leaders 2026', 20900, 'every_4_weeks', { group: 'tigers', offered: false });
  const none = await kinds('verona');
  assert.deepEqual(none.upgrades.map((up: any) => up.kind), ['adp', 'legacy']);
  assert.equal(none.tigerLeaderToAdp, null);
  assert.doesNotMatch(JSON.stringify(none), /Tiger Leaders/);
  await plan('verona', '2027 Tiger Leaders', 22900, 'every_4_weeks', { group: 'tigers' });
  assert.deepEqual((await kinds('verona')).upgrades.map((up: any) => up.kind), ['adp', 'tiger_leaders', 'legacy']);
  await pool.query(`delete from plans where location_id = 'verona' and name like '%Tiger Leaders%'`);
});

test('a promotion that runs today shows on its upgrade, once its table and switch are there', async () => {
  await pool.query(`create table if not exists upgrade_promos (name text, programs text[], fee_off_cents integer, months_off smallint, starts_on date, ends_on date, active boolean)`);
  await pool.query(`insert into upgrade_promos values ('New Year upgrade', '{adp,tiger_leaders}', 10000, 1, '2000-12-01', '2099-01-31', true), ('Over', '{adp}', 5000, 0, null, '2000-11-30', true), ('Off', '{legacy}', 5000, 0, null, null, false)`);
  const key = `alter table crm_feature_flags drop constraint crm_feature_flags_key_check`;
  const names = await allowed();
  await pool.query(key);
  assert.deepEqual((await sheet('waunakee')).body.lvlup.upgrades[0].promos, [], 'no switch row: none');
  await pool.query(`insert into crm_feature_flags (key, enabled, note) values ('upgrade_promos', true, 'x')`);
  const ups = (await sheet('waunakee')).body.lvlup.upgrades;
  assert.deepEqual(ups[0].promos, [{ name: 'New Year upgrade', feeOffCents: 10000, billsAtOldPrice: 1, from: '2000-12-01', until: '2099-01-31' }]);
  assert.equal(ups[1].promos.length, 1);
  assert.deepEqual(ups[2].promos, []);
  await pool.query(`delete from crm_feature_flags where key = 'upgrade_promos'`);
  await pool.query(`alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (${names.map(name => `'${name}'`).join(', ')}))`);
});

test('the family discount, the intro credit, the card fee and the calendar come from what is saved', async () => {
  const { body } = await sheet('waunakee');
  assert.deepEqual(body.lvlup.familyDiscount, { percentOff: 30, fromMember: 3 });
  assert.deepEqual(body.lvlup.introCredit, { name: 'Same-day intro credit', on: true, cents: 10000 });
  assert.deepEqual(body.lvlup.cardFee, { added: true, cardBps: 290, cardFixedCents: 0, bankBps: 80, bankFixedCents: 0 });
  assert.deepEqual(body.lvlup.events.map((one: any) => [one.name, one.cents]), [['Cycle 1 belt test', 6500], ['Spring Invitational', 6000]]);
  assert.deepEqual(body.lvlup.ataFee, { name: 'ATA sign-up fee', cents: 500, kept: true, once: true });
  await pool.query(`update family_discount_rules set percent_off = 35 where location_id = 'waunakee'`);
  assert.equal((await sheet('waunakee')).body.lvlup.familyDiscount.percentOff, 35);
  await pool.query(`update family_discount_rules set percent_off = 30 where location_id = 'waunakee'`);
});

test('what does not match is said to a login that sees money, and to nobody else', async () => {
  assert.deepEqual((await sheet('waunakee')).body.lvlup.checks, []);
  const { checks } = (await sheet('waunakee', { owner: true })).body.lvlup;
  assert.ok(!checks.some((line: string) => /^Legacy/.test(line)), 'the catalog and the upgrade step agree on $289: ' + checks.join('\n'));
  await pool.query(`update plans set amount_cents = 29900 where location_id = 'waunakee' and name = '2027 Legacy'`);
  assert.ok((await sheet('waunakee', { owner: true })).body.lvlup.checks.some((line: string) => /Legacy: the catalog sells "2027 Legacy" at \$299 every 4 weeks\. The upgrade step sets \$289\./.test(line)));
  await pool.query(`update plans set amount_cents = 28900 where location_id = 'waunakee' and name = '2027 Legacy'`);
  assert.ok(checks.some((line: string) => /family enrollment.*10% off the 2nd child and 20% off the 3rd/.test(line)));
  assert.ok(!checks.some((line: string) => /Athlete Development: the catalog/.test(line)), 'ADP is Standard 2x plus $55');
  await pool.query(`update family_discount_rules set percent_off = 25 where location_id = 'waunakee'`);
  assert.ok((await sheet('waunakee', { owner: true })).body.lvlup.checks.some((line: string) => /the school's rule is 25% off\. The billing code has 30%/.test(line)));
  await pool.query(`update family_discount_rules set percent_off = 30 where location_id = 'waunakee'`);
});

test('Go Ninja: camps, days, nights, classes, After School and parties at their saved prices', async () => {
  const { status, body } = await sheet('goninjaW');
  assert.equal(status, 200);
  assert.equal(body.side, 'goninja');
  assert.equal(body.lvlup, undefined);
  const by = Object.fromEntries(body.goninja.programs.map((one: any) => [one.kind, one]));
  assert.deepEqual(by.summer_week.lines.map((line: any) => [line.count, line.fullCents, line.todayCents]), [[2, 29900, 26910], [1, 31900, 28710]]);
  assert.equal(by.summer_week.early.words, '10% off through Feb 28, 2099');
  assert.deepEqual(by.no_school_day.lines.map((line: any) => [line.fullCents, line.afterSchoolCents]), [[7000, 3500]]);
  assert.deepEqual(by.parent_night_out.lines.map((line: any) => line.fullCents), [3500]);
  assert.deepEqual(by.movement_academy.lines.map((line: any) => [line.names[0], line.fullCents, line.ages]), [['Ninja Minis, Tuesdays', 13900, 'ages 5 to 7'], ['Ninja Juniors, Thursdays', 15900, 'ages 8 to 12']]);
  assert.doesNotMatch(JSON.stringify(body), /Last summer/);
  const saved = (await pool.query(`select weekly_cents, lvlup_off_cents, sibling_off_cents, signup_fee_cents from gn_after_school`)).rows[0];
  assert.equal(body.goninja.afterSchool.weeklyCents, saved.weekly_cents);
  assert.equal(body.goninja.afterSchool.lvlupMemberCents, saved.weekly_cents - saved.lvlup_off_cents);
  assert.equal(body.goninja.afterSchool.signupFeeCents, saved.signup_fee_cents);
  assert.deepEqual([body.goninja.party.cents, body.goninja.party.includedChildren, body.goninja.party.extraChildCents], [31900, 20, 500]);
  assert.ok((await sheet('goninjaW', { owner: true })).body.goninja.checks.some((line: string) => /booking price is \$319\. The older party pages have \$299/.test(line)));
});

test('only staff, and only at their own schools', async () => {
  assert.equal((await sheet('verona')).status, 404);
  assert.equal((await sheet('nowhere')).status, 404);
  assert.equal((await sheet('waunakee', { role: 'guardian' })).status, 403);
  const res = await handleWorkerRequest(new Request('https://crm.test/v1/desk/price-sheet?locationId=waunakee'), { AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1' } as never, undefined, { pool });
  assert.equal(res.status, 401);
});

test('the answers the pictures are drawn from', async t => {
  const out = process.env.PRICE_SHEET_OUT;
  if (!out) return t.skip('set PRICE_SHEET_OUT to a folder to write them');
  mkdirSync(out, { recursive: true });
  await pool.query(`create table if not exists upgrade_promos (name text, programs text[], fee_off_cents integer, months_off smallint, starts_on date, ends_on date, active boolean)`);
  await pool.query(`alter table crm_feature_flags drop constraint crm_feature_flags_key_check`);
  await pool.query(`insert into crm_feature_flags (key, enabled, note) values ('upgrade_promos', true, 'x') on conflict (key) do update set enabled = true`);
  // Dates a person would see this winter, only for the pictures.
  for (const [table, column] of [['gn_session_days', 'on_day'], ['gn_price_steps', 'until_day'], ['gn_prices', 'from_day'], ['events', 'starts_on'], ['upgrade_promos', 'ends_on']]) {
    await pool.query(`update ${table} set ${column} = (${column} - interval '72 years')::date where extract(year from ${column}) = 2099`);
  }
  writeFileSync(out + '/waunakee-owner.json', JSON.stringify((await sheet('waunakee', { owner: true })).body, null, 1));
  writeFileSync(out + '/waunakee.json', JSON.stringify((await sheet('waunakee')).body, null, 1));
  writeFileSync(out + '/verona.json', JSON.stringify((await sheet('verona', { schools: ['verona'] })).body, null, 1));
  writeFileSync(out + '/goninjaW.json', JSON.stringify((await sheet('goninjaW')).body, null, 1));
});
