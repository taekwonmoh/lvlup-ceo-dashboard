/**
 * Upgrade promotions: the card on Inventory, against a made-up CRM that answers the way
 * crm/src/upgrade-promos.ts does. The page may only show what the server said, and only send what
 * was picked and typed. Nothing here reaches a network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { promoWords } from '../src/upgrade-promos.ts';

type Row = Record<string, any>;
type Call = { method: string; path: string; body?: any };
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const SOURCE = read('../ui/upgrade-promo-admin.js');
const SPRING = 'aaaaaaaa-0000-4000-8000-000000000001';
const INVITE = 'aaaaaaaa-0000-4000-8000-000000000002';

function saved(over: Row = {}): Row {
  const promo: Row = { id: SPRING, name: 'Spring <b>open house', programs: ['adp', 'tiger_leaders'], feeOffCents: 20000, monthsOff: 1, startsOn: null, endsOn: '2099-03-31', active: true,
    createdBy: 'owner@example.test', updatedBy: null, updatedAt: null, state: 'live', ...over };
  promo.words = promoWords(promo as any);
  return promo;
}

function boot(over: { on?: boolean; mayManage?: boolean; mayLegacy?: boolean; answer?: (call: Call) => unknown; live?: boolean } = {}) {
  const fields: Record<string, any> = {};
  const context: Record<string, any> = { console, Intl, Date, Promise, JSON, atob, document: { getElementById: (id: string) => fields[id] || null } };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context, { filename: 'upgrade-promo-admin.js' });
  const page = context.CrmUpgradePromoAdmin;
  const crm = { promos: [saved(), saved({ id: INVITE, name: 'Invitation', programs: ['legacy'], feeOffCents: 5000, monthsOff: 0, endsOn: null, active: false, state: 'off' })], serial: 10 };
  const calls: Call[] = [];
  const toasts: string[] = [];
  const state = { renders: 0, token: 'token' };
  const listBody = () => ({ on: true, mayManage: true, mayLegacy: over.mayLegacy !== false, today: '2099-01-10', mostCents: 34900, fees: { adp: 34900, tiger_leaders: 34900, legacy: 20000 }, promos: crm.promos });
  function answer(call: Call): unknown {
    if (over.on === false) return call.method === 'GET' ? { ok: true, status: 200, body: { on: false } } : { ok: false, status: 409, body: { error: { code: 'promos_off', message: 'Upgrade promotions are not on yet. Nothing was saved.' } } };
    if (over.mayManage === false) return { ok: true, status: 200, body: { on: true, mayManage: false } };
    if (call.method === 'GET') return { ok: true, status: 200, body: listBody() };
    const body = call.body;
    const before = crm.promos.find(promo => promo.id === body.id);
    const next = saved({ ...(before || {}), ...body, id: body.id || `aaaaaaaa-0000-4000-8000-0000000000${++crm.serial}`, state: body.active ? 'live' : 'off' });
    crm.promos = before ? crm.promos.map(promo => (promo.id === next.id ? next : promo)) : [next, ...crm.promos];
    return { ok: true, status: 200, body: { saved: true, id: next.id, ...listBody() } };
  }
  const ctx: Row = {
    esc: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    live: over.live !== false, token: () => state.token, render() { state.renders += 1; }, toast: (_tone: string, text: string) => { toasts.push(text); },
    api(path: string, opts?: { method?: string; body?: any }) {
      const call: Call = { method: opts?.method || 'GET', path, body: opts?.body === undefined ? undefined : JSON.parse(JSON.stringify(opts.body)) };
      calls.push(call);
      return Promise.resolve(over.answer?.(call) || answer(call));
    },
  };
  const wait = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
  const node = (attrs: Row) => ({ getAttribute: (name: string) => attrs[name] ?? null });
  /** A new draw puts what the page knows in every box. */
  async function draw(): Promise<string> {
    await wait();
    page.card(ctx);
    await wait();
    const html = page.card(ctx);
    for (const id of Object.keys(fields)) delete fields[id];
    return html;
  }
  return {
    page, ctx, crm, calls, toasts, state, wait, draw,
    tap: (act: string, attrs: Row = {}) => page.handle(act, node(attrs), ctx),
    type: (id: string, value: string) => { fields[id] = { id, value }; return page.onInput(fields[id]); },
    tick: (id: string, on = true) => { fields[id] = { id, checked: on }; return page.onInput(fields[id]); },
    posts: () => calls.filter(call => call.method === 'POST'),
    text: (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ').replace(/\s+/g, ' '),
  };
}

test('while the switch is off, or for a login that does not set up discounts, nothing is drawn and nothing is sent', async () => {
  for (const over of [{ on: false }, { mayManage: false }, { live: false }]) {
    const desk = boot(over);
    assert.equal(await desk.draw(), '');
    assert.equal(await desk.draw(), '');
    assert.equal(desk.calls.length, over.live === false ? 0 : 1);
    assert.equal(desk.state.renders, 0);
    assert.equal(desk.tap('pos-up-new'), true);
    assert.equal(desk.tap('pos-up-save'), true);
    assert.equal(desk.type('pos-up-name', 'Sneaky'), false);
    await desk.wait();
    assert.equal(await desk.draw(), '');
    assert.equal(desk.posts().length, 0);
  }
  // A tap that is not this card's is left for the page.
  assert.equal(boot().tap('pos-da-new'), false);
});

test('the card lists every promotion in the server\'s words, with where it stands today', async () => {
  const desk = boot();
  const html = await desk.draw();
  assert.match(html, /^<details class="card sda"><summary data-act="pos-up-open">Upgrade promotions<\/summary>/);
  assert.match(html, /<strong>Spring &lt;b&gt;open house<\/strong><small>\$200\.00 off the upgrade fee and the old price for up to 1 more bill, for ADP and Tiger Leaders\. Through Mar 31, 2099\.<\/small><small>Running today<\/small>/);
  assert.match(html, /<strong>Invitation<\/strong><small>\$50\.00 off the upgrade fee, for Legacy\. Ongoing, with no end date\.<\/small><small>Turned off<\/small>/);
  assert.match(html, /data-act="pos-up-toggle" data-id="aaaaaaaa-0000-4000-8000-000000000001">Turn off</);
  assert.match(html, /data-act="pos-up-toggle" data-id="aaaaaaaa-0000-4000-8000-000000000002">Turn on</);
  assert.doesNotMatch(html, /<b>/, 'a name is never markup');
  assert.deepEqual(desk.calls.map(call => call.method + ' ' + call.path), ['GET /v1/upgrade-promos']);
  desk.tap('pos-up-open');
  assert.match(await desk.draw(), /^<details class="card sda" open>/);
});

test('adding a promotion sends what was typed, in cents, and an ongoing one has no end date', async () => {
  const desk = boot();
  await desk.draw();
  desk.tap('pos-up-new');
  let html = await desk.draw();
  assert.match(html, /<h3>Add a promotion<\/h3>/);
  assert.match(desk.text(html), /Name .* Which upgrades is it for\? ADP Tiger Leaders Legacy Dollars off the upgrade fee .* Bills that keep the old price None 1 bill 2 bills .* Start date .* End date Leave it empty and it keeps running until you turn it off\. On Save Not now/);
  assert.match(html, /id="pos-up-from" value="" autocomplete="off" type="date"/);

  // What is wrong is said on the page, and nothing is sent.
  desk.tap('pos-up-save');
  assert.match(desk.text(await desk.draw()), /Give the promotion a name\./);
  desk.type('pos-up-name', '  Summer   kickoff ');
  desk.tap('pos-up-save');
  assert.match(desk.text(await desk.draw()), /A promotion takes money off the fee, keeps the old price for 1 or 2 bills, or both\./);
  desk.type('pos-up-amount', 'lots');
  desk.tap('pos-up-save');
  assert.match(desk.text(await desk.draw()), /Enter the money off as dollars and cents, like 100 or 49\.50\./);
  desk.type('pos-up-amount', '$150');
  desk.type('pos-up-from', '2099-06-10');
  desk.type('pos-up-to', '2099-06-01');
  desk.tap('pos-up-save');
  html = await desk.draw();
  assert.match(desk.text(html), /The end date is before the start date\./);
  assert.match(html, /id="pos-up-name" value="  Summer   kickoff "/, 'what was typed stays in the boxes');
  assert.equal(desk.posts().length, 0);

  desk.type('pos-up-to', '');
  desk.type('pos-up-months', '2');
  desk.tick('pos-up-for-tiger_leaders');
  desk.tap('pos-up-save');
  await desk.wait();
  assert.deepEqual(desk.posts()[0].body, { name: 'Summer kickoff', programs: ['adp', 'tiger_leaders'], feeOffCents: 15000, monthsOff: 2, startsOn: '2099-06-10', endsOn: null, active: true });
  html = await desk.draw();
  assert.deepEqual(desk.toasts, ['Saved.']);
  assert.doesNotMatch(html, /<h3>Add a promotion/);
  assert.match(html, /<strong>Summer kickoff<\/strong><small>\$150\.00 off the upgrade fee and the old price for up to 2 more bills, for ADP and Tiger Leaders\. From Jun 10, 2099, with no end date\.<\/small>/);
  assert.equal(desk.calls.filter(call => call.method === 'GET').length, 1, 'the save answers with the list');
});

test('changing and turning off send the whole promotion with its id, and a refusal is shown in the server\'s words', async () => {
  const desk = boot();
  await desk.draw();
  desk.tap('pos-up-edit', { 'data-id': SPRING });
  const html = await desk.draw();
  assert.match(html, /<h3>Change this promotion<\/h3>/);
  assert.match(html, /id="pos-up-name" value="Spring &lt;b&gt;open house"/);
  assert.match(html, /id="pos-up-amount" value="200"/);
  assert.match(html, /<option value="1" selected>1 bill<\/option>/);
  assert.match(html, /id="pos-up-to" value="2099-03-31"/);
  assert.match(html, /id="pos-up-for-adp" checked.*id="pos-up-for-tiger_leaders" checked.*id="pos-up-for-legacy">/);
  desk.type('pos-up-amount', '99.5');
  desk.tap('pos-up-save');
  await desk.wait();
  assert.deepEqual(desk.posts()[0].body, { id: SPRING, name: 'Spring <b>open house', programs: ['adp', 'tiger_leaders'], feeOffCents: 9950, monthsOff: 1, startsOn: null, endsOn: '2099-03-31', active: true });

  desk.tap('pos-up-toggle', { 'data-id': SPRING });
  await desk.wait();
  assert.deepEqual(desk.posts()[1].body, { id: SPRING, name: 'Spring <b>open house', programs: ['adp', 'tiger_leaders'], feeOffCents: 9950, monthsOff: 1, startsOn: null, endsOn: '2099-03-31', active: false });
  assert.deepEqual(desk.toasts, ['Saved.', 'Turned off.']);
  assert.match(await desk.draw(), /data-id="aaaaaaaa-0000-4000-8000-000000000001">Turn on</);

  const refused = boot({ answer: call => (call.method === 'POST' ? { ok: false, status: 400, body: { error: { code: 'bad_amount', message: 'The money off cannot be more than the fee, which is $349.00. Nothing was saved.' } } } : undefined) });
  await refused.draw();
  refused.tap('pos-up-edit', { 'data-id': SPRING });
  refused.tap('pos-up-save');
  await refused.wait();
  const after = await refused.draw();
  assert.match(refused.text(after), /The money off cannot be more than the fee, which is \$349\.00\. Nothing was saved\./);
  assert.match(after, /<h3>Change this promotion<\/h3>/, 'the form stays open');

  // No answer: it may or may not be saved, so the list is read again and the person is told to look.
  const lost = boot({ answer: call => (call.method === 'POST' ? { ok: false, offline: true, status: 0, body: null } : undefined) });
  await lost.draw();
  lost.tap('pos-up-new');
  lost.type('pos-up-name', 'Summer');
  lost.type('pos-up-amount', '50');
  lost.tap('pos-up-save');
  await lost.wait();
  assert.match(lost.text(await lost.draw()), /The connection dropped, so it may or may not be saved\. Look for it in the list below before you save again\./);
  assert.equal(lost.calls.filter(call => call.method === 'GET').length, 2);
});

test('a person who sets up discounts and is not an owner has no Legacy box and cannot change a Legacy promotion', async () => {
  const desk = boot({ mayLegacy: false });
  const html = await desk.draw();
  assert.match(html, /<strong>Invitation<\/strong>.*Only an owner changes this one\./);
  assert.doesNotMatch(html, /data-id="aaaaaaaa-0000-4000-8000-000000000002"/);
  desk.tap('pos-up-edit', { 'data-id': INVITE });
  assert.doesNotMatch(await desk.draw(), /<h3>Change this promotion/);
  desk.tap('pos-up-toggle', { 'data-id': INVITE });
  await desk.wait();
  assert.equal(desk.posts().length, 0);
  desk.tap('pos-up-new');
  const form = await desk.draw();
  assert.doesNotMatch(form, /pos-up-for-legacy/);
  assert.match(desk.text(form), /Only an owner sets up a promotion for Legacy\./);
});

test('the card has no confirm or alert, is wired into both pages, and its sentences have no dashes', () => {
  assert.doesNotMatch(SOURCE, /\bconfirm\(|\balert\(|\bprompt\(/);
  assert.doesNotMatch(SOURCE.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''), /[—–]/);
  assert.match(read('../index.html'), /<script src="\.\/ui\/upgrade-promo-admin\.js\?v=[^"]+"><\/script>/);
  assert.match(read('../preview/staff.html'), /<script src="\.\.\/ui\/upgrade-promo-admin\.js"><\/script>/);
  const desk = read('../ui/pos-desk.js');
  assert.match(desk, /CrmUpgradePromoAdmin\.card\(ctx\)/);
  assert.match(desk, /act\.indexOf\('pos-up-'\) === 0/);
  assert.match(desk, /id\.indexOf\('pos-up-'\) === 0/);
});
