/** A page left open while a newer CRM is published: the bar, and the money buttons. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../ui/version-check.js', import.meta.url), 'utf8');
const portal = readFileSync(new URL('../ui/portal.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const HOUR = 3600000;
const OPENED = Date.parse('2027-01-02T15:00:00Z');

function boot() {
  const assets = [...html.matchAll(/(href|src)="(\.\/[^"]+)"/g)].map(row => row[2]);
  const state = { served: html, publishedAt: OPENED as number | null, down: false, hangs: false, stuck: false, reads: 0, reloads: 0, moved: false, now: OPENED + HOUR, hidden: false };
  const listeners: Record<string, () => void> = {};
  const timers: Array<{ every: number; run: () => void }> = [];
  const once: Array<{ after: number; run: () => void }> = [];
  const bars: any[] = [];
  const context: any = {
    console, Promise, CRM_LIVE_DESK: true,
    Date: class extends Date { static now() { return state.now; } },
    location: { pathname: '/crm/', reload: () => { state.reloads += 1; } },
    setInterval: (run: () => void, every: number) => { timers.push({ run, every }); },
    setTimeout: (run: () => void, after: number) => { once.push({ run, after }); if (state.hangs) setImmediate(run); return 0; },
    AbortController,
    fetch: async (path: string, init: any) => {
      state.reads += 1;
      assert.deepEqual([path, init.cache], ['/crm/', 'no-store']);
      if (state.hangs || state.stuck) return new Promise(() => {});
      if (state.down) throw new TypeError('offline');
      return new Response(state.served, { headers: state.publishedAt ? { 'last-modified': new Date(state.publishedAt).toUTCString() } : {} });
    },
    document: {
      lastModified: new Date(OPENED).toString(),
      get visibilityState() { return state.hidden ? 'hidden' : 'visible'; },
      querySelectorAll: (what: string) => (/script/.test(what) ? assets.map(at => ({ getAttribute: (name: string) => (name === (/\.css/.test(at) ? 'href' : 'src') ? at : null) })) : []),
      getElementById: () => bars[0] || null,
      createElement: () => {
        const span = { textContent: '' };
        const now = { textContent: '' };
        const bar: any = { innerHTML: '', setAttribute() {}, querySelector: (what: string) => (what === '.now' ? now : span), span, now, addEventListener: (_: string, run: any) => { bar.run = run; }, remove: () => { bars.length = 0; } };
        return bar;
      },
      body: { appendChild: (bar: any) => { bars.push(bar); }, classList: { toggle: (name: string, on: boolean) => { state.moved = on && name === 'has-new-version'; } } },
      addEventListener: (name: string, run: () => void) => { listeners[name] = run; },
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(code, context);
  const press = (className: string) => { const button = { className, textContent: '' }; bars[0].run({ target: { closest: () => button }, stopPropagation() {} }); return button; };
  const sent: string[] = [];
  const money = (reply: any = { ok: true, status: 200 }, body: any = { idempotencyKey: 'k1' }, path = '/v1/pos/charge') =>
    context.CrmVersion.guard(path, { method: 'POST', body }, async () => { sent.push(path); return reply; });
  /** Let the timers of this length go off. */
  const ring = (after: number) => { for (const row of once.splice(0)) if (row.after === after) row.run(); else once.push(row); };
  return { context, state, bars, timers, listeners, ring, press, sent, money, version: context.CrmVersion, settle: async () => { for (let i = 0; i < 20; i += 1) await new Promise(done => setImmediate(done)); } };
}
const publish = (page: ReturnType<typeof boot>, at = OPENED + HOUR) => { page.state.served = html.replace(/\?v=[^"]+/, '?v=20990101-next'); page.state.publishedAt = at; };

test('an open page says so once a newer one is published, and only a person reloads it', async () => {
  const page = boot();
  assert.deepEqual(page.timers.map(row => row.every), [600000]);
  page.listeners.visibilitychange();
  await page.settle();
  assert.deepEqual([page.state.reads, page.bars.length], [1, 0]);
  publish(page);
  page.state.hidden = true;
  page.state.now += HOUR;
  page.timers[0].run();
  await page.settle();
  assert.equal(page.state.reads, 1, 'a hidden tab does not ask');
  page.state.hidden = false;
  page.timers[0].run();
  await page.settle();
  assert.match(page.bars[0].innerHTML, /There is a new version\. Reload\./);
  assert.equal(page.state.reloads, 0);
  page.press('');
  assert.equal(page.bars.length, 0, 'Later puts it away');
  page.listeners.visibilitychange();
  assert.equal(page.bars.length, 1);
  // Always asked once: a cart or a closed message is not a text box anybody can look at.
  page.press('now');
  assert.deepEqual([page.bars[0].span.textContent, page.bars[0].now.textContent, page.state.reloads], ['Reload now? Anything not saved is cleared.', 'Yes, reload', 0]);
  page.ring(20000);
  assert.deepEqual([page.bars[0].span.textContent, page.bars[0].now.textContent], ['There is a new version. Reload.', 'Reload'], 'the question does not stay all day');
  page.press('now');
  assert.equal(page.state.reloads, 0);
  page.press('now');
  assert.equal(page.state.reloads, 1);
});

test('a page that is newer than the copy it reads, or cannot tell, is left alone', async () => {
  for (const change of [
    (page: any) => publish(page, OPENED - HOUR),
    (page: any) => { publish(page); page.state.publishedAt = null; },
    (page: any) => { page.state.publishedAt = OPENED + HOUR; }, // published again with nothing new in it
    (page: any) => { page.state.served = '<html>Sign in to the wifi</html>'; page.state.publishedAt = OPENED + HOUR; },
    (page: any) => { page.state.down = true; },
    (page: any) => { page.state.hangs = true; },
  ]) {
    const page = boot();
    change(page);
    assert.equal((await page.money()).status, 200);
    assert.deepEqual([page.sent.length, page.bars.length], [1, 0]);
  }
});

test('a money button in an old page asks for the reload and sends nothing', async () => {
  const page = boot();
  publish(page);
  const answer = await page.money();
  assert.deepEqual([answer.ok, answer.status, answer.body.error.code, page.sent.length, page.bars.length], [false, 409, 'old_page', 0, 1]);
  assert.match(answer.body.error.message, /Reload the page, then try again\. Nothing was sent\./);
  assert.equal(answer.body.reload, true);
});

test('a double press on Refund now in an old page leaves the refusal up to be read, and only a later press reloads', async () => {
  const page = boot();
  publish(page);
  await page.version.check();
  Object.assign(page.context, { crypto: globalThis.crypto, URLSearchParams });
  page.context.document.getElementById = (id: string) => (id === 'new-version' ? page.bars[0] || null : null);
  vm.runInContext(readFileSync(new URL('../ui/transactions-desk.js', import.meta.url), 'utf8'), page.context);
  const row = { paymentRef: 'p1', type: 'payment', status: 'paid', paidOn: '2027-01-02', method: 'Visa ending 1111', amountCents: 2110, refundableCents: 2110, canRefund: true };
  const sent: string[] = [];
  const ctx: any = {
    live: true, token: () => 'token-1', render() {}, esc: String, money: (cents: number) => '$' + (cents / 100).toFixed(2),
    api: (path: string, options: any = {}) => page.version.guard(path, options, async () => { if (options.method === 'POST') sent.push(path); return { ok: true, status: 200, body: { transactions: [row] } }; }),
  };
  const desk = page.context.CrmTransactions;
  assert.equal(await desk.openRefund(ctx, { paymentRef: 'p1', amountCents: 2110, reason: 'Wrong size' }), '');
  /** The main button is always in the same place. */
  const main = async () => {
    const act = /class="big primary" data-act="([^"]+)"/.exec(desk.dialog(ctx))![1];
    desk.handle(act, { getAttribute: () => null }, ctx);
    await page.settle();
    return act;
  };
  assert.equal(await main(), 'tx-refund-review');
  assert.equal(await main(), 'tx-refund-send');
  page.state.now += 250;
  assert.equal(await main(), 'tx-refund-reload');
  assert.deepEqual([page.state.reloads, sent.length], [0, 0]);
  assert.match(desk.dialog(ctx), /Nothing was refunded\.[\s\S]*new version of the CRM/);
  page.state.now += 1000;
  await main();
  assert.deepEqual([page.state.reloads, sent.length], [1, 0]);
});

test('a charge with no answer can still be asked about in the old page, with the same key only', async () => {
  const page = boot();
  await page.money({ ok: false, status: 0 });
  publish(page);
  page.state.now += HOUR;
  assert.equal((await page.money({ ok: true, status: 200 }, { idempotencyKey: 'k2' })).status, 409);
  assert.equal((await page.money()).status, 200);
  assert.equal((await page.money()).status, 409, 'it was answered, so the next one is a new charge');
  assert.equal(page.sent.length, 2);
});

test('a dropped cash sale or return is asked about with its own number too, and being signed out settles nothing', async () => {
  for (const body of [{ saleKey: 'c1' }, { returnKey: 'c1' }, { idempotencyKey: 'c1' }]) {
    const page = boot();
    const ask = (reply: any) => page.money(reply, body, '/v1/pos/manual-payment');
    await ask({ ok: false, status: 0 });
    publish(page);
    page.state.now += HOUR;
    for (const reply of [{ ok: false, status: 401 }, { ok: false, status: 503 }, { ok: false, status: 409, body: { error: { code: 'key_in_use' } } }, { ok: false, status: 409, body: { error: { code: 'possible_duplicate' } } }]) {
      assert.equal((await ask(reply)).status, reply.status, JSON.stringify([body, reply]));
    }
    assert.equal((await ask({ ok: true, status: 200 })).status, 200);
    assert.equal((await ask({ ok: true, status: 200 })).body.error.code, 'old_page');
  }
});

test('the reload is not offered while a payment is on its way or has no answer', async () => {
  const page = boot();
  await page.version.check();
  let answer: (reply: any) => void = () => {};
  const first = page.version.guard('/v1/pos/charge', { method: 'POST', body: { idempotencyKey: 'k1' } }, () => new Promise(done => { answer = done; }));
  await page.settle();
  publish(page);
  page.state.now += HOUR / 4;
  page.listeners.visibilitychange();
  await page.settle();
  assert.equal(page.bars.length, 0, 'still on its way');
  answer({ ok: false, status: 0 });
  await first;
  page.listeners.visibilitychange();
  assert.equal(page.bars.length, 0, 'no answer');
  const held = await page.money({ ok: true, status: 200 }, { idempotencyKey: 'k2' });
  assert.match(held.body.error.message, /another payment on this page has no answer yet.*press its button again first/);
  assert.equal(held.body.reload, false, 'a reload would lose that number');
  assert.equal(page.bars.length, 0);
  assert.equal((await page.money()).status, 200);
  assert.equal(page.bars.length, 1, 'answered, so it is offered');
});

test('a payment nobody asked about again does not hold the page forever, and a new sale lets it go', async () => {
  const page = boot();
  await page.money({ ok: false, status: 0 });
  publish(page);
  page.state.now += HOUR;
  page.timers[0].run();
  await page.settle();
  page.press('now');
  assert.match(page.bars[0].span.textContent, /A payment had no clear answer\. Look in Billing first/);
  assert.equal(page.state.reloads, 0);

  const desk = boot();
  await desk.money({ ok: false, status: 0 });
  publish(desk);
  desk.state.now += HOUR / 4;
  desk.listeners.visibilitychange();
  await desk.settle();
  assert.equal(desk.bars.length, 0);
  desk.version.forget('k1');
  assert.equal(desk.bars.length, 1);
  assert.match(readFileSync(new URL('../ui/pos-desk.js', import.meta.url), 'utf8'), /root\.CrmVersion\.forget\(saleKey\);\s+saleKey = '';/);
});

test('a look that never gets an answer is given up, and the next one works', async () => {
  const page = boot();
  page.state.stuck = true;
  page.listeners.visibilitychange();
  await page.settle();
  page.state.stuck = false;
  publish(page);
  page.ring(10000);
  await page.settle();
  page.timers[0].run();
  await page.settle();
  assert.deepEqual([page.state.reads, page.bars.length], [2, 1]);
});

test('charges, refunds, and switching on are held. Reading and switching off never are', () => {
  const { isMoney } = boot().version;
  const post = (path: string, body: any = {}, method = 'POST') => isMoney('/v1/' + path, { method, body });
  for (const row of ['pos/charge', 'pos/manual-payment', 'billing/payments/p1/refund', 'pro-shop/sales/s1/refund', 'pro-shop/sales/s1/exchange', 'admin/billing/run', 'admin/billing/items/i1/retry', 'installment-plans/payments/p1/take', 'billing/failed-payments/f1/retry']) assert.equal(post(row), true, row);
  assert.equal(post('admin/billing/schedules/s1/decide', { action: 'charge_now' }), true);
  assert.equal(post('admin/billing/schedules/s1/decide', { action: 'paid' }), false);
  assert.equal(post('installment-plans/payments/p1/take', { quote: true }), false);
  assert.equal(post('admin/billing/card-check'), false);
  assert.equal(isMoney('/v1/admin/billing/config', {}), false);
  const config = (body: any) => post('admin/billing/config', body, 'PATCH');
  assert.deepEqual([{ enabled: true }, { schools: [{ on: true }] }, { schools: [{ paused: false }] }, { retryDays: [3] }, { finishMemberships: true }, { goninjaUsesLvlupCard: true }].map(config), [true, true, true, true, true, true]);
  assert.deepEqual([{ enabled: false }, { schools: [{ on: false }] }, { schools: [{ paused: true }] }, { finishMemberships: false }, { goninjaUsesLvlupCard: false }].map(config), [false, false, false, false, false]);
  assert.deepEqual([{ allowCardRefunds: true }, { allowCardRefunds: false }].map(body => post('billing/controls', body, 'PUT')), [true, false]);
});

test('every request the desk sends goes through the check, and the page loads it first', () => {
  assert.match(portal, /root\.CrmVersion \? root\.CrmVersion\.guard\(path, options, send\) : send\(\)/);
  assert.ok(html.indexOf('ui/version-check.js') < html.indexOf('ui/portal.js'));
});

test('on a phone the page moves down by the bar, and back when the bar goes', async () => {
  const page = boot();
  publish(page);
  page.listeners.visibilitychange();
  await page.settle();
  assert.deepEqual([page.bars.length, page.state.moved], [1, true]);
  page.press('');
  assert.deepEqual([page.bars.length, page.state.moved], [0, false]);
  // Everything fixed or sticking to the top of a staff page starts under it.
  const css = readFileSync(new URL('../ui/portal.css', import.meta.url), 'utf8');
  for (const part of ['.utility', '.school-bar', '.sheet', '.drawer']) assert.match(css, new RegExp('body\\.has-new-version \\' + part + '[^}]*top: \\d+px'), part);
});
