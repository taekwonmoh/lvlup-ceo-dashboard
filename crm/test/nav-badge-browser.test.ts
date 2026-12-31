/** In a real browser: the Members icon stays visible, and a wide side-menu count lines up with Leads.
 * The live desk is opened against invented answers on this machine only. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ninja } from './gn-pages-fixtures.ts';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME = existsSync(MAC) ? MAC : spawnSync('google-chrome', ['--version']).status === 0 ? 'google-chrome' : '';
const skip = CHROME ? false : 'Chrome is not on this machine';
const ROOT = new URL('../', import.meta.url);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let S = ninja({ sides: null });
let chrome: ReturnType<typeof spawn>;
let dir = '';
let origin = '';
let ws: WebSocket;
const server = createServer(async (req, res) => {
  const { pathname: path, searchParams } = new URL(req.url || '/', 'http://x');
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  if (path.startsWith('/v1/')) {
    const reply = await S.answer(path, parts.length ? JSON.parse(Buffer.concat(parts).toString() || '{}') : {}, req.method || 'GET', searchParams);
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
  for (let i = 0; i < 120; i += 1) { if (await run(expression).catch(() => false)) return; await pause(50); }
  throw new Error('waited for ' + expression);
}

const SAVED: Record<string, string> = {
  none: '',
  lvlup: JSON.stringify({ side: 'lvlup', lvlup: 'verona' }),
  goninja: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }),
};

async function open(side: 'none' | 'lvlup' | 'goninja', width: number, height: number, hash: string) {
  S = ninja(side === 'none' ? { sides: null } : {});
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 });
  await send('Page.navigate', { url: 'about:blank' });
  await until("location.href === 'about:blank'");
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `try { ${SAVED[side] ? `localStorage.setItem('lvlupStaffSide', ${JSON.stringify(SAVED[side])})` : "localStorage.removeItem('lvlupStaffSide')"}; } catch (e) {}` });
  await send('Page.navigate', { url: origin + '/index.html' + hash });
  await until("document.readyState === 'complete' && !!window.CrmUi");
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await run("CrmUi.setFirebaseIdToken('aaa.bbb.ccc'); window.dispatchEvent(new Event('hashchange'))");
  await until(side === 'goninja'
    ? "document.documentElement.getAttribute('data-side') === 'goninja' && !!document.querySelector('.rail [data-tab=\"inbox\"] .nav-badge, .staff-tabs [data-tab=\"inbox\"] .nav-badge')"
    : "!!document.querySelector('.rail [data-stage=\"leads\"] .nav-badge, .staff-tabs [data-tab=\"people\"] .nav-badge')");
  await pause(150);
}

const look = () => run(`(() => {
  const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const shown = el => !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
  const members = [...document.querySelectorAll('[data-tab="people"]')].find(shown);
  const leads = [...document.querySelectorAll('.rail [data-stage="leads"]')].find(shown);
  const inbox = [...document.querySelectorAll('.rail [data-tab="inbox"], .staff-tabs [data-tab="inbox"]')].find(shown);
  const pack = el => el && { btn: box(el), icon: el.querySelector('.ico') && box(el.querySelector('.ico')), badge: el.querySelector('.nav-badge') && box(el.querySelector('.nav-badge')), badgeParent: el.querySelector('.nav-badge') && el.querySelector('.nav-badge').parentElement.className };
  return { layout: document.body.getAttribute('data-layout'), side: document.documentElement.getAttribute('data-side'), members: pack(members), leads: pack(leads), inbox: pack(inbox) };
})()`);

before(async () => {
  if (skip) return;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), 'crm-nav-badge-'));
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let port = '';
  for (let i = 0; i < 300 && !port; i += 1) { try { port = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await pause(100); } }
  // A loaded machine can write the port a moment before Chrome answers on it, or not within 8 seconds at all.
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
    window.fetch = (url, init) => { const at = new URL(url, location.href); return at.pathname.startsWith('/v1/') ? real(location.origin + at.pathname + at.search, init) : at.origin === location.origin ? real(url, init) : Promise.resolve(new Response('{}')); }; })()` });
});
after(async () => {
  if (skip) return;
  ws?.close();
  chrome.kill('SIGKILL');
  await new Promise(resolve => chrome.on('exit', resolve));
  server.close();
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* left for the system */ }
});

test('on a computer the Members icon is clear and the new leads count is on the right of Leads only', { skip }, async () => {
  for (const side of ['none', 'lvlup'] as const) {
    await open(side, 1360, 900, '#members');
    const seen = await look();
    assert.equal(seen.layout, 'desktop', side);
    assert.ok(seen.members.icon.width >= 16, side + ': the Members icon is drawn');
    // Leads has its own row right under Members. The same number on both rows read as a count of members.
    assert.equal(seen.members.badge, null, side + ': Members does not repeat the leads count');
    assert.equal(seen.leads.badgeParent.includes('nav-ico'), false, side);
    // Leads is an indented row with no icon of its own on a computer.
    assert.ok(seen.leads.badge.left > seen.members.icon.right + 40, side + ': the count is on the right of the Leads row');
    assert.ok(seen.inbox.icon.width >= 16, side + ': the Messages icon is drawn');
    assert.equal(seen.inbox.badgeParent.includes('nav-ico'), false, side);
    assert.ok(Math.abs(seen.inbox.badge.right - seen.leads.badge.right) <= 2, side + ': the Messages count lines up with Leads');
  }
});

test('on an expanded iPad the Members, Leads, and Messages icons stay clear of the count', { skip }, async () => {
  await open('none', 1100, 800, '#members');
  const seen = await look();
  assert.equal(seen.layout, 'ipad-land');
  assert.ok(seen.members.icon.width >= 16);
  assert.equal(seen.members.badge, null);
  for (const row of [seen.leads, seen.inbox]) {
    assert.ok(row.icon.width >= 16);
    assert.equal(row.badgeParent.includes('nav-ico'), false);
    assert.ok(row.badge.left > row.icon.right + 20);
  }
  assert.ok(Math.abs(seen.inbox.badge.right - seen.leads.badge.right) <= 2);
});

test('on the narrow iPad strip the count is on the Leads icon, and on a phone on the Members icon', { skip }, async () => {
  await open('none', 820, 1180, '#members');
  const strip = await look();
  assert.equal(strip.layout, 'ipad-port');
  assert.ok(strip.members.icon.width >= 16, 'the Members icon is drawn');
  assert.equal(strip.members.badge, null);
  assert.ok(strip.leads.badgeParent.includes('nav-ico'), 'the compact count stays on the icon');
  assert.ok(strip.leads.icon.width > 0 && strip.leads.badge.width > 0, 'both the icon and the count are drawn');
  // The phone bar has no Leads button, so Members keeps the count there.
  await open('none', 390, 844, '#members');
  const phone = await look();
  assert.equal(phone.layout, 'phone');
  assert.ok(phone.members.badgeParent.includes('nav-ico'));
  assert.ok(phone.members.icon.width >= 16 && phone.members.badge.width > 0);
});

test('on the Go Ninja side the Messages icon stays clear and the count sits on the right', { skip }, async () => {
  await open('goninja', 1360, 900, '#today');
  const seen = await look();
  assert.equal(seen.side, 'goninja');
  assert.ok(seen.inbox.icon.width >= 16);
  assert.equal(seen.inbox.badgeParent.includes('nav-ico'), false);
  assert.ok(seen.inbox.badge.left > seen.inbox.icon.right + 40);
  await open('goninja', 390, 844, '#today');
  const phone = await look();
  assert.equal(phone.layout, 'phone');
  assert.ok(phone.inbox.icon.width >= 16);
  assert.ok(phone.inbox.badgeParent.includes('nav-ico'));
});
