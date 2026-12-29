/**
 * Camps on the real staff page against the real staff API, with a pretend payment company: the switch
 * and the prices, "Book for a caller", a paid child, moving, taking off, the refund window, and what needs a look.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { full } from './live-desk-fixtures.ts';
import { addWeek, afterSchoolStudent, ask, attention, clearCamps, closeCamps, day, EARLY, family, familyCode, front, instructor, kid, later, lead, night, openCamps, owner, pay, roster, rowOf, STAFF, taken, takeOff, token } from './camps-desk.ts';
import { allowRefunds, gateway, login, pool } from './money-desk.ts';

const REAL = /^\/v1\/(goninja|staff\/me|billing|parties)/;
type Over = (method: string, path: string, body: any) => Reply | undefined | Promise<Reply | undefined>;

async function open(who: string, hash: string, over: Over = () => undefined, place = 'goninjaW', width = 1360, older: (body: any) => void = () => undefined) {
  let waiting = 0;
  const calls: { method: string; path: string; body: any }[] = [];
  const answer = async (path: string, body: any, method = 'GET', query = new URLSearchParams()): Promise<Reply> => { waiting += 1; try { return await reply(path, body, method, query); } finally { waiting -= 1; } };
  const reply = async (path: string, body: any, method: string, query: URLSearchParams): Promise<Reply> => {
    calls.push({ method, path, body });
    const said = await over(method, path, body);
    if (said) return said;
    if (REAL.test(path)) { const reply = await ask(who, method, path + (String(query) ? '?' + query : ''), body); const said = JSON.parse(JSON.stringify(reply.body)); older(said); return { status: reply.status, body: said }; }
    return full(path) as Reply;
  };
  const desk = bootDesk(hash, answer, width, '', { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: place }) });
  desk.context.setTimeout = (fn: () => void, ms = 0) => { if (ms <= 3000) fn(); return 0; }; // not the 5 second look, and a toast stays
  const cards: any[] = [];
  desk.context.Accept = { dispatchData: (data: any, done: (out: unknown) => void) => { cards.push(data); done({ messages: { resultCode: 'Ok' }, opaqueData: token }); } };
  (desk.context.Accept as any).__lvlupEnv = 'sandbox';
  const quiet = async () => { for (let still = 0; still < 3;) { await desk.settle(); still = waiting ? 0 : still + 1; if (waiting) await new Promise(resolve => setTimeout(resolve, 5)); } };
  await quiet();
  const text = () => desk.html().replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;|’/g, "'").replace(/\s+/g, ' ');
  return {
    desk, calls, cards, text, quiet, html: () => desk.html(),
    press: async (act: string, attrs: Record<string, string> = {}) => { desk.click(act, attrs); await quiet(); },
    type: async (id: string, value: string | boolean) => {
      if (typeof value === 'string') desk.typeInto(id, value);
      else desk.fire('input', { target: { id, type: 'checkbox', checked: value, value: 'on', getAttribute: (name: string) => (name === 'id' ? id : null), closest: () => null, matches: () => false, classList: { contains: () => false } } });
      await quiet();
    },
    has: (words: string | RegExp) => assert.match(text(), typeof words === 'string' ? new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : words),
    hasNo: (words: string | RegExp) => assert.doesNotMatch(text(), typeof words === 'string' ? new RegExp(words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : words),
    sent: (path: string | RegExp) => calls.filter(row => row.method !== 'GET' && (typeof path === 'string' ? row.path === path : path.test(row.path))),
  };
}
type Page = Awaited<ReturnType<typeof open>>;

/** The whole form of one new child. */
async function fill(page: Page, week: string, ref = 'k1') {
  await page.press('gc-new', { 'data-ref': ref });
  for (const [id, value] of Object.entries({ first: 'Riley', last: 'Sample', age: '9', allergies: 'Peanuts', emergencyName: 'Pat Sample', emergencyPhone: '608-555-0124', noName: 'Kai Sample' })) await page.type(`gc-${ref}-${id}`, value);
  await page.type(`gc-${ref}-date-${week}`, true);
  for (const [id, value] of Object.entries({ name: 'Jordan Sample', phone: '608-555-0123', email: 'jordan@example.test' })) await page.type('gc-b-' + id, value);
  await page.type('gc-told', true);
  await card(page);
}
async function card(page: Page, n = 1) { for (const [id, value] of Object.entries({ pan: '4111' + '1111'.repeat(3), exp: '12/39', cvv: '123', zip: '53597' })) await page.type(`gc-${id}-${n}`, value); }

before(() => openCamps('crm_gn_booking_ui'));
after(closeCamps);
beforeEach(clearCamps);

test('the switch, the prices and the dates: an owner turns booking on, a manager changes prices and dates, the desk only looks', async () => {
  await pool.query(`update gn_settings set book_weeks_on = false`);
  await pool.query(EARLY);
  const week = await addWeek({ open: false, name: 'Week 1' });
  const manager = await open(lead, '#camps');
  manager.has('Prices and booking on goninja.net');
  manager.has('Not on the website');
  await manager.press('gb-fold');
  manager.has('0 of 1 date is open for the website.');
  assert.doesNotMatch(manager.html(), /data-act="gb-switch"/);
  assert.match(manager.html(), /role="switch" aria-checked="false"[^>]*data-act="gb-open"/);
  await manager.press('gb-open', { 'data-id': week, 'data-at': 'p' });
  manager.has('1 of 1 date is open for the website.');
  manager.has('Ready. The website is off');

  await manager.press('gb-prices', { 'data-kind': 'summer_week' });
  await manager.type('gb-f-prices-0-dollars', '31x');
  await manager.press('gb-prices-save');
  manager.has('Type every price like 299 or 299.50.');
  assert.equal(manager.sent('/v1/goninja/prices').length, 0);
  await manager.type('gb-f-prices-0-dollars', '310');
  await manager.press('gb-prices-save');
  manager.has('The new prices are saved.');
  manager.has('$310.00');
  const change = manager.sent('/v1/goninja/prices')[0].body;
  assert.deepEqual([change.prices, change.early.length], [[{ from: null, cents: 31000, afterSchoolCents: null }], 2]);

  const boss = await open(owner, '#camps');
  await boss.press('gb-fold');
  await boss.press('gb-switch', { 'data-kind': 'summer_week' });
  boss.has('Turn Summer Camp on?');
  boss.has('0 of 40 kids');
  await boss.press('gb-switch-save');
  assert.equal(boss.sent('/v1/goninja/booking').length, 0, 'the box about the GymDesk lists comes first');
  await boss.type('gb-f-sure', true);
  await boss.press('gb-switch-save');
  assert.deepEqual(boss.sent('/v1/goninja/booking')[0].body, { locationId: 'goninjaW', on: { summer_week: true } });
  boss.has('On the website');

  const desk = await open(front, '#camps/' + week);
  await desk.press('gb-fold');
  assert.doesNotMatch(desk.html(), /data-act="gb-(switch|prices|open|date|waiver)"/);
  desk.has('An owner or a manager opens them.');
  desk.has('Book for a family');
  const coach = await open(instructor, '#camps/' + week);
  assert.doesNotMatch(coach.html(), /data-act="g[bc]-/);
  assert.equal(coach.calls.some(row => row.path === '/v1/goninja/booking'), false);
});

test('two managers at once: the prices of the other one are said, and the second Save is against them', async () => {
  await addWeek();
  const page = await open(lead, '#camps');
  await page.press('gb-fold');
  await page.press('gb-prices', { 'data-kind': 'summer_week' });
  const now = (await ask(owner, 'GET', `${STAFF}/booking?locationId=goninjaW`)).body.programs[0];
  await ask(owner, 'PUT', `${STAFF}/prices`, { locationId: 'goninjaW', kind: 'summer_week', was: now.version, prices: [{ from: null, cents: 32000, afterSchoolCents: null }], early: [] });
  await page.type('gb-f-prices-0-dollars', '305');
  await page.press('gb-prices-save');
  page.has('Somebody else changed these prices just now to: $320.00.');
  assert.match(page.html(), /id="gb-f-prices-0-dollars"[^>]*value="305"/);
  await page.press('gb-prices-save');
  page.has('The new prices are saved.');
  page.has('$305.00');
});

test('one date gets its own price, and an empty box puts the usual one back', async () => {
  const week = await addWeek();
  const page = await open(lead, '#camps/' + week);
  await page.press('gb-date', { 'data-id': week });
  await page.type('gb-f-dollars', '250');
  await page.press('gb-date-save');
  assert.deepEqual(page.sent(/\/price$/)[0].body, { cents: 25000, afterSchoolCents: null, was: { cents: null, afterSchoolCents: null } });
  page.has('$250.00');
  await page.press('gb-date', { 'data-id': week });
  await page.type('gb-f-dollars', '');
  await page.press('gb-date-save');
  page.has('$299.00');
});

test('Book for a caller: one new child pays by card, and the list, the price and the private link are there', async () => {
  const week = await addWeek({ name: 'Week 1' });
  const page = await open(front, '#camps/' + week);
  await page.press('gc-open', { 'data-id': week });
  page.has('Book for a family');
  assert.doesNotMatch(page.html(), /Book for a caller|Who is calling/);
  page.has('Who is booking?');
  // On the phone is one of three ways, and it is the one chosen first.
  assert.match(page.html(), /id="gc-way-phone"[^>]*aria-pressed="true"/);
  assert.match(page.html(), /id="gc-way-desk"[^>]*aria-pressed="false"/);
  page.has('They are on the phone. Read them the total before you take the card.');
  await page.press('gc-way', { 'data-way': 'wrote' });
  assert.match(page.html(), /id="gc-way-wrote"[^>]*aria-pressed="true"/);
  page.has('Never ask for a card number by email or text.');
  await page.press('gc-way', { 'data-way': 'desk' });
  page.has('They are here. Show them the total before you take the card.');
  assert.match(page.html(), /id="gc-k1-find"/);
  await page.press('gc-new', { 'data-ref': 'k1' });
  assert.match(page.html(), new RegExp(`id="gc-k1-date-${week}"[^>]*checked`), 'the date of the list is chosen already');
  page.has('Total $307.67');
  await page.press('gc-pay');
  page.has('Type the first name.');
  assert.equal(page.cards.length, 0);
  await fill(page, week);
  page.has('Take $307.67');
  await page.press('gc-pay');
  page.has('Paid. Riley is signed up');
  assert.match(page.html(), /id="gb-link"[^>]*value="https:\/\/[^"]+#[\w-]+"/);
  const sent = page.sent('/v1/goninja/orders')[0].body;
  assert.equal(sent.expectedTotalCents, 30767);
  assert.deepEqual(sent.children[0].care, { allergies: 'Peanuts', emergencyName: 'Pat Sample', emergencyPhone: '608-555-0124', mayNot: [{ name: 'Kai Sample', note: '' }] });
  assert.ok(!JSON.stringify(page.calls).includes('4111' + '1111'), 'the card number never goes to our server');
  assert.equal(page.cards[0].cardData.zip, '53597');
  assert.equal((page.desk.context.sessionStorage as any).getItem('campPay'), null);
  assert.equal(await taken(week), 1);
  await page.press('gc-list', { 'data-hash': '#camps/' + week });
  page.has('Paid by card, $307.67');
});

test('two children in one payment: the second starts with the same dates, and the 10% needs its reason', async () => {
  await pool.query(EARLY);
  const week = await addWeek({ name: 'Week 1' });
  const other = await addWeek({ name: 'Week 2', from: 67 });
  const page = await open(front, '#camps/book');
  await fill(page, week);
  await page.type('gc-k1-date-' + other, true);
  await page.press('gc-add');
  await page.press('gc-new', { 'data-ref': 'k2' });
  for (const [id, value] of Object.entries({ first: 'Rowan', last: 'Sample', age: '7' })) await page.type('gc-k2-' + id, value);
  assert.match(page.html(), new RegExp(`id="gc-k2-date-${other}"[^>]*checked`));
  await page.type('gc-k2-date-' + other, false);
  await page.press('gc-special');
  assert.match(page.html(), /id="gc-s-percent"[^>]*value="10"/);
  assert.doesNotMatch(page.html(), /data-act="gc-how"/, 'only a manager gives another price');
  page.has('$269.10');
  await page.press('gc-pay');
  page.has('Write why, in a few words.');
  await page.type('gc-s-reason', 'Emailed on Dec 28');
  await page.press('gc-pay');
  page.has('Paid. Riley and Rowan are signed up');
  const list = await roster(week);
  assert.deepEqual(list.kids.map((row: any) => [row.kid.first, row.payment.reason]), [['Riley', 'Emailed on Dec 28'], ['Rowan', 'Emailed on Dec 28']]);
  assert.equal(await taken(other), 1);
});

test('a student on file keeps what is on file, and a child in After School pays the After School price', async () => {
  const memberId = await afterSchoolStudent();
  const off = await addWeek({ kind: 'no_school_day', name: 'No School Day' });
  const page = await open(front, '#camps/book');
  await page.type('gc-k1-find', 'Casey');
  page.has('Casey Student');
  await page.press('gc-use', { 'data-ref': 'k1', 'data-at': '0' });
  page.has('Add an allergy or a pickup person');
  await page.type('gc-k1-date-' + off, true);
  page.has('After School price');
  page.has('Total $36.02');
  await page.type('gc-b-name', 'Morgan Student');
  await page.type('gc-b-email', 'morgan@example.test');
  await page.type('gc-b-phone', '608-555-0177');
  await page.type('gc-told', true);
  await card(page);
  await page.press('gc-pay');
  page.has('Paid. Casey is signed up');
  assert.equal(page.sent('/v1/goninja/orders')[0].body.children[0].memberId, memberId);
  const child = await open(front, '#camps');
  await child.press('cd-member', { 'data-id': memberId });
  child.has('Camps and Parent Night Out');
  child.has('No School Day');
  child.has('Paid by card, $36.02');
});

test('a declined card, a changed total and a lost answer never charge twice', async () => {
  const week = await addWeek();
  const page = await open(front, '#camps/book');
  await fill(page, week);
  gateway.answer = 'decline';
  await page.press('gc-pay');
  gateway.answer = 'approve';
  page.has('The card was not charged.');
  assert.match(page.html(), /id="gc-pan-2"/, 'the declined card is gone from the page');
  assert.match(page.html(), /id="gc-k1-first"[^>]*value="Riley"/);
  await pool.query(`update gn_prices set cents = 31000 where location_id = 'goninjaW' and kind = 'summer_week'`);
  await card(page, 2);
  await page.press('gc-pay');
  page.has('Take $318.99');
  page.hasNo('Paid. Riley');
  const sales = () => gateway.sent.filter(row => row.name === 'createTransactionRequest').length;
  const before = sales();
  await page.press('gc-pay');
  page.has('Paid. Riley is signed up');
  assert.equal(sales(), before + 1);
});

test('a lost answer is looked up by its key, also after the page was loaded again', async () => {
  const week = await addWeek();
  let lost = true;
  const page = await open(front, '#camps/book', async (method, path, body) => {
    if (method === 'POST' && path === '/v1/goninja/orders' && lost) { lost = false; await ask(front, method, path, body); return { status: 504, body: null }; }
    return undefined;
  });
  await fill(page, week);
  await page.press('gc-pay');
  page.has('Paid. Riley is signed up');
  assert.equal(page.sent('/v1/goninja/orders').length, 1);
  assert.equal(await taken(week), 1);

  const key = page.sent('/v1/goninja/orders')[0].body.key;
  const again = await open(front, '#camps');
  (again.desk.context.sessionStorage as any).setItem('campPay', JSON.stringify({ key, locationId: 'goninjaW' }));
  await again.press('gb-fold');
  again.has('A payment from this page has no answer yet');
  await again.press('gb-late');
  again.has('Paid. Riley is signed up');
});

test('a paid child: what was paid, what goes back today, another week, and off the list with the refund window', async () => {
  await allowRefunds();
  const week = await addWeek({ name: 'Week 1' });
  const next = await addWeek({ name: 'Week 2', from: 67 });
  await addWeek({ name: 'Week 3', from: 74, spots: 0 });
  await pay({ children: [kid([week])] });
  const spot = (await roster(week)).kids[0].spotId;
  const page = await open(owner, '#camps/' + week);
  await page.press('cd-spot', { 'data-id': spot });
  page.has('Paid by card: $307.67');
  page.has('If you take Riley off now');
  page.has('Jordan Sample');
  assert.doesNotMatch(page.html(), /id="cd-f-paidHow"/, 'a card payment is not a note somebody can change');
  await page.press('cd-move');
  assert.match(page.html(), /Week 3<\/strong><span>[^<]*Full/);
  await page.press('gb-to', { 'data-id': next });
  await page.press('gb-move-save');
  page.has('Riley Sample is on Week 2');
  page.has('Nobody is signed up yet.');
  assert.deepEqual([await taken(week), await taken(next)], [0, 1]);

  const second = await open(owner, '#camps/' + next);
  const moved = (await roster(next)).kids[0].spotId;
  await second.press('cd-spot', { 'data-id': moved });
  await second.press('cd-off');
  second.has('$307.67 goes back');
  await second.press('gb-off-save');
  second.has('Type why, in a few words.');
  await second.type('gb-f-reason', 'The family asked');
  await second.press('gb-off-save');
  second.has('Riley Sample is off the list');
  second.has('Refund $307.67');
  const refunds = () => second.calls.filter(row => row.method === 'POST' && /refund/.test(row.path)).length;
  assert.equal(refunds(), 0, 'nothing is given back by itself');
  await second.press('gb-refund-now');
  assert.match(second.html(), /data-act="tx-refund-review"/);
  assert.equal(refunds(), 0);
  await second.press('tx-refund-close');
  second.has('Still to give back: $307.67');
  assert.equal((await attention()).refundsOwed.length, 1);
});

test('less than 14 days before: no money goes back, moving is offered, and only a manager can give it back anyway', async () => {
  const soon = await addWeek({ name: 'Week 1', from: 9 });
  await addWeek({ name: 'Week 2', from: 16 });
  await pay({ children: [kid([soon])] });
  const spot = (await roster(soon)).kids[0].spotId;
  const desk = await open(front, '#camps/' + soon);
  await desk.press('cd-spot', { 'data-id': spot });
  await desk.press('cd-off');
  desk.has('No money goes back');
  desk.has('Move instead');
  assert.doesNotMatch(desk.html(), /id="gb-f-all"/);
  await desk.press('gb-off-move');
  desk.has('Move Riley Sample');
  const boss = await open(lead, '#camps/' + soon);
  await boss.press('cd-spot', { 'data-id': spot });
  await boss.press('cd-off');
  await boss.type('gb-f-all', true);
  await boss.type('gb-f-reason', 'We canceled this week');
  await boss.press('gb-off-save');
  assert.equal(boss.sent(/\/remove$/)[0].body.giveBack, 'all');
  assert.equal((await attention()).refundsOwed[0].refundCents, 30767);
});

test('needs a look: a family asks to move, on Today and on Camps, and staff answer it', async () => {
  const week = await addWeek({ name: 'Week 1' });
  const next = await addWeek({ name: 'Week 2', from: 67 });
  const paid = await pay({ children: [kid([week])] });
  const item = paid.body.confirmation.children[0].places[0].itemId;
  const code = paid.body.confirmation.familyLink.split('#')[1];
  const asked = await ask('', 'POST', `/v1/public/camp-booking/family/${code}/move`, { itemId: item, sessionId: next, note: 'Vacation' });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const today = await open(front, '#today');
  today.has("Riley Sample's family asks to move");
  today.has('Book a camp for a family');
  const page = await open(front, '#camps/' + week);
  page.has('Asks to move');
  page.has('Vacation');
  await page.press('gb-asked', { 'data-id': item });
  assert.match(page.html(), new RegExp(`data-id="${next}" aria-pressed="true"`), 'the week the family wants is chosen already');
  await page.press('gb-move-save');
  assert.equal(await taken(next), 1);
  page.hasNo("family asks to move");
});

const settledNow = () => { for (const sent of gateway.transactions.values()) sent.status = 'settledSuccessfully'; };

test('the refund window is for one child and date: it is limited to what is owed, and says so when somebody else was faster', async () => {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pay({ children: [kid([one, two])] });
  settledNow();
  const row = (await roster(two)).kids[0];
  await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Vacation' });
  const mine = await open(owner, '#camps'), other = await open(owner, '#camps');
  await mine.press('gb-refund', { 'data-id': row.spotId });
  mine.has('Up to $307.67');
  await mine.type('tx-refund-amount', '400');
  await mine.press('tx-refund-review');
  mine.has('The most you can give back is $307.67');
  await mine.type('tx-refund-amount', '307.67');
  await mine.press('tx-refund-review');
  await mine.press('tx-refund-send');
  mine.has('$307.67 was refunded');
  assert.equal(mine.sent(/\/refund$/)[0].body.itemId, row.payment.itemId);
  // The other page still shows the line from before.
  other.has('Still to give back: $307.67');
  await other.press('gb-refund', { 'data-id': row.spotId });
  other.has('Nothing is owed for this any more. It was already given back');
  other.hasNo('Up to $');
  assert.equal(other.sent(/\/refund$/).length, 0);
});

test('the money went back and the child is on the list: Keep, or Take off', async () => {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pay({ children: [kid([one, two])] });
  settledNow();
  const [a, b] = [(await roster(one)).kids[0], (await roster(two)).kids[0]];
  await ask(owner, 'POST', `/v1/billing/payments/${a.payment.paymentRef}/refund`, { confirm: true, amountCents: 61534, reason: 'We canceled', idempotencyKey: 'refund-ui-press-1' });
  const page = await open(front, '#camps');
  page.has('Is Riley Sample still coming?');
  page.has('The money went back');
  await page.press('gb-keep', { 'data-id': a.spotId });
  page.has('Riley Sample stays on the list.');
  await page.press('gb-off-back', { 'data-id': b.spotId });
  page.has('Take off Riley Sample');
  page.has('$307.67 was already given back. Nothing more goes back.');
  await page.type('gb-f-reason', 'Not coming');
  await page.press('gb-off-save');
  page.hasNo('still coming?');
  assert.deepEqual([await taken(one), await taken(two), (await attention()).moneyBack], [1, 0, []]);
});

test('taken off by mistake: Put back, or Move to another date, on the list of who was taken off', async () => {
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pay({ children: [kid([one])] });
  const off = async () => { const row = (await roster(one)).kids[0]; await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Vacation' }); return row.spotId; };
  let spot = await off();
  const page = await open(front, '#camps/' + one);
  page.has('Taken off the list (1)');
  await page.press('gb-back', { 'data-id': spot, 'data-from': one });
  page.has('Put Riley Sample back?');
  page.has('The $307.67 is then not given back.');
  await page.press('gb-back-save');
  page.has('Riley Sample is on Week 1');
  assert.deepEqual([await taken(one), (await attention()).refundsOwed], [1, []]);
  spot = await off();
  const next = await open(front, '#camps/' + one);
  await next.press('gb-back-move', { 'data-id': spot, 'data-from': one });
  next.has('Another date for Riley Sample');
  await next.press('gb-to', { 'data-id': two });
  await next.press('gb-back-save');
  assert.deepEqual([await taken(one), await taken(two), next.sent(/\/back$/)[0].body.sessionId], [0, 1, two]);
  assert.ok(!(await open(instructor, '#camps/' + one)).html().includes('data-act="gb-back"'));
});

test('typed online by somebody else: shown as not confirmed on the list, at the door, and on Today, until a parent on file was asked', async () => {
  await afterSchoolStudent();
  const day1 = await addWeek({ kind: 'no_school_day', from: 0, name: 'No School Day Camp' });
  await pool.query(`update gn_session_days set on_day = $2 where session_id = $1`, [day1, day(1)]);
  const care = { allergies: '', noAllergies: true, emergencyName: 'Sam Stranger', emergencyPhone: '608-555-0166', pickup: [{ name: 'Sam Stranger', phone: '608-555-0166', relation: 'Uncle' }], mayNot: [{ name: 'Morgan Student', note: 'Court order' }] };
  const paid = await pay({ children: [kid([day1], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care })], buyer: { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0177' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  await pool.query(`update gn_session_days set on_day = $2 where session_id = $1`, [day1, day(0)]);
  (await open(front, '#today')).has('Confirm what was typed online about Casey Student');
  const page = await open(front, '#camps/' + day1);
  page.has('Sam Stranger typed: Sam Stranger (Uncle) can pick up. Morgan Student (“Court order”) may NOT pick up. Emergency contact Sam Stranger');
  page.has('Not confirmed Sam Stranger May NOT: Morgan Student (“Court order”)');
  page.has('Morgan Student (parent)');
  const id = (await attention()).told[0].orderKidId;
  const spot = (await roster(day1)).kids[0].spotId;
  await page.press('gk-here', { 'data-key': 'session-' + spot });
  await new Promise(resolve => setTimeout(resolve, 750)); // the second tap of a double tap does nothing
  await page.press('gk-pick', { 'data-key': 'session-' + spot });
  page.has('Typed online, not confirmed: Sam Stranger (Uncle) can pick up');
  page.has('Ask a manager before a person named here takes Casey.');
  assert.ok(!page.html().includes('data-name="Sam Stranger"'), 'no button that releases with one press');
  page.has('Named online as may NOT pick up. Ask a manager first.');
  // The button of the mother asks first what was checked, and nobody is told to call her about it.
  await page.press('gk-by', { 'data-name': 'Morgan Student' });
  page.has("Somebody typed online that Morgan Student may NOT pick up Casey. They wrote: “Court order”. Ask a manager first.");
  page.has('What did you check?');
  page.hasNo('Call Morgan Student');
  await page.press('gk-check-save');
  page.has('Write what you checked, and with whom. Nothing was saved.');
  assert.equal(page.sent(/\/left$/).length, 1, 'an empty answer is not sent');
  await page.type('gk-check-what', 'Read the court paper from May');
  await page.type('gk-check-who', 'Miranda Manager');
  await page.press('gk-check-save');
  assert.deepEqual(page.sent(/\/left$/)[1].body, { name: 'Morgan Student', parentSaidYes: false, checked: { what: 'Read the court paper from May', with: 'Miranda Manager' } });
  page.has('Checked: Read the court paper from May, with Miranda Manager');
  await page.press('gb-told', { 'data-id': id });
  page.has('No other parent is on file. Ask a manager.');
  page.hasNo('Morgan Student: (608) 555-0177');
  page.has('is a parent on file. Ask an owner first');
  assert.match(page.html(), /data-act="gb-told-use" disabled/);
  await page.type('gb-f-use-payer', true);
  assert.match(page.html(), /data-act="gb-told-use" disabled/, 'not before the box about the call');
  await page.type('gb-f-asked', true);
  await page.press('gb-told-use');
  page.has('Write what you checked about Morgan Student, and with whom. Nothing was saved.');
  assert.equal(page.sent(/\/told\//).length, 0);
  await page.type('gb-f-what', 'There is no court paper');
  await page.type('gb-f-with', 'Miranda Manager');
  await page.press('gb-told-use');
  assert.deepEqual(page.sent(/\/told\//)[0].body.checked, { what: 'There is no court paper', with: 'Miranda Manager' });
  assert.deepEqual(page.sent(/\/told\//)[0].body.use, ['payer']);
  page.hasNo('Not confirmed');
  const { kid: casey } = (await roster(day1)).kids[0];
  assert.deepEqual([casey.pickup.map((one: any) => one.name), casey.mayNot, casey.told], [['Sam Stranger'], [], []]);
});

test('Book for a caller says that "Dad" stops nobody before anything is sent', async () => {
  const page = await open(front, '#camps/book'), week = await addWeek({ name: 'Week 1' });
  const next = await open(front, '#camps/book');
  await fill(next, week);
  next.has('First and last name');
  const { isFullName } = await import('../src/gn-words.ts'), half = (next.desk.context.CrmGnKid as any).halfName;
  // The page stops what is surely no name. It never stops one the server takes.
  for (const name of ['Dad', 'Avery’s dad', 'Uncle Bob', 'Pat E.', 'Father of Avery', 'Anyone else', 'His parents', 'Grandpa Sample', '']) assert.deepEqual([half(name), isFullName(name)], [true, false], name);
  for (const name of ['Uncle Bob Sample', 'Pat O’Brien', 'Zoë Sample', 'Sample, Pat', 'Pat Sample Jr.', 'Jo Ma', 'Łucja Øster', 'Marc Parent', 'Son Tran', 'My Nguyen', 'The Nguyen', 'Maxine Friend', 'Pat White', 'Heung Son', 'Guy Brown', 'Dad Bob Sample']) assert.deepEqual([half(name), isFullName(name)], [false, true], name);
  await next.type('gc-k1-noName', 'Dad');
  await next.press('gc-pay');
  next.has('cannot stop anybody at the door');
  assert.deepEqual([next.sent(/\/orders$/).length, next.cards.length, page.cards.length], [0, 0, 0]);
});

/** The payment history of an owner, and the Refund button of its only payment. */
const money = async (older?: (body: any) => void) => { const page = await open(owner, '#billing', undefined, 'goninjaW', 1360, older); await page.press('money-view', { 'data-view': 'transactions' }); return page; };
const refundOf = (page: Page) => { const tag = page.html().match(/<button[^>]*data-act="tx-refund"[^>]*>/)?.[0] ?? ''; return Object.fromEntries([...tag.matchAll(/(data-(?:where|index|ref))="([^"]*)"/g)].map(found => [found[1], found[2]])); };

test('the refund window of Billing says what went back, for whom, and which child the rest is for', async () => {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pay({ children: [kid([one, two])] });
  settledNow();
  const row = (await roster(two)).kids[0];
  const whole = await money();
  const window = (page: Page) => page.press('tx-refund', refundOf(page));
  await window(whole);
  whole.has('Which child is this for?');
  whole.has('Still on the list. $307.67 is for this child.');
  whole.has('The whole payment $615.34');
  assert.doesNotMatch(whole.html(), /id="tx-refund-amount"/, 'nothing is chosen for the person: a part for one child, or the whole payment');

  await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Vacation' });
  const owed = await money();
  await window(owed);
  owed.has('Off the list. $307.67 is still to give back.');
  assert.match(owed.html(), /id="tx-refund-amount"[^>]*value="307\.67"/);
  await owed.type('tx-refund-reason', 'Vacation');
  await owed.press('tx-refund-review');
  owed.has(/For Riley Sample, Week 2/);
  await owed.press('tx-refund-send');
  assert.equal(owed.sent(/\/refund$/)[0].body.itemId, row.payment.itemId);

  // Before, the rest was offered with $307.67 filled in and no word about whose it is.
  const rest = await money();
  await window(rest);
  rest.has('$307.67 of this payment went back already.');
  // An owner or a manager can give a part for the one who still comes. Nothing is filled in.
  rest.has('Still on the list. $307.67 is for this child. You can give back a part, and the child keeps the spot.');
  assert.doesNotMatch(rest.html(), /id="tx-refund-amount"/);
  // With an API from before nothing can be chosen, and the window says what to do.
  const older = await money(body => { for (const one of body.transactions ?? []) for (const line of one.camp ?? []) delete line.mayKeepCents; });
  await window(older);
  older.has('Nothing can go back now');
  older.has('take the child off on the Camps page first');
  assert.doesNotMatch(older.html(), /data-act="tx-refund-review"/);
});

test('a cheaper week: after the move a manager gives the difference back in one go, and the child keeps the spot', async () => {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pool.query(`update gn_sessions set price_cents = 20000 where id = $1`, [two]);
  await pay({ children: [kid([one])] });
  settledNow();
  const { spotId } = (await roster(one)).kids[0];
  const page = await open(lead, '#camps/' + one);
  await page.press('cd-spot', { 'data-id': spotId });
  await page.press('cd-move');
  await page.press('gb-to', { 'data-id': two });
  await page.press('gb-move-save');
  page.has(/costs \$99\.00 less than was paid\. Nothing was given back\. If you agreed to give it back, do it here\. Riley Sample keeps the spot\./);
  await page.press('gb-part-now');
  assert.match(page.html(), /id="tx-refund-amount"[^>]*value="99\.00"/);
  assert.match(page.html(), /role="checkbox" aria-checked="true"[^>]*data-act="tx-refund-keeps"/);
  page.has('Riley Sample keeps the spot');
  await page.press('tx-refund-review');
  page.has('Riley Sample keeps the spot and stays on the list.');
  page.hasNo('You give it back anyway');
  assert.equal(page.sent(/\/refund$/).length, 0, 'a person presses it');
  await page.press('tx-refund-send');
  const { itemId, amountCents, keepsSpot, anyway, everybody } = page.sent(/\/refund$/)[0].body;
  assert.deepEqual([itemId, amountCents, keepsSpot, anyway, everybody], [(await roster(two)).kids[0].payment.itemId, 9900, true, undefined, undefined]);
  page.has('$99.00 was refunded.');
  await page.press('tx-refund-close');
  page.hasNo('Is Riley Sample still coming?');
  assert.deepEqual([await taken(two), (await attention()).moneyBack], [1, []]);
});

test('two managers have the window for one price difference open: the second reads what went back meanwhile, and gives nothing', async () => {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pool.query(`update gn_sessions set price_cents = 20000 where id = $1`, [two]);
  await pay({ children: [kid([one])] });
  settledNow();
  const first = (await roster(one)).kids[0];
  await ask(owner, 'POST', `${STAFF}/spots/${first.spotId}/move`, { version: first.version, sessionId: two });
  const { spotId } = (await roster(two)).kids[0], pages = [await open(lead, '#camps/' + two), await open(owner, '#camps/' + two)];
  for (const page of pages) {
    await page.press('cd-spot', { 'data-id': spotId });
    await page.press('cd-part');
    assert.match(page.html(), /id="tx-refund-amount"[^>]*value="99\.00"/);
    page.has('The new date costs less');
    await page.press('tx-refund-review');
  }
  await pages[0].press('tx-refund-send');
  pages[0].has('$99.00 was refunded.');
  await pages[1].press('tx-refund-send');
  assert.deepEqual(pages[1].sent(/\/refund$/).map(call => [call.body.wentBackCents, call.body.keptFor]), [[0, 'difference']]);
  pages[1].has('$99.00 went back meanwhile. Look again.');
  assert.doesNotMatch(pages[1].html(), /id="tx-refund-amount"[^>]*value="99\.00"/);
  assert.deepEqual([(await roster(two)).kids[0].payment.wentBackCents, gateway.moneySent().length], [9900, 2]);
  // Who still means it reads on the last step that something went back already.
  pages[1].hasNo('The new date costs less');
  assert.match(pages[1].html(), /id="tx-refund-reason"[^>]*value=""/);
  await pages[1].type('tx-refund-amount', '10.00');
  await pages[1].type('tx-refund-reason', 'Emailed on Dec 28');
  await pages[1].press('tx-refund-review');
  pages[1].has(/\$99\.00 already went back/);
  await pages[1].press('tx-refund-send');
  assert.deepEqual([pages[1].sent(/\/refund$/)[1].body.wentBackCents, (await roster(two)).kids[0].payment.wentBackCents], [9900, 10900]);
});

/** The night starts in this many hours now, by the clock in Wisconsin. */
async function startsIn(id: string, hours: number) {
  const wall = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', ...options }).format(new Date(Date.now() + hours * 3_600_000));
  await pool.query(`update gn_session_days set on_day = $2, start_time = $3::time, end_time = null where session_id = $1`, [id, wall({ year: 'numeric', month: '2-digit', day: '2-digit' }), wall({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })]);
}
/** Riley paid for a night when it was weeks away. Now it starts in 20 hours. */
async function paidNight() {
  const id = await addWeek({ kind: 'parent_night_out', name: 'Night one' }), paid = await pay({ children: [kid([id])] });
  assert.equal(paid.body.status, 'paid', JSON.stringify(paid.body.error));
  await startsIn(id, 20);
  return id;
}
test('a night in less than 24 hours: the desk reads that a free credit comes, takes the child off, and uses it for the next night', async () => {
  const soon = await paidNight(), next = await addWeek({ kind: 'parent_night_out', name: 'Night two' });
  const { spotId } = (await roster(soon)).kids[0], desk = await open(front, '#nights/' + soon);
  await desk.press('cd-spot', { 'data-id': spotId });
  desk.has(/less than 24 hours, so no money goes back\. The family gets one free credit for another Parent Night Out date\./);
  await desk.press('cd-off');
  desk.has('No money, but one free credit');
  assert.doesNotMatch(desk.html(), /id="gb-f-all"/);
  desk.hasNo('Move instead');
  await desk.type('gb-f-reason', 'Riley is sick');
  await desk.press('gb-off-save');
  desk.has('Use the credit now');
  const credit = (await ask(front, 'GET', `${STAFF}/credits`)).body.credits[0];
  await desk.press('gb-credit', { id: 'gb-credit-now', 'data-id': credit.id });
  desk.has('A free date for Riley Sample');
  assert.doesNotMatch(desk.html(), new RegExp('id="gb-to-' + soon), 'not the date it came from');
  await desk.press('gb-to', { 'data-id': next });
  await desk.press('gb-credit-save');
  desk.has('Nothing was charged.');
  const there = await open(front, '#nights/' + next);
  there.has('With a free credit');
  assert.deepEqual([await taken(next), await taken(soon), gateway.moneySent().length], [1, 0, 1]);
});

test('a credit that waits: it is on the list of free credits, and a manager ends it and gives the money instead', async () => {
  const soon = await paidNight();
  await allowRefunds();
  settledNow();
  const row = (await roster(soon)).kids[0];
  await ask(front, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Riley is sick' });
  const boss = await open(lead, '#nights/' + soon);
  boss.has('1 kid has one free date');
  await boss.press('gb-credits');
  boss.has(/One free Parent Night Out date, from \w{3},? \w{3} \d/);
  const credit = (await ask(lead, 'GET', `${STAFF}/credits`)).body.credits[0];
  await boss.press('gb-credit-end', { 'data-id': credit.id });
  await boss.type('gb-f-money', true);
  await boss.press('gb-credit-end-save');
  boss.has('Type why, in a few words.');
  await boss.type('gb-f-reason', 'The family moves away');
  await boss.press('gb-credit-end-save');
  boss.has('The credit ended');
  await boss.press('gb-refund-now');
  await boss.press('tx-refund-review');
  await boss.press('tx-refund-send');
  boss.has('$36.02 was refunded.');
});

test('taken off after the start: a manager gives the credit from the list, the desk cannot', async () => {
  const night = await paidNight();
  await pool.query(`update gn_session_days set on_day = $2 where session_id = $1`, [night, day(-1)]);
  const row = (await roster(night)).kids[0];
  assert.equal((await ask(front, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Did not come' })).status, 200);
  const desk = await open(front, '#nights/' + night), boss = await open(lead, '#nights/' + night);
  assert.doesNotMatch(desk.html(), /data-act="gb-credit-give"/);
  const [, version] = boss.html().match(/data-act="gb-credit-give"[^>]*data-version="([^"]+)"/) ?? boss.html().match(/data-version="([^"]+)"[^>]*data-act="gb-credit-give"/)!;
  await boss.press('gb-credit-give', { 'data-id': row.spotId, 'data-from': night, 'data-name': 'Riley Sample', 'data-version': version });
  await boss.type('gb-f-reason', 'Riley was sick, the mom called');
  await boss.press('gb-credit-give-save');
  boss.has('Riley Sample has one free credit now.');
  assert.equal((await ask(front, 'GET', `${STAFF}/credits`)).body.credits.length, 1);
});

test('a long note about a child is short on the list, under the allergies, and one press shows all of it', async () => {
  const week = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([week])] });
  await pool.query(`update gn_kids set note = $1`, ['Inhaler in the bag\nTyped online by Lee Sample about Rob Hood, who may NOT pick up: He may come on Fridays\nThe last words of it']);
  const page = await open(front, '#camps/' + week), { kid: child } = (await roster(week)).kids[0];
  page.has('Inhaler in the bag');
  assert.doesNotMatch(page.html().split('class="gn-print')[0], /The last words of it/);
  assert.equal(page.html().indexOf('Peanuts') < page.html().indexOf('Inhaler in the bag'), true, 'the allergy is above the note');
  await page.press('gk-note', { 'data-id': child.kidId });
  assert.match(page.html().split('class="gn-print')[0], /The last words of it/);
  page.has('Show less');
});

test('two notes about one person who may NOT pick up: the lists say the name once, and the page of the child shows both notes', async () => {
  const week = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([week])] });
  await pool.query(`update gn_kids set may_not = $1`, [JSON.stringify([{ name: 'Rob Hood', note: 'Court paper' }, { name: 'rob hood', note: 'Drives a red car' }, { name: 'Terry Stranger', note: '' }])]);
  const page = await open(front, '#camps/' + week), { spotId } = (await roster(week)).kids[0];
  assert.equal(page.html().split('May NOT pick up: Rob Hood, Terry Stranger').length - 1, 2, 'the list and the paper');
  page.hasNo(/Rob Hood, rob hood/i);
  await page.press('cd-facts', { 'data-id': spotId });
  assert.match(page.html(), /value="Court paper"/);
  assert.match(page.html(), /value="Drives a red car"/);
});

test('a child under 7: the desk reads it, and books the child all the same', async () => {
  const night = await addWeek({ kind: 'parent_night_out', name: 'Night one' }), page = await open(front, '#nights/book');
  await page.press('gc-new', { 'data-ref': 'k1' });
  await page.type('gc-k1-first', 'Uma');
  await page.type('gc-k1-last', 'Young');
  await page.type('gc-k1-age', '5');
  await page.type(`gc-k1-date-${night}`, true);
  page.has('Uma is under 7. The website books from age 7. You can add Uma here.');
  page.has(/24 hours or more before the start time/);
  page.hasNo('14 or more days');
});

test('the front desk moves to a cheaper week: it reads who can give the difference back, and has no button for it', async () => {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pool.query(`update gn_sessions set price_cents = 20000 where id = $1`, [two]);
  await pay({ children: [kid([one])] });
  settledNow();
  const page = await open(front, '#camps/' + one);
  await page.press('cd-spot', { 'data-id': (await roster(one)).kids[0].spotId });
  assert.doesNotMatch(page.html(), /data-act="cd-part"/);
  await page.press('cd-move');
  await page.press('gb-to', { 'data-id': two });
  await page.press('gb-move-save');
  page.has('An owner or a manager can give it back on this list, and Riley Sample keeps the spot.');
  assert.doesNotMatch(page.html(), /data-act="gb-part-now"/);
});

test('the early price given later: a part for the child on the list, with the amount, the reason and the choice said by a person', async () => {
  await allowRefunds();
  const week = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([week])] });
  settledNow();
  const row = (await roster(week)).kids[0], page = await open(lead, '#camps/' + week);
  await page.press('cd-spot', { 'data-id': row.spotId });
  await page.press('cd-part');
  assert.match(page.html(), /id="tx-refund-amount"[^>]*value=""/);
  await page.type('tx-refund-amount', '307.67');
  await page.type('tx-refund-reason', 'Emailed on Dec 28');
  await page.press('tx-refund-review');
  page.has('The most you can give back is $307.66 while the child keeps the spot.');
  await page.type('tx-refund-amount', '29.90');
  await page.press('tx-refund-keeps');
  await page.press('tx-refund-review');
  page.has('Check the box: Riley Sample keeps the spot.');
  await page.press('tx-refund-keeps');
  assert.match(page.html(), /id="tx-refund-amount"[^>]*value="29\.90"/);
  await page.press('tx-refund-review');
  await page.press('tx-refund-send');
  assert.deepEqual([page.sent(/\/refund$/)[0].body.keepsSpot, (await roster(week)).kids[0].payment.wentBackCents], [true, 2990]);
  // In Billing the same child can be chosen, and the box is not checked for the person.
  const billing = await money();
  await billing.press('tx-refund', refundOf(billing));
  await billing.press('tx-refund-part', { 'data-id': row.payment.itemId });
  assert.match(billing.html(), /role="checkbox" aria-checked="false"[^>]*data-act="tx-refund-keeps"/);
});

test('two children to give back: one is chosen first, and the amount follows', async () => {
  await allowRefunds();
  const week = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([week]), kid([week], { ref: 'b', first: 'Avery' })] });
  settledNow();
  for (const row of (await roster(week)).kids) await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Vacation' });
  const page = await money(), row = (await ask(owner, 'GET', '/v1/billing/transactions?limit=50')).body.transactions[0];
  await page.press('tx-refund', refundOf(page));
  assert.doesNotMatch(page.html(), /id="tx-refund-amount"/);
  await page.press('tx-refund-part', { 'data-id': row.camp[1].itemId });
  assert.match(page.html(), /id="tx-refund-amount"[^>]*value="307\.67"/);
  await page.press('tx-refund-part', { 'data-id': 'all' });
  assert.match(page.html(), /id="tx-refund-amount"[^>]*readonly[^>]*value="615\.34"/);
});

test('a week taken off too late while another one still comes: a manager chooses that child, and the window says it is given anyway', async () => {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), late = await addWeek({ name: 'Week 2', from: 10 });
  await pay({ children: [kid([one, late])] });
  settledNow();
  const row = (await roster(late)).kids[0];
  await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Sick' });
  const page = await money();
  await page.press('tx-refund', refundOf(page));
  page.has('Off the list. By the rule nothing goes back. You can still give back $307.67.');
  page.has('Still on the list. $307.67 is for this child.');
  assert.doesNotMatch(page.html(), /id="tx-refund-amount"/, 'nobody is chosen for the person: not the whole payment, and not this child');
  await page.press('tx-refund-part', { 'data-id': row.payment.itemId });
  assert.match(page.html(), /id="tx-refund-amount"[^>]*value="307\.67"/);
  await page.type('tx-refund-reason', 'The grandmother died');
  await page.press('tx-refund-review');
  page.has('By the rule nothing goes back for this child. You give it back anyway.');
  await page.press('tx-refund-send');
  const sent = page.sent(/\/refund$/)[0].body;
  assert.deepEqual([sent.itemId, sent.anyway, sent.everybody, sent.amountCents], [row.payment.itemId, true, undefined, 30767]);
  page.has('$307.67 was refunded.');
});

test('the whole payment, chosen on purpose: the page says that it is for everybody', async () => {
  await allowRefunds();
  await pay({ children: [kid([await addWeek({ name: 'Week 1' }), await addWeek({ name: 'Week 2', from: 67 })])] });
  settledNow();
  const page = await money();
  await page.press('tx-refund', refundOf(page));
  await page.press('tx-refund-part', { 'data-id': 'all' });
  await page.type('tx-refund-reason', 'The camp is not held');
  await page.press('tx-refund-review');
  page.has('After the refund');
  await page.press('tx-refund-send');
  page.has("Choose what happens to Riley's booking first. Nothing was sent.");
  assert.equal(page.sent(/\/refund$/).length, 0);
  const [one, two] = [...page.html().matchAll(/data-act="rb-choice" data-id="([^"]+)" data-to="cancel"/g)].map(found => found[1]);
  await page.press('rb-choice', { 'data-id': one, 'data-to': 'cancel' });
  await page.press('rb-choice', { 'data-id': two, 'data-to': 'keep' });
  await page.press('tx-refund-send');
  const sent = page.sent(/\/refund$/)[0].body;
  assert.deepEqual([sent.everybody, sent.itemId, sent.anyway], [true, undefined, undefined]);
  page.has('$615.34 was refunded.');
  page.has('Riley is off the list of Week 1. The spot is open again. Riley stays on the list of Week 2.');
  assert.deepEqual([page.sent(/\/remove$/).length, page.sent(/\/keep$/).length], [1, 1]);
  assert.deepEqual((await pool.query(`select s.name, p.status, p.refund_due_cents from gn_spots p join gn_sessions s on s.id = p.session_id order by s.name`)).rows, [
    { name: 'Week 1', status: 'off', refund_due_cents: 0 }, { name: 'Week 2', status: 'on', refund_due_cents: null }]);
  const asked = await attention();
  assert.deepEqual([asked.moneyBack, asked.refundsOwed], [[], []], 'nobody is asked again whether Riley comes to Week 2, and nothing more is owed for Week 1');
});

/** The refund window for a child on Week 1, answered, and then a school lead moves the child to Week 2. */
async function movedMeanwhile(choice: 'cancel' | 'keep') {
  await allowRefunds();
  const one = await addWeek({ name: 'Week 1' }), two = await addWeek({ name: 'Week 2', from: 67 });
  await pay({ children: [kid([one])] });
  settledNow();
  const page = await money();
  await page.press('tx-refund', refundOf(page));
  await page.press('tx-refund-part', { 'data-id': 'all' });
  await page.type('tx-refund-reason', 'Sick');
  await page.press('tx-refund-review');
  await page.press('rb-choice', { 'data-id': page.html().match(/data-act="rb-choice" data-id="([^"]+)"/)![1], 'data-to': choice });
  const row = (await roster(one)).kids[0];
  assert.equal((await ask(lead, 'POST', `${STAFF}/spots/${row.spotId}/move`, { version: row.version, sessionId: two })).status, 200);
  await page.press('tx-refund-send');
  return { page, one, two };
}

test('a child was moved to another week while the refund window was open: the window says where the child is, and cancels only when somebody presses again', async () => {
  const { page, one, two } = await movedMeanwhile('cancel');
  page.has('The money went back. The booking is still on the schedule.');
  page.has(/Riley is still on the list of Week 2\. Riley was moved to Week 2, .* meanwhile\. Press the button to cancel that one\./);
  page.hasNo('was off the list');
  assert.deepEqual([page.sent(/\/remove$/).length, await taken(two)], [0, 1]);
  await new Promise(resolve => setTimeout(resolve, 750)); // the second tap of a double tap does nothing
  await page.press('tx-refund-cancel');
  page.has('Riley is off the list of Week 2. The spot is open again.');
  assert.deepEqual([page.sent(/\/refund$/).length, page.sent(/\/remove$/).length, await taken(one), await taken(two)], [1, 1, 0, 0]);
  const asked = await attention();
  assert.deepEqual([asked.moneyBack, asked.refundsOwed], [[], []]);
});

test('moved meanwhile, and the child still comes: the window names the new week, and Camps does not ask', async () => {
  const { page, two } = await movedMeanwhile('keep');
  page.has('Riley stays on the list of Week 2. Close');
  assert.deepEqual([await taken(two), (await attention()).moneyBack], [1, []]);
});

test('the first camp is over: a manager finds the list and gives another week, the desk does not', async () => {
  const [one, two] = [await addWeek({ name: 'Week 1' }), await addWeek({ name: 'Week 2', from: 67 })];
  await pay({ children: [kid([one])] });
  await pool.query(`update gn_session_days set on_day = on_day - 70 where session_id = $1`, [one]);
  const page = await open(lead, '#camps'), { spotId } = (await roster(one)).kids[0];
  await page.press('cd-past');
  page.has(/Week 1 .* 1 kid/);
  assert.match(page.html(), new RegExp(`data-act="cd-open" data-id="${one}"`));
  const list = await open(lead, '#camps/' + one);
  await list.press('cd-spot', { 'data-id': spotId });
  await list.press('cd-move');
  await list.press('gb-to', { 'data-id': two });
  await list.press('gb-move-save');
  assert.deepEqual([await taken(one), await taken(two)], [0, 1]);
  const desk = await open(front, '#camps/' + one);
  assert.doesNotMatch(desk.html() + (await open(front, '#camps')).html(), /data-act="cd-(move|past)"/);
});

test('a refund on its way: no date is given, and the line says why', async () => {
  const one = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([one])] });
  const row = { orderId: 'o', itemId: 'i', child: 'Riley Sample', wanted: 'Week 1', why: 'It was full', paidCents: 30767, buyerName: 'Jordan Sample', buyerPhone: '(608) 555-0123', kind: 'summer_week', canRefund: false, canGive: false, waitingNote: 'A refund for this is on its way. Wait until it is done.' };
  const real = (await ask(owner, 'GET', `${STAFF}/booking?locationId=goninjaW`)).body;
  const held = await open(owner, '#camps', (method, path) => (method === 'GET' && path === '/v1/goninja/booking' ? { status: 200, body: { ...real, attention: { ...real.attention, withoutPlace: [row] } } } : undefined));
  held.has('A refund for this is on its way. Wait until it is done.');
  assert.match(held.html(), /data-act="gb-place-kid"[^>]*disabled/);
});

test('somebody tried to book a child who is on the date: the desk sees who, and opens booking again', async () => {
  const week = await addWeek({ name: 'Week 1' }), next = await addWeek({ name: 'Week 2', from: 67 });
  await pay({ children: [kid([week])] });
  const sam = { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0123' };
  assert.equal((await pay({ children: [kid([week])], buyer: sam })).status, 402);
  const page = await open(front, '#camps');
  page.has('Somebody tried to book Riley Sample again online');
  page.has('Typed by Sam Stranger, (608) 555-0123, sam@example.test');
  page.has('Call the parent on file, not the number typed here.');
  const [{ id }] = (await attention()).bookStops;
  await page.press('gb-stop-open', { 'data-id': id });
  page.has('Families can book Riley Sample online again.');
  page.hasNo('Somebody tried to book');
  assert.equal((await pay({ children: [kid([next])] })).status, 200);
});

test('the child is on the date no more: the desk reads that, not that the child is there, and one press puts it away', async () => {
  const week = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([week])] });
  assert.equal((await pay({ children: [kid([week])], buyer: { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0123' } })).status, 402);
  const row = (await roster(week)).kids[0];
  await ask(owner, 'POST', `${STAFF}/spots/${row.spotId}/remove`, { version: row.version, reason: 'Sick' });
  const page = await open(front, '#camps');
  page.has('Riley is on no list for this.');
  page.has('The website books for this child again.');
  page.hasNo('It was the family');
  page.hasNo('is on this date already');
  const [{ id }] = (await attention()).bookStops;
  await page.press('gb-stop-open', { 'data-id': id });
  page.hasNo('Somebody tried to book');
});

test('the date is over and another child has the name: the question is still there, with the button that answers it', async () => {
  await afterSchoolStudent();
  const week = await addWeek({ name: 'Week 1' }), care = { ...kid([]).care, mayNot: [{ name: 'Morgan Student', note: 'Court order' }] };
  await pay({ children: [kid([week], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care })], buyer: { name: 'Jamie Student', email: 'jamie@example.test', phone: '608-555-0166' } });
  await pool.query(`update gn_session_days set on_day = on_day - 90 where session_id = $1`, [week]);
  const page = await open(owner, '#camps'), [look] = (await attention()).told;
  page.has('There is another Casey Student on file');
  page.has('The date is over, or the child was taken off. The name still needs an answer');
  await page.press('gb-pair', { 'data-id': look.orderKidId });
  page.has('Is this one child?');
  page.has('Morgan Student (“Court order”) may NOT pick up');
  await page.press('gk-same-no');
  page.has('Typed online: Morgan Student may NOT pick up');
  await page.press('gk-same-no');
  page.hasNo('There is another Casey Student on file');
});

test('the waiver of a stranger is a line of its own on the list and in the answer window', async () => {
  await pool.query(`update gn_settings set waiver_text = $1, waiver_version = '2026-12-26-vtest' where location_id = 'goninjaW'`, ['I know what my child does at Go Ninja, and I agree to it. '.repeat(6)]);
  await afterSchoolStudent();
  const week = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([week], { first: 'Casey', last: 'Student', birthDate: '2017-09-01', care: { ...kid([]).care, pickup: [] } })], buyer: { name: 'Sam Stranger', email: 'sam@example.test', phone: '608-555-0177' }, waiver: { agreed: true, version: '2026-12-26-vtest', signerName: 'Sam Stranger' } });
  const page = await open(front, '#camps/' + week), [look] = (await attention()).told;
  page.has('Signed online by Sam Stranger, not a parent on file');
  page.has('waiver for 1 kid');
  await page.press('gb-told', { 'data-id': look.orderKidId });
  page.has('The waiver Sam Stranger signed');
  page.has('so the waiver is missing until you use this');
  await page.type('gb-f-use-waiver', true);
  await page.type('gb-f-asked', true);
  await page.press('gb-told-use');
  assert.deepEqual(page.sent(/\/told\//)[0].body.use, ['waiver']);
  page.hasNo('not a parent on file');
  page.has('Signed');
});

test('Book for a caller: "Look for a child on file" keeps the allergy, the contact and the names that were typed already', async () => {
  const memberId = await afterSchoolStudent(), off = await addWeek({ kind: 'no_school_day', name: 'No School Day' }), page = await open(front, '#camps/book');
  await page.press('gc-new', { 'data-ref': 'k1' });
  const typed = { first: 'Casy', last: 'Student', age: '9', allergies: 'Peanuts', emergencyName: 'Pat Sample', emergencyPhone: '608-555-0124', pickName: 'Lee Sample', pickPhone: '608-555-0125', noName: 'Kai Sample', noNote: 'Court order' };
  for (const [id, value] of Object.entries(typed)) await page.type('gc-k1-' + id, value);
  await page.press('gc-again', { 'data-ref': 'k1' });
  await page.type('gc-k1-find', 'Casey');
  await page.press('gc-use', { 'data-ref': 'k1', 'data-at': '0' });
  page.has('On file');
  // The part is open, so what goes along is in front of the desk.
  assert.match(page.html(), /<textarea id="gc-k1-allergies"[^>]*>Peanuts<\/textarea>/);
  for (const [id, value] of Object.entries({ emergencyName: 'Pat Sample', emergencyPhone: '608-555-0124', pickName: 'Lee Sample', pickPhone: '608-555-0125', noName: 'Kai Sample', noNote: 'Court order' })) assert.match(page.html(), new RegExp(`id="gc-k1-${id}"[^>]*value="${value}"`), id);
  assert.doesNotMatch(page.html(), /id="gc-k1-(first|birthDate|age)"/);
  await page.type('gc-k1-date-' + off, true);
  for (const [id, value] of Object.entries({ name: 'Morgan Student', phone: '608-555-0177', email: 'morgan@example.test' })) await page.type('gc-b-' + id, value);
  await page.type('gc-told', true);
  await card(page);
  await page.press('gc-pay');
  page.has('Paid. Casey is signed up');
  const [child] = page.sent('/v1/goninja/orders')[0].body.children;
  assert.deepEqual([child.memberId, child.first, child.care], [memberId, undefined, { allergies: 'Peanuts', emergencyName: 'Pat Sample', emergencyPhone: '608-555-0124', pickup: [{ name: 'Lee Sample', phone: '608-555-0125', relation: '' }], mayNot: [{ name: 'Kai Sample', note: 'Court order' }] }]);
  assert.deepEqual((await roster(off)).kids[0].kid.mayNot.map((one: any) => [one.name, one.note]), [['Kai Sample', 'Court order']]);
});

test('Book for a caller: "no allergies" stays in sight for a child on file, and with nothing typed the part stays closed', async () => {
  await afterSchoolStudent();
  const page = await open(front, '#camps/book');
  await page.press('gc-new', { 'data-ref': 'k1' });
  await page.type('gc-k1-noAllergies', true);
  await page.press('gc-again', { 'data-ref': 'k1' });
  await page.type('gc-k1-find', 'Casey');
  await page.press('gc-use', { 'data-ref': 'k1', 'data-at': '0' });
  assert.match(page.html(), /id="gc-k1-noAllergies"[^>]*checked/);
  const plain = await open(front, '#camps/book');
  await plain.type('gc-k1-find', 'Casey');
  await plain.press('gc-use', { 'data-ref': 'k1', 'data-at': '0' });
  plain.has('Add an allergy or a pickup person');
});

test('we canceled a week after a child was taken off without a refund: it needs a look, and a manager gives the money back', async () => {
  await allowRefunds();
  const week = await addWeek({ from: 5, name: 'Week 1' });
  await pay({ children: [kid([week])] });
  settledNow();
  assert.equal((await takeOff(week)).status, 200);
  assert.equal((await ask(lead, 'POST', `${STAFF}/sessions/${week}/cancel`, { reason: 'Snow' })).status, 200);
  const desk = await open(front, '#camps');
  desk.has('We canceled a date Riley Sample was taken off');
  desk.has('Ask an owner or a manager what goes back.');
  assert.doesNotMatch(desk.html(), /data-act="gb-canceled"/);
  const page = await open(lead, '#camps'), [row] = (await attention(lead)).canceled;
  await page.press('gb-canceled', { 'data-id': row.spotId });
  page.has('What goes back for Riley Sample?');
  page.has('We canceled, so the family gets everything back.');
  await page.press('gb-canceled-yes');
  page.has('Give the money back');
  page.has('$307.67');
  assert.deepEqual([(await attention(lead)).canceled.length, (await attention(lead)).refundsOwed[0].refundCents], [0, 30767]);
});

test('a used-up credit: a manager gives it back from the list, and the desk does not see that button', async () => {
  await allowRefunds();
  const first = await night(200, { name: 'Night A' });
  await pay({ children: [kid([first])] });
  await later(first, 20);
  await takeOff(first);
  const second = await night(300, { name: 'Night B' }), id = (await ask(front, 'GET', `${STAFF}/credits`)).body.credits[0].id;
  assert.equal((await ask(front, 'POST', `${STAFF}/credits/${id}/use`, { sessionId: second })).status, 201);
  await later(second, 3);
  await takeOff(second);
  const desk = await open(front, '#nights/' + second), page = await open(lead, '#nights/' + second), [off] = (await roster(second)).off;
  desk.has('The free credit was used up');
  assert.doesNotMatch(desk.html(), /data-act="gb-credit-give"/);
  await page.press('gb-credit-give', { 'data-id': off.spotId, 'data-used': 'yes', 'data-from': second, 'data-name': 'Riley Sample', 'data-version': off.version });
  page.has('Give the free credit back to Riley Sample');
  await page.type('gb-f-reason', 'The wrong child was taken off');
  await page.press('gb-credit-give-save');
  page.has('Riley Sample has the free credit again.');
  assert.deepEqual((await ask(front, 'GET', `${STAFF}/credits`)).body.credits.map((one: any) => one.id), [id]);
});

test('the window "Take off" said all the money goes back, and the 24 hours passed: it says what holds now, and the next press is right', async () => {
  const id = await night(200, { name: 'Night A' });
  await pay({ children: [kid([id])] });
  const page = await open(front, '#nights/' + id), row = await rowOf(id);
  await page.press('cd-spot', { 'data-id': row.spotId });
  await page.press('cd-off');
  page.has('Take off, then refund $36.02');
  await later(id, 20);
  await page.type('gb-f-reason', 'Sick');
  await page.press('gb-off-save');
  page.has('That is less than 24 hours, so no money goes back.');
  assert.equal(await taken(id), 1);
  await page.press('gb-off-save');
  assert.equal(await taken(id), 0);
  assert.deepEqual(page.sent(/\/remove$/).map(sent => sent.body.saw), [{ cents: 3602, credit: false }, { cents: 0, credit: true }]);
});

test('a waiver signed for Waunakee is missing on the list at Verona, and the list says so', async () => {
  const version = (await ask(owner, 'PUT', `${STAFF}/booking`, { locationId: 'goninjaW', waiverText: 'The invented waiver of the first company. '.repeat(8) })).body.waiverVersion;
  await ask(owner, 'PUT', `${STAFF}/booking`, { locationId: 'goninjaV', waiverText: 'The invented waiver of the second company. '.repeat(8) });
  const from = await night(200), link = familyCode(await pay({ children: [kid([from])], waiver: { version, signerName: 'Jordan Sample', agreed: true } }));
  await later(from, 20);
  await takeOff(from);
  const verona = await night(400, { locationId: 'goninjaV', name: 'Verona night' }), credit = (await family(link)).body.children[0].places[0].credit.id;
  assert.equal((await family(link, `/credits/${credit}`, { sessionId: verona })).status, 200);
  const page = await open(owner, '#nights/' + verona, undefined, 'goninjaV');
  page.has('Signed for Waunakee, not for Verona');
  page.has('waiver for 1 kid');
  await pool.query(`update gn_settings set waiver_text = null, waiver_version = null`);
});

test('Book for a caller: a note about somebody who may NOT pick up, without the name, stops at the payment', async () => {
  const week = await addWeek({ name: 'Week 1' }), page = await open(front, '#camps/book');
  await fill(page, week);
  await page.type('gc-k1-noName', '');
  await page.type('gc-k1-noNote', 'Court order');
  await page.press('gc-pay');
  page.has('Type the first and last name of who may NOT pick up, or clear the box next to it.');
  await page.type('gc-k1-noName', "Riley's dad");
  await page.press('gc-pay');
  page.has('first and last name');
  assert.equal(page.sent('/v1/goninja/orders').length, 0);
  await page.type('gc-k1-noName', 'Kai Sample');
  await page.type('gc-k1-pickPhone', '608-555-0125');
  await page.press('gc-pay');
  page.has('Type the name of who can pick up, or clear the phone number.');
  assert.equal(page.sent('/v1/goninja/orders').length, 0);
});

test('a manager without payments at this location: no price, no amount, no card, and the list still works', async () => {
  const limited = login({ email: 'wall-lead@example.test', platformRole: 'school_lead', canFinance: true, locationIds: ['goninjaW', 'goninjaV'], moneySchools: ['goninjaV'] });
  const week = await addWeek({ name: 'Week 1' });
  await pay({ children: [kid([week])] });
  const page = await open(limited, '#camps');
  await page.press('gb-fold');
  page.has('Week 1');
  page.hasNo(/\$\d|No price yet|Price for each child|Early price|Card fee|undefined|NaN/);
  for (const act of ['gb-prices', 'gb-date', 'gb-switch', 'gb-caller', 'cd-caller']) assert.doesNotMatch(page.html(), new RegExp(`data-act="${act}"`), act);
  await page.press('cd-list', { 'data-id': week });
  page.has('Riley Sample');
  page.hasNo(/\$\d|Paid|undefined|NaN/);
  const row = (await roster(week, limited)).kids[0];
  await page.press('cd-spot', { 'data-id': row.spotId });
  page.has('Take off this list');
  page.hasNo(/\$\d|Paid|Move to another date|undefined|NaN/);
  await page.press('cd-off');
  page.has('What was paid is not on your login. If money goes back, an owner sees it under Needs a look.');
  page.hasNo(/\$\d|undefined|NaN/);
});

test('the booking email: the owner reads an example first, turns it on, and turns it off again', async () => {
  await addWeek({ name: 'Week 1' });
  const manager = await open(lead, '#camps');
  await manager.press('gb-fold');
  assert.doesNotMatch(manager.html(), /data-act="gb-mail"/);
  const page = await open(owner, '#camps');
  await page.press('gb-fold');
  page.has('Off. Families get only the card receipt.');
  await page.press('gb-mail');
  page.has('It is off. When you turn it on, whoever pays for a camp or a night from then on gets this email once.');
  page.has('Subject: Riley is signed up for Summer Camp Week 3');
  page.has('To change something, reply to this email or text (608) 200-5253.');
  await page.press('gb-mail-save');
  assert.deepEqual(page.sent('/v1/goninja/booking').map(row => row.body), [{ locationId: 'goninjaW', emailOn: true }]);
  page.has('The booking email is on.');
  page.has('On. Whoever paid gets one email with the dates, the waiver step and the private page.');
  await page.press('gb-mail');
  await page.press('gb-mail-save');
  page.has('Off. Families get only the card receipt.');
  assert.equal((await pool.query(`select 1 from gn_settings where book_email_on`)).rowCount, 0);
});
