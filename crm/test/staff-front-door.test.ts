/**
 * staff.lvlupma.com opens the CRM. Old dashboard addresses stay reachable,
 * and the front door never sends /crm/ or the classic page back to itself.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { bootDesk, REFUSED } from './live-desk-harness.ts';

const root = dirname(fileURLToPath(import.meta.url));
const repo = join(root, '../..');

function door() {
  const context: Record<string, unknown> = { URLSearchParams, console };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(join(repo, 'staff-front-door.js'), 'utf8'), context, { filename: 'staff-front-door.js' });
  return context.StaffFrontDoor as {
    destination: (loc: { pathname: string; search?: string; hash?: string }) => string | null;
  };
}

function dest(pathname: string, search = '', hash = '') {
  return door().destination({ pathname, search, hash });
}

test('the root opens the live CRM and leaves /crm/ alone', () => {
  assert.equal(dest('/'), '/crm/');
  assert.equal(dest('/index.html'), '/crm/');
  assert.equal(dest('/crm/'), null);
  assert.equal(dest('/crm/index.html'), null);
  assert.equal(dest('/classic.html'), null);
  assert.equal(dest('/classic.html', '', '#clock'), null);
  const html = readFileSync(join(repo, 'index.html'), 'utf8');
  assert.match(html, /staff-front-door\.js/);
  assert.equal(html.includes('firebase'), false);
  assert.equal(html.includes('/crm/preview/staff.html'), false);
  const classic = readFileSync(join(repo, 'classic.html'), 'utf8');
  assert.equal(classic.includes('staff-front-door.js'), false);
  assert.match(classic, /HQ Dashboard/);
});

test('clock, classic, and dashboard-only tools stay on the classic page', () => {
  assert.equal(dest('/', '', '#clock'), '/classic.html#clock');
  assert.equal(dest('/index.html', '', '#clock'), '/classic.html#clock');
  assert.equal(dest('/', '?classic=1', '#home'), '/classic.html');
  assert.equal(dest('/', '?classic=1', '#tasks'), '/classic.html#tasks');
  assert.equal(dest('/', '', '#classic'), '/classic.html');
  assert.equal(dest('/', '?crmPreview=1'), '/classic.html?crmPreview=1');
  assert.equal(dest('/', '?taskNoteFixtures=1'), '/classic.html?taskNoteFixtures=1');
  for (const hash of ['#tasks', '#accountability', '#inventory', '#photos', '#holds', '#applications', '#incidents', '#development', '#scorecard', '#finance']) {
    assert.equal(dest('/', '', hash), '/classic.html' + hash, hash);
  }
});

test('old links with a CRM screen open that screen', () => {
  assert.equal(dest('/', '', '#home'), '/crm/#today');
  assert.equal(dest('/', '', '#events'), '/crm/#events');
  assert.equal(dest('/', '', '#testing'), '/crm/#belttest');
  assert.equal(dest('/', '', '#feedback'), '/crm/#members');
  assert.equal(dest('/', '', '#watchlist'), '/crm/#radar');
  assert.equal(dest('/', '?tab=events'), '/crm/?tab=events');
  assert.equal(dest('/', '', '#members/abc'), '/crm/#members/abc');
});

test('a sign-in return on the root keeps its query and hash', () => {
  assert.equal(dest('/', '?code=abc&state=xyz'), '/crm/?code=abc&state=xyz');
  assert.equal(dest('/', '', '#access_token=tok'), '/crm/#access_token=tok');
  assert.equal(dest('/crm/', '?code=abc&state=xyz'), null);
});

test('the CRM classic link and the clock link do not loop', () => {
  const staff = readFileSync(join(repo, 'crm/ui/staff.js'), 'utf8');
  assert.match(staff, /href="\/classic.html#home"/);
  assert.equal(staff.includes('href="/?classic=1#home"'), false);
  const pages = readFileSync(join(repo, 'crm/ui/live-pages.js'), 'utf8');
  assert.match(pages, /CLOCK_URL = '\/#clock'/);
  const manifest = JSON.parse(readFileSync(join(repo, 'manifest.json'), 'utf8'));
  assert.equal(manifest.start_url, '/crm/');
  assert.equal(manifest.scope, './');
  const classicManifest = JSON.parse(readFileSync(join(repo, 'classic-manifest.json'), 'utf8'));
  assert.equal(classicManifest.start_url, './classic.html');
});

test('nobody signed in: the page the root opens still leads to the clock and the classic dashboard', async () => {
  // Before this release the bare address showed the dashboard sign-in with a link to the clock kiosk.
  // A kiosk or a home screen icon that opens the bare address must not end on a page with no way on.
  const desk = bootDesk('', () => REFUSED, 0, '', {}, true);
  await desk.settle();
  const html = desk.html();
  assert.match(html, /Sign in with Google/);
  assert.match(html, /<a href="\/classic\.html#clock">Clock in or out<\/a>/);
  assert.match(html, /<a href="\/classic\.html">Classic dashboard<\/a>/);
  // Both addresses are ones the front door leaves alone, so the links cannot loop back here.
  assert.equal(dest('/classic.html', '', '#clock'), null);
  assert.equal(dest('/classic.html'), null);
  // The clock link has no end date: the PIN clock has no other home.
  const staff = readFileSync(join(repo, 'crm/ui/staff.js'), 'utf8');
  const ways = staff.slice(staff.indexOf('function signedOutWays()'), staff.indexOf('/** The live settings desk'));
  assert.match(ways, /'<p class="signin-ways"><a href="\/classic\.html#clock">Clock in or out<\/a>' \+/, 'the clock link is not behind the date');
  const css = readFileSync(join(repo, 'crm/index.html'), 'utf8');
  assert.match(css, /\.signin-ways a \{[^}]*min-height: 44px/, 'big enough for a finger on a kiosk');
});
