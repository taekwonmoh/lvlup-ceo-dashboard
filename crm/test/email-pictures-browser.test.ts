/** In a real browser: a picture goes where it was put, the words around it stay in order, and it never ends up in another message.
 * Runs wherever Chrome is. Everything is invented, and the browser can reach only this machine. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { EVENT, full, ok } from './live-desk-fixtures.ts';
import type { Reply } from './live-desk-harness.ts';

const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME = existsSync(MAC) ? MAC : spawnSync('google-chrome', ['--version']).status === 0 ? 'google-chrome' : '';
const skip = CHROME ? false : 'Chrome is not on this machine';
const ROOT = new URL('../', import.meta.url);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let slow = 0;   // how long a picture takes to go up
let stuck: (() => void) | null = null;
let hold = false;
const chat = (n: number, name: string) => ({ id: 'in_00000000-0000-4000-8000-00000000000' + n, channel: 'email', address: name.toLowerCase() + '@example.test', name, relation: 'Mom', memberId: null, student: null, locationId: 'waunakee', optedOut: false });
const CHATS = [chat(1, 'Avery'), chat(2, 'Blake')];
const posted: any[] = [];
const PEOPLE = [{ id: '00000000-0000-4000-8000-000000000401', name: 'Ava Alder', status: 'registered', unpaid: false, noWaiver: false, guest: false }];
async function answer(path: string, method: string, body: any): Promise<Reply> {
  if (path === '/v1/desk/events') return ok({ charges: false, payOnlineSchools: [], events: [{ id: EVENT, title: 'Winter Camp', name: 'Winter Camp', type: 'camp', eventType: 'camp', date: '2027-01-20', endDate: '2027-01-20', time: '', locationId: 'waunakee', capacity: 9, registered: 1, tiers: [] }] });
  if (path === `/v1/events/${EVENT}/roster`) return ok({ eventId: EVENT, capacity: 9, registered: 1, checking: [], attendees: [{ id: PEOPLE[0].id, memberId: null, name: 'Ava Alder', kind: 'member', status: 'registered' }], canMessage: true });
  if (path === `/v1/events/${EVENT}/messages`) {
    if (method === 'GET') return ok({ event: { id: EVENT, name: 'Winter Camp', when: null, locationId: 'waunakee' }, people: PEOPLE, messages: [] });
    posted.push(body);
    return ok(body.confirm ? { sent: true, results: [{ id: PEOPLE[0].id, ids: body.registrationIds, status: 'sent', reason: null }] } : {
      channel: 'email', held: [], removed: 0, batchSize: 20, deliveryOn: true, testMode: false, quietHours: false, size: null, replyElsewhere: [], samples: [{ name: 'Ava Alder', subject: body.subject, text: body.body.replaceAll('{first}', 'Ava') }],
      recipients: [{ id: PEOPLE[0].id, ids: [PEOPLE[0].id], name: 'Ava Alder', to: [{ key: 'k1', address: 'pat@example.test', name: 'Pat Alder', relation: 'Mom', on: true }] }] });
  }
  if (path === '/v1/crm-flags') return ok({ flags: { email_pictures: true } });
  if (path === '/v1/health') return ok({ ok: true, staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
  if (path === '/v1/messages/pictures' && method === 'PUT') {
    if (hold) await new Promise<void>(done => { stuck = done; });
    await pause(slow);
    return ok({ id: randomUUID(), width: 40, height: 30 });
  }
  if (path === '/v1/messages/conversations') return ok({ conversations: CHATS.map(row => ({ ...row, lastFrom: 'them', preview: 'Hello', at: new Date().toISOString(), unread: 0 })) });
  const one = CHATS.find(row => path === '/v1/messages/conversations/' + row.id);
  if (one) return ok({ conversation: { ...one, deliveryOn: true, newsletters: { stopped: false } }, messages: [{ direction: 'received', subject: 'Class', body: 'Hello from ' + one.name, status: 'received', at: new Date().toISOString() }] });
  return full(path);
}

let chrome: ReturnType<typeof spawn>, dir = '', origin = '', ws: WebSocket, last = 0;
const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://x').pathname;
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part);
  if (path.startsWith('/v1/')) {
    const reply = await answer(path, req.method || 'GET', /json/.test(req.headers['content-type'] || '') && parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null);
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
async function open(hash: string) {
  slow = 0; hold = false; stuck = null;
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: 'about:blank' });
  await until("location.href === 'about:blank'");
  await send('Page.navigate', { url: origin + '/index.html' + hash });
  await until("document.readyState === 'complete' && !!window.CrmUi && !!window.CrmEmailPictures");
  await run("CrmUi.setFirebaseIdToken('aaa.bbb.ccc'); window.dispatchEvent(new Event('hashchange'))");
}
const click = (selector: string) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
const type = (text: string) => send('Input.insertText', { text });
/** What is written, with every picture as PIC. */
const words = (id: string) => run(`document.getElementById('${id}').value.replace(/\\[picture:[^\\]]*\\]/g, 'PIC')`);
/** Pastes files (made by `files`, page code) and words, the way the browser hands them over. */
const paste = (files: string, text = '') => run(`(async () => { const d = new DataTransfer();
  for (const file of await (${files})) d.items.add(file);
  ${text ? `d.setData('text/plain', ${JSON.stringify(text)});` : ''}
  document.querySelector('.ep-box').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`);
const PHOTO = `(async () => { const c = document.createElement('canvas'); c.width = 40; c.height = 30; c.getContext('2d').fillRect(0, 0, 40, 30);
  return [new File([await new Promise(done => c.toBlob(done, 'image/jpeg'))], 'IMG_0042.jpeg', { type: 'image/jpeg' })]; })()`;
const settled = () => until(`!CrmEmailPictures.busy()`);
async function compose(text = '') {
  await open('#compose');
  await until(`document.querySelector('[data-act="aud-channel"][data-channel="email"]')`);
  await click('[data-act="aud-channel"][data-channel="email"]');
  await until(`document.querySelector('.ep-box')`);
  await run(`document.querySelector('.ep-box').focus()`);
  if (text) await type(text);
}
async function talk(n: number) {
  await until(`document.querySelector('[data-act="mc-open"][data-id="${CHATS[n].id}"]')`);
  await click(`[data-act="mc-open"][data-id="${CHATS[n].id}"]`);
  await until(`document.querySelector('.ep-box') && document.body.innerText.includes('Hello from ${CHATS[n].name}')`);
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

test('after a picture goes in, the next words go under it, not to the top', { skip }, async () => {
  await compose('Dear Pat,');
  await paste(PHOTO);
  await settled();
  await until(`document.querySelector('.ep-pic')`);
  await type('See you Monday.');
  assert.equal(await words('msg-body'), 'Dear Pat,\nPIC\nSee you Monday.');
  // Words copied from an email of ours, with a picture in them.
  await run(`(() => { const d = new DataTransfer(), text = document.getElementById('msg-body').value; d.setData('text/x-crm-email', text.slice(text.indexOf('[picture'))); d.setData('text/plain', 'x');
    document.querySelector('.ep-box').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`);
  await type(' Bye!');
  assert.equal(await words('msg-body'), 'Dear Pat,\nPIC\nSee you Monday.PIC\nSee you Monday. Bye!');
});

test('words typed while a picture goes up stay whole, and the picture goes where it was pasted', { skip }, async () => {
  await compose('Dear Pat,');
  hold = true;
  await paste(PHOTO);
  await until(`CrmEmailPictures.busy()`);
  await type('See you');
  while (!stuck) await pause(20);
  stuck();
  await settled();
  await type(' Monday.');
  assert.equal(await words('msg-body'), 'Dear Pat,\nPIC\nSee you Monday.');
});

test('a picture still on its way does not go into a reply to somebody else, and does not hold it up', { skip }, async () => {
  await open('#messages');
  await until(`document.querySelector('[data-act="inbox-view"][data-view="family"]')`);
  await click('[data-act="inbox-view"][data-view="family"]');
  await talk(0);
  await run(`document.querySelector('.ep-box').focus()`);
  await type('For Avery.');
  hold = true;
  await paste(PHOTO);
  await until(`CrmEmailPictures.busy()`);
  while (!stuck) await pause(20);
  await click('[data-act="mc-back"]');
  await talk(1);
  assert.equal(await run(`CrmEmailPictures.busy()`), false, 'Blake’s reply can be sent now');
  await run(`document.querySelector('.ep-box').focus()`);
  await type('For Blake.');
  stuck!();
  await until(`/not added/.test(document.querySelector('.ep-note').textContent)`);
  assert.equal(await words('staff-draft'), 'For Blake.');
  assert.match(await run(`document.querySelector('.ep-note').textContent`), /You left the message before its picture was ready/);
});

test('the same message drawn again keeps its picture', { skip }, async () => {
  await compose('Hi ');
  hold = true;
  await paste(PHOTO);
  while (!stuck) await pause(20);
  await click('[data-act="compose-insert-tag"][data-token="{first}"]'); // draws the page again
  assert.equal(await words('msg-body'), 'Hi {first}');
  stuck!();
  await settled();
  assert.equal(await words('msg-body'), 'Hi \nPIC\n{first}');
  await type(', hello');
  assert.equal(await words('msg-body'), 'Hi \nPIC\n{first}, hello');
});

test('a file copied in Finder goes in as a picture, and words copied from Word stay words', { skip }, async () => {
  await compose('Hi');
  await paste(PHOTO, 'IMG_0042.jpeg');
  await settled();
  assert.equal(await words('msg-body'), 'Hi\nPIC\n');
  await compose('Hi');
  await paste(PHOTO, ' and see you at the test on Saturday.');
  await pause(100);
  assert.equal(await words('msg-body'), 'Hi and see you at the test on Saturday.');
});

test('a drawing the browser will not give back is refused, and Send is not blocked for good', { skip }, async () => {
  await compose('Hi');
  await paste(`[new File(['<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><foreignObject width="40" height="30"><p xmlns="http://www.w3.org/1999/xhtml">x</p></foreignObject></svg>'], 'x.svg', { type: 'image/svg+xml' })]`);
  await pause(600);
  assert.equal(await run(`CrmEmailPictures.busy()`), false);
  // Whatever goes wrong while drawing, the wait ends with words.
  await run(`(async () => { window.photo = await ${PHOTO}; HTMLCanvasElement.prototype.toBlob = () => { throw new DOMException('Tainted canvases may not be exported.', 'SecurityError'); }; })()`);
  await paste('window.photo');
  await pause(600);
  assert.equal(await run(`CrmEmailPictures.busy()`), false);
  assert.match(await run(`document.querySelector('.ep-note').textContent`), /That file is not a picture we can use\. Use a JPEG, PNG, or WebP\./);
});

test('an email to an event roster takes a picture, waits for it, and sends it where it was put', { skip }, async () => {
  await open('#event/' + EVENT);
  await until(`document.querySelector('[data-act="em-open"][data-channel="email"]')`);
  await click('[data-act="em-open"][data-channel="email"]');
  await until(`document.querySelector('.em-sheet .ep-box') && document.querySelector('[data-act="em-review"]') && !document.querySelector('[data-act="em-review"]').disabled`);
  await run(`(() => { const e = document.getElementById('em-subject'); e.value = 'Camp'; e.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.em-sheet .ep-box').focus(); })()`);
  await type('Hi {first},');
  hold = true;
  await paste(PHOTO);
  await until(`CrmEmailPictures.busy()`);
  while (!stuck) await pause(20);
  posted.length = 0;
  await click('[data-act="em-review"]');
  assert.match(await run(`document.body.innerText`), /Wait a moment\. A picture is still being added\./);
  assert.equal(posted.length, 0, 'not sent for a review without its picture');
  stuck!();
  await settled();
  await type('See you there.');
  assert.equal(await words('em-body'), 'Hi {first},\nPIC\nSee you there.');
  await click('[data-act="em-review"]');
  await until(`document.querySelector('.em-sheet .ep-shown')`);
  await click('[data-act="em-send"]');
  await until(`!document.querySelector('.em-sheet')`);
  assert.deepEqual(posted.map(row => [row.body.replace(/\[picture:[^\]]*\]/g, 'PIC'), !!row.confirm]), [['Hi {first},\nPIC\nSee you there.', false], ['Hi {first},\nPIC\nSee you there.', true]]);
  assert.match(posted[1].body, /\[picture:[0-9a-f-]{36}:/);
});
