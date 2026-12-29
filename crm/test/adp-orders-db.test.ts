/**
 * Automatic ADP orders on a real local database, through the real router: the website's door, the
 * match to one student, every gate, placing, hold, decline, take back, the Orders board and the
 * morning job. Invented people only. The fake card network and the fake mail service must stay silent.
 *
 * The test makes its own database and drops it by its exact name.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { adpDeskGuard, adpDeskMarks, handOver, runAdpDaily, WORDS } from '../src/adp-orders.ts';
import { runDailyJobs } from '../src/daily-jobs.ts';
import { handleDesk, insertDeskLine } from '../src/pos-fulfillment.ts';
import { finishPaidSales } from '../src/shop-sales.ts';
import { call, closeDesk, desk, gateway, login, openDesk, pool, TODAY } from './money-desk.ts';

const DB = 'crm_adp_orders_test';
const SECRET = 'door-secret-for-tests-only-0123456789abcdef';
const DOOR = '/v1/public/website/program-application';
const ITEMS = '/v1/public/website/adp-items';
const TAKEN = '{"ok":true,"taken":true}';

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(`select count(*)::int as n from ${sql}`, params)).rows[0].n);
const flag = (key: string, on: boolean) => pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]);
const good = async (res: Promise<{ status: number; body: any }>) => { const got = await res; assert.equal(got.status, 200, JSON.stringify(got.body)); return got.body; };
const refused = async (res: Promise<{ status: number; body: any }>, status: number, code: string, words?: RegExp | string) => {
  const got = await res;
  assert.deepEqual([got.status, got.body?.error?.code], [status, code], JSON.stringify(got.body));
  if (typeof words === 'string') assert.equal(got.body.error.message, words);
  else if (words) assert.match(got.body.error.message, words);
};
const never = async () => { throw new Error('the morning job reached a card or the network'); };

// Logins. A school lead and an owner whose role was given and whose email Google verified.
const lead = login({ email: 'lead@example.test', platformRole: 'school_lead', emailVerified: true });
const boss = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner', emailVerified: true });
const guessed = login({ email: 'guess@example.test', platformRole: 'school_lead', emailVerified: true, roleAssumed: true });
const giver = login({ email: 'giver@example.test', platformRole: 'front_desk', emailVerified: true });
const veronaLead = login({ email: 'verona.lead@example.test', platformRole: 'school_lead', emailVerified: true, locationIds: ['verona'] });
const veronaDesk = login({ email: 'verona.desk@example.test', platformRole: 'front_desk', emailVerified: true, locationIds: ['verona'] });
const eastDesk = login({ email: 'east.desk@example.test', platformRole: 'front_desk', emailVerified: true, locationIds: ['eastmad'] });
const deforestLead = login({ email: 'deforest.lead@example.test', platformRole: 'school_lead', emailVerified: true, locationIds: ['deforest'] });
const deforestDesk = login({ email: 'deforest.desk@example.test', platformRole: 'front_desk', emailVerified: true, locationIds: ['deforest'] });

let seq = 0;
const newKey = () => `adp-form-${String(++seq).padStart(12, '0')}`;
/** A name with no digit in it: the door keeps only the text before the first digit. */
const letters = (n: number) => { let out = ''; do { out = String.fromCharCode(97 + (n % 26)) + out; n = Math.floor(n / 26); } while (n > 0); return out; };
const years = (n: number, days = 0) => {
  const day = new Date(`${Number(TODAY.slice(0, 4)) - n}${TODAY.slice(4)}T12:00:00Z`);
  return new Date(day.getTime() + days * 86400000).toISOString().slice(0, 10);
};
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

let dragon = '';
let tee = '';
let weaponRule = '';
let uniformRule = '';
let people = 0;

type Kid = { id: string; first: string; last: string; name: string; email: string; family: string; membership: string | null; plan: string | null };

async function family(email: string | null, second: string | null = null): Promise<string> {
  const id = randomUUID();
  await pool.query(`insert into families (id) values ($1)`, [id]);
  if (email) {
    const guardian = (await one(`insert into guardians (email, secondary_email, first_name, last_name) values ($1, $2, 'Pat', 'Sample') returning id`, [email, second])).id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [id, guardian]);
  }
  return id;
}
/** The student is on this program: the plan name is the one the class rules know. */
async function onPlan(kid: { id: string; family: string }, planName: string, school = 'waunakee') {
  people += 1;
  const plan = randomUUID();
  const membership = randomUUID();
  const ref = 'adpg' + people;
  await pool.query(`insert into plans (id, location_id, name, program, amount_cents, interval) values ($1, $2, $3, 'taekwondo', 4000, 'monthly')`, [plan, school, 'Imported ' + ref]);
  await pool.query(`insert into memberships (id, family_id, plan_id, location_id, status, started_on, anchor_on, gymdesk_member_id) values ($1, $2, $3, $4, 'active', $5, $5, $6)`,
    [membership, kid.family, plan, school, addDays(TODAY, -90), ref]);
  await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membership, kid.id]);
  await pool.query(
    `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, gymdesk_next_bill_on, gymdesk_subscription_id) values ($1, $2, $3, $4, 4000, $5, $6)`,
    [school, ref, membership, planName, addDays(TODAY, 20), 'adps' + people]);
  return { membership, plan };
}
async function student(over: { plan?: string | null; school?: string; birth?: string | null; family?: string; email?: string; first?: string; last?: string } = {}): Promise<Kid> {
  people += 1;
  const email = over.email || `family.${letters(people)}@example.test`;
  const fam = over.family || await family(email);
  const id = randomUUID();
  const first = over.first || 'Kid' + letters(people);
  const last = over.last || 'Sample';
  await pool.query(`insert into members (id, family_id, location_id, first_name, last_name, status, birth_date) values ($1, $2, $3, $4, $5, 'active', $6)`,
    [id, fam, over.school || 'waunakee', first, last, over.birth ?? null]);
  const plan = over.plan === undefined ? 'Test ADP' : over.plan;
  const made = plan ? await onPlan({ id, family: fam }, plan, over.school || 'waunakee') : null;
  return { id, first, last, name: `${first} ${last}`, email, family: fam, membership: made?.membership || null, plan: made?.plan || null };
}

const formBody = (kid: { name: string; email: string }, over: Record<string, unknown> = {}) => ({
  key: newKey(), program: 'adp', school: 'waunakee', applicant: kid.name, email: kid.email, size: '3', nameOnUniform: 'SAMPLE', weaponSize: 'youth', ...over,
});
const post = (body: Record<string, unknown>, secret: string | null = SECRET) => call(secret == null ? '' : 'Bearer ' + secret, 'POST', DOOR, body);
/** Send a form through the door and return its id. */
async function send(kid: { name: string; email: string }, over: Record<string, unknown> = {}): Promise<string> {
  const body = formBody(kid, over);
  const got = await post(body);
  assert.deepEqual([got.status, JSON.stringify(got.body)], [200, TAKEN]);
  return String((await one(`select id::text as id from program_applications where request_key = $1`, [body.key])).id);
}
const press = (who: string, id: string, what: string, body: Record<string, unknown> = {}) => call(who, 'POST', `/v1/pro-shop/adp-orders/${id}/${what}`, body);
const listOf = async (who: string, query = '') => good(call(who, 'GET', `/v1/pro-shop/adp-orders${query}`));
const formOf = async (who: string, id: string, query = '') => {
  const all = await listOf(who, query);
  return all.applications.find((row: any) => row.id === id) || (await listOf(who, query ? query + '&show=done' : '?show=done')).applications.find((row: any) => row.id === id) || null;
};
const item = (form: any, name: string) => form.items.find((row: any) => row.item === name);
const states = async (id: string) => (await pool.query(`select item, state from adp_free_items where application_id = $1 order by item`, [id])).rows.map(row => `${row.item}:${row.state}`);
const autoPlace = (on: boolean) => pool.query(`update adp_order_settings set auto_place = $1`, [on]);
const shelf = async () => Number((await one(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [dragon]))?.qty ?? 0);
const setShelf = (qty: number) => pool.query(
  `insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', $2) on conflict (item_id, location_id) do update set qty = excluded.qty`, [dragon, qty]);
const lineOf = async (id: string, name: string) => one(
  `select l.id::text as id, l.status, l.kind, l.request_key, l.item_id::text as item_id, l.item_name, l.variant, l.note, l.buyer_name, l.qty, l.location_id
     from adp_free_items i join pro_shop_desk_lines l on l.id = i.desk_line_id where i.application_id = $1 and i.item = $2`, [id, name]);
const move = (who: string, ids: string[], status: string) => call(who, 'POST', '/v1/pro-shop/desk/status', { ids, status });

/** A form with every gate cleared by a school lead. With auto_place on, the last tap places both items. */
async function cleared(kid: Kid, over: Record<string, unknown> = {}): Promise<string> {
  const id = await send(kid, over);
  await good(press(lead, id, 'approve', { approve: true }));
  await good(press(lead, id, 'fee', { note: 'Paid at the desk by check' }));
  return id;
}

before(async () => {
  await openDesk(DB);
  await pool.query(`insert into web_doors (name, secret_sha256) values ('lvlupma.com', $1)`, [createHash('sha256').update(SECRET).digest('hex')]);
  const add = async (sku: string, name: string, category: string, cents: number, variants: string[]) => String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ($1, $2, 'lvlup', $3, 'Sample', $4, array['studio_pickup'], $5::jsonb, 1, 0) returning id::text as id`, [sku, name, category, cents, JSON.stringify(variants)])).id);
  dragon = await add('dragon', 'Combat Weapon Dragon', 'Weapons', 4500, ['Youth', 'Adult']);
  tee = await add('tee', 'Team Tee', 'Apparel', 2500, ['S', 'M']);
  for (const [name, group] of [['Test ADP', 'adp'], ['Test Tiger Leaders', 'tigers'], ['Test Standard', 'standard']]) {
    await pool.query(`insert into class_access_plans (name_key, name, plan_group, per_week) values (public.class_name_key($1), $1, $2, null) on conflict (name_key) do update set plan_group = excluded.plan_group`, [name, group]);
  }
  weaponRule = String((await one(`select id::text as id from shop_discount_rules where system_key = 'adp_weapon'`)).id);
  uniformRule = String((await one(`select id::text as id from shop_discount_rules where system_key = 'adp_uniform'`)).id);
  // What the owner does before the switch goes on: the rules get their items.
  await pool.query(`insert into shop_discount_rule_targets (rule_id, target, item_id) values ($1, 'item', $2)`, [weaponRule, dragon]);
  await pool.query(`insert into shop_discount_rule_targets (rule_id, target, custom_product, custom_style) values ($1, 'custom', 'uniform', 'ata-mid')`, [uniformRule]);
  await flag('shop_discounts', true);
  await flag('adp_auto_orders', true);
  await good(call(boss, 'POST', '/v1/pro-shop/discounts/givers', { email: 'giver@example.test' }));
  // The two Dragons, through the settings route.
  const saved = await good(call(boss, 'PUT', '/v1/pro-shop/adp-orders/settings', { weaponYouthItemId: dragon, weaponYouthVariant: 'Youth', weaponAdultItemId: dragon, weaponAdultVariant: 'Adult' }));
  assert.deepEqual([saved.settings.weaponYouth.ready, saved.settings.weaponAdult.ready, saved.message], [true, true, 'Saved.']);
});
after(async () => {
  assert.equal(gateway.sent.length, 0, 'no card was charged, refunded or voided');
  assert.equal(gateway.emails.length, 0, 'no email was sent');
  await closeDesk();
  execFileSync('psql', ['-h', process.env.PGHOST || '127.0.0.1', '-p', process.env.PGPORT || '5432', '-U', process.env.PGUSER || 'postgres', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DB};`], { stdio: 'pipe' });
});
beforeEach(async () => {
  for (const table of ['adp_free_items', 'program_applications', 'public_rate_events', 'job_runs']) await pool.query(`delete from ${table}`);
  await flag('shop_discounts', true);
  await flag('adp_auto_orders', true);
  await flag('upgrade_flow', false);
  await flag('shop_free_email', false);
  await pool.query(`update adp_order_settings set auto_place = true, stale_after_days = 60, weapon_youth_item_id = $1, weapon_youth_variant = 'Youth', weapon_adult_item_id = $1, weapon_adult_variant = 'Adult'`, [dragon]);
  await pool.query(`update shop_custom_prices set price_cents = 0 where product = 'uniform' and part = 'collar' and code = 'leadership'`);
  await setShelf(0);
});

// --- The door --------------------------------------------------------------------------------------

test('1. a wrong secret and a missing secret are 401 and write nothing', async () => {
  const kid = await student();
  for (const secret of ['wrong-secret-for-tests-only-0123456789abcdef', null, 'short']) {
    await refused(post(formBody(kid), secret), 401, 'unauthorized', 'Wrong or missing secret.');
  }
  // The staff login of a real person is not the secret either.
  const got = await call(boss, 'POST', DOOR, formBody(kid));
  assert.equal(got.status, 401);
  assert.deepEqual([await count('program_applications'), await count('adp_free_items'), await count('public_rate_events')], [0, 0, 0]);
});

test('2. either switch off is 409 off and writes nothing, and both on works', async () => {
  const kid = await student();
  for (const key of ['adp_auto_orders', 'shop_discounts']) {
    await flag(key, false);
    await refused(post(formBody(kid)), 409, 'off', 'Free ADP items are off. Nothing was changed.');
    await flag(key, true);
  }
  assert.deepEqual([await count('program_applications'), await count('adp_free_items'), await count('public_rate_events')], [0, 0, 0]);
  const id = await send(kid);
  assert.deepEqual(await states(id), ['uniform:waiting', 'weapon:waiting']);
  // Nothing was ordered, charged, moved or sent by the form.
  assert.deepEqual([await count('shop_discount_sales where sale_key like $1', [`adp:${id}%`]), await count('pro_shop_desk_lines where request_key like $1', [`sale:adp:${id}%`])], [0, 0]);
  assert.deepEqual(await one(`select actor_email, action, detail from audit_log where entity_id = $1`, [id]), { actor_email: 'system:website', action: 'adp_application', detail: { program: 'adp' } });
});

test('3. one student, none, several, a second form and a retry all answer the same bytes', async () => {
  const kid = await student();
  const fam = await family('twins@example.test');
  await student({ family: fam, email: 'twins@example.test', first: 'Ana', last: 'Twin' });
  await student({ family: fam, email: 'twins@example.test', first: 'Bea', last: 'Twin' });
  const first = formBody(kid);
  const answers = [
    await post(first),
    await post(formBody({ name: 'Nobody Known', email: 'stranger@example.test' })),
    await post(formBody({ name: 'Ana Bea Twin', email: 'twins@example.test' })),
    await post(formBody(kid, { size: '5' })),
    await post(first),
  ];
  for (const got of answers) assert.deepEqual([got.status, JSON.stringify(got.body)], [200, TAKEN]);
  assert.equal(await count('program_applications'), 4);
});

test('4. the saved row and the table have no age and no birth date, and extra fields are in no column', async () => {
  const columns = (await pool.query(`select column_name from information_schema.columns where table_schema = 'public' and table_name = any($1::text[])`, [['program_applications', 'adp_free_items', 'adp_order_settings']]))
    .rows.map(row => String(row.column_name));
  for (const name of columns) assert.doesNotMatch(name, /age|birth|dob|phone|rank|belt|pay_note|card/);
  const kid = await student();
  const id = await send(kid, { applicant: `${kid.name}, age 9`, age: 9, birthDate: '2017-04-02', phone: '608-555-0199', rank: 'Camo belt', payNote: 'Paying with the card on file' });
  const row = await one(`select to_jsonb(a) as row from program_applications a where a.id = $1`, [id]);
  assert.equal(row.row.applicant_name, kid.name);
  const text = JSON.stringify(row.row) + JSON.stringify((await pool.query(`select to_jsonb(i) as row from adp_free_items i where i.application_id = $1`, [id])).rows)
    + JSON.stringify((await pool.query(`select detail from audit_log where entity_id = $1`, [id])).rows);
  for (const secret of ['age 9', '2017-04-02', '608-555-0199', 'Camo belt', 'Paying with']) assert.ok(!text.includes(secret), secret);
  assert.equal(row.row.member_id, kid.id);
});

test('5. a card number anywhere in the body is refused, and so are eastmadison and a Go Ninja id', async () => {
  const kid = await student();
  const card = ['4111', '1111', '1111', '1111'].join(' ');
  for (const over of [{ nameOnUniform: card }, { size: card.replace(/ /g, '') }, { payNote: `Use ${card}` }, { applicant: `${kid.name} ${card}` }]) {
    await refused(post(formBody(kid, over)), 400, 'card_not_allowed', 'Card numbers are not accepted here.');
  }
  for (const school of ['eastmadison', 'goninjaW', 'goninjaV', 'Waunakee']) await refused(post(formBody(kid, { school })), 400, 'bad_school');
  await refused(post(formBody(kid, { program: 'legacy' })), 400, 'bad_program');
  await refused(post(formBody(kid, { key: 'short' })), 400, 'bad_key');
  await refused(post(formBody(kid, { email: 'not an email' })), 400, 'bad_email');
  await refused(post(formBody(kid, { applicant: '9, years' })), 400, 'bad_name');
  assert.deepEqual([await count('program_applications'), await count('adp_free_items')], [0, 0]);
  // East Madison by its real id is taken.
  await send(kid, { school: 'eastmad' });
});

test('6. the same key twice in a row, and twice at once, saves one form and two items', async () => {
  const kid = await student();
  const body = formBody(kid);
  for (const got of [await post(body), await post(body)]) assert.equal(JSON.stringify(got.body), TAKEN);
  assert.deepEqual([await count('program_applications'), await count('adp_free_items')], [1, 2]);
  const other = await student();
  const twice = formBody(other);
  const both = await Promise.all([post(twice), post(twice)]);
  for (const got of both) assert.deepEqual([got.status, JSON.stringify(got.body)], [200, TAKEN]);
  assert.deepEqual([await count('program_applications'), await count('adp_free_items')], [2, 4]);
  assert.equal(await count(`audit_log where action = 'adp_application' and entity_id in (select id from program_applications)`), 2);
});

test('7. a second form with the same answers is sent twice, and with different answers each button settles it', async () => {
  const kid = await student();
  const id = await send(kid);
  await send(kid);
  let form = await formOf(desk, id);
  assert.deepEqual([form.sentTwice, form.twoForms, form.blockers.includes('two_forms'), await count('adp_free_items'), (await listOf(desk)).applications.length], [true, null, false, 2, 1]);

  // Different answers: staff pick one. The newer one first.
  await send(kid, { size: '4', nameOnUniform: 'RILEY' });
  form = await formOf(desk, id);
  assert.deepEqual([form.headline, form.blockers[0], form.twoForms.uniformSize, form.twoForms.nameOnUniform, form.may.order], ['Two forms with different answers. Pick one.', 'two_forms', '4', 'RILEY', false]);
  assert.equal(await count('adp_free_items'), 2);
  const picked = (await good(press(desk, id, 'details', { useForm: 'newer' }))).application;
  assert.deepEqual([picked.uniformSize, picked.nameOnUniform, picked.twoForms, picked.blockers.includes('two_forms')], ['4', 'RILEY', null, false]);
  await refused(press(desk, id, 'details', { useForm: 'newer' }), 400, 'bad_choice', 'Pick one of the two forms. Nothing was changed.');

  // The other button keeps the first form's answers.
  const other = await student();
  const first = await send(other);
  await send(other, { size: '6' });
  const kept = (await good(press(desk, first, 'details', { useForm: 'first' }))).application;
  assert.deepEqual([kept.uniformSize, kept.twoForms, kept.blockers.includes('two_forms')], ['3', null, false]);
  assert.equal(await count('adp_free_items'), 4);
});

test('8. a form with no school and no match shows only to an owner, in No school given', async () => {
  const id = await send({ name: 'Nobody Known', email: 'stranger@example.test' }, { school: '' });
  assert.equal(await formOf(lead, id), null);
  assert.equal(await formOf(desk, id), null);
  const all = await listOf(boss);
  const form = all.applications.find((row: any) => row.id === id);
  assert.deepEqual([form.schoolId, form.formSchoolId, form.student, form.headline, all.may.noSchool], [null, null, null, 'Pick the student.', true]);
  assert.equal((await listOf(boss, '?school=waunakee')).applications.some((row: any) => row.id === id), false);
  assert.equal((await listOf(lead)).may.noSchool, false);
  // A login that may not see it reads "not found" on every press.
  await refused(press(lead, id, 'hold', { on: true, note: 'Looks wrong' }), 404, 'not_found', WORDS.notFound);
  await refused(call(lead, 'GET', '/v1/pro-shop/adp-orders?school=verona'), 403, 'forbidden');
});

/** The one fixed fact the public answer carries: the same for everybody, it says nothing about a family. */
const NOT_OFFERED = [{ program: 'tiger-leaders', school: 'deforest', message: 'Tiger Leaders is not offered at DeForest. Please talk to your instructor.' }];

test('9. the public answer is { on: false } when off and carries only the five keys and the not offered sentence when on', async () => {
  const on = await good(call('', 'GET', ITEMS));
  assert.deepEqual(on, { on: true, uniformCents: 19900, weaponYouthCents: 4500, weaponAdultCents: 4500, adidasExtraCents: 5000, notOffered: NOT_OFFERED });
  assert.deepEqual(Object.keys(on).sort(), ['adidasExtraCents', 'notOffered', 'on', 'uniformCents', 'weaponAdultCents', 'weaponYouthCents']);
  for (const key of ['adp_auto_orders', 'shop_discounts']) {
    await flag(key, false);
    assert.deepEqual(await good(call('', 'GET', ITEMS)), { on: false });
    await flag(key, true);
  }
  // A Dragon that is not picked has no value, and the answer still says nothing else.
  await pool.query(`update adp_order_settings set weapon_adult_item_id = null, weapon_adult_variant = null`);
  assert.deepEqual(await good(call('', 'GET', ITEMS)), { on: true, uniformCents: 19900, weaponYouthCents: 4500, weaponAdultCents: null, adidasExtraCents: 5000, notOffered: NOT_OFFERED });
  // A Dragon with no price, or one that is no longer sold, has no value either. The page never says a free item is worth $0.00.
  for (const [sets, back] of [['price_cents = 0', 'price_cents = 4500'], ['active = false', 'active = true']]) {
    await pool.query(`update pro_shop_items set ${sets} where id = $1`, [dragon]);
    try {
      assert.deepEqual(await good(call('', 'GET', ITEMS)), { on: true, uniformCents: 19900, weaponYouthCents: null, weaponAdultCents: null, adidasExtraCents: 5000, notOffered: NOT_OFFERED }, sets);
    } finally {
      await pool.query(`update pro_shop_items set ${back} where id = $1`, [dragon]);
    }
  }
});

// --- Matching --------------------------------------------------------------------------------------

test('10. matching: one, none, several, a second email, a Go Ninja sibling, and a staff pick the morning job keeps', async () => {
  const matched = async (id: string) => one(`select member_id::text as member_id, matched_by from program_applications where id = $1`, [id]);
  // One student of the family has the name.
  const kid = await student();
  assert.deepEqual(await matched(await send(kid, { applicant: `  ${kid.first.toUpperCase()}   ${kid.last}, age 10` })), { member_id: kid.id, matched_by: 'auto' });
  // Nobody with this email.
  const none = await send({ name: 'Nobody Known', email: 'late.family@example.test' });
  assert.deepEqual(await matched(none), { member_id: null, matched_by: null });
  // The family is known and no student has the name.
  assert.deepEqual(await matched(await send({ name: 'Somebody Else', email: kid.email })), { member_id: null, matched_by: null });
  // A parent's second email signs in to the same family.
  const fam = await family('first.mail@example.test', 'second.mail@example.test');
  const second = await student({ family: fam, email: 'second.mail@example.test' });
  assert.deepEqual(await matched(await send(second)), { member_id: second.id, matched_by: 'auto' });
  // Several fit: staff pick, and both are offered.
  const twins = await family('twins.two@example.test');
  const ana = await student({ family: twins, email: 'twins.two@example.test', first: 'Ana', last: 'Twin' });
  const bea = await student({ family: twins, email: 'twins.two@example.test', first: 'Bea', last: 'Twin' });
  // A Go Ninja sibling is never offered and never picked.
  const ninja = await student({ family: twins, email: 'twins.two@example.test', first: 'Cal', last: 'Twin', school: 'goninjaW', plan: null });
  const several = await send({ name: 'Ana Bea Twin', email: 'twins.two@example.test' });
  assert.deepEqual(await matched(several), { member_id: null, matched_by: null });
  let form = await formOf(desk, several);
  assert.deepEqual([form.headline, form.suggestions.map((row: any) => row.name).sort(), form.may.match], ['Pick the student.', ['Ana Twin', 'Bea Twin'], true]);
  const forNinja = await send({ name: 'Cal Twin', email: 'twins.two@example.test' });
  assert.deepEqual(await matched(forNinja), { member_id: null, matched_by: null });
  await refused(press(desk, forNinja, 'match', { memberId: ninja.id }), 400, 'bad_student', WORDS.badStudent);
  await refused(press(desk, forNinja, 'match', { memberId: randomUUID() }), 400, 'bad_student');
  // A student at a school this login does not have is not picked either.
  const far = await student({ school: 'verona' });
  await refused(press(desk, several, 'match', { memberId: far.id }), 400, 'bad_student');
  // Staff pick one. The morning job leaves it, also when it would now find another.
  form = (await good(press(desk, several, 'match', { memberId: ana.id }))).application;
  assert.deepEqual([form.student, form.matchedBy, form.suggestions], [{ id: ana.id, name: 'Ana Twin' }, 'staff', []]);
  await pool.query(`update members set first_name = 'Gone' where id = $1`, [ana.id]);
  await pool.query(`update program_applications set applicant_name = 'Bea Twin' where id = $1`, [several]);
  // The morning job matches a form whose family came on file later.
  const late = await family('late.family@example.test');
  const known = await student({ family: late, email: 'late.family@example.test', first: 'Nobody', last: 'Known' });
  const out = await runAdpDaily(pool as any);
  assert.equal(out.detail.matched, 1);
  assert.deepEqual(await matched(none), { member_id: known.id, matched_by: 'auto' });
  assert.deepEqual(await matched(several), { member_id: ana.id, matched_by: 'staff' });
  assert.deepEqual(await matched(forNinja), { member_id: null, matched_by: null });
  assert.equal(bea.id.length, 36);
});

// --- Gates and placing ------------------------------------------------------------------------------

test('11. the size, the name and the weapon size decide whether a form can be ordered', async () => {
  const headline = async (id: string) => (await formOf(desk, id)).headline;
  const kid = await student();
  const id = await send(kid, { size: '', nameOnUniform: '', weaponSize: '' });
  assert.equal(await headline(id), 'Uniform size needed.');
  await pool.query(`update program_applications set uniform_size = '12' where id = $1`, [id]);
  assert.equal(await headline(id), 'Size 12 is not on the list. Pick a size.');
  await refused(press(desk, id, 'details', { uniformSize: '12' }), 400, 'bad_size', WORDS.badSize);
  // 000 and 9 are real sizes of the free uniform.
  for (const size of ['000', '00', '9']) assert.equal((await good(press(desk, id, 'details', { uniformSize: size }))).application.uniformSize, size);
  assert.deepEqual((await listOf(desk)).settings.uniformSizes, ['000', '00', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
  assert.equal(await headline(id), 'Name for the back needed.');
  await refused(press(desk, id, 'details', { nameOnUniform: 'see https://example.test/name' }), 400, 'bad_text');
  let form = (await good(press(desk, id, 'details', { nameOnUniform: '  Sample ' }))).application;
  assert.deepEqual([form.nameOnUniform, form.headline, form.weaponSize], ['Sample', 'Weapon size needed. Pick Youth or Adult.', null]);
  await refused(press(desk, id, 'details', { weaponSize: 'large' }), 400, 'bad_size');
  await refused(press(desk, id, 'details', {}), 400, 'nothing_to_save');

  // By the birth date on file: 12 on the day is Youth, 13 on the day is Adult, whatever the form said.
  await pool.query(`update members set birth_date = $2 where id = $1`, [kid.id, years(13, 1)]);
  form = await formOf(desk, id);
  assert.deepEqual([form.weaponSize, form.weaponSizeFrom, item(form, 'weapon').label, item(form, 'weapon').valueCents], ['youth', 'birth_date', 'Dragon combat weapon, Youth', 4500]);
  await pool.query(`update members set birth_date = $2 where id = $1`, [kid.id, years(13)]);
  await pool.query(`update program_applications set weapon_size_form = 'youth' where id = $1`, [id]);
  form = await formOf(desk, id);
  assert.deepEqual([form.weaponSize, form.weaponSizeFrom, item(form, 'weapon').label], ['adult', 'birth_date', 'Dragon combat weapon, Adult']);
  // By staff: it wins over the birth date. Empty goes back.
  form = (await good(press(desk, id, 'details', { weaponSize: 'youth' }))).application;
  assert.deepEqual([form.weaponSize, form.weaponSizeFrom], ['youth', 'staff']);
  form = (await good(press(desk, id, 'details', { weaponSize: '' }))).application;
  assert.deepEqual([form.weaponSize, form.weaponSizeFrom], ['adult', 'birth_date']);
  // By the form, when no birth date is on file.
  await pool.query(`update members set birth_date = null where id = $1`, [kid.id]);
  form = await formOf(desk, id);
  assert.deepEqual([form.weaponSize, form.weaponSizeFrom, form.headline], ['youth', 'form', 'Waiting for a school lead to approve.']);
  // The Dragon is not set up, or its item is no longer sold.
  await pool.query(`update adp_order_settings set weapon_youth_item_id = null, weapon_youth_variant = null`);
  assert.equal(await headline(id), 'The Dragon combat weapon is not set up yet. An owner picks it in Settings.');
  // The uniform is not held up by the weapon: it can be ordered, and the weapon stays waiting.
  await good(press(lead, id, 'approve', { approve: true }));
  const said = await good(press(lead, id, 'fee', { note: 'Paid at the desk' }));
  assert.equal(said.message, 'Fee confirmed. The uniform is on Orders. The Dragon combat weapon is not set up yet. An owner picks it in Settings.');
  assert.deepEqual(await states(id), ['uniform:placed', 'weapon:waiting']);
  // The settings refuse an item the free weapon rule does not cover, and a login that is not an owner or a discount manager.
  await refused(call(boss, 'PUT', '/v1/pro-shop/adp-orders/settings', { weaponYouthItemId: tee, weaponYouthVariant: 'S' }), 400, 'bad_item', WORDS.badItem);
  await refused(call(boss, 'PUT', '/v1/pro-shop/adp-orders/settings', { weaponYouthItemId: dragon, weaponYouthVariant: 'Giant' }), 400, 'bad_item');
  await refused(call(lead, 'PUT', '/v1/pro-shop/adp-orders/settings', { autoPlace: false }), 403, 'forbidden');
  await refused(call(boss, 'PUT', '/v1/pro-shop/adp-orders/settings', { staleAfterDays: 3 }), 400, 'bad_setting');
});

test('12. without approval nothing is placed, and only a school lead whose role was given can approve', async () => {
  const kid = await student();
  const id = await send(kid);
  assert.equal((await formOf(desk, id)).headline, 'Waiting for a school lead to approve.');
  const said = await good(press(desk, id, 'order'));
  assert.equal(said.message, 'Nothing was ordered. Waiting for a school lead to approve.');
  assert.deepEqual([(await runAdpDaily(pool as any)).detail.placed, await states(id)], [0, ['uniform:waiting', 'weapon:waiting']]);
  for (const who of [desk, guessed, giver, veronaLead]) {
    const got = await press(who, id, 'approve', { approve: true });
    assert.ok(got.status === 403 || got.status === 404, JSON.stringify(got.body));
  }
  await refused(press(desk, id, 'approve', { approve: true }), 403, 'forbidden', WORDS.leadOnly);
  await refused(press(guessed, id, 'approve', { approve: true }), 403, 'forbidden', WORDS.leadOnly);
  assert.deepEqual([(await formOf(desk, id)).may.approve, (await formOf(guessed, id)).may.approve, (await formOf(lead, id)).may.approve], [false, false, true]);
  assert.equal(await count(`program_applications where approved_at is not null`), 0);
  let form = (await good(press(lead, id, 'approve', { approve: true }))).application;
  assert.deepEqual([form.approved.by, form.approved.on, form.blockers], ['lead@example.test', TODAY, ['fee']]);
  // Taken back while both still wait.
  form = (await good(press(lead, id, 'approve', { approve: false }))).application;
  assert.deepEqual([form.approved, form.blockers], [null, ['approval', 'fee']]);
  await refused(press(lead, id, 'approve', {}), 400, 'bad_choice');
  // A form with no student cannot be approved.
  const lost = await send({ name: 'Nobody Known', email: 'unknown.person@example.test' });
  await refused(press(lead, lost, 'approve', { approve: true }), 400, 'bad_student');
});

test('13. upgrade switch off: the fee is unknown, a lead confirms with a note, the front desk cannot', async () => {
  const kid = await student();
  const id = await send(kid);
  let form = (await good(press(lead, id, 'approve', { approve: true }))).application;
  assert.deepEqual([form.fee, form.headline, form.may.fee], ['unknown', 'No upgrade fee on record here. A school lead taps The fee is paid.', true]);
  assert.equal((await formOf(desk, id)).may.fee, false);
  await refused(press(desk, id, 'fee', { note: 'Paid by check' }), 403, 'forbidden', WORDS.leadOnly);
  for (const note of ['', '  ', 'ab']) await refused(press(lead, id, 'fee', { note }), 400, 'bad_note', WORDS.badNote);
  assert.deepEqual(await states(id), ['uniform:waiting', 'weapon:waiting']);
  const said = await good(press(lead, id, 'fee', { note: 'Paid by check 1042' }));
  form = said.application;
  assert.deepEqual([said.message, form.fee, form.feeNote, form.headline, form.blockers], ['Fee confirmed. Both items are on Orders.', 'confirmed', 'Paid by check 1042', '', []]);
  assert.deepEqual(await states(id), ['uniform:placed', 'weapon:placed']);
});

test('14. upgrade switch on: a fee that is due blocks even after a typed confirmation, and a settled fee passes', async () => {
  await autoPlace(false);
  const upgrade = async (kid: Kid, kind: string, fee: number, due: string | null) => {
    const id = String((await one(
      `insert into membership_upgrades (membership_id, member_id, location_id, kind, state, to_plan_id, start_on, access_on, new_cents, fee_list_cents, created_by)
       values ($1, $2, 'waunakee', $3, 'active', $4, $5, $5, 6000, $6, 'lead@example.test') returning id::text as id`, [kid.membership, kid.id, kind, kid.plan, TODAY, fee])).id);
    if (due) await pool.query(`insert into membership_upgrade_dues (upgrade_id, kind, due_on, amount_cents, state) values ($1, 'fee', $2, $3, $4)`, [id, TODAY, fee || 100, due]);
    return id;
  };
  // Confirmed by a lead while nothing was on record. Then the upgrade is saved and its fee is still due.
  const owing = await student();
  const id = await send(owing);
  await good(press(lead, id, 'approve', { approve: true }));
  await good(press(lead, id, 'fee', { note: 'Paid by check' }));
  assert.equal((await formOf(lead, id)).may.order, true);
  await flag('upgrade_flow', true);
  const up = await upgrade(owing, 'adp', 29900, 'due');
  let form = await formOf(lead, id);
  assert.deepEqual([form.fee, form.headline, form.may.order, form.may.fee], ['open', 'Waiting for the upgrade fee.', false, false]);
  await refused(press(lead, id, 'fee', { note: 'Paid by check' }), 409, 'fee_open', WORDS.feeOpen);
  assert.equal((await good(press(desk, id, 'order'))).message, 'Nothing was ordered. Waiting for the upgrade fee.');
  assert.deepEqual([(await runAdpDaily(pool as any)).detail.placed, await states(id)], [0, ['uniform:waiting', 'weapon:waiting']]);
  // The same while the card is being charged.
  await pool.query(`update membership_upgrade_dues set state = 'charging' where upgrade_id = $1`, [up]);
  assert.equal((await formOf(lead, id)).fee, 'open');
  // Paid, paid another way and not owed all pass, with no typed note.
  for (const state of ['paid', 'paid_elsewhere', 'not_owed']) {
    const kid = await student();
    await upgrade(kid, state === 'not_owed' ? 'tiger_leaders' : 'adp', 29900, state);
    const mine = await send(kid);
    form = (await good(press(lead, mine, 'approve', { approve: true }))).application;
    assert.deepEqual([state, form.fee, form.blockers, form.may.order, form.may.fee], [state, 'settled', [], true, false]);
    assert.equal((await good(press(lead, mine, 'fee', { note: 'Paid again' }))).message, 'The upgrade fee is already paid. Nothing was changed.');
    assert.equal((await good(press(desk, mine, 'order'))).message, 'On Orders.');
  }
  // A Tiger Leader moving to ADP pays no fee: there is no fee to wait for.
  const mover = await student({ plan: 'Test ADP' });
  await upgrade(mover, 'tl_to_adp', 0, null);
  const moved = await send(mover);
  form = (await good(press(lead, moved, 'approve', { approve: true }))).application;
  assert.deepEqual([form.fee, form.blockers], ['settled', []]);
  // An upgrade with a fee and nothing on record about it is still unknown.
  const blank = await student();
  await upgrade(blank, 'adp', 29900, null);
  assert.equal((await good(press(lead, await send(blank), 'approve', { approve: true }))).application.fee, 'unknown');
});

test('15. the upgrade before the form, after the form, and never', async () => {
  await flag('upgrade_flow', true);
  const upgrade = async (kid: Kid) => {
    const id = String((await one(
      `insert into membership_upgrades (membership_id, member_id, location_id, kind, state, to_plan_id, start_on, access_on, new_cents, fee_list_cents, created_by)
       values ($1, $2, 'waunakee', 'adp', 'active', $3, $4, $4, 6000, 29900, 'lead@example.test') returning id::text as id`, [kid.membership, kid.id, kid.plan, TODAY])).id);
    await pool.query(`insert into membership_upgrade_dues (upgrade_id, kind, due_on, amount_cents, state, paid_on) values ($1, 'fee', $2, 29900, 'paid', $2)`, [id, TODAY]);
  };
  // Saved before the form: one Approve tap places both.
  const early = await student();
  await upgrade(early);
  const first = await send(early);
  const said = await good(press(lead, first, 'approve', { approve: true }));
  assert.deepEqual([said.message, await states(first)], ['Approved. Both items are on Orders.', ['uniform:placed', 'weapon:placed']]);

  // Saved after the form: the lead approves first, and the morning job places them.
  const later = await student({ plan: null });
  const second = await send(later);
  const waits = await good(press(lead, second, 'approve', { approve: true }));
  assert.equal(waits.message, 'Approved. Not on ADP or Tiger Leaders yet. Save the upgrade on the student\'s profile first.');
  assert.deepEqual([(await runAdpDaily(pool as any)).detail.placed, await states(second)], [0, ['uniform:waiting', 'weapon:waiting']]);
  const made = await onPlan(later, 'Test ADP');
  await upgrade({ ...later, membership: made.membership, plan: made.plan });
  const out = await runAdpDaily(pool as any);
  assert.deepEqual([out.detail.placed, out.detail.failed, await states(second)], [2, 0, ['uniform:placed', 'weapon:placed']]);
  assert.equal((await one(`select placed_by from adp_free_items where application_id = $1 and item = 'weapon'`, [second])).placed_by, 'system:daily-jobs');

  // Never saved: nothing is placed, and after the limit the form asks to check the size.
  const never2 = await student({ plan: null });
  const third = await send(never2);
  await good(press(lead, third, 'approve', { approve: true }));
  await pool.query(`update program_applications set received_at = now() - interval '61 days' where id = $1`, [third]);
  assert.deepEqual([(await runAdpDaily(pool as any)).detail.placed, await states(third)], [0, ['uniform:waiting', 'weapon:waiting']]);
  let form = await formOf(desk, third);
  assert.match(form.headline, /^This form is from [A-Z][a-z]+ \d{1,2}\. Check the size\.$/);
  assert.deepEqual([form.checkSize, form.blockers], [true, ['details', 'upgrade', 'fee']]);
  form = (await good(press(desk, third, 'details', { sizeChecked: true }))).application;
  assert.deepEqual([form.checkSize, form.blockers, form.headline], [false, ['upgrade', 'fee'], 'Not on ADP or Tiger Leaders yet. Save the upgrade on the student\'s profile first.']);
});

test('16. with Order by itself off, Approve and the morning job place nothing, and Order now does', async () => {
  await autoPlace(false);
  const kid = await student();
  const id = await send(kid);
  await good(press(lead, id, 'approve', { approve: true }));
  const said = await good(press(lead, id, 'fee', { note: 'Paid at the desk' }));
  assert.deepEqual([said.message, said.application.headline, said.application.may.order], ['Fee confirmed. Ready. Tap Order now.', 'Ready. Tap Order now.', true]);
  assert.deepEqual([(await runAdpDaily(pool as any)).detail.placed, await states(id)], [0, ['uniform:waiting', 'weapon:waiting']]);
  // Any register login may press Order now once everything is cleared.
  const done = await good(press(desk, id, 'order'));
  assert.deepEqual([done.message, await states(id), done.application.may.order], ['On Orders.', ['uniform:placed', 'weapon:placed'], false]);
  // With the setting on the card says when it goes by itself.
  await autoPlace(true);
  const next = await send(await student());
  await autoPlace(false);
  await good(press(lead, next, 'approve', { approve: true }));
  await good(press(lead, next, 'fee', { note: 'Paid at the desk' }));
  await autoPlace(true);
  assert.equal((await formOf(desk, next)).headline, 'Ready. It goes on Orders tomorrow morning, or tap Order now.');
  assert.equal((await runAdpDaily(pool as any)).detail.placed, 2);
});

test('17. a student who is not on the program is never placed, by anyone', async () => {
  for (const plan of [null, 'Test Standard']) {
    const kid = await student({ plan });
    const id = await send(kid);
    await good(press(lead, id, 'approve', { approve: true }));
    const said = await good(press(lead, id, 'fee', { note: 'Paid at the desk' }));
    assert.equal(said.message, 'Fee confirmed. Not on ADP or Tiger Leaders yet. Save the upgrade on the student\'s profile first.');
    for (const who of [desk, lead, boss]) assert.equal((await good(press(who, id, 'order'))).message, 'Nothing was ordered. Not on ADP or Tiger Leaders yet. Save the upgrade on the student\'s profile first.');
    assert.equal((await runAdpDaily(pool as any)).detail.placed, 0);
    assert.deepEqual([await states(id), (await formOf(boss, id)).may.order], [['uniform:waiting', 'weapon:waiting'], false]);
    assert.equal(await count('shop_discount_sales where sale_key like $1', [`adp:${id}%`]), 0);
  }
  // A student who moved to a Go Ninja school is not on the program either.
  const moved = await student();
  const id = await send(moved);
  await pool.query(`update members set location_id = 'goninjaW' where id = $1`, [moved.id]);
  assert.equal(await formOf(desk, id), null);
  assert.equal((await formOf(boss, id)).blockers.includes('upgrade'), true);
  // Tiger Leaders gets the same two items.
  const tiger = await student({ plan: 'Test Tiger Leaders' });
  const mine = await cleared(tiger, { program: 'tiger-leaders' });
  assert.deepEqual(await states(mine), ['uniform:placed', 'weapon:placed']);
});

test('18. placing writes a free sale of $0.00 with no tax, one use per item and an Orders line, and nothing else', async () => {
  await flag('shop_free_email', true);
  await setShelf(4);
  const moves = await count('pro_shop_stock_moves');
  const kid = await student({ birth: years(9) });
  const id = await cleared(kid, { size: '00', nameOnUniform: 'K SAMPLE' });
  for (const name of ['uniform', 'weapon'] as const) {
    const key = `adp:${id}:${name}`;
    assert.deepEqual(await one(`select status, source, list_cents, off_cents, paid_cents, tax_cents, total_cents, tax_rate_milli, member_id::text as member_id, family_id::text as family_id, buyer_name, location_id, actor_email
      from shop_discount_sales where sale_key = $1`, [key]), {
      status: 'done', source: 'adp_application', list_cents: name === 'uniform' ? 19900 : 4500, off_cents: name === 'uniform' ? 19900 : 4500, paid_cents: 0, tax_cents: 0, total_cents: 0, tax_rate_milli: 0,
      member_id: kid.id, family_id: kid.family, buyer_name: kid.name, location_id: 'waunakee', actor_email: 'lead@example.test',
    });
    assert.deepEqual((await pool.query(`select status, stock_line, paid_cents, off_cents, rule_id::text as rule_id, member_id::text as member_id, qty from shop_discount_uses where sale_key = $1`, [key])).rows,
      [{ status: 'applied', stock_line: 0, paid_cents: 0, off_cents: name === 'uniform' ? 19900 : 4500, rule_id: name === 'uniform' ? uniformRule : weaponRule, member_id: kid.id, qty: 1 }]);
    assert.equal(await count('pro_shop_sale_stock where sale_key = $1', [key]), 0);
    assert.equal(await count('billing_gateway_claims where idempotency_key = $1', [key]), 0);
  }
  const uniform = await lineOf(id, 'uniform');
  const weapon = await lineOf(id, 'weapon');
  assert.deepEqual([uniform.request_key, uniform.status, uniform.kind, uniform.item_id, uniform.note, uniform.buyer_name, uniform.qty], [`sale:adp:${id}:uniform:0`, 'needs_ordering', 'uniform', null, 'Free with ADP. Made to order.', kid.name, 1]);
  assert.deepEqual([weapon.request_key, weapon.status, weapon.kind, weapon.item_id, weapon.item_name, weapon.variant, weapon.note], [`sale:adp:${id}:weapon:0`, 'needs_ordering', 'special', dragon, 'Combat Weapon Dragon', 'Youth', 'Free with ADP. Hand over from the shelf or order it.']);
  // The made to order uniform: the size from the form, the settings' collar, and "Free with ADP" as its price line.
  const custom = await one(`select c.location_id, c.member_id::text as member_id, c.sale_key, c.desk_line_id::text as desk_line_id, c.price_cents, c.details from shop_custom_orders c where c.sale_key = $1`, [`adp:${id}:uniform`]);
  assert.deepEqual([custom.member_id, custom.desk_line_id, custom.price_cents], [kid.id, uniform.id, 19900]);
  const details = JSON.stringify(custom.details);
  for (const part of ['00', 'K SAMPLE', 'Free with ADP']) assert.ok(details.includes(part), part);
  assert.deepEqual((await pool.query(`select item, state, sale_key, weapon_size, weapon_size_from, uniform_size, location_id, list_cents, placed_by from adp_free_items where application_id = $1 order by item`, [id])).rows, [
    { item: 'uniform', state: 'placed', sale_key: `adp:${id}:uniform`, weapon_size: null, weapon_size_from: null, uniform_size: '00', location_id: 'waunakee', list_cents: 19900, placed_by: 'lead@example.test' },
    { item: 'weapon', state: 'placed', sale_key: `adp:${id}:weapon`, weapon_size: 'youth', weapon_size_from: 'birth_date', uniform_size: null, location_id: 'waunakee', list_cents: 4500, placed_by: 'lead@example.test' },
  ]);
  // No count moved, no card call, no email, no ledger row: also with the free order email switch on.
  assert.deepEqual([await shelf(), await count('pro_shop_stock_moves'), gateway.sent.length, gateway.emails.length, await count('manual_payments')], [4, moves, 0, 0, 0]);
  const form = await formOf(desk, id);
  assert.deepEqual(form.items.map((row: any) => [row.item, row.state, row.valueCents, row.line.status, row.saleKey]), [
    ['uniform', 'placed', 19900, 'needs_ordering', `adp:${id}:uniform`], ['weapon', 'placed', 4500, 'needs_ordering', `adp:${id}:weapon`]]);
  // The register now says the student had both: nothing is owed.
  const owed = await good(call(desk, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${kid.id}`));
  assert.deepEqual(owed.owed, []);
});

test('19. a uniform that is not fully free after a price change is not placed, leaves no rows and says so', async () => {
  await autoPlace(false);
  const kid = await student();
  const id = await cleared(kid);
  // The collar now costs extra. The rule frees the standard uniform only.
  await pool.query(`update shop_custom_prices set price_cents = 1000 where product = 'uniform' and part = 'collar' and code = 'leadership'`);
  const customs = await count('shop_custom_orders');
  const said = await good(press(desk, id, 'order'));
  assert.equal(said.message, 'The weapon is on Orders. The uniform would not be fully free at today\'s prices. Nothing was ordered. Ask an owner to check Discounts and free items.');
  assert.deepEqual(await states(id), ['uniform:waiting', 'weapon:placed']);
  assert.deepEqual([await count('shop_custom_orders'), await count('shop_discount_sales where sale_key = $1', [`adp:${id}:uniform`]), await count('shop_discount_uses where sale_key = $1', [`adp:${id}:uniform`]),
    await count('pro_shop_desk_lines where request_key = $1', [`sale:adp:${id}:uniform:0`])], [customs, 0, 0, 0]);
  const form = said.application;
  assert.deepEqual([item(form, 'uniform').problem, form.headline, form.blockers], ['not_covered', 'The uniform would not be fully free at today\'s prices. Nothing was ordered. Ask an owner to check Discounts and free items.', ['rule']]);
  // The price is fixed. Order now places it, and the note is gone.
  await pool.query(`update shop_custom_prices set price_cents = 0 where product = 'uniform' and part = 'collar' and code = 'leadership'`);
  assert.equal((await good(press(desk, id, 'order'))).message, 'The uniform is on Orders.');
  assert.deepEqual([await states(id), (await one(`select problem from adp_free_items where application_id = $1 and item = 'uniform'`, [id])).problem], [['uniform:placed', 'weapon:placed'], null]);
  // A rule that is turned off stops the item for everyone.
  const other = await student();
  await pool.query(`update shop_discount_rules set active = false where id = $1`, [weaponRule]);
  try {
    const mine = await cleared(other);
    const blocked = await formOf(desk, mine);
    assert.deepEqual([item(blocked, 'weapon').state, blocked.headline], ['waiting', 'The free weapon is not set up for this order. Ask an owner to check Discounts and free items.']);
    assert.equal((await good(press(desk, mine, 'order'))).message, 'The uniform is on Orders. The free weapon is not set up for this order. Ask an owner to check Discounts and free items.');
  } finally {
    await pool.query(`update shop_discount_rules set active = true where id = $1`, [weaponRule]);
  }
});

test('20. already had it at the register, and marked as already given: the item ends as had before', async () => {
  // The weapon was given at the register, through the built free sale.
  const kid = await student();
  const key = `pos-${String(Date.now()).padStart(16, '0')}`;
  const lines = [{ refId: dragon, description: 'Combat Weapon Dragon', qty: 1, variant: 'Youth', stockLine: 0 }];
  await good(call(desk, 'POST', '/v1/pro-shop/sales/stock', { action: 'start', saleKey: key, method: 'none', free: true, locationId: 'waunakee', buyerName: kid.name, lines: [{ itemId: dragon, name: 'Combat Weapon Dragon', variant: 'Youth', qty: 1 }] }));
  await good(call(desk, 'POST', '/v1/pro-shop/discounts/free-sale', { saleKey: key, locationId: 'waunakee', memberId: kid.id, lines, discounts: [{ line: 0, ruleId: weaponRule }] }));
  // The uniform was marked as already given.
  await pool.query(`insert into shop_discount_marks (rule_id, member_id, why, note, added_by) values ($1, $2, 'earlier', 'Got it in the old system', 'owner@example.test')`, [uniformRule, kid.id]);
  const id = await send(kid);
  // The Approve tap looks, finds both limits used, and orders nothing.
  const said = await good(press(lead, id, 'approve', { approve: true }));
  assert.deepEqual(await states(id), ['uniform:had_before', 'weapon:had_before']);
  assert.match(said.message, /^Approved\. This student is marked as already given the ADP free custom uniform\. This student already had the ADP free combat weapon on [A-Z][a-z]+ \d{1,2}\.$/);
  await refused(press(lead, id, 'fee', { note: 'Paid at the desk' }), 409, 'already_placed');
  const form = said.application;
  assert.equal(item(form, 'uniform').note, 'This student is marked as already given the ADP free custom uniform.');
  assert.match(item(form, 'weapon').note, /^This student already had the ADP free combat weapon on [A-Z][a-z]+ \d{1,2}\.$/);
  assert.deepEqual([form.may.order, form.may.match, form.may.decline, await count('shop_discount_sales where sale_key like $1', [`adp:${id}%`])], [false, false, false, 0]);
  // It is done, not open.
  assert.equal((await listOf(desk)).applications.some((row: any) => row.id === id), false);
  assert.equal((await listOf(desk, '?show=done')).applications.some((row: any) => row.id === id), true);

  // The morning job turns a waiting item of a used limit into had before, with no approval at all.
  const other = await student();
  await pool.query(`insert into shop_discount_marks (rule_id, member_id, why, note, added_by) values ($1, $2, 'hand', 'Given at the tournament', 'owner@example.test')`, [weaponRule, other.id]);
  const mine = await send(other);
  const out = await runAdpDaily(pool as any);
  assert.deepEqual([out.detail.hadBefore, out.detail.placed, await states(mine)], [1, 0, ['uniform:waiting', 'weapon:had_before']]);

  // A Tiger Leader who moves to ADP sends a second form: nothing new.
  const tiger = await student({ plan: 'Test Tiger Leaders' });
  const first = await cleared(tiger, { program: 'tiger-leaders' });
  assert.deepEqual(await states(first), ['uniform:placed', 'weapon:placed']);
  await onPlan(tiger, 'Test ADP');
  const second = await send(tiger, { program: 'adp', size: '5' });
  assert.deepEqual([await states(second), await count('adp_free_items where application_id in (select id from program_applications where member_id = $1)', [tiger.id])], [[], 2]);
  const card = await formOf(desk, first);
  assert.deepEqual([card.secondFormOn, card.twoForms, card.sentTwice], [TODAY, null, false]);
  assert.equal(await count('shop_discount_uses where member_id = $1 and status = $2', [tiger.id, 'applied']), 2);
});

test('21. Order now twice at once places once, and a retry makes nothing new', async () => {
  await autoPlace(false);
  const kid = await student();
  const id = await cleared(kid);
  const both = await Promise.all([press(desk, id, 'order'), press(lead, id, 'order')]);
  assert.deepEqual(both.map(got => got.status).sort(), [200, 409], JSON.stringify(both.map(got => got.body)));
  assert.equal(both.find(got => got.status === 409)!.body.error.code, 'already_placed');
  const rows = async () => [await count('shop_discount_sales where sale_key like $1', [`adp:${id}%`]), await count('shop_discount_uses where sale_key like $1', [`adp:${id}%`]),
    await count('pro_shop_desk_lines where request_key like $1', [`sale:adp:${id}%`]), await count('shop_custom_orders where sale_key like $1', [`adp:${id}%`])];
  assert.deepEqual(await rows(), [2, 2, 2, 1]);
  await refused(press(desk, id, 'order'), 409, 'already_placed', WORDS.alreadyPlaced);
  await runAdpDaily(pool as any);
  assert.deepEqual(await rows(), [2, 2, 2, 1]);
  // The morning job and a press at the same moment.
  const other = await student();
  const mine = await cleared(other);
  await autoPlace(true);
  await Promise.all([runAdpDaily(pool as any), press(desk, mine, 'order')]);
  assert.deepEqual([await states(mine), await count('shop_discount_uses where member_id = $1 and status = $2', [other.id, 'applied'])], [['uniform:placed', 'weapon:placed'], 2]);
});

// --- Hold, decline, take back, Orders --------------------------------------------------------------

test('22. hold by the front desk, taken off only by a lead, skipped by Order now and the morning job', async () => {
  await autoPlace(false);
  const kid = await student();
  const id = await cleared(kid);
  await autoPlace(true);
  await refused(press(desk, id, 'hold', { on: true, note: '' }), 400, 'bad_note', WORDS.badNote);
  const held = await good(press(desk, id, 'hold', { on: true, note: 'Mom wants to check the size' }));
  assert.deepEqual([held.message, held.application.hold, held.application.headline, held.application.may.order, held.application.may.hold, held.application.may.holdOff],
    ['On hold. Nothing will be ordered until a school lead takes it off.', { by: 'desk@example.test', on: TODAY, note: 'Mom wants to check the size' }, 'On hold. Mom wants to check the size. A school lead can take it off.', false, false, false]);
  await refused(press(desk, id, 'order'), 409, 'on_hold', WORDS.onHold);
  await refused(press(lead, id, 'order'), 409, 'on_hold');
  const out = await runAdpDaily(pool as any);
  assert.deepEqual([out.detail.placed, out.detail.held, out.detail.waiting], [0, 1, 2]);
  // Nothing was deleted.
  assert.deepEqual([await states(id), await count('program_applications where id = $1', [id])], [['uniform:waiting', 'weapon:waiting'], 1]);
  await refused(press(desk, id, 'hold', { on: false }), 403, 'forbidden', WORDS.leadOnly);
  await refused(press(guessed, id, 'hold', { on: false }), 403, 'forbidden');
  assert.equal((await formOf(lead, id)).may.holdOff, true);
  const off = await good(press(lead, id, 'hold', { on: false }));
  assert.deepEqual([off.message, off.application.hold, off.application.may.order], ['Off hold.', null, true]);
  assert.equal((await runAdpDaily(pool as any)).detail.placed, 2);
});

test('23. decline before ordering and Open again, and decline after ordering leaves the placed item', async () => {
  const kid = await student();
  const id = await send(kid);
  await refused(press(desk, id, 'decline', { note: 'Family changed its mind' }), 403, 'forbidden', WORDS.leadOnly);
  await refused(press(lead, id, 'decline', { note: '' }), 400, 'bad_note');
  const gone = await good(press(lead, id, 'decline', { note: 'Family changed its mind' }));
  assert.deepEqual([gone.message, await states(id)], ['Declined. Nothing was ordered.', ['uniform:declined', 'weapon:declined']]);
  assert.deepEqual([item(gone.application, 'uniform').note, item(gone.application, 'uniform').closedBy, item(gone.application, 'uniform').closedOn, gone.application.may.reopen, gone.application.may.order],
    ['Family changed its mind', 'lead@example.test', TODAY, true, false]);
  assert.equal((await listOf(desk)).applications.some((row: any) => row.id === id), false);
  assert.equal((await runAdpDaily(pool as any)).detail.waiting, 0);
  await refused(press(desk, id, 'decline', { reopen: true }), 403, 'forbidden');
  const back = await good(press(lead, id, 'decline', { reopen: true }));
  assert.deepEqual([back.message, await states(id)], ['Open again.', ['uniform:waiting', 'weapon:waiting']]);
  await refused(press(lead, id, 'decline', { reopen: true }), 409, 'not_declined');

  // The weapon is on Orders and the Adidas uniform still waits. Decline closes only what waits.
  const other = await student();
  const mine = await send(other);
  const ticked = (await good(press(desk, mine, 'details', { adidas: true }))).application;
  // The weapon still waits for a school lead, so that is what the card says first. The Adidas sentence comes after the approval and the fee.
  assert.deepEqual([ticked.headline, ticked.blockers], ['Waiting for a school lead to approve.', ['approval', 'fee', 'adidas']]);
  await good(press(lead, mine, 'approve', { approve: true }));
  const placed = await good(press(lead, mine, 'fee', { note: 'Paid at the desk' }));
  assert.equal(placed.message, 'Fee confirmed. The weapon is on Orders. Adidas uniform. Sell it at the register. The free part comes off there and the family pays the difference.');
  const said = await good(press(lead, mine, 'decline', { note: 'Bought the Adidas uniform' }));
  assert.equal(said.message, 'Declined. The weapon is already on Orders. To remove it, ask someone who is allowed to take free items back. They tap Take back.');
  assert.deepEqual(await states(mine), ['uniform:declined', 'weapon:placed']);
  assert.equal(await count('shop_discount_uses where sale_key = $1 and status = $2', [`adp:${mine}:weapon`, 'applied']), 1);
  // Nothing waits any more: a second decline changes nothing and says who takes it back.
  assert.equal((await good(press(lead, mine, 'decline', { note: 'Again' }))).message, 'The weapon is already on Orders. To remove it, ask someone who is allowed to take free items back. They tap Take back. Nothing was changed.');
});

test('24. take back by a person on the short list moves the item out of placed and off Orders', async () => {
  const kid = await student();
  const id = await cleared(kid);
  const key = `adp:${id}:weapon`;
  const path = `/v1/pro-shop/discounts/sales/${key}/void`;
  // A school lead, an owner and the front desk are not on the list.
  for (const who of [desk, lead, boss]) await refused(call(who, 'POST', path, { reason: 'Wrong student' }), 403, 'forbidden');
  assert.deepEqual([(await formOf(lead, id)).may.takeBack, (await formOf(giver, id)).may.takeBack], [false, true]);
  const line = await lineOf(id, 'weapon');
  // The record of the sale opens under its number as it is written, colons included.
  const record = await good(call(giver, 'GET', `/v1/pro-shop/discounts/sales/${key}`));
  assert.deepEqual([record.mayTakeBack, record.sale.source, record.sale.paidCents], [true, 'adp_application', 0]);
  const said = await good(call(giver, 'POST', path, { reason: 'Wrong student', restock: false }));
  assert.match(said.message, /^Taken back\. 1 came off Orders\./);
  assert.deepEqual([await states(id), (await one(`select status from pro_shop_desk_lines where id = $1`, [line.id])).status], [['uniform:placed', 'weapon:taken_back'], 'canceled']);
  assert.deepEqual(await one(`select closed_by, closed_at is not null as closed from adp_free_items where application_id = $1 and item = 'weapon'`, [id]), { closed_by: 'giver@example.test', closed: true });
  assert.deepEqual([await count('shop_discount_uses where sale_key = $1 and status = $2', [key, 'void']), (await one(`select status from shop_discount_sales where sale_key = $1`, [key])).status], [1, 'void']);
  const form = await formOf(giver, id);
  assert.deepEqual([item(form, 'weapon').state, item(form, 'weapon').saleKey, item(form, 'weapon').closedOn, item(form, 'weapon').mayHandOver], ['taken_back', null, TODAY, false]);
  // The student is owed the weapon again at the register, and no automatic order comes back by itself.
  const owed = await good(call(desk, 'GET', `/v1/pro-shop/discounts?locationId=waunakee&memberId=${kid.id}`));
  assert.deepEqual(owed.owed.map((row: any) => row.systemKey), ['adp_weapon']);
  assert.equal((await runAdpDaily(pool as any)).detail.placed, 0);
  assert.equal((await good(call(giver, 'POST', path, { reason: 'Wrong student' }))).message, 'Already taken back.');
  // A weapon the family already has: the piece goes back on the count only when the box is ticked.
  await setShelf(1);
  const other = await student();
  const mine = await cleared(other);
  await good(press(desk, mine, 'hand-over'));
  assert.equal(await shelf(), 0);
  const back = await good(call(giver, 'POST', `/v1/pro-shop/discounts/sales/adp:${mine}:weapon/void`, { reason: 'Came back unused', restock: true }));
  assert.match(back.message, /^Taken back\. 1 went back on the shelf count\./);
  assert.deepEqual([await shelf(), await states(mine)], [1, ['uniform:placed', 'weapon:taken_back']]);
});

test('25. cancel on Orders is refused for a placed free item, and a line canceled anyway shows as canceled', async () => {
  const kid = await student();
  const id = await cleared(kid);
  const weapon = await lineOf(id, 'weapon');
  const uniform = await lineOf(id, 'uniform');
  for (const line of [weapon, uniform]) await refused(move(desk, [line.id], 'canceled'), 409, 'free_item_on_record');
  assert.equal((await lineOf(id, 'weapon')).status, 'needs_ordering');
  // With shop_discounts off the board cancels as it always did. The card then says so.
  await pool.query(`update pro_shop_desk_lines set status = 'canceled' where id = $1`, [weapon.id]);
  const form = await formOf(desk, id);
  assert.deepEqual([item(form, 'weapon').state, item(form, 'weapon').line.status, item(form, 'weapon').mayHandOver], ['placed', 'canceled', false]);
  // Still open on the card, so somebody decides.
  assert.equal((await listOf(desk)).applications.some((row: any) => row.id === id), true);
  assert.equal((await runAdpDaily(pool as any)).detail.canceledOnOrders, 1);
  await refused(press(desk, id, 'hand-over'), 409, 'not_open', WORDS.notOpen);
});

test('26. hand over lowers the count once, and never takes a piece that is not free', async () => {
  await setShelf(2);
  const kid = await student();
  const id = await cleared(kid);
  let form = await formOf(desk, id);
  assert.deepEqual([item(form, 'weapon').mayHandOver, item(form, 'weapon').freeOnShelf, item(form, 'uniform').mayHandOver, item(form, 'uniform').freeOnShelf], [true, 2, false, null]);
  const said = await good(press(desk, id, 'hand-over'));
  assert.deepEqual([said.message, await shelf(), (await lineOf(id, 'weapon')).status], ['Handed over. The shelf count went down by 1.', 1, 'picked_up']);
  assert.equal(item(said.application, 'weapon').mayHandOver, false);
  await refused(press(desk, id, 'hand-over'), 409, 'not_open', WORDS.notOpen);
  assert.equal(await shelf(), 1);
  assert.equal(await count(`audit_log where action = 'adp_free_item' and entity_id = $1 and detail->>'what' = 'handed_over'`, [id]), 1);

  // Nothing free on the shelf: refused, and the line stays open.
  await setShelf(0);
  const none = await cleared(await student());
  assert.equal(item(await formOf(desk, none), 'weapon').freeOnShelf, 0);
  await refused(press(desk, none, 'hand-over'), 409, 'not_on_shelf', WORDS.notOnShelf);
  assert.deepEqual([(await lineOf(none, 'weapon')).status, await shelf()], ['needs_ordering', 0]);

  // The one piece on the shelf is held for an app order whose card was charged. It is not taken.
  await setShelf(1);
  const appKey = 'app:0001abcdef0123456789abcdef0123456789';
  await pool.query(`insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, attempt_count) values ($1, 'charge', 'waunakee', 4748, 'appadp0001', 'approved', 1)`, [appKey]);
  await pool.query(`insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status) values ($1, 'waunakee', 'Other Family', 'card', $2::jsonb, 'open')`,
    [appKey, JSON.stringify([{ itemId: dragon, name: 'Combat Weapon Dragon', variant: 'Youth', qty: 1 }])]);
  await pool.query(`insert into shop_app_orders (sale_key, location_id, lines_hash, subtotal_cents, tax_cents, tax_rate_milli, total_cents) values ($1, 'waunakee', $2, 4500, 248, 5500, 4748)`, [appKey, 'a'.repeat(64)]);
  await pool.query(`insert into shop_app_order_lines (sale_key, line_no, item_id, item_name, variant, qty, unit_cents, said, hold_qty) values ($1, 0, $2, 'Combat Weapon Dragon', 'Youth', 1, 4500, 'here', 1)`, [appKey, dragon]);
  try {
    assert.equal(item(await formOf(desk, none), 'weapon').freeOnShelf, 0);
    await refused(press(desk, none, 'hand-over'), 409, 'not_on_shelf');
    assert.deepEqual([(await lineOf(none, 'weapon')).status, await shelf()], ['needs_ordering', 1]);
  } finally {
    for (const table of ['shop_app_order_lines', 'shop_app_orders', 'pro_shop_sale_stock']) await pool.query(`delete from ${table} where sale_key = $1`, [appKey]);
    await pool.query(`delete from billing_gateway_claims where idempotency_key = $1`, [appKey]);
  }

  // Two hand overs at once for the last piece: one wins.
  const rival = await cleared(await student());
  const both = await Promise.all([press(desk, none, 'hand-over'), press(lead, rival, 'hand-over')]);
  assert.deepEqual(both.map(got => got.status).sort(), [200, 409], JSON.stringify(both.map(got => got.body)));
  assert.equal(both.find(got => got.status === 409)!.body.error.code, 'not_on_shelf');
  assert.deepEqual([await shelf(), [(await lineOf(none, 'weapon')).status, (await lineOf(rival, 'weapon')).status].sort()], [0, ['needs_ordering', 'picked_up']]);
});

test('27. Picked up straight from Needs ordering is refused, and Received then Picked up leaves the count where it started', async () => {
  await setShelf(3);
  const kid = await student();
  const id = await cleared(kid);
  const weapon = await lineOf(id, 'weapon');
  const uniform = await lineOf(id, 'uniform');
  await refused(move(desk, [weapon.id], 'picked_up'), 409, 'adp_not_received', WORDS.notReceived);
  // A bulk move with it in the list moves nothing.
  const plain = await insertDeskLine(pool as any, { locationId: 'waunakee', itemId: tee, buyerName: 'Walk In', itemName: 'Team Tee', variant: 'M', kind: 'special', status: 'needs_ordering', note: '', soldOn: TODAY, qty: 1, requestKey: `adp-test-plain-${id}` } as any, 'desk@example.test');
  await refused(move(desk, [plain.id, weapon.id], 'picked_up'), 409, 'adp_not_received');
  assert.deepEqual([(await lineOf(id, 'weapon')).status, (await one(`select status from pro_shop_desk_lines where id = $1`, [plain.id])).status, await shelf()], ['needs_ordering', 'needs_ordering', 3]);
  // Ready for pickup is the same step in two taps: it adds no piece, so Picked up after it would take none off.
  await refused(move(desk, [weapon.id], 'ready_for_pickup'), 409, 'adp_not_received', WORDS.notReceived);
  await refused(move(desk, [plain.id, weapon.id], 'ready_for_pickup'), 409, 'adp_not_received');
  // A status sent in another shape is read the way the board reads it.
  await refused(call(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [weapon.id], status: ['picked_up'] }), 409, 'adp_not_received');
  await refused(call(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [weapon.id], status: ['ready_for_pickup'] }), 409, 'adp_not_received');
  // A request with no staff login gets the board's own answer, not this one.
  assert.equal((await call('', 'POST', '/v1/pro-shop/desk/status', { ids: [weapon.id], status: 'picked_up' })).status, 401);
  assert.deepEqual([(await lineOf(id, 'weapon')).status, (await one(`select status from pro_shop_desk_lines where id = $1`, [plain.id])).status, await shelf()], ['needs_ordering', 'needs_ordering', 3]);
  await good(move(desk, [weapon.id], 'ordered'));
  await refused(move(desk, [weapon.id], 'picked_up'), 409, 'adp_not_received');
  await refused(move(desk, [weapon.id], 'ready_for_pickup'), 409, 'adp_not_received');
  // With the switch off the line is still guarded, and the sentence names only what still works.
  await flag('adp_auto_orders', false);
  await refused(move(desk, [weapon.id], 'picked_up'), 409, 'adp_not_received', WORDS.notReceivedOff);
  assert.doesNotMatch(WORDS.notReceivedOff, /Hand over|card/);
  await flag('adp_auto_orders', true);
  // The guard is about the free weapon only. Any other line moves as before.
  await good(move(desk, [plain.id], 'picked_up'));
  await good(move(desk, [uniform.id], 'ordered'));
  // Received adds the piece that came in. Picked up takes it off again.
  await good(move(desk, [weapon.id], 'received'));
  assert.equal(await shelf(), 4);
  assert.equal(item(await formOf(desk, id), 'weapon').freeOnShelf, 4);
  // Once it is received the line holds its piece: Ready for pickup, then Picked up, takes that piece off.
  await good(move(desk, [weapon.id], 'ready_for_pickup'));
  await good(move(desk, [weapon.id], 'picked_up'));
  assert.deepEqual([await shelf(), (await lineOf(id, 'weapon')).status], [3, 'picked_up']);
  // Both items are with the family or made: the form is done when the uniform is picked up too.
  assert.equal((await listOf(desk)).applications.some((row: any) => row.id === id), true);
  await good(move(desk, [uniform.id], 'received'));
  await good(move(desk, [uniform.id], 'picked_up'));
  assert.equal((await listOf(desk)).applications.some((row: any) => row.id === id), false);
});

test('28. freeAdp is true only on the lines of a placed free weapon, and the key is missing on every other line', async () => {
  const kid = await student();
  const id = await cleared(kid);
  const weapon = await lineOf(id, 'weapon');
  const uniform = await lineOf(id, 'uniform');
  const plain = await insertDeskLine(pool as any, { locationId: 'waunakee', itemId: dragon, buyerName: 'Walk In', itemName: 'Combat Weapon Dragon', variant: 'Adult', kind: 'special', status: 'needs_ordering', note: '', soldOn: TODAY, qty: 1, requestKey: `adp-test-paid-${id}` } as any, 'desk@example.test');
  const board = await good(call(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee'));
  const byId = new Map<string, any>(board.lines.map((line: any) => [line.id, line]));
  assert.equal(byId.get(weapon.id).freeAdp, true);
  for (const line of board.lines) if (line.id !== weapon.id && !/:weapon:0$/.test(String(line.requestKey || ''))) assert.equal('freeAdp' in line, false, line.itemName);
  assert.deepEqual(['freeAdp' in byId.get(uniform.id), 'freeAdp' in byId.get(plain.id)], [false, false]);
  assert.equal(board.lines.filter((line: any) => line.freeAdp === true).length, await count(`adp_free_items where item = 'weapon' and state = 'placed'`));
  // The answer of a move carries it too.
  const moved = await good(move(desk, [weapon.id], 'ordered'));
  assert.ok(JSON.stringify(moved).includes('"freeAdp":true'));
  // Taken back: it is an ordinary canceled line again.
  await good(call(giver, 'POST', `/v1/pro-shop/discounts/sales/adp:${id}:weapon/void`, { reason: 'Wrong student' }));
  const after2 = await good(call(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee'));
  assert.equal('freeAdp' in after2.lines.find((line: any) => line.id === weapon.id), false);
});

// --- Off and safety --------------------------------------------------------------------------------

test('29. with either switch off every route, the morning job and the Orders list are what they were', async () => {
  const kid = await student();
  const id = await cleared(kid);
  const waiting = await send(await student());
  const snapshot = async () => JSON.stringify([
    (await pool.query(`select to_jsonb(a) - 'updated_at' as row from program_applications a order by id`)).rows, (await pool.query(`select to_jsonb(i) as row from adp_free_items i order by id`)).rows,
    (await pool.query(`select to_jsonb(s) - 'updated_at' as row from adp_order_settings s`)).rows, await count('shop_discount_sales'), await count('pro_shop_desk_lines'), await count('audit_log')]);
  const direct = async () => (await handleDesk({ method: 'GET', parts: ['v1', 'pro-shop', 'desk'], search: new URLSearchParams('locationId=waunakee'), actor: { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, platformRole: 'front_desk' } as any, body: {}, pool: pool as any })).body;
  const stepsOn = (await runDailyJobs(pool as any, {} as any, { attemptCharge: never as any, fetch: never as any })).map(job => job.job);
  assert.equal(stepsOn.filter(job => job === 'adp_free_items').length, 1);
  assert.equal(stepsOn[stepsOn.indexOf('adp_free_items') - 1], 'shop_discounts');
  for (const key of ['adp_auto_orders', 'shop_discounts']) {
    await flag(key, false);
    const before2 = await snapshot();
    assert.deepEqual(await good(call(desk, 'GET', '/v1/pro-shop/adp-orders')), { on: false });
    assert.deepEqual(await good(call(boss, 'GET', '/v1/pro-shop/adp-orders?school=all&show=done')), { on: false });
    const writes: Array<[string, Record<string, unknown>]> = [['match', { memberId: kid.id }], ['details', { uniformSize: '4' }], ['approve', { approve: true }], ['fee', { note: 'Paid at the desk' }],
      ['hold', { on: true, note: 'Wait for the family' }], ['order', {}], ['decline', { note: 'Changed its mind' }], ['hand-over', {}]];
    for (const [what, body] of writes) {
      for (const form of [id, waiting]) {
        const got = await press(boss, form, what, body);
        assert.deepEqual([what, got.status, got.body], [what, 409, { on: false, error: { code: 'off', message: 'Free ADP items are off. Nothing was changed.' } }]);
      }
    }
    const put = await call(boss, 'PUT', '/v1/pro-shop/adp-orders/settings', { autoPlace: false });
    assert.deepEqual([put.status, put.body.on, put.body.error.code], [409, false, 'off']);
    await refused(post(formBody(kid)), 409, 'off');
    assert.deepEqual(await good(call('', 'GET', ITEMS)), { on: false });
    assert.equal(await snapshot(), before2, key);
    // The morning job has the steps it had before this work, in the same order.
    await pool.query(`delete from job_runs`);
    const steps = (await runDailyJobs(pool as any, {} as any, { attemptCharge: never as any, fetch: never as any })).map(job => job.job);
    assert.deepEqual(steps, stepsOn.filter(job => job !== 'adp_free_items'), key);
    assert.equal(await count(`job_runs where job = 'adp_free_items'`), 0);
    assert.equal(await snapshot(), before2, key);
    // The Orders list is the list the board itself gives: no line has the key.
    const board = await good(call(desk, 'GET', '/v1/pro-shop/desk?locationId=waunakee'));
    assert.equal(JSON.stringify(board), JSON.stringify(await direct()));
    assert.equal(JSON.stringify(board).includes('freeAdp'), false);
    assert.ok(board.lines.length > 0);
    await flag(key, true);
  }
  // A staff login is needed with the switch off too, and a family login never gets in.
  const family2 = login({ role: 'guardian', email: kid.email, locationIds: [], familyIds: [kid.family], platformRole: 'family' });
  for (const who of ['', family2]) {
    const got = await call(who, 'GET', '/v1/pro-shop/adp-orders');
    assert.ok(got.status === 401 || got.status === 403, JSON.stringify(got.body));
  }
});

test('30. the guard and the marks let a request through when the tables are missing', async () => {
  const gone = { query: async () => { throw Object.assign(new Error('relation "adp_free_items" does not exist'), { code: '42P01' }); } } as any;
  const id = randomUUID();
  await adpDeskGuard(gone, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'picked_up' });
  const answer = { status: 200, body: { lines: [{ id, status: 'needs_ordering' }], counts: {} } };
  assert.equal(await adpDeskMarks(gone, answer), answer);
  await adpDeskGuard(gone, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'ready_for_pickup' });
  // Anything that is not a move to Ready for pickup or Picked up is not even asked about. Nor is Undo, or a request with no staff login.
  let asked = 0;
  const counting = { query: async () => { asked += 1; return { rows: [], rowCount: 0 }; } } as any;
  await adpDeskGuard(counting, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'received' });
  await adpDeskGuard(counting, 'GET', ['v1', 'pro-shop', 'desk'], {});
  await adpDeskGuard(counting, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: ['not-an-id'], status: 'picked_up' });
  await adpDeskGuard(counting, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'picked_up', undo: true });
  await adpDeskGuard(counting, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'picked_up' }, null);
  await adpDeskGuard(counting, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'picked_up' }, { role: 'guardian' } as any);
  assert.equal(asked, 0);
  await adpDeskGuard(counting, 'POST', ['v1', 'pro-shop', 'desk', 'status'], { ids: [id], status: 'picked_up' }, { role: 'staff' } as any);
  assert.equal(asked, 1);
  // An answer that is not a list of lines is handed back as it is.
  const refusedAnswer = { status: 409, body: { error: { code: 'x', message: 'y' } } };
  assert.equal(await adpDeskMarks(pool as any, refusedAnswer), refusedAnswer);
  const empty = { status: 200, body: { lines: [], counts: {} } };
  assert.equal(await adpDeskMarks(pool as any, empty), empty);
});

test('31. the morning job detail has numbers only', async () => {
  const kid = await student();
  await cleared(kid);
  await send(await student());
  const held = await send(await student());
  await good(press(desk, held, 'hold', { on: true, note: 'Wait for the family' }));
  const jobs = await runDailyJobs(pool as any, {} as any, { attemptCharge: never as any, fetch: never as any });
  const mine = jobs.find(job => job.job === 'adp_free_items')!;
  assert.equal(mine.status, 'done');
  assert.deepEqual(Object.keys(mine.detail).sort(), ['canceledOnOrders', 'failed', 'hadBefore', 'held', 'leftProgram', 'matched', 'noStudent', 'placed', 'waiting']);
  for (const [name, value] of Object.entries(mine.detail)) assert.equal(typeof value, 'number', name);
  assert.deepEqual([mine.detail.waiting, mine.detail.held, mine.detail.failed, mine.detail.leftProgram, mine.detail.noStudent], [4, 1, 0, 0, 0]);
  // A form nobody matched to a student is counted, so it is not left waiting unseen.
  await send({ name: 'Nobody Known', email: 'no.family.here@example.test' });
  assert.equal((await runAdpDaily(pool as any)).detail.noStudent, 1);
  const saved = await one(`select status, detail from job_runs where job = 'adp_free_items'`);
  assert.deepEqual([saved.status, Object.values(saved.detail).every(value => typeof value === 'number')], ['done', true]);
  assert.doesNotMatch(JSON.stringify(saved.detail), /@|Sample|Kid/);
  // A student who left the program with an open item is counted, never changed.
  const made = await one(`select ms.id from memberships ms join membership_members mm on mm.membership_id = ms.id where mm.member_id = $1`, [kid.id]);
  await pool.query(`update imported_billing_schedules set plan_name = 'Test Standard' where membership_id = $1`, [made.id]);
  const out = await runAdpDaily(pool as any);
  assert.deepEqual([out.detail.leftProgram, out.partial], [1, false]);
  const form = (await listOf(desk)).applications.find((row: any) => row.student?.id === kid.id);
  assert.deepEqual([form.leftProgram, form.items.map((row: any) => row.state)], [true, ['placed', 'placed']]);
  assert.equal(gateway.sent.length + gateway.emails.length, 0);
});

// --- Fixes after the reviews ------------------------------------------------------------------------

test('32. a free ADP sale is never the proof of payment for a stock list saved under its sale number', async () => {
  const tees = async () => Number((await one(`select qty from pro_shop_location_stock where item_id = $1 and location_id = 'waunakee'`, [tee]))?.qty ?? 0);
  await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', 5) on conflict (item_id, location_id) do update set qty = excluded.qty`, [tee]);
  const list = (saleKey: string) => ({ saleKey, method: 'none', free: true, locationId: 'waunakee', buyerName: 'Walk In', lines: [{ itemId: tee, name: 'Team Tee', variant: 'M', qty: 3 }] });
  const stock = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/v1/pro-shop/sales/stock', body);

  // The order first: the weapon is placed, then somebody saves a stock list under its sale number.
  const first = await cleared(await student());
  const placedKey = `adp:${first}:weapon`;
  assert.equal((await one(`select status, total_cents, source from shop_discount_sales where sale_key = $1`, [placedKey])).source, 'adp_application');
  for (const action of ['start', 'finish']) await refused(stock(desk, { action, ...list(placedKey) }), 400, 'bad_key');
  assert.deepEqual([await count('pro_shop_sale_stock where sale_key = $1', [placedKey]), await tees()], [0, 5]);
  // The uniform's number is closed the same way, and so is the number of a form that still waits.
  await refused(stock(desk, { action: 'start', ...list(`adp:${first}:uniform`) }), 400, 'bad_key');
  const waiting = await send(await student());
  await refused(stock(desk, { action: 'start', ...list(`adp:${waiting}:weapon`) }), 400, 'bad_key');

  // The row first: the list was saved while discounts were off, when the register did not look at sale numbers.
  const other = await student();
  const second = await send(other);
  const rowKey = `adp:${second}:weapon`;
  await flag('shop_discounts', false);
  await good(stock(desk, { action: 'start', ...list(rowKey), free: undefined }));
  await flag('shop_discounts', true);
  assert.equal((await one(`select status from pro_shop_sale_stock where sale_key = $1`, [rowKey])).status, 'open');
  await good(press(lead, second, 'approve', { approve: true }));
  await good(press(lead, second, 'fee', { note: 'Paid at the desk' }));
  assert.deepEqual(await states(second), ['uniform:placed', 'weapon:placed']);
  // A person finishing it by hand is refused: the free ADP sale is not its proof.
  await refused(stock(desk, { action: 'finish', saleKey: rowKey }), 409, 'no_payment');
  assert.equal(await tees(), 5);
  // The morning sweep does not finish it either, however old it is.
  await pool.query(`update pro_shop_sale_stock set created_at = now() - interval '2 days' where sale_key = $1`, [rowKey]);
  assert.deepEqual(await finishPaidSales(pool as any), { found: 0, finished: 0 });
  assert.deepEqual([await tees(), (await one(`select status from pro_shop_sale_stock where sale_key = $1`, [rowKey])).status, await count('manual_payments')], [5, 'open', 0]);
  // The list of sales to settle says it never finished, and it can be removed.
  const open = (await good(call(desk, 'GET', '/v1/pro-shop/sales/unfinished'))).sales.find((sale: any) => sale.saleKey === rowKey);
  assert.deepEqual([open.paid, open.note], [false, 'This free sale was not finished. Remove it from the list. Nothing was taken off the shelf.']);
  // Take back still takes the weapon off Orders, as if that list was not there.
  const line = await lineOf(second, 'weapon');
  const back = await good(call(giver, 'POST', `/v1/pro-shop/discounts/sales/${rowKey}/void`, { reason: 'Wrong student', restock: true }));
  assert.match(back.message, /^Taken back\. 1 came off Orders\./);
  assert.deepEqual([(await one(`select status from pro_shop_desk_lines where id = $1`, [line.id])).status, await states(second), await tees(), await shelf()], ['canceled', ['uniform:placed', 'weapon:taken_back'], 5, 0]);
  assert.deepEqual((await good(stock(desk, { action: 'drop', saleKey: rowKey }))), { dropped: true });

  // A free sale of the register itself is still its own proof, as before.
  const kid = await student();
  const key = `pos-${randomUUID()}`;
  await good(stock(desk, { action: 'start', saleKey: key, method: 'none', free: true, locationId: 'waunakee', buyerName: kid.name, lines: [{ itemId: dragon, name: 'Combat Weapon Dragon', variant: 'Youth', qty: 1 }] }));
  await good(call(desk, 'POST', '/v1/pro-shop/discounts/free-sale', { saleKey: key, locationId: 'waunakee', memberId: kid.id, lines: [{ refId: dragon, description: 'Combat Weapon Dragon', qty: 1, variant: 'Youth', stockLine: 0 }], discounts: [{ line: 0, ruleId: weaponRule }] }));
  await good(stock(desk, { action: 'finish', saleKey: key }));
  assert.equal((await one(`select status from pro_shop_sale_stock where sale_key = $1`, [key])).status, 'done');
});

test('33. Undo last step after a hand over puts the piece back, so a second hand over does not lower the count twice', async () => {
  await setShelf(3);
  const kid = await student();
  const id = await cleared(kid);
  const weapon = await lineOf(id, 'weapon');
  const undo = (who: string, line = weapon.id) => call(who, 'POST', '/v1/pro-shop/desk/status', { ids: [line], undo: true });
  const kept = async (line = weapon.id) => one(`select status, stock_added_qty as added, stock_removed_qty as removed from pro_shop_desk_lines where id = $1`, [line]);
  const free = async (form: string) => item(await formOf(desk, form), 'weapon').freeOnShelf;
  await good(press(desk, id, 'hand-over'));
  assert.deepEqual([await shelf(), await kept()], [2, { status: 'picked_up', added: 1, removed: 1 }]);
  // A mis tap: the front desk goes back a step on Orders. The piece is on the count again, set aside for this student.
  await good(undo(desk));
  assert.deepEqual([await shelf(), await kept(), await free(id)], [3, { status: 'received', added: 1, removed: 0 }, 3]);
  const form = await formOf(desk, id);
  assert.deepEqual([item(form, 'weapon').mayHandOver, item(form, 'weapon').line.status], [true, 'received']);
  // Another student's free weapon does not get the piece that is set aside.
  const rival = await cleared(await student());
  assert.equal(await free(rival), 2);
  // There is no earlier step to go back to, and the line cannot be put back to Needs ordering or Ordered:
  // the board would take a piece off the count that it never added.
  await refused(undo(desk), 409, 'nothing_to_undo');
  for (const status of ['needs_ordering', 'ordered']) await refused(move(desk, [weapon.id], status), 409, 'adp_set_aside', WORDS.setAside);
  await refused(call(desk, 'POST', '/v1/pro-shop/desk/status', { ids: [(await lineOf(rival, 'weapon')).id, weapon.id], status: ['ordered'] }), 409, 'adp_set_aside');
  assert.deepEqual([await shelf(), await kept(), (await lineOf(rival, 'weapon')).status], [3, { status: 'received', added: 1, removed: 0 }, 'needs_ordering']);
  // The real hand over, later. One weapon, one piece off the count.
  await good(press(desk, id, 'hand-over'));
  assert.deepEqual([await shelf(), await kept(), await count('shop_discount_uses where sale_key = $1 and status = $2', [`adp:${id}:weapon`, 'applied'])], [2, { status: 'picked_up', added: 1, removed: 1 }, 1]);
  // Or the board's own Picked up, after another Undo: the same one piece.
  await good(undo(desk));
  assert.equal(await shelf(), 3);
  await good(move(desk, [weapon.id], 'ready_for_pickup'));
  await good(move(desk, [weapon.id], 'picked_up'));
  assert.deepEqual([await shelf(), await kept()], [2, { status: 'picked_up', added: 1, removed: 1 }]);

  // A line that was received on the board hands over its own piece, Undo gives it back to the line, and it can still go back to Ordered.
  const other = await cleared(await student());
  const line = await lineOf(other, 'weapon');
  await good(move(desk, [line.id], 'received'));
  assert.equal(await shelf(), 3);
  await good(press(desk, other, 'hand-over'));
  assert.equal(await shelf(), 2);
  await good(undo(desk, line.id));
  assert.deepEqual([await shelf(), await kept(line.id)], [3, { status: 'received', added: 1, removed: 0 }]);
  await good(move(desk, [line.id], 'ordered'));
  assert.deepEqual([await shelf(), await kept(line.id)], [2, { status: 'ordered', added: 0, removed: 0 }]);

  // Taken back with the piece put back on the count: it goes back once.
  const back = await good(call(giver, 'POST', `/v1/pro-shop/discounts/sales/adp:${id}:weapon/void`, { reason: 'Came back unused', restock: true }));
  assert.match(back.message, /^Taken back\. 1 went back on the shelf count\./);
  // The board itself does not reopen a line whose free item was taken back.
  await refused(undo(desk), 409, 'already_returned');
  assert.deepEqual([await shelf(), (await kept()).status, await states(id)], [3, 'picked_up', ['uniform:placed', 'weapon:taken_back']]);
});

test('34. a hand over waits for a family that is paying for the last piece in the app, and then leaves that piece alone', async () => {
  await setShelf(1);
  const kid = await student();
  const id = await cleared(kid);
  assert.equal(item(await formOf(desk, id), 'weapon').freeOnShelf, 1);
  const appKey = 'app:0002abcdef0123456789abcdef0123456789';
  // The family's payment: it locks the item's stock, saves its hold and the charge, and has not committed yet.
  const paying = await pool.connect();
  let handed: Promise<{ ok: boolean; code?: string }> | null = null;
  try {
    await paying.query('begin');
    await paying.query(`select id from pro_shop_items where id = $1 for update`, [dragon]);
    await paying.query(`insert into billing_gateway_claims (idempotency_key, kind, location_id, amount_cents, invoice_number, status, attempt_count) values ($1, 'charge', 'waunakee', 4748, 'appadp0002', 'approved', 1)`, [appKey]);
    await paying.query(`insert into pro_shop_sale_stock (sale_key, location_id, buyer_name, method, lines, status) values ($1, 'waunakee', 'Other Family', 'card', $2::jsonb, 'open')`,
      [appKey, JSON.stringify([{ itemId: dragon, name: 'Combat Weapon Dragon', variant: 'Youth', qty: 1 }])]);
    await paying.query(`insert into shop_app_orders (sale_key, location_id, lines_hash, subtotal_cents, tax_cents, tax_rate_milli, total_cents) values ($1, 'waunakee', $2, 4500, 248, 5500, 4748)`, [appKey, 'b'.repeat(64)]);
    await paying.query(`insert into shop_app_order_lines (sale_key, line_no, item_id, item_name, variant, qty, unit_cents, said, hold_qty) values ($1, 0, $2, 'Combat Weapon Dragon', 'Youth', 1, 4500, 'here', 1)`, [appKey, dragon]);
    // The desk presses Hand over in the same moment.
    const actor = { role: 'staff', email: 'desk@example.test', locationIds: ['waunakee'], familyIds: [], memberId: null, canFinance: false, platformRole: 'front_desk' } as any;
    handed = handOver(pool as any, id, actor).then(() => ({ ok: true }), (err: any) => ({ ok: false, code: String(err?.code || err) }));
    // It has to wait for the payment. Long enough here for a hand over that does not wait to read the shelf.
    const early = await Promise.race([handed, new Promise<null>(resolve => setTimeout(() => resolve(null), 500))]);
    assert.equal(early, null, 'the hand over waits for the payment that holds the stock');
    await paying.query('commit');
  } catch (err) {
    await paying.query('rollback').catch(() => {});
    throw err;
  } finally {
    paying.release();
  }
  try {
    // The paid order has the piece. The free weapon is not handed over, and the count is where it was.
    assert.deepEqual(await handed, { ok: false, code: 'not_on_shelf' });
    assert.deepEqual([await shelf(), (await lineOf(id, 'weapon')).status, item(await formOf(desk, id), 'weapon').freeOnShelf], [1, 'needs_ordering', 0]);
  } finally {
    for (const table of ['shop_app_order_lines', 'shop_app_orders', 'pro_shop_sale_stock']) await pool.query(`delete from ${table} where sale_key = $1`, [appKey]);
    await pool.query(`delete from billing_gateway_claims where idempotency_key = $1`, [appKey]);
  }
});

test('35. a form with no student shows at every school where the family has a student, so somebody there can pick', async () => {
  // A Verona student. The parent typed a short first name and ticked Waunakee, so the door finds nobody.
  const kid = await student({ school: 'verona', first: 'Alexander', last: 'Farfield', email: 'far.family@example.test' });
  const id = await send({ name: 'Alex Farfield', email: 'far.family@example.test' }, { school: 'waunakee' });
  assert.deepEqual(await one(`select member_id, location_id from program_applications where id = $1`, [id]), { member_id: null, location_id: 'waunakee' });

  // The school on the form sees it and cannot pick: it is told the student's school sees it too.
  let form = await formOf(desk, id);
  assert.deepEqual([form.headline, form.suggestions, form.familySchool, form.schoolId], ['Pick the student.', [], 'elsewhere', 'waunakee']);
  await refused(press(desk, id, 'match', { memberId: kid.id }), 400, 'bad_student', WORDS.badStudent);

  // The student's school sees it too, in its own list and in the list of every school of that login.
  for (const query of ['', '?school=verona']) {
    form = (await listOf(veronaDesk, query)).applications.find((row: any) => row.id === id);
    assert.deepEqual([form.headline, form.suggestions, form.familySchool, form.formSchoolId, form.may.match], ['Pick the student.', [{ id: kid.id, name: kid.name, schoolId: 'verona' }], 'here', 'waunakee', true], query);
  }
  // A school where this family has nobody does not see it, and every press there reads "not found".
  assert.equal((await listOf(eastDesk)).applications.some((row: any) => row.id === id), false);
  await refused(press(eastDesk, id, 'hold', { on: true, note: 'Not ours' }), 404, 'not_found', WORDS.notFound);
  await refused(press(eastDesk, id, 'match', { memberId: kid.id }), 400, 'bad_student');
  // An owner sees it once, under the school on the form.
  assert.equal((await listOf(boss)).applications.filter((row: any) => row.id === id).length, 1);
  assert.equal((await listOf(boss, '?school=verona')).applications.filter((row: any) => row.id === id).length, 1);

  // The front desk in Verona picks the student. The form is Verona's from then on.
  const picked = (await good(press(veronaDesk, id, 'match', { memberId: kid.id }))).application;
  assert.deepEqual([picked.student, picked.schoolId, picked.formSchoolId, picked.familySchool, picked.matchedBy], [{ id: kid.id, name: kid.name }, 'verona', 'waunakee', null, 'staff']);
  assert.equal(await formOf(desk, id), null);
  await refused(press(desk, id, 'hold', { on: true, note: 'Wait' }), 404, 'not_found');
  const approved = (await good(press(veronaLead, id, 'approve', { approve: true }))).application;
  assert.equal(approved.approved.by, 'verona.lead@example.test');

  // A form with no school at all: the student's school sees it, and a school with nobody of this family does not.
  const sib = await student({ school: 'verona', first: 'Benjamin', last: 'Farfield', family: kid.family, email: 'far.family@example.test' });
  const blank = await send({ name: 'Ben Farfield', email: 'far.family@example.test' }, { school: '' });
  form = await formOf(veronaDesk, blank);
  assert.deepEqual([form.schoolId, form.familySchool, form.suggestions.map((row: any) => row.id).sort()], [null, 'here', [kid.id, sib.id].sort()]);
  assert.equal(await formOf(desk, blank), null);
  // A done form with no student shows the same way under Done.
  await good(press(boss, blank, 'decline', { note: 'Sent by mistake' }));
  assert.equal((await listOf(veronaDesk, '?show=done')).applications.some((row: any) => row.id === blank), true);
  assert.equal((await listOf(veronaDesk)).applications.some((row: any) => row.id === blank), false);
  // A form whose family nobody knows is still for an owner alone.
  const stranger = await send({ name: 'Nobody Known', email: 'not.on.file@example.test' }, { school: '' });
  assert.equal(await formOf(veronaDesk, stranger), null);
  assert.equal((await formOf(boss, stranger)).familySchool, null);
});

// --- The owner's answers of December 29 ------------------------------------------------------------

test('36. a Tiger Leaders form of a DeForest student is refused: never approved, never confirmed, never ordered, and the card says why', async () => {
  const refusal = 'Tiger Leaders is not offered at DeForest. Nothing will be ordered. A school lead declines this form.';
  const press409 = 'Tiger Leaders is not offered at DeForest. Nothing was changed. A school lead declines this form.';
  // A DeForest student who is on a Tiger Leaders plan in the data. The door answers the same bytes as for anybody.
  const kid = await student({ school: 'deforest', plan: 'Test Tiger Leaders' });
  const id = await send(kid, { program: 'tiger-leaders', school: 'deforest' });
  for (const who of [deforestDesk, deforestLead, boss]) {
    const form = await formOf(who, id);
    assert.deepEqual([form.headline, form.blockers[0], form.notOffered, form.may.approve, form.may.fee, form.may.order], [refusal, 'not_offered', true, false, false, false]);
  }
  assert.deepEqual([(await formOf(deforestLead, id)).may.decline, (await formOf(deforestDesk, id)).may.decline], [true, false]);
  for (const who of [deforestLead, boss]) {
    await refused(press(who, id, 'approve', { approve: true }), 409, 'not_offered', press409);
    await refused(press(who, id, 'fee', { note: 'Paid at the desk' }), 409, 'not_offered', press409);
    assert.equal((await good(press(who, id, 'order'))).message, `Nothing was ordered. ${refusal}`);
  }
  // Approved and confirmed in the data by an older server: still nothing is ordered, by a press or by the morning job.
  await pool.query(`update program_applications set approved_at = now(), approved_by = 'deforest.lead@example.test', fee_confirmed_at = now(), fee_confirmed_by = 'deforest.lead@example.test', fee_note = 'Paid' where id = $1`, [id]);
  assert.equal((await good(press(deforestDesk, id, 'order'))).message, `Nothing was ordered. ${refusal}`);
  const out = await runAdpDaily(pool as any);
  assert.deepEqual([out.detail.placed, out.detail.failed, await states(id)], [0, 0, ['uniform:waiting', 'weapon:waiting']]);
  assert.equal(await count('shop_discount_sales where sale_key like $1', [`adp:${id}%`]), 0);
  assert.equal(await count('pro_shop_desk_lines where request_key like $1', [`sale:adp:${id}%`]), 0);
  // A school lead declines it, with a note, and it is under Done.
  const declined = await good(press(deforestLead, id, 'decline', { note: 'Not offered at DeForest' }));
  assert.deepEqual([declined.message, await states(id)], ['Declined. Nothing was ordered.', ['uniform:declined', 'weapon:declined']]);

  // It goes by the student's home school, not by the box the parent ticked.
  const ticked = await student({ school: 'deforest', plan: 'Test Tiger Leaders' });
  const wrongBox = await send(ticked, { program: 'tiger-leaders', school: 'waunakee' });
  assert.deepEqual([(await formOf(deforestLead, wrongBox)).headline, (await formOf(deforestLead, wrongBox)).schoolId], [refusal, 'deforest']);
  await refused(press(deforestLead, wrongBox, 'approve', { approve: true }), 409, 'not_offered');

  // Before a student is picked it goes by the school on the form, and says what to do.
  const lost = await send({ name: 'Nobody Known', email: 'not.a.member@example.test' }, { program: 'tiger-leaders', school: 'deforest' });
  const open = await formOf(deforestDesk, lost);
  assert.deepEqual([open.headline, open.blockers.slice(0, 2), open.may.match],
    ['Tiger Leaders is not offered at DeForest. If the student is at another school, pick the student. If not, a school lead declines this form.', ['not_offered', 'student'], true]);
  // A Waunakee student whose parent ticked DeForest: once that student is on the form it is an ordinary form.
  const waunakee = await student({ plan: 'Test Tiger Leaders', email: 'two.schools@example.test', first: 'Jordan', last: 'Twoschools' });
  const mixed = await send({ name: 'Jordan Twoschools', email: 'two.schools@example.test' }, { program: 'tiger-leaders', school: 'deforest' });
  const fine = await formOf(lead, mixed);
  assert.deepEqual([fine.student.id, fine.schoolId, fine.notOffered, fine.headline], [waunakee.id, 'waunakee', false, 'Waiting for a school lead to approve.']);

  // ADP is offered at DeForest: an ADP form of a DeForest student is placed like any other.
  const adp = await student({ school: 'deforest' });
  const adpForm = await send(adp, { school: 'deforest' });
  await good(press(deforestLead, adpForm, 'approve', { approve: true }));
  assert.equal((await good(press(deforestLead, adpForm, 'fee', { note: 'Paid at the desk' }))).message, 'Fee confirmed. Both items are on Orders.');
  assert.deepEqual(await states(adpForm), ['uniform:placed', 'weapon:placed']);
});

test('37. Youth Dragon and Adult Dragon are two sizes of the one combat weapon item: 12 and under gets Youth, 13 and over gets Adult', async () => {
  const combat = String((await one(
    `insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, variants, sort_order, stock_qty)
     values ('combat-weapon', 'Combat Weapon', 'lvlup', 'Weapons', 'Sample', 4500, array['studio_pickup'], $1::jsonb, 2, 0) returning id::text as id`, [JSON.stringify(['Youth Dragon', 'Adult Dragon'])])).id);
  await pool.query(`insert into shop_discount_rule_targets (rule_id, target, item_id) values ($1, 'item', $2)`, [weaponRule, combat]);
  try {
    // One item, picked twice in Settings: once with each size.
    const saved = await good(call(boss, 'PUT', '/v1/pro-shop/adp-orders/settings', { weaponYouthItemId: combat, weaponYouthVariant: 'Youth Dragon', weaponAdultItemId: combat, weaponAdultVariant: 'Adult Dragon' }));
    assert.deepEqual([saved.settings.weaponYouth, saved.settings.weaponAdult], [
      { itemId: combat, variant: 'Youth Dragon', name: 'Combat Weapon', ready: true }, { itemId: combat, variant: 'Adult Dragon', name: 'Combat Weapon', ready: true }]);
    assert.deepEqual(saved.settings.weaponChoices.filter((one: any) => one.itemId === combat).map((one: any) => one.label), ['Combat Weapon, Youth Dragon', 'Combat Weapon, Adult Dragon']);
    // A size the item does not come in is refused.
    await refused(call(boss, 'PUT', '/v1/pro-shop/adp-orders/settings', { weaponYouthItemId: combat, weaponYouthVariant: 'Youth' }), 400, 'bad_item', WORDS.badItem);
    await pool.query(`insert into pro_shop_location_stock (item_id, location_id, qty) values ($1, 'waunakee', 3) on conflict (item_id, location_id) do update set qty = excluded.qty`, [combat]);

    // 12 on the day, the day before the 13th birthday, 13 on the day, and an adult. The form's own answer does not decide.
    const cases: Array<[string, string, string, string]> = [
      [years(12), 'adult', 'youth', 'Youth Dragon'], [years(13, 1), 'adult', 'youth', 'Youth Dragon'], [years(13), 'youth', 'adult', 'Adult Dragon'], [years(34), 'youth', 'adult', 'Adult Dragon']];
    for (const [birth, onForm, size, variant] of cases) {
      const kid = await student({ birth });
      const id = await cleared(kid, { weaponSize: onForm });
      const line = await lineOf(id, 'weapon');
      assert.deepEqual([line.item_id, line.item_name, line.variant, line.qty], [combat, 'Combat Weapon', variant, 1], birth);
      assert.deepEqual(await one(`select weapon_size, weapon_size_from, list_cents from adp_free_items where application_id = $1 and item = 'weapon'`, [id]), { weapon_size: size, weapon_size_from: 'birth_date', list_cents: 4500 });
      const form = await formOf(desk, id);
      // The shelf is counted for the item, so the card is told the count is for both sizes.
      assert.deepEqual([item(form, 'weapon').label, item(form, 'weapon').freeOnShelf, item(form, 'weapon').shelfAllSizes],
        [size === 'youth' ? 'Dragon combat weapon, Youth' : 'Dragon combat weapon, Adult', 3, true]);
      // One use of the one free weapon rule, whichever size it was.
      assert.deepEqual((await pool.query(`select rule_id::text as rule_id, paid_cents, off_cents from shop_discount_uses where sale_key = $1`, [`adp:${id}:weapon`])).rows, [{ rule_id: weaponRule, paid_cents: 0, off_cents: 4500 }]);
    }
    // The public values are those of the one item.
    const seen = await good(call('', 'GET', ITEMS));
    assert.deepEqual([seen.weaponYouthCents, seen.weaponAdultCents], [4500, 4500]);
  } finally {
    await pool.query(`update adp_order_settings set weapon_youth_item_id = $1, weapon_youth_variant = 'Youth', weapon_adult_item_id = $1, weapon_adult_variant = 'Adult'`, [dragon]);
    await pool.query(`delete from shop_discount_rule_targets where rule_id = $1 and item_id = $2`, [weaponRule, combat]);
    await pool.query(`update pro_shop_items set active = false where id = $1`, [combat]);
  }
});

test('38. the free uniform has the Leadership collar for ADP and for Tiger Leaders at no extra cost, and each order says its own program', async () => {
  const standard = Number((await one(`select price_cents from shop_custom_prices where product = 'uniform' and part = 'style' and code = 'ata-mid'`)).price_cents);
  assert.equal(Number((await one(`select price_cents from shop_custom_prices where product = 'uniform' and part = 'collar' and code = 'leadership'`)).price_cents), 0, 'the collar costs nothing on the price list');
  for (const [program, plan, words] of [['adp', 'Test ADP', 'Free with ADP'], ['tiger-leaders', 'Test Tiger Leaders', 'Free with Tiger Leaders']]) {
    const kid = await student({ plan });
    const id = await cleared(kid, { program });
    assert.deepEqual(await states(id), ['uniform:placed', 'weapon:placed'], program);
    const custom = await one(`select price_cents, details from shop_custom_orders where sale_key = $1`, [`adp:${id}:uniform`]);
    const collar = custom.details.find((row: any) => row.label === 'Collar');
    assert.deepEqual([collar.value, collar.cents, Number(custom.price_cents)], ['Leadership Team (Red, white, and blue)', 0, standard], program);
    assert.equal(custom.details.find((row: any) => row.label === 'Price').value, words);
    // The family pays nothing for it: the whole list price is taken off, and there is no tax.
    assert.deepEqual(await one(`select list_cents, off_cents, paid_cents, tax_cents, total_cents from shop_discount_sales where sale_key = $1`, [`adp:${id}:uniform`]),
      { list_cents: standard, off_cents: standard, paid_cents: 0, tax_cents: 0, total_cents: 0 }, program);
    // The lines on Orders name the program the form was for.
    assert.deepEqual([(await lineOf(id, 'uniform')).note, (await lineOf(id, 'weapon')).note], [`${words}. Made to order.`, `${words}. Hand over from the shelf or order it.`]);
  }
});

test('39. a Tiger Leaders form takes sizes 8 and 9, and a held form is not approved or confirmed until the hold is off', async () => {
  // Sizes 8 and 9 are on the list for a Tiger Leaders form as for an ADP form.
  for (const size of ['8', '9']) {
    const kid = await student({ plan: 'Test Tiger Leaders' });
    const id = await send(kid, { program: 'tiger-leaders', size });
    const form = await formOf(desk, id);
    assert.deepEqual([form.program, form.uniformSize, form.headline], ['tiger-leaders', size, 'Waiting for a school lead to approve.'], size);
    await good(press(lead, id, 'approve', { approve: true }));
    assert.equal((await good(press(lead, id, 'fee', { note: 'Paid at the desk' }))).message, 'Fee confirmed. Both items are on Orders.');
    assert.match((await lineOf(id, 'uniform')).variant, new RegExp(`size ${size}$`));
  }
  // On hold: Approve and The fee is paid are not offered, and a press sent by hand is refused.
  const kid = await student();
  const id = await send(kid);
  await good(press(desk, id, 'hold', { on: true, note: 'Mom wants to check the size' }));
  let form = await formOf(lead, id);
  assert.deepEqual([form.may.approve, form.may.fee, form.may.holdOff, form.may.decline, form.may.order], [false, false, true, true, false]);
  const held = 'This form is on hold. A school lead takes it off first. Nothing was changed.';
  for (const who of [lead, boss]) {
    await refused(press(who, id, 'approve', { approve: true }), 409, 'on_hold', held);
    await refused(press(who, id, 'fee', { note: 'Paid at the desk' }), 409, 'on_hold', held);
  }
  assert.equal(await count('program_applications where id = $1 and (approved_at is not null or fee_confirmed_at is not null)', [id]), 0);
  // Off hold: both are offered again and work.
  form = (await good(press(lead, id, 'hold', { on: false }))).application;
  assert.deepEqual([form.may.approve, form.may.fee], [true, true]);
  form = (await good(press(lead, id, 'approve', { approve: true }))).application;
  assert.deepEqual([!!form.approved, form.may.fee], [true, true]);
  // An approval given before the hold can still be taken back while it is held.
  await good(press(desk, id, 'hold', { on: true, note: 'Wait for the family' }));
  form = await formOf(lead, id);
  assert.deepEqual([form.may.approve, !!form.approved], [true, true]);
  assert.equal((await good(press(lead, id, 'approve', { approve: false }))).message, 'Approval taken back.');
});

test('40. The fee is paid is for a school lead or an owner of that school, with a note, and nobody else', async () => {
  const kid = await student();
  const id = await send(kid);
  await good(press(lead, id, 'approve', { approve: true }));
  // Offered to a lead and an owner. Not to the front desk, a login on the short list, or a lead whose role was guessed.
  assert.deepEqual([(await formOf(lead, id)).may.fee, (await formOf(boss, id)).may.fee, (await formOf(desk, id)).may.fee, (await formOf(giver, id)).may.fee, (await formOf(guessed, id)).may.fee],
    [true, true, false, false, false]);
  for (const who of [desk, giver, guessed]) await refused(press(who, id, 'fee', { note: 'Paid by check' }), 403, 'forbidden', WORDS.leadOnly);
  // A lead of another school does not see the form at all.
  await refused(press(veronaLead, id, 'fee', { note: 'Paid by check' }), 404, 'not_found', WORDS.notFound);
  assert.deepEqual([await count('program_applications where fee_confirmed_at is not null'), await states(id)], [0, ['uniform:waiting', 'weapon:waiting']]);
  // An owner taps it, and the tap is written down with who it was.
  const said = await good(press(boss, id, 'fee', { note: 'Paid by check 2051' }));
  assert.deepEqual([said.message, said.application.fee, said.application.feeNote], ['Fee confirmed. Both items are on Orders.', 'confirmed', 'Paid by check 2051']);
  assert.deepEqual(await one(`select fee_confirmed_by, fee_note from program_applications where id = $1`, [id]), { fee_confirmed_by: 'owner@example.test', fee_note: 'Paid by check 2051' });
  assert.equal(await count(`audit_log where action = 'adp_free_item' and entity_id = $1 and detail->>'what' = 'fee_confirmed' and actor_email = 'owner@example.test'`, [id]), 1);
});

test('41. two forms under two spellings picked for one student place one pair, and a free rule with no times per student places nothing', async () => {
  // Neither spelling is the student's name, so the door matches neither and each form gets its own two items.
  const kid = await student();
  const first = await send({ name: 'Buddy Nickname', email: kid.email });
  const second = await send({ name: 'Bud Othername', email: kid.email }, { size: '4' });
  assert.deepEqual([await states(first), await states(second)], [['uniform:waiting', 'weapon:waiting'], ['uniform:waiting', 'weapon:waiting']]);
  for (const id of [first, second]) await good(press(desk, id, 'match', { memberId: kid.id }));
  await autoPlace(false);
  for (const id of [first, second]) {
    await good(press(lead, id, 'approve', { approve: true }));
    await good(press(lead, id, 'fee', { note: 'Paid at the desk by check' }));
  }
  // Both are fully cleared. Two presses at once, and the morning job after: one pair, never two.
  await Promise.all([press(desk, first, 'order'), press(desk, second, 'order')]);
  await autoPlace(true);
  await runAdpDaily(pool as any);
  const all = [...await states(first), ...await states(second)].sort();
  assert.deepEqual(all, ['uniform:had_before', 'uniform:placed', 'weapon:had_before', 'weapon:placed']);
  assert.equal(await count(`shop_discount_uses where member_id = $1 and status = 'applied'`, [kid.id]), 2);
  assert.equal(await count(`pro_shop_desk_lines where request_key like 'sale:adp:%' and buyer_name = $1`, [kid.name]), 2);

  // Somebody blanks "times per student" on the two free rules. Nothing is ordered by itself until it is back.
  const keep = (await pool.query(`select id::text as id, per_member_limit from shop_discount_rules where system_key is not null`)).rows;
  await pool.query(`update shop_discount_rules set per_member_limit = null where system_key is not null`);
  try {
    const other = await student();
    const id = await cleared(other);
    assert.deepEqual(await states(id), ['uniform:waiting', 'weapon:waiting']);
    const form = await formOf(lead, id);
    assert.deepEqual([form.may.order, form.blockers], [false, ['rule']]);
    assert.match(form.headline, /is not set up for this order\. Ask an owner to check Discounts and free items\.$/);
    await good(press(desk, id, 'order'));
    const out = await runAdpDaily(pool as any);
    assert.deepEqual([out.detail.placed, await states(id), await count(`shop_discount_uses where member_id = $1`, [other.id])], [0, ['uniform:waiting', 'weapon:waiting'], 0]);
    // With the limit back, the morning job places it.
    for (const row of keep) await pool.query(`update shop_discount_rules set per_member_limit = $2 where id = $1`, [row.id, row.per_member_limit]);
    await runAdpDaily(pool as any);
    assert.deepEqual(await states(id), ['uniform:placed', 'weapon:placed']);
  } finally {
    for (const row of keep) await pool.query(`update shop_discount_rules set per_member_limit = $2 where id = $1`, [row.id, row.per_member_limit]);
  }
});
