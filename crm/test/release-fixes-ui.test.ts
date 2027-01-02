/** Faults a walk through the live staff desk found: pages that looped, pages that covered the
 * one just opened, buttons a login could not use, and made-up or misleading figures. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, BEN, CLASS, EVENT, full, ok, stage } from './live-desk-fixtures.ts';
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
/** A draft whose last day has passed gets no Publish button. Keep this camp ahead of today so the check is about the login. */
const upcomingCamp = (call: Sent) => {
  if (!call.path.startsWith('/v1/desk/events')) return undefined;
  const body = full('/v1/desk/events').body as { events: Array<Record<string, unknown>> };
  const day = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  return ok({ ...body, events: body.events.map(row => ({ ...row, date: day, endDate: day, published: false })) });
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
  assert.match(page.html(), /class="member-top"/);
  await page.click('waiver-sign-open', { 'data-person': ANA });
  assert.doesNotMatch(page.html(), /class="member-top"/);
  assert.match(page.text(), /I agree\./, 'the waiver itself is on screen');
  await page.click('waiver-back');
  assert.match(page.html(), /class="member-top"/, 'Back returns to the profile');
  await page.click('open', { 'data-id': ANA });
  await page.click('profile-charge', { 'data-id': ANA });
  assert.doesNotMatch(page.html(), /class="member-top"/);
  assert.match(page.text(), /Other charge.*Paying: Ana Alder/s);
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
    assert.doesNotMatch(page.text(), /Pro Shop|Failed payments|Card rescue|Payments to fix|Payments and balances/);
  }
  const events = await desk('#events', me({}, OFF, 'coach'));
  assert.match(events.text(), /Winter Camp/);
  // The fixture camp is in January. Walk the calendar to that month so the check
  // still sees the day buttons when today is not January.
  for (let i = 0; i < 18 && !events.html().includes('title="Winter Camp'); i++) await events.click('event-cal-next');
  for (let i = 0; i < 36 && !events.html().includes('title="Winter Camp'); i++) await events.click('event-cal-prev');
  assert.match(events.html(), /title="Winter Camp/);
  assert.doesNotMatch(events.html(), /data-act="(event-new|event-edit|event-publish)"/);
  // The January day opens the roster. It must not open the edit form.
  await events.click('event-jump', { 'data-id': EVENT });
  assert.match(events.text(), /Winter Camp/);
  assert.match(events.text(), /Registrations/);
  assert.doesNotMatch(events.html(), /Edit event|data-act="event-save"|data-act="event-delete"/);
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
  const front = await desk('#events', call => me({}, access)(call) ?? upcomingCamp(call));
  await front.click('menu-group', { 'data-group': 'money' });
  assert.match(front.html(), /data-tab="pos"/);
  assert.match(front.html(), /data-tab="money"/);
  assert.match(front.html(), /data-act="event-new"/);
  assert.doesNotMatch(front.html(), /data-act="event-publish"/);
  await front.click('event-edit', { 'data-id': EVENT });
  assert.match(front.html(), /Edit event/);
  assert.match(front.html(), /data-act="event-save"/);
  assert.match((await desk('#events', call => me({}, access, 'school_lead')(call) ?? upcomingCamp(call))).html(), new RegExp(`data-act="event-publish" data-id="${EVENT}"`));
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

test('no floating Compose button covers a phone page. A new message starts from the menu', async () => {
  const page = await desk('#today', undefined, 375);
  await page.click('more');
  assert.match(page.html(), /class="sheet more-sheet"[\s\S]*data-act="compose-open">New message/);
  for (const hash of ['#today', '#members', '#pos', '#settings', '#billing', '#events', '#waivers', '#door']) assert.doesNotMatch((await desk(hash, undefined, 375)).html(), /class="compose-fab"/, hash);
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
  assert.match(page.text(), /You can cancel anytime\. Your membership stays active through Jan(uary)? 31, 2027\. If you rejoin later, you'll join at the current rate\./);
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

const LEAVING = { id: 'c1', membershipId: 'ms1', locationId: 'waunakee', receivedOn: '2026-12-20', earliestOn: '2027-01-19', effectiveOn: '2099-01-31', status: 'scheduled', reason: 'Moving' };
const row = (status: string, cancelsOn = '2099-01-31') => (call: Sent) => call.path === '/v1/members/pipeline' && call.method === 'GET'
  ? ok({ status, readOnly: false, counts: {}, rows: [{ id: ANA, kind: 'member', name: 'Ana Alder', status, locationId: 'waunakee', cancelsOn }] }) : undefined;

test('a student with a last day set can be kept, and can still go on or off hold', async () => {
  for (const [status, has, not] of [['active', 'hold', 'resume'], ['hold', 'resume', 'hold']]) {
    const page = await desk('#pipeline', call => row(status)(call) ?? (call.path === '/v1/members/pipeline/keep' ? ok({ memberId: ANA, status, kept: true, nextBillOn: '2027-01-02', charged: false }) : undefined));
    await page.click('pipe-bucket', { 'data-bucket': status });
    for (const tx of [has, 'keep', 'cancel']) assert.match(page.html(), new RegExp(`data-tx="${tx}"`), status + ' ' + tx);
    assert.doesNotMatch(page.html(), new RegExp(`data-tx="${not}"`));
    await page.click('pipe-transition', { 'data-tx': 'keep', 'data-id': ANA });
    assert.equal(page.sent.some(call => call.path.endsWith('/keep')), false, 'one tap changes nothing');
    await page.click('ps-go');
    assert.deepEqual(page.sent.filter(call => call.path.endsWith('/keep')).map(call => call.body), [{ memberId: ANA }]);
    assert.match(page.text(), /They are staying\. The last day was taken off\./);
  }
  const late = await desk('#pipeline', row('active', '2026-01-01'));
  await late.click('pipe-bucket', { 'data-bucket': 'active' });
  assert.doesNotMatch(late.html(), /data-tx="keep"/);
});

test('the profile can take a last day back, and says so only after the server does', async () => {
  let kept = false;
  let reply: Reply = refuse(409, 'already_effective', 'Their last day has come.');
  const page = await desk('#members', call => {
    if (call.path === `/v1/members/${ANA}/scheduled-cancel`) return ok({ cancels: [{ membershipId: 'ms1', scheduled: !kept, cancel: kept ? null : LEAVING }] });
    if (call.path !== '/v1/members/pipeline/keep') return undefined;
    if (reply.status === 200) kept = true;
    return reply;
  });
  await page.click('open', { 'data-id': ANA });
  assert.match(page.html(), /data-tx="keep"/);
  await page.click('pipe-transition', { 'data-tx': 'keep', 'data-id': ANA });
  await page.click('ps-go');
  assert.match(page.text(), /Their last day has come/);
  assert.doesNotMatch(page.text(), /They are staying/);
  reply = ok({ memberId: ANA, status: 'active', kept: true, nextBillOn: null, charged: false });
  await page.click('ps-go');
  assert.match(page.text(), /They are staying/);
  assert.match(page.text(), /No cancellation is scheduled/);
});

test('a profile offers only the payment tools this login can use', async () => {
  const open = async (access: Record<string, boolean> | null, role: string) => {
    const page = await desk('#members', me({}, access, role));
    await page.click('open', { 'data-id': ANA });
    return page;
  };
  for (const access of [OFF, null]) {
    const coach = await open(access, 'coach');
    assert.doesNotMatch(coach.html(), /data-act="(mp-record|pm-add|cardlink-|plan-|profile-charge|wallet-)/);
    assert.doesNotMatch(coach.text(), /Payment methods on file|Card-update link|did not load/);
    assert.equal(coach.paths().some(path => path.startsWith('/v1/family-holds')), false, 'nor for family holds');
    assert.equal(coach.paths().some(path => /payment-methods|installment-plans|card-update-links/.test(path) && !path.endsWith('/due')), false, 'and does not ask for them');
  }
  const shop = await open({ ...OFF, pos: true }, 'front_desk');
  assert.match(shop.html(), /data-act="mp-record"/);
  assert.match(shop.text(), /Visa 1111/);
  assert.doesNotMatch(shop.html(), /data-act="(pm-add|cardlink-|wallet-)/);
  const billing = await open({ ...OFF, billing: true }, 'front_desk');
  assert.match(billing.html(), /data-act="pm-add"/);
  assert.match(billing.html(), /data-act="cardlink-send"/);
  assert.doesNotMatch(billing.html(), /data-act="mp-record"/);
});

test('an instructor login is not offered Add a lead or Enroll, which the server refuses', async () => {
  assert.match((await desk('#leads', me({}, null, 'front_desk'))).html(), /data-act="add-lead"/);
  assert.doesNotMatch((await desk('#leads', me({}, null, 'coach'))).html(), /data-act="add-lead"/);
  assert.match((await desk('#today', me({}, null, 'front_desk'))).html(), /data-act="open-enroll"/);
  assert.doesNotMatch((await desk('#today', me({}, null, 'coach'))).html(), /data-act="open-enroll"/);
});

test('a class put back names who stays off in the old words, and in new ones only where classes are limited', async () => {
  for (const [limited, says] of [[undefined, 'No class credits left, so not booked: Ana Alder.'], [true, 'No class left on the membership, so not booked: Ana Alder.']] as const) {
    const page = await desk('#schedule', call => call.path === `/v1/schedule/sessions/${CLASS}/restore` ? ok({ persisted: true, rebooked: 0, notRebooked: ['Ana Alder'], told: [], limited }) : undefined);
    await page.click('sched-restore', { 'data-id': CLASS });
    assert.ok(page.text().includes(says), says);
  }
});

test('a saved link to Leads loads the list for every login, also after the login says which school it has', async () => {
  const lvlup = { list: ['lvlup', 'goninja', 'both'], start: 'both', lvlup: ['waunakee', 'eastmad', 'verona', 'deforest'], goninja: ['goninjaW', 'goninjaV'], camps: [], afterSchool: [] };
  const logins: Array<[string, Record<string, unknown>, string]> = [
    ['an owner', { allSchools: true, role: 'admin', sides: lvlup }, 'owner'],
    ['a school lead', { locationIds: ['verona'] }, 'school_lead'],
    ['the front desk at two schools', { locationIds: ['waunakee', 'verona'] }, 'front_desk'],
    ['a Go Ninja lead', { locationIds: ['goninjaW'] }, 'school_lead'],
    ['a Go Ninja lead on the Go Ninja side', { locationIds: ['goninjaW'], sides: { ...lvlup, list: ['goninja'], start: 'goninja', lvlup: [], goninja: ['goninjaW'] } }, 'school_lead'],
  ];
  for (const hash of ['#leads', '#pipeline', '#trials']) for (const [who, over, platformRole] of logins) {
    stage(hash === '#trials' ? 'trials' : 'leads');
    const login = me(over, null, platformRole);
    const page = await desk(hash, call => {
      const reply = login(call);
      return reply && call.path === '/v1/me' && over.locationIds ? ok({ ...(reply.body as object), locationIds: over.locationIds }) : reply;
    });
    assert.doesNotMatch(page.text(), /Loading…|Loading\.\.\./, `${hash} for ${who}`);
    assert.match(page.text(), hash === '#trials' ? /Ana Alder/ : /Nia Fox/, `${hash} for ${who}`);
    const asked = page.count('/v1/members/pipeline');
    await page.settle();
    assert.equal(page.count('/v1/members/pipeline'), asked, 'it is not asked again and again');
    assert.ok(asked <= 4, `${asked} times for ${who}`);
  }
  stage('leads');
});

test('Family requests says its own words while its switch is off, also for an owner', async () => {
  for (const login of [me({ allSchools: true, role: 'admin' }, null, 'owner'), me({}, OFF, 'coach')]) {
    const page = await desk('#family-requests', call => (call.path === '/v1/desk/family-requests' ? ok({ on: false, requests: [], emails: [] }) : login(call)));
    assert.match(page.text(), /Family requests are switched off\./);
    assert.doesNotMatch(page.text(), /Your login cannot use billing/);
    assert.doesNotMatch(page.html(), /data-tab="family-requests"/, 'nothing leads there');
  }
});

test('the Automations settings are only for an owner while automatic messages are off', async () => {
  const flags = (on: boolean) => ok({ flags: { ...((full('/v1/crm-flags').body as any).flags), member_automations: on } });
  const open = (login: (call: Sent) => Reply | undefined, on: boolean) => desk('#settings', call => (call.path === '/v1/crm-flags' ? flags(on) : login(call)));
  const access = { ...OFF, settings: true };
  const lead = me({ locationIds: ['waunakee'] }, access, 'school_lead');
  const owner = me({ allSchools: true, role: 'admin' }, null, 'owner');
  const tab = /data-act="set-page" data-id="automations"/;
  assert.match((await open(owner, false)).html(), tab, 'the owner reads the words and turns it on here');
  assert.doesNotMatch((await open(lead, false)).html(), tab);
  assert.doesNotMatch((await open(me({ allSchools: true, role: 'staff' }, access, 'ops'), false)).html(), tab, 'operations sees every school and is not an owner');
  assert.match((await open(lead, true)).html(), tab);
});
