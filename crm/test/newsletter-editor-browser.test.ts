/** In a real browser: the new tools of the newsletter editor. A corner is dragged with a mouse and with a finger,
 * a banner goes to the top, words get bold, a link, a font and a list, and emoji stay whole. What the page saves
 * goes through the real cleaner and the real email builder, so the size, the font and the list are checked as sent.
 * Runs wherever Chrome is. Everything is invented, and the browser can reach only this machine. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { deliveredParts } from '../src/newsletter-render.ts';
import { NEWSLETTER_FONTS, sanitizeNewsletterHtml } from '../src/newsletter-sanitize.ts';
import { samplePng } from '../src/photo-bytes.ts';
import { OLD_DRAFTS } from './fixtures/newsletter-old-drafts.ts';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME = existsSync(MAC) ? MAC : spawnSync('google-chrome', ['--version']).status === 0 ? 'google-chrome' : '';
const skip = CHROME ? false : 'Chrome is not on this machine';
const ROOT = new URL('../', import.meta.url);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const DRAFT = '00000000-0000-4000-8000-0000000000d1';
const PICTURE = '00000000-0000-4000-8000-0000000000e';
const PERSON = { first: 'Riley', last: 'Sample', familyLast: 'Sample', name: 'Riley Sample' };

let rich = true;
let uploads = 0;
let saves: any[] = [];
/** What a bot asked about the newsletter, as the server tells an owner, and what the owner answered. */
let ask: Record<string, unknown> | null = null;
let answers: { path: string; body: any }[] = [];
let draft = { id: DRAFT, brand: 'lvlup', subject: 'Spring news', html: '<p>Hello {first}, welcome back to class.</p>', preheader: '', status: 'draft', audience: { locationIds: ['verona'], includeMembers: true } };
const PNG = Buffer.from(samplePng({ width: 800, height: 400 }));

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/ui/newsletter-studio.css">
<style>body{margin:0;padding:12px;font-family:sans-serif}</style></head><body><div id="app"></div>
<script src="/ui/email-pictures.js"></script><script src="/ui/newsletter-studio.js"></script>
<script>
  var ctx = { live: true, schools: [{ id: 'verona' }], toast: function () {},
    render: function () { document.getElementById('app').innerHTML = CrmNewsletterStudio.html(ctx); CrmNewsletterStudio.bind(ctx); },
    api: function (path, opts) { opts = opts || {};
      return fetch(path, { method: opts.method || 'GET', headers: { 'content-type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined })
        .then(function (res) { return res.json().then(function (body) { return { ok: res.ok, status: res.status, body: body }; }); }); } };
  document.addEventListener('click', function (event) { var el = event.target.closest('[data-nl]'); if (el) CrmNewsletterStudio.handle(ctx, el); });
  CrmNewsletterStudio.pull(ctx).then(function () { window.ready = true; });
</script></body></html>`;

let chrome: ReturnType<typeof spawn>, dir = '', origin = '', ws: WebSocket, last = 0;
const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://x').pathname;
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  const json = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return; }
  if (path === '/v1/newsletters/status') return json({ on: true, rich });
  if (path === '/v1/newsletters' && req.method === 'GET') return json({ drafts: [draft] });
  if (path === '/v1/newsletters/templates') return json({ starters: [], templates: [] });
  if (path === '/v1/newsletters/history') return json({ sends: [] });
  if (path === '/v1/newsletters/audience/options') return json({ schools: [{ id: 'verona', name: 'Verona' }], programs: [], ranks: [], groups: [], presets: [], leadStatuses: [] });
  if (path === '/v1/newsletters/images' && req.method === 'PUT') { uploads += 1; const id = PICTURE + uploads; return json({ id, url: '/v1/newsletters/images/' + id, width: 800, height: 400 }); }
  if (path.startsWith('/v1/newsletters/images/')) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return; }
  if (path === '/v1/newsletters/' + DRAFT && req.method === 'PATCH') {
    const body = JSON.parse(Buffer.concat(parts).toString());
    saves.push(body);
    // The real cleaner: what comes back is what the database would hold.
    draft = { ...draft, subject: body.subject, html: sanitizeNewsletterHtml(body.html), preheader: body.preheader ?? draft.preheader };
    return json({ draft, saved: true });
  }
  if (path === `/v1/newsletters/${DRAFT}/bot-send`) return json({ request: ask });
  if (path.startsWith(`/v1/newsletters/${DRAFT}/bot-send/`) && req.method === 'POST') {
    answers.push({ path, body: JSON.parse(Buffer.concat(parts).toString()) });
    ask = null;
    return json(path.endsWith('/approve') ? { approved: true, queued: true, recipientCount: 42, remaining: 0 } : { declined: true, sent: false });
  }
  if (path.startsWith('/v1/')) return json({ draft });
  const file = new URL('.' + path, ROOT);
  const type = ({ js: 'text/javascript', css: 'text/css' } as Record<string, string>)[path.split('.').pop() || ''];
  if (!type || !existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': type });
  res.end(readFileSync(file));
});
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
/** The page with one newsletter open. iPad, lying on its side. */
async function open(html: string, on = true, more: Record<string, unknown> = {}, screen = { width: 1180, height: 820, mobile: false }) {
  rich = on;
  saves = [];
  draft = { ...draft, html, subject: 'Spring news', preheader: '', botPrepared: false, ...more } as typeof draft;
  await send('Emulation.setDeviceMetricsOverride', { width: screen.width, height: screen.height, deviceScaleFactor: 1, mobile: screen.mobile });
  await send('Page.navigate', { url: 'about:blank' });
  await until("location.href === 'about:blank'");
  await send('Page.navigate', { url: origin + '/harness.html' });
  await until(`window.ready === true && !!document.getElementById('nl-editor')`);
}
/** The save the page makes a moment after a change, as the cleaner kept it. */
async function saved(): Promise<string> {
  const seen = saves.length;
  for (let i = 0; i < 100 && saves.length === seen; i += 1) await pause(50);
  await pause(150);
  return draft.html;
}
const box = (selector: string) => run(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
const mouse = (type: string, x: number, y: number, held = 0) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !held ? 'none' : 'left', buttons: held, clickCount: type === 'mouseMoved' ? 0 : 1 });
async function clickAt(selector: string) {
  await run(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
  const at = await box(selector);
  await mouse('mousePressed', at.x, at.y, 1);
  await mouse('mouseReleased', at.x, at.y);
}
/** Presses a corner and drags it, with a mouse or with a finger. */
async function drag(corner: string, dx: number, dy: number, finger = false) {
  // A person scrolls until the picture is on the screen. The drag itself must not need the page to move.
  await run(`document.querySelector('#nl-editor img').scrollIntoView({ block: 'center' })`);
  const at = await box('.nl-handle.' + corner);
  if (finger) {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
    for (let i = 1; i <= 4; i += 1) await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x + dx * i / 4, y: at.y + dy * i / 4 }] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return;
  }
  await mouse('mousePressed', at.x, at.y, 1);
  for (let i = 1; i <= 4; i += 1) await mouse('mouseMoved', at.x + dx * i / 4, at.y + dy * i / 4, 1);
  await mouse('mouseReleased', at.x + dx, at.y + dy);
}
/** Chooses a file in the page, the way the file chooser hands one over. */
const choose = () => run(`(async () => { const c = document.createElement('canvas'); c.width = 800; c.height = 400; c.getContext('2d').fillRect(0, 0, 800, 400);
  const d = new DataTransfer(); d.items.add(new File([await new Promise(done => c.toBlob(done, 'image/jpeg'))], 'banner.jpeg', { type: 'image/jpeg' }));
  const input = document.getElementById('nl-file'); input.files = d.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
/** Marks the given words in the newsletter, as a person does with a finger or a mouse. */
const markWords = (words: string) => run(`(() => { const editor = document.getElementById('nl-editor'); const walk = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) { const at = node.data.indexOf(${JSON.stringify(words)}); if (at < 0) continue;
    const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + ${JSON.stringify(words)}.length);
    editor.focus(); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; } return false; })()`);
const cursorAfter = (words: string) => run(`(() => { const editor = document.getElementById('nl-editor'); const walk = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) { const at = node.data.indexOf(${JSON.stringify(words)}); if (at < 0) continue;
    const range = document.createRange(); range.setStart(node, at + ${JSON.stringify(words)}.length); range.collapse(true);
    editor.focus(); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; } return false; })()`);
const press = (selector: string) => clickAt(selector);
const type = (text: string) => send('Input.insertText', { text });
const MOD = process.platform === 'darwin' ? 4 : 2;
async function shortcut(key: string) {
  const params = { key, code: 'Key' + key.toUpperCase(), windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), modifiers: MOD };
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
}
const sent = (html: string) => deliveredParts({ brand: 'lvlup', html, person: PERSON, locationId: 'verona', unsubscribeUrl: 'https://crm.example.test/v1/unsubscribe?t=sample' })!;
const picture = (html: string) => /<img\b[^>]*>/.exec(html)?.[0] || '';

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

test('with the switch off the editor has none of the new tools', { skip }, async () => {
  await open('<p>Hello {first}.</p>', false);
  for (const id of ['nl-resize', 'nl-font', 'nl-preheader', 'nl-img-width', 'nl-emoji-row', 'nl-editor-wrap']) assert.equal(await run(`!!document.getElementById('${id}')`), false, id);
  assert.equal(await run(`[...document.querySelectorAll('.nl-toolbar')][0].innerText.replace(/\\s+/g, ' ')`), 'Undo Redo H1 H2 B I List Left Center Right Link Button {first} Image HTML');
  assert.equal(await run(`document.querySelector('.nl-studio').className`), 'nl-studio');
});

test('a corner dragged with a mouse makes the picture smaller and bigger, keeps its shape, and stops at the email column', { skip }, async () => {
  await open('<p>Hello {first}.</p>');
  await cursorAfter('Hello {first}.');
  await press('[data-nl="pick-image"]');
  await choose();
  await until(`document.querySelector('#nl-editor img') && document.querySelector('#nl-editor img').naturalWidth > 0`);
  assert.equal(await run(`document.getElementById('nl-resize').hidden`), true, 'no frame until a picture is chosen');
  await clickAt('#nl-editor img');
  await until(`!document.getElementById('nl-resize').hidden`);
  assert.equal(await run(`document.querySelectorAll('.nl-handle').length`), 4);
  const start = await box('#nl-editor img');
  assert.equal(start.w, 480);
  assert.equal(start.h, 240, 'the picture is 800 by 400, so twice as wide as high');
  const frame = await box('#nl-resize');
  assert.deepEqual([frame.x, frame.y, frame.w, frame.h], [start.x, start.y, start.w, start.h], 'the frame lies on the picture');

  // The picture is centered, so it shrinks on both sides: the corner stays under the mouse.
  await drag('se', -60, -30);
  let now = await box('#nl-editor img');
  assert.equal(now.w, 360);
  assert.equal(now.h, 180, 'the shape is kept');
  assert.equal(await run(`document.querySelector('#nl-editor img').getAttribute('width')`), '360');
  assert.equal(await run(`document.getElementById('nl-size').textContent`), '360 pixels wide');
  assert.equal(await run(`document.getElementById('nl-img-width').value`), '360');

  // Up and left from the top left corner makes it bigger. Far too far stops at 600.
  await drag('nw', -400, -200);
  now = await box('#nl-editor img');
  assert.equal(now.w, 600, 'never wider than the email column');
  assert.equal(now.h, 300);
  // Dragged only down from a bottom corner still follows the finger.
  await drag('sw', 0, -50);
  assert.equal((await box('#nl-editor img')).w, 400);
  // Far too small stops at 40.
  await drag('ne', -900, 0);
  assert.equal((await box('#nl-editor img')).w, 40);
  await drag('ne', 100, 0);
  assert.equal((await box('#nl-editor img')).w, 240);

  const html = await saved();
  assert.match(picture(html), /width="240"/);
  assert.match(picture(html), /style="display:block;width:240px;max-width:100%;height:auto;margin-left:auto;margin-right:auto"/);
  assert.doesNotMatch(picture(html), /height="/, 'no fixed height, so the shape cannot break');
  // The email as sent: Outlook reads the attribute, Gmail and Apple Mail read the style, a phone shrinks it.
  const mail = sent(html).html;
  assert.match(mail, /<div align="center" style="text-align:center"><img src="cid:nl-[0-9a-f]+" alt="" width="240" data-nl-image="[0-9a-f-]+" style="display:block;width:240px;max-width:100%;height:auto;margin-left:auto;margin-right:auto"><\/div>/);
});

test('a corner dragged with a finger works the same, and the page does not scroll under it', { skip }, async () => {
  await open('<p>Hello {first}.</p>');
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  try {
    await cursorAfter('Hello {first}.');
    await run(`document.querySelector('[data-nl="pick-image"]').click()`);
    await choose();
    await until(`document.querySelector('#nl-editor img') && document.querySelector('#nl-editor img').naturalWidth > 0`);
    await run(`document.querySelector('#nl-editor img').click()`);
    await until(`!document.getElementById('nl-resize').hidden`);
    assert.equal(await run(`getComputedStyle(document.querySelector('.nl-handle.se')).touchAction`), 'none');
    const corner = await box('.nl-handle.se');
    assert.ok(corner.w >= 44 && corner.h >= 44, 'a corner is big enough for a finger');
    await run(`document.querySelector('#nl-editor img').scrollIntoView({ block: 'center' })`);
    const scrolled = await run('scrollY');
    await drag('se', -40, -20, true);
    assert.equal((await box('#nl-editor img')).w, 400);
    assert.equal((await box('#nl-editor img')).h, 200);
    assert.equal(await run('scrollY'), scrolled);
    assert.match(picture(await saved()), /width="400" data-nl-image="[0-9a-f-]+" style="display:block;width:400px;max-width:100%;height:auto;/);
  } finally {
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
});

test('the width box does the same from the keyboard, and never passes the email column', { skip }, async () => {
  await open('<p>Hello {first}.</p>');
  await cursorAfter('Hello {first}.');
  await press('[data-nl="pick-image"]');
  await choose();
  await until(`document.querySelector('#nl-editor img') && document.querySelector('#nl-editor img').naturalWidth > 0`);
  // Marked with the keyboard, not pressed: the picture is chosen and the width box is there.
  await run(`(() => { const img = document.querySelector('#nl-editor img'); const range = document.createRange(); range.selectNode(img); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); })()`);
  await until(`document.getElementById('nl-image-bar').classList.contains('on') && document.getElementById('nl-img-width').value === '480'`);
  assert.equal(await run(`(() => { const b = document.getElementById('nl-img-width'); return [b.type, b.min, b.max, b.closest('label').innerText.trim()].join('|'); })()`), 'number|40|600|Width in pixels');
  const set = (value: string) => run(`(() => { const b = document.getElementById('nl-img-width'); b.focus(); b.value = '${value}'; b.dispatchEvent(new Event('change', { bubbles: true })); b.blur(); })()`);
  await set('300');
  assert.equal((await box('#nl-editor img')).w, 300);
  assert.equal((await box('#nl-editor img')).h, 150);
  await set('5000');
  assert.equal((await box('#nl-editor img')).w, 600);
  assert.equal(await run(`document.getElementById('nl-img-width').value`), '600');
  await set('3');
  assert.equal(await run(`document.querySelector('#nl-editor img').getAttribute('width')`), '40');
  assert.match(picture(await saved()), /width="40"/);
});

test('Banner is one press: the picture goes to the top, as wide as the email, and asks for its words', { skip }, async () => {
  await open('<h1>Spring news</h1><p>Hello {first}.</p>');
  await cursorAfter('Hello {first}.');
  await press('[data-nl="banner"]');
  await choose();
  await until(`document.querySelector('#nl-editor > div:first-child img') && document.querySelector('#nl-editor img').naturalWidth > 0`);
  assert.equal(await run(`document.getElementById('nl-editor').firstElementChild.tagName + ' ' + document.getElementById('nl-editor').children[1].tagName`), 'DIV H1', 'above everything, wherever the cursor was');
  // The question is asked under the editor at once, with the cursor in it. The page was not drawn again.
  await until(`document.activeElement && document.activeElement.id === 'nl-dialog-value'`);
  assert.equal(await run(`document.querySelector('#nl-dialog label').firstChild.textContent`), 'Say what the banner shows, for people who cannot see pictures');
  await type('Students bowing in at a belt test');
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await until(`!document.getElementById('nl-dialog')`);
  assert.equal(await run(`document.querySelector('#nl-editor img').alt`), 'Students bowing in at a belt test');
  const wide = await box('#nl-editor img');
  const column = await run(`(() => { const e = document.getElementById('nl-editor'), s = getComputedStyle(e); return e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight); })()`);
  assert.equal(wide.w, Math.min(600, column), 'as wide as the email column, or the editor when that is narrower');
  assert.equal(await run(`document.getElementById('nl-size').textContent`), 'Full width');
  const html = await saved();
  assert.ok(html.startsWith('<div align="center" style="text-align:center"><img src="/v1/newsletters/images/'), html.slice(0, 120));
  assert.match(picture(html), /alt="Students bowing in at a belt test" width="600" data-nl-image="[0-9a-f-]+" style="display:block;width:100%;max-width:600px;height:auto;margin-left:auto;margin-right:auto">$/);
  assert.match(html, /<\/div><h1>Spring news<\/h1><p>Hello \{first\}\.<\/p>$/, 'the words under it are as they were');

  // A second banner takes the place of the first.
  const next = uploads + 1;
  await press('[data-nl="banner"]');
  await choose();
  await until(`document.querySelectorAll('#nl-editor img').length === 1 && document.querySelector('#nl-editor img').getAttribute('data-nl-image').endsWith('${next}')`);
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal((await saved()).match(/<img /g)?.length, 1);
});

test('bold, italic and underline from the keyboard and the buttons, and a link on the marked words', { skip }, async () => {
  await open('<p>The belt test is on Friday at the school.</p>');
  await markWords('belt test');
  await shortcut('b');
  await markWords('Friday');
  await shortcut('i');
  await markWords('school');
  await shortcut('u');
  assert.equal(await run(`document.getElementById('nl-editor').innerHTML`), '<p>The <b>belt test</b> is on <i>Friday</i> at the <u>school</u>.</p>');
  // The buttons do the same, and take it away again.
  await markWords('The');
  await press('[data-nl="cmd"][data-cmd="underline"]');
  assert.match(await run(`document.getElementById('nl-editor').innerHTML`), /^<p><u>The<\/u> <b>/);
  await press('[data-nl="cmd"][data-cmd="underline"]');
  assert.match(await run(`document.getElementById('nl-editor').innerHTML`), /^<p>The <b>/);
  await markWords('Friday');
  await press('[data-nl="cmd"][data-cmd="bold"]');
  assert.match(await run(`document.getElementById('nl-editor').innerHTML`), /<i><b>Friday<\/b><\/i>|<b><i>Friday<\/i><\/b>/);

  // The link box takes the cursor. The marked words are still the ones that become the link.
  await markWords('belt test');
  await press('[data-nl="link"]');
  await until(`document.activeElement && document.activeElement.id === 'nl-dialog-value'`);
  await run(`document.getElementById('nl-dialog-value').value = ''`);
  await type('https://lvlupma.com/events');
  await press('[data-nl="dialog-ok"]');
  await until(`!document.getElementById('nl-dialog')`);
  const html = await saved();
  assert.match(html, /<b><a href="https:\/\/lvlupma\.com\/events">belt test<\/a><\/b>|<a href="https:\/\/lvlupma\.com\/events"><b>belt test<\/b><\/a>/);
  assert.match(html, /<u>school<\/u>/);
  // Command and K asks for a link too.
  await markWords('school');
  await shortcut('k');
  await until(`document.activeElement && document.activeElement.id === 'nl-dialog-value'`);
  assert.equal(await run(`document.getElementById('nl-dialog-value').value`), 'https://');
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(`!document.getElementById('nl-dialog')`);
  const mail = sent(html);
  assert.match(mail.html, /<u>school<\/u>/);
  assert.match(mail.text, /The belt test is on Friday at the school\./);
});

test('a font for the marked words, and for the whole paragraph when nothing is marked', { skip }, async () => {
  await open('<h1>Spring news</h1><p>Hello {first}, welcome back.</p><p>See you on the mats.</p>');
  assert.deepEqual(await run(`[...document.getElementById('nl-font').options].map(o => o.value + '=' + o.text)`),
    ['=Default font', 'system=System', 'arial=Arial', 'georgia=Georgia', 'times=Times', 'trebuchet=Trebuchet', 'verdana=Verdana', 'mono=Monospace']);
  assert.deepEqual(await run(`CrmNewsletterStudio.tools.FONT_STACKS`), { ...NEWSLETTER_FONTS }, 'the page and the cleaner know the same fonts');
  const pick = (key: string) => run(`(() => { const list = document.getElementById('nl-font'); list.value = '${key}'; list.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await markWords('welcome back');
  await pick('georgia');
  await cursorAfter('Spring news');
  await pick('trebuchet');
  await cursorAfter('See you on the mats.');
  await pick('mono');
  let html = await saved();
  assert.equal(html, '<h1 style="font-family:Trebuchet MS, Lucida Grande, Tahoma, sans-serif">Spring news</h1>' +
    '<p>Hello {first}, <span style="font-family:Georgia, Times New Roman, Times, serif">welcome back</span>.</p>' +
    '<p style="font-family:Courier New, Courier, monospace">See you on the mats.</p>');
  assert.match(sent(html).html, /<span style="font-family:Georgia, Times New Roman, Times, serif">welcome back<\/span>/);
  // The list shows the font of the place the cursor is in.
  await cursorAfter('welcome');
  await until(`document.getElementById('nl-font').value === 'georgia'`);
  await cursorAfter('Hello');
  await until(`document.getElementById('nl-font').value === ''`);
  // Default font takes it away again.
  await cursorAfter('See you on the mats.');
  await pick('');
  await markWords('welcome back');
  await pick('');
  html = await saved();
  assert.equal(html, '<h1 style="font-family:Trebuchet MS, Lucida Grande, Tahoma, sans-serif">Spring news</h1><p>Hello {first}, welcome back.</p><p>See you on the mats.</p>');
});

test('a bullet list and a numbered list, with spacing a mail program draws well', { skip }, async () => {
  await open('<p>Bring these.</p><p>Uniform</p><p>Then do this.</p><p>Sign in</p>');
  await cursorAfter('Uniform');
  await press('[data-nl="cmd"][data-cmd="insertUnorderedList"]');
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await type('Water bottle');
  await cursorAfter('Sign in');
  await press('[data-nl="cmd"][data-cmd="insertOrderedList"]');
  const html = await saved();
  assert.match(html, /<ul style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Uniform<\/li><li style="margin:0 0 6px 0">Water bottle<\/li><\/ul>/);
  assert.match(html, /<ol style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Sign in<\/li><\/ol>/);
  const mail = sent(html);
  assert.match(mail.html, /<ol style="margin:0 0 16px 24px;padding:0"><li style="margin:0 0 6px 0">Sign in<\/li><\/ol>/);
  assert.match(mail.text, /Uniform\nWater bottle/);
});

test('emoji from the row and from the keyboard stay whole, in the words and in the subject', { skip }, async () => {
  await open('<p>Hello {first}.</p>');
  assert.equal(await run(`getComputedStyle(document.getElementById('nl-emoji-row')).display`), 'none');
  await cursorAfter('Hello {first}.');
  await press('[data-nl="emoji-toggle"]');
  assert.equal(await run(`getComputedStyle(document.getElementById('nl-emoji-row')).display`), 'flex');
  const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  const FLAG = '\u{1F1FA}\u{1F1F8}';
  const WAVE = '\u{1F44B}\u{1F3FD}';
  await press(`[data-nl="emoji"][data-e="${FAMILY}"]`);
  await press(`[data-nl="emoji"][data-e="${FLAG}"]`);
  // From the phone's own keyboard, or pasted: a hand with a skin tone, and a heart made of two marks.
  await type(' ' + WAVE + ' \u2764\uFE0F');
  await run(`(() => { const s = document.getElementById('nl-subject'); s.value = 'Party time \u{1F389} ${FAMILY}'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const html = await saved();
  assert.equal(html, `<p>Hello {first}.${FAMILY}${FLAG} ${WAVE} \u2764\uFE0F</p>`);
  assert.equal(draft.subject, `Party time \u{1F389} ${FAMILY}`);
  const mail = sent(html);
  assert.ok(mail.html.includes(`Hello Riley.${FAMILY}${FLAG} ${WAVE} \u2764\uFE0F`));
  assert.ok(mail.text.includes(`Hello Riley.${FAMILY}${FLAG} ${WAVE} \u2764\uFE0F`));
});

test('the preview line is saved with the newsletter', { skip }, async () => {
  await open('<p>Hello {first}.</p>');
  await run(`(() => { const s = document.getElementById('nl-preheader'); s.value = 'Belt test dates inside \u{1F94B}'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await saved();
  assert.equal(saves.at(-1).preheader, 'Belt test dates inside \u{1F94B}');
});

test('on a phone the tools fit the screen, and a corner still drags with a finger', { skip }, async () => {
  await open('<p>Hello {first}.</p>', true, {}, { width: 390, height: 844, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  try {
    assert.ok(await run(`document.documentElement.scrollWidth <= window.innerWidth`), 'the page does not scroll sideways');
    // Every tool is on the screen and big enough for a thumb.
    const tools = await run(`[...document.querySelectorAll('.nl-toolbar button, .nl-toolbar select')].map(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height, shown: r.width > 0 }; })`);
    for (const tool of tools.filter((row: { shown: boolean }) => row.shown)) {
      assert.ok(tool.left >= 0 && tool.right <= 390, JSON.stringify(tool));
      assert.ok(tool.height >= 44, JSON.stringify(tool));
    }
    await cursorAfter('Hello {first}.');
    await run(`document.querySelector('[data-nl="pick-image"]').click()`);
    await choose();
    await until(`document.querySelector('#nl-editor img') && document.querySelector('#nl-editor img').naturalWidth > 0`);
    const editor = await box('#nl-editor');
    const shown = await box('#nl-editor img');
    assert.ok(shown.w <= editor.w, 'the picture is shrunk to the screen, as a phone shrinks it in the email');
    assert.equal(Math.round(shown.w / shown.h * 100), 200, 'and keeps its shape');
    assert.match(picture(await saved()), /width="480" [^>]*style="display:block;width:480px;max-width:100%;height:auto;/, 'what is saved is still 480 wide');
    await run(`document.querySelector('#nl-editor img').click()`);
    await until(`!document.getElementById('nl-resize').hidden`);
    await drag('se', -60, -30, true);
    const html = await saved();
    const width = Number(/width="(\d+)"/.exec(picture(html))![1]);
    assert.ok(width < shown.w && width >= 40, `dragged smaller: ${width}`);
    assert.match(picture(html), new RegExp(`style="display:block;width:${width}px;max-width:100%;height:auto;`));
    assert.ok(await run(`document.documentElement.scrollWidth <= window.innerWidth`));
  } finally {
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
});

test('a newsletter a bot wrote says so, and its preview line can be read and changed with the switch off', { skip }, async () => {
  await open('<p>Hello {first}.</p>', false, { botPrepared: true, preheader: 'Written by the bot' });
  assert.equal(await run(`document.querySelector('[data-nl="open"]').textContent`), 'Spring newsdraft · written by a bot');
  assert.equal(await run(`document.getElementById('nl-preheader').value`), 'Written by the bot');
  // Still none of the new tools.
  for (const id of ['nl-resize', 'nl-font', 'nl-img-width', 'nl-emoji-row', 'nl-editor-wrap']) assert.equal(await run(`!!document.getElementById('${id}')`), false, id);
  assert.equal(await run(`[...document.querySelectorAll('.nl-toolbar')][0].innerText.replace(/\\s+/g, ' ')`), 'Undo Redo H1 H2 B I List Left Center Right Link Button {first} Image HTML');
  await run(`(() => { const s = document.getElementById('nl-preheader'); s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await saved();
  assert.equal(saves.at(-1).preheader, '', 'the person took the line out');
  // A newsletter a person wrote, with the switch off: no line, no mark, and nothing about a line is sent.
  await open('<p>Hello {first}.</p>', false);
  assert.equal(await run(`!!document.getElementById('nl-preheader')`), false);
  assert.equal(await run(`document.querySelector('[data-nl="open"]').textContent`), 'Spring newsdraft');
  await run(`(() => { const s = document.getElementById('nl-subject'); s.value = 'Spring news!'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await saved();
  assert.equal('preheader' in saves.at(-1), false);
});

test('a bot asked to send: the owner reads the box, taps Approve, and says yes once more on the page, on an iPad and on a phone', { skip }, async () => {
  for (const screen of [{ width: 1180, height: 820, mobile: false }, { width: 390, height: 844, mobile: true }]) {
    ask = { id: '00000000-0000-4000-8000-0000000000a1', bot: 'Herald', asked: 'Tue, Dec 29 at 4:10 PM', askedCount: 42, state: 'waiting', words: '', hash: 'abc123', recipientCount: 42, familyCount: 30, heldCount: 3, schools: ['Verona'] };
    answers = [];
    await open('<p>Hello {first}, camp starts Monday.</p>', true, { botPrepared: true, botAsksToSend: true }, screen);
    await until(`!!document.getElementById('nl-bot-ask')`);
    const words = await run(`document.getElementById('nl-bot-ask').innerText.replace(/\\s+/g, ' ')`);
    assert.match(words, /A bot asks to send this newsletter\. The key “Herald” asked on Tue, Dec 29 at 4:10 PM\. Nothing has been sent\. It goes to 42 addresses at Verona\./);
    // The box is above the subject, fits the screen, and its buttons are big enough for a finger.
    const [boxAt, subjectAt] = [await box('#nl-bot-ask'), await box('#nl-subject')];
    assert.ok(boxAt.y < subjectAt.y, 'the owner reads it first');
    assert.ok(boxAt.w <= screen.width, `the box is ${boxAt.w} wide on a ${screen.width} screen`);
    assert.equal(await run(`document.documentElement.scrollWidth <= window.innerWidth`), true, 'nothing to scroll sideways');
    for (const act of ['bot-ask-approve', 'bot-ask-no']) assert.ok((await box(`[data-nl="${act}"]`)).h >= 44, act);
    if (process.env.NL_ASK_SHOTS) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      (await import('node:fs')).writeFileSync(join(process.env.NL_ASK_SHOTS, `bot-ask-${screen.width}.png`), Buffer.from(shot.data, 'base64'));
    }

    await clickAt('[data-nl="bot-ask-approve"]');
    await until(`!!document.querySelector('[data-nl="bot-ask-yes"]')`);
    assert.deepEqual(answers, [], 'the first tap sends nothing');
    assert.equal(await run(`document.querySelector('[data-nl="bot-ask-yes"]').innerText`), 'Yes, send to 42 addresses');
    assert.ok((await box('[data-nl="bot-ask-yes"]')).h >= 44);
    if (process.env.NL_ASK_SHOTS) {
      await run(`document.getElementById('nl-bot-ask').scrollIntoView({ block: 'start' })`);
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      (await import('node:fs')).writeFileSync(join(process.env.NL_ASK_SHOTS, `bot-ask-sure-${screen.width}.png`), Buffer.from(shot.data, 'base64'));
    }
    await clickAt('[data-nl="bot-ask-yes"]');
    await until(`!document.getElementById('nl-bot-ask')`);
    assert.deepEqual(answers, [{ path: `/v1/newsletters/${DRAFT}/bot-send/approve`, body: { confirm: true, requestId: '00000000-0000-4000-8000-0000000000a1', hash: 'abc123', recipientCount: 42 } }]);
  }
  ask = null;
});

test('an old newsletter opened with the new tools on is not rewritten', { skip }, async () => {
  for (const old of OLD_DRAFTS) {
    const kept = sanitizeNewsletterHtml(old.html);
    await open(kept);
    // Something else is changed, so the page saves. The words go back as they came.
    await run(`(() => { const s = document.getElementById('nl-subject'); s.value = 'Another subject'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert.equal(await saved(), kept, old.name);
    // Pressing a picture to look at it changes nothing either.
    if (await run(`!!document.querySelector('#nl-editor img')`)) {
      await run(`document.querySelector('#nl-editor img').click()`);
      await run(`(() => { const s = document.getElementById('nl-subject'); s.value = 'A third subject'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      assert.equal(await saved(), kept, old.name + ', after a picture was pressed');
    }
  }
});
