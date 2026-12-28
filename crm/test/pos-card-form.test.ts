/**
 * A new card at the register, from the boxes to the finished sale. Accept.js is a stand-in that
 * hands back tokens. Invented people and test numbers. Nothing leaves this file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { holdsCardNumber } from '../src/card-guard.ts';
import { CAP, declined, NEW, paid, register, SAM } from './pos-register-harness.ts';

const FILES = ['shop-groups.js', 'pos-card.js', 'pos-desk.js'];
/** The test numbers, built here so that no card number stands in a file. `spaced` is how a card shows them. */
const spaced = (number: string) => number.replace(/\d{4}(?=\d)/g, '$& ');
const VISA = '4242'.repeat(4), FOURS = '4111' + '1111'.repeat(3), MASTER = '5555'.repeat(3) + '4444', DISCOVER = '6011' + '1111'.repeat(2) + '1117', AMEX = ['3782', '822463', '10005'];
const VISA_NUMBER = spaced(VISA);
const form = { ready: true, environment: 'sandbox', apiLoginId: 'login-sample', clientKey: 'public-sample', message: null };

type Opts = { charge?: (body: any, n: number) => unknown; answer?: (call: any) => unknown; canSave?: boolean; on?: boolean; reply?: (secure: any) => unknown; mayCash?: boolean; wait?: (fn: () => void, ms: number) => void; before?: (context: Record<string, any>) => void };
async function open(opts: Opts = {}) {
  const seen: any[] = [];
  let charged = 0;
  const desk = register({
    files: FILES, newCard: opts.on === false ? null : { on: true, canSave: opts.canSave !== false }, mayCash: opts.mayCash, wait: opts.wait,
    Accept: { __lvlupEnv: 'sandbox', dispatchData: (secure: any, done: (res: any) => void) => { seen.push(secure); done(opts.reply?.(secure) || { messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'token-' + seen.length } }); } },
    answer: call => {
      if (call.path.includes('cardForm=1')) return { ok: true, status: 200, body: { cardForm: form } };
      const said = opts.answer?.(call);
      if (said) return said;
      return call.path === '/v1/pos/charge' ? opts.charge?.(call.body, ++charged) || paid({ methodLabel: 'Visa ending 4242' }) : null;
    },
  });
  opts.before?.(desk.context);
  desk.desk.openTab('register');
  await desk.draw();
  const boxes = (values: Record<string, string>, save = false) => {
    for (const id of ['pc-num', 'pc-exp', 'pc-cvv', 'pc-save', ...('pc-name' in values ? ['pc-name', 'pc-email'] : [])]) desk.fields[id] ||= { id, value: '', checked: false, getAttribute: () => null };
    for (const [id, value] of Object.entries(values)) desk.type(id, value);
    desk.fields['pc-save'].checked = save;
  };
  const walkIn = async () => { desk.tap('pos-add', { 'data-id': CAP }); desk.tap('pos-guest'); return desk.draw(); };
  const card = { 'pc-num': VISA_NUMBER, 'pc-exp': '1231', 'pc-cvv': '123' };
  return { ...desk, seen, boxes, walkIn, card };
}
const button = (html: string) => (html.match(/data-act="pos-checkout"[^>]*>(.*?)<\/button>/s) || ['', ''])[1].replace(/<[^>]*>/g, '');

test('a walk-in starts on New card, and the bar and the button say which card once it is typed', async () => {
  const desk = await open();
  const html = await desk.walkIn();
  assert.match(html, /class="chip on" data-act="pos-pay" data-id="new"/);
  assert.match(html, /id="pc-num"/);
  assert.equal(button(html), 'Charge $10.55 to a new card');
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  const typed = await desk.draw();
  assert.equal(button(typed), 'Charge $10.55 to Visa ending 4242');
  assert.match(typed.replace(/<[^>]*>/g, ''), /Paying: Walk-in, Visa ending 4242/);
  assert.doesNotMatch(typed, /4242 4242/, 'the number is only in its box, never in the page we write');
});

test('one tap on Charge: the number goes to the card company, and only the token comes to us', async () => {
  const desk = await open();
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample', 'pc-email': 'kim@example.test' });
  desk.tap('pos-checkout');
  desk.tap('pos-checkout');
  const html = await desk.draw();
  assert.deepEqual([desk.seen.length, desk.charges().length], [1, 1], 'a second tap does nothing');
  assert.deepEqual({ ...desk.seen[0].cardData }, { cardNumber: VISA, month: '12', year: '2031', cardCode: '123' });
  assert.deepEqual({ ...desk.seen[0].authData }, { clientKey: 'public-sample', apiLoginID: 'login-sample' });
  const [body] = desk.charges();
  assert.deepEqual([body.memberId, body.paymentMethodId, body.opaqueData.dataValue, body.card.last4, body.walkIn.name, body.walkIn.email, body.expectedTotalCents],
    ['', undefined, 'token-1', '4242', 'Kim Sample', 'kim@example.test', 1055]);
  assert.doesNotMatch(JSON.stringify(desk.calls), /4242 ?4242|"123"/, 'no call to us holds the number or the code');
  assert.equal(desk.calls.find(call => call.body.action === 'start')!.body.buyerName, 'Kim Sample');
  assert.match(html, /\$10\.55 charged to Visa ending 4242/);
  assert.match(html, /Kim Sample · /);
  assert.deepEqual([desk.fields['pc-num'].value, desk.fields['pc-cvv'].value], ['', ''], 'the boxes are empty when the sale is over');
});

test('a student with a saved card starts on it; one with none starts on New card', async () => {
  const desk = await open();
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-member', { 'data-id': SAM });
  assert.equal(button(await desk.draw()), 'Charge $10.55 to Visa ending 1111');
  desk.tap('pos-member', { 'data-id': NEW });
  const html = await desk.draw();
  assert.match(html, /class="chip on" data-act="pos-pay" data-id="new"/);
  assert.doesNotMatch(html, /id="pc-name"/, 'we know who a student is');
});

test('a declined saved card keeps the cart and the buyer, says why, and offers a different card', async () => {
  const desk = await open({ charge: (_body, n) => (n === 1 ? declined('Visa ending 1111') : null) });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-member', { 'data-id': SAM });
  await desk.draw();
  desk.tap('pos-checkout');
  const no = await desk.draw();
  assert.match(no, /The bank did not approve Visa ending 1111\. Nothing was charged\. Try another card\./);
  assert.match(no, /Paying: <strong>Sam Sample/);
  assert.match(no, /pos-line/);
  assert.match(no, /data-act="pos-pay" data-id="new">Use a different card/);
  desk.tap('pos-pay', { 'data-id': 'new' });
  assert.doesNotMatch(await desk.draw(), /did not approve/);
  desk.boxes(desk.card);
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /charged to Visa ending 4242/);
  const [first, second] = desk.charges();
  assert.notEqual(first.idempotencyKey, second.idempotencyKey);
  assert.deepEqual([second.memberId, second.walkIn], [SAM, undefined]);
});

test('a declined new card keeps everything but the card; a wrong code keeps the card too', async () => {
  const desk = await open({ charge: (_body, n) => (n === 1 ? { ok: false, status: 402, body: { retype: true, error: { code: 'charge_declined', message: 'Visa ending 4242 was not charged. The security code is not right. Check it and try again.' } } } : n === 2 ? declined('Visa ending 4242') : null) });
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /The security code is not right/);
  assert.equal(desk.fields['pc-num'].value, VISA_NUMBER);
  desk.tap('pos-checkout');
  const no = await desk.draw();
  assert.match(no, /The bank did not approve Visa ending 4242/);
  assert.match(no, /pos-line/);
  assert.deepEqual([desk.fields['pc-num'].value, desk.fields['pc-cvv'].value, desk.fields['pc-name'].value], ['', '', 'Kim Sample']);
});

test('a lost answer says so, and the next tap asks about the same charge with the same number and token', async () => {
  const desk = await open({ charge: (_body, n) => (n === 1 ? { ok: false, offline: true, status: 0, body: null } : null) });
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-checkout');
  const lost = await desk.draw();
  assert.match(lost, /We do not know yet if this went through/);
  assert.equal(button(lost), 'Check this charge');
  assert.equal(desk.desk.resetSale(), false);
  // Somebody looked at another page meanwhile, so the boxes are gone.
  for (const id of Object.keys(desk.fields)) delete desk.fields[id];
  desk.leave();
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /charged to Visa ending 4242/);
  const [first, second] = desk.charges();
  assert.deepEqual([second.idempotencyKey, second.opaqueData.dataValue], [first.idempotencyKey, first.opaqueData.dataValue]);
  assert.equal(desk.seen.length, 1);
});

test('while a charge has no answer nothing about it can be changed, and checking it sends the first try again', async () => {
  const desk = await open({ charge: (_body, n) => (n === 1 ? { ok: false, offline: true, status: 0, body: null } : null) });
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-checkout');
  const lost = await desk.draw();
  assert.match(lost.replace(/<[^>]*>/g, ''), /Paying: Kim Sample, Visa ending 4242/);
  assert.doesNotMatch(lost, /data-act="pos-(find|guest|pay|saved|remove|school|misc)"|id="(pc-num|pos-promo)"/, 'no way to change the buyer, the card, the school, or the cart');
  assert.match(lost, /class="pos-wares" inert/);
  assert.match(lost, /Start a new sale/);
  // A tap that still gets through changes nothing.
  desk.tap('pos-member', { 'data-id': SAM });
  desk.tap('pos-pay', { 'data-id': 'cash' });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-remove', { 'data-index': '0' });
  desk.tap('pos-school', { 'data-id': 'verona' });
  desk.tap('pos-misc');
  desk.type('pos-promo', 'HALF');
  assert.equal(await desk.draw(), lost);
  for (const id of Object.keys(desk.fields)) delete desk.fields[id];
  desk.tap('pos-checkout');
  await desk.draw();
  const [first, second] = desk.charges();
  assert.deepEqual(second, first, 'the same buyer, card, school, items, and total');
});

test('a card or a buyer that differs from the first try is never charged with the first card', async () => {
  const lost = async () => {
    const desk = await open({ charge: () => ({ ok: false, offline: true, status: 0, body: null }) });
    await desk.walkIn();
    desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
    desk.tap('pos-checkout');
    await desk.draw();
    return desk;
  };
  const card = await lost();
  card.boxes({ 'pc-num': spaced(MASTER) });
  card.tap('pos-checkout');
  assert.match(await card.draw(), /not the same as in the first try, so nothing was sent this time/);
  assert.equal(card.charges().length, 1);
  assert.equal(button(await card.draw()), 'Check this charge', 'the first try still has no answer');
  // The new sale asks for its own card and has its own number.
  card.tap('pos-new-sale');
  await card.draw();
  card.tap('pos-new-sale');
  delete card.fields['pc-name'];
  card.tap('pos-add', { 'data-id': CAP });
  card.tap('pos-member', { 'data-id': NEW });
  await card.draw();
  card.boxes({ ...card.card, 'pc-num': spaced(MASTER) });
  card.tap('pos-checkout');
  await card.draw();
  const [first, next] = card.charges();
  assert.deepEqual([next.memberId, next.card.last4, next.opaqueData.dataValue], [NEW, '4444', 'token-2']);
  assert.notEqual(next.idempotencyKey, first.idempotencyKey);
});

test('the school at the top of the page does not move a charge that has no answer', async () => {
  let school = 'waunakee';
  const desk = register({ school: () => school, answer: call => (call.path === '/v1/pos/charge' ? { offline: true } : null) });
  desk.desk.openTab('register');
  await desk.draw();
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-member', { 'data-id': SAM });
  await desk.draw();
  desk.tap('pos-checkout');
  await desk.draw();
  school = 'verona';
  assert.match(await desk.draw(), /Selling at Waunakee/);
  desk.tap('pos-checkout');
  await desk.draw();
  assert.deepEqual(desk.charges().map(body => [body.locationId, body.paymentMethodId]), Array(2).fill(['waunakee', desk.charges()[0].paymentMethodId]));
});

test('an Other charge with no answer is checked with the same words and amount', async () => {
  const desk = await open({ charge: (_body, n) => (n === 1 ? { ok: false, offline: true, status: 0, body: null } : null) });
  desk.tap('pos-guest');
  desk.tap('pos-misc');
  await desk.draw();
  Object.assign(desk.fields, { 'pos-misc-desc': { value: 'Birthday balloons' }, 'pos-misc-amt': { value: '15.00' }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: '' } });
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-misc-save');
  await desk.draw();
  desk.tap('pos-misc-save');
  const lost = await desk.draw();
  assert.match(lost, /Birthday balloons[\s\S]*\$15\.00[\s\S]*Check this charge/);
  assert.doesNotMatch(lost, /id="pos-misc-(desc|amt)"|data-act="pos-misc"/);
  desk.fields['pos-misc-amt'].value = '99.00';
  desk.tap('pos-misc-save');
  assert.match(await desk.draw(), /\$15\.00 charged to Visa ending 4242/);
  assert.deepEqual(desk.charges()[1], desk.charges()[0]);
});

test('the security code is sent, also when the page is drawn again right after Charge is tapped', async () => {
  const desk = await open({ answer: call => (call.path === '/v1/payment-methods' ? { ok: true, status: 201, body: { persisted: true } } : null) });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-member', { 'data-id': NEW });
  await desk.draw();
  desk.boxes(desk.card, true);
  // staff.js puts new, empty boxes on the page at every draw.
  desk.ctx.render = () => { for (const id of ['pc-num', 'pc-exp', 'pc-cvv', 'pc-save']) desk.fields[id] = { id, value: '', checked: false, getAttribute: () => null }; };
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /charged to Visa ending 4242\.[^<]*The card is saved for the family/);
  assert.deepEqual(desk.seen.map(secure => [secure.cardData.cardNumber, secure.cardData.month, secure.cardData.year, secure.cardData.cardCode]), Array(2).fill([VISA, '12', '2031', '123']));
});

test('a card number typed or swiped into the name, the email, or a description never leaves the page', async () => {
  const SWIPE = `%B${FOURS}^SAMPLE/KIM^29121010000000000000?`;
  for (const [box, bad] of [['pc-name', `Kim ${spaced(FOURS)} 12/29`], ['pc-name', SWIPE], ['pc-name', `;${FOURS}=29121010000000000000?`], ['pc-name', spaced(FOURS).replaceAll(' ', '-')], ['pc-email', `${FOURS}@example.test`]]) {
    const desk = await open();
    await desk.walkIn();
    desk.boxes({ ...desk.card, 'pc-name': 'Kim', 'pc-email': '', [box]: bad });
    assert.ok((await desk.draw()).includes(`id="${box}-err" role="alert">Type the card number in the Card number box.<`), bad);
    desk.tap('pos-checkout');
    await desk.draw();
    assert.deepEqual([desk.calls.length, desk.seen.length], [0, 0], bad);
  }
  const other = await open();
  other.tap('pos-guest');
  other.tap('pos-misc');
  await other.draw();
  Object.assign(other.fields, { 'pos-misc-desc': { value: 'Gift' }, 'pos-misc-amt': { value: '15.00' }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: 'card ' + spaced(FOURS) } });
  other.boxes({ ...other.card, 'pc-name': 'Kim' });
  other.tap('pos-misc-save');
  other.tap('pos-misc-save');
  await other.draw();
  assert.equal(other.calls.length, 0);
  assert.match(other.toasts.at(-1) || '', /Take the card number out/);
  // The page and the server say the same about every one of these.
  const { holds } = other.context.CrmPosCard;
  const YEARS = ['2023', '2024', '2025', '2026'];
  for (const [text, is] of [[`Kim ${spaced(FOURS)} 12/29`, true], [SWIPE, true], [FOURS + '12/29', true], [FOURS + '1229', true], [AMEX.join(' '), true], [`%B${AMEX.join(' ')}^SAMPLE/KIM^2912`, true],
    ['Kim Sample 608-555-0100', false], ['Kim 608-555-0100 608-555-0101', false], ['Order 2027-01-15 #1234', false], ['', false], ["O'Brien-Sample", false],
    // The years of a title in a row, one of which has a check digit that fits. With a card among them it is still a card.
    [`State Champion ${YEARS.join(' ')}: Forms`, false], [`State Champion ${YEARS.join(' - ')}`, false], [['1998', '1999', '2000', '2001', '2002'].join(' '), false], [YEARS.join(''), true], [`2025 2026 ${spaced(FOURS)}`, true]] as const) {
    assert.deepEqual([holds(text), holdsCardNumber(text)], [is, is], text);
  }
});

test('a sale that comes to nothing never asks for a card', async () => {
  const desk = await open({ answer: call => (call.path === '/v1/shop/promos' ? { ok: true, status: 200, body: { promos: [{ code: 'FREE', kind: 'percent', percent: 100, brand: 'shared', active: true }] } } : null) });
  await desk.walkIn();
  desk.type('pos-promo', 'FREE');
  const html = await desk.draw();
  assert.doesNotMatch(html, /pc-num|data-act="pos-pay"/);
  assert.match(html.replace(/<[^>]*>/g, ''), /Paying: Walk-in, no charge/);
  assert.equal(button(html), 'Finish with no charge');
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /Sale completed with no charge/);
  assert.deepEqual([desk.charges().length, desk.seen.length], [0, 0]);
  assert.equal(desk.calls.find(call => call.body.action === 'start')!.body.method, 'none');
});

test('a box that takes the typing is never left behind the charge button', async () => {
  const desk = await open();
  await desk.walkIn();
  const moved: string[] = [];
  const at = (top: number, height = 48) => () => ({ top, bottom: top + height });
  const cart = { getBoundingClientRect: at(40, 772), querySelector: () => ({ getBoundingClientRect: at(749) }) };
  const box = (id: string, top: number) => ({ id, closest: () => cart, getBoundingClientRect: at(top), scrollIntoView: (how: { block: string }) => { moved.push(id + ' ' + how.block); } });
  desk.focusOn(box('pc-num', 500));
  desk.focusOn(box('pc-exp', 755));
  desk.focusOn(box('pc-cvv', 755));
  desk.focusOn({ ...box('pos-promo', 755) });
  assert.deepEqual(moved, ['pc-exp center', 'pc-cvv center']);
});

test('the reason a payment stopped is scrolled out from behind the charge button, once', async () => {
  const desk = await open({ charge: () => declined('Visa ending 4242') });
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  const moved: string[] = [];
  const at = (top: number, height = 48) => () => ({ top, bottom: top + height });
  const note = { closest: () => cart, getBoundingClientRect: at(740), scrollIntoView: (how: { block: string }) => { moved.push(how.block); } };
  const cart: any = { scrollTop: 300, contains: () => false, getBoundingClientRect: at(40, 772), querySelector: (what: string) => (what === '.pos-sale-note' ? note : { getBoundingClientRect: at(749) }) };
  desk.fields['pos-cart'] = cart;
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /pos-sale-note" role="status">The bank did not approve/);
  await desk.draw();
  assert.deepEqual([moved, cart.scrollTop], [['center'], 300]);
});

test('the card is kept for the family only when the box is ticked, after the charge, and never as the default', async () => {
  const saved = () => ({ ok: true, status: 201, body: { persisted: true, message: null } });
  for (const [tick, answer, words] of [[false, saved, /charged to Visa ending 4242\.(?! The card)/], [true, saved, /The card is saved for the family\./],
    [true, () => ({ ok: false, status: 409, body: { error: { code: 'x', message: 'That card is already saved.' } } }), /charged to Visa ending 4242\.[^<]*The card was not saved\. That card is already saved\./]] as const) {
    const desk = await open({ answer: call => (call.path === '/v1/payment-methods' ? answer() : null) });
    desk.tap('pos-add', { 'data-id': CAP });
    desk.tap('pos-member', { 'data-id': NEW });
    const html = await desk.draw();
    assert.match(html, /<input type="checkbox" id="pc-save">/, 'off to start');
    desk.boxes(desk.card, tick);
    desk.tap('pos-checkout');
    assert.match(await desk.draw(), words);
    const kept = desk.calls.filter(call => call.path === '/v1/payment-methods');
    assert.equal(kept.length, tick ? 1 : 0);
    if (tick) {
      assert.deepEqual([kept[0].body.memberId, kept[0].body.setAsDefault, kept[0].body.opaqueData.dataValue, kept[0].body.expMonth, kept[0].body.expYear], [NEW, false, 'token-2', 12, 2031]);
      assert.ok(desk.calls.findIndex(call => call.path === '/v1/pos/charge') < desk.calls.indexOf(kept[0]));
    }
  }
  const cannot = await open({ canSave: false });
  cannot.tap('pos-member', { 'data-id': NEW });
  cannot.tap('pos-add', { 'data-id': CAP });
  assert.doesNotMatch(await cannot.draw(), /pc-save/);
});

test('with the switch off, or a CRM or page from before this, New card is not there and nobody starts on cash', async () => {
  const off = await open({ on: false });
  const html = await off.walkIn();
  assert.doesNotMatch(html, /New card|pc-num/);
  assert.equal(button(html), 'Choose how they pay');
  const without = register({ newCard: { on: true, canSave: true } });
  without.desk.openTab('register');
  await without.draw();
  without.tap('pos-guest');
  without.tap('pos-add', { 'data-id': CAP });
  assert.doesNotMatch(await without.draw(), /New card/, 'the register works without the card file');
  const staff = await open({ mayCash: false });
  const only = await staff.walkIn();
  assert.doesNotMatch(only, /data-id="(cash|check)"/);
  assert.match(only, /data-id="new"/);
});

test('dates, spaces, and the brand are taken however they are typed', async () => {
  const desk = await open();
  await desk.walkIn();
  for (const [typed, shown, month, year] of [['1231', '12/31', '12', '2031'], ['12/31', '12/31', '12', '2031'], ['12/2031', '12/2031', '12', '2031'], ['122031', '12/2031', '12', '2031'], ['1/31', '01/31', '01', '2031'], ['12 / 31', '12/31', '12', '2031']]) {
    desk.boxes({ ...desk.card, 'pc-exp': typed, 'pc-name': 'Kim' });
    assert.equal(desk.fields['pc-exp'].value, shown, typed);
    const { read } = desk.context.CrmPosCard;
    await read();
    assert.deepEqual([desk.seen.at(-1).cardData.month, desk.seen.at(-1).cardData.year], [month, year], typed);
  }
  for (const [number, shown, name] of [[VISA, VISA_NUMBER, 'Visa ending 4242'], [VISA_NUMBER.replaceAll(' ', '-'), VISA_NUMBER, 'Visa ending 4242'],
    [AMEX.join(''), AMEX.join(' '), 'American Express ending 0005'], [MASTER, spaced(MASTER), 'Mastercard ending 4444'], [DISCOVER, spaced(DISCOVER), 'Discover ending 1117']]) {
    desk.type('pc-num', number);
    assert.deepEqual([desk.fields['pc-num'].value, desk.context.CrmPosCard.name()], [shown, name]);
  }
});

test('a wrong box is named under that box, and nothing is sent', async () => {
  const desk = await open();
  await desk.walkIn();
  desk.boxes({ 'pc-num': '4242 4242 4242 4241', 'pc-exp': '0120', 'pc-cvv': '12', 'pc-name': '', 'pc-email': 'kim' });
  desk.tap('pos-checkout');
  const html = await desk.draw();
  for (const [id, words] of [['pc-name', 'Type the name of whoever is paying.'], ['pc-email', 'That email does not look right. Fix it, or leave it blank.'], ['pc-num', 'That card number is not right. Check it.'], ['pc-exp', 'That card has expired.'], ['pc-cvv', 'Type the 3 digits on the back.']]) {
    assert.ok(html.includes(`id="${id}-err" role="alert">${words}<`), id);
  }
  assert.deepEqual([desk.seen.length, desk.charges().length], [0, 0]);
  assert.equal(desk.calls.filter(call => call.body?.action === 'start').length, 0, 'no sale is started for a card that cannot be charged');
});

test('when the card company says a box is wrong, it is under that box, and the sale stays', async () => {
  const desk = await open({ reply: () => ({ messages: { resultCode: 'Error', message: [{ code: 'E_WC_15', text: 'Please provide valid CVV.' }] } }) });
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-checkout');
  const html = await desk.draw();
  assert.match(html, /id="pc-cvv-err" role="alert">That security code is not right\.</);
  assert.match(html, /That security code is not right\. Nothing was charged\./);
  assert.match(html, /pos-line/);
  assert.equal(desk.charges().length, 0);
});

test('an Other charge takes a new card too: the total first, then the charge', async () => {
  const desk = await open();
  desk.tap('pos-guest');
  desk.tap('pos-misc');
  await desk.draw();
  Object.assign(desk.fields, { 'pos-misc-desc': { value: 'Birthday balloons' }, 'pos-misc-amt': { value: '15.00' }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: '' } });
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-misc-save');
  assert.match((await desk.draw()).replace(/<\/?span[^>]*>/g, ''), /Charge \$15\.00 to Visa ending 4242/);
  assert.equal(desk.charges().length, 0);
  desk.tap('pos-misc-save');
  assert.match(await desk.draw(), /\$15\.00 charged to Visa ending 4242/);
  assert.equal(desk.charges().length, 1);
});

test('the page loads the card file before the register, and nothing in it keeps or logs a number', () => {
  for (const page of ['../index.html', '../preview/staff.html']) {
    const html = readFileSync(new URL(page, import.meta.url), 'utf8');
    assert.ok(html.indexOf('ui/pos-card.js') > 0 && html.indexOf('ui/pos-card.js') < html.indexOf('ui/pos-desk.js'), page);
    assert.match(html, /ui\/pos-card\.css/);
  }
  const code = readFileSync(new URL('../ui/pos-card.js', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /localStorage|sessionStorage|console\.|indexedDB|document\.cookie/);
  assert.match(code, /'https:\/\/js\.authorize\.net\/v1\/Accept\.js'/);
});

/* ---- A first charge that went through, and whose answer was lost ---- */

const LOST = { ok: false, offline: true, status: 0, body: null };
const state = (body: Record<string, unknown>, asked: string[] = []) => (call: any) => {
  if (!call.path.startsWith('/v1/pos/charge?')) return null;
  asked.push(call.path);
  return { ok: true, status: 200, body };
};
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

for (const [name, buyer] of [['a new card', 'pos-guest'], ['a saved card', 'pos-member']] as const) {
  test(`Start a new sale looks the first charge up, and finishes it when it went through: ${name}`, async () => {
    const asked: string[] = [];
    const desk = await open({ answer: state({ state: 'paid', invoiceNumber: 'posabc' }, asked), charge: (_body, n) => (n === 1 ? LOST : paid({ methodLabel: 'Visa ending 1111', duplicate: true })) });
    desk.tap('pos-add', { 'data-id': CAP });
    desk.tap(buyer, { 'data-id': SAM });
    await desk.draw();
    if (buyer === 'pos-guest') desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
    desk.tap('pos-checkout');
    await desk.draw();
    desk.tap('pos-new-sale');
    const html = await desk.draw();
    assert.match(html, /<h2>Done<[\s\S]*The first try went through\. \$10\.55 charged to Visa ending 1111/);
    const [first, second, ...more] = desk.charges();
    assert.deepEqual([second, more.length], [first, 0], 'the same sale number, so the server only answers what it knows');
    assert.deepEqual(asked, ['/v1/pos/charge?saleKey=' + first.idempotencyKey]);
    assert.equal(desk.calls.filter(call => call.body.action === 'finish').length, 1, 'its items leave the shelf once');
    desk.tap('pos-new-sale');
    assert.match(await desk.draw(), /Cart is empty/);
  });
}

test('Start a new sale after an Other charge that went through shows that it did', async () => {
  const desk = await open({ answer: state({ state: 'paid' }), charge: (_body, n) => (n === 1 ? LOST : paid({ methodLabel: 'Visa ending 4242', duplicate: true })) });
  desk.tap('pos-guest');
  desk.tap('pos-misc');
  await desk.draw();
  Object.assign(desk.fields, { 'pos-misc-desc': { value: 'Birthday balloons' }, 'pos-misc-amt': { value: '15.00' }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: '' } });
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-misc-save');
  await desk.draw();
  desk.tap('pos-misc-save');
  await desk.draw();
  desk.tap('pos-new-sale');
  assert.match(await desk.draw(), /The first try went through\. \$15\.00 charged to Visa ending 4242/);
  assert.deepEqual(desk.charges()[1], desk.charges()[0]);
});

test('Start a new sale never charges to find out: a charge that did not get there is left, and one nobody knows about takes a second tap', async () => {
  const lose = async (answer: (call: any) => unknown) => {
    const desk = await open({ answer, charge: () => LOST });
    await desk.walkIn();
    desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
    desk.tap('pos-checkout');
    await desk.draw();
    desk.tap('pos-new-sale');
    return desk;
  };
  for (const said of ['none', 'declined']) {
    const desk = await lose(state({ state: said }));
    const html = await desk.draw();
    assert.match(html, /The first sale was not charged\. This is a new one\.[\s\S]*Cart is empty/);
    assert.doesNotMatch(html, /Kim Sample/);
    assert.equal(desk.charges().length, 1, said);
  }
  for (const [answer, says] of [[state({ state: 'unclear', invoiceNumber: 'posabc' }), /still no answer for the first charge\. Look for posabc in Authorize\.net/],
    // A CRM from before this has no such answer.
    [(call: any) => (call.path.startsWith('/v1/pos/charge?') ? { ok: false, status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } } : null), /could not be checked, so it may have gone through/]] as const) {
    const desk = await lose(answer);
    const html = await desk.draw();
    assert.match(html, says);
    assert.match(html, /Paying: <strong>Kim Sample[\s\S]*Check this charge[\s\S]*Start a new sale anyway/);
    desk.tap('pos-new-sale');
    assert.match(await desk.draw(), /Cart is empty/);
    assert.equal(desk.charges().length, 1);
  }
});

const TWIN = { ok: false, status: 409, body: { charged: false, earlierInvoice: 'posfirst', earlierPaid: { saleKey: 'pos-first-sale', hasStock: true },
  error: { code: 'earlier_charge_unclear', message: 'This card was already charged $10.55 at 3:12 PM for Cap. Is this a second sale? Nothing was charged this time.' } } };

test('after a reload the card that already paid is asked about, and either answer works', async () => {
  const reach = async () => {
    const desk = await open({ charge: (_body, n) => (n === 1 ? TWIN : null) });
    await desk.walkIn();
    desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
    desk.tap('pos-checkout');
    const html = await desk.draw();
    assert.match(html, /already charged \$10\.55 at 3:12 PM for Cap\. Is this a second sale\?/);
    assert.match(html, /class="big" data-act="pos-checkout">.*class="big primary" data-act="pos-same-sale">No, it is the same sale</s, 'the big button charges nothing');
    assert.equal(button(html), 'Yes, charge $10.55 again');
    return desk;
  };
  const yes = await reach();
  yes.tap('pos-checkout');
  assert.match(await yes.draw(), /\$10\.55 charged to Visa ending 4242/);
  assert.deepEqual(yes.charges().map(body => body.checkedInvoice), [undefined, 'posfirst']);

  const no = await reach();
  no.tap('pos-same-sale');
  const html = await no.draw();
  assert.match(html, /That sale is done\. Nothing was charged this time\.[\s\S]*Cart is empty/);
  assert.equal(no.charges().length, 1);
  assert.deepEqual(no.calls.filter(call => call.body.action === 'finish').map(call => call.body.saleKey), ['pos-first-sale'], 'the first sale is finished, not this one');
  assert.equal(no.fields['pc-num'].value, '');
});

test('"No, it is the same sale" on an Other charge keeps the items that wait in the cart', async () => {
  const desk = await open({ charge: (_body, n) => (n === 1 ? { ...TWIN, body: { ...TWIN.body, earlierPaid: { saleKey: 'pos-first-sale', hasStock: false } } } : null) });
  await desk.walkIn();
  desk.tap('pos-misc');
  await desk.draw();
  Object.assign(desk.fields, { 'pos-misc-desc': { value: 'Birthday balloons' }, 'pos-misc-amt': { value: '15.00' }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: '' } });
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
  desk.tap('pos-misc-save');
  await desk.draw();
  desk.tap('pos-misc-save');
  assert.match(await desk.draw(), /Is this a second sale\?/);
  desk.tap('pos-same-sale');
  const html = await desk.draw();
  assert.match(html, /That sale is done\. Nothing was charged this time\./);
  assert.match(html, /pos-line[\s\S]*Cap/);
  assert.doesNotMatch(html, /Cart is empty|Birthday balloons/);
  assert.equal(desk.charges().length, 1);
});

test('a page that was loaded again right after a sale stopped looks once more a minute later', async () => {
  let looked = 0, later: (() => void) | undefined;
  const sale = { saleKey: 'k1', locationId: 'waunakee', buyerName: 'Reload Rae', method: 'card', lines: [{ name: 'Cap', variant: '', qty: 1 }], startedAt: new Date().toISOString(), paid: true, moneyBack: null, checkInvoice: null, totalCents: 1055 };
  const desk = await open({ answer: call => (call.path === '/v1/pro-shop/sales/unfinished' ? { ok: true, status: 200, body: { sales: looked++ ? [sale] : [] } } : null),
    wait: (fn, ms) => { if (ms > 60000) later = fn; } });
  assert.doesNotMatch(await desk.draw(), /was not finished/);
  assert.ok(later);
  later();
  assert.match(words(await desk.draw()), /This sale was not finished .*Reload Rae/);
  assert.equal(looked, 2);
});

test('opening the register shows the sales at this school that stopped before the end', async () => {
  const sale = (over: Record<string, unknown>) => ({ saleKey: 'k1', locationId: 'waunakee', buyerName: 'Reload Rae', method: 'card', lines: [{ name: 'Cap', variant: '', qty: 1 }], startedAt: new Date().toISOString(), paid: true, moneyBack: null, checkInvoice: null, totalCents: 1055, ...over });
  let sales = [sale({}), sale({ saleKey: 'k2', locationId: 'verona', buyerName: 'Other School' }), sale({ saleKey: 'k3', buyerName: 'Last Week', startedAt: new Date(Date.now() - 7 * 864e5).toISOString() })];
  const desk = await open({ answer: call => (call.path === '/v1/pro-shop/sales/unfinished' ? { ok: true, status: 200, body: { sales } } : null) });
  const html = await desk.draw();
  assert.match(words(html), /This sale was not finished .*Reload Rae · Waunakee · .* Cap × 1\. The card was charged \$10\.55\./);
  assert.doesNotMatch(html, /Other School|Last Week/);
  assert.match(html, /data-act="pos-sale-drop"[^>]*>Remove</, 'never "did not happen" when the card was charged');
  desk.tap('pos-sale-drop', { 'data-id': 'k1' });
  assert.match(await desk.draw(), /Remove it\? The card stays charged\./);
  desk.tap('pos-sale-finish', { 'data-id': 'k1' });
  sales = [];
  assert.doesNotMatch(await desk.draw(), /was not finished/);
  assert.deepEqual(desk.calls.map(call => [call.body.action, call.body.saleKey]), [['finish', 'k1']]);
});

test('a card number or a huge number in the Amount box never leaves the page', async () => {
  for (const amount of [FOURS, spaced(FOURS), AMEX.join(''), '5000.01', '123456789012']) {
    for (const how of ['new', 'cash']) {
      const desk = await open();
      desk.tap('pos-guest');
      desk.tap('pos-pay', { 'data-id': how });
      desk.tap('pos-misc');
      await desk.draw();
      Object.assign(desk.fields, { 'pos-misc-desc': { value: 'Gift' }, 'pos-misc-amt': { value: amount }, 'pos-misc-cat': { value: '' }, 'pos-misc-note': { value: '' } });
      desk.boxes({ ...desk.card, 'pc-name': 'Kim' });
      desk.tap('pos-misc-save');
      desk.tap('pos-misc-save');
      const html = await desk.draw();
      assert.deepEqual([desk.calls.length, desk.seen.length], [0, 0], amount + ' ' + how);
      assert.match(desk.toasts.at(-1) || '', amount.length > 12 ? /Take the card number out of the amount/ : /over \$5,000/);
      assert.doesNotMatch(html, /Charge \$/);
    }
  }
});

/** The tab after a reload: the same tab memory, a new page, and a clock that the test moves. */
async function reloaded(saved: Map<string, string>, says: () => unknown, more: Opts = {}) {
  let skip = 0;
  const timers: Array<() => void> = [];
  const asks: string[] = [];
  const memory = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } };
  const desk = await open({ ...more, wait: (fn, ms) => { if (ms === 2500) timers.push(fn); },
    before: context => {
      context.sessionStorage = memory;
      context.Date = class extends Date { constructor(...given: any[]) { super(...(given.length ? given : [Date.now() + skip]) as [number]); } static now() { return Date.now() + skip; } };
    },
    answer: call => { if (call.path.startsWith('/v1/pos/charge?saleKey=')) { asks.push(call.path); return says(); } return more.answer?.(call); } });
  /** This many seconds go by, and the page asks again. */
  const pass = async (seconds: number) => { skip += seconds * 1000; for (const fn of timers.splice(0)) fn(); return desk.draw(); };
  return { ...desk, asks, pass };
}
const became = (body: any) => ({ ok: true, status: 200, body });
/** A page that is closed while the bank is still being asked. */
async function leftInTheMiddle() {
  const saved = new Map<string, string>();
  const desk = await reloaded(saved, () => became({ state: 'none' }), { charge: () => new Promise(() => {}) });
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample', 'pc-email': 'kim@example.test' });
  desk.tap('pos-checkout');
  await desk.draw();
  assert.equal(desk.charges().length, 1);
  return { saved, key: desk.charges()[0].idempotencyKey };
}

test('a page loaded again during a charge says so at once, charges nobody else, and then says it went through', async () => {
  const { saved, key } = await leftInTheMiddle();
  const kept = [...saved.values()].join(' ');
  assert.ok(kept.includes(key));
  assert.doesNotMatch(kept, /Kim|example|4242|1231/, 'no name and no card is kept');
  let answer: any = { state: 'waiting' };
  const desk = await reloaded(saved, () => became(answer));
  assert.match(await desk.text(), /A charge of \$10\.55 was just started\. Wait for the answer before you charge again\./);
  await desk.walkIn();
  desk.boxes({ ...desk.card, 'pc-name': 'Lee Sample' });
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /A charge was just started before this page was loaded again\. Wait for the answer/);
  assert.equal(desk.charges().length, 0);
  assert.ok(desk.asks[0].endsWith(key));
  answer = { state: 'paid', totalCents: 1055, invoiceNumber: 'posabc' };
  assert.match(await desk.pass(3), /The \$10\.55 charge you started before this page was loaded again went through\. Do not ring it up again\. Stock is updated\./);
  assert.deepEqual(desk.calls.filter(call => call.path === '/v1/pro-shop/sales/stock').map(call => [call.body.action, call.body.saleKey]), [['finish', key]]);
  assert.equal(saved.size, 0);
  desk.tap('pos-earlier-close');
  assert.doesNotMatch(await desk.draw(), /loaded again/);
  desk.boxes({ ...desk.card, 'pc-name': 'Lee Sample' });
  desk.tap('pos-checkout');
  await desk.draw();
  assert.equal(desk.charges().length, 1, 'the next person can pay');
});

test('a charge the bank said no to, or that never left, frees the register, and one without an answer names what to look for', async () => {
  const no = await reloaded((await leftInTheMiddle()).saved, () => became({ state: 'declined' }));
  assert.match(await no.draw(), /The card was not charged for the sale you started/);
  const never = await reloaded((await leftInTheMiddle()).saved, () => became({ state: 'none' }));
  assert.match(await never.draw(), /was just started/, 'it may still be on its way to the server');
  assert.match(await never.pass(21), /was never charged\. You can ring it up now\./);
  const lost = await reloaded((await leftInTheMiddle()).saved, () => became({ state: 'unclear', invoiceNumber: 'posabc' }));
  assert.match(await lost.pass(30), /was just started/);
  assert.match(await lost.pass(40), /There is still no answer for the \$10\.55 charge[^<]*Look for posabc in Authorize\.net before you charge the same person again\./);
  const old = await reloaded((await leftInTheMiddle()).saved, () => ({ ok: false, status: 0, offline: true, body: null }));
  assert.match(await old.pass(70), /could not be checked\. Look under Billing, Transactions/);
});

test('a sale that got its answer leaves nothing behind for the next page', async () => {
  for (const charge of [undefined, () => declined('Visa ending 4242')]) {
    const saved = new Map<string, string>();
    const desk = await reloaded(saved, () => became({ state: 'none' }), { charge });
    await desk.walkIn();
    desk.boxes({ ...desk.card, 'pc-name': 'Kim Sample' });
    desk.tap('pos-checkout');
    await desk.draw();
    assert.equal(desk.charges().length, 1);
    assert.equal(saved.size, 0);
  }
});
