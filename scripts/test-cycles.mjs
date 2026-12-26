/**
 * Cycle dates on the dashboard: which cycle is current, week, days until the test, and the gaps.
 * Loads the dashboard script with Firebase stubbed. No network and no writes.
 *
 *   node scripts/test-cycles.mjs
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
    once() { return Promise.resolve({ val() { return null; } }); },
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
  querySelectorAll() { return []; },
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
  navigator: { userAgent: 'cycles-test' },
  location: { hash: '', hostname: 'staff.lvlupma.com', search: '' },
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
vm.runInContext(source, sandbox, { filename: 'classic.html' });
const grab = name => vm.runInContext(name, sandbox);
const state = grab('state');
let failed = 0;
function check(ok, label) { if (!ok) failed += 1; console.log((ok ? 'ok   ' : 'FAIL ') + label); }
const same = (a, b, label) => check(JSON.stringify(a) === JSON.stringify(b), label + (JSON.stringify(a) === JSON.stringify(b) ? '' : ' got ' + JSON.stringify(a)));

const ROWS_2026 = {
  1: { lifeSkill: 'Discipline', motto: 'm', startDate: '2026-01-05', testDate: '2026-02-28' },
  2: { lifeSkill: 'Belief', motto: 'm', startDate: '2026-03-02', testDate: '2026-04-30' },
  3: { lifeSkill: 'Communication', motto: 'm', startDate: '2026-05-03', testDate: '2026-06-27' },
  4: { lifeSkill: 'Respect', motto: 'm', startDate: '2026-06-29', testDate: '2026-08-22' },
  5: { lifeSkill: 'Self-Esteem', motto: 'm', startDate: '2026-08-24', testDate: '2026-10-17' },
  6: { lifeSkill: 'Honesty', motto: 'm', startDate: '2026-10-19', testDate: '2026-12-19' },
};
const ROWS_2027 = {
  1: { lifeSkill: 'Discipline', motto: 'm', startDate: '2027-01-02', testStartDate: '2027-03-12', testDate: '2027-03-13' },
  2: { lifeSkill: 'Belief', motto: 'm', startDate: '2027-03-15', testStartDate: '2027-05-21', testDate: '2027-05-22' },
  3: { lifeSkill: 'Communication', motto: 'm', startDate: '2027-05-24', testStartDate: '2027-07-30', testDate: '2027-07-31' },
  4: { lifeSkill: 'Respect', motto: 'm', startDate: '2027-08-02', testStartDate: '2027-10-01', testDate: '2027-10-02' },
  5: { lifeSkill: 'Self-Esteem', motto: 'm', startDate: '2027-10-04', testStartDate: '2027-12-17', testDate: '2027-12-18' },
  6: ROWS_2026[6],
};
function on(day, rows) {
  state.cycles = rows;
  state._proofNow = Date.parse(day + 'T18:00:00Z');
  const c = grab('getCurrentCycleInfo')();
  return c && [c.cycleNum, c.phase, c.weekNum, c.weeksInCycle, c.weeksLeft, c.daysUntilTest];
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

// Today, before the 2027 rows are written.
same(on('2026-12-25', ROWS_2026), [6, 'break', 9, 9, 0, null], 'after the Honesty test, Honesty stays current and there is no made-up cycle');
check(grab('getCycleChecklistKey')() === '2026-C6', 'the checklist key follows it');
let home = text(grab('renderHomePage')());
check(/Cycle 6 Belt test done Honesty/.test(home) && /next cycle.s dates are not set yet/.test(home) && !/48 days/.test(home), 'Home says the test is done and the next dates are not set');
check(on('2025-12-01', ROWS_2026) === null && on('2026-12-25', {}) === null, 'no row that covers the day gives no cycle');
check(/dates have not loaded yet/.test(text(grab('renderHomePage')())), 'Home says the dates have not loaded');

// After they are written.
same(on('2027-01-01', ROWS_2027), [6, 'break', 9, 9, 0, null], 'New Year’s Day is still Honesty');
check(/Discipline starts Saturday, January 2/.test(text(grab('renderHomePage')())), 'and Home names the next start');
same(on('2027-01-02', ROWS_2027), [1, 'training', 1, 10, 9, 69], 'Discipline starts on Saturday, Jan 2');
same(on('2027-01-10', ROWS_2027), [1, 'training', 1, 10, 9, 61], 'that weekend is part of week 1');
same(on('2027-03-08', ROWS_2027), [1, 'training', 10, 10, 0, 4], 'week 10 is week 10, not week 8');
home = text(grab('renderHomePage')());
check(/Week 10 of 10/.test(home) && /Friday, March 12 and Saturday, March 13/.test(home) && /Mat Chat — Week 10/.test(home), 'Home shows week 10 of 10 and both test days');
check(!/These dates are for the LVLUP schools/.test(home), 'an LVLUP login does not read that they are for LVLUP');
grab('dashAuth').empId = 'mirandaS';
home = text(grab('renderHomePage')());
check(/LVLUP Cycle/.test(home) && /These dates are for the LVLUP schools\. Go Ninja does not follow them\./.test(home), 'a Go Ninja login reads whose cycle it is');
grab('dashAuth').empId = '';
same(on('2027-03-12', ROWS_2027), [1, 'test', 10, 10, 0, 0], 'Friday is a test day');
same(on('2027-03-13', ROWS_2027), [1, 'test', 10, 10, 0, 0], 'Saturday is a test day');
same(on('2027-03-14', ROWS_2027), [1, 'break', 10, 10, 0, null], 'Sunday is after the test');
same(on('2027-03-15', ROWS_2027), [2, 'training', 1, 10, 9, 67], 'Belief starts on Monday');
same(on('2027-12-19', ROWS_2027), [5, 'break', 11, 11, 0, null], 'after the last 2027 test');
same(on('2027-12-25', ROWS_2027), [5, 'break', 11, 11, 0, null], 'the undecided cycle is not made up');
check(/Test done The next cycle.s dates are not set yet/.test(text(grab('renderTestingPrepPage')())), 'Testing Prep keeps the finished list and says so');
same(on('2026-02-20', ROWS_2026), [1, 'training', 7, 8, 1, 8], 'an 8-week 2026 cycle counts as before');

// Row 5 also says when the next cycle starts. The owner has not picked its life skill or test days.
const ROWS_NEXT = { ...ROWS_2027, 5: { ...ROWS_2027[5], nextStartDate: '2027-12-20' } };
same(on('2027-10-04', ROWS_NEXT), [5, 'training', 1, 11, 10, 74], 'the extra field changes nothing during Self-Esteem');
on('2027-12-19', ROWS_NEXT);
check(/Belt test done Self-Esteem/.test(text(grab('renderHomePage')())) && /The next cycle starts Monday, December 20/.test(text(grab('renderHomePage')())), 'the day before, Home gives the next start date');
for (const [day, week] of [['2027-12-20', 1], ['2028-01-10', 4], ['2028-02-28', 11]]) {
  same(on(day, ROWS_NEXT), [6, 'training', week, null, null, null], day + ' is week ' + week + ' of the new cycle, with nothing made up');
  home = text(grab('renderHomePage')());
  check(home.includes('New cycle Week ' + week + ' Life skill not set yet Started Monday, December 20') && !/Self-Esteem|null|undefined|Cycle 6|Infinity|Class Playbook|60-Second Story/.test(home), 'and Home says so');
}
check(grab('getCycleChecklistKey')() === '2027-C6', 'its checkmarks do not go to Self-Esteem or to 2027 cycle 1');
check(/New cycle Checklist/.test(text(grab('renderCycleChecklistSection')('ash', {}))) && !/null|undefined/.test(text(grab('renderTestingPrepPage')())), 'the checklist and Testing Prep still open');
same(on('2027-12-27', { ...ROWS_NEXT, 6: { lifeSkill: 'Honesty', motto: 'm', startDate: '2027-12-20', testDate: '2028-02-26' } }), [6, 'training', 2, 10, 8, 61], 'once row 6 is filled in, it takes over');
check(grab('getCycleChecklistKey')() === '2027-C6', 'and keeps the same checkmarks');

// Go Ninja does not follow the LVLUP cycles. Same 8 weeks as the CRM, from Monday, Oct 19, 2026.
const ninja = day => { on(day, ROWS_NEXT); const n = grab('ninjaCycleInfo')(); return [n.weekNum, n.key]; };
same(ninja('2026-10-19'), [1, '2026-C6'], 'Go Ninja round 1 keeps its saved key');
same(ninja('2026-12-13'), [8, '2026-C6'], 'and ends on Dec 13');
same(ninja('2026-12-25'), [2, '2026-C2'], 'today is week 2, as the live sheet shows, under the key it uses now');
same(ninja('2027-01-02'), [3, '2026-C2'], 'the LVLUP start on Jan 2 does not move it');
same(ninja('2027-02-07'), [8, '2026-C2'], 'round 2 ends on Feb 7');
same(ninja('2027-02-08'), [1, 'GN-2027-02-08'], 'round 3 gets its own key');
on('2026-12-25', ROWS_2027);
check(grab('getCycleChecklistKey')('mirandaS') === '2026-C2' && grab('getCycleChecklistKey')('ash') === '2026-C6', 'the two brands save apart');
state.tasksLoc = 'mirandaS'; state.tasksDate = '2026-12-25'; state.tasksCycleWeekManual = false;
state.tasksData = { mirandaS: { cycle: { '2026-C2': { w2a1: { ts: 1, proofV: 1 } } } } };
let sheet = text(grab('renderTasksPage')());
check(/Week 2: Engagement Push 1\/4/.test(sheet) && !/Cycle Close/.test(sheet), 'the Go Ninja sheet opens on week 2 and keeps the checkmark made this week');
same(grab('taskPathFor')('cycle').sKey, '2026-C2', 'new checkmarks save to the same place');

const weeks = n => Array.from({ length: n }, (_, i) => grab('matChatWeekFor')({ weeksInCycle: n }, i + 1));
same(weeks(8), [1, 2, 3, 4, 5, 6, 7, 8], '8 weeks use the 8 chats in order');
same(weeks(9), [1, 2, 3, 4, 5, 6, 2, 7, 8], '9 weeks go back over one');
same(weeks(10), [1, 2, 3, 4, 5, 6, 2, 3, 7, 8], '10 weeks go back over two');
same(weeks(11), [1, 2, 3, 4, 5, 6, 2, 3, 4, 7, 8], '11 weeks go back over three');
on('2027-11-17', ROWS_2027);
const chat = text(grab('renderMatChatSection')());
check(/Wk 7\/11/.test(chat) && /Wk 11/.test(chat) && /Review week\. This is the week 2 lesson again\./.test(chat), 'the mat chat shows week 7 of 11 as a review week');
check(/Review week/.test(text(grab('renderMatStory')(grab('getCurrentCycleInfo')()))), 'and so does the story');

console.log(failed ? failed + ' failed' : 'All cycle checks passed.');
process.exit(failed ? 1 : 0);
