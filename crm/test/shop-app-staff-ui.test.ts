/**
 * Pro Shop orders from the members app, on two staff pages: the switch on Settings, Payments, and
 * the row on Today. A stubbed API and invented people. Nothing reaches the network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

/* ---- Settings ---- */

const HELP = 'Families at this school can order gear in the members app, pay with their default saved card, and pick it up here. Sales tax is added. There is no card fee. Off: the app shows the list only, as today. Turn it on, place one small order as a family, and refund it before you tell families.';
const paymentsOf = (over: Record<string, unknown> = {}, ownerOnly: string[] = []) => ({
  values: { shopTaxMilli: 5500, passFee: true, cardBps: 290, cardFixedCents: 0, bankBps: 80, bankFixedCents: 0, eventPayments: false, deskNewCard: false, ...over },
  saved: true, version: 'p1', limits: {}, ownerOnly, example: { tuitionCents: 10000, cardFeeCents: 290, bankFeeCents: 80 },
});
const settingsOf = (school: string, payments: unknown) => ({
  locationId: school,
  sections: {
    info: { values: { name: 'Sample School' }, saved: true, version: 'i1' },
    booking: { values: { limitFutureBooking: false, daysInAdvance: 14, bookingCutoffMinutes: 120, allowBookAfterStart: false, allowMemberCancel: true, cancelNoticeMinutes: 1440, requireCardOnFile: true, blockWhenOverdue: true, familiesSeeWhoBooked: true }, saved: true, version: 'b1' },
    payments,
    memberships: { values: { cancelNoticeDays: 30, holdMaxDays: null, holdsPerYear: null }, saved: false, version: 'm1' },
    checkin: { values: { minutesBefore: 30, minutesAfter: 15, distanceM: 150 }, saved: false, version: 'c1', distanceWorks: false },
    messages: { values: { reviewLink: null }, saved: false, version: 'g1', emailFrom: 'hello@example.test', replyTo: null },
  },
  status: { charging: true, monthlyBilling: 'off', receiptsSending: true, connections: [{ id: 'cards', name: 'Card payments', connected: true }] },
  plans: [], can: { money: true, owner: true },
});

function settings(payments: unknown, opts: { write?: (body: any) => Reply; school?: string; saved?: Record<string, string> } = {}) {
  const school = opts.school || 'waunakee';
  const sent: Array<{ path: string; body: any }> = [];
  let home = school;
  const desk = bootDesk('#settings', (path, body) => {
    if (path === '/v1/staff/me') return ok({ allSchools: true, role: 'admin', email: 'owner@example.test' });
    if (path === '/v1/me/prefs') { home = body?.home_school || home; return ok({ home_school: home }); }
    if (body && path.startsWith('/v1/settings/')) { sent.push({ path, body }); return opts.write ? opts.write(body) : ok({}); }
    if (path === '/v1/settings/' + school) return ok(settingsOf(school, payments));
    return ok({});
  }, 0, '', opts.saved || {});
  const open = async () => { await desk.settle(); desk.click('set-page', { 'data-id': 'payments' }); await desk.settle(); };
  const flip = (on: boolean) => desk.type('set-field', { 'data-form': 'payments', 'data-key': 'appShopOrders' }, on);
  const save = async () => { desk.click('set-save', { 'data-form': 'payments' }); await desk.settle(); };
  return { ...desk, sent, open, flip, save };
}

test('an owner sees the switch under Members app, off to start, and one Save sends only that', async () => {
  const desk = settings(paymentsOf({ appShopOrders: false }), { write: body => ok({ section: { ...paymentsOf({ ...body.changes }), version: 'p2' } }) });
  await desk.open();
  const said = words(desk.html());
  assert.match(said, /Members app Families order Pro Shop gear in the app/);
  assert.ok(said.includes(HELP), 'the help says what it does, and to try one small order first');
  assert.match(desk.html(), /id="set-payments-appShopOrders" data-act="set-field" data-form="payments" data-key="appShopOrders">/, 'not ticked, and not locked');
  assert.doesNotMatch(desk.html(), /Only an owner can change/);
  assert.ok(said.indexOf('Take a new card at the register') < said.indexOf('Families order Pro Shop gear in the app'), 'after the register switch');
  desk.flip(true);
  await desk.save();
  assert.deepEqual(desk.sent, [{ path: '/v1/settings/waunakee/payments', body: { version: 'p1', changes: { appShopOrders: true } } }]);
  assert.match(desk.html(), /id="set-payments-appShopOrders" checked/);
  assert.match(desk.html(), /Payments saved\./);
});

test('a refusal is shown in the server’s own words, and the page never says saved', async () => {
  const refused: Reply = { status: 409, body: { error: { code: 'no_sales_tax', message: 'Sales tax is 0% at this school, so this was not turned on. Set the sales tax first.' } } };
  const desk = settings(paymentsOf({ appShopOrders: false, shopTaxMilli: 0 }), { write: () => refused });
  await desk.open();
  desk.flip(true);
  await desk.save();
  assert.match(desk.html(), /role="alert">Sales tax is 0% at this school, so this was not turned on\. Set the sales tax first\.</);
  assert.doesNotMatch(desk.html(), /Payments saved/);
  assert.equal(desk.sent.length, 1, 'it is not sent again by itself');
});

test('somebody who is not an owner sees it locked, with who can change it', async () => {
  const locked = ['passFee', 'cardBps', 'cardFixedCents', 'bankBps', 'bankFixedCents', 'shopTaxMilli', 'eventPayments', 'deskNewCard', 'appShopOrders'];
  const desk = settings(paymentsOf({ appShopOrders: true }, locked));
  await desk.open();
  assert.match(desk.html(), /id="set-payments-appShopOrders" checked data-act="set-field" data-form="payments" data-key="appShopOrders" disabled>/);
  assert.match(words(desk.html()), /Only an owner can change sales tax, fees, online event payments, new cards at the register, and ordering in the app\./);
});

test('a CRM from before this shows the switch off', async () => {
  const desk = settings(paymentsOf());
  await desk.open();
  assert.match(desk.html(), /data-key="appShopOrders"/);
  assert.doesNotMatch(desk.html(), /id="set-payments-appShopOrders" checked/);
});

test('Go Ninja: one sentence, and no switch to try', async () => {
  const desk = settings(paymentsOf({ appShopOrders: false }), { school: 'goninjaW', saved: { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) } });
  await desk.open();
  const said = words(desk.html());
  assert.match(said, /Members app Go Ninja ordering in the app is not ready yet\. This stays off\./);
  assert.doesNotMatch(desk.html(), /data-key="appShopOrders"/);
  assert.doesNotMatch(said, /Families at this school can order gear/);
  assert.match(desk.html(), /data-key="deskNewCard"/, 'the other payment settings are still there');
});

/* ---- Today ---- */

function today(over: Record<string, unknown>, me: Record<string, unknown> = {}) {
  return bootDesk('#today', (path) => {
    if (path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false, canFinance: false, ...me });
    if (path === '/v1/me') return ok({ role: 'staff', platformRole: 'front_desk', email: 'kim@example.test', locationIds: ['waunakee'], ...me });
    if (path === '/v1/me/prefs') return ok({ home_school: 'waunakee' });
    if (path === '/v1/desk/today') return ok({ enabled: true, source: 'crm', live: true, sample: false, headcount: 2, classesToday: 0, attendanceToday: 0, leads: 0, recentCheckins: [], schools: [], months: [], charges: false, ...over });
    if (path === '/v1/schedule/sessions') return ok({ sessions: [] });
    if (path === '/v1/retention-radar') return ok({ rows: [], summary: { urgent: 0, away: 0, noClass: 0, bySchool: [] } });
    return ok({});
  });
}
const needs = (html: string) => { const at = html.indexOf('aria-label="What needs you"'); return at < 0 ? '' : html.slice(at, html.indexOf('</section>', at)); };
const ROW = /<button type="button" class="rowbtn need-row" data-act="cmd-go" data-kind="page" data-tab="pos" data-hash="#fulfillment" data-pos="fulfillment"><span><strong>([^<]*)<\/strong><span class="meta">([^<]*)<\/span>/;

test('Today says how many app orders wait to be set aside, and where to go', async () => {
  const page = today({ appOrdersToSetAside: 3 });
  await page.settle();
  assert.deepEqual(ROW.exec(needs(page.html()))?.slice(1), ['3 app orders to set aside', 'Open Pro Shop, Orders']);
  assert.doesNotMatch(needs(page.html()), /Nothing is waiting/);
  const one = today({ appOrdersToSetAside: 1 });
  await one.settle();
  assert.deepEqual(ROW.exec(needs(one.html()))?.slice(1), ['1 app order to set aside', 'Open Pro Shop, Orders']);
  // The row is a button to Pro Shop, Orders.
  one.click('cmd-go', { 'data-kind': 'page', 'data-tab': 'pos', 'data-hash': '#fulfillment', 'data-pos': 'fulfillment' });
  await one.settle();
  assert.equal(one.where(), '#fulfillment');
});

test('with none, or from a CRM that does not count them, Today is the page from before', async () => {
  for (const over of [{}, { appOrdersToSetAside: 0 }, { appOrdersToSetAside: null }, { appOrdersToSetAside: 'many' }]) {
    const page = today(over);
    await page.settle();
    const said = needs(page.html());
    assert.ok(said, 'the part is drawn');
    assert.doesNotMatch(said, /app order|Pro Shop/, JSON.stringify(over));
    assert.match(said, /Nothing needs you right now\./, JSON.stringify(over));
  }
});

test('a login that cannot open the Pro Shop gets no row', async () => {
  const access = { revenue: false, billing: false, payroll: false, reports: false, pos: false, events: false, messaging: false, settings: false };
  const page = today({ appOrdersToSetAside: 2 }, { access });
  await page.settle();
  assert.doesNotMatch(needs(page.html()), /app order/);
  const can = today({ appOrdersToSetAside: 2 }, { access: { ...access, pos: true } });
  await can.settle();
  assert.match(needs(can.html()), /2 app orders to set aside/);
});
