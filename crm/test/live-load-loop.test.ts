/**
 * A failed live load must not refetch from render. Boots the real live Staff CRM
 * scripts against a tiny DOM and a stubbed fetch, then counts requests.
 * Nothing here reaches the network. Fake names only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

type Reply = { status: number; body: unknown };
type Answer = (path: string) => Reply | Promise<Reply>;
type Handler = (event: Record<string, unknown>) => void;

const REFUSED: Reply = { status: 401, body: { error: { message: 'Sign in again.' } } };
const LIMIT = 400;

function memory() {
  const rows = new Map<string, string>();
  return {
    getItem: (key: string) => (rows.has(key) ? rows.get(key)! : null),
    setItem: (key: string, value: string) => { rows.set(key, String(value)); },
    removeItem: (key: string) => { rows.delete(key); },
  };
}

function bootDesk(hash: string, first: Answer) {
  let answer = first;
  const calls: string[] = [];
  const handlers: Record<string, Handler[]> = {};
  const listen = (type: string, fn: Handler) => { (handlers[type] = handlers[type] || []).push(fn); };
  const node = () => ({
    innerHTML: '', style: {}, addEventListener: listen, setAttribute() {}, getAttribute: () => null,
    querySelector: () => null, querySelectorAll: () => [], appendChild() {}, classList: { add() {}, remove() {}, toggle() {} },
  });
  const app = node();
  const body = node();
  const session = memory();
  session.setItem('test', '1');
  const context: Record<string, unknown> = {
    console, URL, URLSearchParams, Promise, Intl,
    location: { href: 'https://staff.lvlupma.com/crm/' + hash, pathname: '/crm/', search: '', hash, hostname: 'staff.lvlupma.com', origin: 'https://staff.lvlupma.com' },
    history: { replaceState() {}, pushState() {} },
    navigator: { userAgent: 'test', clipboard: null },
    sessionStorage: session,
    localStorage: memory(),
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    innerWidth: 1280, innerHeight: 900, scrollY: 0, scrollTo() {},
    addEventListener() {}, removeEventListener() {},
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0,
    document: {
      body, head: node(), documentElement: node(), activeElement: null, readyState: 'complete',
      getElementById: (id: string) => (id === 'app' ? app : null),
      querySelector: () => null, querySelectorAll: () => [], createElement: node, addEventListener: listen,
    },
    fetch: (url: string) => {
      const path = new URL(url).pathname;
      calls.push(path);
      // A broken guard would spin forever. Stop answering so the test fails instead of hanging.
      if (calls.length > LIMIT) return new Promise(() => {});
      return new Promise((resolve) => setImmediate(resolve)).then(() => answer(path)).then((reply) => ({
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        text: () => Promise.resolve(JSON.stringify(reply.body)),
        json: () => Promise.resolve(reply.body),
      }));
    },
  };
  context.globalThis = context;
  context.window = context;
  context.self = context;
  vm.createContext(context);
  const html = read('../index.html');
  for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(code, context);
  const files = [...html.matchAll(/<script src="\.\/([^"?]+)[^"]*"/g)].map((row) => row[1]);
  for (const file of files) {
    if (file === 'ui/staff.js') {
      (context.CrmUi as { setFirebaseIdToken: (value: string) => void }).setFirebaseIdToken('aaa.bbb.ccc');
    }
    vm.runInContext(read('../' + file), context, { filename: file });
  }
  return {
    context,
    html: () => app.innerHTML,
    count: (path: string) => calls.filter((row) => row === path).length,
    total: () => calls.length,
    answerWith(next: Answer) { answer = next; },
    async settle() { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); },
    click(act: string, attrs: Record<string, string> = {}) {
      const el = { getAttribute: (name: string) => (name === 'data-act' ? act : attrs[name] ?? null), closest: (_sel: string): unknown => null, classList: { contains: () => false } };
      el.closest = (sel: string) => (sel === '[data-act]' ? el : null);
      for (const fn of handlers.click || []) fn({ target: el, preventDefault() {}, stopPropagation() {} });
    },
  };
}

const MEMBERS = '/v1/members';
const INVENTORY = '/v1/shop/inventory';
const INSTRUCTORS = '/v1/private-lessons/instructors';
const SLOTS = '/v1/private-lessons/slots';
const ROSTER: Reply = {
  status: 200,
  body: { members: [{ id: 'live-1', firstName: 'Jordan', lastName: 'Hale', locationId: 'waunakee', status: 'active' }] },
};

function signIn(desk: ReturnType<typeof bootDesk>) {
  desk.context.CrmGoogleSignIn = Object.assign({}, desk.context.CrmGoogleSignIn, {
    start: (done: (kind: string, token: string) => void) => done('token', 'ddd.eee.fff'),
  });
  desk.click('google-sign-in');
}

test('a refused roster makes one request, shows the error, and Retry makes one more', async () => {
  const desk = bootDesk('#members', () => REFUSED);
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 1);
  assert.match(desk.html(), /Sign in was not accepted for the roster/);
  assert.match(desk.html(), /data-act="retry-members">Retry</);
  assert.equal(desk.html().includes('Loading live students'), false);

  desk.click('retry-members');
  assert.match(desk.html(), /Loading live students/);
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 2);
  assert.match(desk.html(), /data-act="retry-members"/);

  // Other renders on the same screen do not ask again.
  desk.click('filter', { 'data-id': 'active' });
  desk.click('filter', { 'data-id': 'all' });
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 2);

  desk.answerWith((path) => (path === MEMBERS ? ROSTER : REFUSED));
  desk.click('retry-members');
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 3);
  assert.match(desk.html(), /Jordan Hale/);
  assert.equal(desk.html().includes('retry-members'), false);
});

test('an API outage makes one roster request and says it is offline', async () => {
  const desk = bootDesk('#members', () => { throw new Error('offline'); });
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 1);
  assert.match(desk.html(), /The live CRM API is offline\. The roster could not be loaded\./);
  assert.match(desk.html(), /data-act="retry-members"/);
});

test('a new sign-in loads the roster again after an error', async () => {
  const desk = bootDesk('#members', () => REFUSED);
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 1);
  desk.answerWith((path) => (path === MEMBERS ? ROSTER : { status: 200, body: {} }));
  signIn(desk);
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 2);
  assert.match(desk.html(), /Jordan Hale/);
});

test('a late refusal from the old sign-in does not replace the new roster', async () => {
  let refuseOld: (reply: Reply) => void = () => {};
  let asked = 0;
  const desk = bootDesk('#members', (path) => {
    if (path !== MEMBERS) return { status: 200, body: {} };
    asked += 1;
    return asked === 1 ? new Promise<Reply>((resolve) => { refuseOld = resolve; }) : ROSTER;
  });
  await desk.settle();
  signIn(desk);
  await desk.settle();
  assert.match(desk.html(), /Jordan Hale/);
  refuseOld(REFUSED);
  await desk.settle();
  assert.match(desk.html(), /Jordan Hale/);
  assert.equal(desk.html().includes('retry-members'), false);
  assert.equal(desk.count(MEMBERS), 2);
});

test('Messages shares the roster guard and the Retry button', async () => {
  const desk = bootDesk('#messages', () => REFUSED);
  await desk.settle();
  assert.equal(desk.count(MEMBERS), 1);
  assert.match(desk.html(), /data-act="retry-members"/);
});

test('a refused Pro Shop catalog makes one request and Retry makes one more', async () => {
  const desk = bootDesk('#pos', () => REFUSED);
  await desk.settle();
  assert.equal(desk.count(INVENTORY), 1);
  assert.match(desk.html(), /Pro Shop catalog could not be loaded/);
  assert.match(desk.html(), /data-act="pos-retry">Retry</);
  desk.click('pos-retry');
  await desk.settle();
  assert.equal(desk.count(INVENTORY), 2);
  desk.answerWith(() => ({ status: 200, body: {} }));
  signIn(desk);
  await desk.settle();
  assert.equal(desk.count(INVENTORY), 3);
});

test('a refresh of the sign-in token does not restart a refused Pro Shop load', async () => {
  let turn = 0;
  let desk: ReturnType<typeof bootDesk> | null = null;
  desk = bootDesk('#pos', () => {
    turn += 1;
    // Same as a forced Firebase refresh after a 401: a new token each time.
    if (desk) (desk.context.CrmUi as { setFirebaseIdToken: (value: string) => void }).setFirebaseIdToken('aaa.bbb.t' + turn);
    return REFUSED;
  });
  await desk.settle();
  assert.equal(desk.count(INVENTORY), 1);
});

test('Private Lessons does not loop when only the instructor list fails', async () => {
  const desk = bootDesk('#private-lessons', (path) => (path === SLOTS ? { status: 200, body: { slots: [] } } : REFUSED));
  await desk.settle();
  assert.equal(desk.count(INSTRUCTORS), 1);
  assert.equal(desk.count(SLOTS), 1);
  assert.match(desk.html(), /Private lessons could not be loaded/);
  assert.equal(desk.html().includes('No instructors yet'), false);
  desk.click('retry-private-lessons');
  await desk.settle();
  assert.equal(desk.count(INSTRUCTORS), 2);
  assert.equal(desk.count(SLOTS), 2);
});

test('no staff page keeps calling a refused API', async () => {
  const pages = ['#today', '#members', '#leads', '#trials', '#messages', '#pos', '#private-lessons', '#schedule', '#events',
    '#metrics', '#billing', '#failed-payments', '#card-rescue', '#pulse', '#radar', '#settings'];
  for (const page of pages) {
    const desk = bootDesk(page, () => REFUSED);
    await desk.settle();
    const settled = desk.total();
    assert.ok(settled < 60, page + ' made ' + settled + ' requests');
    await desk.settle();
    assert.equal(desk.total(), settled, page + ' kept asking');
  }
});
