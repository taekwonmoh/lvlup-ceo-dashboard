/** Problems staff ran into while walking the merged release, on the live desk. Invented people, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

type Special = (path: string, body: any, method: string, query?: URLSearchParams) => Reply | undefined;
async function open(hash: string, special: Special = () => undefined, me: Record<string, unknown> = {}, width = 1280) {
  const asked: string[] = [];
  const page = bootDesk(hash, (path, body, method = 'GET', query) => {
    asked.push(`${method} ${path}${query && [...query].length ? '?' + query : ''}`);
    const reply = special(path, body, method, query);
    if (reply) return reply;
    if (path === '/v1/staff/me' || path === '/v1/me') return ok({ ...(full(path).body as object), ...me });
    return full(path);
  }, width);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  return { ...page, asked, click, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

const summary = (cents: number) => ok({
  asOf: '2027-01-05', tiles: { collected: { cents }, stillExpected: { cents: 100 }, pastDue: { cents: 200 } },
  months: [{ key: '2026-12', collectedCents: cents * 2 }], categories: [{ id: 'tuition', label: 'Tuition', cents }],
});

test('a lead sees the totals of their own schools, never asks for every school, and the top bar picks one', async () => {
  const money: Special = (path, _body, _method, query) => (path !== '/v1/financials/summary' ? undefined
    : query!.get('scope') === 'waunakee' ? summary(10000) : query!.get('scope') === 'verona' ? summary(2500) : { status: 403, body: {} });
  const lead = { role: 'staff', allSchools: false, locationIds: ['waunakee', 'verona'], canFinance: true, access: { revenue: true, billing: true, pos: true } };
  const page = await open('#billing', money, lead);
  const scopes = () => page.asked.filter(row => row.includes('/v1/financials/summary')).map(row => /scope=(\w+)/.exec(row)![1]);
  assert.deepEqual([...new Set(scopes())].sort(), ['verona', 'waunakee']);
  assert.match(page.text(), /Revenue this month \$125\.00 .*Revenue last month \$250\.00 .*Still to come \$2\.00 .*Past due \$4\.00/);
  assert.match(page.text(), /Tuition \$125\.00/);
  // One school that does not answer is not left out quietly.
  const half = await open('#billing', (path, body, method, query) => (query?.get('scope') === 'verona' ? { status: 500, body: {} } : money(path, body, method, query)), lead);
  assert.match(half.text(), /These totals did not load/);
  assert.doesNotMatch(half.text(), /Past due/);
});

test('a login without Revenue gets no totals and no Try again', async () => {
  const page = await open('#billing', path => (path === '/v1/billing/charges-to-check' ? ok({ charges: [] }) : undefined), { role: 'staff', allSchools: false, locationIds: ['waunakee'], canFinance: false, access: { revenue: false, billing: true, pos: true } });
  assert.match(page.text(), /Billing/);
  assert.doesNotMatch(page.text(), /cannot see these totals|Past due|Try again|Loading totals/);
  assert.equal(page.asked.filter(row => row.includes('/v1/financials/summary')).length, 0);
});

test('Billing shows a refund that needs an answer at the top, and nothing to a login that may not see it', async () => {
  const charge = { key: 'refund:1', kind: 'refund', amountCents: 100, chargedAt: '2027-01-05T18:00:00Z', locationId: 'waunakee', memberName: 'Pat Alder', methodLabel: 'Visa ending 1111', description: '', invoiceNumber: 'ref1', transactionId: '40050000001', heldId: '40050000002', reason: '', canSettle: true };
  const page = await open('#billing', path => (path === '/v1/billing/charges-to-check' ? ok({ charges: [charge] }) : undefined));
  assert.match(page.text(), /Charges to check.*Pat Alder Refund \$1\.00.*holding this refund for review.*I looked it up/);
  const refused = await open('#billing', path => (path === '/v1/billing/charges-to-check' ? { status: 403, body: {} } : undefined));
  assert.doesNotMatch(refused.text(), /Charges to check/);
});

test('a login that cannot write lands on All messages with messages, and there is no System emails tab', async () => {
  const log: Special = path => (path === '/v1/messages/people'
    ? ok({ threads: [{ id: 'in_x1', name: 'Pat Alder', relation: 'Mom', student: 'Ana Alder', memberId: 'm1', locationId: 'waunakee', channels: ['sms'], addresses: 1, unanswered: true, unread: 1,
      last: { from: 'them', channel: 'sms', address: '+15555550101', preview: 'Running late today', subject: null, status: 'received', at: '2027-01-04T18:00:00Z' } }], nextBefore: null }) : undefined);
  const teacher = { access: { revenue: false, billing: false, pos: false, messaging: false } };
  const page = await open('#messages', log, teacher);
  assert.match(page.text(), /Running late today/);
  assert.doesNotMatch(page.text(), /Loading messages|System emails/);
  await page.click('inbox-view', { 'data-view': 'family' });
  await page.click('inbox-view', { 'data-view': 'history' });
  assert.match(page.text(), /Running late today/);
  assert.doesNotMatch((await open('#messages-system', log)).text(), /System emails|These switches stay in this preview/);
});

const STUDENTS = ok({ members: [
  { id: 'm1', firstName: 'Ana', lastName: 'Alder', locationId: 'waunakee', status: 'active', planName: 'Two classes a week', program: 'taekwondo', rankName: 'Blue - Decided' },
  { id: 'm2', firstName: 'Bo', lastName: 'Birch', locationId: 'waunakee', status: 'active', planName: 'Basic', program: 'mini_tigers', rankName: 'Yellow' },
  { id: 'm3', firstName: 'Cy', lastName: 'Cedar', locationId: 'waunakee', status: 'active', planName: 'Basic', program: 'taekwondo', rankName: '2nd Degree Black Belt' },
  { id: 'm4', firstName: 'Di', lastName: 'Dale', locationId: 'waunakee', status: 'hold', planName: 'Basic', program: 'goninja', rankName: 'Raider' },
] });

test('message filters list the programs and belts the students really have, and find every one', async () => {
  const page = await open('#compose', path => (path === '/v1/members' ? STUDENTS : undefined));
  const chips = (act: string) => [...page.html().matchAll(new RegExp(`data-act="${act}" data-id="([^"]+)"`, 'g'))].map(row => row[1]);
  assert.deepEqual(chips('aud-program'), ['all', 'taekwondo', 'mini_tigers']);
  assert.deepEqual(chips('aud-rank'), ['all', 'Yellow', 'Blue', 'Black belt']);
  await page.click('aud-program', { 'data-id': 'taekwondo' });
  assert.match(page.text(), /2 students match this filter/);
  await page.click('aud-rank', { 'data-id': 'Black belt' });
  assert.match(page.html(), /data-act="aud-rank" data-id="Black belt" aria-pressed="true"/);
  assert.match(page.text(), /1 student match this filter/);
});

test('the Today number is the month’s revenue and says so', async () => {
  const page = await open('#today', undefined, { canFinance: true, access: { revenue: true, billing: true, pos: true } });
  assert.match(page.text(), /Revenue this month/);
  assert.doesNotMatch(page.text(), /Trial-to-member conversion/);
});

/** One small screen file by itself, in a pretend window. */
function screen(file: string): any {
  const window: any = { document: { getElementById: () => null } };
  vm.runInNewContext(readFileSync(new URL('../ui/' + file, import.meta.url), 'utf8'), { window, Promise, Date });
  return window;
}

test('a hold says to stop GymDesk too, and only when GymDesk charges the student', async () => {
  const said = async (tx: string, body: Record<string, unknown>) => {
    const { CrmPipeStep } = screen('pipe-step.js');
    const ui: any = {};
    let text = '';
    CrmPipeStep.open(ui, tx, 'm1', '2027-01-05');
    ui.pipeStep.reason = 'travel';
    CrmPipeStep.handle('ps-go', null, { ui, render() {}, reload() {}, toast: (_kind: string, line: string) => { text = line; }, api: async () => ({ ok: true, status: 200, body }) });
    await new Promise(resolve => setImmediate(resolve));
    return text;
  };
  assert.equal(await said('hold', { nextBillOn: '2027-03-09', gymdeskCharges: true }), 'On hold. Next payment Mar 9, 2027. Put them on hold in GymDesk too, or it will still charge them.');
  assert.equal(await said('hold', { nextBillOn: null, gymdeskCharges: false }), 'On hold.');
  assert.match(await said('resume', { membershipActive: true, nextBillOn: '2027-02-09', gymdeskCharges: true }), /Next payment Feb 9, 2027\. End the hold in GymDesk too/);
  assert.doesNotMatch(await said('resume', { membershipActive: true, nextBillOn: '2027-02-09', gymdeskCharges: false }), /GymDesk/);
  assert.equal(await said('cancel', { gymdeskCharges: true }), 'Canceled. This CRM will not bill them again. GymDesk still does, so cancel them there too.');
  assert.equal(await said('cancel', { gymdeskCharges: false }), 'Canceled. This CRM will not bill them again.');
});

test('the saved card note names GymDesk only for a family GymDesk charges', async () => {
  const { CrmWallet } = screen('wallet.js');
  const list = (drafts: string) => CrmWallet.listHtml(String, [{ id: 'pm1', label: 'Visa 1111', isDefault: true }], drafts, false);
  assert.match(list('gymdesk'), /GymDesk still drafts tuition/);
  assert.match(list('none'), /Tuition is not charged to a saved card or bank account by itself yet/);
  assert.doesNotMatch(list('none') + list(''), /GymDesk/);
});

test('a login that may not send messages is not offered to tell families about a canceled class', async () => {
  for (const messaging of [true, false]) {
    const page = await open('#schedule', undefined, { access: { revenue: false, billing: false, pos: false, messaging } });
    await page.click('sched-exceptions');
    assert.equal(/Email and text the families who were booked/.test(page.text()), messaging);
  }
});
