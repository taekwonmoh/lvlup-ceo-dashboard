/** The owner's numbers as the live desk draws them. Invented families, stubbed answers, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

type Special = (path: string, body: any, method: string, query: URLSearchParams) => Reply | undefined;
async function open(hash: string, special: Special = () => undefined, me: Record<string, unknown> = {}, day = '') {
  const asked: string[] = [];
  const sent: Array<{ path: string; body: any }> = [];
  const page = bootDesk(hash, (path, body, method = 'GET', query) => {
    asked.push(`${method} ${path}${query && [...query].length ? '?' + query : ''}`);
    if (method !== 'GET' && path !== '/v1/me/prefs') sent.push({ path, body });
    const reply = special(path, body, method, query || new URLSearchParams());
    if (reply) return reply;
    if (path === '/v1/staff/me' || path === '/v1/me') return ok({ ...(full(path).body as object), canFinance: true, access: { revenue: true, billing: true, pos: true, messaging: true }, ...me });
    return full(path);
  }, 1280, '', {}, false, day);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  return { ...page, asked, sent, click, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
const PLAIN = { role: 'staff', allSchools: false, locationIds: ['waunakee'], canFinance: false, access: { revenue: false, billing: false, pos: true } };

const SCHOOLS: Array<[string, string]> = [['waunakee', 'Waunakee'], ['eastmad', 'East Madison'], ['verona', 'Verona'], ['deforest', 'DeForest'], ['goninjaW', 'Go Ninja Waunakee'], ['goninjaV', 'Go Ninja Verona']];
const row = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, kind: 'school', locationIds: [id], revenueCents: 10000, totalCents: 11000, before: { revenueCents: 9000, totalCents: 10000, againstCents: 11000, missing: [] }, lastYear: null, students: 2, paying: 1,
  joined: 0, left: 0, revenuePerMemberCents: 10000, toComeCents: 0, toComeCount: 0, goalCents: null, ...over,
});
const doing = (query: URLSearchParams, over: Record<string, unknown> = {}) => {
  const person = (n: number, over: Record<string, unknown> = {}) => ({ memberId: 'm' + n, name: 'Person ' + n + ' <b>', locationId: 'waunakee', plan: 'Standard', on: '2026-12-0' + n, pays: n === 1, ...over });
  if (query.get('list') === 'students') return ok({ view: 'doing', rows: [person(1), person(2), person(3, { locationId: 'verona' })] });
  if (query.get('list') === 'coming') return ok({ view: 'doing', unsure: { waunakee: 1, verona: 4 }, rows: [person(1, { cents: 4000, before: true }), person(2, { cents: 2500, before: false }), person(3, { cents: 9900, locationId: 'verona', before: true })] });
  const schools = SCHOOLS.map(([id, name]) => row(id, name, id === 'waunakee' ? { joined: 1, toComeCents: 6500, toComeCount: 2 } : {}));
  return ok({
    view: 'doing', range: query.get('range'), today: '2026-12-25', now: { from: '2026-12-01', through: '2026-12-25' }, before: { from: '2026-11-01', through: '2026-11-25' }, lastYear: { from: '2025-12-01', through: '2025-12-25' },
    schools, groups: [row('all', 'All schools', { kind: 'all', locationIds: SCHOOLS.map(one => one[0]), revenueCents: 60000, totalCents: 66000, students: 12, paying: 6, joined: 1, toComeCents: 6500, toComeCount: 2 })],
    people: { joined: [person(4)], left: [] }, toCome: { from: '2026-12-25', through: '2026-12-31' }, goalsSet: false, ...over,
  });
};
const doingDesk = (more: Special = () => undefined, me = {}) => open('#billing', (path, body, method, query) => (path === '/v1/financials/summary' && query.get('view') === 'doing' ? doing(query) : more(path, body, method, query)), me);

test('How we are doing: every number opens its list, and the list adds up to the same number', async () => {
  const page = await doingDesk();
  await page.click('money-view', { 'data-view': 'doing' });
  assert.match(page.text(), /Dec 1-25 , against Nov 1-25 and Dec 1-25, 2025/);
  assert.match(page.text(), /All schools.*\$660\.00.*Waunakee.*\$110\.00.*\$100\.00 Up 10%.*No data/);
  assert.match(page.text(), /There is no goal here, because goals are not kept in the CRM/);
  await page.click('on-open', { 'data-kind': 'students', 'data-id': 'waunakee' });
  assert.match(page.text(), /Students now Waunakee · 2 students/);
  assert.equal((page.html().match(/class="on-person"/g) || []).length, 2);
  assert.match(page.html(), /data-act="open-member" data-id="m1"/);
  assert.doesNotMatch(page.html(), /Person 1 <b>/);
  await page.click('on-open', { 'data-kind': 'coming', 'data-id': 'waunakee' });
  assert.match(page.text(), /Still to come Waunakee · \$65\.00, 2 payments/);
  assert.match(page.text(), /1 payment was due before today\. .*1 more bill waits for an answer first and is not in this amount\..*Person 1 &lt;b&gt; was due Dec 1 .*Person 2 &lt;b&gt; Dec 2 /);
  await page.click('on-open', { 'data-kind': 'member', 'data-id': 'waunakee' });
  assert.match(page.text(), /\$100\.00 revenue divided by 1 student who pays now/);
  await page.click('on-open', { 'data-kind': 'joined', 'data-id': 'waunakee' });
  assert.match(page.text(), /Joined Waunakee · 1 student, Dec 1-25/);
  assert.doesNotMatch(page.text(), /Joined Waunakee · 1 student, Dec 1-25 A student at two schools/);
  await page.click('on-open', { 'data-kind': 'joined', 'data-id': 'all' });
  assert.match(page.text(), /Joined All schools · 1 student, Dec 1-25 A student at two schools is counted at both/);
  await page.click('on-open', { 'data-kind': 'money', 'data-id': 'verona' });
  await page.click('money-view', { 'data-view': 'transactions' });
  const last = page.asked.filter(path => path.includes('/v1/billing/transactions?')).at(-1) || '';
  assert.match(last, /from=2026-12-01&to=2026-12-25&locationId=verona/);
});

test('How we are doing: today is not over, so nothing beside it is a percentage or red', async () => {
  const day = (on: string) => ({ from: on, through: on });
  const now = { range: 'today', now: day('2026-12-25'), before: day('2026-12-24'), lastYear: day('2025-12-25') };
  const ask = (over: Record<string, unknown>) => open('#doing', (path, _body, _method, query) => (path === '/v1/financials/summary' && query.get('view') === 'doing' ? doing(query, over) : undefined));
  const page = await ask(now);
  assert.match(page.text(), /Dec 25, so far today\. Beside it: the whole of Dec 24 and of Dec 25, 2025\./);
  assert.match(page.text(), /\$100\.00 whole day/);
  assert.doesNotMatch(page.html(), /class="on-move/);
  const over = await ask({ ...now, range: 'yesterday', today: '2026-12-26' });
  assert.match(over.html(), /class="on-move up"/);
  assert.doesNotMatch(over.text(), /so far today|whole day/);
});

test('How we are doing: where the list behind a number has a different total, the page says by how much', async () => {
  const none = { count: 0, cents: 0 };
  const facts: Record<string, Record<string, unknown>> = { waunakee: { listedCents: 9000, unlisted: { count: 3, cents: 2000 } }, eastmad: { listedCents: 11500, unlisted: none }, verona: { listedCents: 11000, unlisted: none } };
  const schools = SCHOOLS.map(([id, name]) => row(id, name, facts[id] || {}));
  const page = await open('#doing', (path, _body, _method, query) => (path === '/v1/financials/summary' && query.get('view') === 'doing' ? doing(query, { schools }) : undefined));
  assert.match(page.text(), /has a different total here: Waunakee shows \$90\.00 in its list\. 3 older GymDesk shop sales, \$20\.00, are in the number above and cannot be listed\. East Madison shows \$115\.00 in its list\. \$5\.00 of GymDesk shop payments with no order is in the list and not in the number above\./);
  assert.equal((page.html().match(/in its list/g) || []).length, 2, 'only the schools where it differs');
  // An older server does not know, and every list that agrees needs no words.
  assert.doesNotMatch((await doingDesk().then(async desk => { await desk.click('money-view', { 'data-view': 'doing' }); return desk; })).text(), /in its list/);
});

test('each Billing page has its own address, so going back and loading again land on it', async () => {
  const page = await doingDesk();
  const at = page.where;
  await page.click('money-view', { 'data-view': 'doing' });
  assert.equal(at(), '#doing');
  await page.click('on-open', { 'data-kind': 'money', 'data-id': 'verona' });
  assert.equal(at(), '#transactions');
  // Back, and then the address of Billing itself.
  const go = async (hash: string) => { page.go(hash); await page.settle(); };
  await go('#doing');
  assert.match(page.html(), /class="on-table"/);
  await go('#billing');
  assert.doesNotMatch(page.html(), /class="on-table"/);
  assert.match(page.html(), /data-view="billing" aria-pressed="true"/);
  await page.click('tab', { 'data-tab': 'today' });
  await page.click('tab', { 'data-tab': 'money' });
  await page.click('money-view', { 'data-view': 'tax' });
  assert.equal(at(), '#sales-tax');
  await page.click('tab', { 'data-tab': 'money' });
  assert.equal(at(), '#sales-tax', 'the menu keeps the page that is open');
  await go('#doing');
  assert.match(page.html(), /class="on-table"/);
  const direct = await open('#doing', (path, _body, _method, query) => (path === '/v1/financials/summary' && query.get('view') === 'doing' ? doing(query) : undefined));
  assert.match(direct.html(), /class="on-table"/);
});

/** Billing with this summary. */
const tiles = async (stillExpected: unknown, pastDue: unknown) => {
  const page = await open('#billing', (path, _body, _method, query) => (path === '/v1/financials/summary' && query.get('view') !== 'doing' ? ok({ ...(full(path).body as object), asOf: '2026-12-25', months: [], tiles: { collected: { cents: 5000 }, stillExpected, pastDue } }) : undefined));
  return page.text();
};
test('Billing: the four numbers never say nobody owes while a late bill waits, and an older server does not stop the page', async () => {
  const through = { from: '2026-12-25', through: '2026-12-31' };
  const none = { cents: 0, count: 0, families: 0 };
  const late = await tiles({ cents: 20000, count: 3, beforeCount: 2, unsureCount: 1, ...through }, none);
  assert.match(late, /Still to come \$200\.00 3 payments by Dec 31, 2 were due before today\. 1 more waits for an answer/);
  assert.match(late, /Past due \$0\.00 2 late payments are under Still to come/);
  assert.doesNotMatch(late, /Nobody owes/);
  assert.match(await tiles({ cents: 100, count: 1, beforeCount: 0, unsureCount: 2, ...through }, none), /Past due \$0\.00 Nothing is past due/);
  assert.match(await tiles({ cents: 100, count: 1, beforeCount: 0, unsureCount: 0, ...through }, none), /1 payment by Dec 31 Past due \$0\.00 Nobody owes a payment/);
  // The answer of an older server: no counts, and families all the same.
  const older = await tiles({ cents: 0 }, { cents: 237900, families: 7 });
  assert.match(older, /Still to come \$0\.00 Tuition due by the end of the month Past due \$2,379\.00/);
  assert.doesNotMatch(older, /Loading totals|7 families|NaN|undefined/);
});

test('How we are doing: an older server is told apart from a mistake, and a login without Revenue has no page', async () => {
  const page = await open('#billing');
  await page.click('money-view', { 'data-view': 'doing' });
  assert.match(page.text(), /needs the newest version of the CRM/);
  const plain = await open('#billing', undefined, PLAIN);
  assert.doesNotMatch(plain.text(), /How we are doing/);
  await plain.click('money-view', { 'data-view': 'doing' });
  assert.equal(plain.asked.some(path => path.includes('view=doing')), false);
});

const NOW = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
const NEXT = new Date(Date.parse(NOW + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
const billing = (over: { runs?: unknown[]; stopped?: unknown[]; startOn?: string; lines?: unknown[]; preview?: unknown[]; runFails?: () => boolean; today?: unknown } = {}): Special => (path, _body, method, query) => {
  if (method !== 'GET' || !path.startsWith('/v1/admin/billing/')) return undefined;
  if (path.endsWith('/config')) return ok({ config: { enabled: true, dryRun: false, retryDays: [3] }, chargingOn: true, nextRun: { on: NEXT, at: NEXT + 'T12:00:00.000Z' }, canAct: true, canChangeAll: true,
    schools: [{ locationId: 'waunakee', on: true, paused: false, startOn: over.startOn || NOW }, { locationId: 'verona', on: true, paused: false, startOn: over.startOn || NOW }] });
  if (path.endsWith('/runs')) return ok({ runs: over.runs || [], stopped: over.stopped || [], today: over.today ?? null });
  if (path.includes('/runs/')) return over.runFails?.() ? { ok: false, status: 500, body: { error: { code: 'x', message: 'Broken.' } } } : ok({ lines: over.lines || [] });
  if (path.endsWith('/preview')) return ok({ on: query.get('on'), asOf: NOW, gymdeskPaymentsThrough: {}, lines: over.preview || [], totals: { chargeCount: 18, tuitionCents: 1, feeCents: 0, totalCents: 287000, readyCount: 18, readyCents: 287000, skippedCount: 0, decisionCount: 0 } });
  if (path.endsWith('/attention')) return ok({ items: [], waiting: [] });
  return ok({});
};
const RUN = { id: 'r9', runDate: NOW, mode: 'live', triggeredBy: 'cron', finishedAt: NOW + 'T12:05:00Z', chargedCount: 21, chargedCents: 312000, declinedCount: 2, errorCount: 0, unconfirmedCount: 0, leftoverCount: 0 };

test('the morning card says what the last morning run recorded, and what tomorrow brings', async () => {
  const practice = [{ ...RUN, id: 'r10', triggeredBy: 'manual', chargedCount: 1, chargedCents: 5 }, { ...RUN, id: 'r11', mode: 'dry_run', chargedCount: 99 }, RUN];
  const page = await open('#today', billing({ runs: practice }));
  assert.match(page.text(), /This morning: 21 paid, \$3,120\.00 \. 2 declined\. Finished at .+ See who paid See payments to fix/);
  assert.match(page.text(), /Tomorrow: 18 payments, \$2,870\.00 \. Show who/);
  const run = await open('#billing-run', billing({ runs: practice }));
  assert.match(run.text(), /This morning: 21 paid, \$3,120\.00/);
  assert.equal(run.asked.filter(path => path.includes('/billing/config')).length, 1, 'the page and the card read the same answer');
  const plain = await open('#today', billing({ runs: practice }), PLAIN);
  assert.doesNotMatch(plain.html(), /on-morning/);
});

const LINES = [['Zoe', 'waunakee', 'charged', 5000], ['Dan', 'waunakee', 'declined', 9000], ['Ava', 'waunakee', 'charged', 7000], ['Vic', 'verona', 'charged', 4000]]
  .map(([name, locationId, status, totalCents], n) => ({ scheduleId: 's' + n, membershipId: 'ms' + n, memberId: 'm' + n, memberNames: name + ' Sample', locationId, status, totalCents, reasonText: status === 'declined' ? 'The card was declined.' : '' }));
test('See who paid lists the paid ones first, and Show who lists the next run, only for the school at the top', async () => {
  const preview = [['charge', '', 'Next Up', 'waunakee'], ['charge', 'locked_card', 'Not Yet', 'waunakee'], ['skip', '', 'Left Out', 'waunakee']].map(([action, blockedBy, memberNames, locationId], n) => ({ action, blockedBy: blockedBy || null, memberNames, locationId, memberId: 'n' + n, planName: 'Standard', kind: 'due', totalCents: 287000, method: { label: 'Visa ending 1111' } }));
  const page = await open('#today', billing({ runs: [RUN], lines: LINES, preview }));
  await page.click('on-run', {});
  assert.match(page.text(), /This morning All your schools · 3 payments, \$160\.00 With card fees\. Paid \(3\) Ava Sample Waunakee \$70\.00 Vic Sample Verona \$40\.00 Zoe Sample Waunakee \$50\.00 Declined \(1\) Dan Sample Waunakee · The card was declined\. \$90\.00/);
  assert.match(page.html(), /class="on-person" data-act="open-member" data-id="m2"/);
  await page.click('on-close', {});
  await page.click('school', { 'data-id': 'waunakee' });
  assert.match(page.text(), /This morning: 2 paid, \$120\.00 \. 1 declined/);
  await page.click('on-run', {});
  assert.match(page.text(), /This morning Waunakee · 2 payments, \$120\.00/);
  assert.doesNotMatch(page.text(), /Vic Sample/);
  await page.click('on-next', {});
  assert.match(page.text(), /Tomorrow Waunakee · 1 payment, \$2,870\.00 .*Next Up Standard · Visa ending 1111/);
  assert.doesNotMatch(page.text(), /Not Yet|Left Out/);
  assert.deepEqual(page.sent, []);
});

test('the morning card says when one school could not be read, and Try again asks for it again', async () => {
  let fails = true;
  const page = await open('#today', billing({ runs: [RUN], lines: LINES, runFails: () => fails }));
  await page.click('school', { 'data-id': 'waunakee' });
  assert.match(page.text(), /This morning: what the run did at Waunakee could not be read\. Try again/);
  assert.doesNotMatch(page.text(), /Looking up this morning/);
  fails = false;
  await page.click('on-again', { 'data-name': 'run' });
  assert.match(page.text(), /This morning: 2 paid, \$120\.00/);
  // The big Try again asks for all of it, the one school too.
  const before = page.asked.length;
  await page.click('on-again', { 'data-name': 'morning' });
  for (const part of ['/config', '/runs?', '/runs/r9', '/preview']) assert.ok(page.asked.slice(before).some(path => path.includes('/v1/admin/billing' + part)), part);
});

test('the line about website cancellations is right under the status, before anything to do', async () => {
  const html = (await open('#billing-run', billing({ runs: [RUN] }))).html();
  const line = html.indexOf('Cancellations come by email');
  assert.ok(line > 0 && line < html.indexOf('Needs attention'), 'where it was');
});

const DAY = '2027-01-01';
const DAY_NEXT = '2027-01-02';
const dayBilling = (over: { today?: unknown; runs?: unknown[]; stopped?: unknown[]; lines?: unknown[]; preview?: unknown[] } = {}): Special => (path, _body, method, query) => {
  if (method !== 'GET' || !path.startsWith('/v1/admin/billing/')) return undefined;
  if (path.endsWith('/config')) return ok({ config: { enabled: true, dryRun: false, retryDays: [3] }, chargingOn: true, nextRun: { on: DAY_NEXT, at: DAY_NEXT + 'T12:00:00.000Z' }, canAct: true, canChangeAll: true,
    schools: [{ locationId: 'waunakee', on: true, paused: false, startOn: DAY }, { locationId: 'verona', on: true, paused: false, startOn: DAY }] });
  if (path.endsWith('/runs')) return ok({ runs: over.runs || [], stopped: over.stopped || [], today: over.today === undefined ? null : over.today });
  if (path.endsWith('/runs/today')) return ok({ ...(over.today as object || {}), lines: over.lines || [] });
  if (path.includes('/runs/')) return ok({ lines: over.lines || [] });
  if (path.endsWith('/preview')) return ok({ on: query.get('on'), asOf: DAY, gymdeskPaymentsThrough: {}, lines: over.preview || [], totals: { chargeCount: 18, tuitionCents: 1, feeCents: 0, totalCents: 287000, readyCount: 18, readyCents: 287000, skippedCount: 0, decisionCount: 0 } });
  if (path.endsWith('/attention')) return ok({ items: [], waiting: [] });
  return ok({});
};
const DAY_LINES = [
  { scheduleId: 's1', membershipId: 'ms1', memberId: 'm1', memberNames: 'Ava Sample', locationId: 'waunakee', status: 'charged', totalCents: 7000, reasonText: '' },
  { scheduleId: 's2', membershipId: 'ms2', memberId: 'm2', memberNames: 'Zoe Sample', locationId: 'waunakee', status: 'charged', totalCents: 5000, reasonText: '' },
  { scheduleId: 's3', membershipId: 'ms3', memberId: 'm3', memberNames: 'Vic Sample', locationId: 'verona', status: 'charged', totalCents: 4000, reasonText: '' },
  { scheduleId: 's4', membershipId: 'ms4', memberId: 'm4', memberNames: 'Ned Sample', locationId: 'waunakee', status: 'charged', totalCents: 6000, reasonText: '' },
  { scheduleId: 's5', membershipId: 'ms5', memberId: 'm5', memberNames: 'Dan Sample', locationId: 'waunakee', status: 'declined', totalCents: 9000, reasonText: 'The card was declined.' },
  { scheduleId: 's6', membershipId: 'ms6', memberId: 'm6', memberNames: 'Eve Sample', locationId: 'verona', status: 'error', totalCents: 3000, reasonText: 'The charge did not go through.' },
];
const DAY_TODAY = {
  runDate: DAY, laterRuns: true, going: false, chargedCount: 4, chargedCents: 22000, declinedCount: 1, errorCount: 1, unconfirmedCount: 0, leftoverCount: 0,
  schools: {
    waunakee: { chargedCount: 3, chargedCents: 18000, declinedCount: 1, errorCount: 0, unconfirmedCount: 0, leftoverCount: 0 },
    verona: { chargedCount: 1, chargedCents: 4000, declinedCount: 0, errorCount: 1, unconfirmedCount: 0, leftoverCount: 0 },
  },
};

test('the card sums the whole billing day, labels later runs Today, and drops leftovers once they were charged', async () => {
  const morning = { id: 'r9', runDate: DAY, mode: 'live', triggeredBy: 'cron', finishedAt: DAY + 'T12:05:00Z', chargedCount: 2, chargedCents: 12000, declinedCount: 1, errorCount: 0, unconfirmedCount: 0, leftoverCount: 2 };
  const page = await open('#today', dayBilling({
    runs: [morning],
    today: DAY_TODAY,
    lines: DAY_LINES,
    stopped: [{ locationId: 'waunakee', text: 'The run ran out of time.', notReached: 2, runDate: DAY, triggeredBy: 'cron' }],
  }), {}, DAY);
  assert.match(page.text(), /Today: 4 paid, \$220\.00 \. 1 declined\. 1 did not go through\. See who paid See payments to fix/);
  assert.doesNotMatch(page.text(), /This morning: 2 paid|wait for the next run|2 wait/);
  assert.match(page.text(), /Tomorrow: 18 payments, \$2,870\.00 \. Show who/);
  await page.click('on-run', {});
  assert.match(page.text(), /Today All your schools · 4 payments, \$220\.00 With card fees\. Paid \(4\) Ava Sample Waunakee \$70\.00 Ned Sample Waunakee \$60\.00 Vic Sample Verona \$40\.00 Zoe Sample Waunakee \$50\.00 Declined \(1\) Dan Sample/);
  assert.match(page.text(), /Did not go through \(1\) Eve Sample/);
  assert.doesNotMatch(page.text(), /Waits for the next run/);
  await page.click('on-close', {});
  await page.click('school', { 'data-id': 'waunakee' });
  assert.match(page.text(), /Today: 3 paid, \$180\.00 \. 1 declined/);
  assert.doesNotMatch(page.text(), /Eve Sample|did not go through/);
  await page.click('on-next', {});
  assert.match(page.text(), /Tomorrow Waunakee/);
  assert.deepEqual(page.sent, []);
});

test('with only the morning run the card still says This morning, and leftovers that remain still wait', async () => {
  const morning = { id: 'r9', runDate: DAY, mode: 'live', triggeredBy: 'cron', finishedAt: DAY + 'T12:05:00Z', chargedCount: 2, chargedCents: 12000, declinedCount: 0, errorCount: 0, unconfirmedCount: 0, leftoverCount: 2 };
  const today = { runDate: DAY, laterRuns: false, going: false, chargedCount: 2, chargedCents: 12000, declinedCount: 0, errorCount: 0, unconfirmedCount: 0, leftoverCount: 2,
    schools: { waunakee: { chargedCount: 2, chargedCents: 12000, declinedCount: 0, errorCount: 0, unconfirmedCount: 0, leftoverCount: 2 } } };
  const page = await open('#today', dayBilling({ runs: [morning], today, lines: DAY_LINES.filter(line => line.status === 'charged').slice(0, 2) }), {}, DAY);
  assert.match(page.text(), /This morning: 2 paid, \$120\.00 \. None declined\. 2 wait for the next run/);
  assert.match(page.text(), /Tomorrow: 18 payments, \$2,870\.00/);
  assert.doesNotMatch(page.text(), /Today:/);
});

test('with no run yet the card gives the first day, and a run that stopped comes first on the page', async () => {
  const none = await open('#today', billing({ startOn: '2099-01-05' }));
  assert.match(none.text(), /The first run is on Monday, January 5/);
  const stopped = [{ locationId: 'waunakee', text: 'Many were declined.', notReached: 3, runDate: NOW, triggeredBy: 'cron' }];
  const page = await open('#billing-run', billing({ runs: [{ ...RUN, declinedCount: 8 }], stopped }));
  const html = page.html();
  assert.ok(html.indexOf('stopped early') > 0 && html.indexOf('stopped early') < html.indexOf('on-did') && html.indexOf('on-did') < html.indexOf('Needs attention'));
  assert.equal((html.match(/stopped early/g) || []).length, 1, 'said once');
  const today = await open('#today', billing({ runs: [RUN], stopped }));
  assert.match(today.text(), /The morning run on [A-Z][a-z]+ \d+ stopped early at Waunakee\. Many were declined\. 3 payments were not reached\. They wait for the next run\./);
});

test('a morning that paused for time says it is continuing, and a finished morning says when it finished', async () => {
  const going = await open('#today', billing({
    runs: [{ ...RUN, leftoverCount: 7, finishedAt: NOW + 'T12:10:00Z' }],
    today: { runDate: NOW, continuing: true, going: false, leftoverCount: 7, chargedCount: 21, chargedCents: 312000, declinedCount: 2, errorCount: 0, unconfirmedCount: 0, finishedAt: null, runIds: ['r9'], schools: { waunakee: { chargedCount: 21, chargedCents: 312000, declinedCount: 2, errorCount: 0, unconfirmedCount: 0, leftoverCount: 7 } } },
  }));
  assert.match(going.text(), /This morning: 21 paid, \$3,120\.00 \. 2 declined\. 7 are still to charge\. The run is continuing/);
  assert.doesNotMatch(going.text(), /wait for the next run|stopped early/);
  const done = await open('#today', billing({
    runs: [RUN],
    today: { runDate: NOW, continuing: false, going: false, leftoverCount: 0, chargedCount: 28, chargedCents: 400000, declinedCount: 2, errorCount: 0, unconfirmedCount: 0, finishedAt: NOW + 'T12:18:00Z', runIds: ['r9'], schools: {} },
  }));
  assert.match(done.text(), /This morning: 28 paid, \$4,000\.00 \. 2 declined\./);
  assert.match(done.text(), /Finished at /);
});

const contact = { name: 'Pat Payer', phone: '555-555-0101', email: 'pat@example.test', noTexts: false };
const bill = (over: Record<string, unknown> = {}) => ({ id: 'b1', kind: 'bill', memberId: 'm1', familyId: 'f1', memberName: 'Avery Sample', locationId: 'waunakee', planName: 'Standard', dueOn: '2026-12-26', amountCents: 10300, owedCents: 10300, reason: 'The bank declined this card.', attempt: 1, nextText: 'Next try Dec 29', note: null, canRetry: true, rescueId: null, followupNote: null, disputed: false, ...over });
const card = (over: Record<string, unknown> = {}) => ({ key: 'f1', familyId: 'f1', memberId: 'm1', names: 'Avery Sample', locationId: 'waunakee', locationIds: ['waunakee'], group: 'declined', owedCents: 10300, paymentIds: ['b1'], unclearCount: 0, cases: [], contact, ...over });
const FIX = {
  chargingOn: true, unclearCount: 0, families: 3, pastDue: { cents: 15450, count: 2, families: 1, bySchool: {} },
  payments: [bill({ rescueId: 'c1', followupNote: 'Left a voicemail.' }), bill({ id: 'b2', memberId: 'm2', memberName: 'Blair Sample', amountCents: 5150, owedCents: 5150, kind: 'old', canRetry: false }), bill({ id: 'b3', kind: 'waiting', familyId: 'f3', memberId: 'm5', memberName: 'Casey Other', locationId: 'verona', owedCents: 0, reason: 'Pick a card.', canRetry: false, nextText: 'Waiting for a decision' })],
  expired: [{ familyId: 'f2', memberId: 'm4', memberName: 'Drew Later', locationId: 'waunakee' }],
  cards: [card({ names: 'Avery Sample, Blair Sample', owedCents: 15450, paymentIds: ['b1', 'b2'] }), card({ key: 'f3', familyId: 'f3', memberId: 'm5', names: 'Casey Other', locationId: 'verona', locationIds: ['verona'], group: 'look', owedCents: 0, paymentIds: ['b3'] }), card({ key: 'f2', familyId: 'f2', memberId: 'm4', names: 'Drew Later', group: 'expired', owedCents: 0, paymentIds: [], contact: { ...contact, noTexts: true } })],
  gymdesk: [{ memberId: 'm8', memberName: 'Old Bill', locationId: 'waunakee', amountCents: 7700, failedOn: '2026-12-10', description: 'Membership' }],
};
const fixDesk = (hash: string, me = {}): ReturnType<typeof open> => open(hash, (path, _body, method) => {
  if (path === '/v1/billing/failed-payments' && method === 'GET') return ok(FIX);
  if (path === '/v1/billing/card-rescue' && method === 'GET') return ok({ cases: [{ id: 'c1', memberId: 'm1', memberName: 'Avery Sample', locationId: 'waunakee', amountCents: 10300, declinedOn: '2026-12-26', declineReason: 'Declined', canRetry: true }], schools: [], canSaveCard: true, canSend: true });
  if (method === 'POST' && /failed-payments|card-rescue/.test(path)) return ok({ resolved: true });
  return undefined;
}, me);

test('Payments to fix: one card for each family, and both old links open it', async () => {
  for (const hash of ['#failed-payments', '#card-rescue', '#dunning', '#rescue']) {
    const page = await fixDesk(hash);
    assert.match(page.html(), /<h1>Payments to fix<\/h1>/, hash);
    assert.equal((page.html().match(/class="card fp-card"/g) || []).length, FIX.families, 'the count Today shows');
    assert.doesNotMatch(page.text(), /Card rescue/);
  }
  const page = await fixDesk('#failed-payments');
  assert.match(page.text(), /3 families · \$154\.50 past due/);
  assert.match(page.text(), /Declined \(1\).*Avery Sample, Blair Sample \$154\.50.*Pat Payer \(555\) 555-0101.*The bank declined this card\. Next try Dec 29.*Last note Left a voicemail\..*Card expired \(1\).*Drew Later.*Needs a look \(1\).*Casey Other/);
  assert.doesNotMatch(page.html(), /<a [^>]*>Call|href="t/, 'the number is only words');
  // Two families can be texted. The third asked not to be.
  assert.equal((page.html().match(/data-act="compose-member"/g) || []).length, 2);
  assert.match(page.text(), /GymDesk could not collect \(1, \$77\.00\)/);
  await page.click('compose-member', { 'data-id': 'm1', 'data-channel': 'text' });
  assert.deepEqual(page.sent, [], 'a draft, and nothing sent');
});

test('Payments to fix: a server that does not say what is owed gets no words about past due', async () => {
  const drop = (rows: any[]) => rows.map(({ owedCents: _owed, ...one }) => one);
  const page = await open('#failed-payments', (path, _body, method) => (path === '/v1/billing/failed-payments' && method === 'GET' ? ok({ payments: drop(FIX.payments), expired: [], pastDue: { cents: 15450 } }) : undefined));
  assert.match(page.text(), /Avery Sample/);
  assert.doesNotMatch(page.text(), /not counted in past due|the amount is what is past due/);
  assert.match((await fixDesk('#failed-payments')).text(), /Casey Other .*not counted in past due/);
});

test('Payments to fix: the front desk follows up, and has no button to close a payment', async () => {
  const page = await open('#failed-payments', (path, _body, method) => (path === '/v1/billing/failed-payments' && method === 'GET' ? ok({ ...FIX, mayClose: false }) : undefined));
  assert.match(page.text(), /Avery Sample/);
  if (/data-act="fp-more" data-id="b1"/.test(page.html())) await page.click('fp-more', { 'data-id': 'b1' });
  assert.doesNotMatch(page.html(), /data-act="fp-(paid|resolve|close)"/);
});

test('Payments to fix: nothing is closed without a question first', async () => {
  const page = await fixDesk('#failed-payments');
  assert.doesNotMatch(page.html(), /data-act="fp-(paid|resolve|close)"/);
  await page.click('fp-more', { 'data-id': 'b1' });
  for (const [act, id, asks, yes, path] of [
    ['fp-paid', 'c1', /Was this really paid\?/, 'fp-paid-yes', '/v1/billing/card-rescue/c1/resolve'],
    ['fp-resolve', 'c1', /Stop following up on this\?/, 'fp-resolve-yes', '/v1/billing/card-rescue/c1/resolve'],
    ['fp-close', 'b2', /Mark this resolved\?/, 'fp-close-yes', '/v1/billing/failed-payments/b2/resolve'],
  ] as Array<[string, string, RegExp, string, string]>) {
    if (id === 'b2') await page.click('fp-more', { 'data-id': 'b2' });
    const before = page.sent.length;
    await page.click(act, { 'data-id': id });
    assert.match(page.text(), asks);
    assert.equal(page.sent.length, before, act + ' asks first');
    await page.click(yes, { 'data-id': id });
    assert.equal(page.sent.at(-1)!.path, path);
    if (id === 'c1') await page.click('fp-more', { 'data-id': 'b1' });
    if (id === 'c1' && !/data-act="fp-resolve"/.test(page.html())) await page.click('fp-more', { 'data-id': 'b1' });
  }
});

test('Payments to fix: a school picked at the top leaves the others out', async () => {
  const page = await fixDesk('#failed-payments');
  await page.click('school', { 'data-id': 'verona' });
  assert.equal((page.html().match(/class="card fp-card"/g) || []).length, 1);
  assert.match(page.text(), /Casey Other/);
  assert.doesNotMatch(page.text(), /Avery Sample|Old Bill|GymDesk could not collect/);
});

const quiet = (n: number, locationId: string) => ({ memberId: locationId + n, name: `Quiet ${n} ${locationId}`, locationId, schoolLabel: locationId, program: 'Taekwondo', rank: 'White', daysSince: 20, lastCheckinOn: '2026-12-01', risk: 'urgent', riskLabel: '14+ days', lastOutreachOn: null, lastOutreachStatus: null, snoozedUntil: null, template: { subject: 's', text: 't' }, contact: n === 1 ? { name: 'Pat Payer', phone: '555-555-0101' } : null });
test('Radar opens on the school at the top, follows it, and shows twenty at a time', async () => {
  const rows = [...Array.from({ length: 45 }, (_, n) => quiet(n + 1, 'verona')), quiet(1, 'waunakee')];
  const page = await open('#today', path => (path === '/v1/retention-radar' ? ok({ rows, summary: { all: 46, urgent: 46, warning: 0, newMember: 0, holdReturn: 0, snoozed: 0, bySchool: SCHOOLS.map(([locationId, label]) => ({ locationId, label, all: locationId === 'verona' ? 45 : locationId === 'waunakee' ? 1 : 0, urgent: 0, warning: 0, newMember: 0, snoozed: 0 })) } }) : undefined));
  await page.click('school', { 'data-id': 'verona' });
  await page.click('tab', { 'data-tab': 'radar' });
  const shown = () => (page.html().match(/class="rr-row"/g) || []).length;
  assert.equal(shown(), 20);
  assert.doesNotMatch(page.text(), /Quiet 1 waunakee/);
  assert.match(page.text(), /45 All at-risk.*20 of 45/);
  assert.match(page.text(), /Pat Payer · \(555\) 555-0101/);
  assert.equal((page.html().match(/data-act="compose-member"/g) || []).length, 1, 'only the parent with a number');
  assert.doesNotMatch(page.html(), /<a [^>]*>Call|href="t/, 'the number is only words');
  await page.click('rr-more');
  assert.equal(shown(), 40);
  await page.click('rr-more');
  assert.equal(shown(), 45);
  await page.click('school', { 'data-id': 'waunakee' });
  assert.equal(shown(), 1);
  assert.match(page.text(), /Quiet 1 waunakee/);
  assert.deepEqual(page.sent, []);
});

const paid = (on: string, cents: number, over: Record<string, unknown> = {}) => ({ paymentRef: 'p' + on + cents, source: 'crm', type: 'payment', status: 'paid', paidOn: on, locationId: 'waunakee', memberId: 'm1', memberName: 'Avery Sample', description: 'Tuition', kind: 'tuition', method: 'Visa ending 1111', priceCents: cents, taxCents: 0, feeCents: 0, amountCents: cents, note: '', refundedCents: 0, waitingCents: 0, refundableCents: cents, canRefund: true, ...over });
test('Transactions: a line for each day with its total, and the days add up to the page', async () => {
  const days = [{ on: NOW, count: 3, paidCents: 30000, returnedCents: 1000, netCents: 29000 }, { on: '2026-12-01', count: 1, paidCents: 5000, returnedCents: 0, netCents: 5000 }];
  const page = await open('#transactions', path => (path === '/v1/billing/transactions' ? ok({ transactions: [paid(NOW, 10000), paid(NOW, 20000), paid('2026-12-01', 5000)], count: 4, limit: 50, offset: 0, canExport: true, totals: { paidCents: 35000, returnedCents: 1000, netCents: 34000 }, days }) : undefined));
  const asked = () => page.asked.filter(path => path.includes('/v1/billing/transactions?')).at(-1)!;
  assert.match(asked(), new RegExp(`from=${NOW.slice(0, 8)}01&to=${NOW}`));
  const totals = [...page.html().matchAll(/class="tx-day">.*?<strong class="tabular">\$([\d,.]+)</g)].map(found => Number(found[1].replace(',', '')));
  assert.deepEqual(totals, [290, 50]);
  assert.match(page.text(), /Total collected \$340\.00/);
  assert.match(page.html(), /class="tx-who" data-act="open-member" data-id="m1"/);
  await page.click('tx-days', { 'data-days': 'today' });
  assert.match(asked(), new RegExp(`from=${NOW}&to=${NOW}`));
  await page.click('tx-days', { 'data-days': 'all' });
  assert.doesNotMatch(asked(), /from=/);
});

test('the sales tax report has commas, its taxed sales, and says what is still unknown', async () => {
  const total = { grossSalesCents: 10230400, taxableSalesCents: 4000000, exemptSalesCents: 6230400, taxRatePercent: 5.5, taxCollectedCents: 219890, paymentCount: 3, unrecordedTaxCount: 1, taxSource: 'mixed' };
  const report = {
    rows: [{ locationId: 'waunakee', locationLabel: 'Waunakee', ...total }], totals: total, note: 'n',
    months: [{ month: '2026-11', locationId: 'waunakee', grossSalesCents: 1, taxableSalesCents: 2000000, exemptSalesCents: 100, taxCollectedCents: 109890 }, { month: '2026-12', locationId: 'waunakee', grossSalesCents: 1, taxableSalesCents: 2000000, exemptSalesCents: 100, taxCollectedCents: 110000 }],
    sales: [{ on: '2026-12-02', locationId: 'waunakee', description: 'Bag <b>', invoice: '44', source: 'gymdesk', salesCents: 2000000, taxCents: 110000 }], salesCount: 1, noTaxSaved: { count: 1, salesCents: 2000 }, zeroTax: { count: 2, salesCents: 4500 }, unlisted: { count: 0, salesCents: 0, taxCents: 0 },
  };
  const tax = async (body: unknown) => {
    const page = await open('#billing', path => (path === '/v1/accounting/sales-tax-report' ? ok(body) : undefined), { role: 'admin', platformRole: 'owner' });
    const ctx = { esc: (page.context as any).CrmUi.esc, ui: { taxReport: body, taxReportKey: '' } as any, store: { growth: {} }, liveDesk: true, live: true, asOf: '2026-12-25', api: async () => ({ ok: true, status: 200, body }), render() {} };
    const desk = (page.context as any).CrmGrowth;
    desk.taxReportHtml(ctx);
    await page.settle();
    desk.handle('tax-sales', { getAttribute: () => null }, ctx);
    return desk.taxReportHtml(ctx) as string;
  };
  const html = await tax(report);
  assert.match(html, /\$102,304\.00/);
  assert.match(html, /By month.*November 2026.*\$1,098\.90 tax.*December 2026/s);
  assert.match(html, /Taxed sales \(1\).*Bag &lt;b&gt;.*\$20,000\.00.*\$1,100\.00 tax/s);
  assert.match(html, /1 taxed sale has no sales tax saved, for \$20\.00/);
  assert.match(html, /2 GymDesk shop sales were saved with \$0\.00 sales tax, for \$45\.00\. They are counted as tax-free/);
  const { months: _m, sales: _s, salesCount: _c, noTaxSaved: _n, zeroTax: _z, unlisted: _u, ...older } = report;
  assert.match(await tax(older), /Sales Tax Collected/);
});
