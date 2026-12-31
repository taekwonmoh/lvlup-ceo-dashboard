/** The staff Badges page in a pretend page, and its wiring. Off draws nothing and asks for nothing. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { BADGES, GROUPS, isAwarded } from '../src/achievement-badges.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
// The families' app has the same block of text: lvlupma-website members/crm-preview/portal-badge-art.js, checked there against this same value.
const ART_FINGERPRINT = 'f19ddb3292068e062c47f6c3abe613a7b251d921b6d8d3387b6c443ab966eb8b';

const top = (over = {}) => ({
  on: true, groups: GROUPS, canAward: true, canSetRewards: false, schools: [{ id: 'waunakee', name: 'Waunakee' }],
  badges: BADGES.map(badge => ({ key: badge.key, group: badge.group, name: badge.name, how: badge.how, need: badge.need || null, given: isAwarded(badge), reward: { reward: '', on: false, fromDay: null } })),
  ...over,
});
const student = (over = {}) => ({
  id: 'kid-1', name: 'Ana <b>Alder', school: 'Waunakee', status: 'active',
  earned: [
    { id: 'a1', key: 'classes_25', earnedOn: '2026-11-20', fresh: false, note: null, given: false, reward: { words: 'LVLUP patch', handedOut: false } },
    { id: 'a2', key: 'respect', earnedOn: '2026-10-02', fresh: false, note: 'Helped a new student.', given: true, by: 'coach@example.test', reward: null },
  ],
  next: [{ key: 'classes_50', have: 31, need: 50, reward: null }],
  numbers: { classes: 31, streak: 2, bestStreak: 6, years: 0 },
  ...over,
});

function boot(answers: Record<string, any>, flag = true) {
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const fields: Record<string, any> = {};
  const document = { addEventListener: () => {}, querySelector: (selector: string) => fields[selector] || null };
  const window: any = { document, CrmTools: { flag: (key: string) => flag && key === 'achievements' } };
  vm.runInNewContext(read('../ui/badge-art.js'), { window, Object, Math, Number });
  vm.runInNewContext(read('../ui/achievements.js'), { window, document, setTimeout, clearTimeout, Date, Object, Math, String, encodeURIComponent });
  const ctx = {
    live: true, scope: () => 'all', render: () => {},
    esc: (text: unknown) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    api: async (path: string, opts?: any) => {
      calls.push(JSON.parse(JSON.stringify({ path, method: opts?.method || 'GET', body: opts?.body })));
      const hit = answers[(opts?.method || 'GET') + ' ' + path.split('?')[0]];
      return hit ? (hit.error ? { ok: false, status: 409, body: hit } : { ok: true, status: 200, body: hit }) : { ok: false, status: 404, body: { error: { message: 'Not found.' } } };
    },
  };
  const settle = () => new Promise(done => setTimeout(done, 0));
  const press = async (act: string, data: Record<string, string> = {}) => {
    window.CrmBadges.handle(act, { getAttribute: (name: string) => data[name] ?? null }, ctx);
    await settle(); await settle();
  };
  const page = async () => { const html = window.CrmBadges.page(ctx); await settle(); return window.CrmBadges.page(ctx) || html; };
  return { window, ctx, calls, fields, press, page };
}

test('the pictures: one for every badge on the list, and the same block of text as the families\' app', () => {
  const src = read('../ui/badge-art.js');
  const core = src.slice(src.indexOf('/* BADGE-ART-CORE-START'), src.indexOf('/* BADGE-ART-CORE-END */'));
  assert.equal(createHash('sha256').update(core).digest('hex'), ART_FINGERPRINT, 'changed? change members/crm-preview/portal-badge-art.js in lvlupma-website the same way, and both fingerprints');
  const { window } = boot({});
  assert.deepEqual([...window.CrmBadgeArt.keys].sort(), BADGES.map(badge => badge.key).sort());
  const seen = new Set<string>();
  for (const badge of BADGES) {
    const svg = window.CrmBadgeArt.svg(badge.key, 64);
    assert.match(svg, /^<svg class="badge-art"[^>]+width="64" height="64"/);
    assert.doesNotMatch(svg, /undefined|NaN|<script|href=|<image/);
    seen.add(svg);
  }
  assert.equal(seen.size, BADGES.length, 'no two badges look the same');
});

test('wired into the staff app behind the switch, in the LVLUP menu only', () => {
  const staff = read('../ui/staff.js');
  assert.match(staff, /if \(id === 'badges'\) return badgesOn\(\);/);
  assert.match(staff, /function badgesOn\(\) \{ return liveDesk\(\) && liveSignedIn\(\) && !!window\.CrmBadges && window\.CrmBadges\.on\(\); \}/);
  assert.match(staff, /if \(ui\.tab === 'badges' && window\.CrmBadges\) return window\.CrmBadges\.page\(/);
  assert.match(staff, /'CrmPriceSheet', 'CrmBadges'\]/, 'a shared iPad forgets the last student');
  assert.doesNotMatch(read('../ui/side.js'), /badges/i, 'not in the Go Ninja menu');
  const index = read('../index.html');
  assert.ok(index.indexOf('ui/badge-art.js') < index.indexOf('ui/achievements.js') && index.indexOf('ui/achievements.js') < index.indexOf('ui/staff.js'));
  assert.match(index, /ui\/achievements\.css/);
  const off = boot({}, false);
  assert.equal(off.window.CrmBadges.on(), false);
  assert.equal(off.calls.length, 0, 'nothing is asked for until the page is opened');
  assert.doesNotMatch(read('../ui/achievements.js'), /\b(confirm|alert|prompt)\(/);
});

test('find a student, give a character badge with a note, and take it back with a reason', async () => {
  const ui = boot({
    'GET /v1/achievements': top(), 'GET /v1/achievements/member/kid-1': { student: student(), canAward: true },
    'POST /v1/achievements/award': { ok: true, id: 'a3', sent: false }, 'POST /v1/achievements/a2/remove': { ok: true, removed: true },
  });
  let html = await ui.page();
  assert.match(html, /Find a LVLUP student/);
  await ui.press('bg-student', { 'data-id': 'kid-1' });
  html = await ui.page();
  assert.match(html, /<h2>Ana &lt;b&gt;Alder<\/h2>/);
  assert.match(html, /2 badges · 31 classes · best run 6 weeks/);
  assert.match(html, /Give a character badge/);
  assert.match(html, /data-id="respect" aria-pressed="false" disabled>[\s\S]+Has it/, 'a badge the student has cannot be given twice');
  assert.match(html, /given by coach@example\.test[\s\S]+“Helped a new student\.”[\s\S]+data-act="bg-take" data-id="a2"/);
  assert.doesNotMatch(html, /data-act="bg-take" data-id="a1"/, 'a badge that was earned has no Take back');
  assert.match(html, /Reward owed: LVLUP patch/);
  assert.match(html, /Fifty Strong[\s\S]+31 of 50/);
  assert.doesNotMatch(html, /bg-give/, 'no button until a badge is picked');

  await ui.press('bg-pick', { 'data-id': 'leadership' });
  html = await ui.page();
  assert.match(html, /The family sees this\.[\s\S]+Give Leadership to Ana[\s\S]+No message is sent/);
  ui.fields['[data-bg-note]'] = { value: 'Led the warm-up.' };
  await ui.press('bg-give');
  assert.deepEqual(ui.calls.find(call => call.method === 'POST')!.body, { memberId: 'kid-1', badgeKey: 'leadership', note: 'Led the warm-up.' });
  assert.match(await ui.page(), /has Leadership\. It is in the family’s app now\./);

  await ui.press('bg-take', { 'data-id': 'a2' });
  assert.match(await ui.page(), /Why is it taken back\?[\s\S]+data-act="bg-take-go" data-id="a2"/);
  ui.fields['[data-bg-why]'] = { value: 'Given to the wrong student' };
  await ui.press('bg-take-go', { 'data-id': 'a2' });
  assert.deepEqual(ui.calls.filter(call => call.method === 'POST')[1], { path: '/v1/achievements/a2/remove', method: 'POST', body: { reason: 'Given to the wrong student' } });
});

test('a login that may not give badges sees them and has no button, and what the server refuses is said', async () => {
  const ui = boot({ 'GET /v1/achievements': top({ canAward: false }), 'GET /v1/achievements/member/kid-1': { student: student(), canAward: false } });
  await ui.page();
  await ui.press('bg-student', { 'data-id': 'kid-1' });
  const html = await ui.page();
  assert.match(html, /An instructor, a school lead or an owner gives/);
  assert.doesNotMatch(html, /bg-pick|bg-take/);

  const refused = boot({ 'GET /v1/achievements': top(), 'GET /v1/achievements/member/kid-1': { student: student(), canAward: true }, 'POST /v1/achievements/award': { error: { message: 'Ana already has Leadership.' } } });
  await refused.page();
  await refused.press('bg-student', { 'data-id': 'kid-1' });
  await refused.press('bg-pick', { 'data-id': 'leadership' });
  await refused.press('bg-give');
  assert.match(await refused.page(), /role="alert">Ana already has Leadership\./);
});

test('rewards: the list to hand out, and owners write what a badge comes with', async () => {
  const withReward = top({ canSetRewards: true });
  withReward.badges.find(badge => badge.key === 'classes_100')!.reward = { reward: 'LVLUP patch', on: true, fromDay: null } as never;
  const ui = boot({
    'GET /v1/achievements': withReward,
    'GET /v1/achievements/rewards': { show: 'owed', rows: [{ id: 'r1', studentId: 'kid-2', student: 'Ben Birch', school: 'Waunakee', badgeKey: 'classes_100', badge: 'Century Club', earnedOn: '2026-12-01', reward: 'LVLUP patch' }] },
    'POST /v1/achievements/r1/reward': { ok: true, state: 'given', charged: false, sent: false }, 'POST /v1/achievements/settings': withReward,
  });
  await ui.page();
  await ui.press('bg-view', { 'data-id': 'rewards' });
  let html = await ui.page();
  assert.match(html, /Ben Birch[\s\S]+Century Club · earned Dec 1, 2026[\s\S]+LVLUP patch[\s\S]+data-state="given"[^>]*>Handed out[\s\S]+data-state="skipped"/);
  assert.match(html, /never changes a bill and never sends a message/);
  await ui.press('bg-reward', { 'data-id': 'r1', 'data-state': 'given' });
  assert.deepEqual(ui.calls.find(call => call.method === 'POST'), { path: '/v1/achievements/r1/reward', method: 'POST', body: { state: 'given' } });

  await ui.press('bg-view', { 'data-id': 'set' });
  html = await ui.page();
  assert.equal((html.match(/data-act="bg-save"/g) || []).length, BADGES.length);
  assert.match(html, /data-bg-set="classes_100"[\s\S]+?value="LVLUP patch"[\s\S]+?type="checkbox" data-bg-f="on" checked/);
  const box = { querySelector: (selector: string) => ({ '[data-bg-f="reward"]': { value: ' A shirt ' }, '[data-bg-f="on"]': { checked: true }, '[data-bg-f="fromDay"]': { value: '2027-01-01' } } as any)[selector] };
  ui.fields['[data-bg-set="classes_250"]'] = box;
  await ui.press('bg-save', { 'data-id': 'classes_250' });
  assert.deepEqual(ui.calls.filter(call => call.method === 'POST')[1].body, { badgeKey: 'classes_250', reward: ' A shirt ', on: true, fromDay: '2027-01-01' });

  // Somebody who is not an owner reads the list and has nothing to save.
  const desk = boot({ 'GET /v1/achievements': top() });
  await desk.page();
  await desk.press('bg-view', { 'data-id': 'set' });
  html = await desk.page();
  assert.doesNotMatch(html, /bg-save|<input/);
  assert.match(html, /An owner sets what a badge comes with/);
});
