/** Finding a student, opening them, and getting back, on the live desk with a stubbed server. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, BEN, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

type Sent = { method: string; path: string; body: any };
const NOON = '2026-12-24T22:32:00.000Z';
const CAL = '00000000-0000-4000-8000-000000000003';
const LEE = '00000000-0000-4000-8000-0000000000f1';
const recorded = ok({ result: 'recorded', id: 'c1', checkedInAt: NOON }, 201);

async function desk(hash: string, special: (sent: Sent, query: URLSearchParams) => Reply | undefined = () => undefined, width = 1280) {
  const sent: Sent[] = [];
  const page = bootDesk(hash, (path, body, method = 'GET', query = new URLSearchParams()) => {
    const call = { method, path, body };
    if (method !== 'GET') sent.push(call);
    return special(call, query) ?? full(path);
  }, width);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  const find = async (q: string) => { page.click('cmd-open'); page.typeInto('cmd-q', q); await page.settle(); };
  return { ...page, sent, click, find, posts: (path: string) => sent.filter(row => row.path === path), text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
const hits = (...members: object[]) => (call: Sent) => call.path === '/v1/checkins' ? recorded : call.path === '/v1/members/search' ? ok({ members }) : undefined;
const ana = { id: ANA, kind: 'student', name: 'Ana Alder', locationId: 'waunakee', status: 'active', rank: 'Orange Belt', age: 10, parent: 'Pat Alder' };
const cal = { id: CAL, kind: 'student', name: 'Cal Alder', locationId: 'verona', status: 'active', rank: 'White Belt', age: 7, parent: 'Pat Alder' };
const access = (on: boolean, more: object = {}) => ({ role: 'staff', platformRole: on ? 'owner' : 'front_desk', email: 'kim@example.test', name: 'Kim Ortega', locationIds: ['waunakee', 'verona'], canFinance: on, access: { revenue: on, billing: on, payroll: on, reports: on, pos: on, events: on, messaging: on, settings: on }, ...more });

test('Enter opens the student and checks nobody in; Check in is its own button with an Undo', async () => {
  const page = await desk('#today', hits(ana, cal));
  await page.find('alder');
  assert.match(page.text(), /Ana Alder 10 years old · Orange Belt · .*Waunakee · Parent Pat Alder/);
  assert.match(page.text(), /Enter opens the student/);
  page.press('Enter');
  await page.settle();
  assert.equal(page.posts('/v1/checkins').length, 0);
  assert.match(page.html(), /class="drawer"/);
  assert.doesNotMatch(page.html(), /class="cmd-layer"/);

  await page.find('alder');
  await page.click('ci-go', { 'data-id': CAL, 'data-name': 'Cal Alder', 'data-school': 'verona' });
  assert.deepEqual(page.posts('/v1/checkins').map(row => row.body), [{ memberId: CAL, locationId: 'verona', source: 'staff' }]);
  assert.match(page.html(), /class="cmd-layer"[\s\S]*Cal Alder[\s\S]*In at 4:32 PM[\s\S]*data-act="ci-undo"/);
});

test('Find shows eight people, then all of them, and says who left and who is a lead', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ ...cal, id: CAL.slice(0, -2) + (10 + i), name: 'Zed Number' + i }));
  const page = await desk('#today', hits(...many, { ...cal, id: LEE, kind: 'lead', name: 'Zed Fox', status: 'new', rank: null }, { ...cal, name: 'Zed Gone', status: 'cancelled' }));
  await page.find('zed');
  assert.equal((page.html().match(/data-kind="member"/g) || []).length, 8);
  assert.match(page.text(), /Show all 14/);
  await page.click('cmd-go', { 'data-kind': 'more' });
  assert.equal((page.html().match(/data-kind="member"/g) || []).length, 13);
  assert.match(page.text(), /Zed Fox Lead/);
  assert.match(page.text(), /Zed Gone Canceled/);
  assert.doesNotMatch(page.html(), new RegExp(`data-act="ci-go" data-id="${CAL}"`), 'a canceled student has no Check in');
});

test('a student at another of the login’s schools is found and opened without moving the school picker', async () => {
  const page = await desk('#today', hits(cal));
  page.typeInto('school-scope', 'waunakee');
  await page.find('cal');
  assert.match(page.text(), /Cal Alder 7 years old · White Belt · .*Verona/);
  const picked = /<option value="[^"]*" selected/.exec(page.html())?.[0];
  page.press('Enter');
  await page.settle();
  assert.match(page.text(), /Cal Alder/);
  assert.equal(/<option value="[^"]*" selected/.exec(page.html())?.[0], picked);
});

test('a one-school login is never shown a student from another school', async () => {
  const one = { role: 'staff', platformRole: 'front_desk', email: 'kim@example.test', name: 'Kim', locationIds: ['waunakee'], allSchools: false };
  const page = await desk('#today', call => call.path === '/v1/me' || call.path === '/v1/staff/me' ? ok(one) : hits(cal)(call));
  await page.find('cal');
  assert.doesNotMatch(page.text(), /Cal Alder/);
});

test('a lead opens in Leads, with their card', async () => {
  const page = await desk('#today', hits({ ...cal, id: LEE, kind: 'lead', name: 'Zoe Fox', parent: 'Lee Fox', status: 'new', rank: null }));
  await page.find('zoe');
  page.press('Enter');
  await page.settle();
  assert.equal(page.where(), '#leads');
  assert.match(page.html(), /pipe-card on[\s\S]{0,200}Zoe Fox/);
});

test('refund, tax, and declined find their pages, and only for a login that may open them', async () => {
  const me = (on: boolean) => (call: Sent) => call.path === '/v1/me' || call.path === '/v1/staff/me' ? ok(access(on))
    : call.path.startsWith('/v1/admin/billing/') ? (on ? ok({ on: false, rows: [], candidates: [] }) : undefined) : call.path === '/v1/members/search' ? ok({ members: [] }) : undefined;
  const pages: [string, RegExp][] = [['refund', /Transactions/], ['receipt', /Transactions/], ['tax', /Sales tax/], ['declined', /Failed payments/], ['price', /Memberships/], ['cancel class', /Schedule/]];
  const owner = await desk('#today', me(true));
  for (const [word, page] of pages) { await owner.find(word); assert.match(owner.html().split('cmd-layer')[1] || '', page, word); }
  await owner.find('tax');
  await owner.click('cmd-go', { 'data-kind': 'page', 'data-tab': 'money', 'data-hash': '#sales-tax', 'data-money': 'tax' });
  assert.match(owner.html(), /data-view="tax" aria-pressed="true"/);
  const front = await desk('#today', me(false));
  for (const [word, page] of pages.slice(0, 4)) { await front.find(word); assert.doesNotMatch(front.html().split('cmd-layer')[1] || '', page, word); }
});

test('a search that failed says so instead of "nothing matches"', async () => {
  const page = await desk('#today', call => call.path === '/v1/members/search' ? { status: 500, body: {} } : undefined);
  await page.find('qqq');
  assert.match(page.text(), /The search did not load, so some people may be missing/);
});
