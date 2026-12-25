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
  const state = { served: html, publishedAt: OPENED as number | null, down: false, hangs: false, reads: 0, reloads: 0, typed: '', now: OPENED + HOUR, hidden: false };
  const listeners: Record<string, () => void> = {};
  const timers: Array<{ every: number; run: () => void }> = [];
  const bars: any[] = [];
  const context: any = {
    console, Promise, CRM_LIVE_DESK: true,
    Date: class extends Date { static now() { return state.now; } },
    location: { pathname: '/crm/', reload: () => { state.reloads += 1; } },
    setInterval: (run: () => void, every: number) => { timers.push({ run, every }); },
    setTimeout: (run: () => void) => { if (state.hangs) setImmediate(run); return 0; },
    fetch: async (path: string, init: any) => {
      state.reads += 1;
      assert.deepEqual([path, init.cache], ['/crm/', 'no-store']);
      if (state.hangs) return new Promise(() => {});
      if (state.down) throw new TypeError('offline');
      return new Response(state.served, { headers: state.publishedAt ? { 'last-modified': new Date(state.publishedAt).toUTCString() } : {} });
    },
    document: {
      lastModified: new Date(OPENED).toString(),
      get visibilityState() { return state.hidden ? 'hidden' : 'visible'; },
      querySelectorAll: (what: string) => (/script/.test(what) ? assets.map(at => ({ getAttribute: (name: string) => (name === (/\.css/.test(at) ? 'href' : 'src') ? at : null) })) : state.typed ? [{ value: state.typed }] : []),
      getElementById: () => bars[0] || null,
      createElement: () => {
        const span = { textContent: '' };
        const bar: any = { innerHTML: '', setAttribute() {}, querySelector: () => span, span, addEventListener: (_: string, run: any) => { bar.run = run; }, remove: () => { bars.length = 0; } };
        return bar;
      },
      body: { appendChild: (bar: any) => { bars.push(bar); } },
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
  return { state, bars, timers, listeners, press, sent, money, version: context.CrmVersion, settle: async () => { for (let i = 0; i < 20; i += 1) await new Promise(done => setImmediate(done)); } };
}
const publish = (page: ReturnType<typeof boot>, at = OPENED + HOUR) => { page.state.served = html.replace('20261225-readiness', '20270102-next'); page.state.publishedAt = at; };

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
  page.state.typed = 'A note';
  page.press('now');
  assert.match(page.bars[0].span.textContent, /clears what you typed/);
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
  assert.deepEqual([{ enabled: true }, { schools: [{ on: true }] }, { schools: [{ paused: false }] }, { retryDays: [3] }, { finishMemberships: true }].map(config), [true, true, true, true, true]);
  assert.deepEqual([{ enabled: false }, { schools: [{ on: false }] }, { schools: [{ paused: true }] }, { finishMemberships: false }].map(config), [false, false, false, false]);
  assert.deepEqual([{ allowCardRefunds: true }, { allowCardRefunds: false }].map(body => post('billing/controls', body, 'PUT')), [true, false]);
});

test('every request the desk sends goes through the check, and the page loads it first', () => {
  assert.match(portal, /root\.CrmVersion \? root\.CrmVersion\.guard\(path, options, send\) : send\(\)/);
  assert.ok(html.indexOf('ui/version-check.js') < html.indexOf('ui/portal.js'));
});
