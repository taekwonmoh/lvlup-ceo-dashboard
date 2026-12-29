/**
 * The welcome email of an upgrade, and migration 281, on a real local database. The mail service is
 * a pretend one: nothing leaves this machine. Invented people only.
 *
 * Off is proved first: with every switch off, with the switch on and no day set, and with the
 * Worker's email switch off, nothing is stored, nothing is sent and no upgrade is marked.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { CrmError } from '../src/errors.ts';
import { sendUpgradeWelcomes, upgradeWelcomeEmail, welcomeSchoolName } from '../src/upgrade-welcome-email.ts';
import { makeWorld, type Kid, type World } from './billing-world.ts';

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');
const up = read('../migrations/281_upgrade_welcome.sql');
const undo = read('../migrations/undo/281_upgrade_welcome.sql');
const SQL_DIR = '/private/tmp/claude-501/s/484018672516/scratchpad/build/upgrade-fixes-sql/';
const TODAY = '2027-02-10';

let w: World;
const sent: Array<Record<string, any>> = [];
/** down: the mail service clearly did not take it. lost: no answer came back, so nobody can tell. */
let mail: 'ok' | 'down' | 'lost' = 'ok';
const ENV = { EMAIL_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', PAYMENT_RECEIPTS_ENABLED: '1', RESEND_FROM_LVLUP: 'LVLUP <desk@example.test>' };
const deps = (env: Record<string, string | undefined> = {}) => ({
  env: { ...ENV, ...env }, retryWaits: [],
  log: () => undefined,
  emailSender: async (msg: any) => {
    if (mail === 'down') throw new CrmError(502, 'email_provider_error', 'The mail service refused it.', { providerStatus: 401 });
    if (mail === 'lost') throw new Error('the answer was lost');
    sent.push(msg);
    return { providerMessageId: `m${sent.length}` };
  },
}) as any;
const run = (today = TODAY, env: Record<string, string | undefined> = {}) => sendUpgradeWelcomes(w.pool as any, deps(env), today);

const setSwitch = (on: boolean) => w.pool.query(`update crm_feature_flags set enabled = $1 where key = 'upgrade_welcome_email'`, [on]);
const setFrom = (day: string | null) => w.pool.query(`update upgrade_settings set welcome_from = $1::date where id`, [day]);
const stored = async () => (await w.rows(`select kind, status, idempotency_key from transactional_messages where kind = 'upgrade_welcome' order by created_at, idempotency_key`));
const marked = async (id: string) => (await w.one(`select welcome_sent_at is not null as yes from membership_upgrades where id = $1`, [id])).yes as boolean;

type Up = { kind?: string; state?: string; accessOn?: string; startOn?: string; location?: string };
/**
 * One upgrade row, by the columns of migration 279, as the upgrade step leaves it: an upgrade that was made
 * names the plan the student is on now, and one that waits has its waiting change.
 */
async function upgrade(kid: Kid, over: Up = {}): Promise<string> {
  const state = over.state || 'active';
  const transfer = state !== 'waiting' ? null : (await w.one(
    `insert into membership_transfers (membership_id, effective_on, applied_at) values ($1, $2::date, null) returning id::text as id`, [kid.membership, over.startOn || over.accessOn || TODAY])).id;
  return (await w.one(
    `insert into membership_upgrades (membership_id, member_id, location_id, kind, state, start_on, access_on, new_cents, fee_list_cents, created_by, transfer_id, to_plan_id)
     values ($1, $2, $3, $4, $5, $6::date, $7::date, 25900, 34900, 'desk@example.test', $8, (select plan_id from memberships where id = $1)) returning id::text as id`,
    [kid.membership, kid.member, over.location || 'waunakee', over.kind || 'adp', state, over.startOn || over.accessOn || TODAY, over.accessOn || TODAY, transfer],
  )).id;
}
const secondParent = async (kid: Kid, first: string, email: string, second: string | null = null) => {
  const g = await w.one(`insert into guardians (email, first_name, last_name, secondary_email) values ($1, $2, 'Sample', $3) returning id::text as id`, [email, first, second]);
  await w.pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [kid.family, g.id]);
  return g.id as string;
};
const parentEmail = async (kid: Kid) => (await w.one(`select g.email from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1 and gf.role = 'payer'`, [kid.family])).email as string;

before(async () => { w = await makeWorld('crm_upgrade_welcome_test'); });
after(async () => { await w.pool.end(); });
beforeEach(async () => {
  await w.reset();
  await w.pool.query(`truncate membership_upgrade_dues, membership_step_downs, membership_upgrades, membership_transfers cascade`);
  await w.pool.query(`truncate transactional_messages, outbound_message_log`);
  await w.pool.query(`update crm_feature_flags set enabled = false where key like 'upgrade\\_%'`);
  await setFrom(null);
  sent.length = 0;
  mail = 'ok';
});

/* ── the words ── */

test('the welcome email says exactly what the owner will read', () => {
  const mailOut = upgradeWelcomeEmail({ firstName: 'Pat', studentName: 'Ines', schoolName: 'Waunakee' });
  assert.equal(mailOut.subject, 'Welcome to the Athlete Development Program');
  assert.equal(mailOut.text, [
    'Hi Pat,',
    '',
    'Welcome to the Athlete Development Program. We are glad Ines is part of it.',
    '',
    'Ines gets two free items with this upgrade.',
    '',
    'A free embroidered uniform. It usually takes 2 to 4 weeks to arrive.',
    '',
    'A free Dragon combat weapon. Ask at the front desk if it is in stock. If it is, you can take it home right away.',
    '',
    'Questions? Reply to this email or ask at the front desk.',
    '',
    'See you in class,',
    'LVLUP Martial Arts Waunakee',
  ].join('\n'));
  // No price, no amount, no dash as punctuation, no semicolon, nothing about a card.
  assert.doesNotMatch(mailOut.subject + mailOut.text, /\$|\d{3,}|[—–;]| - |card|fee|tuition|charge/i);
  assert.equal(upgradeWelcomeEmail({ firstName: ' ', studentName: 'Ines', schoolName: 'Verona' }).text.split('\n')[0], 'Hi,');
  assert.match(upgradeWelcomeEmail({ firstName: 'Pat', studentName: 'Ines', schoolName: '' }).text, /See you in class,\nLVLUP Martial Arts$/);
  assert.deepEqual(['waunakee', 'eastmad', 'verona', 'deforest', 'nowhere'].map(welcomeSchoolName), ['Waunakee', 'East Madison', 'Verona', 'DeForest', '']);
});

/* ── off ── */

test('with every switch off nothing is stored, sent or marked, and one row at most is asked for', async () => {
  const kid = await w.kid({ name: 'Ines' });
  const id = await upgrade(kid);
  await setFrom('2027-01-01');
  let asked = 0;
  const counting = { query: (sql: string, params?: unknown[]) => { asked += 1; return w.pool.query(sql, params as any[]); }, connect: () => w.pool.connect() };
  assert.deepEqual(await sendUpgradeWelcomes(counting as any, deps(), TODAY), { welcomeEmails: 0, off: true });
  assert.equal(asked, 1, 'the switch, and nothing else');
  assert.deepEqual([sent.length, (await stored()).length, await marked(id)], [0, 0, false]);
  // Every other upgrade switch on changes nothing: this email has its own.
  await w.pool.query(`update crm_feature_flags set enabled = true where key like 'upgrade\\_%' and key <> 'upgrade_welcome_email'`);
  assert.deepEqual(await run(), { welcomeEmails: 0, off: true });
  assert.deepEqual([sent.length, (await stored()).length, await marked(id)], [0, 0, false]);
});

test('with the switch on and no day set nothing is stored, sent or marked', async () => {
  const kid = await w.kid({ name: 'Ines' });
  const id = await upgrade(kid);
  await setSwitch(true);
  assert.deepEqual(await run(), { welcomeEmails: 0, off: true });
  assert.deepEqual(await run('2030-01-01'), { welcomeEmails: 0, off: true });
  assert.deepEqual([sent.length, (await stored()).length, await marked(id)], [0, 0, false]);
});

test('the Worker email switch still decides: off or not set, nothing is stored, sent or marked', async () => {
  const kid = await w.kid({ name: 'Ines' });
  const id = await upgrade(kid);
  await setSwitch(true);
  await setFrom('2027-01-01');
  let asked = 0;
  const counting = { query: (sql: string, params?: unknown[]) => { asked += 1; return w.pool.query(sql, params as any[]); }, connect: () => w.pool.connect() };
  for (const flag of ['0', undefined, '', 'true']) {
    assert.deepEqual(await sendUpgradeWelcomes(counting as any, deps({ EMAIL_DELIVERY_ENABLED: flag }), TODAY), { welcomeEmails: 0, off: true }, String(flag));
  }
  assert.deepEqual(await sendUpgradeWelcomes(counting as any, undefined, TODAY), { welcomeEmails: 0, off: true });
  assert.equal(asked, 0, 'the database is not even asked');
  assert.deepEqual([sent.length, (await stored()).length, await marked(id)], [0, 0, false]);
  // It was only waiting: with the email switch on it goes out.
  assert.deepEqual(await run(), { welcomeEmails: 1 });
  // A day that is not a day sends nothing.
  for (const bad of ['', 'today', '2027-2-1', '02/10/2027']) assert.deepEqual(await run(bad), { welcomeEmails: 0, off: true });
});

/* ── on ── */

test('on: one email per upgrade, on the first morning on or after the class access day, and never twice', async () => {
  const kid = await w.kid({ name: 'Ines' });
  const id = await upgrade(kid, { accessOn: '2027-02-10', startOn: '2027-03-01', state: 'waiting' });
  await setSwitch(true);
  await setFrom('2027-02-01');
  const money = async () => (await w.one(`select (select count(*) from billing_charge_ledger)::int as ledger, (select count(*) from recurring_billing_items)::int as items,
    (select amount_cents from imported_billing_schedules where id = $1) as bill, (select count(*) from membership_upgrade_dues)::int as dues`, [kid.schedule]));
  const before = await money();

  // The day before class access starts: nothing.
  assert.deepEqual(await run('2027-02-09'), { welcomeEmails: 0 });
  assert.deepEqual([sent.length, await marked(id)], [0, false]);

  assert.deepEqual(await run('2027-02-10'), { welcomeEmails: 1 });
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].to, sent[0].subject], [await parentEmail(kid), 'Welcome to the Athlete Development Program']);
  assert.equal(sent[0].text, upgradeWelcomeEmail({ firstName: 'Pat', studentName: 'Ines', schoolName: 'Waunakee' }).text);
  assert.match(sent[0].text, /^Hi Pat,\n\nWelcome to the Athlete Development Program\. We are glad Ines is part of it\./);
  assert.match(sent[0].text, /LVLUP Martial Arts Waunakee$/);
  assert.equal(await marked(id), true);
  const rows = await stored();
  assert.deepEqual(rows.map(row => [row.kind, row.status]), [['upgrade_welcome', 'sent']]);
  assert.match(rows[0].idempotency_key, new RegExp(`^upgrade-welcome:${id}:[0-9a-f-]{36}$`));

  // The same morning again, the next morning, and a month later: nothing more.
  for (const day of ['2027-02-10', '2027-02-11', '2027-03-10']) assert.deepEqual(await run(day), { welcomeEmails: 0 });
  assert.equal(sent.length, 1);
  // Even with the mark taken off by hand, the record of the email keeps it to one.
  await w.pool.query(`update membership_upgrades set welcome_sent_at = null where id = $1`, [id]);
  assert.deepEqual(await run('2027-02-12'), { welcomeEmails: 0 });
  assert.equal(sent.length, 1);

  // It moved no money: no charge, no bill row, no price and no upgrade payment changed.
  assert.deepEqual(await money(), before);
  assert.equal(w.charges.length, 0);
});

test('on: a late first morning still sends, and an upgrade from before the first day is never emailed', async () => {
  const early = await w.kid({ name: 'Early' });
  const late = await w.kid({ name: 'Later' });
  const onTheDay = await w.kid({ name: 'Edge' });
  const before = await upgrade(early, { accessOn: '2027-01-31' });
  const after = await upgrade(late, { accessOn: '2027-02-03' });
  const edge = await upgrade(onTheDay, { accessOn: '2027-02-01' });
  await setSwitch(true);
  await setFrom('2027-02-01');
  // The job did not run for a week.
  assert.deepEqual(await run('2027-02-10'), { welcomeEmails: 2 });
  assert.deepEqual(sent.map(m => /glad (\w+) is/.exec(m.text)![1]), ['Edge', 'Later'], 'oldest class access day first');
  assert.deepEqual([await marked(before), await marked(after), await marked(edge)], [false, true, true]);
  // Moving the first day forward sends nothing more.
  await setFrom('2027-03-01');
  assert.deepEqual(await run('2027-03-05'), { welcomeEmails: 0 });
  assert.equal(await marked(before), false);
  // Moving it back is the owner saying the older ones should get it too.
  await setFrom('2027-01-15');
  assert.deepEqual(await run('2027-03-06'), { welcomeEmails: 1 });
  assert.match(sent[2].text, /glad Early is/);
});

test('on: only a student new to ADP or Tiger Leaders, and never a cancelled upgrade', async () => {
  await setSwitch(true);
  await setFrom('2027-01-01');
  const never: string[] = [];
  for (const kind of ['tl_to_adp', 'legacy', 'merge', 'year_only']) never.push(await upgrade(await w.kid({ name: 'No' + kind.replace(/_/g, '') }), { kind }));
  never.push(await upgrade(await w.kid({ name: 'Gone' }), { kind: 'adp', state: 'cancelled' }));
  never.push(await upgrade(await w.kid({ name: 'Ninja', location: 'goninjaW' }), { kind: 'adp', location: 'goninjaW' }));
  const adp = await upgrade(await w.kid({ name: 'Ada' }), { kind: 'adp', state: 'active' });
  const tiger = await upgrade(await w.kid({ name: 'Tig', location: 'verona' }), { kind: 'tiger_leaders', state: 'waiting', location: 'verona' });
  assert.deepEqual(await run(), { welcomeEmails: 2 });
  assert.deepEqual(sent.map(m => /glad (\w+) is/.exec(m.text)![1]).sort(), ['Ada', 'Tig']);
  // The same words for both, and each signed by its own school.
  assert.deepEqual(sent.map(m => m.subject), ['Welcome to the Athlete Development Program', 'Welcome to Tiger Leaders']);
  assert.match(sent.find(m => /Tig/.test(m.text))!.text, /LVLUP Martial Arts Verona$/);
  assert.deepEqual([await marked(adp), await marked(tiger)], [true, true]);
  for (const id of never) assert.equal(await marked(id), false);
  assert.deepEqual(await run('2027-06-01'), { welcomeEmails: 0 });
  assert.equal(sent.length, 2);
});

test('on: each parent gets one of their own, a second address gets the same one, and no address gets two', async () => {
  const kid = await w.kid({ name: 'Ines' });
  const first = await parentEmail(kid);
  await secondParent(kid, 'Robin', 'robin@example.test', 'robin.work@example.test');
  await secondParent(kid, 'Same', first.toUpperCase());              // the payer's address again
  await secondParent(kid, 'Made', 'made-up-7@placeholder.invalid');  // nobody reads this one
  await secondParent(kid, 'Blank', '   ');                           // no address typed
  const id = await upgrade(kid);
  await setSwitch(true);
  await setFrom('2027-01-01');
  assert.deepEqual(await run(), { welcomeEmails: 2 });
  assert.deepEqual(sent.map(m => [m.to, m.text.split('\n')[0]]), [
    [first, 'Hi Pat,'], ['robin@example.test', 'Hi Robin,'], ['robin.work@example.test', 'Hi Robin,'],
  ]);
  assert.equal((await stored()).filter(row => row.status === 'sent').length, 2, 'one record per parent');
  assert.equal(await marked(id), true);
  assert.deepEqual(await run('2027-02-11'), { welcomeEmails: 0 });
  assert.equal(sent.length, 3);
});

test('on: a family with no address is marked handled and gets nothing, and an adult with no parent on file gets it', async () => {
  await setSwitch(true);
  await setFrom('2027-01-01');
  const quiet = await w.kid({ name: 'Quiet' });
  await w.pool.query(`update guardians set email = 'none-1@placeholder.invalid' where id in (select guardian_id from guardian_families where family_id = $1)`, [quiet.family]);
  const quietId = await upgrade(quiet);
  assert.deepEqual(await run(), { welcomeEmails: 0 });
  assert.deepEqual([sent.length, (await stored()).length, await marked(quietId)], [0, 0, true]);
  assert.deepEqual(await run('2027-02-11'), { welcomeEmails: 0 }, 'not asked about every morning');

  const adult = await w.kid({ name: 'Grown' });
  await w.pool.query(`delete from guardian_families where family_id = $1`, [adult.family]);
  await w.pool.query(`update members set email = 'grown@example.test' where id = $1`, [adult.member]);
  const adultId = await upgrade(adult);
  assert.deepEqual(await run(), { welcomeEmails: 1 });
  assert.deepEqual([sent[0].to, sent[0].text.split('\n')[0]], ['grown@example.test', 'Hi Grown,']);
  assert.equal((await stored())[0].idempotency_key, `upgrade-welcome:${adultId}:self`);
  // A child whose parents are on file is never written to at the child's own address.
  const child = await w.kid({ name: 'Small' });
  await w.pool.query(`update members set email = 'small@example.test' where id = $1`, [child.member]);
  await upgrade(child);
  assert.deepEqual(await run(), { welcomeEmails: 1 });
  assert.equal(sent[1].to, await parentEmail(child));
  assert.equal(sent.some(m => m.to === 'small@example.test'), false);
});

test('on: when the mail service is down nothing counts as sent, and the next morning sends it once', async () => {
  const kid = await w.kid({ name: 'Ines' });
  const other = await w.kid({ name: 'Omar' });
  const id = await upgrade(kid, { accessOn: '2027-02-09' });
  const otherId = await upgrade(other, { accessOn: '2027-02-10' });
  await setSwitch(true);
  await setFrom('2027-01-01');
  mail = 'down';
  // Both are tried once in this run, not over and over.
  assert.deepEqual(await run('2027-02-10'), { welcomeEmails: 0 });
  assert.deepEqual([sent.length, await marked(id), await marked(otherId)], [0, false, false]);
  assert.equal((await stored()).some(row => row.status === 'sent'), false);
  mail = 'ok';
  assert.deepEqual(await run('2027-02-11'), { welcomeEmails: 2 });
  assert.deepEqual(await run('2027-02-12'), { welcomeEmails: 0 });
  assert.equal(sent.length, 2);
  assert.deepEqual([await marked(id), await marked(otherId)], [true, true]);
});

test('on: when no answer comes back from the mail service, it is not sent a second time', async () => {
  const kid = await w.kid({ name: 'Ines' });
  const id = await upgrade(kid);
  await setSwitch(true);
  await setFrom('2027-01-01');
  mail = 'lost';
  // It may have gone out. Nobody can tell, so it stays marked and is never tried again.
  assert.deepEqual(await run('2027-02-10'), { welcomeEmails: 0 });
  assert.equal(await marked(id), true);
  mail = 'ok';
  for (const day of ['2027-02-10', '2027-02-11', '2027-02-20']) assert.deepEqual(await run(day), { welcomeEmails: 0 });
  assert.equal(sent.length, 0);
});

test('on: two runs at the same moment send one email', async () => {
  const kids = [await w.kid({ name: 'Ava' }), await w.kid({ name: 'Ben' }), await w.kid({ name: 'Cal' })];
  for (const kid of kids) await upgrade(kid);
  await setSwitch(true);
  await setFrom('2027-01-01');
  const [a, b, c] = await Promise.all([run(), run(), run()]);
  assert.equal(a.welcomeEmails + b.welcomeEmails + c.welcomeEmails, 3);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map(m => /glad (\w+) is/.exec(m.text)![1]).sort(), ['Ava', 'Ben', 'Cal']);
  assert.equal((await stored()).filter(row => row.status === 'sent').length, 3);
});

/* ── migration 281 ── */

const kindCheck = async () => String((await w.one(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'transactional_messages_kind_check'`)).def);
const hasTable = async () => (await w.one(`select to_regclass('public.upgrade_settings') is not null as yes`)).yes as boolean;
/** The statements of a file, without comments and blank lines. */
const statements = (sql: string) => sql.split('\n').map(line => line.replace(/\s+$/, '')).filter(line => line && !/^\s*--/.test(line)).join('\n');

test('281 makes one row with no day set, widens the list of account emails, and runs twice', async () => {
  const before = await kindCheck();
  await w.pool.query(up);
  await w.pool.query(up);
  assert.equal(await kindCheck(), before, 'a second run leaves the check as it was');
  assert.deepEqual(await w.rows(`select id, welcome_from from upgrade_settings`), [{ id: true, welcome_from: null }]);
  for (const kind of ['receipt', 'payment_failed', 'waiver_request', 'camp_confirmation', 'referral_reward', 'after_school', 'upgrade_welcome']) assert.ok(before.includes(`'${kind}'`), kind);
  await assert.rejects(w.pool.query(`insert into transactional_messages (kind, channel, idempotency_key, status) values ('upgrade_goodbye', 'email', 'k', 'sent')`), /transactional_messages_kind_check/);
  // Only ever one row.
  await assert.rejects(w.pool.query(`insert into upgrade_settings (id) values (false)`), /check/);
  await assert.rejects(w.pool.query(`insert into upgrade_settings (id) values (true)`), /duplicate key/);
  // A day the owner set is not taken away by a second run.
  await setFrom('2027-02-01');
  await w.pool.query(up);
  assert.equal((await w.one(`select welcome_from::text as day from upgrade_settings`)).day, '2027-02-01');
  // Row level security is on. Staff may read the row and nobody changes it through the app.
  assert.equal((await w.one(`select relrowsecurity as on from pg_class where relname = 'upgrade_settings' and relnamespace = 'public'::regnamespace`)).on, true);
  assert.deepEqual((await w.rows(`select policyname, cmd from pg_policies where schemaname = 'public' and tablename = 'upgrade_settings'`)), [{ policyname: 'upgrade_settings_staff', cmd: 'SELECT' }]);
  const grants = (await w.rows(`select privilege_type from information_schema.role_table_grants where table_name = 'upgrade_settings' and grantee = 'crm_app' order by 1`)).map(row => row.privilege_type);
  assert.deepEqual(grants, ['SELECT']);
  // No long lock, no rewrite of a table that has rows, nothing about money.
  assert.doesNotMatch(statements(up), /alter table (?!upgrade_settings|transactional_messages)|\bupdate \w+ set|delete from|truncate|memberships|membership_|amount|cents/i);
});

test('281 does not need 279, and the job is off on a database that has only one of them', async () => {
  await setSwitch(true);
  await setFrom('2027-01-01');
  const kid = await w.kid({ name: 'Ines' });
  await upgrade(kid);
  // Without the settings table (a database from before 281).
  await w.pool.query(`alter table upgrade_settings rename to upgrade_settings_away`);
  try {
    assert.deepEqual(await run(), { welcomeEmails: 0, off: true });
  } finally { await w.pool.query(`alter table upgrade_settings_away rename to upgrade_settings`); }
  // Without the upgrade tables (a database from before 279), 281 still runs and the job is off.
  await w.pool.query(`alter table membership_upgrades rename to membership_upgrades_away`);
  try {
    await w.pool.query(up);
    assert.deepEqual(await run(), { welcomeEmails: 0, off: true });
  } finally { await w.pool.query(`alter table membership_upgrades_away rename to membership_upgrades`); }
  assert.equal(sent.length, 0);
  assert.deepEqual(await run(), { welcomeEmails: 1 });
});

test('the undo of 281 stops while the switch is on or an email was stored, then runs twice and 281 comes back', async () => {
  await setSwitch(true);
  await assert.rejects(w.pool.query(undo), /Keep 281\. The welcome email switch is on/);
  assert.equal(await hasTable(), true);
  await setSwitch(false);
  await w.pool.query(`insert into transactional_messages (kind, channel, idempotency_key, status) values ('upgrade_welcome', 'email', 'upgrade-welcome:test', 'failed')`);
  await assert.rejects(w.pool.query(undo), /Keep 281\. A welcome email was stored/);
  assert.equal(await hasTable(), true);
  await w.pool.query(`truncate transactional_messages`);

  const wide = await kindCheck();
  await w.pool.query(undo);
  await w.pool.query(undo);
  assert.equal(await hasTable(), false);
  assert.equal(await kindCheck(), wide, 'the list of account emails is never narrowed');
  // The Worker runs without the table: the job is off, also with the switch on.
  await setSwitch(true);
  assert.deepEqual(await run(), { welcomeEmails: 0, off: true });
  await setSwitch(false);
  await w.pool.query(up);
  assert.deepEqual(await w.rows(`select id, welcome_from from upgrade_settings`), [{ id: true, welcome_from: null }]);
});

test('the prepared production files hold the same statements, in one transaction, as crm_owner, with a short lock wait', () => {
  // The prepared files live outside the repo, on the machine that runs the release.
  if (!existsSync(SQL_DIR + 'prod-281-upgrade-welcome.sql')) return;
  const prod = read(SQL_DIR + 'prod-281-upgrade-welcome.sql');
  const prodUndo = read(SQL_DIR + 'prod-281-upgrade-welcome-undo.sql');
  const head = 'begin;\nset local role crm_owner;\nset local lock_timeout = \'8s\';\nset local statement_timeout = \'60s\';\n';
  for (const [file, own, record] of [
    [prod, up, `insert into schema_migrations (name) values ('281_upgrade_welcome.sql') on conflict (name) do nothing;`],
    [prodUndo, undo, `delete from schema_migrations where name = '281_upgrade_welcome.sql';`],
  ]) {
    const body = statements(file);
    assert.ok(body.startsWith(head), 'begins the same way as the 278 file');
    assert.ok(body.includes(statements(own)), 'the very same statements');
    assert.ok(body.includes(statements(own) + '\n' + record + '\ncommit;\nselect '), 'recorded, committed, then one result');
    assert.equal((body.match(/^begin;$/gm) || []).length, 1);
    assert.equal((body.match(/^commit;$/gm) || []).length, 1);
    assert.equal((body.split('\ncommit;\n')[1].match(/;/g) || []).length, 1, 'one result select after the commit');
  }
  // Nothing in the production file sets the day or turns the switch on.
  assert.doesNotMatch(statements(prod), /set welcome_from|enabled = true/);
});

/* ── round 2 review: never to a family whose upgrade is not in force ── */

test('on: no welcome when the membership ended, the waiting change was taken back, or the student is back on another plan', async () => {
  await setSwitch(true);
  await setFrom('2027-01-01');
  // The membership was cancelled before the access day of an upgrade that still waited.
  const gone = await w.kid({ name: 'Gone' });
  const goneId = await upgrade(gone, { state: 'waiting' });
  await w.pool.query(`update memberships set status = 'cancelled' where id = $1`, [gone.membership]);
  // The waiting change was taken back and the upgrade row was left behind.
  const back = await w.kid({ name: 'Back' });
  const backId = await upgrade(back, { state: 'waiting' });
  await w.pool.query(`delete from membership_transfers where membership_id = $1`, [back.membership]);
  // The upgrade was made, and staff then moved the student to another plan.
  const moved = await w.kid({ name: 'Moved' });
  const movedId = await upgrade(moved);
  const other = await w.plan('waunakee', 'Standard Two', 19900);
  await w.pool.query(`update memberships set plan_id = $2 where id = $1`, [moved.membership, other]);
  // One family whose upgrade is in force still gets theirs.
  const stays = await w.kid({ name: 'Stays' });
  const staysId = await upgrade(stays, { state: 'waiting' });
  assert.deepEqual(await run(), { welcomeEmails: 1 });
  assert.deepEqual(sent.map(msg => msg.to), [await parentEmail(stays)]);
  assert.deepEqual([await marked(goneId), await marked(backId), await marked(movedId), await marked(staysId)], [false, false, false, true]);
});

test('a Tiger Leaders upgrade is welcomed to Tiger Leaders, not the Athlete Development Program', () => {
  const words = { firstName: 'Pat', studentName: 'Sam', schoolName: 'Waunakee' };
  const tl = upgradeWelcomeEmail({ ...words, kind: 'tiger_leaders' });
  assert.equal(tl.subject, 'Welcome to Tiger Leaders');
  assert.match(tl.text, /Welcome to Tiger Leaders\. We are glad Sam is part of it\./);
  assert.doesNotMatch(tl.text, /Athlete Development/);
  const adp = upgradeWelcomeEmail({ ...words, kind: 'adp' });
  assert.equal(adp.subject, 'Welcome to the Athlete Development Program');
  assert.match(adp.text, /Welcome to the Athlete Development Program\./);
});
