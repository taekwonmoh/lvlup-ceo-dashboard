/** In a real browser: where the side menu and the top row are, for a login with the LVLUP / Go Ninja switch.
 * Release 3's top (portal.css) and the switch (side.css) are two files that place the same row and the same menu.
 * Only a browser can tell which line wins, so these are measured. Runs wherever Chrome is.
 * Everything is invented, and the browser can reach only this machine. */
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

let S = ninja();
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
  // The two logos of the switch are beside the CRM folder, as on the site.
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
  for (let i = 0; i < 300; i += 1) { if (await run(expression).catch(() => false)) return; await pause(50); }
  throw new Error('waited for ' + expression);
}

type Side = 'both' | 'lvlup' | 'goninja' | 'none';
const SAVED: Record<Side, string> = { both: '', none: '', lvlup: JSON.stringify({ side: 'lvlup', lvlup: 'verona' }), goninja: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) };
/** Opens Today as a login with the switch on that side. 'none' is a login without the switch: release 3 as it is. */
async function open(side: Side, width: number, height: number) {
  S = ninja(side === 'none' ? { sides: null } : {});
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  // A phone or a small tablet draws its scrollbar over the page. A Linux computer gives it its own 15px strip, which no phone has.
  await send('Emulation.setScrollbarsHidden', { hidden: width < 768 });
  await send('Page.navigate', { url: 'about:blank' });
  await until("location.href === 'about:blank'");
  // The side this browser was on last, set before the page reads it.
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `try { ${SAVED[side] ? `localStorage.setItem('lvlupStaffSide', ${JSON.stringify(SAVED[side])})` : "localStorage.removeItem('lvlupStaffSide')"}; } catch (e) {}` });
  await send('Page.navigate', { url: origin + '/index.html#today' });
  await until("document.readyState === 'complete' && !!window.CrmUi");
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await run("CrmUi.setFirebaseIdToken('aaa.bbb.ccc'); window.dispatchEvent(new Event('hashchange'))");
  await until(side === 'none' ? "!!document.querySelector('.school-bar select') && !document.querySelector('.sd-switch') && !!document.querySelector('.desk-main h1, .desk-main h2')"
    : side === 'goninja' ? "document.documentElement.getAttribute('data-side') === 'goninja' && !!document.querySelector('.sd-places')"
      : "!!document.querySelector('.sd-switch') && !!document.querySelector('.school-bar select')");
  await until("[...document.images].every(image => image.complete)");
  await pause(150);
}
/** What is in the top row and where, the side menu, and the school picker. Only what can be seen. */
const look = () => run(`(() => {
  const seen = el => !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
  const at = el => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width) }; };
  const bar = document.querySelector('.school-bar'), rail = document.querySelector('.rail'), select = bar.querySelector('select'), find = bar.querySelector('.cmd-launch');
  const row = [...bar.children].filter(seen).map(el => ({ name: String(el.className || el.tagName).split(' ')[0].toLowerCase(), ...at(el) }));
  const font = select ? getComputedStyle(select).font : '';
  const pen = document.createElement('canvas').getContext('2d'); pen.font = font;
  const top = document.elementFromPoint(100, 40);
  return {
    // The room the page has. Where a scrollbar takes its own strip (a Windows or Linux computer), that is less than the window.
    wide: document.documentElement.clientWidth, tall: innerHeight, bar: at(bar), row, rail: seen(rail) ? { ...at(rail), position: getComputedStyle(rail).position } : null,
    select: seen(select) ? { ...at(select), words: select.options[select.selectedIndex].text, wordsWide: Math.ceil(pen.measureText(select.options[select.selectedIndex].text).width) } : null,
    label: select ? getComputedStyle(select.closest('label')).flex : '', find: { flex: getComputedStyle(find).flex, ...at(find),
      // The words a person sees, and whether a screen reader has words to read.
      name: [...find.querySelectorAll('span')].filter(span => seen(span) && span.getBoundingClientRect().width > 2).map(span => span.textContent).join(' '),
      read: [...find.querySelectorAll('span')].some(span => getComputedStyle(span).display !== 'none' && span.getAttribute('aria-hidden') !== 'true') },
    topLeft: top && top.closest('.sd-switch') ? 'the switch' : top ? top.tagName + '.' + String(top.className) : '', sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
})()`);
const names = (seen: any) => seen.row.map((one: any) => one.name).join(' ');
/** Everything in these rows starts and ends inside the screen, and nothing lies over the next one. */
function inOneRow(seen: any, row: any[], words: string) {
  assert.ok(row.length > 1, words);
  for (const [i, one] of row.entries()) {
    assert.ok(Math.abs((one.top + one.bottom) - (row[0].top + row[0].bottom)) <= 2, `${words}: ${one.name} is on another row ${JSON.stringify(row)}`);
    assert.ok(one.left >= 0 && one.right <= seen.wide, `${words}: ${one.name} is cut off ${JSON.stringify(row)}`);
    if (i) assert.ok(one.left >= row[i - 1].right, `${words}: ${one.name} lies over ${row[i - 1].name} ${JSON.stringify(row)}`);
    assert.ok(one.width >= 44 || one.name === 'label', `${words}: ${one.name} is too small to press ${JSON.stringify(row)}`);
  }
}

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
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: true });
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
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

test('on a computer the Go Ninja menu fills the left edge from the top, with the switch at its top', { skip }, async () => {
  // Release 3 starts the menu of the live desk under its title row from 1181px. The Go Ninja side has no title row.
  for (const [width, height] of [[1181, 800], [1280, 800], [1440, 900], [1024, 768], [820, 1180]]) {
    await open('goninja', width, height);
    const seen = await look();
    assert.deepEqual([seen.rail.position, seen.rail.left, seen.rail.top, seen.rail.bottom], ['fixed', 0, 0, height], `${width} wide: ${JSON.stringify(seen.rail)}`);
    if (width >= 1024) assert.equal(seen.topLeft, 'the switch', `${width} wide`);
    // The top row starts where the menu ends, at the top of the window.
    assert.deepEqual([seen.bar.left, seen.bar.top, seen.sideways], [seen.rail.right, 0, 0], `${width} wide`);
  }
});

test('on a computer the LVLUP side and Both keep release 3: the menu starts under the title and the school row', { skip }, async () => {
  for (const side of ['both', 'lvlup', 'none'] as const) {
    await open(side, 1440, 900);
    const seen = await look();
    assert.deepEqual([seen.rail.position, seen.rail.top, seen.rail.bottom, seen.bar.top], ['sticky', 97, 900, 44], side);
  }
});

test('on a phone with the switch the top is still one row, and the name of the school can be read', { skip }, async () => {
  for (const side of ['both', 'lvlup'] as const) for (const [width, height] of [[360, 740], [375, 812], [390, 844], [430, 900], [600, 900], [767, 900]]) {
    const words = `${side} at ${width}`;
    await open(side, width, height);
    const seen = await look();
    assert.equal(names(seen), 'sd-switch label cmd-launch bar-menu', words);
    inOneRow(seen, seen.row, words);
    // Release 3's row: 56px and a line, stuck to the top. What sticks under it counts on that. (A font can add a pixel or two.)
    assert.deepEqual([seen.bar.top, seen.sideways], [0, 0], words);
    assert.ok(seen.bar.bottom >= 56 && seen.bar.bottom <= 60, `${words}: the top is ${seen.bar.bottom}px tall`);
    // The picker holds the whole name, with room for its arrow. Before, it was 30 to 58px wide.
    assert.ok(seen.select.width >= seen.select.wordsWide + 40, `${words}: "${seen.select.words}" is ${seen.select.wordsWide}px wide in a picker of ${seen.select.width}px`);
    assert.ok(seen.select.width >= 130, `${words}: the picker is ${seen.select.width}px wide`);
    // Find is its magnifier alone on a narrow phone, and its words are still there to be read out.
    assert.equal(seen.find.name, width < 480 ? '' : 'Find', words);
    if (width < 480) assert.equal(seen.find.read, true, `${words}: Find has no words to read out`);
  }
});

test('on a phone the Go Ninja side keeps its two rows: the switch, then the locations with Find and the menu', { skip }, async () => {
  for (const [width, height] of [[320, 640], [360, 740], [375, 812], [430, 900], [767, 900]]) {
    const words = `Go Ninja at ${width}`;
    await open('goninja', width, height);
    const seen = await look();
    assert.equal(names(seen), 'sd-switch sd-places cmd-launch bar-menu', words);
    const [first, ...second] = seen.row;
    assert.deepEqual([first.left, first.right, first.top], [0, seen.wide, 0], words);
    // Release 3's menu button is in the second row. It must not fall into a third one.
    inOneRow(seen, second, words);
    assert.ok(second[0].top >= first.bottom, words);
    assert.ok(seen.bar.bottom <= 130, `${words}: the top is ${seen.bar.bottom}px tall`);
    assert.equal(seen.sideways, 0, words);
    // Three locations to press, each wide enough for a thumb.
    const places = await run(`[...document.querySelectorAll('.sd-places button')].map(button => Math.round(button.getBoundingClientRect().width))`);
    assert.ok(places.length === 3 && places.every((wide: number) => wide >= 44), `${words}: ${places}`);
  }
});

test('Both shows the two logos side by side on the white menu, on a phone too, and each can be read on white', { skip }, async () => {
  const logos = () => run(`(() => {
    const btn = document.querySelector(window.innerWidth < 768 ? '.sd-phone .sd-now' : '.rail .sd-now');
    const pair = btn && btn.querySelector('.sd-pair');
    const imgs = [...(btn ? btn.querySelectorAll('img.sd-logo') : [])];
    const arrows = btn && btn.querySelector('.sd-arrows');
    const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const wide = document.documentElement.clientWidth;
    return {
      wide, both: !!(btn && btn.querySelector('.sd-both')),
      logos: imgs.map(img => ({ cls: img.className, loaded: img.naturalWidth > 0, ...box(img) })),
      arrows: arrows ? box(arrows) : null, btn: btn ? box(btn) : null, pair: pair ? box(pair) : null,
      rail: document.querySelector('.rail') ? box(document.querySelector('.rail')) : null,
    };
  })()`);
  const overlap = (a: any, b: any) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  for (const [width, height] of [[1440, 900], [1181, 800], [1024, 768], [820, 1180], [430, 932], [390, 844], [375, 812]]) {
    const words = `Both at ${width}x${height}`;
    await open('both', width, height);
    const seen = await logos();
    assert.equal(seen.both, false, words);
    assert.equal(seen.logos.length, 2, `${words}: ${JSON.stringify(seen.logos)}`);
    assert.ok(seen.logos.every((img: any) => img.loaded && img.width > 0 && img.height > 0), `${words}: a logo did not load`);
    const [lv, go] = seen.logos;
    assert.match(lv.cls, /\blv\b/);
    assert.match(go.cls, /\bgo\b/);
    // The slim menu of an iPad, and a small phone, have no room for a row: LVLUP sits over Go Ninja.
    const narrow = (width >= 768 && width <= 1023) || width < 380;
    if (narrow) assert.ok(lv.bottom <= go.top + 1, `${words}: LVLUP is not above Go Ninja ${JSON.stringify(seen.logos)}`);
    else assert.ok(lv.right <= go.left + 1, `${words}: LVLUP is not left of Go Ninja ${JSON.stringify(seen.logos)}`);
    assert.equal(overlap(lv, go), false, `${words}: the logos overlap`);
    if (seen.arrows) {
      assert.equal(overlap(lv, seen.arrows), false, `${words}: LVLUP overlaps the arrows`);
      assert.equal(overlap(go, seen.arrows), false, `${words}: Go Ninja overlaps the arrows`);
    }
    for (const img of seen.logos) {
      assert.ok(img.left >= seen.btn.left - 0.5 && img.right <= seen.btn.right + 0.5 && img.top >= seen.btn.top - 0.5 && img.bottom <= seen.btn.bottom + 0.5, `${words}: a logo is cut off ${JSON.stringify(img)} in ${JSON.stringify(seen.btn)}`);
      assert.ok(img.right <= seen.wide, `${words}: a logo is wider than the page`);
      if (seen.rail && width >= 768) assert.ok(img.left >= seen.rail.left - 0.5 && img.right <= seen.rail.right + 0.5, `${words}: a logo is wider than the menu`);
    }
    if (width === 1440) {
      const rail = await look();
      assert.deepEqual([rail.rail.top, rail.rail.bottom], [97, 900], words);
    }
  }
  for (const side of ['lvlup', 'goninja'] as const) {
    await open(side, 1440, 900);
    const one = await logos();
    assert.equal(one.logos.length, 1, side);
    assert.equal(one.both, false, side);
    assert.equal(one.logos[0].loaded, true, side);
  }
  // On white, with dark ink of its own: the white Go Ninja logo showed only NINJA, and the LVLUP arrow is not the wordmark.
  for (const [side, width] of [['both', 1440], ['goninja', 1440], ['lvlup', 1440], ['both', 375], ['goninja', 375]] as const) {
    await open(side, width, 812);
    const ink = await run(`(() => [...document.querySelectorAll('.rail .sd-now img.sd-logo, .sd-phone .sd-now img.sd-logo')].filter(img => img.getBoundingClientRect().width > 0).map(img => {
      let back = 'rgba(0, 0, 0, 0)';
      for (let el = img; el && back === 'rgba(0, 0, 0, 0)'; el = el.parentElement) back = getComputedStyle(el).backgroundColor;
      const pen = document.createElement('canvas'); pen.width = img.naturalWidth; pen.height = img.naturalHeight;
      const ctx = pen.getContext('2d'); ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, pen.width, pen.height).data;
      let solid = 0, pale = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 200) { solid += 1; if (px[i] > 235 && px[i + 1] > 235 && px[i + 2] > 235) pale += 1; }
      return { file: img.src.split('/').pop(), back, wide: img.naturalWidth / img.naturalHeight, paleShare: solid ? pale / solid : 1 };
    }))()`);
    assert.ok(ink.length >= 1, `${side} ${width}`);
    for (const one of ink) {
      assert.equal(one.back, 'rgb(255, 255, 255)', `${side} ${width}: ${JSON.stringify(one)}`);
      assert.ok(one.paleShare < 0.2, `${side} ${width}: most of ${one.file} is white on a white button`);
      if (/lvlup/.test(one.file)) assert.ok(one.wide > 2.5, `${side} ${width}: ${one.file} is the arrow, not the wordmark`);
    }
  }
});

test('Go Ninja Today shows revenue at a computer, an iPad and a phone', { skip }, async () => {
  for (const [width, height] of [[1440, 900], [820, 1180], [430, 932], [390, 844], [375, 812]]) {
    await open('goninja', width, height);
    await until("!!document.querySelector('.gn-numbers') && /total revenue/i.test(document.querySelector('.gn-numbers').innerText)");
    const seen = await run(`(() => {
      const box = document.querySelector('.gn-numbers');
      const r = box.getBoundingClientRect();
      const text = box.innerText;
      return { wide: document.documentElement.clientWidth, left: r.left, right: r.right, text, six: !!box.querySelector('[data-months="6"]'), twelve: !!box.querySelector('[data-months="12"]') };
    })()`);
    assert.equal(seen.six && seen.twelve, true, String(width));
    assert.match(seen.text, /total revenue/i);
    assert.match(seen.text, /revenue this month/i);
    assert.ok(seen.left >= 0 && seen.right <= seen.wide + 1, `${width}: the numbers are cut off`);
    assert.equal(/NaN/.test(seen.text), false, String(width));
  }
});

test('a login without the switch has release 3 on a phone, letter for letter', { skip }, async () => {
  for (const [width, height] of [[375, 812], [767, 900]]) {
    await open('none', width, height);
    const seen = await look();
    assert.equal(names(seen), 'label cmd-launch bar-menu', String(width));
    assert.deepEqual([seen.label, seen.find.flex, seen.find.name, seen.bar.top], ['1 1 60%', '1 1 40%', 'Find', 0], String(width));
  }
});
