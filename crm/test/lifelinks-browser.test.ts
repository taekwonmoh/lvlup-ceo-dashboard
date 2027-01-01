/** In a real browser: People, LifeLinks with the count of nominations waiting, the review list, the clips to hand
 * out, and nothing at all while the switch is off. The live desk is opened against invented answers on this
 * machine only. Every person is invented. LIFELINKS_SHOT=/some/folder/name also saves pictures. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { CATEGORIES, REASON_MAX, REASON_MIN, WAITING_LIMIT } from '../src/lifelinks.ts';
import { ninja } from './gn-pages-fixtures.ts';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME = existsSync(MAC) ? MAC : spawnSync('google-chrome', ['--version']).status === 0 ? 'google-chrome' : '';
const skip = CHROME ? false : 'Chrome is not on this machine';
const ROOT = new URL('../', import.meta.url);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Nomination = Record<string, any>;
const nomination = (n: number, over: Nomination = {}): Nomination => ({
  id: '00000000-0000-4000-8000-0000000000' + (10 + n), studentId: 'kid-' + n, student: 'Ana Alder', school: 'Waunakee', category: 'community',
  reason: 'Shoveled the snow for two neighbors without being asked.', status: 'waiting', from: 'family', by: 'pat.alder@example.test', sentOn: '2026-12-28',
  decidedBy: null, decidedOn: null, declineNote: null, handedBy: null, handedOn: null, ...over,
});
const START = (): Nomination[] => [
  nomination(1),
  nomination(2, { student: 'Ben Birch', category: 'school_work', reason: 'Stayed after class to help a classmate with reading.\nHis teacher wrote to tell us.', by: 'robin.birch@example.test', sentOn: '2026-12-29' }),
  nomination(3, { student: 'Cy Cedar', category: 'tourney', reason: 'Helped a younger student find the right ring, then cheered for her.', from: 'desk', by: 'desk@example.test', sentOn: '2026-12-30' }),
  nomination(4, { student: 'Dee Dogwood', category: 'home', reason: 'Made dinner for the family twice this week.', status: 'approved', by: 'sam.dogwood@example.test', sentOn: '2026-12-20', decidedBy: 'coach@example.test', decidedOn: '2026-12-22' }),
  nomination(5, { student: 'Eli Elm', category: 'community', reason: 'Collected coats for the winter drive at his school.', status: 'approved', by: 'jo.elm@example.test', sentOn: '2026-12-21', decidedBy: 'lead@example.test', decidedOn: '2026-12-23' }),
  nomination(6, { student: 'Fay Fir', category: 'tourney', reason: 'Lost her match and was the first to shake hands.', status: 'handed_out', by: 'lee.fir@example.test', sentOn: '2026-12-01', decidedBy: 'coach@example.test', decidedOn: '2026-12-03', handedBy: 'lead@example.test', handedOn: '2026-12-05' }),
];

let S = ninja({ sides: null });
let rows: Nomination[] = START();
let lifelinksOn = true;
let canDecide = true;
let asked: string[] = [];
let chrome: ReturnType<typeof spawn>;
let dir = '';
let origin = '';
let ws: WebSocket;

const counts = () => ({ waiting: rows.filter(row => row.status === 'waiting').length, clips: rows.filter(row => row.status === 'approved').length });
/** The answers of src/lifelinks.ts, from the invented list above. */
function lifelinks(method: string, path: string, search: URLSearchParams): { status: number; body: unknown } {
  asked.push(method + ' ' + path);
  if (!lifelinksOn) return { status: 404, body: { error: { code: 'lifelinks_off', message: 'LifeLinks are not turned on.' } } };
  const at = path.split('/').slice(3);
  if (method === 'GET' && !at.length) {
    return { status: 200, body: { on: true, canDecide, categories: CATEGORIES, reasonMin: REASON_MIN, reasonMax: REASON_MAX, waitingLimit: WAITING_LIMIT, noteMax: 300, schools: [{ id: 'waunakee', name: 'Waunakee' }], counts: counts() } };
  }
  if (method === 'GET' && at[0] === 'list') {
    const show = search.get('show') || 'waiting';
    const states = show === 'clips' ? ['approved'] : show === 'history' ? ['handed_out', 'declined'] : ['waiting'];
    return { status: 200, body: { show, counts: counts(), rows: rows.filter(row => states.includes(row.status)) } };
  }
  const row = rows.find(one => one.id === at[0]);
  if (method === 'POST' && row && at[1] === 'approve') { Object.assign(row, { status: 'approved', decidedBy: 'coach@example.test', decidedOn: '2026-12-31' }); return { status: 200, body: { ok: true, status: 'approved', charged: false, sent: false } }; }
  if (method === 'POST' && row && at[1] === 'handed') { Object.assign(row, { status: 'handed_out', handedBy: 'coach@example.test', handedOn: '2026-12-31' }); return { status: 200, body: { ok: true, status: 'handed_out', charged: false, sent: false } }; }
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}

const server = createServer(async (req, res) => {
  const { pathname: path, searchParams } = new URL(req.url || '/', 'http://x');
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  if (path.startsWith('/v1/')) {
    const reply = path === '/v1/crm-flags' ? { status: 200, body: { flags: { lifelinks: lifelinksOn } } }
      : path === '/v1/lifelinks' || path.startsWith('/v1/lifelinks/') ? lifelinks(req.method || 'GET', path, searchParams)
        : await S.answer(path, parts.length ? JSON.parse(Buffer.concat(parts).toString() || '{}') : {}, req.method || 'GET', searchParams);
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
    return;
  }
  const file = /^\/images\/[a-z-]+\.png$/.test(path) ? new URL('..' + path, ROOT) : new URL('.' + path, ROOT);
  const type = ({ html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' } as Record<string, string>)[path.split('.').pop() || ''];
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
  for (let i = 0; i < 160; i += 1) { if (await run(expression).catch(() => false)) return; await pause(50); }
  throw new Error('waited for ' + expression + '\n' + await run('document.body.innerText').catch(() => ''));
}
async function open(width: number, height: number, hash: string) {
  S = ninja({ sides: null });
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
  await send('Page.navigate', { url: 'about:blank' });
  await until("location.href === 'about:blank'");
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.removeItem('lvlupStaffSide'); localStorage.removeItem('lvlupStaffMenuGroups'); } catch (e) {}` });
  await send('Page.navigate', { url: origin + '/index.html' + hash });
  await until("document.readyState === 'complete' && !!window.CrmUi");
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await run("CrmUi.setFirebaseIdToken('aaa.bbb.ccc'); window.dispatchEvent(new Event('hashchange'))");
  await until("!!document.querySelector('.rail [data-stage=\"leads\"] .nav-badge, .staff-tabs [data-tab=\"people\"] .nav-badge') && !!window.CrmTools && window.CrmTools.known()");
  await pause(200);
}
const click = (selector: string) => run(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(one => one.getBoundingClientRect().width > 0); if (!el) throw new Error('nothing to tap: ' + ${JSON.stringify(selector)}); el.click(); })()`);
const words = (selector = '.lfl-page') => run(`(document.querySelector(${JSON.stringify(selector)}) || { innerText: '' }).innerText`);
async function shot(name: string, height = 0) {
  if (!process.env.LIFELINKS_SHOT) return;
  if (height) await send('Emulation.setDeviceMetricsOverride', { width: 1360, height, deviceScaleFactor: 1, mobile: false });
  await pause(900);
  writeFileSync(process.env.LIFELINKS_SHOT + '-' + name + '.png', Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
}

before(async () => {
  if (skip) return;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), 'crm-lifelinks-'));
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let port = '';
  for (let i = 0; i < 300 && !port; i += 1) { try { port = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await pause(100); } }
  // A loaded machine can write the port a moment before Chrome answers on it.
  let pages: any[] = [];
  for (let i = 0; ; i += 1) { try { pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as any[]; break; } catch (err) { if (i >= 50) throw err; await pause(100); } }
  ws = new WebSocket(pages.find(row => row.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve));
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { try { sessionStorage.setItem('lvlupCrmFirebaseIdToken', 'aaa.bbb.ccc'); sessionStorage.setItem('lvlupCrmMode', 'live'); } catch (e) {}
    const real = window.fetch.bind(window);
    window.fetch = (url, init) => { const at = new URL(url, location.href); return at.pathname.startsWith('/v1/') ? real(location.origin + at.pathname + at.search, init) : at.origin === location.origin ? real(url, init) : Promise.resolve(new Response('{}')); };
  })()` });
});
after(async () => {
  if (skip) return;
  ws?.close();
  chrome.kill('SIGKILL');
  await new Promise(resolve => chrome.on('exit', resolve));
  server.close();
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* left for the system */ }
});

test('off: no LifeLinks row anywhere in the menu, its address says it is not on, and nothing is asked for', { skip }, async () => {
  lifelinksOn = false; rows = START(); asked = [];
  await open(1360, 900, '#today');
  await click('#menu-rail-people');
  await pause(150);
  assert.doesNotMatch(await words('.rail'), /LifeLinks/);
  await run("location.hash = '#lifelinks'");
  await until("/LifeLinks are not turned on\\./.test(document.body.innerText)");
  assert.equal(await run("!!document.querySelector('.lfl-page')"), false);
  assert.deepEqual(asked, []);
});

test('on: People has LifeLinks with the count waiting, the review list approves one, and the clip moves to Clips to hand out', { skip }, async () => {
  lifelinksOn = true; canDecide = true; rows = START(); asked = [];
  await open(1360, 900, '#lifelinks');
  await until("!!document.querySelector('.lfl-row')");
  // The menu: under People, with 3 waiting.
  const row = await run(`(() => { const el = [...document.querySelectorAll('.rail [data-tab="lifelinks"]')].find(one => one.getBoundingClientRect().width > 0); return el && { text: el.innerText.replace(/\\s+/g, ' ').trim(), badge: (el.querySelector('.nav-badge') || {}).textContent || '', current: el.getAttribute('aria-current'), inside: !!el.closest('.rail-rows') }; })()`);
  assert.ok(row, 'the row is in the side menu');
  assert.match(row.text, /^LifeLinks ?3$/);
  assert.deepEqual([row.badge, row.current, row.inside], ['3', 'page', true]);
  assert.match(await words('.rail'), /People[\s\S]+Members[\s\S]+LifeLinks/);

  const text = await words();
  assert.match(text, /LifeLinks\n[\s\S]*An approved nomination earns a LifeLink clip for the belt\./);
  assert.match(text, /To review\s*3[\s\S]+Clips to hand out\s*2[\s\S]+History[\s\S]+\+ Add a nomination/);
  assert.match(text, /COMMUNITY\s+Ana Alder\s+Waunakee · From the family \(pat\.alder@example\.test\) · Dec 28, 2026\s+Shoveled the snow/);
  assert.match(text, /TOURNEY\s+Cy Cedar\s+Waunakee · Entered at the desk \(desk@example\.test\)/);
  assert.equal(await run("document.querySelectorAll('.lfl-row').length"), 3);
  assert.equal(await run("document.querySelector('.lfl-logo').naturalWidth > 0"), true, 'the logo loads');
  assert.equal(await run("getComputedStyle(document.querySelector('.lfl-cat')).color"), 'rgb(183, 121, 31)', 'Community is gold');
  assert.equal(await run("document.documentElement.scrollWidth <= window.innerWidth"), true);
  await shot('staff-review');

  await click('.lfl-row [data-act="lfl-approve"]');
  await until("/Approved\\. The clip is under Clips to hand out\\./.test(document.querySelector('.lfl-page').innerText) && document.querySelectorAll('.lfl-row').length === 2");
  assert.ok(asked.includes('POST /v1/lifelinks/00000000-0000-4000-8000-000000000011/approve'));
  await until(`(() => { const el = [...document.querySelectorAll('.rail [data-tab="lifelinks"] .nav-badge')].find(one => one.getBoundingClientRect().width > 0); return el && el.textContent === '2'; })()`);

  await click('.lfl-tabs [data-id="clips"]');
  await until("document.querySelectorAll('.lfl-row [data-act=\"lfl-handed\"]').length === 3");
  const clips = await words();
  assert.match(clips, /HOME\s+Dee Dogwood[\s\S]+Approved Dec 22, 2026 by coach@example\.test[\s\S]+Clip handed out/);
  assert.match(clips, /Hand the clip to the student, then tap Clip handed out\./);
  await run("document.querySelector('.lfl-said') && document.querySelector('.lfl-said').remove()");
  await shot('staff-clips');
  await click('.lfl-row [data-act="lfl-handed"]');
  await until("document.querySelectorAll('.lfl-row [data-act=\"lfl-handed\"]').length === 2");
  await click('.lfl-tabs [data-id="history"]');
  await until("/Clip handed out[\\s\\S]+Handed out Dec 31, 2026 by coach@example\\.test/.test(document.querySelector('.lfl-page').innerText)");
  assert.equal(await run("document.querySelectorAll('.lfl-row .btn').length"), 0, 'history has no buttons');
});

test('on a phone: LifeLinks is in More under People, the list is one column, and nothing is wider than the screen', { skip }, async () => {
  lifelinksOn = true; canDecide = false; rows = START(); asked = [];
  await open(390, 844, '#lifelinks');
  await until("!!document.querySelector('.lfl-row')");
  assert.equal(await run("document.documentElement.scrollWidth <= window.innerWidth"), true);
  assert.equal(await run("document.querySelectorAll('.lfl-row .btn').length"), 0, 'a login that may not approve has no button');
  assert.match(await words(), /An instructor, a school lead or an owner approves nominations and hands out the clips\./);
  canDecide = true;
});
