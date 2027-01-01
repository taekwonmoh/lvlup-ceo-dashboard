/**
 * Boots the real live Staff CRM scripts against a tiny DOM and a stubbed fetch.
 * Nothing here reaches the network.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

export type Reply = { status: number; body: unknown };
type Answer = (path: string, body?: any, method?: string, query?: URLSearchParams) => Reply | Promise<Reply>;
type Handler = (event: Record<string, unknown>) => void;

export const REFUSED: Reply = { status: 401, body: { error: { message: 'Sign in again.' } } };
const LIMIT = 400;

function memory() {
  const rows = new Map<string, string>();
  return {
    getItem: (key: string) => (rows.has(key) ? rows.get(key)! : null),
    setItem: (key: string, value: string) => { rows.set(key, String(value)); },
    removeItem: (key: string) => { rows.delete(key); },
  };
}

/** Enough of a media query for the width rules the desk asks about. */
function fits(query: string, width: number) {
  const min = /min-width:\s*(\d+)px/.exec(query);
  const max = /max-width:\s*(\d+)px/.exec(query);
  if (!(min || max) || /orientation|pointer|hover/.test(query)) return false;
  return (!min || width >= Number(min[1])) && (!max || width <= Number(max[1]));
}

/**
 * clock is the time on the wall at the school, like '16:25'. Left out, it is the real time.
 * `saved` is what this browser already had in localStorage.
 * `signedOut` boots the page with no login at all, as a kiosk or a new phone opens it.
 * `day` pins the calendar date, like '2027-01-01', so a test does not follow the real clock.
 */
export function bootDesk(hash: string, first: Answer, width = 0, clock = '', saved: Record<string, string> = {}, signedOut = false, day = '') {
  let answer = first;
  const calls: string[] = [];
  /** Form fields a test has filled in, by element id. */
  const fields: Record<string, string> = {};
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
  const kept = memory();
  for (const [key, value] of Object.entries(saved)) kept.setItem(key, value);
  const onWindow: Record<string, Handler[]> = {};
  // The address may start with a query, as in '?school=verona#today'. The query is kept apart from the #page, as a browser does.
  const cut = hash.startsWith('?') ? (hash.indexOf('#') < 0 ? hash.length : hash.indexOf('#')) : 0;
  const query = hash.slice(0, cut);
  hash = hash.slice(cut);
  const location = { href: 'https://staff.lvlupma.com/crm/' + query + hash, pathname: '/crm/', search: query, hash, hostname: 'staff.lvlupma.com', origin: 'https://staff.lvlupma.com' };
  /** Enough of the browser's history for the Back button. */
  const entries: { hash: string; search: string; state: unknown }[] = [{ hash, search: query, state: null }];
  let at = 0;
  const goTo = (value: string, search = location.search) => { location.hash = value; location.search = search; location.href = 'https://staff.lvlupma.com/crm/' + search + value; };
  const write = (state: unknown, url: unknown) => {
    if (url == null || url === '') return { state, hash: location.hash, search: location.search };
    const to = new URL(String(url), location.href);
    return { state, hash: to.hash, search: to.search };
  };
  const step = (by: number) => {
    if (!entries[at + by]) return;
    at += by;
    goTo(entries[at].hash, entries[at].search);
    setImmediate(() => { for (const fn of onWindow.popstate || []) fn({ state: entries[at].state }); });
  };
  const history = {
    scrollRestoration: 'auto',
    get state() { return entries[at].state; },
    get length() { return entries.length; },
    replaceState(state: unknown, _title: string, url?: string) { entries[at] = write(state, url); goTo(entries[at].hash, entries[at].search); },
    pushState(state: unknown, _title: string, url?: string) { entries.splice(at + 1, entries.length, write(state, url)); at += 1; goTo(entries[at].hash, entries[at].search); },
    back() { step(-1); }, forward() { step(1); },
  };
  const context: Record<string, unknown> = {
    console, URL, URLSearchParams, Promise, Intl,
    location, history,
    navigator: { userAgent: 'test', clipboard: null },
    sessionStorage: session,
    localStorage: kept,
    matchMedia: (query: string) => ({ matches: width > 0 && fits(query, width), addEventListener() {}, addListener() {} }),
    innerWidth: width || 1280, innerHeight: 900, scrollY: 0, scrollTo() {},
    addEventListener: (type: string, fn: Handler) => { (onWindow[type] = onWindow[type] || []).push(fn); }, removeEventListener() {},
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0,
    document: {
      body, head: node(), documentElement: node(), activeElement: null, readyState: 'complete',
      getElementById: (id: string) => (id === 'app' ? app : id in fields ? Object.assign(node(), { id, value: fields[id], focus() {}, setSelectionRange() {} }) : null),
      querySelector: () => null, querySelectorAll: () => [], createElement: node, addEventListener: listen,
    },
    crypto: globalThis.crypto,
    fetch: (url: string, init?: { body?: string; method?: string }) => {
      const path = new URL(url).pathname;
      calls.push(path);
      // A broken guard would spin forever. Stop answering so the test fails instead of hanging.
      if (calls.length > LIMIT) return new Promise(() => {});
      return new Promise((resolve) => setImmediate(resolve)).then(() => answer(path, init?.body ? JSON.parse(init.body) : undefined, init?.method || 'GET', new URL(url).searchParams)).then((reply) => ({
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
  if (day) vm.runInContext(`{ const Real = Date; const pinned = Date.parse('${day}T18:00:00Z');
    globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(pinned); } static now() { return pinned; } }; }`, context);
  else if (clock) vm.runInContext(`{ const Real = Date;
    const part = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Real()).split(':').map(Number);
    const want = '${clock}'.split(':').map(Number);
    const by = ((want[0] - part[0]) * 60 + want[1] - part[1]) * 60000;
    globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + by); } static now() { return Real.now() + by; } }; }`, context);
  const html = read('../index.html');
  for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(code, context);
  const files = [...html.matchAll(/<script src="\.\/([^"?]+)[^"]*"/g)].map((row) => row[1]);
  for (const file of files) {
    if (file === 'ui/staff.js' && !signedOut) {
      (context.CrmUi as { setFirebaseIdToken: (value: string) => void }).setFirebaseIdToken('aaa.bbb.ccc');
    }
    vm.runInContext(read('../' + file), context, { filename: file });
  }
  return {
    context,
    fields,
    html: () => app.innerHTML,
    /** Another address in the address bar, or a link inside the page. The browser adds a step for it that carries nothing. */
    go(to: string) { if (to !== location.hash) history.pushState(null, '', to); for (const fn of onWindow.hashchange || []) fn({}); },
    count: (path: string) => calls.filter((row) => row === path).length,
    total: () => calls.length,
    paths: () => calls.slice(),
    answerWith(next: Answer) { answer = next; },
    /** An event of the document, or of the window as 'window popstate'. */
    fire(type: string, event: Record<string, unknown> = {}) { let on = true; for (const fn of (type.startsWith('window ') ? onWindow[type.slice(7)] : handlers[type]) || []) if (on) fn({ preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() { on = false; }, ...event } as any); },
    async settle() { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); },
    click(act: string, attrs: Record<string, string> = {}, checked?: boolean) {
      const el = { checked, getAttribute: (name: string) => (name === 'data-act' ? act : attrs[name] ?? null), closest: (_sel: string): unknown => null, classList: { contains: () => false } };
      el.closest = (sel: string) => (sel === '[data-act]' ? el : null);
      for (const fn of handlers.click || []) fn({ target: el, preventDefault() {}, stopPropagation() {} });
    },
    /** The address after the #, and how many steps Back would take. */
    where: () => location.hash,
    /** The part of the address before the #, like '?school=verona'. */
    query: () => location.search,
    depth: () => at,
    back() { history.back(); },
    forward() { history.forward(); },
    press(key: string) {
      for (const fn of handlers.keydown || []) fn({ key, target: { tagName: 'INPUT' }, preventDefault() {}, stopPropagation() {} });
    },
    /** True when the browser would ask before it leaves the page. */
    leaving() { let asks = false; for (const fn of onWindow.beforeunload || []) fn({ preventDefault() { asks = true; } }); return asks; },
    /** Enter in a form with no address of its own. True when the page stays. */
    submit() { let stays = false; for (const fn of handlers.submit || []) fn({ target: { getAttribute: () => null }, preventDefault() { stays = true; } }); return stays; },
    /** Tells the page that another tab changed what this browser saves. */
    otherTab(change: (saved: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void }) => void) {
      change(context.localStorage as ReturnType<typeof memory>);
      for (const fn of onWindow.storage || []) fn({});
    },
    /** Types in a box, flips a switch (boolean), or picks from a list. */
    type(act: string, attrs: Record<string, string>, value: string | boolean) {
      const box = typeof value === 'boolean';
      const el = {
        id: '', tagName: 'INPUT', type: box ? 'checkbox' : 'text', value: box ? 'on' : value, checked: value === true,
        getAttribute: (name: string) => (name === 'data-act' ? act : attrs[name] ?? null), closest: () => null, classList: { contains: () => false },
      };
      for (const kind of ['input', 'change']) for (const fn of handlers[kind] || []) fn({ target: el, preventDefault() {}, stopPropagation() {} });
    },
    /** Types in the box with this id, and leaves the text there to be read. */
    typeInto(id: string, value: string, attrs: Record<string, string> = {}, within = '') {
      fields[id] = value;
      const el = { id, value, getAttribute: (name: string) => (name === 'id' ? id : attrs[name] ?? null), closest: (sel: string) => (within && sel === within ? {} : null), matches: () => false, classList: { contains: () => false } };
      for (const fn of handlers.input || []) fn({ target: el, preventDefault() {}, stopPropagation() {} });
    },
  };
}

export type Sent = { method: string; path: string; body: any };
/** A page with every write kept in `sent`. `special` answers first, then `rest`. Clicks wait for the answers. */
export async function openDesk(hash: string, rest: Answer, special: (sent: Sent, query: URLSearchParams) => Reply | undefined = () => undefined, width = 1280, clock = '') {
  const sent: Sent[] = [];
  const page = bootDesk(hash, (path, body, method = 'GET', query = new URLSearchParams()) => {
    const call = { method, path, body };
    if (method !== 'GET') sent.push(call);
    return special(call, query) ?? rest(path, body, method, query);
  }, width, clock);
  await page.settle();
  const click = async (act: string, attrs: Record<string, string> = {}) => { page.click(act, attrs); await page.settle(); };
  /** A tap on a button that is really on the page: its act and its words, with whatever it carries. */
  const tap = async (act: string, words: string) => {
    const found = [...page.html().matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].filter(([, attrs, inside]) => attrs.includes(`data-act="${act}"`) && inside.replace(/<[^>]*>/g, '').includes(words)).pop();
    if (!found) throw new Error(`no ${act} button says ${words}`);
    await click(act, Object.fromEntries([...found[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(row => [row[1], row[2]])));
  };
  return { ...page, sent, click, tap, posts: (path: string) => sent.filter(row => row.path === path), text: () => page.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
