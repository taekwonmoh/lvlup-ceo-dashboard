/** The register always says who is paying and with what, and never starts on cash. Invented people. Nothing is charged. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CAP, NEW, PAT, SAM, register } from './pos-register-harness.ts';

const start = async (over = {}) => { const desk = register(over); desk.desk.openTab('register'); await desk.draw(); return desk; };
const chosen = (html: string) => [...html.matchAll(/class="chip on" data-act="pos-pay" data-id="(\w+)"/g)].map(found => found[1]);

test('the bar at the top names the student and their card, and the button says the same', async () => {
  const desk = await start();
  const empty = await desk.draw();
  assert.match(empty, /No one chosen[\s\S]*data-act="pos-find"[^>]*>Find student<[\s\S]*data-act="pos-guest"[^>]*>Walk-in</);
  assert.ok(empty.indexOf('class="pos-who') < empty.indexOf('class="pos-items'), 'before the items');
  desk.tap('pos-find');
  desk.type('pos-member-q', 'sam');
  assert.match(await desk.draw(), new RegExp(`data-act="pos-member" data-id="${SAM}"><strong>Sam Sample</strong><span class="meta">Waunakee`));
  desk.tap('pos-member', { 'data-id': SAM });
  desk.tap('pos-add', { 'data-id': CAP });
  const html = await desk.draw();
  assert.match(html, /Paying: <strong>Sam Sample<\/strong>, Visa ending 1111[\s\S]*data-act="pos-find"[^>]*>Change</);
  assert.match(html, />Charge \$10\.55 to Visa ending 1111</);
});

test('a card the server names the owner of is called theirs, and nobody is guessed', async () => {
  const methods = [{ id: 'm1', label: 'Visa ending 1234', methodType: 'card', expMonth: 1, expYear: 2099, isDefault: true, owner: { guardianId: 'g', name: 'Jo Sample' } }];
  const desk = await start({ answer: (call: { path: string }) => (call.path.startsWith('/v1/payment-methods') ? { ok: true, status: 200, body: { methods } } : null) });
  desk.tap('pos-member', { 'data-id': SAM });
  desk.tap('pos-add', { 'data-id': CAP });
  const html = await desk.draw();
  assert.match(html, /Paying: <strong>Sam Sample<\/strong>, Jo’s Visa ending 1234/);
  assert.match(html, />Charge \$10\.55 to Jo’s Visa ending 1234</);
});

test('no sale starts with cash chosen, for a student with a card, without one, or for a walk-in', async () => {
  for (const pick of [['pos-member', SAM], ['pos-member', NEW], ['pos-guest', '']]) {
    const desk = await start();
    desk.tap('pos-add', { 'data-id': CAP });
    assert.deepEqual(chosen(await desk.draw()), [], 'nobody is chosen yet');
    desk.tap(pick[0], { 'data-id': pick[1] });
    assert.deepEqual(chosen(await desk.draw()), pick[0] === 'pos-guest' ? [] : ['card']);
    desk.tap('pos-pay', { 'data-id': 'cash' });
    assert.deepEqual(chosen(await desk.draw()), ['cash']);
    desk.tap('pos-member', { 'data-id': PAT });
    assert.deepEqual(chosen(await desk.draw()), ['card'], 'the next buyer does not start on cash');
  }
});

test('a login that may not take cash sees no Cash and no Check, and cannot be left on one', async () => {
  const desk = await start({ mayCash: false });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-guest');
  assert.doesNotMatch(await desk.draw(), />Cash<|>Check</);
  desk.tap('pos-pay', { 'data-id': 'cash' });
  assert.deepEqual(chosen(await desk.draw()), []);
  desk.tap('pos-checkout');
  await desk.draw();
  assert.equal(desk.calls.length, 0);
  const owner = await start({ mayCash: true });
  owner.tap('pos-add', { 'data-id': CAP });
  owner.tap('pos-guest');
  assert.match(await owner.draw(), />Cash<[\s\S]*>Check</);
});

test('nothing is taken before somebody says who is paying and how', async () => {
  const desk = await start();
  desk.tap('pos-add', { 'data-id': CAP });
  assert.match(await desk.draw(), />Choose who is paying</);
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /Say who is paying first\. Find the student, or tap Walk-in\./);
  desk.tap('pos-guest');
  assert.doesNotMatch(await desk.draw(), /Say who is paying first/, 'they said');
  assert.match(await desk.draw(), />Choose how they pay</);
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /Choose how they are paying first\./);
  desk.tap('pos-pay', { 'data-id': 'new' });
  assert.doesNotMatch(await desk.draw(), /Choose how they are paying first/, 'they chose');
  assert.equal(desk.calls.length, 0);
});

test('the name is at the top of the cart at every width, and the register opens at the top of the page', async () => {
  const desk = register();
  desk.desk.startCharge(SAM, 'waunakee');
  desk.desk.openTab('register');
  const html = await desk.draw();
  assert.match(html, /id="pos-cart">[\s\S]*class="pos-cart-for">Sam Sample<[\s\S]*class="pos-who-in"><div class="pos-who"><p>Paying: <strong>Sam Sample<\/strong>, Visa ending 1111/);
  assert.deepEqual(desk.scrolled, [0]);
  await desk.draw();
  assert.deepEqual(desk.scrolled, [0], 'only when it is opened');
  const css = readFileSync(new URL('../ui/pos-card.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /[^{}]*pos-who-in\s*(,[^{}]*)?\{\s*display:\s*none/);
  assert.match(css, /\.pos-who-in \{ position: sticky/);
});

test('a student the page cannot name is never sold to as a walk-in', async () => {
  const GONE = '00000000-0000-4000-8000-000000000999';
  const desk = await start({ mayCash: true });
  desk.tap('pos-member', { 'data-id': GONE });
  desk.tap('pos-add', { 'data-id': CAP });
  desk.tap('pos-pay', { 'data-id': 'cash' });
  desk.tap('pos-checkout');
  assert.match(await desk.draw(), /This student did not load\. Tap Change and find them again\./);
  assert.equal(desk.calls.length, 0);
  // A payment that is owed says who it is for.
  desk.desk.startDue({ id: { registrationId: 'r1' }, title: 'Event payment', desc: 'Camp', who: 'Uma Stone', memberId: GONE, cents: 5000, fixed: false, category: 'events', locationId: 'waunakee' });
  assert.match(await desk.draw(), /Paying: <strong>Uma Stone<\/strong>/);
});
