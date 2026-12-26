/**
 * The live Staff CRM at /crm/ defaults to the production API and Firebase
 * staff sign-in. The preview page stays on sample data.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const PROD = 'https://lvlup-crm-api-prod.mike-moh.workers.dev';
const SANDBOX = 'https://lvlup-crm-api.mike-moh.workers.dev';

function read(rel: string) {
  return readFileSync(join(root, rel), 'utf8');
}

function bootLive(href = 'https://staff.lvlupma.com/crm/') {
  const url = new URL(href);
  const store = new Map<string, string>();
  const memory = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const context: Record<string, unknown> = {
    CRM_LIVE_DESK: true,
    CRM_API_BASE: PROD,
    location: { href, pathname: url.pathname, search: url.search, hostname: url.hostname },
    sessionStorage: memory,
    localStorage: memory,
    document: {
      getElementById: () => null,
      head: { appendChild() {} },
      createElement: () => ({}),
      querySelector: () => null,
    },
    URL,
    URLSearchParams,
    console,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read('../ui/staff-env.js'), context, { filename: 'staff-env.js' });
  vm.runInContext(read('../ui/google-sign-in.js'), context, { filename: 'google-sign-in.js' });
  vm.runInContext(read('../ui/portal.js'), context, { filename: 'portal.js' });
  return context as {
    CrmStaffEnv: { PROD_ORIGIN: string; SANDBOX_ORIGIN: string; resolve: (input?: unknown) => { api: string; sample: boolean; name: string } };
    CrmGoogleSignIn: { enabled: () => boolean };
    CrmUi: {
      dataMode: () => string;
      setDataMode: (mode: string) => void;
      liveApi: () => string;
      environment: () => { name: string; api: string; sample: boolean; banner: boolean };
      header: (mode: string) => string;
      token: () => string;
      firebaseIdToken: () => string;
      setFirebaseIdToken: (value: string) => void;
    };
    localStorage: { setItem: (key: string, value: string) => void };
  };
}

test('crm/index.html is the live Staff CRM and defaults to the production API', () => {
  const html = read('../index.html');
  assert.equal(html.startsWith('<!DOCTYPE html>'), true);
  assert.equal(html.includes('---'), false);
  assert.match(html, /<title>LVLUP Staff CRM<\/title>/);
  assert.equal(html.includes('Sandbox preview'), false);
  assert.match(html, /window\.CRM_LIVE_DESK = true/);
  assert.match(html, /window\.CRM_API_BASE = 'https:\/\/lvlup-crm-api-prod\.mike-moh\.workers\.dev'/);
  assert.equal(html.includes(SANDBOX), false);
  assert.match(html, /src="\.\/ui\/staff\.js\?v=20270105-release3-signup-email2"/);
  assert.match(html, /href="\.\/ui\/portal\.css\?v=20270105-release3-signup-email2"/);
  assert.match(html, /src="\.\/ui\/staff-env\.js\?v=20270105-release3-signup-email2"/);
  assert.match(html, /src="\.\/ui\/live-desk-data\.js\?v=20270105-release3-signup-email2"/);
  assert.equal(html.includes('preview-data.js'), false);
  assert.equal(html.includes('sample-roster.js'), false);
  assert.equal(html.includes('gymdesk-counts-2026-11-30.js'), false);
  assert.ok(html.indexOf('CRM_LIVE_DESK') < html.indexOf('staff-env.js'));
  assert.ok(html.indexOf('staff-env.js') < html.indexOf('portal.js'));
  assert.match(html, /-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", system-ui, sans-serif/);
  assert.equal(html.includes('fonts.googleapis.com'), false);
  assert.equal(html.includes('family=Inter'), false);
  const callScheme = ['t', 'e', 'l'].join('') + ':';
  const textScheme = ['s', 'm', 's'].join('') + ':';
  assert.equal(html.includes(callScheme), false);
  assert.equal(html.includes(textScheme), false);
  assert.match(html, /background: #ffffff/);
  const preview = read('../preview/staff.html');
  assert.match(preview, /Staff desk · Sandbox preview/);
  assert.equal(preview.includes('CRM_LIVE_DESK'), false);
  assert.match(preview, /src="\.\.\/ui\/staff\.js"/);
  assert.match(preview, /preview-data\.js/);
  assert.match(preview, /sample-roster\.js/);
});

test('live desk source never greets a sample staff name or sandbox vital copy', () => {
  const staff = read('../ui/staff.js');
  const studio = read('../ui/studio-ops.js');
  const live = read('../ui/live-desk-data.js');
  assert.equal(live.includes('Alex'), false);
  assert.equal(live.includes('Riley'), false);
  assert.match(live, /family: \[\]/);
  assert.match(live, /templates:/);
  assert.match(live, /emailCodes:/);
  assert.match(staff, /\/v1\/staff\/me/);
  assert.match(staff, /liveSignedIn\(\)/);
  assert.equal(staff.includes('data.templates.map'), false);
  assert.match(staff, /\/v1\/desk\/today/);
  assert.match(staff, /\/v1\/desk\/events/);
  assert.match(staff, /\/v1\/desk\/leads/);
  assert.match(staff, /\/v1\/schedule\/sessions/);
  assert.match(staff, /actorFirstName/);
  assert.match(studio, /Live trend data/);
  assert.match(studio, /from the live CRM/);
});

test('live desk stays on the production API even if preview storage names another host', () => {
  const page = bootLive('https://staff.lvlupma.com/crm/?api=' + encodeURIComponent(SANDBOX) + '&testApi=' + encodeURIComponent('https://copy.workers.dev'));
  page.localStorage.setItem('lvlupCrmTestApi', 'https://copy.workers.dev');
  page.localStorage.setItem('lvlupCrmDataMode', 'demo');
  assert.equal(page.CrmUi.dataMode(), 'live');
  page.CrmUi.setDataMode('demo');
  assert.equal(page.CrmUi.dataMode(), 'live');
  assert.equal(page.CrmUi.liveApi(), PROD);
  assert.equal(page.CrmUi.environment().name, 'production');
  assert.equal(page.CrmUi.environment().sample, false);
  assert.equal(page.CrmUi.environment().banner, false);
  assert.equal(page.CrmStaffEnv.PROD_ORIGIN, PROD);
  assert.equal(page.CrmStaffEnv.resolve({ mode: 'demo' }).api, PROD);
  assert.equal(page.CrmStaffEnv.resolve({ mode: 'demo' }).sample, false);
  const header = page.CrmUi.header('staff');
  assert.equal(header.includes('Demo'), false);
  assert.equal(header.includes('Practice studio'), false);
  assert.match(header, /LVLUP Staff CRM/);
  assert.match(header, /\.\.\/\.\.\/images\/lvlup-logo\.png/);
  assert.equal(page.CrmGoogleSignIn.enabled(), true);
});

test('preview staff page still defaults to sample data and keeps Google sign-in gated', () => {
  const store = new Map<string, string>();
  const memory = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const context: Record<string, unknown> = {
    location: {
      href: 'https://staff.lvlupma.com/crm/preview/staff.html',
      pathname: '/crm/preview/staff.html',
      search: '',
      hostname: 'staff.lvlupma.com',
    },
    sessionStorage: memory,
    localStorage: memory,
    document: { querySelector: () => null, head: { appendChild() {} }, createElement: () => ({}) },
    URL,
    URLSearchParams,
    console,
  };
  context.globalThis = context;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read('../ui/staff-env.js'), context, { filename: 'staff-env.js' });
  vm.runInContext(read('../ui/google-sign-in.js'), context, { filename: 'google-sign-in.js' });
  vm.runInContext(read('../ui/portal.js'), context, { filename: 'portal.js' });
  const page = context as {
    CrmUi: { dataMode: () => string; environment: () => { sample: boolean }; liveApi: () => string; setDataMode: (mode: string) => void };
    CrmGoogleSignIn: { enabled: () => boolean };
    CrmStaffEnv: { SANDBOX_ORIGIN: string };
  };
  assert.equal(page.CrmUi.dataMode(), 'demo');
  assert.equal(page.CrmUi.environment().sample, true);
  page.CrmUi.setDataMode('live');
  assert.equal(page.CrmUi.liveApi(), page.CrmStaffEnv.SANDBOX_ORIGIN);
  assert.equal(page.CrmGoogleSignIn.enabled(), false);
});

test('a Firebase ID token counts as the live desk bearer', () => {
  const page = bootLive();
  assert.equal(page.CrmUi.token(), '');
  page.CrmUi.setFirebaseIdToken('header.payload.sig');
  assert.equal(page.CrmUi.firebaseIdToken(), 'header.payload.sig');
  assert.equal(page.CrmUi.token(), 'header.payload.sig');
});
