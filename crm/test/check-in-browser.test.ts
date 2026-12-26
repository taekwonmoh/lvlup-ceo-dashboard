/** In a real browser: a check-in moves no row, Undo is on the screen, and a note being written is left alone.
 * Runs wherever Chrome is. Everything is invented, and the browser can reach only this machine. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ANA, full, ok, PROFILE } from './live-desk-fixtures.ts';
import type { Reply } from './live-desk-harness.ts';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME = existsSync(MAC) ? MAC : spawnSync('google-chrome', ['--version']).status === 0 ? 'google-chrome' : '';
const skip = CHROME ? false : 'Chrome is not on this machine';
const ROOT = new URL('../', import.meta.url);
const KIDS = '00000000-0000-4000-8000-0000000000c1';
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
const NOW = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
/** Nine minutes from now, on the same day. */
const SOON = (at => (at > 1439 ? '23:59' : String(Math.floor(at / 60)).padStart(2, '0') + ':' + String(at % 60).padStart(2, '0')))(Number(NOW.slice(0, 2)) * 60 + Number(NOW.slice(3)) + 9);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const kids = Array.from({ length: 14 }, (_, i) => ({ id: i ? '00000000-0000-4000-8000-0000000005' + (10 + i) : ANA, name: i === 1 ? 'Maximiliana Montgomery-Sample' : 'Kid' + (10 + i) + ' Sample' }));

let came: Record<string, string> = {};
let taken: string[] = [];
let canMark = false;
let chatsWait = 0;
let second = false;     // another class starts at the same time
let family = 1;         // brothers and sisters of the open student
let away = false;       // the open student was not seen for a while, until today
let elsewhere = false;  // checked in today, but not for this class
let search = { wait: 0, fails: false };
async function answer(path: string, method: string, body: any): Promise<Reply> {
  if (path === '/v1/schedule/sessions') return ok({ sessions: [{ id: KIDS, title: second ? 'Color Belts' : 'Kids Class', time: second ? SOON : NOW, date: TODAY, dur: 45, locationId: 'waunakee', capacity: 20, booked: second ? 18 : 14, waitlisted: 0, checkedIn: Object.keys(came).length, status: 'scheduled', instructor: 'Kim' },
    ...(second ? [{ id: KIDS.replace(/1$/, '2'), title: 'Mini Tigers', time: SOON, date: TODAY, dur: 45, locationId: 'waunakee', capacity: 20, booked: 5, waitlisted: 0, checkedIn: 0, status: 'scheduled', instructor: 'Lee' }] : [])] });
  const list = path.startsWith('/v1/desk/class-list/');
  if (list || path.endsWith('/roster')) return ok({ ...(list ? { date: TODAY, status: 'scheduled', autoCheckin: true, canSeeLeads: true, instructor: 'Kim' } : {}), canMark, roster: kids.map((kid, i) => ({ id: 'b' + i, memberId: kid.id, firstName: kid.name.split(' ')[0], lastName: kid.name.split(' ')[1], status: 'booked', kind: 'member', checkedInAt: came[kid.id] || null, inThisClass: !elsewhere && !!came[kid.id], attendance: '', bySystem: false, notInBecause: '',
    ...(list ? { age: '9', belt: 'Orange Belt', marks: { medical: i % 5 ? '' : 'Peanuts', firstClass: i % 7 === 2, awayDays: i % 4 === 1 ? 21 : 0 } } : {}) })) });
  if (path === '/v1/members') return ok({ members: kids.map(kid => ({ id: kid.id, firstName: kid.name.split(' ')[0], lastName: kid.name.split(' ')[1], locationId: 'waunakee', status: 'active' })) });
  if (path === '/v1/members/search') {
    await pause(search.wait);
    if (search.fails) return { status: 500, body: {} };
    return ok({ members: kids.map((kid, i) => ({ id: kid.id, kind: 'student', name: kid.name, locationId: 'waunakee', status: search.wait && i === 2 ? 'cancelled' : search.wait && i === 3 ? 'hold' : 'active', rank: i % 2 ? 'White' : 'Black Belt Recommended', age: 9, parent: i % 3 ? 'Pat' : 'Alexandria Montgomery-Sample' })) });
  }
  if (path === '/v1/checkins' && method === 'POST') { await pause(200); taken.push(body.memberId); came[body.memberId] = new Date().toISOString(); return ok({ result: 'recorded', id: 'c' + taken.length, checkedInAt: came[body.memberId] }); }
  if (path === '/v1/messages/conversations') { await pause(chatsWait); return ok({ conversations: Array.from({ length: 4 }, (_, i) => ({ id: 'v' + i, memberId: ANA, name: 'Pat', address: 'pat@example.test', channel: 'email', lastFrom: 'them', preview: 'Hello ' + i, at: new Date().toISOString(), unread: 0 })) }); }
  if (path === '/v1/desk/members/' + ANA) return ok({ memberId: ANA, familyId: 'f1', locationId: 'waunakee', canSeeMoney: true, memberships: [], payments: [], attendance: [], contacts: [], profile: PROFILE,
    top: { nextPayment: null, alerts: away && !came[ANA] ? [{ kind: 'not_seen', tone: 'warn', title: 'Not seen for 20 days', text: 'Last class Dec 5.' }] : [] },
    family: { guardians: [], members: ['Ana', 'Ben', 'Eli', 'Finn', 'Gia'].slice(0, family + 1).map((firstName, i) => ({ id: i ? kids[i + 1].id : ANA, firstName, lastName: 'Alder', status: 'active', locationId: 'waunakee' })) } });
  return full(path);
}

let chrome: ReturnType<typeof spawn>;
let dir = '';
let origin = '';
let ws: WebSocket;
const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://x').pathname;
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  if (path.startsWith('/v1/')) {
    const reply = await answer(path, req.method || 'GET', parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined);
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
    return;
  }
  const file = new URL('.' + path, ROOT);
  const type = ({ html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' } as Record<string, string>)[path.split('.').pop() || ''];
  if (!type || !existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': type });
  res.end(readFileSync(file));
});
let last = 0;
const waiting = new Map<number, (message: any) => void>();
const send = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
  waiting.set(last += 1, message => (message.error ? reject(new Error(message.error.message)) : resolve(message.result)));
  ws.send(JSON.stringify({ id: last, method, params }));
});
async function run(expression: string): Promise<any> {
  const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
  return out.result.value;
}
async function until(expression: string) {
  for (let i = 0; i < 200; i += 1) { if (await run(expression).catch(() => false)) return; await pause(50); }
  throw new Error('waited for ' + expression);
}
async function open(hash: string, width: number, height: number, already: Record<string, string> = {}) {
  came = already; taken = [];
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: 'about:blank' });
  await until("location.href === 'about:blank'");
  await send('Page.navigate', { url: origin + '/index.html' + hash });
  await until("document.readyState === 'complete' && !!window.CrmUi");
  await run("CrmUi.setFirebaseIdToken('aaa.bbb.ccc'); window.dispatchEvent(new Event('hashchange'))");
}
const resize = (width: number, height: number) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
/** Where every match is, from the top left. */
const spots = (selector: string) => run(`[...document.querySelectorAll('${selector}')].map(el => { const at = el.getBoundingClientRect(); return [Math.round(at.left), Math.round(at.top)].join(','); }).join(' ')`);
const middle = (selector: string) => run(`(() => { const at = document.querySelector('${selector}').getBoundingClientRect(); return { x: at.left + at.width / 2, y: at.top + at.height / 2 }; })()`);
const saved = async (count: number) => { for (let i = 0; i < 60 && taken.length < count; i += 1) await pause(50); };
/** A real press at a place on the screen, whatever is there. */
async function press(x: number, y: number) { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); }

before(async () => {
  if (skip) return;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), 'crm-chrome-'));
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let port = '';
  for (let i = 0; i < 300 && !port; i += 1) { try { port = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await pause(100); } }
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as any[];
  ws = new WebSocket(pages.find(row => row.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve));
  ws.addEventListener('message', event => { const message = JSON.parse(String(event.data)); waiting.get(message.id)?.(message); waiting.delete(message.id); });
  await send('Page.enable');
  // Every call of the page goes to this file, before the page asks anything.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { try { sessionStorage.setItem('lvlupCrmFirebaseIdToken', 'aaa.bbb.ccc'); sessionStorage.setItem('lvlupCrmMode', 'live'); } catch (e) {}
    const real = window.fetch.bind(window);
    window.fetch = (url, init) => { const at = new URL(url, location.href); return at.pathname.startsWith('/v1/') ? real(location.origin + at.pathname + at.search, init) : at.origin === location.origin ? real(url, init) : Promise.resolve(new Response('{}')); }; })()` });
});
after(async () => {
  if (skip) return;
  ws?.close();
  const gone = new Promise(resolve => chrome.on('exit', resolve));
  chrome.kill('SIGKILL');
  await gone;
  server.closeAllConnections();
  server.close();
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* left for the system */ }
});

const places: Record<string, { box: string; row: string; show: string }> = {
  Today: { box: '.home-class-list', row: '.ci-row', show: '' },
  'the class sheet': { box: '.roster-pane', row: '.ci-row', show: `document.querySelector('[data-act="class-open"]').click()` },
  Find: { box: '.cmd-list', row: '.cmd-person', show: `document.querySelector('[data-act="cmd-open"]').click(); const q = document.getElementById('cmd-q'); q.value = 'sample'; q.dispatchEvent(new Event('input', { bubbles: true }))` },
};
for (const [name, place] of Object.entries(places)) for (const [width, height] of [[375, 812], [820, 1180], [1440, 900]]) {
  test(`${name} at ${width}: no row moves in a check-in, Undo is on screen, and a second tap gets the student who was there`, { skip }, async () => {
    for (canMark of name === 'the class sheet' ? [false, true] : [false]) {
      await open('#today', width, height);
      await until(`document.querySelectorAll('.home-class-list .ci-row').length === 14`);
      if (place.show) await run(`(() => { ${place.show} })()`);
      await until(`document.querySelectorAll('${place.box} [data-act="ci-go"]').length > 7`);
      await pause(400); // a sheet slides in
      const rows = () => run(`[...document.querySelectorAll('${place.box} ${place.row}')].map(row => Math.round(row.getBoundingClientRect().top)).join()`);
      const [first, second] = await run(`[...document.querySelectorAll('${place.box} [data-act="ci-go"]')].map(button => { const at = button.getBoundingClientRect(); return { x: at.left + at.width / 2, y: at.top + at.height / 2, id: button.getAttribute('data-id') }; }).filter(at => at.y > 100 && at.y < innerHeight - 160).slice(0, 2)`);
      const was = await rows();
      await press(first.x, first.y);
      await until(`document.querySelector('.ci-bar .wait')`);
      assert.equal(await rows(), was, 'while the server is asked');
      await until(`document.querySelector('.ci-bar [data-act="ci-undo"]')`);
      assert.equal(await run(`(() => { const undo = document.querySelector('.ci-bar [data-act="ci-undo"]'); const at = undo.getBoundingClientRect(); return document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2) === undo; })()`), true, 'Undo can be tapped');
      await pause(300); // the list was asked for again
      assert.equal(await rows(), was, 'after the answer');
      await press(second.x, second.y);
      for (let i = 0; i < 40 && taken.length < 2; i += 1) await pause(50);
      assert.deepEqual(taken, [first.id, second.id]);
      assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true);
    }
  });
}

test('messages that arrive late, and a brother’s check-in, leave the note and the cursor alone', { skip }, async () => {
  chatsWait = 1200;
  await open('#member/' + ANA, 820, 1180);
  await until(`document.getElementById('mt-messages')?.innerText.includes('Loading')`);
  await pause(500); // the rest of the page is in
  await run(`(() => { const box = document.getElementById('note-add-body'); box.scrollIntoView({ block: 'center' }); box.focus(); })()`);
  await send('Input.insertText', { text: 'Mom called about the uniform size' });
  await run(`document.getElementById('note-add-body').setSelectionRange(3, 3)`);
  const note = () => run(`(() => { const box = document.getElementById('note-add-body'); return [box.value, document.activeElement === box, box.selectionStart, Math.round(box.getBoundingClientRect().top)].join('|'); })()`);
  const was = await note();
  assert.match(was, /^Mom called about the uniform size\|true\|3\|/);
  await until(`document.getElementById('mt-messages').innerText.includes('Hello 3')`);
  assert.equal(await note(), was);
  await run(`document.querySelector('.mt-kid [data-act="ci-go"]').click()`);
  await until(`document.querySelector('.ci-bar [data-act="ci-undo"]')`);
  assert.equal(await note(), was);
  chatsWait = 0;
});

test('two classes at one time: the list under their buttons stays where it is at every phone width', { skip }, async () => {
  second = true;
  try {
    await open('#today', 390, 844);
    await until(`document.querySelectorAll('.home-same .chip').length === 2 && document.querySelectorAll('.home-class-list .ci-row').length === 14`);
    const tops = async () => { const out: Record<number, string> = {}; for (let width = 360; width <= 430; width += 1) { await resize(width, 844); out[width] = await spots('.home-same .chip, .home-class-list .ci-row'); } return out; };
    const was = await tops();
    await resize(390, 844);
    await run(`document.querySelector('.home-class-list [data-act="ci-go"]').click()`);
    await until(`document.querySelector('.home-class').innerText.includes('1 in, 13 to come')`);
    assert.deepEqual(await tops(), was);
    for (const width of [360, 390, 393, 430]) {
      await open('#today', width, 844);
      await until(`document.querySelectorAll('.home-class-list .ci-row').length === 14`);
      await run(`scrollTo(0, 120)`);
      const [first, next] = [await middle(`.home-class-list [data-id="${kids[2].id}"][data-act="ci-go"]`), await middle(`.home-class-list [data-id="${kids[4].id}"][data-act="ci-go"]`)];
      await press(first.x, first.y);
      await pause(600);
      await press(next.x, next.y);
      await saved(2);
      assert.deepEqual(taken, [kids[2].id, kids[4].id], 'at ' + width);
    }
  } finally { second = false; }
});

test('brothers and sisters: no button moves in a check-in, and the second tap gets the right child', { skip }, async () => {
  try {
    for (family of [3, 4]) for (const width of [360, 375, 390, 820, 1024]) {
      const [height, about] = [width > 1000 ? 768 : 844, `${family} at ${width}`];
      const kid = (i: number) => `.mt-kid:nth-child(${i}) [data-act="ci-go"]`;
      for (const pair of [[1, family], [2, 3], [0, 2]]) { // 0 is the student whose page is open, who was away for a while
        away = pair[0] === 0;
        await open('#member/' + ANA, width, height);
        await until(`document.querySelectorAll('.mt-kid').length === ${family}` + (away ? ` && document.querySelector('.member-top').innerText.includes('Not seen')` : ''));
        await pause(400);
        const places = () => run(`[...document.querySelectorAll('.mt-kid, .mt-kid-name, .mt-kid > :last-child, .mt-in > *')].map(el => { const at = el.getBoundingClientRect(); return Math.round(at.left + at.width / 2) + ',' + Math.round(at.top + at.height / 2); }).join(' ')`);
        const was = await places();
        const [first, next] = [await middle(pair[0] ? kid(pair[0]) : '.mt-in > button'), await middle(kid(pair[1]))];
        await press(first.x, first.y);
        await until(`document.querySelector('.ci-bar .wait')`);
        assert.equal(await places(), was, 'while the server is asked, ' + about);
        await until(`document.querySelector('.ci-bar [data-act="ci-undo"]')`);
        await pause(300);
        if (away) await until(`!document.querySelector('.member-top').innerText.includes('Not seen')`);
        assert.equal(await places(), was, 'after the answer, ' + about);
        await press(next.x, next.y);
        await saved(2);
        assert.deepEqual(taken, pair.map(i => (i ? kids[i + 1].id : ANA)), about);
        assert.equal(await run(`document.querySelector('.mt-family').scrollWidth <= document.querySelector('.mt-family').clientWidth`), true, about);
      }
    }
  } finally { family = 1; away = false; }
});

test('a very long name does not move the rows under it either', { skip }, async () => {
  try {
    for (canMark of [false, true]) for (const width of [360, 375, 390]) {
      await open('#today', width, 844);
      await until(`document.querySelectorAll('.home-class-list .ci-row').length === 14`);
      await run(`document.querySelector('[data-act="class-open"]').click()`);
      for (const list of ['.home-class-list', '.roster-pane']) {
        came = {};
        await until(`document.querySelectorAll('${list} [data-act="ci-go"]').length > 7`);
        await pause(300);
        const was = await spots(list + ' .ci-row');
        await run(`document.querySelector('${list} [data-id="${kids[1].id}"][data-act="ci-go"]')?.click()`);
        await until(`document.querySelector('.ci-bar [data-act="ci-undo"]')`);
        await pause(300);
        assert.equal(await spots(list + ' .ci-row'), was, `${list} at ${width}, canMark ${canMark}`);
      }
    }
  } finally { canMark = false; }
});

for (const width of [360, 375, 820]) test(`Find at ${width}: the rows stay where they are when the server adds ages and parents, or fails`, { skip }, async () => {
  try {
    for (search of [{ wait: 1200, fails: false }, { wait: 1200, fails: true }]) {
      await open('#today', width, 812);
      await until(`document.querySelectorAll('.home-class-list .ci-row').length === 14`);
      await run(`(() => { ${places.Find.show} })()`);
      await until(`document.querySelectorAll('.cmd-list .cmd-person').length > 7`);
      await pause(200);
      const was = await spots('.cmd-list .cmd-person');
      assert.doesNotMatch(await run(`document.querySelector('.cmd-list').innerText`), /Age 9/);
      await until(search.fails ? `document.querySelector('.cmd-panel .info-error')` : `document.querySelector('.cmd-list').innerText.includes('Age 9')`);
      assert.equal(await spots('.cmd-list .cmd-person'), was);
      if (!search.fails) assert.match(await run(`document.querySelector('.cmd-list').innerText`), /Canceled[\s\S]*On hold/);
    }
  } finally { search = { wait: 0, fails: false }; }
});

test('a time beside "Did not come" is in line with it', { skip }, async () => {
  try {
    elsewhere = canMark = true;
    await open('#today', 1440, 900, { [kids[2].id]: new Date().toISOString() });
    await until(`document.querySelectorAll('.home-class-list .ci-row').length === 14`);
    await run(`document.querySelector('[data-act="class-open"]').click()`);
    await until(`document.querySelector('.roster-pane .ci-acts > .ci-in')`);
    const [time, button] = await run(`[...document.querySelector('.roster-pane .ci-acts:has(> .ci-in)').children].map(el => { const words = document.createRange(); words.selectNodeContents(el); const at = words.getBoundingClientRect(); return at.top + at.height / 2; })`);
    assert.ok(Math.abs(time - button) <= 2, `${time} and ${button}`);
  } finally { elsewhere = canMark = false; }
});
