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

/** `saved` is what this browser already had in localStorage. */
export function bootDesk(hash: string, first: Answer, width = 0, saved: Record<string, string> = {}) {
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
  const context: Record<string, unknown> = {
    console, URL, URLSearchParams, Promise, Intl,
    location: { href: 'https://staff.lvlupma.com/crm/' + hash, pathname: '/crm/', search: '', hash, hostname: 'staff.lvlupma.com', origin: 'https://staff.lvlupma.com' },
    history: { replaceState() {}, pushState() {} },
    navigator: { userAgent: 'test', clipboard: null },
    sessionStorage: session,
    localStorage: kept,
    matchMedia: (query: string) => ({ matches: width > 0 && fits(query, width), addEventListener() {}, addListener() {} }),
    innerWidth: width || 1280, innerHeight: 900, scrollY: 0, scrollTo() {},
    addEventListener: (type: string, fn: Handler) => listen('window ' + type, fn), removeEventListener() {},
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
    fields,
    html: () => app.innerHTML,
    count: (path: string) => calls.filter((row) => row === path).length,
    total: () => calls.length,
    paths: () => calls.slice(),
    answerWith(next: Answer) { answer = next; },
    /** An event of the document, or of the window as 'window popstate'. */
    fire(type: string, event: Record<string, unknown> = {}) { let on = true; for (const fn of handlers[type] || []) if (on) fn({ preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() { on = false; }, ...event } as any); },
    async settle() { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); },
    click(act: string, attrs: Record<string, string> = {}) {
      const el = { getAttribute: (name: string) => (name === 'data-act' ? act : attrs[name] ?? null), closest: (_sel: string): unknown => null, classList: { contains: () => false } };
      el.closest = (sel: string) => (sel === '[data-act]' ? el : null);
      for (const fn of handlers.click || []) fn({ target: el, preventDefault() {}, stopPropagation() {} });
    },
    /** Tells the page that another tab changed what this browser saves. */
    otherTab(change: (saved: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void }) => void) {
      change(context.localStorage as ReturnType<typeof memory>);
      for (const fn of handlers['window storage'] || []) fn({});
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
    typeInto(id: string, value: string, attrs: Record<string, string> = {}) {
      fields[id] = value;
      const el = { id, value, getAttribute: (name: string) => (name === 'id' ? id : attrs[name] ?? null), closest: () => null, matches: () => false, classList: { contains: () => false } };
      for (const fn of handlers.input || []) fn({ target: el, preventDefault() {}, stopPropagation() {} });
    },
  };
}
