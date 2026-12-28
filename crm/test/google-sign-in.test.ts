/**
 * Google sign-in opens on the live Staff CRM at /crm/. The preview page opens
 * it only when ?testApi= is the TEST Worker, and localhost needs ?googleSignIn=1.
 * The CEO dashboard stays off.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const TEST_WORKER = 'https://lvlup-crm-test.mike-moh.workers.dev';
const PREVIEW = 'https://staff.lvlupma.com/crm/preview/staff.html';

function boot(href: string) {
  const url = new URL(href);
  const store = new Map<string, string>();
  const memory = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const context: Record<string, unknown> = {
    location: { href, pathname: url.pathname, search: url.search, hostname: url.hostname },
    sessionStorage: memory,
    localStorage: memory,
    document: { getElementById: () => null, head: { appendChild() {} }, createElement: () => ({}) },
    URL,
    URLSearchParams,
    console,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(join(root, '../ui/staff-env.js'), 'utf8'), context, { filename: 'staff-env.js' });
  vm.runInContext(readFileSync(join(root, '../ui/google-sign-in.js'), 'utf8'), context, { filename: 'google-sign-in.js' });
  vm.runInContext(readFileSync(join(root, '../ui/portal.js'), 'utf8'), context, { filename: 'portal.js' });
  return context as {
    fetch?: (url: string, init: { headers: { authorization?: string } }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
    CrmGoogleSignIn: { enabled: () => boolean; start: (done: (kind: string, message: string) => void) => void };
    CrmUi: {
      setDataMode: (mode: string) => void;
      dataMode: () => string;
      liveApi: () => string;
      applyFirebaseIdToken: (raw: string, done: (tone: string, text: string) => void) => void;
      firebaseIdToken: () => string;
      token: () => string;
    };
  };
}

function preview(search: string) {
  return boot(PREVIEW + search);
}

test('Google sign-in is on for the preview page pointed at the TEST Worker', () => {
  const page = preview('?testApi=' + encodeURIComponent(TEST_WORKER));
  assert.equal(page.CrmGoogleSignIn.enabled(), true);
  const withPath = preview('?testApi=' + encodeURIComponent(TEST_WORKER + '/v1/health'));
  assert.equal(withPath.CrmGoogleSignIn.enabled(), true);
  const mixedCase = preview('?testApi=' + encodeURIComponent('https://LVLUP-crm-test.mike-moh.workers.dev'));
  assert.equal(mixedCase.CrmGoogleSignIn.enabled(), true);
});

test('Google sign-in stays off for any other testApi or none', () => {
  assert.equal(preview('').CrmGoogleSignIn.enabled(), false);
  assert.equal(preview('?testApi=').CrmGoogleSignIn.enabled(), false);
  const others = [
    'https://lvlup-crm-api.mike-moh.workers.dev',
    'https://other.workers.dev',
    'https://lvlup-crm-test.mike-moh.workers.dev.evil.example',
    'http://lvlup-crm-test.mike-moh.workers.dev',
    'https://evil.example',
  ];
  for (const bad of others) {
    assert.equal(preview('?testApi=' + encodeURIComponent(bad)).CrmGoogleSignIn.enabled(), false, bad);
  }
});

test('Google sign-in stays off on the main staff page and index.html', () => {
  const home = boot('https://staff.lvlupma.com/?testApi=' + encodeURIComponent(TEST_WORKER));
  assert.equal(home.CrmGoogleSignIn.enabled(), false);
  const index = boot('https://staff.lvlupma.com/index.html?testApi=' + encodeURIComponent(TEST_WORKER));
  assert.equal(index.CrmGoogleSignIn.enabled(), false);
  const member = boot('https://staff.lvlupma.com/crm/preview/member.html?testApi=' + encodeURIComponent(TEST_WORKER));
  assert.equal(member.CrmGoogleSignIn.enabled(), false);
  const clock = boot('https://staff.lvlupma.com/index.html#clock');
  assert.equal(clock.CrmGoogleSignIn.enabled(), false);

  const door = readFileSync(join(root, '../../index.html'), 'utf8');
  assert.match(door, /staff-front-door\.js/);
  assert.equal(door.includes('google-sign-in.js'), false);
  const html = readFileSync(join(root, '../../classic.html'), 'utf8');
  assert.match(html, /const EVENTS_CRM_WRITER = false/);
  assert.equal(html.includes('google-sign-in.js'), false);
  assert.equal(html.includes('CRM_GOOGLE_SIGNIN_ENABLED = true'), false);
  assert.equal(html.includes('STAFF_CRM_FRONT_DOOR'), false);
  assert.equal(readFileSync(join(root, '../preview/staff.html'), 'utf8').includes('google-sign-in.js'), true);
});

test('Google sign-in is on for the live Staff CRM', () => {
  assert.equal(boot('https://staff.lvlupma.com/crm/').CrmGoogleSignIn.enabled(), true);
  assert.equal(boot('https://staff.lvlupma.com/crm/index.html').CrmGoogleSignIn.enabled(), true);
  assert.equal(boot('http://127.0.0.1:8765/crm/').CrmGoogleSignIn.enabled(), true);
  const html = readFileSync(join(root, '../index.html'), 'utf8');
  assert.equal(html.includes('google-sign-in.js'), true);
  assert.match(html, /window\.CRM_LIVE_DESK = true/);
});

test('localhost still needs ?googleSignIn=1', () => {
  assert.equal(boot('http://localhost:8787/crm/preview/staff.html?googleSignIn=1').CrmGoogleSignIn.enabled(), true);
  assert.equal(boot('http://127.0.0.1:8080/?googleSignIn=1').CrmGoogleSignIn.enabled(), true);
  assert.equal(boot('http://localhost:8787/crm/preview/staff.html').CrmGoogleSignIn.enabled(), false);
  assert.equal(boot('https://staff.lvlupma.com/crm/preview/staff.html?googleSignIn=1').CrmGoogleSignIn.enabled(), false);
});

test('a disabled button does not start Google or reveal a token', () => {
  const page = preview('');
  let kind = '';
  let message = '';
  page.CrmGoogleSignIn.start((nextKind, nextMessage) => {
    kind = nextKind;
    message = nextMessage;
  });
  assert.equal(kind, 'ok');
  assert.equal(message.includes('eyJ'), false);
  assert.match(message, /stays off/);
  const source = readFileSync(join(root, '../ui/google-sign-in.js'), 'utf8');
  assert.equal(source.includes('console.'), false);
});

test('a Google ID token is sent to the TEST Worker and is not shown', async () => {
  const page = preview('?testApi=' + encodeURIComponent(TEST_WORKER));
  const token = 'header.payload.sig';
  const calls: Array<{ url: string; authorization: string }> = [];
  page.fetch = (url, init) => {
    calls.push({ url, authorization: init.headers.authorization || '' });
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ email: 'owner@example.com', familyIds: [] })),
    });
  };
  page.CrmUi.setDataMode('live');
  let tone = '';
  let text = '';
  await new Promise<void>((resolve) => {
    page.CrmUi.applyFirebaseIdToken(token, (nextTone, nextText) => {
      tone = nextTone;
      text = nextText;
      resolve();
    });
  });
  assert.equal(tone, 'ok');
  assert.equal(text.includes(token), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TEST_WORKER + '/v1/me');
  assert.equal(calls[0].authorization, 'Bearer ' + token);
  assert.equal(page.CrmUi.firebaseIdToken(), token);
  assert.equal(page.CrmUi.token(), token);
  assert.equal(page.CrmUi.liveApi(), TEST_WORKER);
});

test('the realtime database: its script loads once, from the place the other scripts come from, only for somebody who is signed in', async () => {
  const page = boot('https://staff.lvlupma.com/crm/index.html') as any;
  const loaded: string[] = [];
  let user: object | null = null;
  const auth = { currentUser: null, onAuthStateChanged: (fn: (user: object | null) => void) => { setImmediate(() => fn(user)); return () => {}; } };
  page.setTimeout = setTimeout;
  page.document.createElement = () => ({});
  page.document.head.appendChild = (tag: { src: string; onload: () => void }) => {
    loaded.push(tag.src);
    setImmediate(() => {
      if (tag.src.includes('-app-')) page.firebase = { apps: [], initializeApp(config: object) { this.apps.push(config); } };
      if (tag.src.includes('-auth-')) page.firebase.auth = () => auth;
      if (tag.src.includes('-database-')) page.firebase.database = () => 'the database';
      tag.onload();
    });
  };
  await assert.rejects(page.CrmGoogleSignIn.database(), /signed out/);
  user = { email: 'kim@example.test' };
  assert.equal(await page.CrmGoogleSignIn.database(), 'the database');
  assert.equal(await page.CrmGoogleSignIn.database(), 'the database');
  assert.deepEqual(loaded, ['app', 'auth', 'database'].map(name => `https://www.gstatic.com/firebasejs/10.12.0/firebase-${name}-compat.js`));
  assert.equal(page.firebase.apps.length, 1);
  // The classic dashboard on the same address loads the same version.
  assert.ok(readFileSync(join(root, '../../classic.html'), 'utf8').includes(loaded[2]));
  await assert.rejects((preview('') as any).CrmGoogleSignIn.database(), /off/);
});
