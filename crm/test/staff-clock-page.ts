/** Opens the staff schedule pages or the clock in a real Chrome, with the made-up clock of staff-clock-sample.ts and the
 * pretend Firebase. The browser can reach only this machine. Used by the browser test and for the pictures. */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { full } from './live-desk-fixtures.ts';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const CHROME = existsSync(MAC) ? MAC : spawnSync('google-chrome', ['--version']).status === 0 ? 'google-chrome' : '';
const ROOT = new URL('../', import.meta.url);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Tree = Record<string, any>;

export async function browser() {
  let me: Tree = {};
  let sides: Tree | undefined;
  let seen: Tree = {};
  let flag = true;
  let answers: Tree = {};
  const errors: string[] = [];
  const outside: string[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url || '/', 'http://x').pathname;
    if (path.startsWith('/v1/')) {
      const reply = full(path);
      let body = reply.body as Tree;
      if (path === '/v1/me') body = { ...body, ...me };
      if (path === '/v1/staff/me') body = { ...body, email: me.email, ...(sides ? { sides } : {}), ...seen };
      if (path === '/v1/crm-flags') body = { flags: { ...body.flags, staff_schedule: flag } };
      if (path === '/v1/me/prefs') body = { home_school: '' };
      if (answers[path]) body = answers[path];
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    const file = new URL(path.startsWith('/crm/') ? '.' + path.slice(4) : '..' + path, ROOT);
    const type = ({ html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' } as Tree)[path.split('.').pop() || ''];
    if (!type || !existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': type });
    res.end(readFileSync(file));
  });
  const listen = (port: number) => new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  await listen(0);
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const dir = mkdtempSync(join(tmpdir(), 'crm-clock-'));
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + dir, 'about:blank'], { stdio: 'ignore' });
  let port = '';
  for (let i = 0; i < 400 && !port; i += 1) { try { port = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await pause(100); } }
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as any[];
  const ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve));
  const waiting = new Map<number, (message: any) => void>();
  let last = 0;
  const send = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => { waiting.set(last += 1, message => (message.error ? reject(new Error(method + ': ' + message.error.message)) : resolve(message.result))); ws.send(JSON.stringify({ id: last, method, params })); });
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: true });
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    if (message.method === 'Network.requestWillBeSent' && !/^(http:\/\/127\.0\.0\.1|data:|blob:|about:)/.test(message.params.request.url)) outside.push(message.params.request.url);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  for (const domain of ['Page', 'Runtime', 'Network']) await send(domain + '.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Browser.grantPermissions', { origin, permissions: ['geolocation'] });
  let script = '';

  async function run(expression: string): Promise<any> {
    const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    return out.result.value;
  }
  async function until(expression: string) {
    for (let i = 0; i < 240; i += 1) { if (await run(expression).catch(() => false)) return; await pause(50); }
    throw new Error('waited for ' + expression + '\n' + await run(`document.getElementById('app').innerText.slice(0, 2500)`) + '\n' + errors.join('\n'));
  }
  const api = {
    origin, errors, outside, run, until, send, pause,
    /** The web server itself goes away, as it does for a device without internet, and comes back. */
    async stop() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
    start: () => listen(Number(new URL(origin).port)),
    /** `who` is { role, platformRole, email, rec, staffMe }. rec is the login's own record in Firebase, staffMe is added to /v1/staff/me. */
    async open(what: { path?: string; hash?: string; tree: Tree; who?: Tree; width: number; height?: number; touch?: boolean; at?: number; on?: boolean; side?: Tree; keep?: boolean; down?: boolean; noScripts?: boolean; offset?: number; answers?: Tree }) {
      const { platformRole = 'owner', role = platformRole === 'owner' ? 'admin' : 'staff', email = 'kim@example.test', rec = null, more = {}, staffMe = {} } = what.who || {};
      me = { role, platformRole, email, name: 'Kim Sample', firstName: 'Kim', locationIds: platformRole === 'owner' ? [] : ['waunakee'], ...more };
      sides = what.side;
      seen = staffMe;
      flag = what.on !== false;
      answers = what.answers || {};
      await send('Emulation.setDeviceMetricsOverride', { width: what.width, height: what.height || 1000, deviceScaleFactor: what.width < 600 ? 2 : 1, mobile: !!what.touch });
      await send('Emulation.setTouchEmulationEnabled', { enabled: !!what.touch, maxTouchPoints: what.touch ? 1 : undefined });
      // What the device kept from the test before is not of this one.
      if (!what.keep) await run('localStorage.clear()').catch(() => {});
      await send('Page.navigate', { url: 'about:blank' });
      await until("location.href === 'about:blank'");
      if (script) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script });
      const clock = path(what) === '/crm/clock.html';
      ({ identifier: script } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === ${JSON.stringify(origin)}) { (() => {
        const Real = Date; window.later = ${(what.at || Date.now()) - Date.now()};
        window.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + window.later); } static now() { return Real.now() + window.later; } };
        ${what.keep ? '' : `if (!sessionStorage.getItem('sft-test')) { localStorage.clear(); }`} sessionStorage.setItem('sft-test', '1');
        ${clock ? '' : `sessionStorage.setItem('lvlupCrmFirebaseIdToken', 'aaa.bbb.ccc'); sessionStorage.setItem('lvlupCrmMode', 'live');`}
        const real = window.fetch.bind(window); window.sent = [];
        window.fetch = (url, init) => { const at = new URL(url, location.href); if (at.pathname.startsWith('/v1/')) return real(location.origin + at.pathname + at.search, init); if (at.origin === location.origin) return real(url, init); window.sent.push([at.href, init && init.body]); return Promise.resolve(new Response('{"ok":true,"dmSent":2}')); };
        const saved = ${what.keep ? `JSON.parse(localStorage.getItem('pretend-tree') || 'null')` : 'null'};
        window.__clock = { online: ${what.down !== true}, offset: ${what.offset || 0}, user: ${clock ? 'null' : `{ email: ${JSON.stringify(email)}, getIdToken: () => Promise.resolve('aaa.bbb.ccc') }`}, tree: saved || ${JSON.stringify({ ceo: { timeclock: what.tree }, staff: rec ? { [email.replace(/\./g, ',')]: rec } : {}, config: { reportProxyUrl: 'https://slack.example.test', webhookSecret: 'made-up' } })} };
      })(); ${what.noScripts ? '' : readFileSync(new URL('./staff-clock-firebase.js', import.meta.url), 'utf8')} }` }));
      await send('Page.navigate', { url: origin + path(what) + (what.hash || '') });
      await until(`document.readyState === 'complete' && !!document.getElementById('app').textContent`);
    },
    tree: () => run('JSON.parse(JSON.stringify(window.__clock.tree.ceo.timeclock))') as Promise<Tree>,
    /** Where to click, or null if that node is not on the page. A redraw can replace the node between two looks. */
    async spot(find: string) {
      return run(`(() => { const one = ${find}; if (!one) return null; one.scrollIntoView({ block: 'center', inline: 'center' }); const box = one.getBoundingClientRect(); return [box.x + box.width / 2, box.y + box.height / 2]; })()`) as Promise<[number, number] | null>;
    },
    /** Click the node `find` returns. Look again until it is there, and look once more right before the click. */
    async clickFind(find: string, missing: () => Promise<string>) {
      for (let i = 0; i < 240; i += 1) {
        if (await api.spot(find)) {
          const at = await api.spot(find);
          if (at) { await api.pressAt(at[0], at[1]); return; }
        }
        await pause(50);
      }
      throw new Error(await missing());
    },
    async tap(selector: string, by = 0) {
      await api.clickFind(`document.querySelectorAll(${JSON.stringify(selector)})[${by}]`, async () => 'nothing to press: ' + selector);
    },
    async pressAt(x: number, y: number) { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); await pause(40); },
    /** The button with these words. */
    async press(words: string, inside = '') {
      const find = `[...document.querySelectorAll(${JSON.stringify((inside ? inside + ' ' : '') + 'button')})].filter(one => one.offsetParent && one.textContent.trim() === ${JSON.stringify(words)})[0]`;
      await api.clickFind(find, async () => 'no button: ' + words + '\n' + await run(`document.getElementById('app').innerText.slice(0, 1500)`));
    },
    /** Sets a box as a person would leave it: the value, then input and change. */
    async fill(selector: string, value: string) { await run(`(() => { const one = document.querySelector(${JSON.stringify(selector)}); one.focus(); one.value = ${JSON.stringify(value)}; one.dispatchEvent(new Event('input', { bubbles: true })); one.dispatchEvent(new Event('change', { bubbles: true })); })()`); await pause(20); },
    text: (selector = '#app') => run(`(document.querySelector(${JSON.stringify(selector)}) || {}).innerText || ''`) as Promise<string>,
    async shot(file: string, whole = true) {
      const [width, height, tall] = await run('[innerWidth, innerHeight, document.documentElement.scrollHeight]');
      const size = (to: number) => send('Emulation.setDeviceMetricsOverride', { width, height: to, deviceScaleFactor: width < 600 ? 2 : 1, mobile: width < 600 });
      if (whole) { await size(tall); await pause(250); }
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      if (whole) await size(height);
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
    async close() {
      ws.close();
      const gone = new Promise(resolve => chrome.on('exit', resolve));
      chrome.kill('SIGKILL');
      await gone;
      server.closeAllConnections();
      server.close();
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* left for the system */ }
    },
  };
  function path(what: Tree) { return what.path || '/crm/index.html'; }
  return api;
}
