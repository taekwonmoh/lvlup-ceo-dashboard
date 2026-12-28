/** The clock, schedule and time off of the classic dashboard, run on made-up records. It is the page's own code,
 * read from classic.html. Its saves go into the record given here. No network and no Firebase. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

process.env.TZ = 'America/Chicago'; // the classic page uses the clock of the computer it is on

const page = readFileSync(new URL('../../classic.html', import.meta.url), 'utf8');
const source = page.slice(page.indexOf('<script>\n/*  -  -  Core Values') + '<script>\n'.length, page.lastIndexOf('</script>'));
const people = readFileSync(new URL('../ui/clock-people.js', import.meta.url), 'utf8');

type Tree = Record<string, any>;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null));
/** How Firebase keeps a record: no nulls and nothing empty. */
export function kept(value: any): any {
  if (value == null) return null;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.length ? value.map(kept) : null;
  const out: Tree = {};
  for (const key of Object.keys(value).sort()) { const inner = kept(value[key]); if (inner !== null) out[key] = inner; }
  return Object.keys(out).length ? out : null;
}
export function put(tree: Tree, path: string, value: any): Tree {
  const keys = path.split('/').filter(Boolean);
  let at = tree;
  for (const key of keys.slice(0, -1)) at = at[key] = at[key] && typeof at[key] === 'object' ? at[key] : {};
  if (value == null) delete at[keys[keys.length - 1]]; else at[keys[keys.length - 1]] = clone(value);
  return tree;
}
/** A record after a save of ours: { place: value }. */
export function after(tree: Tree, save: Tree) {
  const out = clone(tree);
  for (const [path, value] of Object.entries(save)) {
    if (value && typeof value === 'object') JSON.stringify(value, (key, inner) => { if (inner === undefined) throw new Error('undefined at ' + path + '/' + key); return inner; });
    if (value === undefined) throw new Error('undefined at ' + path);
    put(out, path, value);
  }
  return out;
}
/** Two records are the same when only the made-up ids of new rows differ. */
export function same(before: Tree, tree: Tree) {
  const old = new Set<string>();
  JSON.stringify(before, (key, value) => { old.add(key); return value; });
  const fresh = (text: string) => /^(s|e|to|p|tr|p_to)_[a-z0-9]+$/.test(text) && !old.has(text);
  const look = (value: any): any => {
    if (typeof value === 'string') return fresh(value) ? value.split('_')[0] + '_NEW' : value;
    if (value == null || typeof value !== 'object') return value;
    const out: Tree = {};
    const added: string[] = [];
    for (const key of Object.keys(value).sort()) { if (fresh(key)) added.push(JSON.stringify([key.split('_')[0], look(value[key])])); else out[key] = look(value[key]); }
    if (added.length) out['#new'] = added.sort();
    return out;
  };
  return look(kept(tree));
}

export type Classic = ReturnType<typeof classic>;
export function classic(tree: Tree, now: number, login: Tree = { isAdmin: true, dashRole: 'admin' }, list = true) {
  const box = { tree: { timeclock: clone(tree) } as Tree, now, answers: [] as any[], yes: true, pin: '', pos: null as any, alerts: [] as string[], asked: [] as any[] };
  const Real = Date;
  class Then extends Real { constructor(...at: any[]) { if (at.length) super(...(at as [any])); else super(box.now); } static now() { return box.now; } }
  const ref = (path = ''): any => ({ on() {}, off() {}, once: () => Promise.resolve({ val: () => null }), set: (value: any) => { put(box.tree, path.replace(/^ceo\//, ''), value); return Promise.resolve(); },
    update: (value: Tree) => { for (const key of Object.keys(value)) put(box.tree, path.replace(/^ceo\//, '') + '/' + key, value[key]); return Promise.resolve(); }, orderByChild: () => ref(), orderByKey: () => ref(), limitToLast: () => ref(), limitToFirst: () => ref(), equalTo: () => ref(), child: () => ref() });
  const node = (): any => { let text = ''; return { style: {}, get value() { return box.pin; }, set value(_v) {}, set textContent(v: any) { text = String(v ?? ''); }, get textContent() { return text; }, get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }, set innerHTML(v: any) { text = v; }, appendChild() {}, setAttribute() {}, addEventListener() {}, getContext: () => ({}), focus() {}, remove() {}, click() {}, querySelectorAll: () => [] }; };
  const auth: any = () => ({ onAuthStateChanged() {}, signOut: () => Promise.resolve() });
  auth.GoogleAuthProvider = function () { this.setCustomParameters = () => {}; };
  const world: Tree = {
    console: { log() {}, warn() {}, error() {}, info() {} }, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, Date: Then, URL, TextEncoder, crypto: globalThis.crypto,
    fetch: () => new Promise(() => {}), document: { getElementById: node, createElement: node, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, removeEventListener() {}, documentElement: { style: {} }, body: { appendChild() {} } },
    navigator: { userAgent: 'test', geolocation: { getCurrentPosition: (ok: any, no: any) => (box.pos?.error ? no({ code: box.pos.error === 'denied' ? 1 : 2 }) : ok({ coords: { latitude: box.pos.lat, longitude: box.pos.lng, accuracy: box.pos.acc } })) } },
    location: { hash: '', hostname: 'staff.example.test', search: '', origin: 'http://localhost', pathname: '/classic.html' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    firebase: { initializeApp() {}, database: () => ({ ref }), storage: () => ({}), auth }, Chart: function () {}, Sortable: { create() {} }, L: {},
    addEventListener() {}, removeEventListener() {}, requestAnimationFrame: () => 0, confirm: (text: string) => { box.asked.push(text); return box.yes; }, alert: (text: string) => { box.alerts.push(text); }, prompt: (text: string) => { box.asked.push(text); return box.answers.length ? box.answers.shift() : null; },
  };
  world.window = world.self = world.globalThis = world;
  vm.createContext(world);
  if (list) vm.runInContext(people, world); // else as if the file of the special cases did not load
  vm.runInContext(source, world, { filename: 'classic.html' });
  world.__box = box;
  world.__login = { ready: true, allowed: true, user: { email: 'kim@example.test' }, name: '', access: {}, schools: [], canFinance: false, isAdmin: false, ...login };
  vm.runInContext('dashAuth = Object.assign(dashAuth, __login); state.timeclock = __box.tree.timeclock; state.tcLoaded = true; render = function () { state.timeclock = __box.tree.timeclock; };', world);
  return {
    box,
    /** Runs one line of the page's code. */
    run: (code: string) => vm.runInContext(code, world),
    get tree() { return box.tree.timeclock as Tree; },
    clock(on: boolean) { world.location.hash = on ? '#clock' : ''; },
  };
}
