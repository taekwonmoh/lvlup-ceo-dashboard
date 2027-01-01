/**
 * What the next real GymDesk export does to billing lines that are already here. The real load
 * command runs on a real local database: prepaid families whose first bill is in 2028, plans
 * somebody stopped, students canceled here, and the day the files were downloaded. Invented people.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSchoolBilling } from '../src/billing-plan.ts';
import { chicagoToday } from '../src/dates.ts';
import { handleGymdeskImport } from '../src/gymdesk-import.ts';
import { executeGymdeskLoad } from '../src/gymdesk-load-run.ts';
import { ALLOWED_PROJECT_REF } from '../src/test-copy-guard.ts';
import { makeWorld, type World } from './billing-world.ts';

const DB = 'crm_next_load_test';
let w: World;
let dir = '';
before(async () => { w = await makeWorld(DB); dir = await mkdtemp(join(tmpdir(), 'next-load-')); });
after(async () => { await w.pool.end(); await rm(dir, { recursive: true, force: true }); });
// As it is today: no school is billed here yet.
const clean = async () => { await w.reset(); await w.pool.query('update merchant_accounts set billing_start_on = null'); for (const table of ['imported_payments', 'import_runs', 'external_ids']) await w.pool.query(`delete from ${table}`); };
beforeEach(clean);
/** The answer the desk gets, as the owner unless said otherwise. */
const api = async (method: string, path: string, body?: unknown, who: Record<string, unknown> = {}) => (await w.call(w.login(who), method, path, body)).body;

/** One student in the files. `plan: null` is a student GymDesk has as active with no autopay. */
type Row = { id: string; plan?: string | null; amount?: string; every?: string; next?: string };
const OTHER: Row = { id: '20000999' };
const us = (day: string) => { const [y, m, d] = day.split('-').map(Number); return `${m}/${d}/${y}`; };
const every = (row: Row) => row.every || 'Every Month';

async function exportFiles(rows: Row[], rates: Array<[string, string, string]> = []) {
  const all = [...rows, OTHER];
  const people = [...new Map(all.map(row => [row.id, row])).values()];
  await writeFile(join(dir, 'members-active.csv'), ['Member ID,First Name,Last Name,Email,Phone,Status,Type,Joined',
    ...people.map(row => `${row.id},Kid${row.id},Sample,p${row.id}@example.test,(608) 555-0101,Active,Member,1/2/2024`)].join('\n') + '\n');
  await writeFile(join(dir, 'recurring.csv'), ['member_name,gymdesk_member_id,plan,amount,frequency,next_payment_date,discount,payment_method_type,card_on_file',
    ...all.filter(row => row.plan !== null).map(row => `Kid${row.id} Sample,${row.id},${row.plan || 'Standard'},${row.amount || '100.00'},${every(row)},${us(row.next || '2027-02-01')},,Payment Card,yes`)].join('\n') + '\n');
  await writeFile(join(dir, 'rates.txt'), ['profile_id,new_rate,first_2027_charge', ...rates.map(row => row.join(','))].join('\n') + '\n', { mode: 0o600 });
  return rates.length ? join(dir, 'rates.txt') : undefined;
}

/** Somebody else's payments in the file: the day, and what GymDesk says about it. */
type Payment = [day: string, status?: string];

/** The dry run and then the real load, as a person types it. */
async function load(rows: Row[], options: { rates?: Array<[string, string, string]>; exportedOn?: string; plainPrices?: boolean; payments?: Payment[]; badRows?: string[]; checked?: string } = {}) {
  const ratesFinalPath = await exportFiles(rows, options.rates);
  await writeFile(join(dir, 'payments-all.csv'), ['Scheduled,Charge Date,Member ID,Name,Description,Invoice #,Status,Type,Payment Class,Amount,Tax,Processing Fee,Total,Refunded,Transaction ID',
    ...(options.payments || []).map(([day, status = 'Approved'], n) => `${us(day)},${status === 'Scheduled' ? '' : us(day)},${OTHER.id},Kid${OTHER.id} Sample,Standard,${day.replaceAll('-', '')}${n},${status},Payment Card,Recurring,100.00,0,0,100.00,0,${status === 'Scheduled' ? '' : `t${day}`}`),
    ...(options.badRows || [])].join('\n') + '\n');
  const manifestPath = join(dir, 'manifest.json');
  const run = (commit: boolean, loadConfirm = '') => executeGymdeskLoad({
    dir, manifestPath, tier: 'full', commit, expectHost: '127.0.0.1', layout: 'full-export', school: 'waunakee', loadConfirm, ratesFinalPath,
    exportedOn: options.exportedOn, plainPrices: options.plainPrices, paymentRowsChecked: options.checked,
    databaseUrl: commit ? `postgres://crm:crm@127.0.0.1:5432/${DB}?application_name=${ALLOWED_PROJECT_REF}` : '',
  });
  const dry = await run(false);
  if (dry.code) return dry;
  return run(true, JSON.parse(await readFile(manifestPath, 'utf8')).sha256);
}
const loaded = async (...args: Parameters<typeof load>) => { const done = await load(...args); assert.equal(done.code, 0, done.text); return done.text; };

/** Every line and membership of one student. */
const lines = async (id: string) => (await w.rows(
  `select p.name as plan, ms.status::text as membership, s.schedule_status as line, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as next, s.gymdesk_missing_at is not null as gone
     from memberships ms join plans p on p.id = ms.plan_id left join imported_billing_schedules s on s.membership_id = ms.id
    where ms.gymdesk_member_id = $1 order by ms.status, p.name`, [id])).map(row => [row.plan, row.membership, row.line, row.next, row.gone]);

const KID = '20000001';
/** Paid ahead for 2027. GymDesk's own next bill is in 2028. */
const PREPAID: Row = { id: KID, plan: 'Black Belt Yearly', every: 'Every Year', next: '2028-01-01', amount: '1200.00' };
const GONE: Row = { id: KID, plan: null };
const EARLIER: Row = { ...PREPAID, next: '2027-03-01' };
const mark = (date: boolean, price: boolean) => w.pool.query('update imported_billing_schedules set crm_date_owned = $1, crm_amount_owned = $2 where gymdesk_member_id = $3', [date, price, KID]);
/** Stopped by hand, with the membership left in this state. */
async function stop(membership: string) {
  await w.pool.query(`update imported_billing_schedules set schedule_status = 'cancelled' where gymdesk_member_id = $1`, [KID]);
  await w.pool.query(`update memberships set status = $2::membership_status where gymdesk_member_id = $1`, [KID, membership]);
}
const live = async () => (await lines(KID)).filter(row => row[2] === 'active');
const memberships = async () => (await lines(KID)).filter(row => row[1] === 'active').map(row => row[0]);

// ---------------------------------------------------------------- the day of the files

test('the day the files were downloaded is saved with the load, and a wrong day is refused', async () => {
  assert.match(await loaded([PREPAID]), /^exportedOn missing: /m);
  await clean();
  assert.doesNotMatch(await loaded([PREPAID], { exportedOn: '2026-12-20', payments: [['2026-12-18']] }), /exportedOn missing/);
  assert.equal((await w.one(`select summary->>'exportedOn' as day from import_runs where source = 'gymdesk-full-export'`)).day, '2026-12-20');
  for (const day of ['2099-01-01', '12/20/2026', '2026-13-40']) {
    const refused = await load([PREPAID], { exportedOn: day });
    assert.equal(refused.code, 1, day);
    assert.match(refused.text, /exported-on is the day the files were downloaded/);
  }
  const flat = await executeGymdeskLoad({ dir, manifestPath: join(dir, 'manifest.json'), tier: 'full', commit: false, expectHost: '', databaseUrl: '', layout: 'flat', exportedOn: '2026-12-20' });
  assert.equal(flat.text, 'exported-on is only for a full export folder\n');
});

/** The school starts billing on this day. Are the GymDesk payments from before it here? */
async function isLoaded(startOn: string) {
  await w.pool.query(`update merchant_accounts set billing_start_on = $1::date where location_id = 'waunakee'`, [startOn]);
  return (await loadSchoolBilling(w.pool as any, startOn)).get('waunakee')!.gymdeskLoaded;
}

test('a load counts by its own payments: none, or only the newest days, proves nothing about the days before', async () => {
  const NEW = chicagoToday();
  const back = (days: number) => new Date(Date.parse(NEW) - days * 86400000).toISOString().slice(0, 10);
  // No payments, and somebody says the files are from today.
  const refused = await load([OLD], { exportedOn: NEW });
  assert.deepEqual([refused.code, /there is no payment in these files/.test(refused.text)], [1, true]);
  assert.match(await loaded([OLD]), /^paymentsFrom none/m);
  assert.equal(await isLoaded(NEW), false);
  // Only the start date itself, with and without the day of the files.
  for (const exportedOn of [undefined, NEW]) {
    await clean();
    assert.match(await loaded([OLD], { exportedOn, payments: [[NEW]] }), new RegExp(`^paymentsFrom ${NEW}`, 'm'));
    assert.equal(await isLoaded(NEW), false, 'nothing from before the start is in the file');
  }
  // A whole file from before the start, and then a short one. The days in between are in neither.
  await clean();
  await loaded([OLD], { exportedOn: back(5), payments: [[back(60)], [back(5)], [back(1), 'Scheduled']] });
  assert.equal(await isLoaded(NEW), false);
  await loaded([OLD], { exportedOn: NEW, payments: [[NEW]] });
  assert.equal(await isLoaded(NEW), false);
  // The whole file, made on the start date, does it. Either way of knowing the day is enough.
  await clean();
  await loaded([OLD], { payments: [[back(60)], [back(1)], [NEW]] });
  assert.equal(await isLoaded(NEW), true, 'GymDesk took a payment on the start date');
  await clean();
  await loaded([OLD], { exportedOn: NEW, payments: [[back(60)], [back(9)]] });
  assert.equal(await isLoaded(NEW), true, 'somebody said the files are from the start date');
  // It goes back 30 days: a month before the start is not in it.
  await clean();
  await loaded([OLD], { exportedOn: NEW, payments: [[back(30)], [NEW]] });
  assert.equal(await isLoaded(NEW), false);
  // Planned and canceled rows from long ago do not make it longer.
  await clean();
  await loaded([OLD], { exportedOn: NEW, payments: [[back(60), 'Canceled'], [back(60), 'Scheduled'], [NEW]] });
  assert.equal(await isLoaded(NEW), false);
  // The same payments loaded again are not written again, and they still count.
  await clean();
  for (let i = 0; i < 2; i += 1) await loaded([OLD], { payments: [[back(60)], [NEW]] });
  assert.equal(await isLoaded(NEW), true);
});

test('a load that left a payment row out proves nothing, until somebody looked the rows up', async () => {
  const NEW = chicagoToday();
  const back = (days: number) => new Date(Date.parse(NEW) - days * 86400000).toISOString().slice(0, 10);
  const row = (memberId: string, amount: string) => `${us(back(2))},${us(back(2))},${memberId},Kid Sample,Standard,991,Approved,Payment Card,Recurring,${amount},0,0,${amount},0,t991`;
  const bad: Array<[string, string, string]> = [['no amount', row(OTHER.id, ''), 'missing_amount'], ['no member id', row('', '100.00'), 'missing_id'], ['a student who is not in the files', row('20000777', '100.00'), 'person_not_in_export']];
  // Both ways of knowing the day the files were made.
  for (const how of [{ exportedOn: NEW, payments: [[back(60)], [back(9)]] as Payment[] }, { payments: [[back(60)], [NEW]] as Payment[] }]) {
    for (const [name, line] of bad) {
      await clean();
      const text = await loaded([OLD], { ...how, badRows: [line] });
      assert.match(text, /^paymentsSkipped 1: tuition cannot start here/m, name);
      assert.equal(await isLoaded(NEW), false, name);
    }
    await clean();
    const wrong = await load([OLD], { ...how, badRows: bad.map(([, line]) => line), checked: '2' });
    assert.deepEqual([wrong.code, wrong.text], [1, 'payment-rows-checked is the number of payment rows somebody looked up. This export has 3 that cannot be loaded\n']);
    await loaded([OLD], { ...how, badRows: bad.map(([, line]) => line), checked: '3' });
    assert.equal(await isLoaded(NEW), true);
    // One from before the rows were counted.
    await w.pool.query(`update import_runs set summary = summary - 'paymentsSkipped'`);
    assert.equal(await isLoaded(NEW), false);
  }
  // Which rows, for the person who looks them up.
  const rejectPath = join(dir, 'reject.csv');
  await executeGymdeskLoad({ dir, manifestPath: join(dir, 'manifest.json'), tier: 'full', commit: false, expectHost: '', databaseUrl: '', layout: 'full-export', school: 'waunakee', rejectPath });
  const listed = (await readFile(rejectPath, 'utf8')).split('\n').filter(line => line.startsWith('waunakee,payments,'));
  assert.deepEqual(listed, ['waunakee,payments,,0,person_not_in_export,20000777', 'waunakee,payments,payments,4,missing_amount,', 'waunakee,payments,payments,5,missing_id,']);
});

// ---------------------------------------------------------------- prepaid families, first bill in 2028

test('a 2028 line that is not kept: safe only while GymDesk lists it with the same date', async () => {
  await loaded([PREPAID]);
  await loaded([PREPAID]);
  assert.deepEqual(await live(), [['Black Belt Yearly', 'active', 'active', '2028-01-01', false]], 'the same line and date');
  await loaded([EARLIER]);
  assert.deepEqual(await live(), [['Black Belt Yearly', 'active', 'active', '2027-03-01', false]], 'an earlier GymDesk date wins, so the family would pay in 2027');
  const report = await loaded([GONE]);
  assert.deepEqual(await live(), [], 'autopay was stopped in GymDesk, and the plan is gone here too');
  assert.match(report, /^plansDropped: 1$/m, 'the load says so');
  assert.match(report, new RegExp(`^planDropped ${KID}$`, 'm'));
});

test('one mark is not enough for a 2028 line, and both are', async () => {
  for (const [date, price, earlier, gone] of [[true, false, '2028-01-01', 0], [false, true, '2027-03-01', 1], [true, true, '2028-01-01', 1]] as Array<[boolean, boolean, string, number]>) {
    await clean();
    await loaded([PREPAID]);
    await mark(date, price);
    await loaded([EARLIER]);
    assert.equal((await live())[0][3], earlier, `dates: ${date}, price: ${price}`);
    await loaded([GONE]);
    assert.equal((await live()).length, gone, `dates: ${date}, price: ${price}, not listed any more`);
  }
  // Both marks: one plan, the 2028 date, and no second empty membership next to it.
  assert.deepEqual(await lines(KID), [['Black Belt Yearly', 'active', 'active', '2028-01-01', true]]);
  assert.deepEqual(await w.one(`select ms.autopay_method, ms.billing_cadence from memberships ms where ms.gymdesk_member_id = $1`, [KID]), { autopay_method: 'card', billing_cadence: 'yearly' });
  assert.match(await loaded([GONE]), /^plansDropped: 0$/m);
  // Nothing in 2027, and the whole price once in 2028.
  await w.startOn('waunakee', '2027-01-01');
  await w.card((await w.one('select family_id::text as id from memberships where gymdesk_member_id = $1', [KID])).id, 'waunakee', '81800001');
  for (const day of ['2027-01-01', '2027-03-01', '2027-12-31', '2028-01-01', '2028-01-02']) await w.at(day).run();
  assert.deepEqual(w.charges.map(charge => [charge.at, charge.cents]), [['2028-01-01', 120000]]);
});

test('a 2028 line with a 2027 rate from a rate file does the same', async () => {
  const rates: Array<[string, string, string]> = [[KID, '1220.00', '2028-01-01']];
  await loaded([PREPAID], { rates });
  assert.equal((await w.one('select rate_source from imported_billing_schedules where gymdesk_member_id = $1', [KID])).rate_source, 'option_c_final');
  assert.equal((await load([PREPAID])).code, 1, 'a load without the rate file is refused');
  await loaded([GONE], { rates });
  assert.deepEqual(await live(), [], 'and one where GymDesk stopped the autopay drops the plan');
});

// ---------------------------------------------------------------- stopped lines

test('a stopped line that is not kept starts again, unless the membership itself is canceled', async () => {
  for (const [membership, back] of [['superseded', 1], ['active', 1], ['cancelled', 0]] as Array<[string, number]>) {
    await clean();
    await loaded([EARLIER]);
    await stop(membership);
    await loaded([EARLIER]);
    assert.equal((await live()).length, back, `membership ${membership}`);
    // The marks keep the first two stopped. The third never needed them.
    await stop(membership);
    await mark(true, true);
    await loaded([EARLIER]);
    assert.equal((await live()).length, 0, `membership ${membership}, kept`);
  }
});

// ---------------------------------------------------------------- canceled here

const OLD: Row = { id: KID, plan: 'Standard' };
const RENAMED: Row = { id: KID, plan: 'Standard 2027', amount: '110.00' };
const memberId = async () => String((await w.one(`select id::text as id from members where firebase_student_key = $1`, [`gymdesk_${KID}`])).id);
const status = async () => (await w.one(`select status::text as status from members where firebase_student_key = $1`, [`gymdesk_${KID}`])).status;
const cancel = async () => { const res = await api('POST', '/v1/members/pipeline/cancel', { memberId: await memberId(), reason: 'Moved away', canceledOn: chicagoToday() }); assert.equal(res.status, 'cancelled'); };
const waiting = async () => (await api('GET', '/v1/admin/billing/attention')).canceledButListed;
const failed = async () => (await api('GET', '/v1/billing/failed-payments')).payments.filter((row: any) => String(row.id).startsWith('canceled:'));
/** A canceled student is stopped here, whatever the load says. */
async function stillCanceled(note: string) {
  assert.equal(await status(), 'cancelled', note);
  assert.deepEqual([await live(), await memberships()], [[], []], note);
  assert.equal((await w.one(`select count(*)::int as n from imported_billing_schedules where gymdesk_member_id = $1 and schedule_status = 'active'`, [KID])).n, 0, note);
}

test('a student canceled here whom GymDesk lists under a renamed plan stays canceled, and staff are asked', async () => {
  await loaded([OLD]);
  await cancel();
  const report = await loaded([RENAMED]);
  await stillCanceled('after the first load');
  assert.match(report, /^canceledHere: 1$/m);
  assert.match(report, new RegExp(`^canceledHere ${KID}$`, 'm'));
  assert.doesNotMatch(report, /^scheduleSkip /m);
  const [ask, ...more] = await waiting();
  assert.equal(more.length, 0);
  assert.deepEqual([ask.memberId, ask.memberNames, ask.locationId, ask.planName, ask.amountCents, ask.nextBillOn], [await memberId(), `Kid${KID} Sample`, 'waunakee', 'Standard 2027', 11000, '2027-02-01']);
  assert.deepEqual((await failed()).map((row: any) => [row.planName, row.nextText, row.canRetry]), [['Standard 2027', 'Waiting for a decision', false]]);
  // The next loads, one with a second new name, still start nothing and still ask once.
  await loaded([RENAMED]);
  await loaded([{ ...RENAMED, plan: 'Standard 2028' }]);
  await stillCanceled('after more loads');
  assert.deepEqual((await waiting()).map((row: any) => row.planName), ['Standard 2028']);
  // Stopped in GymDesk as well: the question goes away by itself.
  await loaded([]);
  assert.deepEqual([await waiting(), await failed()], [[], []]);
  await stillCanceled('after GymDesk stopped it');
});

test('the answer "leave canceled" is kept, saved in the log, and only an owner can give it', async () => {
  await loaded([OLD]);
  await cancel();
  await loaded([RENAMED]);
  const [ask] = await waiting();
  const answer = (who: Record<string, unknown> = {}) => api('POST', `/v1/admin/billing/schedules/${ask.scheduleId}/decide`, { action: 'leave_canceled' }, who);
  assert.equal((await answer({ role: 'staff', platformRole: 'school_lead', locationIds: ['waunakee'], access: { revenue: true, billing: true } })).error.code, 'forbidden');
  assert.deepEqual(await answer(), { status: 'left_canceled', charged: false });
  assert.equal((await w.one(`select count(*)::int as n from audit_log where action = 'billing_left_canceled'`)).n, 1);
  assert.equal((await answer()).error.code, 'nothing_to_answer', 'a second press');
  await loaded([{ ...RENAMED, amount: '115.00' }]);
  assert.deepEqual([await waiting(), await failed()], [[], []], 'not asked again');
  await stillCanceled('after the answer');
});

test('GymDesk goes back to a plan the student had long before: still canceled', async () => {
  await loaded([OLD]);
  await loaded([RENAMED]);
  await cancel();
  await loaded([OLD]);
  await stillCanceled('an older plan');
  assert.deepEqual((await waiting()).map((row: any) => row.planName), ['Standard']);
});

test('a canceled student GymDesk lists under the same name, or with no plan, stays canceled too', async () => {
  await loaded([OLD]);
  await cancel();
  for (const row of [OLD, GONE]) {
    assert.match(await loaded([row]), /^canceledHere: 1$/m);
    await stillCanceled(String(row.plan));
  }
});

test('a student who was reactivated comes in with the plan GymDesk has now, also after "leave canceled"', async () => {
  for (const answered of [false, true]) {
    await clean();
    await loaded([OLD]);
    await cancel();
    await loaded([RENAMED]);
    if (answered) await api('POST', `/v1/admin/billing/schedules/${(await waiting())[0].scheduleId}/decide`, { action: 'leave_canceled' });
    assert.equal((await api('POST', '/v1/members/pipeline/reactivate', { memberId: await memberId() })).status, 'active');
    assert.deepEqual(await waiting(), []);
    assert.match(await loaded([RENAMED]), /^canceledHere: 0$/m);
    assert.deepEqual(await live(), [['Standard 2027', 'active', 'active', '2027-02-01', false]]);
    assert.deepEqual(await memberships(), ['Standard 2027']);
  }
});

test('where the CRM bills already, a reactivated student with a renamed plan is asked about and not billed twice', async () => {
  await loaded([OLD]);
  await w.pool.query(`update merchant_accounts set billing_start_on = '2026-12-01' where location_id = 'waunakee'`);
  await cancel();
  await loaded([RENAMED]);
  await stillCanceled('the CRM bills this school');
  await api('POST', '/v1/members/pipeline/reactivate', { memberId: await memberId() });
  await loaded([RENAMED]);
  const { plansToPick } = await api('GET', '/v1/admin/billing/attention');
  assert.deepEqual(plansToPick.map((pick: any) => pick.plans.map((plan: any) => plan.planName).sort()), [['Standard', 'Standard 2027']]);
});

test('a brother or sister who is still here is loaded as before', async () => {
  const SIB: Row = { id: '20000002', plan: 'Standard' };
  await loaded([OLD, SIB]);
  await cancel();
  await loaded([RENAMED, { ...SIB, plan: 'Standard 2027' }]);
  await stillCanceled('the canceled one');
  assert.deepEqual((await lines(SIB.id)).filter(row => row[1] === 'active'), [['Standard 2027', 'active', 'active', '2027-02-01', false]]);
});

test('the roster import does not bring a canceled student back either', async () => {
  await loaded([OLD]);
  await cancel();
  const done = await handleGymdeskImport({
    actor: { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, exp: 9e9 } as any, pool: w.pool as any, env: { GYMDESK_IMPORT_ENABLED: '1' },
    body: { families: [], members: [{ gymdeskId: KID, firstName: 'Kid', lastName: 'Renamed', locationId: 'waunakee', status: 'active' }] },
  } as any);
  assert.equal(done.status, 201);
  assert.deepEqual(await w.one(`select last_name, status::text as status from members where firebase_student_key = $1`, [`gymdesk_${KID}`]), { last_name: 'Renamed', status: 'cancelled' });
});
