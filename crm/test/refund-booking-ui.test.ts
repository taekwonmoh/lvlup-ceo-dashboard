/** "After the refund" in the refund window: the question, what each answer sends, and what the window says when a step fails. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../ui/${name}`, import.meta.url)), 'utf8');
const REF = '11111111-1111-4111-8111-111111111111';
const ROW = {
  paymentRef: REF, source: 'crm', type: 'payment', status: 'paid', paidOn: '2026-12-01', locationId: 'waunakee', memberId: 'm-1', memberName: 'Riley Sample', description: 'Winter Camp, Riley Sample',
  kind: 'events', method: 'Visa ending 1111', priceCents: 5000, taxCents: 0, feeCents: 150, amountCents: 5150, invoiceNumber: 'ev1', transactionId: '400', note: '', recordedBy: '', refundedCents: 0,
  waitingCents: 0, wentBackFor: [], refundableCents: 5150, canRefund: true, partyBooked: false,
};
const RILEY = { kind: 'event', id: 'r-1', eventId: 'e-1', name: 'Riley <Sample>', what: 'Winter Camp', when: 'Saturday, January 9, 2027', locationId: 'waunakee', waitlisted: false, partCents: 5150, mayCancel: true, why: '' };
const MORGAN = { ...RILEY, id: 'r-2', name: 'Morgan Sample' };
const PARTY = { kind: 'party', id: 'p-1', version: 'v1', name: 'Riley', what: '', when: 'Saturday, January 9, 2027 at 1 PM', locationId: 'goninjaW', paidCents: 30767, wentBackCents: 0, ruleFeeCents: 0, mayCancel: true, why: '' };
const PARTY_ROW = { ...ROW, kind: 'gn_parties', description: 'Birthday party', amountCents: 30767, refundableCents: 30767, partyBooked: true, locationId: 'goninjaW' };

let clock = 0;
class FakeDate extends Date { static now() { return Date.now() + clock; } }
/** Long enough to have read what the window just said. */
const readIt = () => { clock += 1000; };

const ok = (body: object) => ({ ok: true, status: 200, body });
const no = (status: number, code: string, message: string, more = {}) => ({ ok: false, status, body: { error: { code, message }, ...more } });
const LOST = { ok: false, status: 0, offline: true, body: null };
const back = (amountCents: number, remainingCents = 0) => ok({ refunded: true, type: 'refund', amountCents, remainingCents, recorded: true, receipt: 'off' });
const OFF = ok({ enabled: true, persisted: true, cancelled: true, already: false, paid: true, refunded: true, told: false, keptCents: 0 });

type Answers = { row?: object; bookings?: any[]; refund?: any[]; cancel?: any[]; without?: boolean };
/** Each list answers its requests in order, and the last answer again and again. */
function desk(answers: Answers) {
  const root: any = { scrollTo() {}, crypto: globalThis.crypto };
  const fields: Record<string, any> = {};
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const changed: any[] = [];
  const next = (list: any[] | undefined, what: string) => { assert.ok(list?.length, 'nothing answers ' + what); return list.length > 1 ? list.shift() : list[0]; };
  const context = vm.createContext({ globalThis: root, document: { getElementById: (id: string) => fields[id] || null }, URLSearchParams, Intl, Date: FakeDate, Uint8Array, encodeURIComponent });
  for (const file of answers.without ? ['transactions-desk.js'] : ['refund-booking.js', 'transactions-desk.js']) vm.runInContext(read(file), context);
  const ctx: any = {
    live: true, token: () => 'token-1', render() {}, toast() {}, memberChanged() {}, bookingChanged: (b: any) => { changed.push(b.id); },
    school: (id: string) => ({ name: id }), schoolId: () => 'waunakee', icon: () => '',
    esc: (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), money: (cents: number) => '$' + (cents / 100).toFixed(2),
    api: async (path: string, options: any = {}) => {
      calls.push({ path, method: options.method || 'GET', body: options.body && JSON.parse(JSON.stringify(options.body)) });
      if (path.startsWith('/v1/billing/transactions?')) return ok({ transactions: [answers.row ?? ROW], count: 1, limit: 50, offset: 0, totals: null, canExport: false });
      if (path.startsWith('/v1/billing/gymdesk-history')) return no(404, 'not_found', 'Not found.');
      if (path.endsWith('/bookings')) { const said = next(answers.bookings, path); return Array.isArray(said) ? ok({ bookings: said }) : said; }
      const said = next(path.endsWith('/refund') ? answers.refund : answers.cancel, path);
      return typeof said === 'function' ? said() : said;
    },
  };
  const tx = root.CrmTransactions;
  const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const press = async (act: string, attrs: Record<string, string> = {}) => { tx.handle(act, { getAttribute: (key: string) => attrs[key] ?? null }, ctx); await settle(); return html(); };
  const html = () => String(tx.dialog(ctx));
  const text = () => html().replace(/<[^>]+>/g, ' ').replace(/’/g, "'").replace(/\s+/g, ' ');
  return {
    press, html, text, calls, changed, fields, settle, tx, ctx,
    sent: (end: string) => calls.filter(call => call.method === 'POST' && call.path.endsWith(end)),
    order: () => calls.filter(call => call.method === 'POST').map(call => call.path.split('/').slice(-1)[0]),
    choose: (id: string, to: string) => press('rb-choice', { 'data-id': id, 'data-to': to }),
    open: async (amount: string, reason = 'Sick') => {
      tx.page(ctx); await settle(); tx.page(ctx);
      await press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': REF });
      fields['tx-refund-amount'] = { value: amount };
      fields['tx-refund-reason'] = { value: reason };
      return press('tx-refund-review');
    },
  };
}
const picked = (html: string) => [...html.matchAll(/role="radio" aria-checked="true" data-act="rb-(?:choice|time)" data-id="([^"]+)" data-to="([^"]+)"/g)].map(found => found[1] + ' ' + found[2]);

test('all of an event payment goes back: nothing is picked in advance, and it is clear that only this family is meant', async () => {
  const page = desk({ bookings: [[RILEY]], refund: [back(5150)], cancel: [OFF] });
  const html = await page.open('51.50');
  assert.match(html, /<h3>After the refund<\/h3>/);
  assert.match(page.text(), /What happens to the booking\? This is only about this family\. The event stays on for everyone else\./);
  assert.match(page.text(), /Cancel the booking Takes Riley off the list of Winter Camp and opens the spot\. Keep it on the schedule Riley is still coming\./);
  assert.match(html, /<strong>Riley &lt;Sample><\/strong><span>Winter Camp, Saturday, January 9, 2027<\/span>/, 'names are escaped');
  assert.deepEqual(picked(html), []);
  await page.press('tx-refund-send');
  assert.match(page.text(), /Choose what happens to Riley's booking first\. Nothing was sent\./);
  assert.equal(page.sent('/refund').length, 0);

  assert.deepEqual(picked(await page.choose('r-1', 'cancel')), ['r-1 cancel']);
  assert.doesNotMatch(page.text(), /Nothing was sent/);
  await page.press('tx-refund-send');
  assert.deepEqual(page.order(), ['refund', 'cancel'], 'the money first');
  assert.deepEqual(page.sent('/refund')[0].body.takesOff, ['r-1']);
  assert.equal(page.sent('/cancel')[0].path, '/v1/events/e-1/registrations/r-1/cancel');
  assert.match(page.text(), /\$51\.50 was refunded\. .*Riley is off the list of Winter Camp\. The spot is open again\. Close/);
  assert.deepEqual(page.changed, ['r-1']);
});

test('kept on the schedule: the money goes back, nothing is canceled, and the window says both', async () => {
  const page = desk({ bookings: [[RILEY]], refund: [back(5150)] });
  await page.open('51.50');
  await page.choose('r-1', 'keep');
  await page.press('tx-refund-send');
  assert.deepEqual(page.order(), ['refund']);
  assert.equal('takesOff' in page.sent('/refund')[0].body, false);
  assert.match(page.text(), /was refunded\. .*Riley stays on the list of Winter Camp\./);
});

test('a part goes back: it stays unless somebody says otherwise, and that can be changed', async () => {
  const page = desk({ bookings: [[RILEY]], refund: [back(1000, 4150)], cancel: [ok({ persisted: true, keptCents: 4150, told: true })] });
  assert.deepEqual(picked(await page.open('10')), ['r-1 keep']);
  assert.match(page.text(), /Only a part of the money goes back, so the booking stays unless you choose to cancel it\./);
  await page.choose('r-1', 'cancel');
  await page.press('tx-refund-send');
  assert.deepEqual(page.sent('/refund')[0].body.takesOff, ['r-1']);
  assert.match(page.text(), /Riley is off the list of Winter Camp\. The spot is open again\. \$41\.50 of what was paid is still at the school\. A note about it is in Billing, under Payments to fix\./);

  const kept = desk({ bookings: [[RILEY]], refund: [back(1000, 4150)] });
  await kept.open('10');
  await kept.press('tx-refund-send');
  assert.deepEqual(kept.order(), ['refund'], 'nobody has to answer');
  // The amount changed to all of it: what was only filled in before is not an answer.
  const more = desk({ bookings: [[RILEY]], refund: [no(409, 'refund_exceeds_original', 'Only $5.00 is left. Nothing was sent.')] });
  await more.open('10');
  await more.press('tx-refund-send');
  readIt();
  more.fields['tx-refund-amount'] = { value: '51.50' };
  assert.deepEqual(picked(await more.press('tx-refund-review')), []);
});

test('several children on one payment are asked about one by one, and each result is named', async () => {
  const page = desk({ row: { ...ROW, amountCents: 10300, refundableCents: 10300 }, bookings: [[RILEY, MORGAN]], refund: [back(10300)], cancel: [OFF] });
  await page.open('103');
  assert.match(page.text(), /Choose for each one\./);
  await page.choose('r-1', 'cancel');
  await page.press('tx-refund-send');
  assert.match(page.text(), /Choose what happens to Morgan's booking first/);
  await page.choose('r-2', 'keep');
  await page.press('tx-refund-send');
  assert.deepEqual(page.sent('/cancel').map(call => call.path), ['/v1/events/e-1/registrations/r-1/cancel']);
  assert.match(page.text(), /Riley is off the list of Winter Camp\. The spot is open again\. Morgan stays on the list of Winter Camp\./);
});

test('a party: canceling it also asks about the time, and the rule about the fee is said', async () => {
  const page = desk({ row: PARTY_ROW, bookings: [[{ ...PARTY, ruleFeeCents: 10000 }]], refund: [back(30767)], cancel: [ok({ text: '', refundCents: 0, wentBackCents: 30767, oldTimeNote: null })] });
  await page.open('307.67');
  assert.doesNotMatch(page.text(), /everyone else/);
  assert.match(page.text(), /Riley's party Saturday, January 9, 2027 at 1 PM Cancel the booking Cancels the party on Saturday, January 9, 2027 at 1 PM\. Keep it on the schedule The party still happens on/);
  assert.doesNotMatch(page.text(), /What happens to the time/);
  await page.choose('p-1', 'cancel');
  assert.match(page.text(), /The rule would keep \$100\.00\. This refund gives all of it back\. What happens to the time\? Open the time for others Keep it closed/);
  await page.press('tx-refund-send');
  assert.match(page.text(), /Choose what happens to the time of the party first\. Nothing was sent\./);
  await page.press('rb-time', { 'data-id': 'p-1', 'data-to': 'open' });
  await page.press('tx-refund-send');
  assert.deepEqual([page.order(), page.sent('/refund')[0].body.cancelsParty], [['refund', 'cancel'], 'p-1']);
  assert.deepEqual(page.sent('/cancel')[0].body, { version: 'v1', reason: 'Refunded: Sick', oldTime: 'open', feeCents: null });
  assert.match(page.text(), /Riley's party is canceled\. The time is open for others\./);
  assert.doesNotMatch(page.html(), /party-list|still on the calendar/);
});

test('a part of a party goes back and it is canceled: what is kept and what is still owed add up', async () => {
  const say = async (dollars: string, fee: number) => {
    const page = desk({ row: PARTY_ROW, bookings: [[{ ...PARTY, ruleFeeCents: fee }]] });
    await page.open(dollars);
    await page.choose('p-1', 'cancel');
    return page.text();
  };
  assert.match(await say('207.67', 10000), /By the rule \$100\.00 is kept\. What happens/);
  assert.match(await say('200', 10000), /By the rule \$100\.00 is kept, and \$7\.67 more still goes back\. Parties keeps it on its list until then\./);
  assert.match(await say('200', 0), /By the rule \$107\.67 more still goes back\./);
  const page = desk({ row: PARTY_ROW, bookings: [[PARTY]], refund: [back(20000, 10767)], cancel: [ok({ refundCents: 10767, oldTimeNote: 'The old time stays closed, because another party time is too close to it.' })] });
  await page.open('200');
  await page.choose('p-1', 'cancel');
  await page.press('rb-time', { 'data-id': 'p-1', 'data-to': 'open' });
  await page.press('tx-refund-send');
  assert.match(page.text(), /Riley's party is canceled\. The old time stays closed, because another party time is too close to it\. \$107\.67 more still goes back by the rule\. Parties keeps it on its list\./);
});

test('a refund that is refused changes nothing about the booking, and trying again keeps the choice', async () => {
  const page = desk({ bookings: [[RILEY]], refund: [no(409, 'refund_refused', 'Authorize.net said no.'), back(5150)], cancel: [OFF] });
  await page.open('51.50');
  await page.choose('r-1', 'cancel');
  await page.press('tx-refund-send');
  assert.match(page.text(), /Nothing was refunded\. Authorize\.net said no\. .*Nothing about the booking changed\./);
  assert.deepEqual(page.order(), ['refund']);
  await page.press('tx-refund-send');
  assert.deepEqual(page.order(), ['refund'], 'the other half of a double press');
  readIt();
  await page.press('tx-refund-send');
  assert.deepEqual(page.order(), ['refund', 'refund', 'cancel']);
  assert.notEqual(page.sent('/refund')[0].body.idempotencyKey, page.sent('/refund')[1].body.idempotencyKey);
});

test('no answer to the refund: the booking waits, also after the window was closed and opened again', async () => {
  const page = desk({ bookings: [[RILEY]], refund: [LOST, back(5150)], cancel: [OFF] });
  await page.open('51.50');
  await page.choose('r-1', 'cancel');
  await page.press('tx-refund-send');
  assert.match(page.text(), /We do not know yet if it went through\./);
  assert.match(page.text(), /Nothing about the booking has changed yet\. Your choice waits until the refund has an answer: Riley comes off the list of Winter Camp\./);
  assert.doesNotMatch(page.html(), /data-act="rb-choice"/, 'what was sent cannot change any more');
  assert.equal(page.sent('/cancel').length, 0);
  await page.press('tx-refund-close');
  assert.equal(page.html(), '');
  await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': REF });
  assert.match(page.text(), /Your choice waits/);
  await page.press('tx-refund-send');
  assert.deepEqual(page.order(), ['refund', 'refund', 'cancel']);
  assert.deepEqual(page.sent('/refund')[0].body, page.sent('/refund')[1].body, 'the same request, so it is never a second refund');
  assert.match(page.text(), /Riley is off the list of Winter Camp/);
});

test('a refund that somebody has to look up leaves the booking, and says where the choice waits', async () => {
  const page = desk({ bookings: [[RILEY]], refund: [no(502, 'refund_unconfirmed', 'Authorize.net did not give a clear answer.')] });
  await page.open('51.50');
  await page.choose('r-1', 'cancel');
  await page.press('tx-refund-send');
  assert.match(page.text(), /This refund is not finished\. .*Nothing about the booking changed\. Your choice waits: Riley comes off the list of Winter Camp\. If the money went back, a note in Billing, under Payments to fix, says that the booking still has to be canceled\./);
  assert.deepEqual(page.order(), ['refund']);
});

test('the money went back and the cancel failed: only the cancel is tried again, also after closing the window', async () => {
  const page = desk({ row: { ...ROW, amountCents: 6000, refundableCents: 6000 }, bookings: [[RILEY]], refund: [back(5150, 850)], cancel: [no(500, 'internal', 'Something went wrong.'), LOST, OFF] });
  await page.open('51.50');
  await page.choose('r-1', 'cancel');
  await page.press('tx-refund-send');
  assert.match(page.html(), /<strong>The money went back\. The booking is still on the schedule\.<\/strong>/);
  assert.match(page.text(), /\$51\.50 was refunded\. .*Riley is still on the list of Winter Camp\. Something went wrong\. Try only the cancel again\. It does not send any money\. If you close this, a note in Billing, under Payments to fix, says that it still has to be canceled\. Cancel the booking Close/);
  assert.doesNotMatch(page.html(), /tx-refund-send/);
  await page.press('tx-refund-cancel');
  assert.equal(page.sent('/cancel').length, 1, 'the other half of a double press');
  readIt();
  await page.press('tx-refund-close');
  await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': REF });
  assert.match(page.text(), /The money went back\. The booking is still on the schedule\./);
  await page.press('tx-refund-cancel');
  assert.match(page.text(), /The CRM did not answer\./);
  readIt();
  await page.press('tx-refund-cancel');
  assert.match(page.text(), /was refunded\. .*Riley is off the list of Winter Camp/);
  assert.deepEqual(page.order(), ['refund', 'cancel', 'cancel', 'cancel'], 'one refund');
});

test('pressing twice sends one refund and one cancel, and the window stays while the cancel runs', async () => {
  let go!: (value: any) => void;
  const page = desk({ bookings: [[RILEY]], refund: [back(5150)], cancel: [() => new Promise(resolve => { go = resolve; })] });
  await page.open('51.50');
  await page.choose('r-1', 'cancel');
  await Promise.all([page.press('tx-refund-send'), page.press('tx-refund-send')]);
  assert.match(page.text(), /\$51\.50 was refunded\. .*Now the booking\. Keep this open for a moment\./);
  await page.press('tx-refund-cancel');
  await page.press('tx-refund-close');
  assert.notEqual(page.html(), '', 'it does not close in the middle');
  go(OFF);
  await page.settle();
  assert.deepEqual(page.order(), ['refund', 'cancel']);
  assert.match(page.text(), /Riley is off the list/);
});

test('somebody else was faster: off already is fine, and another day is asked about again', async () => {
  const off = desk({ bookings: [[RILEY], []], refund: [back(5150)] });
  await off.open('51.50');
  await off.choose('r-1', 'cancel');
  await off.press('tx-refund-send');
  assert.match(off.text(), /Riley was off the list of Winter Camp already\./);
  assert.deepEqual(off.order(), ['refund']);

  const now = { ...RILEY, eventId: 'e-2', what: 'Spring Camp', when: 'Monday, March 1, 2027' };
  const moved = desk({ bookings: [[RILEY], [now]], refund: [back(5150)], cancel: [OFF] });
  await moved.open('51.50');
  await moved.choose('r-1', 'cancel');
  await moved.press('tx-refund-send');
  assert.match(moved.text(), /The money went back\. The booking is still on the schedule\. .*Riley was moved to Spring Camp, Monday, March 1, 2027 meanwhile\. Press the button to cancel that one\./);
  assert.equal(moved.sent('/cancel').length, 0);
  readIt();
  await moved.press('tx-refund-cancel');
  assert.equal(moved.sent('/cancel')[0].path, '/v1/events/e-2/registrations/r-1/cancel');

  // A party that was only edited is canceled with its new version.
  const party = desk({ row: PARTY_ROW, bookings: [[PARTY], [{ ...PARTY, version: 'v2' }]], refund: [back(30767)], cancel: [no(409, 'canceled', 'This party was canceled. Nothing was changed.')] });
  await party.open('307.67');
  await party.choose('p-1', 'cancel');
  await party.press('rb-time', { 'data-id': 'p-1', 'data-to': 'closed' });
  await party.press('tx-refund-send');
  assert.equal(party.sent('/cancel')[0].body.version, 'v2');
  assert.match(party.text(), /Riley's party was canceled already\./);
});

test('a login that may not cancel it still refunds, and reads why the booking stays', async () => {
  const page = desk({ bookings: [[{ ...RILEY, mayCancel: false, why: 'Event sign-ups are turned off in the CRM right now, so this cannot be canceled here.' }]], refund: [back(5150)] });
  await page.open('51.50');
  assert.match(page.text(), /It stays on the schedule\. Event sign-ups are turned off/);
  assert.doesNotMatch(page.html(), /rb-choice/);
  await page.press('tx-refund-send');
  assert.deepEqual(page.order(), ['refund']);
});

test('tuition, the shop, a past event, and an older API: no question', async () => {
  for (const kind of ['tuition', 'retail', 'gn_retail', 'testing']) {
    const page = desk({ row: { ...ROW, kind }, refund: [back(5150)] });
    assert.doesNotMatch(await page.open('51.50'), /After the refund/, kind);
    await page.press('tx-refund-send');
    assert.equal(page.calls.some(call => call.path.endsWith('/bookings')), false, kind);
    assert.deepEqual(page.order(), ['refund']);
  }
  const past = desk({ bookings: [[]], refund: [back(5150)] });
  assert.doesNotMatch(await past.open('51.50'), /After the refund/);
  for (const page of [desk({ row: PARTY_ROW, bookings: [no(404, 'not_found', 'Not found.')], refund: [back(30767)] }), desk({ row: PARTY_ROW, refund: [back(30767)], without: true })]) {
    assert.doesNotMatch(await page.open('307.67'), /After the refund/);
    assert.match(await page.press('tx-refund-send'), /The party is still on the calendar\. Cancel it in Parties[\s\S]*Open Parties/);
  }
});

test('the booking did not load: the window says that it stays, and it can be looked up again', async () => {
  const page = desk({ bookings: [LOST, [RILEY]], refund: [back(5150)] });
  await page.open('51.50');
  assert.match(page.text(), /The booking did not load\. If you refund now, the booking stays on the schedule\. Look again/);
  await page.press('rb-again');
  assert.deepEqual(picked(page.html()), []);
  assert.match(page.html(), /data-act="rb-choice"/);
  const anyway = desk({ bookings: [LOST], refund: [back(5150)] });
  await anyway.open('51.50');
  await anyway.press('tx-refund-send');
  assert.match(anyway.text(), /was refunded\. .*The booking did not load, so it is still on the schedule\./);
});

test('camp dates: the whole payment asks for each one, and one child of it keeps its own rules', async () => {
  const part = { itemId: 'i-1', child: 'Riley Sample', name: 'Week 1', date: 'Week 1, June 7 to 11, 2027', state: 'on', paidCents: 30767, wentBackCents: 0, leftCents: 30767, owedCents: 0, mayGiveCents: 0, mayKeepCents: 30766, credit: null, openDifferenceCents: 0 };
  const row = { ...ROW, kind: 'gn_summer_camp', amountCents: 30767, refundableCents: 30767, camp: [part] };
  const spot = { kind: 'camp', id: 's-1', version: 'v1', name: 'Riley Sample', what: 'Week 1', when: 'June 7 to June 11, 2027', locationId: 'goninjaW', partCents: 30767, wentBackCents: 0, mayCancel: true, why: '' };
  const after = [[spot], [{ ...spot, version: 'v2', wentBackCents: 30767 }]];
  const start = async (page: ReturnType<typeof desk>, id: string) => {
    page.tx.page(page.ctx); await page.settle(); page.tx.page(page.ctx);
    await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': REF });
    await page.press('tx-refund-part', { 'data-id': id });
    page.fields['tx-refund-reason'] = { value: 'Sick' };
  };
  const off = desk({ row, bookings: structuredClone(after), refund: [back(30767)], cancel: [ok({ session: { id: 'x' } })] });
  await start(off, 'all');
  assert.match(await off.press('tx-refund-review'), /After the refund/);
  assert.match(off.text(), /This is only about this family\. The dates stay on for everyone else\./);
  await off.choose('s-1', 'cancel');
  await off.press('tx-refund-send');
  assert.deepEqual([off.order(), off.sent('/remove')[0].body], [['refund', 'remove'], { version: 'v2', reason: 'Refunded: Sick', giveBack: 'rule', saw: { cents: 0, credit: false } }]);

  const kept = desk({ row, bookings: structuredClone(after), refund: [back(30767)], cancel: [ok({})] });
  await start(kept, 'all');
  await kept.press('tx-refund-review');
  await kept.choose('s-1', 'keep');
  await kept.press('tx-refund-send');
  assert.deepEqual([kept.order(), kept.sent('/keep')[0].body], [['refund', 'keep'], { version: 'v2', wentBackCents: 30767 }], 'Camps does not ask again');
  assert.match(kept.text(), /Riley stays on the list of Week 1\. Close/);

  const one = desk({ row, bookings: [[spot]], refund: [back(500)] });
  await start(one, 'i-1');
  one.fields['tx-refund-amount'] = { value: '5' };
  await one.press('tx-refund-keeps');
  assert.doesNotMatch(await one.press('tx-refund-review'), /After the refund/);
  assert.match(one.text(), /Riley Sample keeps the spot/);
});

test('the refund is not in the payment history yet: the window does not say that more goes back', async () => {
  const page = desk({ row: PARTY_ROW, bookings: [[PARTY]], refund: [ok({ refunded: true, type: 'refund', amountCents: 20000, remainingCents: 10767, recorded: false, receipt: 'off' })], cancel: [ok({ refundCents: 10767, oldTimeNote: null })] });
  await page.open('200');
  await page.choose('p-1', 'cancel');
  await page.press('rb-time', { 'data-id': 'p-1', 'data-to': 'open' });
  await page.press('tx-refund-send');
  assert.match(page.text(), /Do not refund it again\. .*Riley's party is canceled\. The time is open for others\. Parties says what still goes back by the rule\. Close/);
  assert.doesNotMatch(page.text(), /\$107\.67/);
});

test('a camp child on another week now: the same payment line finds the child, and a child nobody finds was off already', async () => {
  const part = { itemId: 'i-1', child: 'Riley Sample', name: 'Week 1', date: 'Week 1, June 7 to 11, 2027', state: 'on', paidCents: 30767, wentBackCents: 0, leftCents: 30767, owedCents: 0, mayGiveCents: 0, mayKeepCents: 30766, credit: null, openDifferenceCents: 0 };
  const row = { ...ROW, kind: 'gn_summer_camp', amountCents: 30767, refundableCents: 30767, camp: [part] };
  const spot = { kind: 'camp', id: 's-1', itemId: 'i-1', version: 'v1', name: 'Riley Sample', what: 'Week 1', when: 'June 7 to June 11, 2027', locationId: 'goninjaW', partCents: 30767, wentBackCents: 0, mayCancel: true, why: '' };
  const now = { ...spot, id: 's-2', version: 'v9', what: 'Week 2', when: 'June 14 to June 18, 2027', wentBackCents: 30767 };
  const run = async (later: any[]) => {
    const page = desk({ row, bookings: [[spot], later], refund: [back(30767)], cancel: [ok({ session: { id: 'x' } })] });
    page.tx.page(page.ctx); await page.settle(); page.tx.page(page.ctx);
    await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': REF });
    await page.press('tx-refund-part', { 'data-id': 'all' });
    page.fields['tx-refund-reason'] = { value: 'Sick' };
    await page.press('tx-refund-review');
    await page.choose('s-1', 'cancel');
    await page.press('tx-refund-send');
    return page;
  };
  const moved = await run([now]);
  assert.match(moved.text(), /Riley is still on the list of Week 2\. Riley was moved to Week 2, June 14 to June 18, 2027 meanwhile\. Press the button to cancel that one\./);
  assert.deepEqual(moved.order(), ['refund']);
  readIt();
  await moved.press('tx-refund-cancel');
  assert.deepEqual([moved.sent('/remove')[0].path, moved.sent('/remove')[0].body.version], ['/v1/goninja/spots/s-2/remove', 'v9']);
  assert.match(moved.text(), /Riley is off the list of Week 2\./);
  assert.match((await run([{ ...now, itemId: 'i-2' }])).text(), /Riley was off the list of Week 1 already\./);
});

test('a tournament payment for two people: only the one it is for is asked about, on both dates of the package', async () => {
  const people = [{ lineNo: 1, name: 'Riley Sample', paidCents: 12000, wentBackCents: 0, leftCents: 12000, held: false }, { lineNo: 2, name: 'Morgan Sample', paidCents: 6000, wentBackCents: 0, leftCents: 6000, held: false }];
  const row = { ...ROW, amountCents: 18000, refundableCents: 18000, people };
  const bookings = [{ ...RILEY, lineNo: 1, what: 'Fall Invitational' }, { ...RILEY, id: 'r-3', eventId: 'e-2', lineNo: 1, what: 'Spring Invitational' }, { ...MORGAN, lineNo: 2, what: 'Fall Invitational' }];
  const page = desk({ row, bookings: [bookings], refund: [no(409, 'package_held', 'A 2-tournament package cannot be refunded after the first tournament. Nothing was sent.'), back(12000, 6000)], cancel: [OFF] });
  const start = async (id: string) => {
    await page.press('tx-refund-part', { 'data-id': id });
    page.fields['tx-refund-reason'] = { value: 'Sick' };
    page.fields['tx-refund-amount'] = { value: id === 'all' ? '180' : '120' };
    return page.press('tx-refund-review');
  };
  page.tx.page(page.ctx); await page.settle(); page.tx.page(page.ctx);
  await page.press('tx-refund', { 'data-where': 'list', 'data-index': '0', 'data-ref': REF });
  await start('all');
  assert.match(page.text(), /Morgan Sample Fall Invitational/);
  await page.press('tx-refund-back');
  await start('1');
  assert.match(page.text(), /For Riley Sample\./);
  assert.match(page.text(), /Fall Invitational.*Spring Invitational/);
  assert.doesNotMatch(page.text(), /Morgan|Only a part of the money goes back/);
  assert.deepEqual(picked(page.html()), [], 'all of the money of this person: nobody picked for them');
  await page.choose('r-1', 'cancel');
  await page.choose('r-3', 'cancel');
  await page.press('tx-refund-send');
  assert.match(page.text(), /cannot be refunded after the first tournament.*Who is this for|Who is this for.*cannot be refunded after the first tournament/, 'back where another person can be picked');
  readIt();
  await start('1');
  await page.press('tx-refund-send');
  assert.deepEqual([page.sent('/refund')[1].body.lineNo, page.sent('/refund')[1].body.takesOff], [1, ['r-1', 'r-3']]);
  assert.deepEqual(page.sent('/cancel').map(call => call.path), ['/v1/events/e-1/registrations/r-1/cancel', '/v1/events/e-2/registrations/r-3/cancel']);
});
