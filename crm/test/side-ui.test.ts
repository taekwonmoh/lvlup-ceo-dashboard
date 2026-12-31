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
const NOT_A_LIST = ['/v1/health', '/v1/me', '/v1/staff/me', '/v1/me/prefs', '/v1/crm-flags', '/v1/family-referrals/settings'];

async function boot(hash: string, S = ninja(), saved: Record<string, string> = {}, width = 1360) {
  const desk = bootDesk(hash, S.answer, width, '', saved);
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
  const rail = /id="sd-btn-rail"[\s\S]*?<\/button>/.exec(html());
  assert.ok(rail);
  assert.match(rail![0], /class="sd-pair"/);
  assert.match(rail![0], /sd-logo lv/);
  assert.match(rail![0], /sd-logo go/);
  assert.equal(rail![0].includes('sd-both'), false);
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
  const desk = bootDesk('#today', S.answer, 1360, '', NINJA);
  await desk.settle();
  assert.deepEqual([...new Set(lists(S).map((row: any) => row.path))].filter((path) => path !== '/v1/members'), []);
  let_in(null);
  await desk.settle();
  assert.ok(S.calls.some((row: any) => row.path === '/v1/goninja/after-school'));
});

test('the menu of the Go Ninja side has its own pages and none of LVLUP\'s', async () => {
  const { html } = await boot('#today', ninja(), NINJA);
  const rail = /<nav class="rail[\s\S]*?<\/nav>/.exec(html())?.[0] || /class="rail[\s\S]*?<main/.exec(html())![0];
  for (const word of ['Today', 'Staff', 'Parties', 'After School', 'Camps', 'Parent Night Out', 'Messages', 'Shop', 'Billing', 'Failed payments']) assert.ok(rail.includes(word), word);
  for (const word of ['Retention Radar', 'Memberships', 'Private Lessons', 'Schedule', 'Holds', 'Testing', 'Clock in or out']) assert.equal(rail.includes(word), false, word);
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

test('on a phone Both is the two logos too, and every logo of the switch is one that reads on white', async () => {
  const { html } = await boot('#today', ninja(), {}, 375);
  assert.match(html(), /id="sd-btn-phone"[^>]*aria-label="Both\. Change to another side"/);
  const phone = /id="sd-btn-phone"[\s\S]*?<\/button>/.exec(html());
  assert.ok(phone);
  assert.match(phone![0], /class="sd-pair"><img class="sd-logo lv" src="[^"]*\/lvlup-wordmark\.png" alt=""><img class="sd-logo go" src="[^"]*\/goninja-logo\.png" alt="">/);
  // The switch and its list are white everywhere: no white logo, and the whole LVLUP wordmark, not the arrow alone.
  const drawn = [...html().matchAll(/<img class="sd-logo (?:lv|go)" src="([^"]+)"/g)].map(hit => hit[1].split('/').pop());
  assert.ok(drawn.length >= 2);
  assert.deepEqual([...new Set(drawn)].sort(), ['goninja-logo.png', 'lvlup-wordmark.png']);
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

test('Find on the Go Ninja side opens the list a child is on, finds camp and party children, and checks nobody in', async () => {
  for (const [typed, title, hash, heading] of [['Theo', 'Theo Park, 6', 'After School', /<h1>After School<\/h1>/], ['Ruby', 'Ruby Stone, 7', 'Parent Night Out', /<h1>Parent Night Out<\/h1>/], ['Nora', 'Nora, 8', 'Birthday party', /data-act="pd-/]] as const) {
    const { desk, S, html, text } = await boot('#today', ninja(), NINJA);
    desk.context.setTimeout = (fn: () => void) => { fn(); return 0; };
    desk.click('cmd-open');
    desk.typeInto('cmd-q', typed);
    await desk.settle();
    assert.ok(text().includes(title), title);
    assert.ok(text().includes(hash), hash);
    assert.equal(/Mark them here now|data-kind="checkin"/.test(html()), false);
    const row = [...html().matchAll(/data-kind="gnkid" data-id="(\d+)"[^>]*><strong>([^<]*)<\/strong><span class="meta">([^<]*)/g)].find((one) => one[3].includes(hash))!;
    desk.click('cmd-go', { 'data-kind': 'gnkid', 'data-id': row[1] });
    await desk.settle();
    assert.match(html(), heading);
    if (hash === 'Birthday party') assert.ok(S.calls.some((one: any) => one.path === '/v1/parties/bookings/00000000-0000-4000-8000-000000000601'), 'that party is opened');
    else assert.match(html(), new RegExp(`id="gn-found"[^>]*>${typed}`));
    assert.deepEqual(S.calls.filter((one: any) => one.method !== 'GET' && !one.path.includes('/prefs')), []);
  }
});

test('Find says when the lists did not answer', async () => {
  const { desk, text } = await boot('#today', ninja({ replies: { '/v1/goninja/find': { status: 0, body: null } } }), NINJA);
  desk.context.setTimeout = (fn: () => void) => { fn(); return 0; };
  desk.click('cmd-open');
  desk.typeInto('cmd-q', 'Theo');
  await desk.settle();
  assert.match(text(), /The After School, camp and party lists did not answer\. Type again to look once more\./);
});

test('Sign out is on Today and in More of the Go Ninja side', async () => {
  const wide = await boot('#today', ninja(), NINJA);
  assert.match(wide.html(), /Signed in as sam@example\.test<\/p><button[^>]*data-act="sign-out">Sign out/);
  const phone = await boot('#afterschool', ninja(), NINJA, 390);
  assert.equal(phone.html().includes('data-act="sign-out"'), false);
  phone.desk.click('more');
  assert.match(phone.html(), /class="sheet more-sheet"[\s\S]*data-act="sign-out">Sign out/);
});

test('Pro Shop on the LVLUP side offers no Go Ninja location, and in Both it offers all', async () => {
  const chips = (html: string) => [...html.matchAll(/data-act="pos-school" data-id="([^"]+)"/g)].map((row) => row[1]);
  const lvlup = await boot('#pos', ninja(), { lvlupStaffSide: JSON.stringify({ side: 'lvlup', lvlup: 'waunakee' }) });
  assert.ok(chips(lvlup.html()).includes('waunakee'));
  assert.deepEqual(chips(lvlup.html()).filter((id) => PLACES.includes(id)), []);
  assert.ok(chips((await boot('#pos')).html()).includes('goninjaW'));
});

test('a slow answer for the side just left is thrown away', async () => {
  for (const [path, hash, field, body] of [['/v1/desk/today', '#today', 'crmToday', { source: 'crm', live: true, headcount: 777, revenueCents: 1 }], ['/v1/desk/leads', '#today', 'liveLeads', { leads: [{ id: 'old', name: 'Old Side' }], total: 1 }]] as const) {
    const S = ninja();
    const { desk } = await boot(hash, S, NINJA);
    let give = () => {};
    let asked = 0;
    S.replies[path] = () => { asked += 1; return asked === 1 ? new Promise((done) => { give = () => done({ status: 200, body }); }) : undefined; };
    desk.click('sd-pick', { 'data-id': 'goninjaV' });
    await desk.settle();
    desk.click('sd-set', { 'data-side': 'lvlup' });
    await desk.settle();
    const before = desk.html();
    give();
    await desk.settle();
    assert.ok(asked > 1, path);
    assert.equal(desk.html(), before, field);
  }
});

test('the Retention Radar of the LVLUP side asks for LVLUP, and has no Go Ninja button', async () => {
  const LVLUP = { lvlupStaffSide: JSON.stringify({ side: 'lvlup', lvlup: 'all' }) };
  const zero = { all: 0, urgent: 0, warning: 0, newMember: 0, holdReturn: 0, snoozed: 0 };
  const radar = (query: any) => ({ status: 200, body: { rows: [], summary: { ...zero, bySchool: (query.get('side') ? SIDES.lvlup : SIDES.lvlup.concat(SIDES.goninja)).map((locationId) => ({ locationId, label: locationId, ...zero })) } } });
  for (const [saved, side] of [[LVLUP, 'lvlup'], [{}, null]] as const) {
    const S = ninja();
    const real = S.answer;
    S.answer = async (path: string, body: any, method: any, query: any) => { const said = await real(path, body, method, query); return path === '/v1/retention-radar' ? radar(query) : said; };
    const { html } = await boot('#radar', S, saved as Record<string, string>);
    const asked = S.calls.filter((row: any) => row.path === '/v1/retention-radar');
    assert.ok(asked.length && asked.every((row: any) => new URLSearchParams(row.query).get('side') === side), JSON.stringify(asked));
    const buttons = [...html().matchAll(/data-act="rr-school" data-id="(\w+)"/g)].map((hit) => hit[1]);
    // The LVLUP side always has one school at the top, so the list is that school's and has no school buttons. Both offers every school.
    if (side) { assert.deepEqual(buttons, []); assert.match(html(), /hold returns at LVLUP Waunakee\./); }
    else assert.ok(buttons.includes('waunakee') && buttons.includes('verona'));
    assert.equal(buttons.some((one) => PLACES.includes(one)), side === null);
  }
});

test('the Go Ninja side has no belt, hold or LVLUP words in Billing, Members and Leads', async () => {
  const TAX = { rows: SIDES.lvlup.concat(SIDES.goninja).map((locationId, i) => ({ locationId, locationLabel: 'Place ' + locationId, grossSalesCents: 1000 * (i + 1), taxableSalesCents: 0, exemptSalesCents: 0, taxRatePercent: 5.5, taxCollectedCents: 0, taxSource: 'recorded', paymentCount: 1 })), totals: { grossSalesCents: 21000 } };
  const S = ninja({ who: { role: 'admin', platformRole: 'owner', allSchools: true, canFinance: true } });
  const real = S.answer;
  S.answer = async (path: string, ...rest: any[]) => { const said = await real(path, ...rest); return path === '/v1/accounting/sales-tax-report' ? { status: 200, body: TAX } : said; };
  const money = await boot('#billing', S, NINJA);
  assert.equal(/Belt testing/.test(money.text()), false);
  const growth = money.desk.context.CrmGrowth as any;
  const report = async (sideSchools: string[] | null) => {
    const ctx = { esc: String, ui: {} as any, live: true, liveDesk: true, asOf: '2027-01-05', sideSchools, api: async () => ({ ok: true, body: TAX }), render() {} };
    growth.taxReportHtml(ctx);
    await money.desk.settle();
    return { html: growth.taxReportHtml(ctx) as string, view: ctx.ui.taxReportView };
  };
  const ninjas = await report(PLACES), all = await report(null);
  assert.deepEqual([ninjas.view.rows.map((row: any) => row.locationId).join(), ninjas.view.totals.grossSalesCents, ninjas.view.totals.taxSource], [PLACES.join(), 11000, 'recorded']);
  assert.equal(/value="waunakee"/.test(ninjas.html), false);
  assert.match(all.html, /value="waunakee"/);
  assert.equal(all.view.totals.grossSalesCents, 21000);

  const members = await boot('#members', ninja(), NINJA);
  assert.equal(/data-act="filter" data-id="hold"/.test(members.html()), false);
  assert.match((await boot('#members')).html(), /data-act="filter" data-id="hold"/);
  const leads = await boot('#leads', ninja(), NINJA);
  assert.deepEqual([...leads.html().matchAll(/data-act="pipe-bucket" data-bucket="(\w+)"/g)].map((hit) => hit[1]), ['leads', 'trials']);
  assert.equal(/On Hold|Canceled/.test(leads.text()), false);
});

test('a message to families of one side is gone after the switch to the other', async () => {
  const { desk } = await boot('#members', ninja(), NINJA);
  const people = () => (desk.context.document as any).getElementById('app').innerHTML as string;
  desk.click('compose-open');
  await desk.settle();
  desk.typeInto('msg-body', 'Camp starts at nine');
  desk.click('compose-close');
  desk.click('sd-set', { 'data-side': 'lvlup' });
  await desk.settle();
  delete desk.fields['msg-body'];
  desk.click('compose-open');
  await desk.settle();
  assert.equal(people().includes('Camp starts at nine'), false);
  assert.match(people(), /id="msg-body"/);
});

test('the school picked in Both and the location picked on Go Ninja each stay, with a second tab open and a slow saved school', async () => {
  const S = ninja();
  let saved = () => {};
  S.replies['GET /v1/me/prefs'] = () => new Promise((done) => { saved = () => done({ status: 200, body: { home_school: 'eastmad' } }); });
  const { desk, html } = await boot('#today', S);
  const school = () => /<select id="school-scope">[\s\S]*?<option value="([^"]+)" selected>/.exec(html())?.[1];
  const place = () => /id="sd-place-(\w+)" class="on"/.exec(html())?.[1];
  desk.click('school-pick', { 'data-id': 'verona' });
  await desk.settle();
  desk.click('sd-set', { 'data-side': 'goninja' });
  await desk.settle();
  desk.click('sd-pick', { 'data-id': 'goninjaV' });
  await desk.settle();
  saved();
  desk.otherTab((kept) => { kept.setItem('lvlupStaffSchoolScope', 'waunakee'); kept.setItem('lvlupStaffSide', JSON.stringify({ side: 'lvlup', lvlup: 'deforest' })); });
  await desk.settle();
  assert.equal(place(), 'goninjaV');
  desk.click('sd-set', { 'data-side': 'both' });
  await desk.settle();
  assert.equal(school(), 'verona');
  assert.deepEqual(S.calls.filter((row: any) => row.path === '/v1/me/prefs' && row.method === 'PATCH').map((row: any) => row.body.home_school), ['verona'], 'a Go Ninja location is not saved as the school of this login');
});

test('after Sign out nobody sees the children of the one before, and the next login reads the list again', async () => {
  const { desk, S, html } = await boot('#afterschool', ninja(), NINJA);
  assert.match(html(), /Milo/);
  const read = () => S.calls.filter((row: any) => row.path === '/v1/goninja/after-school').length;
  const before = read();
  desk.click('sign-out');
  await desk.settle();
  assert.equal(/Milo|Peanuts/.test(html()), false);
  S.replies['/v1/goninja/after-school'] = () => new Promise(() => {});
  desk.typeInto('auth-token', 'the-next-login');
  desk.click('auth-token');
  await desk.settle();
  await desk.settle();
  assert.equal(/Milo|Peanuts/.test(html()), false);
  assert.ok(read() > before);
});

test('Parties follows the location at the top, so times are never added at another one', async () => {
  const boards = (S: any) => S.calls.filter((row: any) => row.path === '/v1/parties/board').map((row: any) => new URLSearchParams(row.query).get('locationId'));
  const { desk, S, html, text } = await boot('#parties', ninja(), NINJA);
  assert.deepEqual([...new Set(boards(S))], ['goninjaW']);
  assert.match(html(), /<h1>Parties<\/h1><p class="lede">Go Ninja Waunakee<\/p>/);
  assert.equal(html().includes('data-act="pd-loc"'), false, 'one place to choose the location, not two');
  S.calls.length = 0;
  desk.click('sd-pick', { 'data-id': 'goninjaV' });
  await desk.settle();
  assert.deepEqual([...new Set(boards(S))], ['goninjaV']);
  assert.match(html(), /<h1>Parties<\/h1><p class="lede">Go Ninja Verona<\/p>/);
  // With both locations at the top the page has its own two buttons, and starts where it was.
  desk.click('sd-pick', { 'data-id': 'all' });
  await desk.settle();
  assert.deepEqual([...html().matchAll(/data-act="pd-loc" data-id="(\w+)" aria-pressed="(\w+)"/g)].map((row) => row.slice(1, 3).join()), ['goninjaW,false', 'goninjaV,true']);
  desk.click('pd-loc', { 'data-id': 'goninjaW' });
  desk.click('sd-pick', { 'data-id': 'goninjaV' });
  await desk.settle();
  assert.match(text(), /Parties Go Ninja Verona/);
  // On Both the page is the one of today.
  assert.match((await boot('#parties')).html(), /data-act="pd-loc"/);
});

test('Settings on the Go Ninja side has nothing about holds or canceling, and Both still has all of it', async () => {
  const FORM = { limitFutureBooking: false, daysInAdvance: 14, bookingCutoffMinutes: 120, allowBookAfterStart: false, allowMemberCancel: true, cancelNoticeMinutes: 1440, requireCardOnFile: true, blockWhenOverdue: true, familiesSeeWhoBooked: true };
  const settings = { status: 200, body: { locationId: 'goninjaW', sections: { info: { values: { name: 'Go Ninja Waunakee' }, version: 'i1' }, booking: { values: FORM, version: 'b1', notes: [] }, memberships: { values: { cancelNoticeDays: 30, holdMaxDays: null, holdsPerYear: null }, version: 'm1', goNinja: true } }, status: { connections: [] }, can: {} } };
  const WORDS = /\bhold|cancel|Holds/i;
  const open = async (S: any, saved: Record<string, string>) => { S.replies['/v1/settings/goninjaW'] = settings; return boot('#settings', S, saved); };
  const page = async (at: any, id: string) => { at.desk.click('set-page', { 'data-id': id }); await at.desk.settle(); return at.html().slice(at.html().indexOf('<h1>Settings')); };
  const side = await open(ninja(), NINJA);
  for (const id of ['info', 'booking', 'memberships']) assert.equal(WORDS.test((await page(side, id)).replace(/data-act="[^"]*"/g, '').split('</section>')[0]), false, id);
  const booking = await page(side, 'booking');
  assert.match(booking, /Class booking · Go Ninja Waunakee[\s\S]*Booking closes this long before class[\s\S]*Who can book/);
  assert.equal(/data-id="memberships"/.test(booking), false);

  const S = ninja();
  const both = await open(S, { lvlupStaffSchoolScope: 'goninjaW' });
  both.desk.click('school-pick', { 'data-id': 'goninjaW' });
  await both.desk.settle();
  assert.match(await page(both, 'booking'), /Families can cancel their own booking/);
  assert.match(await page(both, 'memberships'), /Days of notice to cancel a membership/);
  // Typed on Both and not saved: it is not on the page of the side, so Save there does not send it.
  await page(both, 'booking');
  both.desk.type('set-field', { 'data-form': 'booking', 'data-key': 'allowMemberCancel' }, false);
  both.desk.click('sd-set', { 'data-side': 'goninja' });
  await both.desk.settle();
  both.desk.click('sd-pick', { 'data-id': 'goninjaW' });
  await both.desk.settle();
  both.desk.click('people-view', { 'data-view': 'settings' });
  await both.desk.settle();
  assert.equal(/Not saved|\(not saved\)/.test(await page(both, 'booking')), false);
  assert.match(both.html(), /data-act="set-save" data-form="booking" disabled/);
  both.desk.click('set-save', { 'data-form': 'booking' });
  await both.desk.settle();
  assert.deepEqual(S.calls.filter((row: any) => row.method === 'PATCH' && row.path.startsWith('/v1/settings/')), []);
});

const CHILDREN = { status: 200, body: { members: [
  { id: '00000000-0000-4000-8000-00000000a001', firstName: 'Lola', lastName: 'Village', locationId: 'waunakee', status: 'active', planName: 'Standard', program: 'taekwondo', rankName: 'Orange Belt' },
  { id: '00000000-0000-4000-8000-00000000a002', firstName: 'Nico', lastName: 'Jump', locationId: 'goninjaW', status: 'active', planName: 'After School', program: 'taekwondo' },
] } };

test('Compose on the Go Ninja side never shows the name of an LVLUP child, an LVLUP link, or a rank', async () => {
  const open = async (side: string | null, members = CHILDREN) => {
    const at = await boot('#members', ninja({ freeClassSchools: ['waunakee'], replies: { '/v1/members': members } }), side ? { lvlupStaffSide: JSON.stringify({ side, [side]: 'all' }) } : {});
    at.desk.click('compose-open');
    await at.desk.settle();
    return at;
  };
  const sheet = (html: string) => html.slice(html.indexOf('data-compose="sheet"'));
  const go = await open('goninja');
  assert.match(sheet(go.html()), /How it reads to Nico Jump/);
  // An After School plan can be filed under Taekwondo. That word is not a choice here.
  assert.equal(/Lola|Village|\brank\b|Taekwondo/i.test(sheet(go.html())), false);
  assert.match(sheet(go.html()), /<summary><span>Location, program and age<\/span>/);
  // Nobody of this side is loaded: no name at all.
  const nobody = await open('goninja', { status: 200, body: { members: [CHILDREN.body.members[0]] } });
  assert.match(sheet(nobody.html()), /<strong>How it reads<\/strong>/);
  assert.match(sheet((await open('lvlup')).html()), /How it reads to Lola Village/);
  const both = await open(null);
  assert.match(sheet(both.html()), /How it reads to Lola Village/);
  assert.match(sheet(both.html()), /Taekwondo/);
  assert.match(sheet(both.html()), /School, program, rank, and age/);

  go.desk.click('compose-links');
  await go.desk.settle();
  const state = (at: any) => { at.desk.click('compose-link-open'); return at.html().slice(at.html().indexOf('data-compose="links"')); };
  // The link to a free first class is for an LVLUP school. Both has it, and the Go Ninja side does not.
  assert.equal(/Black Belt|Mini Tigers|East Madison|free first class|lvlupma\.com\/book/i.test(state(go)), false);
  assert.match(state(go), /<h2>Insert link<\/h2>/);
  assert.match(state(both), /Book a free first class/);
});

test('the shop, Members and Events of the Go Ninja side use its own words', async () => {
  const camp = (more: object) => ({ id: '00000000-0000-4000-8000-00000000b001', title: 'Night', name: 'Night', type: 'other', eventType: 'other', date: '2027-02-20', endDate: '2027-02-20', time: '18:00', published: true, brand: 'goninja', ...more });
  const events = { status: 200, body: { charges: false, events: [camp({ locationId: '', allSchools: true })] } };
  const shop = await boot('#pos', ninja(), NINJA);
  assert.match(shop.html(), /id="pos-q"[^>]*placeholder="Shirt or size"/);
  assert.match((await boot('#pos')).html(), /id="pos-q"[^>]*placeholder="Shirt, belt, or size"/);
  const members = await boot('#members', ninja(), NINJA);
  assert.match(members.html(), /data-id="cancelled"[^>]*>Left</);
  assert.equal(/Canceled/.test(members.text()), false);
  assert.match((await boot('#members')).html(), /data-id="cancelled"[^>]*>Canceled</);
  const page = await boot('#events', ninja({ replies: { '/v1/desk/events': events } }), NINJA);
  assert.match(page.html(), /class="badge">All Go Ninja schools</);
  assert.match(page.html(), /class="card ev-manage goninja"/);
  assert.equal(/All LVLUP schools/.test(page.html()), false);
  page.desk.click('event-new');
  await page.desk.settle();
  assert.match(page.html(), /value="all">Both Go Ninja locations<\/label>/);
  assert.equal(/All LVLUP schools|DeForest/.test(page.html()), false);
});

test('Find says that a child left, not that somebody canceled, on the Go Ninja side only', async () => {
  const gone = { status: 200, body: { members: [{ ...CHILDREN.body.members[1], status: 'cancelled' }] } };
  const hint = async (saved: Record<string, string>) => {
    const { desk, html } = await boot('#members', ninja({ replies: { '/v1/members': gone } }), saved);
    desk.click('cmd-open');
    desk.typeInto('cmd-q', 'Nico');
    await desk.settle();
    return html().slice(html().lastIndexOf('id="cmd-q"')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  };
  const side = await hint(NINJA);
  assert.match(side, /Nico Jump\s+Left /);
  assert.equal(/cancel/i.test(side), false);
  assert.match(await hint({}), /Nico Jump\s+Canceled /);
});

test('Leads on the Go Ninja side has no filter with LVLUP events, also when it comes from Both', async () => {
  const S = ninja();
  const { desk, html } = await boot('#leads', S);
  assert.match(html(), /<select id="pipe-event">[\s\S]*Winter Camp/);
  desk.fire('change', { target: { id: 'pipe-event', value: 'e1', getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } });
  await desk.settle();
  assert.ok(S.calls.some((row: any) => row.path === '/v1/members/pipeline' && /eventId=e1/.test(row.query)));
  S.calls.length = 0;
  desk.click('sd-set', { 'data-side': 'goninja' });
  desk.click('sd-pick', { 'data-id': 'goninjaW' });
  await desk.settle();
  desk.click('member-stage', { 'data-stage': 'leads' });
  await desk.settle();
  assert.match(html(), /<h1>Leads<\/h1>/);
  assert.equal(/pipe-event|Winter Camp/.test(html()), false);
  const asked = S.calls.filter((row: any) => row.path === '/v1/members/pipeline');
  assert.ok(asked.length && asked.every((row: any) => !/eventId/.test(row.query)), 'and the event picked before does not hide anybody');
});

test('party times and event labels have no blue border on the Go Ninja side', () => {
  const css = readFileSync(new URL('../ui/side.css', import.meta.url), 'utf8');
  for (const name of ['.pd-time.booked', '.badge.portal']) assert.match(css, new RegExp('html\\[data-side="goninja"\\] ' + name.replace(/\./g, '\\.') + ' \\{ border-color: #f0c4c4;'));
});

test('Back in Both and on the LVLUP side is the CRM\'s own, and on the Go Ninja side it adds no entry of that kind', async () => {
  const { desk } = await boot('#today');
  const mine = () => (desk.context.history as any).state;
  const open = async (tab: string) => { desk.click('tab', { 'data-tab': tab }); await desk.settle(); };
  // Both: every page is one step, and Back goes to the page before.
  assert.equal(mine().desk, 1);
  const start = desk.depth();
  await open('schedule');
  assert.deepEqual([desk.where(), desk.depth(), mine().desk], ['#schedule', start + 1, 1]);
  desk.back();
  await desk.settle();
  assert.deepEqual([desk.where(), desk.depth()], ['#today', start]);
  await open('schedule');
  // The LVLUP side opens on Today, as one more step. Its pages are steps of the same kind.
  desk.click('sd-set', { 'data-side': 'lvlup' });
  await desk.settle();
  assert.deepEqual([desk.where(), desk.depth(), mine().desk], ['#today', start + 2, 1]);
  await open('schedule');
  assert.deepEqual([desk.where(), desk.depth(), mine().desk], ['#schedule', start + 3, 1]);
  // The Go Ninja side marks its own steps, and leaves no entry of the other kind behind.
  desk.click('sd-set', { 'data-side': 'goninja' });
  desk.click('sd-pick', { 'data-id': 'goninjaW' });
  await desk.settle();
  assert.deepEqual([desk.where(), mine().gn, mine().desk], ['#today', 1, undefined]);
  desk.click('gh-go', { 'data-hash': '#afterschool' });
  await desk.settle();
  assert.deepEqual([desk.where(), mine().gn, mine().desk], ['#afterschool', 1, undefined]);
  // Both again: Today, with its own address, is the CRM's own entry. The next page is one step, and Back takes it back.
  desk.click('sd-set', { 'data-side': 'both' });
  await desk.settle();
  assert.deepEqual([desk.where(), mine().desk, mine().page], ['#today', 1, '#today']);
  const both = desk.depth();
  await open('schedule');
  assert.deepEqual([desk.where(), desk.depth(), mine().desk], ['#schedule', both + 1, 1]);
  desk.back();
  await desk.settle();
  assert.deepEqual([desk.where(), desk.depth(), mine().desk], ['#today', both, 1]);
});
