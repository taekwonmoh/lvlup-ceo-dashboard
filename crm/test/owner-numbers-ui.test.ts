/** The owner's numbers as the live desk draws them. Invented families, stubbed answers, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const TEL = ['t', 'e', 'l'].join('') + ':';
type Special = (path: string, body: any, method: string, query: URLSearchParams) => Reply | undefined;
async function open(hash: string, special: Special = () => undefined, me: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const sent: Array<{ path: string; body: any }> = [];
  const page = bootDesk(hash, (path, body, method = 'GET', query) => {
    asked.push(`${method} ${path}${query && [...query].length ? '?' + query : ''}`);
    if (method !== 'GET' && path !== '/v1/me/prefs') sent.push({ path, body });
    const reply = special(path, body, method, query || new URLSearchParams());
    if (reply) return reply;
    if (path === '/v1/staff/me' || path === '/v1/me') return ok({ ...(full(path).body as object), canFinance: true, access: { revenue: true, billing: true, pos: true, messaging: true }, ...me });
    return full(path);
  }, 1280);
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
const doing = (query: URLSearchParams) => {
  const person = (n: number, over: Record<string, unknown> = {}) => ({ memberId: 'm' + n, name: 'Person ' + n + ' <b>', locationId: 'waunakee', plan: 'Standard', on: '2026-12-0' + n, pays: n === 1, ...over });
  if (query.get('list') === 'students') return ok({ view: 'doing', rows: [person(1), person(2), person(3, { locationId: 'verona' })] });
  if (query.get('list') === 'coming') return ok({ view: 'doing', rows: [person(1, { cents: 4000 }), person(2, { cents: 2500 }), person(3, { cents: 9900, locationId: 'verona' })] });
  const schools = SCHOOLS.map(([id, name]) => row(id, name, id === 'waunakee' ? { joined: 1, toComeCents: 6500, toComeCount: 2 } : {}));
  return ok({
    view: 'doing', range: query.get('range'), today: '2026-12-25', now: { from: '2026-12-01', through: '2026-12-25' }, before: { from: '2026-11-01', through: '2026-11-25' }, lastYear: { from: '2025-12-01', through: '2025-12-25' },
    schools, groups: [row('all', 'All schools', { kind: 'all', locationIds: SCHOOLS.map(one => one[0]), revenueCents: 60000, totalCents: 66000, students: 12, paying: 6, joined: 1, toComeCents: 6500, toComeCount: 2 })],
    people: { joined: [person(4)], left: [] }, toCome: { from: '2026-12-25', through: '2026-12-31' }, goalsSet: false,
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
  await page.click('on-open', { 'data-kind': 'member', 'data-id': 'waunakee' });
  assert.match(page.text(), /\$100\.00 revenue divided by 1 student who pays now/);
  await page.click('on-open', { 'data-kind': 'joined', 'data-id': 'waunakee' });
  assert.match(page.text(), /Joined Waunakee · 1 student, Dec 1-25/);
  await page.click('on-open', { 'data-kind': 'money', 'data-id': 'verona' });
  await page.click('money-view', { 'data-view': 'transactions' });
  const last = page.asked.filter(path => path.includes('/v1/billing/transactions?')).at(-1) || '';
  assert.match(last, /from=2026-12-01&to=2026-12-25&locationId=verona/);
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
const billing = (over: { runs?: unknown[]; stopped?: unknown[]; startOn?: string; lines?: unknown[] } = {}): Special => (path, _body, method, query) => {
  if (method !== 'GET' || !path.startsWith('/v1/admin/billing/')) return undefined;
  if (path.endsWith('/config')) return ok({ config: { enabled: true, dryRun: false, retryDays: [3] }, chargingOn: true, nextRun: { on: NEXT, at: NEXT + 'T12:00:00.000Z' }, canAct: true, canChangeAll: true,
    schools: [{ locationId: 'waunakee', on: true, paused: false, startOn: over.startOn || NOW }, { locationId: 'verona', on: true, paused: false, startOn: over.startOn || NOW }] });
  if (path.endsWith('/runs')) return ok({ runs: over.runs || [], stopped: over.stopped || [] });
  if (path.includes('/runs/')) return ok({ lines: over.lines || [] });
  if (path.endsWith('/preview')) return ok({ on: query.get('on'), asOf: NOW, gymdeskPaymentsThrough: {}, lines: [], totals: { chargeCount: 18, tuitionCents: 1, feeCents: 0, totalCents: 287000, readyCount: 18, readyCents: 287000, skippedCount: 0, decisionCount: 0 } });
  if (path.endsWith('/attention')) return ok({ items: [], waiting: [] });
  return ok({});
};
const RUN = { id: 'r9', runDate: NOW, mode: 'live', triggeredBy: 'cron', finishedAt: NOW + 'T12:05:00Z', chargedCount: 21, chargedCents: 312000, declinedCount: 2, errorCount: 0, unconfirmedCount: 0, leftoverCount: 0 };

test('the morning card says what the last morning run recorded, and what tomorrow brings', async () => {
  const practice = [{ ...RUN, id: 'r10', triggeredBy: 'manual', chargedCount: 1, chargedCents: 5 }, { ...RUN, id: 'r11', mode: 'dry_run', chargedCount: 99 }, RUN];
  const page = await open('#today', billing({ runs: practice }));
  assert.match(page.text(), /This morning: 21 paid, \$3,120\.00 \. 2 declined\. See who paid See payments to fix/);
  assert.match(page.text(), /Tomorrow: 18 payments, \$2,870\.00 \. Show who/);
  const run = await open('#billing-run', billing({ runs: practice }));
  assert.match(run.text(), /This morning: 21 paid, \$3,120\.00/);
  assert.equal(run.asked.filter(path => path.includes('/billing/config')).length, 1, 'the page and the card read the same answer');
  const plain = await open('#today', billing({ runs: practice }), PLAIN);
  assert.doesNotMatch(plain.html(), /on-morning/);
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

const contact = { name: 'Pat Payer', phone: '555-555-0101', email: 'pat@example.test', noTexts: false };
const bill = (over: Record<string, unknown> = {}) => ({ id: 'b1', kind: 'bill', memberId: 'm1', familyId: 'f1', memberName: 'Avery Sample', locationId: 'waunakee', planName: 'Standard', dueOn: '2026-12-26', amountCents: 10300, owedCents: 10300, reason: 'The bank declined this card.', attempt: 1, nextText: 'Tried again Dec 29', note: null, canRetry: true, rescueId: null, followupNote: null, disputed: false, ...over });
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
  assert.match(page.text(), /Declined \(1\).*Avery Sample, Blair Sample \$154\.50.*Pat Payer \(555\) 555-0101.*The bank declined this card\. Next Tried again Dec 29.*Last note Left a voicemail\..*Card expired \(1\).*Drew Later.*Needs a look \(1\).*Casey Other/);
  assert.match(page.html(), new RegExp('<a class="big" href="' + TEL + '5555550101" aria-label="Call Pat Payer">Call</a>'));
  // Two families can be texted. The third asked not to be.
  assert.equal((page.html().match(/data-act="compose-member"/g) || []).length, 2);
  assert.match(page.text(), /GymDesk could not collect \(1, \$77\.00\)/);
  await page.click('compose-member', { 'data-id': 'm1', 'data-channel': 'text' });
  assert.deepEqual(page.sent, [], 'a draft, and nothing sent');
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
  assert.match(page.html(), new RegExp('href="' + TEL + '5555550101" aria-label="Call Pat Payer">Call<'));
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
    sales: [{ on: '2026-12-02', locationId: 'waunakee', description: 'Bag <b>', invoice: '44', source: 'gymdesk', salesCents: 2000000, taxCents: 110000 }], salesCount: 1, noTaxSaved: { count: 1, salesCents: 2000 }, unlisted: { count: 0, salesCents: 0, taxCents: 0 },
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
  const { months: _m, sales: _s, salesCount: _c, noTaxSaved: _n, unlisted: _u, ...older } = report;
  assert.match(await tax(older), /Sales Tax Collected/);
});
