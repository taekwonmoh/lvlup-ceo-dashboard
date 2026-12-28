/** The pay page on a public event link, run against a stand-in page and a stand-in CRM. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '../ui/event-pay.js'), 'utf8');
const API = 'https://lvlup-crm-api-prod.mike-moh.workers.dev';
const PAN = '4111' + '1111' + '1111' + '1111';
const QUOTE = { subtotalCents: 6500, discountCents: 0, feeCents: 195, totalCents: 6695, tierName: null, promoError: null };
const PAID = { status: 'paid', charged: true, receipt: { eventName: 'Camp', people: [{ name: 'Casey Sample', amountCents: 6500 }], ...QUOTE, methodLabel: 'Visa ending 1111', invoiceNumber: 'evt1', paidOn: '2026-12-24' } };
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

type Answer = { status: number; body: any } | null;
type More = { tiers?: unknown[]; price?: (path: string, body: any) => Answer; note?: string; model?: Record<string, unknown> };
function page(reply: (path: string, body: any) => Answer, memory: Record<string, string> = {}, more: More = {}) {
  const typed: Record<string, string> = { 'ep-child': 'Casey Sample', 'ep-name': 'Kim Sample', 'ep-email': 'kim@example.test', 'ep-pan': PAN, 'ep-exp': '12/30', 'ep-cvv': '123', 'ep-zip': '53597' };
  // Like a real page: drawing it again throws the old boxes away, and only what is drawn can be found.
  let nodes: Record<string, any> = {};
  let drawn = '';
  const calls: { path: string; body: any }[] = [];
  const app: any = { get innerHTML() { return drawn; }, set innerHTML(html: string) { drawn = html; nodes = {}; } };
  const find = (id: string) => (nodes[id] || [drawn, ...Object.values(nodes).map(node => node.innerHTML)].some(html => html.includes(`id="${id}"`))
    ? (nodes[id] ??= { get value() { return typed[id] || ''; }, focus() {}, scrollIntoView() {}, innerHTML: '', textContent: '' }) : null);
  const usual: Record<string, Answer> = {
    '/pay-config': { status: 200, body: { ready: true, environment: 'live', clientKey: 'k', apiLoginId: 'l' } }, '/pay-quote': { status: 200, body: { quote: QUOTE, full: false } },
  };
  const world: any = {
    crypto: globalThis.crypto, setTimeout: (fn: () => void, ms: number) => (ms < 1000 ? setTimeout(fn, 0) : 0),
    CrmAcceptReady: { dispatchData: (_: unknown, done: (out: unknown) => void) => done({ messages: { resultCode: 'Ok' }, opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'token' } }) },
    sessionStorage: { getItem: (k: string) => memory[k] ?? null, setItem: (k: string, v: string) => { memory[k] = v; }, removeItem: (k: string) => { delete memory[k]; } },
    document: { getElementById: find, querySelector: () => null },
    fetch: async (url: string, options?: { body?: string }) => {
      const path = url.replace(`${API}/v1/public/events/camp`, '');
      const body = options?.body ? JSON.parse(options.body) : null;
      calls.push({ path, body });
      const out = path in usual ? (more.price ? more.price(path, body) : usual[path]) : reply(path, body);
      if (!out) throw new TypeError('connection lost');
      return { status: out.status, json: async () => out.body };
    },
  };
  world.globalThis = world;
  vm.runInNewContext(source, world);
  const open = (api = API) => world.CrmEventPay.open({
    app, api, model: { slug: 'camp', title: 'Camp <b>', locationId: 'waunakee', tiers: more.tiers || [], ...more.model }, when: 'Mar 22', school: 'LVLUP Waunakee', note: more.note,
    fieldsHtml: () => '', readFields() {}, missingField: () => '', answers: () => ({}), calendar() {}, back() { drawn = 'the event'; }, waitlist() {},
  });
  const press = async (act: string, i = '') => { app.onclick({ target: { closest: () => ({ disabled: false, getAttribute: (name: string) => (name === 'data-i' ? i : act) }) } }); await settle(); };
  const pays = () => calls.filter(call => call.path === '/pay').map(call => call.body);
  const pick = async (id: string) => { app.onchange({ target: { id: 'ep-tier', value: id } }); await settle(); };
  const change = async (id: string, value: string | boolean, event: string | null = null) => { app.onchange({ target: { id, value, checked: value === true, getAttribute: () => event } }); await settle(); };
  return { app, calls, memory, get nodes() { return nodes; }, change, open, pays, pick, press, typed, usual };
}

test('a guest pays once, the card number never leaves the page, and only the server says paid', async () => {
  const p = page(() => ({ status: 200, body: PAID }));
  p.open();
  await settle();
  assert.equal(p.nodes['ep-pay'].textContent, 'Pay $66.95');
  assert.doesNotMatch(p.app.innerHTML, /Camp <b>/);
  void p.press('pay');
  await p.press('pay');
  assert.equal(p.pays().length, 1);
  assert.match(p.pays()[0].key, /^[a-f0-9]{36}$/);
  assert.deepEqual([p.pays()[0].expectedTotalCents, p.pays()[0].opaqueData.dataValue], [6695, 'token']);
  assert.doesNotMatch(JSON.stringify(p.calls), new RegExp(PAN));
  assert.match(p.app.innerHTML, /Total paid/);
});

test('a decline is told in the server words and the next press is a new payment', async () => {
  const p = page(() => ({ status: 402, body: { status: 'declined', error: { message: 'The bank said no.' } } }));
  p.open();
  await settle();
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /The bank said no/);
  await p.press('pay');
  assert.equal(new Set(p.pays().map(body => body.key)).size, 2);
  assert.doesNotMatch(p.app.innerHTML, /signed up/);
});

test('a lost answer keeps its key: asked about first, sent again with the same one, and remembered after a reload', async () => {
  let known = false;
  const p = page(path => path === '/pay' ? null : known ? { status: 200, body: PAID } : { status: 404, body: { error: {} } });
  p.open();
  await settle();
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /will not be charged twice/);
  await p.press('pay');
  assert.equal(new Set(p.pays().map(body => body.key)).size, 1);
  known = true;
  const later = page(() => ({ status: 200, body: PAID }), p.memory);
  later.open();
  await settle();
  assert.equal(later.calls[0].path, `/orders/${p.pays()[0].key}`);
  assert.match(later.app.innerHTML, /Total paid/);
});

test('a changed price is shown and not charged until the parent presses Pay again', async () => {
  let total = 7210;
  const p = page(() => ({ status: 409, body: { error: { code: 'total_changed', message: 'The price changed.' }, quote: { ...QUOTE, totalCents: total } } }));
  p.open();
  await settle();
  await p.press('pay');
  assert.equal(p.nodes['ep-pay'].textContent, 'Pay $72.10');
  assert.equal(p.pays().length, 1);
});

test('card details are only taken when the page talks to the CRM itself', () => {
  const p = page(() => null);
  assert.equal(p.open('https://evil.example'), false);
  assert.equal(p.open('https://someone-else.workers.dev'), false);
  assert.match(readFileSync(join(here, '../preview/event.html'), 'utf8'), /event-pay\.js[\s\S]*event-page\.js/);
});

test('a payment that was being checked and turns out declined goes back to the form, and paying again is a new payment', async () => {
  let settled = false;
  const no = { status: 402, body: { status: 'declined', error: { message: 'Your card was not charged. Nothing was booked.' } } };
  const p = page(path => (path === '/pay' ? { status: 202, body: { status: 'checking', message: 'Do not pay again.' } } : settled ? no : { status: 202, body: { status: 'checking', message: 'Do not pay again.' } }));
  p.open();
  await settle();
  await p.press('pay');
  assert.match(p.app.innerHTML, /Your payment is being checked/);
  assert.match(p.app.innerHTML, /data-ep="back"/, 'there is a way off this page');
  settled = true;
  await p.press('look');
  assert.match(p.nodes['ep-error'].innerHTML, /Your card was not charged/);
  assert.match(p.app.innerHTML, /id="ep-child"[^>]*value="Casey Sample"/, 'the names are still there');
  assert.doesNotMatch(p.app.innerHTML, new RegExp(PAN));
  await p.press('pay');
  assert.equal(new Set(p.pays().map(body => body.key)).size, 2);
});

test('after a reload, a payment that was declined says so before the form is used again', async () => {
  const p = page(() => ({ status: 402, body: { status: 'declined', error: { message: 'Your card was not charged.' } } }), { 'eventPay:camp': 'a'.repeat(36) });
  p.open();
  await settle();
  assert.match(p.nodes['ep-error'].innerHTML, /Your card was not charged/);
  assert.equal(p.memory['eventPay:camp'], undefined);
});

test('a server that is down does not make the page forget a payment it sent', async () => {
  for (const answer of [null, { status: 503, body: {} }]) {
    const memory = { 'eventPay:camp': 'b'.repeat(36) };
    const p = page(() => answer, memory);
    p.open();
    await settle();
    assert.match(p.app.innerHTML, /Do not pay again yet/);
    assert.equal(memory['eventPay:camp'], 'b'.repeat(36));
    await p.press('back');
    await settle();
    assert.equal(p.app.innerHTML, 'the event', 'the page does not come back by itself');
  }
});

test('no connection is not the same as not open: it says so and has a Try again', async () => {
  let down = true;
  const p = page(() => null, {}, { price: path => (down ? null : p.usual[path]) });
  p.open();
  await settle();
  assert.match(p.app.innerHTML, /We could not reach the school/);
  assert.doesNotMatch(p.app.innerHTML, /not available/);
  down = false;
  await p.press('again');
  assert.equal(p.nodes['ep-pay'].textContent, 'Pay $66.95');

  let lost = true;
  const q = page(() => null, {}, { price: path => (path === '/pay-quote' && lost ? null : q.usual[path]) });
  q.open();
  await settle();
  assert.match(q.nodes['ep-price'].innerHTML, /could not reach the school[\s\S]*data-ep="price"[^>]*>Try again/);
  assert.equal(q.nodes['ep-pay'].disabled, true);
  lost = false;
  await q.press('price');
  assert.equal(q.nodes['ep-pay'].textContent, 'Pay $66.95');

  const shut = page(() => null, {}, { price: () => ({ status: 200, body: { ready: false } }) });
  shut.open();
  await settle();
  assert.match(shut.app.innerHTML, /Paying online is not available/);
});

test('price options that changed while the page was open are redrawn, and the old choice is dropped', async () => {
  const now = [{ id: 'new', name: 'Full <day>', amountCents: 6500 }];
  const p = page(() => null, {}, {
    tiers: [{ id: 'old', name: 'Half day', amountCents: 3000 }],
    price: (path, body) => (path === '/pay-quote' && body.tierId === 'old'
      ? { status: 400, body: { error: { code: 'bad_tier', message: 'The price options for this event changed. Choose one again.' }, tiers: now } } : p.usual[path]),
  });
  p.open();
  await settle();
  await p.pick('old');
  assert.match(p.nodes['ep-tiers'].innerHTML, /Full &lt;day&gt;, \$65\.00/);
  assert.doesNotMatch(p.nodes['ep-tiers'].innerHTML, /Half day/);
  assert.match(p.nodes['ep-error'].innerHTML, /price options for this event changed/);
  assert.equal(p.nodes['ep-pay'].disabled, true);
  await p.pick('new');
  assert.equal(p.nodes['ep-pay'].disabled, false);
});

const forTwo = (people: number) => ({ ...QUOTE, subtotalCents: 6500 * people, feeCents: 195 * people, totalCents: 6695 * people, people: Array.from({ length: people }, () => ({ listCents: 6500 })) });
const several = (more: Record<string, unknown> = {}) => page(() => ({ status: 200, body: { ...PAID, receipt: { ...PAID.receipt, ...forTwo(2), people: [{ name: 'Casey Sample', amountCents: 6500 }, { name: 'Drew Sample', amountCents: 6500 }] } } }), {}, {
  model: { maxChildren: 6 }, price: (path, body) => (path === '/pay-quote' ? { status: 200, body: { quote: forTwo(body.people || 1), full: false, ...(more.quote as object) } } : { status: 200, body: { ready: true, environment: 'live', clientKey: 'k', apiLoginId: 'l' } }),
});

test('several children on one payment: a box and a price for each, the typed card stays, and one charge with all of them', async () => {
  const p = several();
  p.open();
  await settle();
  assert.match(p.app.innerHTML, /data-ep="add-child">Add another child/);
  const card = p.nodes['ep-pan'];
  await p.press('add-child');
  assert.match(p.nodes['ep-kids'].innerHTML, /Child 1[\s\S]*value="Casey Sample"[\s\S]*Child 2[\s\S]*id="ep-child-2"/);
  assert.equal(p.nodes['ep-pan'], card, 'the card boxes were not drawn again');
  assert.match(p.nodes['ep-price'].innerHTML, /2 children at \$65\.00 each<\/dt><dd>\$130\.00/);
  assert.equal(p.nodes['ep-pay'].textContent, 'Pay $133.90');

  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /Enter the age of child 1\./);
  p.typed['ep-age'] = '9';
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /Enter the name of child 2\./);
  Object.assign(p.typed, { 'ep-child-2': 'casey sample', 'ep-age-2': '6' });
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /casey sample is listed twice/);
  assert.equal(p.pays().length, 0);
  p.typed['ep-child-2'] = 'Drew Sample';
  await p.press('pay');
  assert.deepEqual([p.pays().length, p.pays()[0].expectedTotalCents, p.pays()[0].children], [1, 13390, [{ name: 'Casey Sample', age: '9' }, { name: 'Drew Sample', age: '6' }]]);
  assert.match(p.app.innerHTML, /Casey Sample, Drew Sample are signed up/);
  assert.match(p.app.innerHTML, /<dt>Drew Sample<\/dt><dd>\$65\.00/);
});

test('taking a child off asks for the price again, six is the most, and one child is sent the same as before', async () => {
  const p = several();
  p.open();
  await settle();
  for (let i = 0; i < 5; i += 1) await p.press('add-child');
  assert.doesNotMatch(p.nodes['ep-kids'].innerHTML, /data-ep="add-child"/);
  assert.match(p.nodes['ep-kids'].innerHTML, /One sign-up can bring 6 children/);
  for (let i = 5; i > 0; i -= 1) await p.press('drop-child', String(i));
  assert.equal(p.nodes['ep-pay'].textContent, 'Pay $66.95');
  await p.press('pay');
  assert.deepEqual([p.pays()[0].child, 'children' in p.pays()[0]], ['Casey Sample', false]);
  const old = page(() => null);
  old.open();
  await settle();
  assert.doesNotMatch(old.app.innerHTML, /add-child/, 'a CRM that takes one child at a time does not offer more');
});

test('fewer spots than children says so and does not let them pay', async () => {
  const p = several({ quote: { short: 1, quote: forTwo(2) } });
  p.open();
  await settle();
  assert.match(p.nodes['ep-price'].innerHTML, /Only 1 spot is left\. Take a child off/);
  assert.equal(p.nodes['ep-pay'].disabled, true);
});

test('the pay page says to text, never to call, and names the right school', async () => {
  for (const [locationId, says] of [['verona', /text \(608\) 200-2480 and say it is for LVLUP Verona/], ['goninjaV', /text \(608\) 200-5253 and say it is for Go Ninja Verona/]] as const) {
    const p = page(() => ({ status: 200, body: PAID }), {}, { model: { locationId } });
    p.open();
    await settle();
    assert.match(p.app.innerHTML, says);
    await p.press('pay');
    assert.match(p.app.innerHTML, says);
    assert.doesNotMatch(p.app.innerHTML, /\bcall\b/i);
  }
});

const BELTS = [{ key: 'tigers', name: 'Tigers' }, { key: 'yellow', name: 'Yellow' }, { key: 'red', name: 'Red' }];
const VIEW = {
  who: 'visiting', suggested: 'traditional', extraCents: 2000, extraPackageCents: 4000,
  events: [{ key: 'forms', name: 'Traditional <b>Forms' }, { key: 'combat', name: 'Combat Weapons' }, { key: 'xtreme', name: 'Not for them' }],
  groups: [{ key: 'traditional', name: 'Traditional', included: ['forms'], extras: ['combat'], oneCents: 6000, packageCents: 12000 }],
  fee: { name: 'Processing fee', cents: 500, when: 'extras', per: 'sign_up', keep: true },
  package: { name: '2-Invitational Package', jersey: true, sizes: ['Youth S', 'Adult M'], otherDate: { name: 'Spring Invitational', startsOn: '2027-04-10' } },
};
test('a visiting competitor picks a belt and events, sees each line from the server, and sends the choice, never a price', async () => {
  const asked: any[] = [];
  const lines = [{ label: 'Traditional, 2-Invitational Package (free jersey)', cents: 12000 }, { label: 'Extra event: Combat Weapons, both dates', cents: 4000 }, { label: 'Processing fee (not refundable)', cents: 500 }];
  const entry = { lines, totalCents: 16500, eventNames: ['Traditional Forms', 'Combat Weapons'], jerseySize: 'Adult M' };
  const people = [{ name: 'Casey Sample', amountCents: 16500, entry }];
  const quote = { subtotalCents: 16500, discountCents: 0, feeCents: 495, totalCents: 16995, tierName: null, promoError: null, people };
  const p = page(() => ({ status: 200, body: { status: 'paid', charged: true, receipt: { ...PAID.receipt, ...quote, eventName: 'Fall Invitational', secondDate: { name: 'Spring Invitational', startsOn: '2027-04-10' } } } }), {}, {
    model: { tournament: { open: true, visitors: true, belts: BELTS } },
    price: (path, body) => { if (path !== '/pay-quote') return { status: 200, body: { ready: true, environment: 'live', clientKey: 'k', apiLoginId: 'l' } }; asked.push(body); return { status: 200, body: { quote: body.entry ? quote : null, full: false, tournament: body.rank ? VIEW : null } }; },
  });
  p.open();
  await settle();
  assert.match(p.app.innerHTML, /Who is competing/);
  assert.match(p.app.innerHTML, /id="ep-born" type="date"/);
  assert.doesNotMatch(p.app.innerHTML, /id="ep-age"/);
  assert.match(p.nodes['ep-price'].innerHTML, /Pick the belt/);
  await p.change('ep-rank', 'red');
  assert.match(p.nodes['ep-picks'].innerHTML, /Traditional &lt;b&gt;Forms.*In the price.*Combat Weapons.*\+\$20\.00/s);
  assert.doesNotMatch(p.nodes['ep-picks'].innerHTML, /Not for them/, 'only what the group may do');
  await p.change('', true, 'forms');
  await p.change('', true, 'combat');
  await p.change('ep-package', true);
  assert.match(p.nodes['ep-picks'].innerHTML, /Also signs you up for Spring Invitational on April 10, 2027\. Free jersey/);
  assert.match(p.nodes['ep-price'].innerHTML, /Choose a jersey size/);
  assert.equal(p.nodes['ep-pay'].disabled, true);
  await p.change('ep-size', 'Adult M');
  assert.deepEqual(asked.at(-1), { tierId: null, promoCode: null, rank: 'red', entry: { group: 'traditional', events: ['forms', 'combat'], package: true, jerseySize: 'Adult M' } });
  assert.match(p.nodes['ep-price'].innerHTML, /both dates<\/dt><dd>\$40\.00.*Processing fee \(not refundable\)<\/dt><dd>\$5\.00.*Card fee<\/dt><dd>\$4\.95.*\$169\.95/s);
  assert.match(p.nodes['ep-price'].innerHTML, /\(free jersey\)<small>For Traditional Forms\. Jersey: Adult M\.<\/small>/, 'the first line says what it is for');
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /birth date/);
  p.typed['ep-born'] = '2015-06-01';
  await p.press('pay');
  assert.match(p.nodes['ep-error'].innerHTML, /martial arts school/);
  p.typed['ep-school'] = 'Sample Martial Arts';
  await p.press('pay');
  const sent = p.pays()[0];
  assert.deepEqual([sent.rank, sent.birthDate, sent.school, sent.entry.events, sent.expectedTotalCents], ['red', '2015-06-01', 'Sample Martial Arts', ['forms', 'combat'], 16995]);
  assert.match(p.app.innerHTML, /Traditional Forms, Combat Weapons.*Also signed up for Spring Invitational on April 10, 2027\. Free jersey: Adult M\./s);
  assert.match(p.app.innerHTML, /Sign up someone else/);
});

const FEE = { name: 'Processing fee', cents: 500, when: 'extras', per: 'sign_up', keep: true };
const COLOR = { ...VIEW.groups[0], extras: ['combat', 'xtreme'] };
const BLACK = { key: 'champion', name: 'Champion', included: ['forms'], extras: ['xtreme'], oneCents: 7000, packageCents: 14000 };
/** A tournament where the red belts are in another group. */
function tourneyPage() {
  const asked: any[] = [];
  const p = page(() => null, {}, {
    model: { tournament: { open: true, visitors: true, belts: BELTS } },
    price: (path, body) => {
      if (path !== '/pay-quote') return { status: 200, body: { ready: true, environment: 'live', clientKey: 'k', apiLoginId: 'l' } };
      asked.push(body);
      const group = body.rank === 'red' ? BLACK : COLOR;
      return { status: 200, body: { quote: body.entry ? QUOTE : null, full: false, tournament: body.rank ? { ...VIEW, fee: FEE, suggested: group.key, groups: [group] } : null } };
    },
  });
  return Object.assign(p, { asked }) as typeof p & { asked: any[] };
}

test('Back and in again keeps the names, the belt, and the events, but never the card', async () => {
  const p = tourneyPage();
  p.open();
  await settle();
  p.typed['ep-school'] = 'Sample Martial Arts';
  await p.change('ep-rank', 'yellow');
  await p.change('', true, 'forms');
  await p.change('', true, 'combat');
  await p.press('back');
  assert.equal(p.app.innerHTML, 'the event');
  p.open();
  await settle();
  assert.match(p.app.innerHTML, /id="ep-child"[^>]* value="Casey Sample"/);
  assert.match(p.app.innerHTML, /id="ep-school"[^>]* value="Sample Martial Arts"/);
  assert.match(p.app.innerHTML, /<option value="yellow" selected>/);
  assert.match(p.nodes['ep-picks'].innerHTML, /data-ep-event="forms" checked.*data-ep-event="combat" checked/s);
  assert.deepEqual(p.asked.at(-1).entry.events, ['forms', 'combat'], 'and the total is asked for again');
  assert.doesNotMatch(p.app.innerHTML, new RegExp(PAN));
});

test('an event that is not a tournament opens empty after Back, as it always did', async () => {
  const p = page(() => null);
  p.open();
  await settle();
  await p.press('back');
  p.open();
  await settle();
  assert.match(p.app.innerHTML, /id="ep-child"[^>]* value=""/);
});

test('another belt keeps the events that both groups have, and drops only the others', async () => {
  const p = tourneyPage();
  p.open();
  await settle();
  await p.change('ep-rank', 'yellow');
  for (const one of ['forms', 'combat', 'xtreme']) await p.change('', true, one);
  await p.change('ep-rank', 'red');
  assert.deepEqual([p.asked.at(-1).entry.group, p.asked.at(-1).entry.events], ['champion', ['forms', 'xtreme']]);
});

test('the fee is said next to the extra events, and the total stays on the screen while events are checked', async () => {
  const p = tourneyPage();
  p.open();
  await settle();
  await p.change('ep-rank', 'yellow');
  assert.match(p.nodes['ep-picks'].innerHTML, /With one or more extra events there is also one \$5\.00 processing fee\. It is not refundable\./);
  assert.equal(p.nodes['ep-now'].hidden, true, 'no total yet');
  await p.change('', true, 'forms');
  assert.deepEqual([p.nodes['ep-now'].hidden, p.nodes['ep-now'].textContent], [false, 'Total $66.95']);
  assert.match(readFileSync(join(here, '../ui/event-page.css'), 'utf8'), /\.ep-now \{ position: sticky; bottom: 0;/);
});

test('no words about the fee when every extra event of the group is in one price', async () => {
  const p = page(() => ({ status: 500, body: {} }), {}, {
    model: { tournament: { open: true, visitors: true, belts: BELTS } },
    price: path => (path !== '/pay-quote' ? { status: 200, body: { ready: true, environment: 'live', clientKey: 'k', apiLoginId: 'l' } }
      : { status: 200, body: { quote: null, full: false, tournament: { ...VIEW, groups: [{ ...VIEW.groups[0], addOn: { name: 'Combat', events: ['combat'], oneCents: 2000, packageCents: 4000 } }] } } }),
  });
  p.open();
  await settle();
  await p.change('ep-rank', 'yellow');
  assert.match(p.nodes['ep-picks'].innerHTML, /Combat Weapons/);
  assert.doesNotMatch(p.nodes['ep-picks'].innerHTML, /processing fee/);
});

test('one fee for each person: it is said for every group, also one with no extra events, and it is said once', async () => {
  const words = async (fee: object, extras: string[]) => {
    const p = page(() => ({ status: 500, body: {} }), {}, {
      model: { tournament: { open: true, visitors: true, belts: BELTS } },
      price: path => (path !== '/pay-quote' ? { status: 200, body: { ready: true, environment: 'live', clientKey: 'k', apiLoginId: 'l' } }
        : { status: 200, body: { quote: null, full: false, tournament: { ...VIEW, fee, groups: [{ ...VIEW.groups[0], extras }] } } }),
    });
    p.open();
    await settle();
    await p.change('ep-rank', 'yellow');
    return p.nodes['ep-picks'].innerHTML as string;
  };
  const once = { name: 'Processing fee', cents: 500, when: 'always', per: 'sign_up', keep: false };
  for (const extras of [[], ['combat']]) {
    const html = await words(once, extras);
    assert.match(html, /<p class="meta">Each person pays one \$5\.00 processing fee\. It is added once, with the first event\.<\/p>/);
    assert.equal(html.match(/processing fee/g)!.length, 1);
    assert.doesNotMatch(html, /not refundable|extra events there is also/);
  }
  assert.match(await words({ ...once, keep: true }, []), /Each person pays one \$5\.00 processing fee\. It is added once, with the first event\. It is not refundable\.<\/p>/);
  assert.match(await words({ ...once, per: 'event' }, []), /<p class="meta">Each event also adds a \$5\.00 processing fee\.<\/p>/);
  // A tournament that staff left on the older rule says what it said before.
  assert.match(await words({ ...once, when: 'extras' }, ['combat']), /<p class="meta">With one or more extra events there is also one \$5\.00 processing fee\.<\/p>/);
  assert.doesNotMatch(await words({ ...once, when: 'extras' }, []), /processing fee/);
  // A name staff gave the fee keeps its capitals inside the sentence. Only a plain first word is made small.
  assert.match(await words({ ...once, name: 'ATA sign-up fee' }, []), /Each person pays one \$5\.00 ATA sign-up fee\. It is added once, with the first event\./);
  assert.match(await words({ ...once, name: 'Sign-up fee' }, []), /Each person pays one \$5\.00 sign-up fee\./);
  // The fee of the ready-made ATA Regional, as the server sends it: its own name, and it is not given back.
  const ata = await words({ name: 'ATA sign-up fee', cents: 500, when: 'always', per: 'sign_up', keep: true }, ['combat']);
  assert.match(ata, /<p class="meta">Each person pays one \$5\.00 ATA sign-up fee\. It is added once, with the first event\. It is not refundable\.<\/p>/);
  assert.doesNotMatch(ata, /[Pp]rocessing fee/, 'the page prints the name the tournament has, and no other');
});
