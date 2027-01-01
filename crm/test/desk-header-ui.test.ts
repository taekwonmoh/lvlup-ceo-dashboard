/** The top of the live desk: one row on a phone, no gap under the title, and an iPad menu that stays.
 * The heights were also measured in a browser: 57 px on a 390 px phone, 113 px on an iPad. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDesk } from './live-desk-harness.ts';
import { full, ok } from './live-desk-fixtures.ts';

const css = (name: string) => readFileSync(new URL('../ui/' + name, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

test('on a phone the top is the school, Find and the menu', async () => {
  const page = await openDesk('#today', full, () => undefined, 390);
  const bar = /<div class="school-bar">([\s\S]*?)<\/div>/.exec(page.html())![1];
  const at = ['id="school-scope"', 'data-act="cmd-open"', 'class="bar-menu" data-act="more" aria-label="Menu"'].map(part => bar.indexOf(part));
  assert.ok(at.every((where, i) => where > (at[i - 1] ?? -1)), at.join(' '));
  const phone = css('portal.css').split('@media (max-width: 767px)').pop()!;
  assert.match(phone, /\.utility\.desk-title \{ display: none; \}/);
  assert.match(phone, /\.desk-title \+ \.school-bar \{ top: 0; flex-wrap: nowrap;/);
  assert.match(phone, /:is\(\.find-long, kbd, \.classic-dash, \.compose-header-btn, \.school-gear\) \{ display: none; \}/);
});

test('what left the phone’s top is in the menu', async () => {
  const page = await openDesk('#today', full, call => call.path === '/v1/staff/me' ? ok({ email: 'kim@example.test', name: 'Kim', role: 'admin', allSchools: true, canFinance: true, access: { settings: true, messaging: true, pos: true, billing: true, revenue: true } }) : undefined, 390);
  await page.click('more');
  const sheet = page.html().slice(page.html().indexOf('more-sheet'));
  assert.match(sheet, /data-act="compose-open">New message/);
  assert.match(sheet, /data-view="settings">Settings/);
  assert.match(sheet, /class="big" href="\/classic.html#home"/);
  await page.click('people-view', { 'data-view': 'settings' });
  assert.doesNotMatch(page.html(), /more-sheet/, 'the menu closes');
});

test('the school row sticks right under the title at each width', () => {
  const rules = css('portal.css');
  for (const [height, top] of [['44px', '44px'], ['52px', '52px']]) {
    assert.ok(rules.includes(`.utility.desk-title { height: calc(${height} + env(safe-area-inset-top))`), height);
    assert.ok(rules.includes(`.desk-title + .school-bar { top: calc(${top} + env(safe-area-inset-top)); }`), top);
  }
});

test('the iPad menu stays on screen under the top rows, with its own scroll', () => {
  const rail = /body\[data-app="staff"\] \.rail \{([^}]*)\}/.exec(css('ipad.css'))![1];
  for (const rule of [/position: sticky/, /top: calc\(113px \+ env/, /align-self: flex-start/, /height: calc\(100dvh - 113px/, /overflow-y: auto/]) assert.match(rail, rule);
  assert.ok(Number(/z-index: (\d+)/.exec(rail)![1]) < 19, 'under the school row');
});

test('the Trial filter shows the trial students, and only them', async () => {
  const page = await openDesk('#members', full, call => call.path === '/v1/members' ? ok({ members: [
    { id: 'm1', firstName: 'Ana', lastName: 'Alder', locationId: 'waunakee', status: 'active' },
    { id: 'm2', firstName: 'Tess', lastName: 'Tryout', locationId: 'waunakee', status: 'trial' },
  ] }) : undefined);
  await page.click('filter', { 'data-id': 'trial' });
  assert.match(page.text(), /Tess Tryout/);
  assert.doesNotMatch(page.text(), /Ana Alder|No one in this view/);
});

test('the link picker of a message has no membership part while there is no page to offer', async () => {
  const page = await openDesk('#today', full);
  await page.click('compose-open');
  await page.click('compose-link-open');
  assert.match(page.text(), /Insert link/);
  assert.doesNotMatch(page.html(), /Membership plans|gymdesk\.com/i);
});

test('Retention Radar is in the People group, after Members and Leads, and Memberships is under Money', async () => {
  const page = await openDesk('#today', full, () => undefined, 1440);
  const rail = () => /<nav class="rail[\s\S]*?<\/nav>/.exec(page.html())![0];
  /** The rows of one open group. */
  const rows = (name: string) => new RegExp('<div class="rail-rows" id="menu-rail-' + name + '-rows"[^>]*>([\\s\\S]*?)</div>').exec(rail())?.[1] || '';
  assert.ok(rail().length > 100, 'the rail is drawn');
  assert.doesNotMatch(rail(), /Retention Radar|>Memberships</, 'a closed group shows none of its rows');
  await page.click('menu-group', { 'data-group': 'people' });
  await page.click('menu-group', { 'data-group': 'money' });
  const people = rows('people');
  const at = ['>Members<', '>Leads<', '>Retention Radar<'].map(word => people.indexOf(word));
  assert.ok(at.every((where, i) => where > (at[i - 1] ?? -1)), 'Members, Leads, Retention Radar: ' + at.join(' '));
  assert.doesNotMatch(people, />Memberships</);
  assert.match(rows('money'), />Memberships</);
  // Nothing of People is above the groups, where Today and the class schedule are.
  assert.doesNotMatch(rail().slice(0, rail().indexOf('data-group="people"')), /Retention Radar|>Members</);
});
