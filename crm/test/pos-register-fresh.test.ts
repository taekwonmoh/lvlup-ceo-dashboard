/**
 * Every sale at the register starts empty: after a sale, on New sale, on opening the register,
 * at another school, and after signing out. A charge with no answer yet is never thrown away.
 * Runs the real page scripts against a stand-in server. Invented people. Nothing is charged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAP, PAT, SAM, paid, register } from './pos-register-harness.ts';

const start = async (over = {}) => { const desk = register(over); desk.desk.openTab('register'); await desk.draw(); return desk; };

async function sellToSam(desk: ReturnType<typeof register>) {
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-member', { 'data-id': SAM });
  await desk.draw();
}

test('after a sale the next visit has no buyer, no card, and an empty cart', async () => {
  const desk = await start();
  await sellToSam(desk);
  assert.match(await desk.draw(), /Charge \$10\.55 to Visa ending 1111/);
  desk.tap('pos-checkout');
  const done = await desk.draw();
  assert.match(done, /\$10\.55 charged to Visa ending 1111/);
  assert.match(done, /Sam Sample · Waunakee · Visa ending 1111/, 'the receipt still says who paid');
  assert.doesNotMatch(done, /class="pos-saved-row/, 'the next sale does not start on that card');

  desk.desk.openTab('register');
  const next = await desk.draw();
  assert.doesNotMatch(next, /Sam Sample|ending 1111|aria-label="Receipt"/);
  assert.match(next, /Cart is empty/);
});

test('New sale puts away the buyer, the items, the promo, the note, and Other charge', async () => {
  const desk = await start();
  await sellToSam(desk);
  desk.type('pos-promo', 'SAVE');
  assert.match(await desk.draw(), /Sam Sample[\s\S]*value="SAVE"/);
  desk.tap('pos-misc');
  assert.match(await desk.draw(), /pos-misc-desc[\s\S]*Back to the cart/);
  desk.tap('pos-new-sale');
  const html = await desk.draw();
  assert.doesNotMatch(html, /Sam Sample|SAVE|ending 1111|pos-misc-desc/);
  assert.match(html, /Cart is empty/);
});

test('opening the register from one student after another shows only the second one and their cards', async () => {
  const desk = await start();
  await sellToSam(desk);
  // staff.js calls these two in this order.
  desk.desk.startCharge(PAT, 'waunakee');
  desk.desk.openTab('register');
  const html = await desk.draw();
  assert.match(html, /Pat Sample/);
  assert.match(html, /Mastercard ending 2222/);
  assert.doesNotMatch(html, /Sam Sample|ending 1111|Continue the sale|pos-remove/);
});

test('an unfinished cart asks before it goes on, and either answer works', async () => {
  const desk = await start();
  await sellToSam(desk);
  desk.leave();
  const asked = await desk.draw();
  assert.match(asked, /Continue the sale for Sam\?/);
  assert.match(asked, /1 item in the cart: Cap/);
  assert.doesNotMatch(asked, /pos-checkout|pos-add/, 'nothing can be added or charged before the answer');
  desk.tap('pos-resume');
  const on = await desk.draw();
  assert.match(on, /Charge \$10\.55 to Visa ending 1111/);
  desk.desk.openTab('register');
  assert.match(await desk.draw(), /Continue the sale for Sam\?/);
  desk.tap('pos-new-sale');
  assert.doesNotMatch(await desk.draw(), /Sam Sample|Continue the sale|ending 1111/);
});

test('another school at the top, another school on the sale, another login, and signing out all empty it', async () => {
  let school = 'waunakee';
  let who = 'desk@example.test';
  const token = () => 'a.' + Buffer.from(JSON.stringify({ email: who, exp: Math.random() })).toString('base64url') + '.c';
  const desk = await start({ school: () => school, token });
  const empty = async (why: string) => { const html = await desk.draw(); assert.doesNotMatch(html, /Sam Sample|pos-remove|Continue the sale/, why); };
  await sellToSam(desk);
  assert.match(await desk.draw(), /Sam Sample/, 'a renewed sign-in of the same person changes nothing');
  school = 'eastmad';
  await empty('the school at the top');
  await sellToSam(desk);
  desk.tap('pos-school', { 'data-id': 'verona' });
  await empty('the school making the sale');
  await sellToSam(desk);
  who = 'other@example.test';
  await empty('another login');
  await sellToSam(desk);
  desk.clickOnPage('sign-out');
  await empty('signing out');
});

test('picking the first school for a sale keeps what is in the cart', async () => {
  const desk = await start({ school: () => 'all' });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-school', { 'data-id': 'verona' });
  assert.match(await desk.draw(), /pos-remove/);
});

test('nothing empties the sale while a charge is on its way, and its answer is shown to whoever comes back', async () => {
  let answer = (_value: unknown) => {};
  const wait = new Promise(resolve => { answer = resolve; });
  const desk = await start({ answer: (call: { path: string }) => (call.path === '/v1/pos/charge' ? wait : null) });
  await sellToSam(desk);
  desk.tap('pos-checkout');
  await desk.draw();
  assert.equal(desk.desk.resetSale(), false);
  desk.tap('pos-new-sale');
  desk.clickOnPage('sign-out');
  desk.desk.openTab('register');
  assert.match(await desk.draw(), /Sam Sample[\s\S]*Working…/);
  desk.leave(false);
  answer(paid());
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
  desk.desk.openTab('register');
  const html = await desk.draw();
  assert.match(html, /\$10\.55 charged to Visa ending 1111/, 'the answer that came while they were elsewhere');
  assert.match(html, /<h2>Done</); assert.doesNotMatch(html, /pos-line/);
  assert.equal(desk.charges().length, 1);
  desk.desk.openTab('register');
  assert.doesNotMatch(await desk.draw(), /ending 1111/, 'shown once');
});

test('an answer that never came keeps the sale through every way of leaving, until staff start a new one', async () => {
  const desk = await start({ answer: (call: { path: string }) => (call.path === '/v1/pos/charge' ? { offline: true } : null) });
  await sellToSam(desk);
  desk.tap('pos-checkout');
  await desk.draw();
  desk.leave();
  assert.match(await desk.draw(), /We do not know yet if this went through/);
  desk.clickOnPage('sign-out');
  assert.match(await desk.draw(), /We do not know yet if this went through/);
  // The connection is still gone, so the first tap can only say it could not check. The second one leaves it.
  desk.tap('pos-new-sale');
  assert.match(await desk.draw(), /could not be checked, so it may have gone through[\s\S]*Start a new sale anyway/);
  desk.tap('pos-new-sale');
  assert.doesNotMatch(await desk.draw(), /Sam Sample|may or may not/);
});

test('a declined card keeps the buyer and the cart, and the reason is still there after coming back', async () => {
  const desk = await start({ answer: (call: { path: string }) => (call.path === '/v1/pos/charge' ? { ok: false, status: 402, body: { charged: false, error: { code: 'charge_declined', message: 'Visa ending 1111 was not charged. The bank said no to this payment.' } } } : null) });
  await sellToSam(desk);
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /The bank said no/);
  desk.leave();
  assert.match(await desk.draw(), /Continue the sale for Sam\?[\s\S]*The bank said no/);
  desk.tap('pos-resume');
  assert.match(await desk.draw(), /Charge \$10\.55 to Visa ending 1111/);
});

