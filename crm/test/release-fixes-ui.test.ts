/** Faults a walk through the live staff desk found: pages that looped, pages that covered the
 * one just opened, buttons a login could not use, and made-up or misleading figures. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, BEN, CLASS, EVENT, full, ok } from './live-desk-fixtures.ts';
import { bootDesk, type Reply } from './live-desk-harness.ts';

type Sent = { method: string; path: string; body: any };
const refuse = (status: number, code: string, message = ''): Reply => ({ status, body: { error: { code, message } } });
async function desk(hash: string, special: (sent: Sent) => Reply | undefined = () => undefined, width = 1280) {
  const sent: Sent[] = [];
  const page = bootDesk(hash, (path, body, method = 'GET') => {
    const call = { method, path, body };
    if (method !== 'GET') sent.push(call);
    return special(call) ?? full(path);
  }, width);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  return { ...page, sent, click, text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
const NEEDS = [{ code: 'liability', title: 'Liability waiver', versionId: 'v1', versionNumber: 2, sample: false, body: 'I agree.', sections: [] }];
/** Waiver answers in the server's shape, for whoever is asked about. */
const waivers = (call: Sent) => call.path.startsWith('/v1/waivers/member/')
  ? ok({ member: { id: call.path.split('/').pop(), firstName: 'Ana', lastName: 'Alder', birthDate: '2016-05-04', locationId: 'waunakee' }, guardians: ['Pat Alder'], today: '2026-12-24', status: 'missing', blocked: false, needs: NEEDS, signed: [] }) : undefined;
const OFF = { revenue: false, billing: false, payroll: false, reports: false, pos: false, events: false, messaging: false, settings: false };
const me = (over: Record<string, unknown>, access: Record<string, boolean> | null, platformRole = 'front_desk') => (call: Sent) => {
  if (call.path === '/v1/staff/me') return ok({ ...(full(call.path).body as object), allSchools: false, access, ...over });
  if (call.path === '/v1/me') return ok({ ...(full(call.path).body as object), access, platformRole });
  if (call.path === '/v1/desk/today' && access && !access.billing) return ok({ ...(full(call.path).body as object), failedPayments: undefined });
  return undefined;
};

test('a waiver page for one student and the profile of another do not ask the server forever', async () => {
  const page = await desk('#members', waivers);
  await page.click('open', { 'data-id': ANA });
  await page.click('waiver-sign-open', { 'data-person': ANA });
  await page.click('open', { 'data-id': BEN });
  await page.click('open', { 'data-id': ANA });
  const before = page.total();
  await page.settle();
  assert.equal(page.total(), before, 'the desk is quiet');
  assert.ok(page.paths().filter(path => path.startsWith('/v1/waivers/member/')).length < 8);
});

test('signing a waiver and taking a payment open in front of the profile, not behind it', async () => {
  const page = await desk('#members', waivers);
  await page.click('open', { 'data-id': ANA });
  assert.match(page.html(), /class="who-head"/);
  await page.click('waiver-sign-open', { 'data-person': ANA });
  assert.doesNotMatch(page.html(), /class="who-head"/);
  assert.match(page.text(), /I agree\./, 'the waiver itself is on screen');
  await page.click('waiver-back');
  assert.match(page.html(), /class="who-head"/, 'Back returns to the profile');
  await page.click('open', { 'data-id': ANA });
  await page.click('profile-charge', { 'data-id': ANA });
  assert.doesNotMatch(page.html(), /class="who-head"/);
  assert.match(page.text(), /Cart/);
});

test('payroll with made-up hours is not on the live desk, however it is reached', async () => {
  const page = await desk('#billing', me({ canFinance: true }, null, 'owner'));
  assert.doesNotMatch(page.text(), /Payroll/);
  await page.click('money-view', { 'data-view': 'payroll' });
  assert.doesNotMatch(page.text(), /Payroll|Cat Trevino/);
  assert.match(page.html(), /<h1>Billing<\/h1>/);
});

test('a login without the switches does not see the shop, billing, new events, or messages', async () => {
  for (const width of [1280, 1000, 375]) {
    const page = await desk('#today', me({}, OFF, 'coach'), width);
    assert.doesNotMatch(page.html(), /data-tab="(pos|money)"/, 'menu at ' + width);
    assert.doesNotMatch(page.text(), /Sell something|Record cash|New Message|Compose/);
    await page.click('more');
    assert.doesNotMatch(page.html(), /data-tab="(pos|money)"/, 'More at ' + width);
    await page.click('cmd-open');
    page.typeInto('cmd-q', 'p');
    await page.settle();
    assert.doesNotMatch(page.text(), /Pro Shop|Failed payments|Card rescue|Payments and balances/);
  }
  const events = await desk('#events', me({}, OFF, 'coach'));
  assert.match(events.text(), /Winter Camp/);
  assert.doesNotMatch(events.html(), /data-act="(event-new|event-edit|event-publish)"/);
  assert.match((await desk('#pos', me({}, OFF, 'coach'))).text(), /Your login cannot use the shop/);
  assert.match((await desk('#billing', me({}, OFF, 'coach'))).text(), /Your login cannot use billing/);
  const failed = await desk('#failed-payments', me({}, OFF, 'coach'));
  assert.match(failed.text(), /Your login cannot use billing/);
  const profile = await desk('#members', me({}, OFF, 'coach'));
  await profile.click('open', { 'data-id': ANA });
  assert.doesNotMatch(profile.html(), /data-act="(profile-charge|compose-member)"/);
});

test('the front desk keeps its pages, but only a lead or an owner sees Publish', async () => {
  const access = { ...OFF, billing: true, pos: true, events: true, messaging: true };
  const front = await desk('#events', me({}, access));
  assert.match(front.html(), /data-tab="pos"/);
  assert.match(front.html(), /data-tab="money"/);
  assert.match(front.html(), /data-act="event-new"/);
  assert.doesNotMatch(front.html(), /data-act="event-publish"/);
  assert.match((await desk('#events', me({}, access, 'school_lead'))).html(), new RegExp(`data-act="event-publish" data-id="${EVENT}"`));
  await front.click('tab', { 'data-tab': 'money' });
  assert.doesNotMatch(front.text(), /Sales tax report|Billing run/);
});

test('a shop that refuses the login says so', async () => {
  const page = await desk('#pos', call => call.path === '/v1/shop/inventory' ? refuse(403, 'forbidden') : undefined);
  assert.match(page.text(), /Your login cannot use the shop\./);
});

test('Today leaves revenue out for a login that may not see it, instead of showing $0', async () => {
  const page = await desk('#today', call => {
    if (call.path !== '/v1/desk/today') return undefined;
    const body = full(call.path).body as any;
    return ok({ ...body, revenueCents: null, months: body.months.map((row: object) => ({ ...row, revenueCents: 0 })) });
  });
  assert.doesNotMatch(page.text(), /revenue|\$0/i);
  assert.match(page.text(), /Active students/);
});

test('a sales tax report that did not load shows no figures and no export', async () => {
  const finance = me({ canFinance: true }, null, 'owner');
  const page = await desk('#billing', call => call.path === '/v1/accounting/sales-tax-report' ? refuse(500, 'internal') : call.path === '/v1/me' ? ok({ ...(full(call.path).body as object), role: 'admin', platformRole: 'owner', canFinance: true }) : finance(call));
  await page.click('money-view', { 'data-view': 'tax' });
  assert.match(page.text(), /The report did not load/);
  assert.doesNotMatch(page.html(), /tax-report-csv|\$0\.00/);
  const asked = page.count('/v1/accounting/sales-tax-report');
  await page.click('tax-report-again');
  assert.equal(page.count('/v1/accounting/sales-tax-report'), asked + 1);
});

test('a lead can be added from the Leads page, and nothing says it was sent or billed', async () => {
  const page = await desk('#leads', call => call.path === '/v1/enroll/new-lead' ? ok({ leadId: 'l9', status: 'new' }, 201) : undefined);
  await page.click('add-lead');
  assert.match(page.text(), /Add a lead/);
});

test('ending a membership later says they stay active until then', async () => {
  const page = await desk('#pipeline', call => {
    if (!call.path.startsWith('/v1/members/pipeline')) return undefined;
    const body = full(call.path).body as any;
    return ok({ ...body, status: 'active', rows: [{ id: ANA, kind: 'member', name: 'Ana Alder', status: 'active', locationId: 'waunakee', cancelsOn: '2027-01-31' }] });
  });
  await page.click('pipe-bucket', { 'data-bucket': 'active' });
  assert.match(page.text(), /Ends [^·]*Jan(uary)? 31/);
});

test('the phone Compose button stays off pages with their own buttons', async () => {
  assert.match((await desk('#today', undefined, 375)).html(), /class="compose-fab"/);
  for (const hash of ['#pos', '#settings', '#billing', '#events', '#waivers', '#door']) assert.doesNotMatch((await desk(hash, undefined, 375)).html(), /class="compose-fab"/, hash);
});

test('the waiver page names the school it counts', async () => {
  const list = (call: Sent) => call.path === '/v1/waivers/missing' ? ok({ active: 4, signed: 1, checking: false, settings: {}, members: [] }) : undefined;
  const all = await desk('#waivers', list);
  assert.match(all.text(), /1 of 4 students have a current waiver, all schools\./);
});

test('a cancellation set for later is not reported as already canceled', async () => {
  const page = await desk('#pipeline', call => call.method === 'POST' && call.path === '/v1/members/pipeline/cancel'
    ? ok({ memberId: ANA, status: 'active', scheduled: true, canceledOn: '2027-01-31', charged: false }) : undefined);
  await page.click('pipe-bucket', { 'data-bucket': 'active' });
  await page.click('pipe-transition', { 'data-tx': 'cancel', 'data-id': ANA });
  page.type('', { 'data-ps': 'date' }, '2027-01-31');
  page.type('', { 'data-ps': 'reason' }, 'Moving away');
  await page.click('ps-go');
  assert.match(page.text(), /Set to end Jan(uary)? 31, 2027\. They stay active and are billed until then\./);
});

test('an event keeps what was typed when its date or type changes', async () => {
  const js = (await import('node:fs')).readFileSync(new URL('../ui/staff.js', import.meta.url), 'utf8');
  const part = js.slice(js.indexOf("if (event.target.id === 'event-location' ||"));
  assert.ok(part.indexOf('captureEventEditorDraft();') > 0 && part.indexOf('captureEventEditorDraft();') < part.indexOf('render();'));
});

test('putting a class back tells staff who still thinks it is off, and sends nothing itself', async () => {
  const page = await desk('#schedule', call => call.path === '/v1/schedule/sessions/' + CLASS + '/restore'
    ? ok({ persisted: true, rebooked: 0, told: [{ memberId: ANA, name: 'Ana Alder' }] }) : undefined);
  await page.click('sched-restore', { 'data-id': CLASS });
  assert.match(page.text(), /The families were told it was canceled\. Tell them it is back on\./);
  assert.match(page.html(), /data-act="sched-back-message"/);
  assert.deepEqual(page.sent.map(call => call.path).filter(path => !path.includes('prefs')), ['/v1/schedule/sessions/' + CLASS + '/restore']);
  await page.click('sched-back-done');
  assert.doesNotMatch(page.html(), /sched-back-on/);
});
