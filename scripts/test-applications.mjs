/**
 * Applications tab: the ADP and Tiger Leaders steps, what the card shows from
 * the web form, and the supplies tasks that an application must not tick.
 * Loads the dashboard script with Firebase stubbed. No network. Invented people.
 *
 *   node scripts/test-applications.mjs
 */
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'classic.html'), 'utf8');
const start = html.indexOf('<script>\n/*  -  -  Core Values');
const end = html.lastIndexOf('</script>');
if (start < 0 || end < start) {
  console.error('Could not find the dashboard script in classic.html');
  process.exit(1);
}
const source = html.slice(start + '<script>\n'.length, end);

function htmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
function makeRef() {
  const r = {
    on() { return r; },
    off() { return r; },
    once() { return r; },
    set() { return Promise.resolve(); },
    update() { return Promise.resolve(); },
    orderByChild() { return r; },
    orderByKey() { return r; },
    limitToLast() { return r; },
    limitToFirst() { return r; },
    equalTo() { return r; },
    child() { return makeRef(); },
  };
  return r;
}
function authFn() {
  return {
    onAuthStateChanged() {},
    signOut() { return Promise.resolve(); },
    signInWithPopup() { return Promise.resolve(); },
  };
}
authFn.GoogleAuthProvider = function GoogleAuthProvider() {
  this.setCustomParameters = function () {};
};
function makeEl() {
  const el = { style: {}, className: '', id: '' };
  let text = '';
  Object.defineProperty(el, 'textContent', {
    get() { return text; },
    set(v) { text = v == null ? '' : String(v); },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return htmlEscape(text); },
    set(v) { text = v == null ? '' : String(v); },
  });
  el.appendChild = function () {};
  el.setAttribute = function () {};
  el.addEventListener = function () {};
  el.getContext = function () { return {}; };
  el.focus = function () {};
  return el;
}
const documentStub = {
  getElementById() { return makeEl(); },
  createElement() { return makeEl(); },
  addEventListener() {},
  documentElement: { style: {} },
  body: { appendChild() {} },
};
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Promise,
  Date,
  Math,
  Number,
  String,
  Boolean,
  Object,
  Array,
  JSON,
  parseFloat,
  parseInt,
  isNaN,
  isFinite,
  encodeURIComponent,
  decodeURIComponent,
  RegExp,
  Error,
  Map,
  Set,
  WeakMap,
  Symbol,
  Intl,
  URL,
  fetch() { return new Promise(() => {}); },
  document: documentStub,
  navigator: { userAgent: 'applications-test' },
  location: { hash: '', hostname: '', search: '' },
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  firebase: {
    initializeApp() {},
    database() { return { ref: makeRef }; },
    storage() { return {}; },
    auth: authFn,
  },
  Chart: function Chart() { this.destroy = function () {}; },
  Sortable: { create() {} },
  L: { map() { return { setView() { return this; }, remove() {} }; } },
  addEventListener() {},
  removeEventListener() {},
  requestAnimationFrame(fn) { return fn && 0; },
  confirm() { return false; },
  __writes: [],
};
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
try {
  vm.runInContext(source, sandbox, { filename: 'classic.html' });
} catch (e) {
  console.error('Dashboard script failed to load:\n' + (e && e.stack || e));
  process.exit(1);
}
vm.runInContext(`
  const _fbSet = fbSet;
  fbSet = function(path, val) {
    __writes.push({ path: path, val: val });
    return _fbSet(path, val);
  };
`, sandbox);

// The first Applications draw asks the CRM for the approval switch. Hold that until the part below that tests it, so no earlier check waits on it.
vm.runInContext('appApprovalAsked = true', sandbox);

function grab(name) {
  const value = vm.runInContext(name, sandbox);
  if (typeof value === 'undefined') throw new Error('Dashboard did not define ' + name);
  return value;
}

const state = grab('state');
const APP_TYPES = grab('APP_TYPES');
const APP_CRM_FROM = grab('APP_CRM_FROM');
const appIsDone = grab('appIsDone');
const appStepDone = grab('appStepDone');
const renderAppCard = grab('renderAppCard');
const renderApplicationsPage = grab('renderApplicationsPage');
const invFromApplication = grab('invFromApplication');
const maybeAutoCompleteTasks = grab('maybeAutoCompleteTasks');
const getTaskWeekKey = grab('getTaskWeekKey');

let failed = 0;
let passed = 0;
function check(cond, msg) {
  if (cond) { passed++; return; }
  failed++;
  console.error('FAIL: ' + msg);
}
const ids = (type) => APP_TYPES[type].steps.map((s) => s.id);
const labels = (type) => APP_TYPES[type].steps.map((s) => s.label).join(' | ');
const AFTER = APP_CRM_FROM + 3 * 86400000;
const BEFORE = APP_CRM_FROM - 40 * 86400000;
const all = (type, without) => Object.fromEntries(ids(type).filter((id) => !(without || []).includes(id)).map((id) => [id, true]));
const card = (over) => Object.assign({ id: 'app1', type: 'leadership', name: 'Sam Sample', location: 'verona', createdAt: AFTER, steps: {}, by: '' }, over);

/* ── bug 7: the steps say what staff do now, in the CRM ── */
for (const type of ['leadership', 'tigerLeaders']) {
  check(ids(type).slice(0, 3).join() === 'fee,crm_membership,crm_orders', type + ' starts with the fee, the membership and the orders');
  check(!/gymdesk/i.test(labels(type) + APP_TYPES[type].help), type + ' names no GymDesk step');
  check(!/\$\s?\d/.test(labels(type) + APP_TYPES[type].help), type + ' names no amount');
  check(labels(type).includes('Take the upgrade fee at the CRM register'), type + ' has a fee step');
  check(labels(type).includes('Change membership in the CRM'), type + ' has a membership step');
  check(labels(type).includes('Check that the free uniform and weapon are on Orders in the CRM'), type + ' has an orders step');
  check(APP_TYPES[type].help.includes('use Change membership') && APP_TYPES[type].help.includes('The fee does not pay tuition.'), type + ' help says where and what');
  check(['ata', 'uniform', 'bme', 'belt_notified', 'belt_wall'].every((id) => ids(type).includes(id)), type + ' keeps every other step id');
}
check(APP_TYPES.leadership.help.includes('Set the later start date and the agreed price. The current price stays for the next two months. The new price starts the month after.'), 'ADP help states the two months');
check(!/two months/.test(APP_TYPES.tigerLeaders.help), 'Tiger Leaders help does not promise the ADP rule');
// The CRM may order the two items by itself, so no words send staff to add them without looking first.
for (const type of ['leadership', 'tigerLeaders']) {
  const help = APP_TYPES[type].help;
  const look = help.indexOf('first look in the CRM at Pro Shop, Orders, on the card Free ADP and Tiger Leaders items');
  check(look > 0 && help.indexOf('add them as free items only if') > look && help.includes('add nothing by hand, because the CRM orders them'), type + ' help looks at the CRM card before anything is added');
}
for (const type of ['legacy', 'rollover']) check(!/gymdesk/i.test(labels(type)), type + ' labels no longer send staff to GymDesk');
check(ids('legacy').join() === 'charge,ribbon,ata,gymdesk' && ids('rollover').join() === 'ata,card,gymdesk', 'Legacy and Rollover keep their step ids, so saved ticks still count');

/* ── bug 7: never Complete while the fee and membership steps are unticked ── */
for (const type of ['leadership', 'tigerLeaders']) {
  const everything = card({ type, steps: all(type) });
  check(appIsDone(everything) && renderAppCard(everything).includes('Complete'), type + ' with every step ticked is Complete');
  for (const missing of ['fee', 'crm_membership']) {
    const a = card({ type, steps: all(type, [missing]) });
    check(!appIsDone(a), type + ' is not done without ' + missing);
    check(!renderAppCard(a).includes('Complete') && renderAppCard(a).includes((ids(type).length - 1) + '/' + ids(type).length + ' steps'), type + ' card does not show Complete without ' + missing);
  }
  // Every old step ticked on a card made since the CRM took over: the fee was never a step, so it is still open.
  const oldTicks = { ata: true, uniform: true, bme: true, belt_notified: true, belt_wall: true, gymdesk: true, gd_weapon: true, gd_uniform: true };
  const recent = card({ type, steps: oldTicks, createdAt: AFTER });
  check(!appIsDone(recent), type + ': a recent card ticked on the old list is not Complete until the fee is ticked');
  check(appStepDone(recent, APP_TYPES[type].steps[1]) && appStepDone(recent, APP_TYPES[type].steps[2]), type + ': its old membership and item ticks still count');
  check(!appStepDone(recent, APP_TYPES[type].steps[0]), type + ': its fee step is open');
  check(appIsDone(card({ type, steps: Object.assign({ fee: true }, oldTicks), createdAt: AFTER })), type + ': ticking the fee finishes it');
  // The same ticks on a card from the GymDesk days: it was finished then and stays finished.
  check(appIsDone(card({ type, steps: oldTicks, createdAt: BEFORE })), type + ': a card finished before the CRM stays Complete');
  check(appIsDone(card({ type, steps: oldTicks, createdAt: undefined })), type + ': a card with no date is treated as an old one');
  const half = card({ type, steps: { ata: true, uniform: true, bme: true, belt_notified: true, belt_wall: true, gd_weapon: true }, createdAt: BEFORE });
  check(!appIsDone(half) && !appStepDone(half, APP_TYPES[type].steps[0]) && !appStepDone(half, APP_TYPES[type].steps[2]), type + ': an old card that was not finished still needs the CRM steps');
}
/* ── the boxes on the card show the same thing the count uses ── */
{
  const appToggleStep = grab('appToggleStep');
  const sandboxWrites = grab('__writes');
  const box = (html, id) => { const m = new RegExp("appToggleStep\\('app1','" + id + "'\\)[^>]*>([^<]*)(<span[^>]*>([^<]*)</span>)?").exec(html); return m ? { on: m[1].trim().startsWith('\u2705'), note: m[3] || '' } : null; };
  const lastWrite = () => sandboxWrites[sandboxWrites.length - 1];
  const tap = (a, id) => { state.applications = { app1: a }; appToggleStep('app1', id); const w = lastWrite(); a.steps = Object.assign({}, a.steps); if (w.val === null) delete a.steps[id]; else a.steps[id] = w.val; return w; };
  const oldTicks = { ata: true, uniform: true, bme: true, belt_wall: true, belt_notified: true, gymdesk: true, gd_weapon: true, gd_uniform: true };
  // A card finished in the GymDesk days: Complete, and every box is drawn ticked.
  const old = card({ steps: Object.assign({}, oldTicks), createdAt: BEFORE });
  let html = renderAppCard(old);
  check(html.includes('Complete'), 'an old finished card reads Complete');
  for (const id of ['fee', 'crm_membership', 'crm_orders']) {
    const b = box(html, id);
    check(b && b.on, 'its ' + id + ' box is drawn ticked, not empty');
    check(b && b.note === 'ticked on the old list', 'and ' + id + ' says the tick is from the old list');
  }
  check(box(html, 'ata').on && box(html, 'ata').note === '', 'a step ticked under its own id has no such note');
  // One tap takes the tick off, and the card is open again. The old ticks are still saved.
  let w = tap(old, 'fee');
  check(w.path === 'applications/app1/steps/fee' && w.val === false, 'a tap on an old-list tick saves false under the step itself');
  html = renderAppCard(old);
  check(!box(html, 'fee').on && !html.includes('Complete') && html.includes((ids('leadership').length - 1) + '/' + ids('leadership').length + ' steps'), 'the box is empty and the card is open again');
  check(old.steps.gymdesk === true && box(html, 'crm_membership').on, 'the old tick is kept and still counts for the membership step');
  // The next tap ticks it for real.
  w = tap(old, 'fee');
  html = renderAppCard(old);
  check(w.val === true && box(html, 'fee').on && box(html, 'fee').note === '' && html.includes('Complete'), 'a second tap ticks the step itself');
  // And one more unticks it again. It never goes back to a hidden tick.
  w = tap(old, 'fee');
  check(w.val === false && !box(renderAppCard(old), 'fee').on, 'a third tap unticks it, and the box and the count agree');
  // A recent card ticked on the old list: the fee box is empty, the other two are drawn ticked.
  const recent = renderAppCard(card({ steps: Object.assign({}, oldTicks), createdAt: AFTER }));
  check(!box(recent, 'fee').on && box(recent, 'crm_membership').on && box(recent, 'crm_orders').on, 'a recent card shows the fee open and the two carried ticks');
  // A step with no old id behaves as before: true, then removed.
  const plain = card({ type: 'legacy', steps: {} });
  check(tap(plain, 'ribbon').val === true && tap(plain, 'ribbon').val === null, 'a plain step still saves true and then clears');
  for (const a of [old, card({ steps: { fee: true, crm_membership: false, gymdesk: true, gd_weapon: true, gd_uniform: true } }), card({ steps: {} })]) {
    const drawn = renderAppCard(a);
    for (const s of APP_TYPES.leadership.steps) {
      const b = box(drawn, s.id);
      if (b) check(b.on === appStepDone(a, s), 'box and count agree for ' + s.id);
    }
  }
  state.applications = {};
}
const page = (() => { state.applications = { a1: card({ id: undefined, steps: all('leadership', ['fee']) }), a2: card({ id: undefined, name: 'Robin Example', steps: all('leadership') }) }; state.appFilter = 'open'; return renderApplicationsPage(); })();
check(page.includes('Sam Sample') && !page.includes('Robin Example'), 'the Open list keeps a card whose fee is unticked');
check(page.includes('Open (1)'), 'and counts it as open');
state.appFilter = 'all';

/* ── bug 29: the "notified" step ticks itself only when the staff email went ── */
const notified = APP_TYPES.leadership.steps.find((s) => s.id === 'belt_notified');
check(appStepDone(card({ source: 'adp-form', staffMail: 'sent' }), notified), 'sent: ticked');
check(!appStepDone(card({ source: 'adp-form', staffMail: 'failed' }), notified), 'failed: not ticked');
check(!appStepDone(card({ source: 'tiger-form', staffMail: 'pending' }), notified), 'not known yet: not ticked');
check(appStepDone(card({ source: 'adp-form' }), notified), 'a web card from before the mail result was saved keeps its tick');
check(!appStepDone(card({}), notified), 'a card added by hand is not ticked');
check(appStepDone(card({ source: 'adp-form', staffMail: 'failed', steps: { belt_notified: true } }), notified), 'staff can tick it by hand after telling the belt maker');
const failedMail = renderAppCard(card({ source: 'adp-form', staffMail: 'failed', chargeOnFile: true }));
check(failedMail.includes('The staff email for this application did not send. Tell the belt maker yourself, then tick that step.'), 'the card says the staff email did not go');
check(failedMail.includes("appToggleStep('app1','belt_notified')"), 'and the step can be ticked by hand');
check(!renderAppCard(card({ source: 'adp-form', staffMail: 'sent', chargeOnFile: true })).includes('did not send'), 'no warning when it went');
check(!renderAppCard(card({ source: 'adp-form', staffMail: 'pending', chargeOnFile: true, createdAt: Date.now() })).includes('did not send'), 'no warning in the first minutes');
check(renderAppCard(card({ source: 'adp-form', staffMail: 'pending', chargeOnFile: true, createdAt: Date.now() - 3600000 })).includes('did not send'), 'a result that never came is shown as not sent');

/* ── bug 11: the card shows what the family answered ── */
const no = renderAppCard(card({ type: 'tigerLeaders', source: 'tiger-form', staffMail: 'sent', chargeOnFile: false, payNote: 'Call me first <b>please</b>', instructor: 'Coach Example', commitment: "I'm ready!", competition: "I'm curious", schoolPerf: 'Adequately Challenged', qualifications: ['I accept challenges.', 'I have support.'], email: 'lee@example.test' }));
check(no.includes('Card: No. Contact the family about a different card before you charge anything.'), 'a No is on the card');
check(no.includes('<b>Payment note:</b> Call me first &lt;b&gt;please&lt;/b&gt;'), 'the payment note is shown, as text');
check(no.includes('<b>Nominated by:</b> Coach Example'), 'the nominating instructor is shown');
check(no.includes('<b>Commitment:</b> I&#39;m ready!') || no.includes("<b>Commitment:</b> I'm ready!"), 'the commitment answer is shown');
check(no.includes('<b>Competition:</b>') && no.includes('<b>School work:</b> Adequately Challenged'), 'competition and school answers are shown');
check(no.includes('<b>Checked:</b> I accept challenges. \u00b7 I have support.'), 'the checked statements are shown');
check(no.includes('<b>Email:</b> lee@example.test'), 'the family email is shown');
const yes = renderAppCard(card({ source: 'adp-form', staffMail: 'sent', chargeOnFile: true }));
check(yes.includes('Card: Yes, use the card saved with the school. Confirm the amount with the family before you charge.'), 'a Yes is on the card');
check(!/gymdesk|card on file/i.test(yes + no), 'no GymDesk and no "card on file" on the card');
const older = renderAppCard(card({ source: 'adp-form' }));
check(older.includes('The card answer is not on this card. Look in the staff email before you charge.'), 'an open web card saved before the answer was kept says so');
check(!renderAppCard(card({ source: 'adp-form', createdAt: BEFORE, steps: { ata: true, uniform: true, bme: true, belt_wall: true, gymdesk: true, gd_weapon: true, gd_uniform: true } })).includes('not on this card'), 'a finished old card is left alone');
check(!/Card:|not on this card/.test(renderAppCard(card({}))), 'a card added by hand has no card line');
const repeat = renderAppCard(card({ source: 'adp-form', staffMail: 'sent', chargeOnFile: true, repeatOf: '-first', repeatOfAt: AFTER - 86400000 }));
check(repeat.includes('Sent again. This student already had an application on ') && repeat.includes('No new uniform or weapon rows were added. Check that it is the same student. For a different student, first look in the CRM at Pro Shop, Orders, on the card Free ADP and Tiger Leaders items (Open and Done). Add the two rows on Inventory by hand only if that student is not there and has none yet.'), 'a second application is marked');
check(!/Sent again/.test(yes), 'a first application is not');

/* ── bug 29: an application does not tick supplies tasks ── */
check(invFromApplication({ source: 'program-application', name: 'Custom uniform', notes: '' }), 'a new website row is known by its source');
check(invFromApplication({ name: 'Combat weapon (BME)', notes: 'Sam Sample \u00b7 required for Leadership / Combat Weapons Sparring classes \u00b7 Athlete Development Program application \u00b7 included in the $349 entry fee \u2014 do not charge separately \u00b7 pat@example.test' }), 'an older website row is known by its note');
check(invFromApplication({ name: 'Custom uniform', notes: 'Robin Example (embroider: R. EXAMPLE) \u00b7 Tiger Leaders Team application \u00b7 x' }), 'for Tiger Leaders too');
check(!invFromApplication({ name: 'Paper towels', notes: 'for the application night' }) && !invFromApplication({ name: 'Paper towels' }), 'a supply a staff member logged is not');

const week = '2026-11-16';
const stamp = Date.parse('2026-11-17T18:00:00Z');
state.tasksLoc = 'ash';
state.tasksDate = week;
state.tcLoaded = false;
state.invLoaded = true;
state._proofNow = '2026-11-17T19:00:00Z';   // the checklist test clock, so that week is still open
if (!state.tasksData.ash) state.tasksData.ash = {};
const weekly = () => ((state.tasksData.ash.weekly || {})[getTaskWeekKey(week)] || {});
state.inventory = {
  inv1u: { name: 'Custom uniform \u00b7 ATA Middleweight \u00b7 size 4', location: 'eastmad', status: 'needed', createdAt: stamp, source: 'program-application', notes: 'Sam Sample' },
  inv1w: { name: 'Combat weapon (BME)', location: 'eastmad', status: 'needed', createdAt: stamp, notes: 'Sam Sample \u00b7 Athlete Development Program application \u00b7 pat@example.test' },
};
const before = sandbox.__writes.length;
maybeAutoCompleteTasks();
check(!weekly().supplies && !weekly().fdw_lowstock && !weekly().m_party_supplies, 'two application rows complete no supplies task');
check(sandbox.__writes.length === before, 'and nothing is written');
state.inventory.inv2 = { name: 'Paper towels', location: 'eastmad', createdAt: stamp };
maybeAutoCompleteTasks();
check(weekly().supplies && weekly().supplies.auto && weekly().supplies.notes === 'Paper towels', 'a real restock still completes supplies, and its note names only the restock');
state.inventory = {};
state._proofNow = null;

/* ── round 2: a lead approves before the fee and the free items. The CRM switch is off, so nothing changes. ── */
{
  const run = (code) => vm.runInContext(code, sandbox);
  const appToggleStep = grab('appToggleStep');
  const appApprove = grab('appApprove');
  const appTakeBackApproval = grab('appTakeBackApproval');
  const appApprovalRead = grab('appApprovalRead');
  const appApprovalLoad = grab('appApprovalLoad');
  const dashAuth = grab('dashAuth');
  const writes = sandbox.__writes;
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const GOLD_CARDS = [
    { id: 'g1', type: 'leadership', name: 'Sam Sample', location: 'verona', createdAt: AFTER, by: 'KO', source: 'adp-form', staffMail: 'sent', chargeOnFile: true, uniformSize: 'ATA 4', embroider: 'S. SAMPLE', steps: { crm_membership: true, ata: true }, approved: { by: 'kim@example.test', name: 'Kim Ortega', at: AFTER } },
    { id: 'g2', type: 'tigerLeaders', name: 'Robin Example', location: 'waunakee', createdAt: AFTER, by: '', steps: {} },
    { id: 'g3', type: 'legacy', name: 'Lee Sample', location: 'eastmad', createdAt: AFTER, by: '', phone: '555-0100', email: 'lee@example.test', steps: { charge: true } },
    { id: 'g4', type: 'rollover', name: 'Pat Example', location: 'deforest', createdAt: AFTER, by: '', steps: { ata: true } },
    { id: 'g5', type: 'leadership', name: 'Done Sample', location: 'verona', createdAt: AFTER, by: 'KO', steps: Object.fromEntries(APP_TYPES.leadership.steps.map((s) => [s.id, true])) },
  ];
  // The sha256 of what the round 1 file (commit fc7cce44) draws for these five cards, taken before approval was written.
  // Taken again when the words about the free uniform and weapon changed. Nothing else on the cards did.
  const ROUND_1 = '57a548ba25756b3bab4479812fe251d530d9bf32f113564c770a3e4b2f21151e';
  const drawn = () => GOLD_CARDS.map(renderAppCard).join('\n');
  const role = (dashRole, name = 'Kim Ortega', email = 'Kim@Example.test') => { dashAuth.dashRole = dashRole; dashAuth.name = name; dashAuth.user = { email }; };
  const authOn = run('DASH_AUTH_REQUIRED') === true;
  check(authOn, 'the dashboard reads the tier of the signed in login');

  // 1. How the switch is read. Nothing here reaches a network: fetch and the clock are stand-ins.
  const realFetch = sandbox.fetch; const realTimeout = sandbox.setTimeout; const realClear = sandbox.clearTimeout;
  const asked = [];
  let timers = [];
  sandbox.setTimeout = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  sandbox.clearTimeout = (t) => { if (t) t.cleared = true; };
  const answer = (reply) => { sandbox.fetch = (url, opts) => { asked.push({ url, opts }); return typeof reply === 'function' ? reply() : Promise.resolve(reply); }; };
  const json = (body, ok = true) => ({ ok, json: () => Promise.resolve(body) });
  answer(json({ publicTerms: false, leadApproval: true, stepDown: false }));
  check(await appApprovalRead() === true, 'leadApproval true turns it on');
  check(asked.length === 1 && asked[0].url === 'https://lvlup-crm-api-prod.mike-moh.workers.dev/v1/public/upgrade-terms' && asked[0].opts.method === 'GET' && asked[0].opts.credentials === 'omit', 'it asks the public switch answer of the CRM, with no sign-in sent');
  check(new RegExp("window\\.CRM_API_BASE = '" + asked[0].url.replace('/v1/public/upgrade-terms', '').replace(/\./g, '\\.') + "'").test(fs.readFileSync(path.join(root, 'crm', 'index.html'), 'utf8')), 'the base is the one crm/index.html uses');
  check(timers.length === 1 && timers[0].ms === 3000 && timers[0].cleared, 'the limit is 3 seconds, and the clock is stopped once the answer is in');
  for (const [body, why] of [[{ leadApproval: false }, 'false'], [{ leadApproval: 'true' }, 'the word true'], [{ leadApproval: 1 }, 'a number'], [{}, 'no key'], [null, 'no body'], [{ publicTerms: true, stepDown: true }, 'other switches on']]) {
    answer(json(body));
    check(await appApprovalRead() === false, 'stays off for ' + why);
  }
  answer(json({ leadApproval: true }, false));
  check(await appApprovalRead() === false, 'stays off when the CRM refuses');
  answer(() => Promise.reject(new Error('offline')));
  check(await appApprovalRead() === false, 'stays off when the CRM cannot be reached');
  answer(() => { throw new Error('blocked'); });
  check(await appApprovalRead() === false, 'stays off when the request cannot be made');
  answer({ ok: true, json: () => Promise.reject(new Error('not json')) });
  check(await appApprovalRead() === false, 'stays off when the answer cannot be read');
  timers = [];
  answer(() => new Promise(() => {}));
  const slow = appApprovalRead();
  timers[0].fn();
  check(await slow === false, 'stays off when the CRM is slow, after 3 seconds');
  // A late yes after the limit changes nothing.
  timers = [];
  let late;
  answer(() => new Promise((resolve) => { late = resolve; }));
  const afterLimit = appApprovalRead();
  timers[0].fn();
  late(json({ leadApproval: true }));
  check(await afterLimit === false, 'a yes that comes after the limit is not used');

  // 2. The page asks once, and never on a local fixture page.
  const count = asked.length;
  sandbox.location.hostname = 'localhost'; sandbox.location.search = '?crmPreview=1';
  check(run('dashLocalFixtureMode()') === true, 'a local fixture page is known');
  run('appApprovalAsked = false');
  appApprovalLoad();
  check(asked.length === count && run('appApprovalOn') === false, 'a local fixture page asks the CRM nothing');
  sandbox.location.hostname = ''; sandbox.location.search = '';
  run('appApprovalAsked = false');
  answer(json({ leadApproval: false }));
  state.applications = Object.fromEntries(GOLD_CARDS.map((a) => [a.id, Object.assign({}, a, { id: undefined })]));
  renderApplicationsPage();
  renderApplicationsPage();
  appApprovalLoad();
  await new Promise((resolve) => setImmediate(resolve));
  check(asked.length === count + 1, 'the switch is asked once per page load, the first time Applications is drawn');
  check(run('appApprovalOn') === false, 'and an answer of off leaves it off');
  sandbox.fetch = realFetch; sandbox.setTimeout = realTimeout; sandbox.clearTimeout = realClear;

  // 3. Switch off: the card is the round 1 card to the letter, for every role, and a saved approval is ignored.
  for (const tier of ['admin', 'lead', 'ops', 'frontdesk']) {
    role(tier);
    check(sha(drawn()) === ROUND_1, 'switch off, ' + tier + ': the five cards are drawn as round 1 drew them');
    check(!/Approve|approval|Approved by/.test(drawn()), 'switch off, ' + tier + ': no word about approval');
  }
  role('frontdesk');
  let before = writes.length;
  state.applications = { g2: Object.assign({}, GOLD_CARDS[1]) };
  appToggleStep('g2', 'fee');
  check(writes.length === before + 1 && writes[writes.length - 1].path === 'applications/g2/steps/fee' && writes[writes.length - 1].val === true, 'switch off: the fee step ticks as it always did, with no approval');
  role('admin');
  before = writes.length;
  appApprove('g2'); appTakeBackApproval('g2');
  check(writes.length === before, 'switch off: nothing approves and nothing takes an approval back');

  // 4. Switch on.
  run('appApprovalOn = true');
  const step = (html, id, appId = 'a1') => new RegExp("appToggleStep\\('" + appId + "','" + id + "'\\)").test(html);
  const locked = (html, label) => html.includes('\u2B1C ' + label + ' <span style="font-size:10px;font-weight:700;color:#b45309;">Needs approval first</span>');
  const FEE = 'Take the upgrade fee at the CRM register'; const ORDERS = 'Check that the free uniform and weapon are on Orders in the CRM'; const CHARGE = 'Charge the Legacy investment at the CRM register';
  const fresh = (over) => Object.assign({ id: 'a1', type: 'leadership', name: 'Sam Sample', location: 'verona', createdAt: AFTER, steps: {}, by: '' }, over);
  const put = (a) => { state.applications = { a1: Object.assign({}, a, { id: undefined }) }; return a; };
  const last = () => writes[writes.length - 1];

  for (const type of ['leadership', 'tigerLeaders']) {
    role('frontdesk');
    const a = put(fresh({ type }));
    let html = renderAppCard(a);
    check(locked(html, FEE) && locked(html, ORDERS), type + ': the fee and the free items say Needs approval first');
    check(!step(html, 'fee') && !step(html, 'crm_orders'), type + ': and cannot be tapped');
    check(step(html, 'crm_membership') && step(html, 'ata') && step(html, 'uniform') && step(html, 'bme') && step(html, 'belt_wall'), type + ': every other step can still be ticked');
    check(html.includes('A school lead approves this application first.') && !html.includes('appApprove('), type + ': the front desk is told who approves, and has no button');
    before = writes.length;
    appToggleStep('a1', 'fee'); appToggleStep('a1', 'crm_orders');
    check(writes.length === before, type + ': a tap that gets through anyway ticks nothing');
    appToggleStep('a1', 'crm_membership');
    check(writes.length === before + 1 && last().path === 'applications/a1/steps/crm_membership' && last().val === true, type + ': the membership step is not locked');
    appApprove('a1');
    check(writes.length === before + 1, type + ': the front desk cannot approve');
    for (const tier of ['lead', 'ops', 'admin']) {
      role(tier);
      html = renderAppCard(a);
      check(html.includes('Approve this application before the fee and the free items.') && />Approve<\/button>/.test(html) && html.includes("appApprove('a1')"), type + ', ' + tier + ': is asked to approve, with the button');
      check(locked(html, FEE) && !step(html, 'fee'), type + ', ' + tier + ': the steps are locked for them too until they approve');
    }
  }
  // One tap approves. It saves who and when, and nothing else.
  role('lead', 'Kim Ortega', 'Kim@Example.test');
  let a = put(fresh({}));
  before = writes.length;
  const t0 = Date.now();
  appApprove('a1');
  check(writes.length === before + 1 && last().path === 'applications/a1/approved', 'Approve writes ceo/applications/{id}/approved');
  check(JSON.stringify(Object.keys(last().val)) === '["by","name","at"]' && last().val.by === 'kim@example.test' && last().val.name === 'Kim Ortega' && last().val.at >= t0 && last().val.at <= Date.now(), 'with the email, the name and the time');
  a = put(fresh({ approved: { by: 'kim@example.test', name: 'Kim <Ortega>', at: Date.parse('2099-02-10T18:00:00Z') } }));
  let html = renderAppCard(a);
  check(html.includes('Approved by Kim &lt;Ortega&gt; on ' + new Date(Date.parse('2099-02-10T18:00:00Z')).toLocaleDateString()), 'the card says who approved and on which day, as text');
  check(step(html, 'fee') && step(html, 'crm_orders') && !html.includes('Needs approval first'), 'after approval the fee and the free items can be ticked');
  check(html.includes("appTakeBackApproval('a1')") && />Take back approval<\/button>/.test(html), 'a lead can take the approval back');
  role('frontdesk');
  html = renderAppCard(a);
  check(html.includes('Approved by') && !html.includes('Take back approval') && step(html, 'fee'), 'the front desk sees the approval, has no take back button, and can tick the fee');
  before = writes.length;
  appToggleStep('a1', 'fee');
  check(writes.length === before + 1 && last().path === 'applications/a1/steps/fee' && last().val === true, 'and the tick is saved');
  appTakeBackApproval('a1');
  check(writes.length === before + 1, 'the front desk cannot take an approval back');
  // Take back: allowed while no locked step is done, refused once one is.
  role('ops');
  before = writes.length;
  appTakeBackApproval('a1');
  check(writes.length === before + 1 && last().path === 'applications/a1/approved' && last().val === null, 'taking it back writes null');
  a = put(fresh({ steps: { crm_orders: true }, approved: { by: 'kim@example.test', name: 'Kim Ortega', at: AFTER } }));
  before = writes.length;
  appTakeBackApproval('a1');
  check(writes.length === before, 'taking it back is refused while a locked step is done');
  check(renderAppCard(a).includes('A locked step is already done. Approval stays.'), 'and the card says why');
  check(!renderAppCard(fresh({ id: 'other', approved: a.approved })).includes('Approval stays.'), 'only on that card');
  // A step that was done before approval existed stays done and can be unticked. Then it waits for approval like any other.
  role('frontdesk');
  a = put(fresh({ steps: { fee: true } }));
  html = renderAppCard(a);
  check(step(html, 'fee') && /appToggleStep\('a1','fee'\)[^>]*>\u2705/.test(html), 'a fee step that is already done stays done and can be tapped');
  check(locked(html, ORDERS), 'the free items still wait for approval');
  before = writes.length;
  appToggleStep('a1', 'fee');
  check(writes.length === before + 1 && last().val === null, 'it can be unticked');
  a = put(fresh({ steps: {} }));
  appToggleStep('a1', 'fee');
  check(writes.length === before + 1 && locked(renderAppCard(a), FEE), 'and then cannot be ticked on again without approval');
  // A tick carried from the old GymDesk list counts as done: it shows ticked and can be taken off.
  a = put(fresh({ createdAt: BEFORE, steps: { gymdesk: true, gd_weapon: true, gd_uniform: true } }));
  html = renderAppCard(a);
  check(step(html, 'fee') && step(html, 'crm_orders') && !html.includes('Needs approval first'), 'a card finished on the old list is not locked');
  check(!/Approve this application|A school lead approves/.test(html), 'and nobody is asked to approve it');
  // Legacy locks the charge. Rollover locks nothing.
  role('frontdesk');
  a = put(fresh({ type: 'legacy' }));
  html = renderAppCard(a);
  check(locked(html, CHARGE) && !step(html, 'charge') && step(html, 'ribbon') && step(html, 'ata') && step(html, 'gymdesk'), 'Legacy: only the charge waits for approval');
  before = writes.length;
  appToggleStep('a1', 'charge');
  check(writes.length === before, 'Legacy: the charge cannot be ticked on');
  role('lead');
  appApprove('a1');
  check(writes.length === before + 1 && last().path === 'applications/a1/approved', 'Legacy: a lead approves it');
  a = put(fresh({ type: 'legacy', approved: { by: 'kim@example.test', name: 'Kim Ortega', at: AFTER } }));
  appToggleStep('a1', 'charge');
  check(last().path === 'applications/a1/steps/charge' && last().val === true, 'Legacy: then the charge can be ticked');
  a = put(fresh({ type: 'rollover' }));
  html = renderAppCard(a);
  check(!/Approve|approval|Approved by/.test(html) && step(html, 'ata') && step(html, 'card') && step(html, 'gymdesk'), 'Rollover has no approval and no locked step');
  before = writes.length;
  appApprove('a1');
  check(writes.length === before, 'and cannot be approved');
  // The sentences staff read have no dashes and no semicolons, and nothing uses confirm or alert.
  const words = ['Approve', 'Take back approval', 'Needs approval first', 'A school lead approves this application first.', 'Approve this application before the fee and the free items.', 'A locked step is already done. Approval stays.'];
  check(words.every((w) => source.includes(w) && !/[;\u2013\u2014]| - /.test(w)), 'every approval sentence is in the page as written');
  const mine = source.slice(source.indexOf('/* Lead approval.'), source.indexOf('function appSetBy('));
  check(mine.length > 500 && !/\b(confirm|alert)\(/.test(mine), 'the approval code asks nothing with confirm or alert');
  check(!/\$\s?\d/.test(mine), 'and names no amount');

  // Back to off: round 1 again, to the letter.
  run('appApprovalOn = false');
  role('lead');
  check(sha(drawn()) === ROUND_1, 'with the switch off again the cards are the round 1 cards');

  // 5. Round 2 review: while the CRM upgrade step is on, the card stops sending staff to the register for the fee.
  const appSwitchesRead = grab('appSwitchesRead');
  {
    const keepFetch = sandbox.fetch; const keepTimeout = sandbox.setTimeout; const keepClear = sandbox.clearTimeout;
    sandbox.setTimeout = () => ({}); sandbox.clearTimeout = () => {};
    const reply = (body, ok = true) => { sandbox.fetch = () => Promise.resolve({ ok, json: () => Promise.resolve(body) }); };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    reply({ publicTerms: false, leadApproval: false, stepDown: false, upgradeFlow: true });
    check(same(await appSwitchesRead(), { leadApproval: false, upgradeFlow: true }), 'upgradeFlow true is read, and it does not turn approval on');
    check(await appApprovalRead() === false, 'the approval answer is still its own switch');
    for (const [body, why] of [[{ upgradeFlow: 'true' }, 'the word true'], [{ upgradeFlow: 1 }, 'a number'], [{}, 'no key'], [null, 'no body'], [{ leadApproval: true }, 'approval on alone']]) {
      reply(body);
      check((await appSwitchesRead()).upgradeFlow === false, 'the fee words stay as they were for ' + why);
    }
    reply({ upgradeFlow: true }, false);
    check((await appSwitchesRead()).upgradeFlow === false, 'the fee words stay as they were when the CRM refuses');
    sandbox.fetch = () => Promise.reject(new Error('offline'));
    check(same(await appSwitchesRead(), { leadApproval: false, upgradeFlow: false }), 'and when the CRM cannot be reached');
    // The page load sets both from the one answer.
    reply({ leadApproval: false, upgradeFlow: true });
    run('appApprovalAsked = false');
    appApprovalLoad();
    await new Promise((resolve) => setImmediate(resolve));
    check(run('appFlowOn') === true && run('appApprovalOn') === false, 'one question on page load sets the fee words and leaves approval off');
    sandbox.fetch = keepFetch; sandbox.setTimeout = keepTimeout; sandbox.clearTimeout = keepClear;
  }
  const esc = grab('esc');
  const NEW_FEE = 'Charge the upgrade fee on the CRM profile, after Change membership';
  const NEW_CHARGE = 'Charge the Legacy fee on the CRM profile, after Change membership';
  const NEW_HELP = 'Membership: open the student\u2019s profile in the CRM and use Change membership first. The CRM works out the new price and the fee. The new price starts with the first bill on or after the start date. The old price for 1 or 2 more bills is only for a promotion. Fee: after that, a school lead or an owner presses Charge fee on the profile. Do not take the fee at the register. The fee does not pay tuition. Uniform and weapon: first look in the CRM at Pro Shop, Orders, on the card Free ADP and Tiger Leaders items (Open and Done). If the student is there, finish on that card and add nothing by hand, because the CRM orders them. If the card or the student is not there, look at Orders, and add them as free items only if they are not on it yet.';
  role('lead');
  for (const type of ['leadership', 'tigerLeaders']) {
    const html = renderAppCard(fresh({ type }));
    check(html.includes(NEW_FEE) && !html.includes(FEE), type + ', upgrade step on: the fee step says to charge it on the CRM profile after Change membership');
    check(html.includes(esc(NEW_HELP)), type + ', upgrade step on: the help says the membership change comes first and the fee is not taken at the register');
    check(!/next two months|take it at the CRM register|month after/.test(html), type + ', upgrade step on: nothing says two months or the register');
    check(step(html, 'fee') && step(html, 'crm_membership') && step(html, 'crm_orders'), type + ', upgrade step on: the same steps tick the same ids');
  }
  {
    const html = renderAppCard(fresh({ type: 'legacy' }));
    check(html.includes(NEW_CHARGE) && !html.includes(CHARGE) && step(html, 'charge'), 'legacy, upgrade step on: the charge step names the CRM profile and ticks the same id');
    const roll = renderAppCard(fresh({ type: 'rollover' }));
    run('appFlowOn = false');
    check(roll === renderAppCard(fresh({ type: 'rollover' })), 'a rollover card is the same either way');
    run('appFlowOn = true');
  }
  // A tick still saves under the same id, and an old tick still counts.
  role('frontdesk');
  put(fresh({ type: 'tigerLeaders' }));
  before = writes.length;
  appToggleStep('a1', 'fee');
  check(writes.length === before + 1 && last().path === 'applications/a1/steps/fee' && last().val === true, 'upgrade step on: the fee step saves the same tick');
  check(/✅ /.test(renderAppCard(fresh({ steps: { fee: true } })).split(NEW_FEE)[0].slice(-12)), 'upgrade step on: a fee that is ticked shows as done under the new words');
  // With approval on as well, the locked step carries the new words.
  run('appApprovalOn = true');
  check(locked(renderAppCard(fresh({})), NEW_FEE) && !step(renderAppCard(fresh({})), 'fee'), 'both on: the fee step is locked under its new words until a lead approves');
  run('appApprovalOn = false');
  check([NEW_FEE, NEW_CHARGE, NEW_HELP].every((w) => !/[;\u2013\u2014]| - /.test(w)), 'the new words have no dash as punctuation and no semicolon');
  const flowCode = source.slice(source.indexOf('/* The CRM upgrade step (switch upgrade_flow, off).'), source.indexOf('/* Lead approval.') > source.indexOf('/* The CRM upgrade step (switch upgrade_flow, off).') ? source.indexOf('/* Lead approval.') : source.indexOf('function appHelp(') + 200);
  check(flowCode.length > 300 && !/\b(confirm|alert)\(/.test(flowCode), 'the new code asks nothing with confirm or alert');
  // Off again: the five cards are the round 1 cards to the letter.
  run('appFlowOn = false');
  for (const tier of ['admin', 'lead', 'ops', 'frontdesk']) {
    role(tier);
    check(sha(drawn()) === ROUND_1, 'upgrade step off again, ' + tier + ': the cards are the round 1 cards');
  }

  dashAuth.dashRole = null; dashAuth.name = ''; dashAuth.user = null;
  state.applications = {};
  state.appApprovalNote = null;
}

if (failed) {
  console.error(failed + ' failed, ' + passed + ' passed');
  process.exit(1);
}
console.log(passed + ' passed');
