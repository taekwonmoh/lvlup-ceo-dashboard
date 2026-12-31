/** The LVLUP menu: four rows that are always there (Today, Class schedule, Messages, Staff) and three groups that
 * open (People, Programs, Money). The same rows on a computer, on both iPad menus, and in More on a phone.
 * Everybody here is invented, and nothing depends on the day the test runs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootDesk } from './live-desk-harness.ts';
import { ninja } from './gn-pages-fixtures.ts';

const KEY = 'lvlupStaffMenuGroups';
const NINJA = { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) };
const kidAt = (name: string, locationId: string) => ({ id: name, name, locationId });
/** Two family requests wait, and the price sheet is on. The fixture has one new lead and three messages to answer. */
const REPLIES = {
  '/v1/desk/family-requests': { status: 200, body: { on: true, emails: [], requests: [
    { id: 'r1', student: kidAt('Ana Sample', 'waunakee'), family: { students: [] }, alsoMoving: [] },
    { id: 'r2', student: kidAt('Ben Sample', 'verona'), family: { students: [] }, alsoMoving: [] }] } },
};

async function boot(hash: string, width: number, saved: Record<string, string> = {}, more: Record<string, unknown> = {}) {
  const S = ninja({ sides: null, ...more });
  S.replies = { ...REPLIES, ...((more.replies as object) || {}) };
  const desk = bootDesk(hash, S.answer, width, '', saved);
  await desk.settle();
  const press = async (act: string, attrs: Record<string, string> = {}) => { desk.click(act, attrs); await desk.settle(); };
  const rail = () => /<nav class="rail[\s\S]*?<\/nav>/.exec(desk.html())![0];
  const sheet = () => /<div class="sheet more-sheet">[\s\S]*?<\/div><\/div>(?=<|$)/.exec(desk.html())?.[0] || '';
  return { desk, S, press, rail, sheet, kept: () => JSON.parse((desk.context.localStorage as any).getItem(KEY) || 'null') };
}
/** Every button of a menu, in order: what it opens, its words, its count, and whether it is a group. */
function rows(html: string) {
  return [...html.matchAll(/<button type="button" class="([^"]*)"([^>]*)>([\s\S]*?)<\/button>/g)].filter((row) => /\b(railbtn|big)\b/.test(row[1]) && !/compose-open|sign-out/.test(row[2])).map(([, cls, attrs, inside]) => ({
    name: inside.replace(/<span class="nav-badge">[^<]*<\/span>/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, '').trim(),
    count: Number(/<span class="nav-badge">([^<]*)<\/span>/.exec(inside)?.[1] || 0),
    countOnIcon: /<span class="nav-ico">(?:(?!<\/span>)[\s\S])*<span class="nav-badge">/.test(inside),
    group: /data-group="([^"]+)"/.exec(attrs)?.[1] || '', open: /aria-expanded="true"/.test(attrs), inside: /\b(rail-in|menu-in)\b/.test(cls), on: /aria-current="page"/.test(attrs), lit: /\bhas-on\b/.test(cls),
  }));
}
const names = (html: string) => rows(html).map((row) => row.name);
const group = (html: string, id: string) => rows(html).find((row) => row.group === id)!;

test('a computer opens on four rows and three closed groups, and a closed group carries the sum of its counts', async () => {
  const { rail } = await boot('#today', 1440);
  assert.deepEqual(names(rail()), ['Today', 'Class schedule', 'Messages', 'Staff', 'People', 'Events', 'Money']);
  assert.deepEqual(rows(rail()).filter((row) => row.group).map((row) => [row.group, row.open]), [['people', false], ['programs', false], ['money', false]]);
  // One new lead and two family requests are inside People. Messages keeps its own count, in view at all times.
  assert.deepEqual(rows(rail()).map((row) => row.count), [0, 0, 3, 0, 3, 0, 0]);
  assert.equal(rows(rail()).some((row) => row.countOnIcon), false, 'a wide row has its count on the right');
  // The old headings and the two rows for the clock and the staff schedule are gone.
  assert.doesNotMatch(rail(), /rail-label|Clock in or out|Staff schedule|Shop &amp; billing/);
});

test('an open group shows every page that was in the menu, each count on its own row, and no sum', async () => {
  const { rail, press } = await boot('#today', 1440, {}, { replies: { '/v1/crm-flags': { status: 200, body: { flags: { price_sheet: true } } }, '/v1/family-referrals/settings': { status: 200, body: { on: true } }, '/v1/desk/family-groups': { status: 200, body: { on: true } } } });
  for (const id of ['people', 'programs', 'money']) await press('menu-group', { 'data-group': id });
  assert.deepEqual(names(rail()), ['Today', 'Class schedule', 'Messages', 'Staff',
    'People', 'Members', 'Leads', 'Family groups', 'Family requests', 'Referrals', 'Retention Radar',
    'Events', 'LVLUP Events', 'Go Ninja Parties', 'Private Lessons',
    'Money', 'Memberships', 'Price sheet', 'Pro Shop', 'Door desk', 'Billing']);
  const seen = Object.fromEntries(rows(rail()).map((row) => [row.name, row]));
  assert.deepEqual([seen.People.count, seen.Leads.count, seen['Family requests'].count, seen.Members.count], [0, 1, 2, 0]);
  assert.deepEqual(rows(rail()).filter((row) => row.inside).length, 14);
  // Each open group names the rows it controls, for a screen reader.
  assert.match(rail(), /id="menu-rail-people" data-act="menu-group" data-group="people" aria-expanded="true" aria-controls="menu-rail-people-rows"/);
  assert.match(rail(), /<div class="rail-rows" id="menu-rail-people-rows" role="group" aria-label="People">/);
});

test('the group that holds the open page is open, and only that one', async () => {
  for (const [hash, id, page] of [['#leads', 'people', 'Leads'], ['#members', 'people', 'Members'], ['#events', 'programs', 'LVLUP Events'], ['#private-lessons', 'programs', 'Private Lessons'], ['#pos', 'money', 'Pro Shop'], ['#billing', 'money', 'Billing']]) {
    const { rail, kept } = await boot(hash, 1440);
    assert.deepEqual(rows(rail()).filter((row) => row.open).map((row) => row.group), [id], hash);
    assert.ok(rows(rail()).some((row) => row.name === page && row.on && row.inside), hash);
    assert.equal(kept(), null, 'opening a page saves nothing: ' + hash);
  }
  // Another page closes the group again, because nobody opened it by hand.
  const { desk, rail, press } = await boot('#leads', 1440);
  await press('tab', { 'data-tab': 'pos' });
  assert.deepEqual(rows(rail()).filter((row) => row.open).map((row) => row.group), ['money']);
  desk.go('#today');
  await desk.settle();
  assert.deepEqual(rows(rail()).filter((row) => row.open), []);
});

test('open and closed are remembered in this browser, and a browser that cannot save still opens and closes', async () => {
  const first = await boot('#today', 1440);
  await first.press('menu-group', { 'data-group': 'programs' });
  assert.equal(group(first.rail(), 'programs').open, true);
  assert.deepEqual(first.kept(), { programs: true });
  // The next visit, on any page.
  const next = await boot('#leads', 1440, { [KEY]: JSON.stringify(first.kept()) });
  assert.deepEqual(rows(next.rail()).filter((row) => row.open).map((row) => row.group), ['people', 'programs']);
  await next.press('menu-group', { 'data-group': 'programs' });
  assert.deepEqual(next.kept(), { programs: false });
  // The group of the open page can be closed too. It then says which group the page is in, and has its sum back.
  await next.press('menu-group', { 'data-group': 'people' });
  const people = group(next.rail(), 'people');
  assert.deepEqual([people.open, people.lit, people.count], [false, true, 3]);
  assert.equal(next.rail().includes('>Leads<'), false);
  await next.press('menu-group', { 'data-group': 'people' });
  assert.deepEqual([group(next.rail(), 'people').open, group(next.rail(), 'people').lit], [true, false]);

  // Something else than a list in the saved place, and a browser that refuses to save.
  for (const broken of ['not json', '[1]', 'null', '"people"']) {
    const page = await boot('#today', 1440, { [KEY]: broken });
    assert.deepEqual(rows(page.rail()).filter((row) => row.open), [], broken);
  }
  const closed = await boot('#today', 1440);
  const real = closed.desk.context.localStorage as any;
  closed.desk.context.localStorage = { getItem: real.getItem, removeItem: real.removeItem, setItem() { throw new Error('private window'); } };
  await closed.press('menu-group', { 'data-group': 'money' });
  assert.equal(group(closed.rail(), 'money').open, true);
  await closed.press('menu-group', { 'data-group': 'money' });
  assert.equal(group(closed.rail(), 'money').open, false);
});

test('a login sees only its own pages inside a group, and a group with no page is not drawn', async () => {
  // An instructor at one school: no shop, no billing, no settings, and does not enroll.
  const me = { status: 200, body: { email: 'kit@example.test', name: 'Kit Sample', firstName: 'Kit', role: 'staff', platformRole: 'instructor', canEnroll: false, locationIds: ['waunakee'], allSchools: false, canFinance: false, access: { pos: false, billing: false, revenue: false, settings: false, messaging: true } } };
  const coach = await boot('#today', 1440, {}, { replies: { '/v1/staff/me': me, '/v1/me': me } });
  for (const id of ['people', 'programs', 'money']) await coach.press('menu-group', { 'data-group': id });
  const seen = names(coach.rail());
  for (const word of ['Pro Shop', 'Billing', 'Memberships', 'Price sheet', 'How we are doing', 'Referrals', 'Family groups']) assert.equal(seen.includes(word), false, word);
  assert.deepEqual(seen.slice(seen.indexOf('Money')), ['Money', 'Door desk']);
  // The same login on a phone.
  const phone = await boot('#today', 390, {}, { replies: { '/v1/staff/me': me, '/v1/me': me } });
  await phone.press('more');
  await phone.press('menu-group', { 'data-group': 'money' });
  const more = names(phone.sheet());
  assert.deepEqual(more.slice(more.indexOf('Money'), more.indexOf('Money') + 2), ['Money', 'Door desk']);
  for (const word of ['Pro Shop', 'Billing', 'Memberships', 'Settings']) assert.equal(more.includes(word), false, word);
  // No heading without rows under it.
  const js = readFileSync(new URL('../ui/staff.js', import.meta.url), 'utf8');
  assert.match(js, /function menuGroupHtml\(row, mode\) \{\s*var items = menuRows\(row\[3\], mode\);\s*if \(!items\.length\) return '';/);
});

test('an iPad has the same rows and groups: counts on the icons in the narrow strip, on the right once it is wide', async () => {
  const { rail, press } = await boot('#today', 820);
  assert.deepEqual(names(rail()), ['Today', 'Schedule', 'Messages', 'Staff', 'People', 'Events', 'Money']);
  const strip = rows(rail()).filter((row) => row.count);
  assert.deepEqual(strip.map((row) => [row.name, row.count, row.countOnIcon]), [['Messages', 3, true], ['People', 3, true]]);
  await press('menu-group', { 'data-group': 'people' });
  assert.deepEqual(names(rail()).slice(names(rail()).indexOf('People')), ['People', 'Members', 'Leads', 'Requests', 'Radar', 'Events', 'Money']);
  assert.deepEqual(rows(rail()).filter((row) => row.count).map((row) => [row.name, row.count, row.countOnIcon]), [['Messages', 3, true], ['Leads', 1, true], ['Requests', 2, true]]);
  // Opened wide, it is the menu of a computer.
  await press('rail-toggle');
  assert.match(rail(), /class="rail is-expanded"/);
  assert.deepEqual(names(rail()), ['Today', 'Class schedule', 'Messages', 'Staff', 'People', 'Members', 'Leads', 'Family requests', 'Retention Radar', 'Events', 'Money']);
  assert.equal(rows(rail()).some((row) => row.countOnIcon), false);
  // Held sideways: wide, and narrow again when it is collapsed.
  const land = await boot('#leads', 1100);
  assert.deepEqual(names(land.rail()), ['Today', 'Class schedule', 'Messages', 'Staff', 'People', 'Members', 'Leads', 'Family requests', 'Retention Radar', 'Events', 'Money']);
  await land.press('rail-toggle');
  assert.match(land.rail(), /class="rail is-collapsed"/);
  assert.deepEqual(names(land.rail()), ['Today', 'Schedule', 'Messages', 'Staff', 'People', 'Members', 'Leads', 'Requests', 'Radar', 'Events', 'Money']);
});

test('More on a phone has the same groups, without the two pages of the bar at the bottom', async () => {
  const { sheet, press, kept, desk } = await boot('#today', 390, {}, { who: { role: 'admin', platformRole: 'owner' } });
  await press('more');
  assert.deepEqual(names(sheet()), ['Messages', 'Staff', 'People', 'Events', 'Money', 'Settings']);
  assert.deepEqual(rows(sheet()).map((row) => row.count), [3, 0, 3, 0, 0, 0]);
  assert.match(sheet(), /data-act="compose-open">New message/);
  assert.match(sheet(), /class="big" href="\/classic\.html#home"/);
  await press('menu-group', { 'data-group': 'people' });
  assert.match(desk.html(), /more-sheet/, 'More stays open while a group opens');
  assert.deepEqual(names(sheet()).slice(2, 9), ['People', 'Members', 'Leads', 'Family requests', 'Retention Radar', 'Waivers', 'Events']);
  assert.match(sheet(), /id="menu-more-people" data-act="menu-group" data-group="people" aria-expanded="true" aria-controls="menu-more-people-rows"/);
  assert.deepEqual(kept(), { people: true }, 'the phone remembers it the same way');
  await press('menu-group', { 'data-group': 'programs' });
  await press('menu-group', { 'data-group': 'money' });
  assert.deepEqual(names(sheet()).slice(names(sheet()).indexOf('Events')), ['Events', 'LVLUP Events', 'Go Ninja Parties', 'Private Lessons', 'Money', 'Memberships', 'Pro Shop', 'Door desk', 'Billing', 'Settings']);
  // A page of a group closes More and opens that page.
  await press('member-stage', { 'data-stage': 'leads' });
  assert.equal(desk.where(), '#leads');
  assert.doesNotMatch(desk.html(), /more-sheet/);
});

test('the Go Ninja side keeps its own menu: no groups to open, and one Staff row for the clock and the schedule', async () => {
  for (const width of [1360, 820, 390]) {
    const S = ninja();
    const desk = bootDesk('#today', S.answer, width, '', NINJA);
    await desk.settle();
    if (width === 390) { desk.click('more'); await desk.settle(); }
    assert.equal(desk.html().includes('data-act="menu-group"'), false, String(width));
    const rail = /<nav class="rail[\s\S]*?<\/nav>/.exec(desk.html())![0];
    assert.deepEqual(names(rail).filter((word) => /Staff|Clock|schedule/i.test(word)), ['Staff'], String(width));
    if (width === 390) assert.match(desk.html(), /<p class="rail-label">Desk<\/p><button type="button" class="big" data-act="tab" data-tab="staff">Staff<\/button>/);
  }
});

test('Staff is a page of the live desk only, at #staff, and every shift page keeps its own address', async () => {
  const pages = readFileSync(new URL('../ui/live-pages.js', import.meta.url), 'utf8');
  assert.match(pages, /tab: \[[^\]]*'my-schedule', 'time-off', 'staff-schedule', 'hours', 'prices', 'staff'\]/);
  assert.match(pages, /var CLOCK_URL = '\/#clock';/);
  assert.match(pages, /var SCHEDULE_URL = '\/classic\.html#schedule';/);
  // With the CRM's own shift pages on, each one opens from the Staff page and has the other ways above it.
  const on = await boot('#staff', 1440, {}, { replies: { '/v1/crm-flags': { status: 200, body: { flags: { staff_schedule: true } } } } });
  const main = () => on.desk.html().slice(on.desk.html().indexOf('<main class="desk-main">'), on.desk.html().indexOf('</main>'));
  assert.match(main(), /<h1>Staff<\/h1>/);
  assert.deepEqual([...main().matchAll(/class="staff-way" (?:href="([^"]+)"|data-act="tab" data-tab="([^"]+)")/g)].map((row) => row[1] || row[2]), ['clock.html', 'my-schedule', 'time-off', 'staff-schedule', 'hours']);
  for (const id of ['my-schedule', 'time-off', 'staff-schedule', 'hours']) {
    await on.press('tab', { 'data-tab': id });
    assert.equal(on.desk.where(), '#' + id);
    assert.match(main(), new RegExp('<nav class="staff-ways-tabs" aria-label="Staff"><a class="chip" href="clock\\.html" target="_blank" rel="noopener">Clock in or out</a>[\\s\\S]*?<button type="button" class="chip on" data-act="tab" data-tab="' + id + '" aria-current="page">'), id);
    assert.match(main(), /<div id="sft-page"><\/div>/, id);
    // The one Staff row of the menu is lit for all of them.
    assert.match(on.rail(), /<button type="button" class="railbtn on" data-act="tab" data-tab="staff" aria-current="page">/, id);
  }
  on.desk.go('#hours');
  await on.desk.settle();
  assert.match(main(), /data-tab="hours" aria-current="page"/);
});
