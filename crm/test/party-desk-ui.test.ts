/** The party board, booking for a caller, one party, moving, canceling, and the website switch, against pretend answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const code = readFileSync(fileURLToPath(new URL('../ui/party-desk.js', import.meta.url)), 'utf8');
const qrCode = readFileSync(fileURLToPath(new URL('../ui/qr-code.js', import.meta.url)), 'utf8');
const ok = (body: unknown, status = 200): Reply => ({ status, body });
const no = (status: number, name: string, message = 'Words from the server.', more = {}): Reply => ({ status, body: { error: { code: name, message }, ...more } });
const LOST: Reply = { status: 0, body: null };
const CARD_NUMBER = '4111' + '1111'.repeat(3);
const CARD_TYPED = '4111' + ' 1111'.repeat(3);
/** A link that would call or text from the person's own phone. */
const PHONE_LINK = new RegExp('href="(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):');

const NOW = new Date('2027-01-05T18:00:00Z').getTime();
class FakeDate extends Date {
  constructor(...args: any[]) { if (args.length) super(...args as [any]); else super(NOW); }
  static now() { return NOW; }
}

const ALL = { times: true, book: true, takeCard: true, outside: true, move: true, cancel: true, settings: true };
const LEAD = { ...ALL, outside: false };
const FRONT = { times: false, book: true, takeCard: true, outside: false, move: false, cancel: false, settings: false };
const COACH = { times: false, book: false, takeCard: false, outside: false, move: false, cancel: false, settings: false };
const EMPTY = { paidWithoutTime: [], beingChecked: [], needsCheck: [], refundsOwed: [] };
const at = (slotId: string, date: string, time: string, state: string, more = {}) => ({ slotId, date, time, end: '14:45', state, reason: null, note: null, party: null, ...more });
const RILEY = { id: 'p1', childName: 'Riley <b>Sample</b>', childAge: '7', hostName: 'Jordan Sample', hostPhone: '6085550123', hostEmail: 'jordan@example.test', children: 12, maxChildren: 25, paid: 'card', needsCheck: false, needsCheckReason: null, waiversSigned: 1, waiversMissing: 2 };
const TIMES = [
  at('past', '2027-01-02', '13:00', 'open'), at('open1', '2027-01-09', '13:00', 'open'), at('booked1', '2027-01-16', '13:00', 'booked', { party: RILEY }),
  at('check1', '2027-01-23', '13:00', 'checking'), at('shut1', '2027-01-30', '13:00', 'closed', { reason: 'staff', note: 'Snow day, closed by Sam' }), at('open2', '2027-01-30', '16:00', 'open'),
];
const board = (more: any = {}) => ({ locationId: 'goninjaW', school: 'Waunakee', bookingOn: false, today: '2027-01-05', may: ALL, times: TIMES, attention: EMPTY, ...more });
const PARTY = {
  id: 'p1', version: 'v1', status: 'booked', locationId: 'goninjaW', school: 'Waunakee', slotId: 'booked1', date: '2027-01-16', time: '13:00', end: '14:45', hostName: 'Jordan Sample', hostEmail: 'jordan@example.test',
  hostPhone: '6085550123', child: { first: 'Riley', last: 'Sample', age: 7 }, secondChild: null, allergies: 'Peanuts', notes: 'Bring <i>cake</i>', childrenExpected: 14, counted: 22, spotsLeft: 3, extraChildren: 2,
  extraDueAtPartyCents: 1000, paid: 'card', payment: { invoiceNumber: 'pty123', totalCents: 30767, methodLabel: 'Visa ending 1111', paidOn: '2026-12-28', paymentRef: 'ref-1' }, outsideNote: null,
  guestLink: 'https://goninja.net/party?g=abc', hostLink: 'https://goninja.net/party?h=def', needsCheck: false, needsCheckReason: null,
  guests: [{ id: 'g1', first: 'Avery', last: 'Sample', age: '6', toddler: false, isBirthdayChild: false, parentName: 'Casey Sample', parentEmail: 'casey@example.test', parentPhone: '6085550124', allergyNote: 'Dairy', deskNote: 'Has an EpiPen', waiver: 'signed', waiverSigner: 'Casey Sample', waiverSignedAt: null, status: 'rsvp' }],
  birthdayWaiver: 'needed', cancelPreview: { daysAhead: 11, paidCents: 30767, feeCents: 10000, refundCents: 20767, text: 'The party is 11 days away. $100.00 is kept and $207.67 goes back.' },
  history: [{ at: '2026-12-28T18:00:00Z', by: 'sam@example.test', text: 'Booked.' }], may: ALL,
};
const QUOTE = { slotId: 'open1', locationId: 'goninjaW', date: '2027-01-09', time: '13:00', end: '14:45', partyCents: 29900, lateFeeCents: 5000, taxCents: 0, cardFeeCents: 1012, totalCents: 35912 };
const SETTINGS = { locationId: 'goninjaW', bookingOn: false, minDaysOnline: 14, lateFeeCents: 5000, cancelFeeCents: 10000, fullRefundDays: 21, priceCents: 29900, cardFee: { percentBps: 290, fixedCents: 0, passThrough: true }, waiverVersion: null, waiverText: null, openTimes: 41, canTurnOn: true, whyNot: null };
const PAY = { ready: true, environment: 'live', apiLoginId: 'login-w', clientKey: 'client-w' };

type Answers = Record<string, Reply | ((body: any, query: URLSearchParams) => Reply | Promise<Reply>)>;
type Call = { method: string; path: string; body: any; query: URLSearchParams };

/** The page with staff.js around it left out. `answers` are "METHOD path", with the last word read as a prefix. */
function mount(answers: Answers = {}, over: any = {}, saved: Record<string, string> = {}) {
  const calls: Call[] = [];
  const toasts: string[] = [];
  const fields: Record<string, any> = {};
  const timers: Array<() => void> = [];
  const tokens: any[] = [];
  const copied: string[] = [];
  const opened: any[] = [];
  const logs: string[] = [];
  const store: Record<string, string> = saved;
  const root: any = {
    crypto: globalThis.crypto, scrollTo() {}, setTimeout: (fn: () => void) => { timers.push(fn); return 1; },
    navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
    sessionStorage: { getItem: (key: string) => store[key] ?? null, setItem: (key: string, value: string) => { store[key] = value; }, removeItem: (key: string) => { delete store[key]; } },
    CrmTransactions: { openRefund: async (_ctx: unknown, about: unknown) => { opened.push(about); return over.refundProblem || ''; } },
  };
  const log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  const document: any = { getElementById: (id: string) => fields[id] || null, activeElement: null };
  vm.runInNewContext(code, { globalThis: root, document, Date: FakeDate, Intl, Uint8Array, console: { log, warn: log, error: log } });
  const all: Answers = { 'GET /v1/parties/board': ok(board()), 'GET /v1/parties/bookings/p1': ok(PARTY), 'GET /v1/parties/settings/goninjaW': ok(SETTINGS), 'GET /v1/parties/pay-config': ok(PAY), 'POST /v1/parties/quote': ok(QUOTE), ...answers };
  const ctx: any = {
    live: true, known: true, allowed: null, shown: true, inView: () => true, can: () => true, token: () => 'token-1', render() {}, toast: (_kind: string, text: string) => { toasts.push(text); },
    school: (id: string) => ({ name: id === 'goninjaW' ? 'Go Ninja Waunakee' : 'Go Ninja Verona' }), schoolId: () => 'waunakee',
    esc: (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), money: (cents: number) => '$' + (cents / 100).toFixed(2),
    loadAccept: async (environment: string) => ({ dispatchData: (data: any, done: (out: any) => void) => { tokens.push({ environment, ...data }); done(over.accept || { messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'D', dataValue: 'V' } }); } }),
    api: async (url: string, options: any = {}) => {
      const [path, query] = url.split('?');
      const call = { method: options.method || 'GET', path, body: options.body, query: new URLSearchParams(query) };
      calls.push(call);
      const answer = all[`${call.method} ${path}`];
      const reply = await (typeof answer === 'function' ? answer(call.body, call.query) : answer || no(404, 'not_found'));
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, body: reply.body, offline: reply.status === 0 };
    },
    ...over.ctx,
  };
  const desk = root.CrmPartyDesk;
  const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const html = () => desk.page(ctx) + desk.dialog(ctx);
  const page = {
    desk, ctx, root, document, calls, toasts, fields, timers, tokens, copied, opened, store, logs, html, settle, answers: all,
    show: async () => { html(); await settle(); html(); await settle(); return html(); },
    press: async (act: string, attrs: Record<string, string> = {}) => { desk.handle(act, { getAttribute: (key: string) => attrs[key] ?? null }, ctx); await settle(); html(); await settle(); return html(); },
    type: (id: string, value: string | boolean) => { desk.onInput(typeof value === 'boolean' ? { id, checked: value } : { id, value }, ctx); },
    tick: async () => { for (const fn of timers.splice(0)) fn(); await settle(); return html(); },
    sent: (method: string, path: string) => calls.filter(call => call.method === method && call.path === path),
  };
  return page;
}
type Page = ReturnType<typeof mount>;

const typeForm = (page: Page) => {
  for (const [id, value] of Object.entries({ hostName: 'Jordan Sample', hostPhone: '608-555-0123', hostEmail: 'jordan@example.test', childFirst: 'Riley', childLast: 'Sample', childAge: '7', children: '14', allergies: 'Peanuts' })) page.type('pd-b-' + id, value);
};
const typeCard = (page: Page) => {
  for (const [id, value] of Object.entries({ 'pd-pan': CARD_TYPED, 'pd-exp': '12/29', 'pd-cvv': '123', 'pd-zip': '53597' })) { page.fields[id] = { value, focus() {} }; page.type(id, value); }
};
const openForm = async (answers: Answers = {}, over: any = {}) => {
  const page = mount(answers, over);
  await page.show();
  await page.press('pd-time', { 'data-id': 'open1' });
  await page.press('pd-book');
  await page.settle();
  typeForm(page);
  typeCard(page);
  return page;
};
const PAID = ok({ status: 'paid', bookingId: 'p1', confirmation: { invoiceNumber: 'pty123' } });
const sale = (page: Page) => page.sent('POST', '/v1/parties/bookings');

/* ---- The board ---- */

test('the board shows every time in words, and starts on the location in the school picker', async () => {
  const page = mount({}, { ctx: { schoolId: () => 'goninjaV' } });
  const html = await page.show();
  assert.equal(page.sent('GET', '/v1/parties/board')[0].query.get('locationId'), 'goninjaV');
  assert.deepEqual([page.calls[0].query.get('from'), page.calls[0].query.get('to')], ['2027-01-01', '2027-01-31']);
  assert.match(html, /Riley &lt;b>Sample&lt;\/b>, 7/);
  for (const word of ['Open', 'Payment being checked', 'Closed', 'Snow day, closed by Sam', '12 of 25 children', 'Not booked', '1:00 PM']) assert.ok(html.includes(word), word);
  assert.doesNotMatch(html, /Needs a look/);
  await page.press('pd-month', { 'data-n': '1' });
  assert.equal(page.sent('GET', '/v1/parties/board').at(-1)!.query.get('from'), '2027-02-01');
  await page.press('pd-loc', { 'data-id': 'goninjaW' });
  assert.equal(page.sent('GET', '/v1/parties/board').at(-1)!.query.get('locationId'), 'goninjaW');
});

test('a login with one location sees no tabs, and one without Go Ninja sees no parties at all', async () => {
  const one = mount({}, { ctx: { allowed: ['waunakee', 'goninjaV'] } });
  assert.doesNotMatch(await one.show(), /data-act="pd-loc"/);
  assert.equal(one.calls[0].query.get('locationId'), 'goninjaV');
  const none = mount({}, { ctx: { allowed: ['waunakee', 'verona'] } });
  assert.match(await none.show(), /no Go Ninja location/);
  assert.equal(none.desk.mine(none.ctx), false);
  assert.equal(none.desk.card(none.ctx), '');
  assert.deepEqual(none.calls, []);
});

test('signed out, loading, failed, old API, and an empty month each say what they are', async () => {
  assert.match(mount({}, { ctx: { token: () => '' } }).html(), /Sign in to see the parties/);
  assert.match(mount().html(), /Loading party times/);
  let answer: Reply = LOST;
  const failed = mount({ 'GET /v1/parties/board': () => answer });
  const bad = await failed.show();
  assert.match(bad, /The party board did not load/);
  assert.match(bad, /Try again/);
  assert.doesNotMatch(bad, /No part(y|ies)/);
  answer = ok(board());
  assert.match(await failed.press('pd-retry'), /Riley/);
  for (const status of [404, 410]) {
    const old = mount({ 'GET /v1/parties/board': no(status, 'moved') });
    assert.match(await old.show(), /The party board is not ready yet\./);
    old.desk.card(old.ctx);
    await old.settle();
    assert.equal(old.desk.card(old.ctx), '');
  }
  assert.match(await mount({ 'GET /v1/parties/board': ok({}) }).show(), /not ready yet/);
  assert.match(await mount({ 'GET /v1/parties/board': no(401, 'signed_out') }).show(), /You are signed out/);
  assert.match(await mount({ 'GET /v1/parties/board': ok(board({ times: [] })) }).show(), /No party times in January 2027/);
});

test('Needs a look lists what waits, and each row leads somewhere', async () => {
  const attention = {
    paidWithoutTime: [{ orderId: 'o1', childName: 'Quinn Sample', hostName: 'Alex Sample', hostPhone: '6085550125', hostEmail: 'alex@example.test', invoiceNumber: 'pty9', totalCents: 30767, paidOn: '2027-01-04', wanted: { date: '2027-01-09', time: '13:00' } }],
    beingChecked: [{ orderId: 'o2', date: '2027-01-23', time: '13:00', hostName: 'Drew Sample', invoiceNumber: 'pty8', since: '2027-01-05T15:00:00Z' }],
    needsCheck: [{ id: 'p1', date: '2027-01-16', time: '13:00', childName: 'Riley', reason: 'GymDesk has no age.' }], refundsOwed: [{ id: 'p1', childName: 'Riley', date: '2027-01-16', paymentRef: 'ref-1', refundCents: 20767, canRefund: true }],
  };
  const page = mount({ 'GET /v1/parties/board': ok(board({ attention })), 'POST /v1/parties/orders/o1/time': ok(PARTY) });
  const html = await page.show();
  for (const word of ['Paid, but without a party time: Quinn Sample', 'Phone: (608) 555-0125', 'Do not charge again', 'data-tab="money"', 'GymDesk has no age.', 'Still to give back: $207.67']) assert.ok(html.includes(word), word);
  page.desk.card(page.ctx);
  await page.settle();
  // Two locations with the same pretend answer.
  assert.match(page.desk.card(page.ctx), /8 things need a look/);
  assert.match(page.desk.card(page.ctx), /2 parties booked in the next 60 days/);
  assert.match(await page.press('pd-give', { 'data-id': 'o1' }), /January 2027/);
  assert.match(await page.press('pd-give-save'), /Choose a time\./);
  page.type('pd-s-slot', 'open2');
  assert.match(await page.press('pd-give-save'), /The party has its time now/);
  assert.deepEqual(page.sent('POST', '/v1/parties/orders/o1/time').map(call => ({ ...call.body })), [{ slotId: 'open2' }]);
});

/* ---- Times ---- */

test('only managers open, close, and add times', async () => {
  for (const may of [FRONT, COACH]) {
    const page = mount({ 'GET /v1/parties/board': ok(board({ may })) });
    const html = await page.show();
    assert.doesNotMatch(html, /Add times|Booking on the website/);
    assert.equal(page.sent('GET', '/v1/parties/settings/goninjaW').length, 0);
    assert.doesNotMatch(html, /data-act="pd-time" data-id="shut1"/);
    if (may === FRONT) assert.doesNotMatch(await page.press('pd-time', { 'data-id': 'open1' }), /Close this time/);
    else assert.doesNotMatch(html, /data-act="pd-time"/);
  }
});

test('a time is closed once however often it is pressed, and opened again', async () => {
  const page = mount({ 'POST /v1/parties/times/open1/close': ok({}), 'POST /v1/parties/times/shut1/open': no(409, 'overlaps', 'That overlaps another time.') });
  await page.show();
  await page.press('pd-time', { 'data-id': 'open1' });
  page.type('pd-s-note', 'Holiday');
  page.desk.handle('pd-time-close', { getAttribute: () => null }, page.ctx);
  const html = await page.press('pd-time-close');
  assert.deepEqual(page.sent('POST', '/v1/parties/times/open1/close').map(call => ({ ...call.body })), [{ note: 'Holiday' }]);
  assert.match(html, /Closed: Sat, Jan 9, 2027/);
  assert.match(await page.press('pd-time', { 'data-id': 'shut1' }), /Snow day, closed by Sam/);
  const before = page.sent('GET', '/v1/parties/board').length;
  assert.match(await page.press('pd-time-open'), /That overlaps another time\./);
  assert.ok(page.sent('GET', '/v1/parties/board').length > before, 'the board is read again');
});

test('a time GymDesk has can be said to be nothing, and stays closed', async () => {
  const held = { slotId: 'gym1', date: '2027-01-30', time: '14:00', end: '15:45', state: 'closed', reason: 'gymdesk', note: 'Held in GymDesk', party: null };
  const page = mount({ 'GET /v1/parties/board': ok(board({ times: [held, TIMES.find(row => row.slotId === 'shut1')] })), 'POST /v1/parties/times/gym1/close': ok({}) });
  await page.show();
  assert.doesNotMatch(await page.press('pd-time', { 'data-id': 'shut1' }), /Nothing is there/);
  await page.press('pd-close');
  assert.match(await page.press('pd-time', { 'data-id': 'gym1' }), /Look in GymDesk first[\s\S]*Nothing is there/);
  await page.press('pd-time-close');
  assert.equal(page.sent('POST', '/v1/parties/times/gym1/close').length, 1);
});

test('adding every week shows what it adds first, and a changed answer asks again', async () => {
  const page = mount({ 'POST /v1/parties/times/weekly': body => ok({ added: 48, nextToClosed: ['2027-02-27'], skipped: body.preview ? [{ date: '2027-02-06', why: 'closed' }, { date: '2027-02-13', why: 'exists' }, { date: '2027-02-20', why: 'exists' }] : [] }), 'POST /v1/parties/times': ok({ slotId: 'n' }, 201) });
  await page.show();
  assert.match(await page.press('pd-add'), /1 hour 45 minutes/);
  await page.press('pd-add-how', { 'data-how': 'week' });
  assert.match(await page.press('pd-add-look'), /Choose a start time/);
  for (const [id, value] of [['weekday', '6'], ['time', '13:00'], ['from', '2027-02-01'], ['to', '2027-12-31']]) page.type('pd-s-' + id, value);
  assert.match(page.html(), /Ends at 2:45 PM/);
  assert.match(await page.press('pd-add-look'), /This adds 48 times\. 3 are skipped because they are closed or already there\./);
  assert.match(page.html(), /Look first: on Feb 27, this time overlaps one that is closed\./);
  page.type('pd-s-time', '15:00');
  assert.doesNotMatch(page.html(), /This adds/);
  await page.press('pd-add-look');
  assert.match(await page.press('pd-add-week'), /48 times added/);
  assert.deepEqual(page.sent('POST', '/v1/parties/times/weekly').map(call => call.body.preview), [true, true, false]);
  assert.equal(page.sent('POST', '/v1/parties/times/weekly')[2].body.weekday, 6);
  await page.press('pd-add');
  page.type('pd-s-date', '2027-03-06');
  page.type('pd-s-time', '10:00');
  assert.match(await page.press('pd-add-once'), /Added: Sat, Mar 6, 2027, 10:00 AM to 11:45 AM/);
});

/* ---- Booking for a caller ---- */

test('a card booking sends a token once, never the card, and opens the party with both links', async () => {
  const page = await openForm({ 'POST /v1/parties/bookings': () => { assert.match(page.store.partyPay, /"key":"\w{16,64}"/, 'the key is saved before it is sent'); return PAID; } });
  assert.match(page.html(), /Booked less than 14 days ahead<\/dt><dd>\$50\.00/);
  page.desk.handle('pd-pay', { getAttribute: () => null }, page.ctx);
  const html = await page.press('pd-pay');
  assert.equal(sale(page).length, 1);
  const { key, ...body } = JSON.parse(JSON.stringify(sale(page)[0].body));
  assert.match(key, /^[A-Za-z0-9_-]{16,64}$/);
  assert.deepEqual(body, {
    slotId: 'open1', host: { name: 'Jordan Sample', email: 'jordan@example.test', phone: '608-555-0123' }, child: { first: 'Riley', last: 'Sample', age: 7 }, secondChild: null, allergies: 'Peanuts', notes: '',
    childrenExpected: 14, pay: 'card', expectedTotalCents: 35912, waiveLateFee: false, opaqueData: { dataDescriptor: 'D', dataValue: 'V' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(page.tokens)), [{ environment: 'live', authData: { clientKey: 'client-w', apiLoginID: 'login-w' }, cardData: { cardNumber: CARD_NUMBER, month: '12', year: '2029', cardCode: '123', zip: '53597' } }]);
  assert.doesNotMatch(JSON.stringify([page.calls, page.store, page.logs, page.toasts]) + html, /4111|53597/);
  assert.match(html, /The party is booked and paid\. Party number pty123/);
  assert.match(html, /Copy guest link/i);
  assert.match(html, /Copy host link/i);
  assert.equal(page.store.partyPay, undefined);
});

test('only Card number, expiry, code, and ZIP stay in the boxes: none is drawn into the page', async () => {
  const page = await openForm();
  assert.doesNotMatch(page.html(), /4111/);
  assert.match(page.html(), /value="Jordan Sample"/);
  const kept = page.desk.keep();
  page.fields['pd-pan'] = { value: '' };
  page.desk.restore(kept);
  assert.equal(page.fields['pd-pan'].value, CARD_TYPED);
});

test('a decline keeps the details, clears the card, and the next press has a new key', async () => {
  let answer: Reply = { status: 402, body: { status: 'declined', error: { code: 'charge_declined', message: 'Your card was not charged. The bank said no.' } } };
  const page = await openForm({ 'POST /v1/parties/bookings': () => answer });
  const kept = page.desk.keep();
  page.ctx.render = () => { page.fields['pd-pan'] = { value: '', focus() {} }; page.desk.restore(kept); };
  const html = await page.press('pd-pay');
  assert.match(html, /The bank said no\./);
  assert.match(html, /value="Jordan Sample"/);
  assert.equal(page.fields['pd-pan'].value, '', 'the declined card is gone');
  assert.equal(page.store.partyPay, undefined);
  page.ctx.render = () => {};
  typeCard(page);
  answer = PAID;
  await page.press('pd-pay');
  assert.notEqual(sale(page)[0].body.key, sale(page)[1].body.key);
});

test('a lost answer is looked up. Only "no such payment", twice, allows another press, with the same key', async () => {
  let post: Reply = LOST;
  const looked: string[] = [];
  const page = await openForm({ 'POST /v1/parties/bookings': () => post });
  page.ctx.api = ((inner) => async (path: string, options: any) => {
    if (path.startsWith('/v1/parties/orders/')) { looked.push(path.split('/').pop()!); return { ok: false, status: 404, body: { error: { code: 'not_found' } } }; }
    return inner(path, options);
  })(page.ctx.api);
  await page.press('pd-pay');
  assert.equal(looked.length, 1);
  assert.match(page.html(), /Working\. Keep this page open/);
  await page.press('pd-pay');
  assert.equal(sale(page).length, 1, 'nobody can press while it is not known');
  assert.match(await page.tick(), /Nothing was charged so far\. Press the button again/);
  assert.equal(looked.length, 2);
  post = PAID;
  await page.press('pd-pay');
  assert.equal(sale(page)[0].body.key, sale(page)[1].body.key);
  assert.deepEqual(looked, [sale(page)[0].body.key, sale(page)[0].body.key]);
});

test('a payment being checked shows no button to charge, and asks again until there is an answer', async () => {
  let order: Reply = ok({ status: 'checking', message: 'x', invoiceNumber: 'pty5' }, 202);
  const page = await openForm({ 'POST /v1/parties/bookings': () => order });
  const html = await page.press('pd-pay');
  assert.match(html, /This payment is being checked\. Do not charge again\. Party number pty5\./);
  assert.doesNotMatch(html, /data-act="pd-pay"|id="pd-pan"/);
  page.answers['GET /v1/parties/orders/' + sale(page)[0].body.key] = () => order;
  assert.match(await page.tick(), /Do not charge again/);
  order = PAID;
  await page.press('pd-look');
  assert.match(page.html(), /The party is booked and paid/);
});

test('a page loaded again during a payment comes back to that payment, not to an empty form', async () => {
  const saved = { partyPay: JSON.stringify({ key: 'k'.repeat(20), locationId: 'goninjaW', slot: { slotId: 'open1', date: '2027-01-09', time: '13:00', end: '14:45' } }) };
  const paid = mount({ ['GET /v1/parties/orders/' + 'k'.repeat(20)]: PAID }, {}, { ...saved });
  const first = paid.html();
  assert.match(first, /Looking for the answer/);
  assert.doesNotMatch(first, /data-act="pd-pay"/);
  await paid.settle();
  assert.match(await paid.show(), /The party is booked and paid/);
  const lost = mount({ ['GET /v1/parties/orders/' + 'k'.repeat(20)]: LOST }, {}, { ...saved });
  const html = await lost.show();
  assert.match(html, /could not reach the CRM to see if this payment went through\. Do not charge again yet/);
  assert.doesNotMatch(html, /data-act="pd-pay"/);
  assert.match(await lost.press('pd-leave'), /A party payment from this page has no answer yet/);
  assert.ok(lost.store.partyPay, 'it stays until there is an answer');
  const none = mount({}, {}, { ...saved });
  await none.show();
  assert.match(await none.tick(), /That payment did not arrive\. Nothing was charged/);
});

test('when somebody else takes the time first the details stay and another time can be chosen', async () => {
  let answer: Reply = no(409, 'slot_taken', 'Someone just booked that time. Nothing was charged.');
  const page = await openForm({ 'POST /v1/parties/bookings': () => answer });
  await page.press('pd-pay');
  const html = await page.show();
  assert.match(html, /Someone just booked that time\. Nothing was charged\./);
  assert.match(html, /value="Jordan Sample"/);
  assert.match(html, /<option value="open2">Sat, Jan 30, 4:00 PM/);
  assert.doesNotMatch(html, /option value="(past|open1|check1|shut1)"/);
  assert.match(html, /data-act="pd-pay" disabled/);
  page.type('pd-b-slot', 'open2');
  await page.settle();
  answer = PAID;
  await page.press('pd-pay');
  assert.equal(sale(page)[1].body.slotId, 'open2');
});

test('a new total is shown and pressed again, and a card the form cannot read is never sent', async () => {
  const page = await openForm({ 'POST /v1/parties/bookings': no(409, 'total_changed', 'The total is $307.67 now.', { quote: { ...QUOTE, lateFeeCents: 0, cardFeeCents: 867, totalCents: 30767 } }) });
  const html = await page.press('pd-pay');
  assert.match(html, /The total is \$307\.67 now/);
  assert.match(html, /Take \$307\.67/);
  const bad = await openForm({}, { accept: { messages: { resultCode: 'Error', message: [{ code: 'E_WC_05', text: 'x' }] } } });
  assert.match(await bad.press('pd-pay'), /That card number is not right\. Nothing was charged\./);
  assert.equal(sale(bad).length, 0);
  const empty = await openForm();
  empty.type('pd-b-childAge', '3');
  assert.match(await empty.press('pd-pay'), /The age must be from 4 to 17/);
  assert.equal(empty.tokens.length, 0);
});

test('paid another way is for owners, and leaving off the $50 for managers', async () => {
  const form = async (may: object) => { const page = await openForm({ 'GET /v1/parties/board': ok(board({ may })), 'POST /v1/parties/bookings': PAID }); return page; };
  assert.doesNotMatch((await form(FRONT)).html(), /Paid another way|Leave off/);
  const lead = await form(LEAD);
  assert.doesNotMatch(lead.html(), /Paid another way/);
  assert.match(lead.html(), /Leave off the \$50/);
  lead.type('pd-b-waive', true);
  await lead.settle();
  assert.equal(lead.sent('POST', '/v1/parties/quote').at(-1)!.body.waiveLateFee, true);
  await lead.press('pd-pay');
  assert.equal(sale(lead)[0].body.waiveLateFee, true);
  const owner = await form(ALL);
  const html = await owner.press('pd-how', { 'data-how': 'outside' });
  assert.match(html, /This marks the party as paid\. It is not counted as CRM income\./);
  assert.match(await owner.press('pd-pay'), /Write how it was paid/);
  owner.type('pd-b-outsideNote', 'Check at the desk');
  await owner.press('pd-pay');
  assert.equal(sale(owner)[0].body.pay, 'outside');
  assert.equal(sale(owner)[0].body.outsideNote, 'Check at the desk');
  assert.equal('opaqueData' in sale(owner)[0].body, false);
  assert.equal(owner.tokens.length, 0);
});

test('a location that cannot take cards says so and offers no card form', async () => {
  const page = await openForm({ 'GET /v1/parties/pay-config': ok({ ready: false, message: 'This location has no card account.' }) });
  assert.match(page.html(), /This location has no card account\./);
  assert.doesNotMatch(page.html(), /id="pd-pan"/);
  assert.match(page.html(), /data-act="pd-pay" disabled/);
});

/* ---- One party ---- */

const openParty = async (party: object = {}, answers: Answers = {}, over: any = {}) => {
  const page = mount({ 'GET /v1/parties/bookings/p1': ok({ ...PARTY, ...party }), ...answers }, over);
  await page.show();
  await page.press('pd-party', { 'data-id': 'p1' });
  return page;
};

test('the party page has the family, the money, the guests, and links to copy', async () => {
  const page = await openParty();
  const html = page.html();
  for (const word of ['Sat, Jan 16, 2027, 1:00 PM to 2:45 PM', 'Phone: (608) 555-0123','mailto:jordan@example.test', 'Peanuts', 'Bring &lt;i>cake', 'Paid $307.67 by Visa ending 1111', 'invoice pty123', '22 of 25', '$10.00 for 2 children above 20', 'on the list twice', 'Allergies: Dairy', 'Note from the desk: Has an EpiPen', 'Waiver signed by Casey Sample', 'Allergies: Dairy']) assert.ok(html.includes(word), word);
  assert.doesNotMatch(html, PHONE_LINK);
  page.fields['pd-guest-link'] = { value: PARTY.guestLink };
  await page.press('pd-copy', { 'data-from': 'pd-guest-link' });
  assert.deepEqual([page.copied, page.toasts], [[PARTY.guestLink], ['Copied. Send it to the family yourself. The CRM sends nothing.']]);
});

/* ---- The QR code of the guest link ---- */

const qr: any = {};
vm.runInNewContext(qrCode, { globalThis: qr, TextEncoder });
const squares = (link: string) => { const one = qr.GnQr.make(link); return Array.from({ length: one.size }, (_, y) => Array.from({ length: one.size }, (_, x) => one.isDark(x, y) ? '#' : '.').join('')); };

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15'; // an iPad says it is a Mac
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/143.0 Mobile Safari/537.36';

/** The page with a pretend canvas. `drawn` has the links that were made into a picture, `words` what was written on it. */
const qrPage = async (party: object = {}, over: any = {}) => {
  const page = await openParty(party, {}, over);
  const drawn: string[] = [];
  const words: string[] = [];
  const saved: string[] = [];
  const shared: any[] = [];
  const pen = { fillRect() {}, measureText: (text: string) => ({ width: text.length * 10 }), fillText: (text: string) => { words.push(text); } };
  const node = (tag: string) => tag === 'canvas' ? { getContext: () => pen, toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=' } : { click() { saved.push((this as any).download); }, remove() {} };
  Object.assign(page.document, { createElement: node, body: { appendChild() {} } });
  Object.assign(page.root, { File, atob, URL: { createObjectURL: () => 'blob:1', revokeObjectURL() {} }, GnQr: { ...qr.GnQr, poster: (canvas: any, about: any) => { drawn.push(about.link); return qr.GnQr.poster(canvas, about); } } });
  const phone = (share: () => Promise<void>, userAgent = IPHONE) => {
    page.root.matchMedia = () => ({ matches: true });
    Object.assign(page.root.navigator, { userAgent, canShare: (what: any) => what.files.length === 1, share: (what: any) => { shared.push(what); return share(); } });
  };
  return { ...page, drawn, words, saved, shared, phone };
};
const SHORT = { guestLink: 'https://goninja.net/p/sample0116', hostLink: 'https://goninja.net/h/k7m2xq9fhw4c' };

test('the QR code of a known link is square for square the one that macOS makes', () => {
  assert.deepEqual(squares('https://goninja.net/p/a22'), [
    '#######...#.....#.#######',
    '#.....#..####.##..#.....#',
    '#.###.#.#..#..#.#.#.###.#',
    '#.###.#.#....##...#.###.#',
    '#.###.#.###.#.#.#.#.###.#',
    '#.....#.#.###.##..#.....#',
    '#######.#.#.#.#.#.#######',
    '........##......#........',
    '#.#####..##..#....#####..',
    '..##.#.....###.....#...#.',
    '.######...##.#####.###.##',
    '.#####.###.#..##.#.#....#',
    '#...#.###...####.##.#.###',
    '#.####...#....#.#..#.#.#.',
    '#..#.##.#.###..#.#.###.##',
    '#.####...###.......##...#',
    '#..#.###..####..#####.#..',
    '........##..##.##...##...',
    '#######..#..###.#.#.#.###',
    '#.....#.#####.#.#...##.##',
    '#.###.#.#.#..########.#..',
    '#.###.#.#..##..####.#####',
    '#.###.#.###.#...#....##.#',
    '#.....#...###.###..###..#',
    '#######.#.#..#...########',
  ]);
  const long = squares('https://goninja.net/party-rsvp#fedcbafedcbafedcbafedcbafedcbaab');
  assert.deepEqual([long.length, createHash('sha256').update(long.join('\n')).digest('hex')], [37, '5cfa33eee3a065ff8ff0c2ee14c53dbb768eae9f13a539fe5fd610937fb35c10']);
});

test('the QR code opens the guest link and says only what the guest page says', async () => {
  const page = await qrPage({ ...SHORT, secondChild: { first: 'Quinn', last: 'Sample', age: 5 } });
  const html = await page.press('pd-qr');
  assert.deepEqual(page.drawn, [SHORT.guestLink]);
  assert.deepEqual(page.words, ['Riley and Quinn’s party', 'Saturday, January 16, 2027', '1:00 PM to 2:45 PM', 'Go Ninja Waunakee', 'Scan to say you are coming', 'goninja.net/p/sample0116']);
  assert.match(html, /<img class="pd-qr" src="data:image\/png;base64,[^"]+" alt="QR code for Riley and Quinn’s party\. It opens https:\/\/goninja\.net\/p\/sample0116">/);
  await page.press('pd-qr-save');
  assert.deepEqual([page.saved, page.shared], [['go-ninja-party-0116.png'], []]);
  assert.doesNotMatch(await page.press('pd-close'), /class="pd-qr"/);
});

test('the host link is never made into a QR code', async () => {
  const both = await qrPage(SHORT);
  await both.press('pd-qr');
  assert.doesNotMatch(JSON.stringify([both.drawn, both.words]), /k7m2xq9fhw4c/);
  // Not even when an answer has it in the wrong place.
  for (const link of [SHORT.hostLink, 'https://goninja.net/party-host#0123456789abcdef0123456789abcdef']) {
    const page = await qrPage({ guestLink: link, hostLink: null });
    assert.doesNotMatch(page.html(), /data-act="pd-qr"/);
    await page.press('pd-qr');
    assert.deepEqual(page.drawn, []);
    assert.throws(() => qr.GnQr.poster({ getContext: () => ({}) }, { link, title: '' }), /Only the guest link/);
  }
  assert.doesNotMatch((await qrPage({ guestLink: null })).html(), /data-act="pd-qr"/);
});

test('a GymDesk party has a QR code too, and a past or canceled one has none', async () => {
  assert.match((await qrPage({ paid: 'gymdesk', payment: null })).html(), /data-act="pd-qr"/);
  for (const party of [{ status: 'canceled' }, { date: '2027-01-02' }, { date: '2027-01-05', time: '11:00' }]) {
    const page = await qrPage(party);
    assert.match(page.html(), /id="pd-guest-link"/);
    assert.doesNotMatch(page.html(), /data-act="pd-qr"/);
    await page.press('pd-qr');
    assert.deepEqual(page.drawn, []);
  }
});

test('on an iPhone Save opens the share sheet, and closing it saves nothing', async () => {
  const page = await qrPage(SHORT);
  page.phone(async () => { throw Object.assign(new Error('closed'), { name: 'AbortError' }); });
  await page.press('pd-qr');
  await page.press('pd-qr-save');
  assert.deepEqual([page.shared.length, page.shared[0].files[0].name, page.shared[0].files[0].type, page.saved.length], [1, 'go-ninja-party-0116.png', 'image/png', 0]);
  page.phone(async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); });
  await page.press('pd-qr-save');
  assert.deepEqual(page.saved, ['go-ninja-party-0116.png']);
});

test('Save shares on an iPad too, and downloads on Android, where the share sheet may have no way to save', async () => {
  for (const [agent, shared, saved] of [[IPAD, 1, 0], [ANDROID, 0, 1]] as const) {
    const page = await qrPage(SHORT);
    page.phone(async () => {}, agent);
    await page.press('pd-qr');
    await page.press('pd-qr-save');
    assert.deepEqual([page.shared.length, page.saved.length], [shared, saved], agent);
  }
});

test('a browser that cannot draw says to copy the link', async () => {
  const page = await qrPage(SHORT);
  page.document.createElement = () => { throw new Error('no canvas'); };
  const html = await page.press('pd-qr');
  assert.match(html, /The QR code could not be made here\. Copy the guest link instead\./);
  assert.doesNotMatch(html, /pd-qr-save|class="pd-qr"/);
});

test('an instructor sees the children and no contacts, money, links, or buttons', async () => {
  const { hostEmail: _e, hostPhone: _p, notes: _n, paid: _d, guestLink: _g, hostLink: _h, cancelPreview: _c, extraDueAtPartyCents: _x, ...seen } = PARTY;
  const page = await openParty({}, { 'GET /v1/parties/bookings/p1': ok({ ...seen, payment: null, history: [], may: COACH, guests: PARTY.guests.map(({ parentEmail: _pe, parentPhone: _pp, ...guest }) => guest) }), 'GET /v1/parties/board': ok(board({ may: COACH })) });
  const html = page.html();
  assert.match(html, /Riley/);
  assert.match(html, /Avery Sample, 6/);
  assert.doesNotMatch(html, /Phone: |mailto:|\$|undefined|Payment|link|Edit details|Move|Cancel|Add a guest|Change/);
});

test('a GymDesk party says so, shows no amount and no refund, and is marked right once looked at', async () => {
  const page = await openParty({ paid: 'gymdesk', payment: null, needsCheck: true, needsCheckReason: 'No age in GymDesk.', child: { first: 'Riley', last: '', age: '' } }, { 'PATCH /v1/parties/bookings/p1': ok({ ...PARTY, paid: 'gymdesk', payment: null }) });
  assert.match(page.html(), /Paid in GymDesk/);
  assert.match(page.html(), /age not known/);
  assert.match(page.html(), /No age in GymDesk\./);
  assert.doesNotMatch(page.html(), /Refund|\$307/);
  assert.doesNotMatch(await page.press('pd-right'), /Check this party/);
  assert.deepEqual({ ...page.sent('PATCH', '/v1/parties/bookings/p1')[0].body }, { version: 'v1', clearNeedsCheck: true });
  const outside = await openParty({ paid: 'outside', payment: null, outsideNote: 'Check at the desk' });
  assert.match(outside.html(), /Paid another way: Check at the desk/);
});

test('editing sends only what changed, and a party somebody else changed is read again', async () => {
  let answer: Reply = ok({ ...PARTY, version: 'v2', hostName: 'Jordan Q Sample' });
  const page = await openParty({}, { 'PATCH /v1/parties/bookings/p1': () => answer });
  await page.press('pd-edit');
  page.type('pd-s-hostName', 'Jordan Q Sample');
  page.type('pd-s-childAge', '8');
  assert.match(await page.press('pd-edit-save'), /Saved\./);
  assert.deepEqual(JSON.parse(JSON.stringify(page.sent('PATCH', '/v1/parties/bookings/p1')[0].body)), { version: 'v1', hostName: 'Jordan Q Sample', child: { first: 'Riley', last: 'Sample', age: 8 } });
  answer = no(409, 'changed');
  page.answers['GET /v1/parties/bookings/p1'] = ok({ ...PARTY, version: 'v3', hostName: 'Changed Sample' });
  await page.press('pd-edit');
  page.type('pd-s-notes', 'Something');
  const html = await page.press('pd-edit-save');
  assert.match(html, /Somebody else just changed this party/);
  assert.match(html, /Changed Sample/);
});

test('a guest is added, changed, and taken off, and a full list shows the words of the server', async () => {
  const page = await openParty({}, { 'POST /v1/parties/bookings/p1/guests': no(409, 'party_full', 'The guest list is full.'), 'PATCH /v1/parties/bookings/p1/guests/g1': ok(PARTY) });
  await page.press('pd-guest', { 'data-id': '' });
  assert.match(await page.press('pd-guest-save'), /Enter the first and last name/);
  for (const [id, value] of [['first', 'Blake'], ['last', 'Sample'], ['age', '0'], ['parentName', 'Lee Sample']]) page.type('pd-s-' + id, value);
  assert.match(await page.press('pd-guest-save'), /The guest list is full\./);
  assert.deepEqual({ ...page.sent('POST', '/v1/parties/bookings/p1/guests')[0].body }, { first: 'Blake', last: 'Sample', age: 0, parentName: 'Lee Sample', parentEmail: null, parentPhone: null, deskNote: '' });
  await page.press('pd-close');
  const sheet = await page.press('pd-guest', { 'data-id': 'g1' });
  assert.match(sheet, /The family wrote: Dairy/);
  assert.match(sheet, /id="pd-s-deskNote"[^>]*value="Has an EpiPen"/);
  await page.press('pd-guest-off');
  assert.match(await page.press('pd-guest-gone'), /Taken off the list/);
  assert.deepEqual({ ...page.sent('PATCH', '/v1/parties/bookings/p1/guests/g1')[0].body }, { remove: true });
});

test('a whole answer comes off the list with one press, and a name GymDesk has too is pointed out', async () => {
  const guest = { ...PARTY.guests[0], answeredWith: ['Blake Sample', 'Kit <b>Sample</b>'] };
  const page = await openParty({ paid: 'gymdesk', guests: [guest, { ...PARTY.guests[0], id: 'g2', first: 'Leo', sameNameAnswered: true }] }, { 'PATCH /v1/parties/bookings/p1/guests/g1': ok(PARTY) });
  assert.match(page.html(), /answered for a child of this name with another email\. Ask the family\./);
  await page.press('pd-guest', { 'data-id': 'g1' });
  const sheet = await page.press('pd-guest-off');
  assert.match(sheet, /also has Blake Sample, Kit &lt;b>Sample&lt;\/b>\.[\s\S]*the way GymDesk had it[\s\S]*Take off only Avery[\s\S]*Take off the whole answer, 3 children/);
  assert.match(await page.press('pd-guest-all'), /Taken off the list/);
  assert.deepEqual({ ...page.sent('PATCH', '/v1/parties/bookings/p1/guests/g1')[0].body }, { remove: true, wholeAnswer: true });
});

test('a note that was written for another child says so on the list and in the box, and the desk decides', async () => {
  const guest = { ...PARTY.guests[0], deskNoteFor: 'Ivy Sample', deskNoteForAnother: true, gymdeskName: 'Avery S', askAbout: null };
  const other = { ...guest, id: 'g2', first: 'Leo', deskNote: '', deskNoteFor: null, deskNoteForAnother: false, gymdeskName: null, askAbout: 'Leon Sample' };
  const page = await openParty({ guests: [guest, other] }, { 'PATCH /v1/parties/bookings/p1/guests/g1': ok(PARTY) });
  const html = page.html();
  assert.match(html, /This note was written for Ivy Sample, not for Avery Sample: Has an EpiPen/);
  assert.match(html, /Was on the list as Avery S\./);
  assert.match(html, /The same email answered for Leon Sample\. Ask the family/);
  assert.doesNotMatch(html, /Note from the desk/);
  assert.match(await page.press('pd-guest', { 'data-id': 'g1' }), /Who is this note about\? It was written for Ivy Sample\.[\s\S]*value="before" checked/);
  page.type('pd-s-about-child', 'child');
  await page.press('pd-guest-save');
  const [sent] = page.sent('PATCH', '/v1/parties/bookings/p1/guests/g1');
  assert.deepEqual([sent.body.deskNoteAbout, sent.body.deskNote], ['child', 'Has an EpiPen']);
});

test('moving asks for a time and what happens to the old one', async () => {
  const page = await openParty({}, { 'POST /v1/parties/bookings/p1/move': ok({ ...PARTY, version: 'v2', date: '2027-01-30', time: '16:00', end: '17:45' }) });
  assert.match(await page.press('pd-move'), /Open the old time for others/);
  page.type('pd-s-slot', 'open2');
  assert.match(await page.press('pd-move-save'), /Choose what happens to the old time/);
  page.type('pd-s-old-closed', 'closed');
  assert.match(await page.press('pd-move-save'), /Moved to Sat, Jan 30, 2027, 4:00 PM to 5:45 PM/);
  assert.deepEqual({ ...page.sent('POST', '/v1/parties/bookings/p1/move')[0].body }, { version: 'v1', slotId: 'open2', oldTime: 'closed' });
});

test('canceling shows the server words, needs a reason, and never says refunded', async () => {
  const canceled = { ...PARTY, status: 'canceled', version: 'v2' };
  const owedNow = { ...EMPTY, refundsOwed: [{ id: 'p1', childName: 'Riley', date: '2027-01-16', paymentRef: 'ref-1', refundCents: 20767, canRefund: true }] };
  const page = await openParty({}, { 'POST /v1/parties/bookings/p1/cancel': ok({ booking: canceled, refundCents: 20767, paymentRef: 'ref-1', canRefund: true, text: 'The party is canceled. $207.67 still has to be refunded. No money has moved yet.' }) });
  const sheet = await page.press('pd-cancel');
  assert.match(sheet, /\$100\.00 is kept and \$207\.67 goes back/);
  assert.match(await page.press('pd-cancel-save'), /Write why it is canceled/);
  page.type('pd-s-reason', 'Family is sick');
  page.type('pd-s-old-open', 'open');
  page.answers['GET /v1/parties/board'] = ok(board({ attention: owedNow }));
  page.answers['GET /v1/parties/bookings/p1'] = ok(canceled);
  const html = await page.press('pd-cancel-save');
  assert.deepEqual({ ...page.sent('POST', '/v1/parties/bookings/p1/cancel')[0].body }, { version: 'v1', reason: 'Family is sick', oldTime: 'open', feeCents: null });
  assert.match(html, /No money has moved yet/);
  assert.match(html, /Refund \$207\.67 now/);
  assert.doesNotMatch(html, /was refunded|has been refunded/i);
  await page.press('pd-refund', { 'data-ref': 'ref-1', 'data-cents': '20767' });
  assert.deepEqual({ ...page.opened[0] }, { paymentRef: 'ref-1', invoiceNumber: 'pty123', locationId: 'goninjaW', amountCents: 20767, reason: 'Party canceled' });
  // The refund was refused, or closed without sending: it is still owed.
  await page.press('tx-refund-close');
  assert.match(page.html(), /Still to give back: \$207\.67/);
  page.answers['GET /v1/parties/board'] = ok(board());
  await page.press('tx-refund-close');
  assert.doesNotMatch(page.html(), /Still to give back|Refund \$/);
});

test('a login that may not refund is told who to ask', async () => {
  const owedNow = { ...EMPTY, refundsOwed: [{ id: 'p1', childName: 'Riley', date: '2027-01-16', paymentRef: 'ref-1', refundCents: 20767, canRefund: false }] };
  const page = await openParty({ status: 'canceled' }, { 'GET /v1/parties/board': ok(board({ attention: owedNow })) });
  assert.match(page.html(), /Ask an owner or manager to refund \$207\.67\./);
  assert.doesNotMatch(page.html(), /data-act="pd-refund"/);
});

/* ---- The switch ---- */

test('the website panel reads what the server saved, asks once, and stays off when refused', async () => {
  const page = mount({ 'PUT /v1/parties/settings/goninjaW': no(409, 'no_times', 'There are no open times ahead.') });
  await page.show();
  const html = await page.press('pd-panel');
  for (const word of ['Open times ahead', '41', '$299.00', '2.9%', 'At least 14 days ahead', '$50.00 more', '$100.00 is kept', 'Paste the exact words of your waiver. Leave it empty and families sign at the desk.']) assert.ok(html.includes(word), word);
  assert.match(await page.press('pd-switch', { 'data-on': '1' }), /Families can book and pay for Go Ninja Waunakee parties on the website\. Turn on\?/);
  assert.match(await page.press('pd-switch-save'), /There are no open times ahead\./);
  assert.match(page.html(), /<span class="badge">Off<\/span>/);
  page.answers['PUT /v1/parties/settings/goninjaW'] = ok({ ...SETTINGS, bookingOn: true });
  page.answers['GET /v1/parties/settings/goninjaW'] = ok({ ...SETTINGS, bookingOn: true });
  await page.press('pd-switch-save');
  assert.match(page.html(), /<span class="badge ok">On<\/span>/);
  assert.match(await page.press('pd-switch', { 'data-on': '0' }), /Parties already booked stay booked\. Guest links keep working\./);
  await page.press('pd-close');
  page.type('pd-w-text', 'I agree.\nExactly this.');
  await page.press('pd-waiver');
  assert.deepEqual({ ...page.sent('PUT', '/v1/parties/settings/goninjaW').at(-1)!.body }, { waiverText: 'I agree.\nExactly this.' });
});

test('a manager reads the panel and cannot change it', async () => {
  const page = mount({ 'GET /v1/parties/board': ok(board({ may: LEAD })) });
  await page.show();
  const html = await page.press('pd-panel');
  assert.match(html, /Only an owner can change this/);
  assert.doesNotMatch(html, /data-act="pd-switch"|pd-w-text/);
});

/* ---- Inside the real staff page ---- */

const live = (role: object, partyReply: Reply) => bootDesk('#today', path => {
  if (path === '/v1/me' || path === '/v1/staff/me') return ok(role);
  if (path === '/v1/parties/board') return partyReply;
  if (path === '/v1/parties/bookings/p1') return ok(PARTY);
  return ok(path === '/v1/health' ? { ok: true, charges: true } : {});
});
const OWNER = { role: 'admin', email: 'owner@example.test', locationIds: [], familyIds: [], memberId: null, canFinance: true, allSchools: true };

test('Today and the menus open the board, and a login with only LVLUP schools never sees Parties', async () => {
  const desk = live(OWNER, ok(board()));
  await desk.settle();
  assert.match(desk.html(), /data-act="party-list"/);
  desk.click('party-list');
  await desk.settle();
  assert.match(desk.html(), /<h1>Parties<\/h1>/);
  assert.match(desk.html(), /pd-days|No party times/);
  desk.click('pd-party', { 'data-id': 'p1' });
  await desk.settle();
  assert.match(desk.html(), /Visa ending 1111/);
  const lvlup = live({ ...OWNER, role: 'staff', platformRole: 'school_lead', locationIds: ['waunakee'], canFinance: true, allSchools: false }, ok(board()));
  await lvlup.settle();
  assert.doesNotMatch(lvlup.html(), /data-act="party-list"/);
  assert.equal(lvlup.count('/v1/parties/board'), 0);
});

test('with the API from before, the board says it is not ready and the rest of the page works', async () => {
  const desk = live(OWNER, no(410, 'moved'));
  await desk.settle();
  desk.click('party-list');
  await desk.settle();
  assert.match(desk.html(), /The party board is not ready yet\./);
  desk.click('tab', { 'data-tab': 'today' });
  await desk.settle();
  assert.doesNotMatch(desk.html(), /party board|<h1>Parties/);
  assert.match(desk.html(), /Today/);
});

/* ---- Money that went back before the cancel, and the next person on the same iPad ---- */

test('a party whose money went back already shows it, reads it again before a cancel, and offers no second refund', async () => {
  const page = await openParty();
  assert.doesNotMatch(page.html(), /Given back/);
  // An owner refunded in Transactions while this party was open.
  const refunded = { ...PARTY, payment: { ...PARTY.payment, refundedCents: 20767 }, cancelPreview: { ...PARTY.cancelPreview, refundCents: 0, text: 'The party is 11 days away. $100.00 is kept. $207.67 was already given back. Nothing more is owed.' } };
  page.answers['GET /v1/parties/bookings/p1'] = ok(refunded);
  page.answers['POST /v1/parties/bookings/p1/cancel'] = ok({ booking: { ...refunded, status: 'canceled' }, refundCents: 0, wentBackCents: 20767, paymentRef: 'ref-1', canRefund: false, text: 'The party is canceled. $207.67 was already given back. Nothing more is owed.' });
  const sheet = await page.press('pd-cancel');
  assert.match(sheet, /\$207\.67 was already given back\. Nothing more is owed\./);
  assert.match(sheet, /<dt>Given back<\/dt><dd>\$207\.67<\/dd>/);
  assert.doesNotMatch(sheet, /does not give any money back yet/);
  page.type('pd-s-reason', 'Family is sick');
  page.type('pd-s-old-open', 'open');
  const done = await page.press('pd-cancel-save');
  assert.match(done, /Nothing more is owed/);
  assert.doesNotMatch(done, /data-act="pd-refund"|Ask an owner/);
});

test('the refund window hears what went back when the party was read, and a no reads the party again', async () => {
  const page = await openParty({ status: 'canceled', cancelPreview: { ...PARTY.cancelPreview, wentBackCents: 0 } }, {}, { refundProblem: 'Money went back on this payment meanwhile. Look at it again first. Nothing was sent.' });
  const reads = () => page.sent('GET', '/v1/parties/bookings/p1').length, before = reads();
  await page.press('pd-refund', { 'data-ref': 'ref-1', 'data-cents': '20767' });
  assert.equal(page.opened[0].wentBackCents, 0);
  assert.match(page.html(), /Money went back on this payment meanwhile/);
  assert.ok(reads() > before);
});

test('a move says when the old time had to stay closed', async () => {
  const page = await openParty({}, { 'POST /v1/parties/bookings/p1/move': ok({ ...PARTY, date: '2027-01-30', oldTimeNote: 'The old time stays closed, because another party time is too close to it.' }) });
  await page.press('pd-move');
  page.type('pd-s-slot', 'open2');
  page.type('pd-s-old-open', 'open');
  assert.match(await page.press('pd-move-save'), /Moved to [^<]*\. The old time stays closed, because another party time is too close to it\. Tell the family\./);
});

test('nothing of the last person is left after a reset, not even from an answer that was still on its way', async () => {
  const page = await openParty();
  await page.press('pd-edit');
  assert.match(page.html(), /jordan@example\.test/);
  let answer: (reply: Reply) => void = () => {};
  page.answers['PATCH /v1/parties/bookings/p1'] = () => new Promise<Reply>(resolve => { answer = resolve; });
  page.type('pd-s-notes', 'Something typed');
  page.desk.handle('pd-edit-save', { getAttribute: () => null }, page.ctx);
  page.desk.reset();
  answer(ok(PARTY));
  await page.settle();
  const coachView = { ...PARTY, hostEmail: undefined, hostPhone: undefined, payment: null, may: COACH };
  page.answers['GET /v1/parties/bookings/p1'] = ok(coachView);
  page.answers['GET /v1/parties/board'] = ok(board({ may: COACH }));
  await page.show();
  page.desk.handle('pd-party', { getAttribute: (key: string) => (key === 'data-id' ? 'p1' : null) }, page.ctx);
  assert.match(page.html(), /Loading the party/);
  await page.settle();
  assert.doesNotMatch(page.html(), /jordan@example\.test|555-?0123|Something typed|Visa/);
});

test('signing out, or another person signing in, clears the parties on the real page', async () => {
  let who: any = OWNER;
  const desk = bootDesk('#today', path => {
    if (path === '/v1/me' || path === '/v1/staff/me') return ok(who);
    if (path === '/v1/parties/board') return ok(board());
    if (path === '/v1/parties/bookings/p1') return ok(PARTY);
    return ok(path === '/v1/health' ? { ok: true, charges: true } : {});
  });
  await desk.settle();
  desk.click('party-list');
  await desk.settle();
  desk.click('pd-party', { 'data-id': 'p1' });
  await desk.settle();
  const read = () => desk.count('/v1/parties/bookings/p1');
  assert.equal(read(), 1);
  desk.click('pd-board');
  desk.click('pd-party', { 'data-id': 'p1' });
  await desk.settle();
  assert.equal(read(), 1, 'the same person does not wait for it again');
  desk.click('sign-out');
  await desk.settle();
  assert.doesNotMatch(desk.html(), /jordan@example\.test/);
  who = { ...OWNER, email: 'coach@example.test' };
  (desk.context.CrmUi as any).setFirebaseIdToken('ddd.eee.fff');
  desk.click('party-list');
  await desk.settle();
  desk.click('pd-party', { 'data-id': 'p1' });
  assert.match(desk.html(), /Loading the party/);
  await desk.settle();
  assert.equal(read(), 2);
});

/* ---- The location at the top of the Go Ninja side ---- */

test('an open party is left when another location is pressed at the top, and a booking keeps its own location', async () => {
  const page = mount({}, { ctx: { place: 'goninjaW' } });
  await page.show();
  await page.press('pd-party', { 'data-id': 'p1' });
  assert.match(page.html(), /Guests \(/);
  page.ctx.place = 'goninjaV';
  assert.match(await page.show(), /<h1>Parties<\/h1><p class="lede">Go Ninja Verona<\/p>/);
  await page.press('pd-add');
  assert.match(page.html(), /pd-sheet/);
  page.ctx.place = 'goninjaW';
  assert.doesNotMatch(await page.show(), /pd-sheet/, 'a sheet for the other location closes');

  const book = await openForm({}, { ctx: { place: 'goninjaW' } });
  assert.doesNotMatch(book.html(), /This party is for/);
  book.ctx.place = 'goninjaV';
  const html = await book.show();
  assert.match(html, /This party is for Go Ninja Waunakee\. To book at Go Ninja Verona, go back to the board first\./);
  assert.match(html, /value="Jordan Sample"/, 'what was typed stays');
  assert.deepEqual([...new Set(book.sent('GET', '/v1/parties/pay-config').map(call => call.query.get('locationId')))], ['goninjaW']);
  await book.press('pd-leave');
  assert.match(book.html(), /<h1>Parties<\/h1><p class="lede">Go Ninja Verona<\/p>/);
});
