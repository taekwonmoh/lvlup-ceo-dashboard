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
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const kids = Array.from({ length: 14 }, (_, i) => ({ id: i ? '00000000-0000-4000-8000-0000000005' + (10 + i) : ANA, name: i === 1 ? 'Maximiliana Montgomery-Sample' : 'Kid' + (10 + i) + ' Sample' }));

let came: Record<string, string> = {};
let taken: string[] = [];
let canMark = false;
let chatsWait = 0;
async function answer(path: string, method: string, body: any): Promise<Reply> {
  if (path === '/v1/schedule/sessions') return ok({ sessions: [{ id: KIDS, title: 'Kids Class', time: NOW, date: TODAY, dur: 45, locationId: 'waunakee', capacity: 20, booked: 14, waitlisted: 0, checkedIn: Object.keys(came).length, status: 'scheduled', instructor: 'Kim' }] });
  if (path.endsWith('/roster')) return ok({ canMark, roster: kids.map((kid, i) => ({ id: 'b' + i, memberId: kid.id, firstName: kid.name.split(' ')[0], lastName: kid.name.split(' ')[1], status: 'booked', kind: 'member', checkedInAt: came[kid.id] || null, inThisClass: !!came[kid.id], attendance: '', bySystem: false, notInBecause: '' })) });
  if (path === '/v1/members/search') return ok({ members: kids.map(kid => ({ id: kid.id, kind: 'student', name: kid.name, locationId: 'waunakee', status: 'active', rank: 'White', age: 9, parent: 'Pat' })) });
  if (path === '/v1/checkins' && method === 'POST') { await pause(200); taken.push(body.memberId); came[body.memberId] = new Date().toISOString(); return ok({ result: 'recorded', id: 'c' + taken.length, checkedInAt: came[body.memberId] }); }
  if (path === '/v1/messages/conversations') { await pause(chatsWait); return ok({ conversations: Array.from({ length: 4 }, (_, i) => ({ id: 'v' + i, memberId: ANA, name: 'Pat', address: 'pat@example.test', channel: 'email', lastFrom: 'them', preview: 'Hello ' + i, at: new Date().toISOString(), unread: 0 })) }); }
  if (path === '/v1/desk/members/' + ANA) return ok({ memberId: ANA, familyId: 'f1', locationId: 'waunakee', canSeeMoney: true, memberships: [], payments: [], attendance: [], contacts: [], profile: PROFILE,
    family: { guardians: [], members: [{ id: ANA, firstName: 'Ana', lastName: 'Alder', status: 'active', locationId: 'waunakee' }, { id: kids[2].id, firstName: 'Ben', lastName: 'Alder', status: 'active', locationId: 'waunakee' }] } });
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
async function open(hash: string, width: number, height: number) {
  came = {}; taken = [];
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: 'about:blank' });
  await until("location.href === 'about:blank'");
  await send('Page.navigate', { url: origin + '/index.html' + hash });
  await until("document.readyState === 'complete' && !!window.CrmUi");
  await run("CrmUi.setFirebaseIdToken('aaa.bbb.ccc'); window.dispatchEvent(new Event('hashchange'))");
}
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
