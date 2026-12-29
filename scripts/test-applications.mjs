/**
 * Applications tab: the ADP and Tiger Leaders steps, what the card shows from
 * the web form, and the supplies tasks that an application must not tick.
 * Loads the dashboard script with Firebase stubbed. No network. Invented people.
 *
 *   node scripts/test-applications.mjs
 */
import fs from 'node:fs';
import vm from 'node:vm';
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
  check(labels(type).includes('Add the free uniform and weapon to Orders in the CRM'), type + ' has an orders step');
  check(APP_TYPES[type].help.includes('use Change membership') && APP_TYPES[type].help.includes('The fee does not pay tuition.'), type + ' help says where and what');
  check(['ata', 'uniform', 'bme', 'belt_notified', 'belt_wall'].every((id) => ids(type).includes(id)), type + ' keeps every other step id');
}
check(APP_TYPES.leadership.help.includes('Set the later start date and the agreed price. The current price stays for the next two months. The new price starts the month after.'), 'ADP help states the two months');
check(!/two months/.test(APP_TYPES.tigerLeaders.help), 'Tiger Leaders help does not promise the ADP rule');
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
check(repeat.includes('Sent again. This student already had an application on ') && repeat.includes('No new uniform or weapon rows were added. Check that it is the same student. For a different student, add the two rows on Inventory by hand.'), 'a second application is marked');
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

if (failed) {
  console.error(failed + ' failed, ' + passed + ' passed');
  process.exit(1);
}
console.log(passed + ' passed');
