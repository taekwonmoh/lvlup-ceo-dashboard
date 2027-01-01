import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

await import(new URL('../ui/rules.js', import.meta.url).href);
await import(new URL('../ui/growth-desk.js', import.meta.url).href);

const rules = (globalThis as unknown as {
  CrmRules: {
    studioEvents: (today?: string) => Array<{
      id: string;
      title: string;
      date: string;
      endDate?: string;
      locationId: string;
      registered: number;
      capacity: number;
      photo?: string;
      eventType: string;
    }>;
    decorateEvent: (raw: Record<string, unknown>) => { photo: string };
    deskUpcomingEvents: <T extends { date: string; endDate?: string; locationId: string; title?: string }>(
      events: T[],
      today: string,
      allow?: string | ((id: string) => boolean),
    ) => T[];
    eventStripHtml: (
      events: unknown[],
      today: string,
      allow: string | ((id: string) => boolean),
      esc: (value: unknown) => string,
      schoolName: (id: string) => string,
    ) => string;
    memberEventBannersHtml: (
      events: unknown[],
      today: string,
      esc: (value: unknown) => string,
      schoolName: (id: string) => string,
    ) => string;
    safeEventPhoto: (url: string) => string;
  };
}).CrmRules;

const growth = (globalThis as unknown as {
  CrmGrowth: {
    attentionItems: (store: { growth?: Record<string, unknown> }, asOf: string, allow?: (id: string) => boolean) => Array<{ key: string; kind: string; name: string }>;
    noteAttention: (store: { growth?: Record<string, unknown> }, key: string, record: { dismissed?: boolean; until?: string }) => unknown;
    feedHtml: (ctx: {
      esc: (value: unknown) => string;
      store: { growth?: Record<string, unknown> };
      asOf: string;
      inView?: (id: string) => boolean;
      icon?: (name: string) => string;
    }) => string;
    askHtml: (ctx: { esc: (value: unknown) => string; store: { growth?: Record<string, unknown> } }) => string;
    handle: (act: string, el: { getAttribute: (name: string) => string | null }, ctx: Record<string, unknown>) => boolean;
  };
}).CrmGrowth;

function esc(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
}

test('upcoming event strip follows the school filter and drops past dates', () => {
  const events = rules.studioEvents('2026-12-01');
  const all = rules.deskUpcomingEvents(events, '2026-12-01', 'all').map(row => row.id);
  assert.equal(all[0], 'parents-night');
  assert.ok(all.includes('gnw-summer-camp'));
  assert.equal(all.includes('clinic'), true);
  const later = rules.deskUpcomingEvents(events, '2026-12-06', 'all').map(row => row.id);
  assert.equal(later.includes('parents-night'), false);
  assert.equal(later.includes('clinic'), false);
  assert.ok(later.includes('gnw-skills'));
  const verona = rules.deskUpcomingEvents(events, '2026-12-01', 'verona').map(row => row.id);
  assert.deepEqual(verona, ['clinic']);
  const gnv = rules.deskUpcomingEvents(events, '2026-12-01', 'goninjaV').map(row => row.id);
  assert.deepEqual(gnv, ['gnv-pno', 'gnv-summer-camp']);
  const html = rules.eventStripHtml(events, '2026-12-01', 'verona', esc, (id) => id === 'verona' ? 'LVLUP Verona' : id);
  assert.match(html, /class="event-scroll"/);
  assert.match(html, /scroll-snap-type|event-banner/);
  assert.match(html, /Sparring clinic/);
  assert.match(html, /LVLUP Verona/);
  assert.match(html, /8 \/ 20 booked/);
  assert.match(html, /images\/event-banners\/clinic\.svg/);
  assert.match(html, /lvlup-logo-white\.png/);
  assert.equal(html.includes('Belt test'), false);
  assert.equal(html.includes('tel:'), false);
  assert.equal(html.includes('sms:'), false);
  const withPhoto = rules.eventStripHtml([
    rules.decorateEvent({ id: 'camp-photo', title: 'Sample Camp', type: 'Summer Camp', date: '2027-06-14', locationId: 'goninjaW', capacity: 24, registered: 6, photo: 'https://example.test/camp.png' }),
  ], '2026-12-01', 'all', esc, () => 'Go Ninja Waunakee');
  assert.match(withPhoto, /<img class="event-banner-img"/);
  assert.match(withPhoto, /src="https:\/\/example\.test\/camp\.png"/);
  assert.match(withPhoto, /goninja-logo-white\.png/);
  assert.equal(rules.safeEventPhoto('javascript:alert(1)'), '');
  assert.equal(rules.safeEventPhoto('../../images/event-banners/clinic.svg'), '../../images/event-banners/clinic.svg');
  assert.equal(rules.safeEventPhoto('../../../secrets.svg'), '');
  assert.equal(rules.decorateEvent({ id: 'plain', title: 'Plain', type: 'Clinic', date: '2026-12-09', locationId: 'verona' }).photo, '');
  const clinic = events.find(row => row.id === 'clinic');
  assert.equal(clinic?.photo, '../../images/event-banners/clinic.svg');
  const home = rules.memberEventBannersHtml(events, '2026-12-01', esc, (id) => id === 'eastmad' ? 'LVLUP East Madison' : id);
  assert.match(home, /class="event-scroll"/);
  assert.match(home, /member-events/);
  assert.match(home, /data-act="event-open"/);
  assert.match(home, /event-banner-img/);
  assert.match(home, /images\/event-banners\/parents-night\.svg/);
  assert.match(home, /Parents' Night Out|Parents&#39; Night Out/);
  assert.match(home, /LVLUP East Madison/);
  assert.equal(home.includes('tel:'), false);
  assert.equal(home.includes('sms:'), false);
  assert.equal(home.includes('booked'), false);
});

test('needs attention is a short prioritized list with dismiss and snooze', () => {
  const store: { growth?: Record<string, unknown> } = {};
  const items = growth.attentionItems(store, '2026-12-01');
  assert.deepEqual(items.slice(0, 4).map(row => row.key), ['risk:avery', 'risk:finley', 'risk:quinn', 'risk:rowan']);
  assert.equal(items.some(row => row.key === 'lead:skyler'), true);
  assert.equal(items.some(row => row.key === 'birthday:harper'), true);
  const html = growth.feedHtml({ esc, store, asOf: '2026-12-01', icon: () => '<svg class="ico"></svg>' });
  assert.match(html, /Needs attention \(/);
  assert.equal((html.match(/class="attn-row"/g) || []).length, 4);
  assert.match(html, />Draft</);
  assert.match(html, /Show all/);
  assert.match(html, /Snooze 1 day/);
  assert.match(html, /Snooze 1 week/);
  assert.equal(html.includes('feed-card'), false);
  assert.equal(html.includes('class="big'), false);
  assert.equal(html.includes('tel:'), false);
  const waunakee = growth.attentionItems(store, '2026-12-01', (id) => id === 'waunakee').map(row => row.key);
  assert.deepEqual(waunakee, ['risk:rowan', 'birthday:rowan']);
  growth.noteAttention(store, 'risk:rowan', { dismissed: true });
  growth.noteAttention(store, 'birthday:rowan', { until: '2026-12-02' });
  assert.deepEqual(growth.attentionItems(store, '2026-12-01', (id) => id === 'waunakee'), []);
  assert.deepEqual(growth.attentionItems(store, '2026-12-02', (id) => id === 'waunakee').map(row => row.key), ['lead:casey', 'birthday:rowan']);
  const ctx = {
    esc,
    store,
    asOf: '2026-12-01',
    ui: { holdScroll: false },
    save() {},
    render() {},
    toast() {},
  };
  const el = { getAttribute: (name: string) => (name === 'data-key' ? 'lead:indigo' : name === 'data-days' ? '7' : null) };
  assert.equal(growth.handle('attn-snooze', el, ctx), true);
  assert.equal(growth.attentionItems(store, '2026-12-01').some(row => row.key === 'lead:indigo'), false);
  assert.equal(growth.attentionItems(store, '2026-12-08').some(row => row.key === 'lead:indigo'), true);
});

test('the staff today screen greets at the top, then the Vital Stats dashboard, ops collapsible below', () => {
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const today = staff.slice(staff.indexOf('function today('), staff.indexOf('function frontDesk('));
  // Greeting leads, then the Vital Stats dashboard (event banners passed into
  // the pulse via afterToday, between the Today tiles and the tuition check).
  // The operational list stays collapsible. The Today name-search check-in
  // card is gone; search and the door desk still check students in.
  assert.match(today, /homeGreeting\(\) \+ enrollCta \+ pulse \+ \(view === 'desk' \? checkinWaiverHold\(\) : ''\) \+ todaySwitch\(view\) \+ \(view === 'desk' \? holdCancelTodayHtml\(\) : ''\) \+ ops/);
  assert.match(today, /afterToday: strip/);
  assert.match(today, /var opsInner = body \+ attention \+ ask;/);
  assert.match(today, /class="home-ops"/);
  assert.equal(today.includes('Check someone in'), false);
  assert.equal(today.includes('checkinCard'), false);
  assert.equal(today.includes('checkin-q'), false);
  assert.equal(staff.includes('Check someone in'), false);
  assert.equal(staff.includes('function checkinCard('), false);
  assert.equal(staff.includes('function checkinRows('), false);
  assert.equal(staff.includes('function checkinMatches('), false);
  assert.equal(staff.includes('checkinQuery'), false);
  assert.equal(staff.includes('id="checkin-q"'), false);
  assert.doesNotMatch(staff, /kind: 'checkin'/); // Find opens a student. Checking in is its own button.
  assert.match(staff, /function checkInPerson\(/);
  assert.match(staff, /\/v1\/check-ins\/family/);
  assert.match(staff, /function eventsHome\(/);
  assert.match(staff, /\.map\(eventManageRow\)/);
});

test('today ask suggestions are one pill row and hide once an answer is showing', () => {
  const store: { growth?: { question?: string; answer?: { title: string; detail: string; rows: string[] } } } = {};
  const html = growth.askHtml({ esc, store });
  assert.match(html, /class="ask-pills"/);
  assert.match(html, /class="ask-go primary"/);
  assert.equal((html.match(/data-act="ask-chip"/g) || []).length, 6);
  assert.match(html, /Which students are at risk of quitting\?/);
  assert.match(html, /What is our CAC by school and channel\?/);
  assert.equal(html.includes('class="chips"'), false);
  assert.equal(html.includes('class="big'), false);
  assert.equal(html.includes('tel:'), false);
  store.growth = store.growth || {};
  store.growth.question = 'Best trial conversion school?';
  store.growth.answer = { title: 'Best trial conversion', detail: 'Sample.', rows: ['LVLUP Verona · 40%'] };
  const answered = growth.askHtml({ esc, store });
  assert.equal(answered.includes('ask-pills'), false);
  assert.match(answered, /value="Best trial conversion school\?"/);
  assert.match(answered, />Best trial conversion</);
  assert.match(answered, /data-act="ask-go"/);
});

test('vital stats leads the home without a brand badge', () => {
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  const studio = readFileSync(join(root, '../ui/studio-ops.js'), 'utf8');
  const css = readFileSync(join(root, '../ui/portal.css'), 'utf8');
  const today = staff.slice(staff.indexOf('function today('), staff.indexOf('function frontDesk('));
  const pulse = studio.slice(studio.indexOf('function pulseHtml('), studio.indexOf('function switcher('));
  assert.match(today, /enrollCta \+ pulse \+/);
  assert.match(pulse, /aria-label="Vital Stats"/);
  assert.equal(pulse.includes('vital-brand'), false);
  assert.equal(pulse.includes('lvlup-logo.png'), false);
  assert.equal(pulse.includes('goninja-logo.png'), false);
  assert.match(css, /\.pulse\.vital \.pulse-head h2 \{ margin-top: 0; \}/);
});
