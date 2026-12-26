/** The switch between LVLUP, Go Ninja and both. Without `sides` in the login the page is exactly the old one. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootDesk } from './live-desk-harness.ts';
import { ninja, no, SIDES } from './gn-pages-fixtures.ts';

const NINJA = { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) };
const NINJA_BOTH = { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'all' }) };
/** Anything only the new files draw. */
const NEW = /data-act="(?:sd|gk|ak|cd|gh)-|class="(?:sd|gn)-/;
/** The names behind the search box, settings and stock that are the same everywhere, and card charges with no answer. Each such charge names its location on the page. */
const AS_TODAY = ['/v1/members?scope=staff', '/v1/billing/controls?', '/v1/households/discount-rules?', '/v1/billing/charges-to-check?', '/v1/shop/inventory?', '/v1/shop/promos?'];
const PLACES = ['goninjaW', 'goninjaV'];
/** Not a list: who is signed in, what is switched on, and answers for one location that is named in the path. */
const NOT_A_LIST = ['/v1/health', '/v1/me', '/v1/staff/me', '/v1/me/prefs'];

async function boot(hash: string, S = ninja(), saved: Record<string, string> = {}, width = 1360) {
  const desk = bootDesk(hash, S.answer, width, saved);
  await desk.settle();
  return { desk, S, html: () => desk.html(), text: () => desk.html().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') };
}
const lists = (S: any) => S.calls.filter((row: any) => row.method === 'GET' && !NOT_A_LIST.includes(row.path));

test('a login without sides gets today\'s page: no switch, no side in a request, no Go Ninja list', async () => {
  for (const hash of ['#today', '#messages', '#events', '#pos', '#parties']) {
    const { S, html } = await boot(hash, ninja({ sides: null }));
    assert.equal(NEW.test(html()), false, hash);
    assert.equal(S.calls.some((row: any) => /side=/.test(row.query) || row.path.startsWith('/v1/goninja/')), false, hash);
    assert.match(html(), /id="school-scope"/);
  }
});

test('a saved side is forgotten when the login has no sides, and the page asks again for everything', async () => {
  const { desk, S, html } = await boot('#afterschool', ninja({ sides: null }), NINJA);
  assert.equal((desk.context.localStorage as any).getItem('lvlupStaffSide'), null);
  assert.equal(NEW.test(html()), false);
  assert.ok(S.calls.some((row: any) => row.path === '/v1/desk/today' && !row.query.includes('side')));
});

test('an owner starts at Both and sees the same page with the switch on it', async () => {
  const { desk, S, html, text } = await boot('#today');
  assert.match(html(), /id="sd-btn-rail"[^>]*aria-expanded="false"[^>]*aria-label="Both\. Change to another side"/);
  assert.match(html(), /id="school-scope"/);
  assert.equal(S.calls.some((row: any) => row.query.includes('side=')), false);
  desk.click('sd-menu', { 'data-where': 'rail' });
  assert.match(text(), /LVLUP 4 schools .*Go Ninja Waunakee and Verona .*Money for all six locations\. Owners only/);
  assert.match(html(), /aria-expanded="true"/);
});

test('every list on the Go Ninja side names the side or one of its two locations', async () => {
  for (const [hash, saved] of [['#today', NINJA], ['#today', NINJA_BOTH], ['#messages', NINJA_BOTH], ['#afterschool', NINJA], ['#camps', NINJA_BOTH], ['#nights', NINJA], ['#events', NINJA_BOTH], ['#leads', NINJA], ['#money', NINJA], ['#pos', NINJA]] as const) {
    const { S } = await boot(hash, ninja(), saved);
    const loose = lists(S).filter((row: any) => {
      const q = new URLSearchParams(row.query);
      const place = q.get('locationId') || q.get('location') || q.get('scope') || '';
      return q.get('side') !== 'goninja' && !PLACES.includes(place) && !/goninja[WV]/.test(row.path);
    }).map((row: any) => row.path + '?' + row.query);
    // One roster is asked by its own id.
    assert.deepEqual([...new Set(loose)].filter((row) => !AS_TODAY.includes(row as string) && !/^\/v1\/goninja\/sessions\/[^?]+\?$/.test(row as string)), [], hash);
  }
});

test('the page waits for the login before it asks a list on a saved side', async () => {
  let let_in: (value: unknown) => void = () => {};
  const gate = new Promise((resolve) => { let_in = resolve; });
  const S = ninja();
  const real = S.answer;
  S.answer = async (path: string, ...rest: any[]) => { if (path === '/v1/staff/me') await gate; return real(path, ...rest); };
  const desk = bootDesk('#today', S.answer, 1360, NINJA);
  await desk.settle();
  assert.deepEqual([...new Set(lists(S).map((row: any) => row.path))].filter((path) => path !== '/v1/members'), []);
  let_in(null);
  await desk.settle();
  assert.ok(S.calls.some((row: any) => row.path === '/v1/goninja/after-school'));
});

test('the menu of the Go Ninja side has its own pages and none of LVLUP\'s', async () => {
  const { html } = await boot('#today', ninja(), NINJA);
  const rail = /<nav class="rail[\s\S]*?<\/nav>/.exec(html())?.[0] || /class="rail[\s\S]*?<main/.exec(html())![0];
  for (const word of ['Today', 'Clock in or out', 'Parties', 'After School', 'Camps', 'Parent Night Out', 'Messages', 'Shop', 'Billing', 'Failed payments']) assert.ok(rail.includes(word), word);
  for (const word of ['Retention Radar', 'Memberships', 'Private Lessons', 'Schedule', 'Holds', 'Testing']) assert.equal(rail.includes(word), false, word);
  assert.match(html(), /aria-label="Location"[\s\S]*Both[\s\S]*Waunakee[\s\S]*Verona/);
  assert.equal(html().includes('id="school-scope"'), false);
});

test('the LVLUP side has no Parties, and its schools only', async () => {
  const { desk, S, html } = await boot('#today');
  S.calls.length = 0;
  desk.click('sd-set', { 'data-side': 'lvlup' });
  await desk.settle();
  const list = /<select id="school-scope"[\s\S]*?<\/select>/.exec(html())![0];
  assert.equal(/goninja/i.test(list), false);
  assert.equal(/data-hash="#parties"|>Parties</.test(html()), false);
  assert.ok(S.calls.some((row: any) => /side=lvlup/.test(row.query)));
  assert.equal(S.calls.some((row: any) => /goninja/.test(row.query)), false);
});

test('Today on the LVLUP side counts the schools on the screen, not all six', async () => {
  const { text } = await boot('#today', ninja(), { lvlupStaffSide: JSON.stringify({ side: 'lvlup', lvlup: 'waunakee' }) });
  assert.match(text(), / · 1 school · /);
  assert.equal(/ · 6 schools · /.test(text()), false);
});

test('going back to Both gives back the school that was chosen before', async () => {
  const { desk } = await boot('#today', ninja(), { lvlupStaffSchool: 'verona' });
  const before = desk.html();
  desk.click('sd-set', { 'data-side': 'goninja' });
  await desk.settle();
  desk.click('sd-set', { 'data-side': 'both' });
  await desk.settle();
  const chosen = (html: string) => /<option value="([^"]+)" selected/.exec(/<select id="school-scope"[\s\S]*?<\/select>/.exec(html)![0])?.[1];
  assert.equal(chosen(desk.html()), chosen(before));
});

test('Shop, Billing, Leads and Waivers ask which location, because it decides the bank account', async () => {
  for (const hash of ['#pos', '#money', '#leads', '#waivers']) {
    const { desk, S, html, text } = await boot(hash, ninja(), NINJA_BOTH);
    assert.match(text(), /Waunakee or Verona\?/, hash);
    assert.equal(S.calls.some((row: any) => /billing|shop|catalog/.test(row.path)), false, hash);
    desk.click('sd-pick', { 'data-id': 'goninjaV' });
    await desk.settle();
    assert.equal(/Waunakee or Verona\?/.test(html()), false, hash);
  }
});

test('the register never opens at a school of the other side', async () => {
  const { desk, html } = await boot('#pos', ninja());
  const pos = desk.context.CrmPosDesk as any;
  assert.ok(pos);
  desk.click('pos-school', { 'data-id': 'verona' });
  assert.match(html(), /data-act="pos-school" data-id="verona" aria-pressed="true"/);
  desk.click('sd-set', { 'data-side': 'goninja' });
  await desk.settle();
  desk.click('sd-pick', { 'data-id': 'goninjaV' });
  desk.click('tab', { 'data-tab': 'pos' });
  await desk.settle();
  const on = /data-act="pos-school" data-id="([^"]+)" aria-pressed="true"/.exec(html());
  assert.ok(on);
  assert.equal(on![1], 'goninjaV');
});

test('Enroll and a new event offer Go Ninja locations only', async () => {
  const { desk } = await boot('#today', ninja(), NINJA);
  let opened: any[] = [];
  (desk.context.CrmEnrollLive as any).open = (...args: any[]) => { opened = args; };
  desk.click('open-enroll');
  assert.deepEqual(Array.from(opened[0].schools, (row: any) => row.id), PLACES);
  assert.equal(opened[1], 'goninjaW');
  const event = await boot('#events', ninja(), NINJA);
  const open = /data-act="(event-(?:new|create)[^"]*|new-event[^"]*)"/.exec(event.html());
  assert.ok(open, 'a button to create an event');
  event.desk.click(open![1]);
  await event.desk.settle();
  const at = /<select id="event-location">[\s\S]*?<\/select>/.exec(event.html());
  assert.ok(at);
  assert.equal(/value="(all|waunakee|verona|eastmad|deforest)"/.test(at![0]), false);
});

test('a saved link of the other side moves the side, and a login without that side gets Today', async () => {
  const radar = await boot('#radar', ninja(), NINJA);
  assert.match(radar.html(), /Retention Radar/);
  assert.equal(/sd-now goninja/.test(radar.html()), false);
  const parties = await boot('#parties', ninja(), { lvlupStaffSide: JSON.stringify({ side: 'lvlup' }) });
  assert.match(parties.html(), /sd-now goninja/);
  const after = await boot('#afterschool', ninja(), { lvlupStaffSide: JSON.stringify({ side: 'lvlup' }) });
  assert.match(after.text(), /After School Waunakee · 6 kids/);
  const only = await boot('#afterschool', ninja({ sides: { ...SIDES, list: ['lvlup'], start: 'lvlup' } }));
  assert.equal(/<h1>After School/.test(only.html()), false);
  const coach = await boot('#radar', ninja({ sides: { ...SIDES, list: ['goninja'], start: 'goninja' }, places: PLACES, who: { role: 'staff', platformRole: 'front_desk' } }));
  assert.equal(coach.html().includes('Quiet students'), false);
  assert.equal(coach.html().includes('data-act="sd-menu"'), false); // one side: a logo and no button
});

test('a login with one location has no location buttons to press', async () => {
  const { html, text } = await boot('#today', ninja({ sides: { ...SIDES, list: ['goninja'], start: 'goninja', goninja: ['goninjaV'], afterSchool: [], camps: ['goninjaV'] }, places: ['goninjaV'], who: { role: 'staff', platformRole: 'front_desk' } }));
  assert.equal(html().includes('data-act="sd-pick"'), false);
  assert.match(text(), /Go Ninja Verona/);
  assert.equal(html().includes('#afterschool'), false);
});

test('a phone has the small switch at the top, five buttons at the bottom, and the switch again in More', async () => {
  const { desk, html, text } = await boot('#today', ninja(), NINJA, 375);
  assert.match(html(), /id="sd-btn-phone"/);
  const bar = /class="[^"]*staff-tabs[\s\S]*?<\/nav>/.exec(html())![0];
  assert.deepEqual([...bar.matchAll(/<span>([^<]+)<\/span>/g)].map((row) => row[1]), ['Today', 'Parties', 'After School', 'Messages', 'More']);
  desk.click('more');
  if (!html().includes('sd-more')) desk.click('more-on');
  assert.match(text(), /LVLUP or Go Ninja/);
  for (const word of ['Camps', 'Parent Night Out', 'Shop', 'Billing', 'Leads']) assert.ok(text().includes(word), word);
});

test('messages are read for one side only', async () => {
  const { S } = await boot('#messages', ninja(), NINJA_BOTH);
  const asked = S.calls.filter((row: any) => row.path.startsWith('/v1/messages/'));
  assert.ok(asked.length);
  for (const row of asked) assert.match(row.query, /side=goninja/, row.path);
});

test('when the login does not answer, a saved side says so and has a button to try again', async () => {
  const S = ninja({ replies: { 'GET /v1/staff/me': no(500, 'server_error', 'The CRM had a problem.') } });
  const { desk, html } = await boot('#today', S, NINJA);
  assert.equal(S.calls.some((row: any) => row.path.startsWith('/v1/goninja/')), false);
  const again = /data-act="(sd-retry[^"]*)"/.exec(html());
  assert.ok(again, 'a button to try again');
  S.replies = {};
  desk.click(again![1]);
  await desk.settle();
  assert.match(html(), /After-school kids today/);
});

test('the colors of the Go Ninja side are all under its own mark, so LVLUP keeps its look', () => {
  const css = readFileSync(new URL('../ui/side.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/--accent|\.railbtn|\.desk\b|\.utility/.test(selector + body)) continue;
    assert.match(selector, /data-side="goninja"/, selector.trim());
  }
});
