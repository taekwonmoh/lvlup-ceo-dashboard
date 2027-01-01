/** The staff LifeLinks page in a pretend page, and its wiring. Off draws nothing and asks for nothing. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { CATEGORIES, REASON_MAX, REASON_MIN, WAITING_LIMIT } from '../src/lifelinks.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const top = (over = {}) => ({
  on: true, canDecide: true, categories: CATEGORIES.map(row => ({ ...row })), reasonMin: REASON_MIN, reasonMax: REASON_MAX, waitingLimit: WAITING_LIMIT, noteMax: 300,
  schools: [{ id: 'waunakee', name: 'Waunakee' }], counts: { waiting: 2, clips: 1 }, ...over,
});
const row = (over = {}) => ({
  id: 'n1', studentId: 'kid-1', student: 'Ana <b>Alder', school: 'Waunakee', category: 'community', reason: 'Shoveled the snow\nfor <i>the neighbors</i>.',
  status: 'waiting', from: 'family', by: 'parent@example.test', sentOn: '2026-12-28', decidedBy: null, decidedOn: null, declineNote: null, handedBy: null, handedOn: null, ...over,
});

function boot(answers: Record<string, any>, flag = true) {
  const calls: Array<{ path: string; method: string; body?: any }> = [];
  const fields: Record<string, any> = {};
  const document = { addEventListener: () => {}, querySelector: (selector: string) => fields[selector] || null };
  const window: any = { document, CrmTools: { flag: (key: string) => flag && key === 'lifelinks' } };
  vm.runInNewContext(read('../ui/lifelinks.js'), { window, document, setTimeout, clearTimeout, Date, Object, Math, String, Number, encodeURIComponent });
  let scope = 'all';
  const ctx = {
    live: true, scope: () => scope, render: () => {},
    esc: (text: unknown) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    api: async (path: string, opts?: any) => {
      calls.push(JSON.parse(JSON.stringify({ path, method: opts?.method || 'GET', body: opts?.body })));
      const key = (opts?.method || 'GET') + ' ' + path.split('?')[0];
      const show = /show=(\w+)/.exec(path);
      const hit = answers[key + (show ? ' ' + show[1] : '')] || answers[key];
      return hit ? (hit.error ? { ok: false, status: 409, body: hit } : { ok: true, status: 200, body: hit }) : { ok: false, status: 404, body: { error: { message: 'Not found.' } } };
    },
  };
  const settle = () => new Promise(done => setTimeout(done, 0));
  const press = async (act: string, data: Record<string, string> = {}) => {
    window.CrmLifeLinks.handle(act, { getAttribute: (name: string) => data[name] ?? null }, ctx);
    await settle(); await settle(); await settle();
  };
  // The first draw asks for the counts, the next for the list, and the last has both.
  const page = async () => { for (let i = 0; i < 3; i += 1) { window.CrmLifeLinks.page(ctx); await settle(); await settle(); } return window.CrmLifeLinks.page(ctx); };
  return { window, ctx, calls, fields, press, page, setScope: (next: string) => { scope = next; } };
}

test('wired into the staff app behind the switch: People, LifeLinks, with the count of those waiting, in the LVLUP menu only', () => {
  const staff = read('../ui/staff.js');
  assert.match(staff, /\['lifelinks', 'LifeLinks', 'link', 'LifeLinks', 'people'\]/);
  assert.match(staff, /\['people', 'People', 'users', \[[^\]]*'badges', 'lifelinks',[^\]]*\]\]/, 'under People, after Badges');
  assert.match(staff, /if \(id === 'lifelinks'\) return lifeLinksOn\(\);/);
  assert.match(staff, /function lifeLinksOn\(\) \{ return liveDesk\(\) && liveSignedIn\(\) && !!window\.CrmLifeLinks && window\.CrmLifeLinks\.on\(\); \}/);
  assert.match(staff, /if \(ui\.tab === 'lifelinks' && window\.CrmLifeLinks\) return window\.CrmLifeLinks\.page\(/);
  assert.match(staff, /id === 'lifelinks' \? window\.CrmLifeLinks\.count\(\)/, 'the count on a wide menu row');
  assert.match(staff, /tab\[0\] === 'lifelinks' \? countBadge\(window\.CrmLifeLinks\.count\(\)\)/, 'and on the narrow strip and the phone');
  assert.match(staff, /'CrmBadges', 'CrmLifeLinks', /, 'a shared iPad forgets the last person\'s page');
  assert.match(staff, /if \(hash === '#lifelinks'\)/);
  assert.match(staff, /LifeLinks are not turned on\./);
  assert.match(read('../ui/live-pages.js'), /'lifelinks'/);
  assert.match(read('../ui/portal.js'), /\n    link: '<path/);
  assert.doesNotMatch(read('../ui/side.js'), /lifelink/i, 'not in the Go Ninja menu');
  const index = read('../index.html');
  assert.ok(index.indexOf('ui/lifelinks.js') > 0 && index.indexOf('ui/lifelinks.js') < index.indexOf('ui/staff.js'));
  assert.match(index, /ui\/lifelinks\.css\?v=/);
  assert.equal(new Set([...index.matchAll(/\?v=([0-9a-z-]+)/g)].map(hit => hit[1])).size, 1, 'one version tag on the whole page');
  assert.ok(existsSync(new URL('../ui/lifelinks-logo.png', import.meta.url)));
  const src = read('../ui/lifelinks.js');
  assert.doesNotMatch(src, /\b(confirm|alert|prompt)\(/);
  assert.doesNotMatch(src + read('../ui/lifelinks.css'), /reward|\$\d/i);
});

test('its taps are its own: the page leaves every other page\'s buttons alone, also the leads lists that start with ll-', () => {
  const ui = boot({ 'GET /v1/lifelinks': top() });
  const el = { getAttribute: () => null };
  for (const act of ['ll-keep', 'll-merge', 'll-open', 'tab', 'bg-view', 'lead-open', 'lf-x']) assert.equal(ui.window.CrmLifeLinks.handle(act, el, ui.ctx), false, act);
  assert.equal(ui.window.CrmLifeLinks.handle('lfl-view', el, ui.ctx), true);
  const acts = [...read('../ui/lifelinks.js').matchAll(/data-act="([a-z-]+)"/g)].map(hit => hit[1]);
  assert.ok(acts.length > 8 && acts.every(act => act.startsWith('lfl-')), 'every button of the page starts with lfl-');
  // No other page of the staff app uses that start, for a button or for a style.
  for (const file of ['lead-lists.js', 'lead-profile.css', 'achievements.js', 'staff.js', 'referrals.js']) assert.doesNotMatch(read('../ui/' + file), /[^a-z]lfl-/, file);
});

test('off: not on, no count, and nothing is asked for', async () => {
  const off = boot({ 'GET /v1/lifelinks': top() }, false);
  assert.equal(off.window.CrmLifeLinks.on(), false);
  assert.equal(off.window.CrmLifeLinks.count(), 0);
  off.window.CrmLifeLinks.pull(off.ctx, true);
  await new Promise(done => setTimeout(done, 0));
  assert.equal(off.calls.length, 0);
  // Not signed in to the live desk: nothing is asked for either.
  const out = boot({ 'GET /v1/lifelinks': top() });
  out.window.CrmLifeLinks.pull({ ...out.ctx, live: false });
  assert.equal(out.calls.length, 0);
  assert.match(out.window.CrmLifeLinks.page({ ...out.ctx, live: false }), /Sign in to see LifeLinks\./);
});

test('the menu count is the nominations waiting at the school on screen, asked once for each school', async () => {
  const ui = boot({ 'GET /v1/lifelinks': top() });
  assert.equal(ui.window.CrmLifeLinks.count(), 0, 'nothing until the answer is back');
  ui.window.CrmLifeLinks.pull(ui.ctx);
  ui.window.CrmLifeLinks.pull(ui.ctx);
  await new Promise(done => setTimeout(done, 0));
  ui.window.CrmLifeLinks.pull(ui.ctx);
  assert.equal(ui.window.CrmLifeLinks.count(), 2);
  assert.deepEqual(ui.calls.map(call => call.path), ['/v1/lifelinks']);
  ui.setScope('waunakee');
  ui.window.CrmLifeLinks.pull(ui.ctx);
  await new Promise(done => setTimeout(done, 0));
  assert.deepEqual(ui.calls.map(call => call.path), ['/v1/lifelinks', '/v1/lifelinks?locationId=waunakee']);
  ui.window.CrmLifeLinks.reset();
  assert.equal(ui.window.CrmLifeLinks.count(), 0, 'another person signed in');
});

test('review: each nomination with its category, student, who sent it and the reason, then Approve or Decline', async () => {
  const ui = boot({
    'GET /v1/lifelinks': top(),
    'GET /v1/lifelinks/list waiting': { show: 'waiting', counts: { waiting: 2, clips: 1 }, rows: [row(), row({ id: 'n2', student: 'Ben Birch', category: 'tourney', from: 'desk', by: 'desk@example.test', reason: 'Helped a younger student find the right ring.' })] },
    'POST /v1/lifelinks/n1/approve': { ok: true, status: 'approved', charged: false, sent: false },
    'POST /v1/lifelinks/n2/decline': { ok: true, status: 'declined', charged: false, sent: false },
  });
  let html = await ui.page();
  assert.match(html, /<img class="lfl-logo" src="\.\/ui\/lifelinks-logo\.png" alt="LVLUP LifeLinks"/);
  assert.match(html, /<h1>LifeLinks<\/h1>[\s\S]+An approved nomination earns a LifeLink clip for the belt\./);
  assert.match(html, /data-id="waiting" aria-pressed="true">To review <b class="lfl-n">2<\/b>[\s\S]+Clips to hand out <b class="lfl-n">1<\/b>[\s\S]+>History<\/button>[\s\S]+\+ Add a nomination/);
  assert.match(html, /--lfl:#b7791f">Community<\/span><strong>Ana &lt;b&gt;Alder<\/strong><span>Waunakee · From the family \(parent@example\.test\) · Dec 28, 2026<\/span>/);
  assert.match(html, /<blockquote>Shoveled the snow\nfor &lt;i&gt;the neighbors&lt;\/i&gt;\.<\/blockquote>/, 'the reason is words, never HTML');
  assert.match(html, /--lfl:#5f3dc4">Tourney<\/span><strong>Ben Birch<\/strong><span>Waunakee · Entered at the desk \(desk@example\.test\)/);
  assert.match(html, /data-act="lfl-approve" data-id="n1">Approve<[\s\S]+data-act="lfl-decline" data-id="n1">Decline</);
  assert.match(html, /Approve means the student gets a LifeLink clip for their belt\. The family sees the answer in the app\. No message is sent\./);

  await ui.press('lfl-approve', { 'data-id': 'n1' });
  assert.deepEqual(ui.calls.find(call => call.method === 'POST'), { path: '/v1/lifelinks/n1/approve', method: 'POST', body: {} });
  assert.match(await ui.page(), /role="status">Approved\. The clip is under Clips to hand out\./);

  // Decline is two steps, with an optional note for staff.
  await ui.press('lfl-decline', { 'data-id': 'n2' });
  html = await ui.page();
  assert.match(html, /Why not\? Optional\. Only staff read this\.[\s\S]+data-act="lfl-decline-go" data-id="n2">Decline<[\s\S]+Keep it waiting[\s\S]+The family sees “Not this time”\. No message is sent\./);
  assert.equal(ui.calls.filter(call => call.method === 'POST').length, 1, 'the first tap declines nothing');
  await ui.press('lfl-decline-no');
  assert.doesNotMatch(await ui.page(), /lfl-decline-go/);
  await ui.press('lfl-decline', { 'data-id': 'n2' });
  ui.fields['[data-lfl-why]'] = { value: 'Given for the same thing last month' };
  await ui.press('lfl-decline-go', { 'data-id': 'n2' });
  assert.deepEqual(ui.calls.filter(call => call.method === 'POST')[1], { path: '/v1/lifelinks/n2/decline', method: 'POST', body: { note: 'Given for the same thing last month' } });
  assert.match(await ui.page(), /Declined\. The family sees “Not this time”\./);
  // After each answer the list and the counts are asked for again.
  assert.ok(ui.calls.filter(call => call.path.startsWith('/v1/lifelinks/list')).length >= 3);
});

test('clips to hand out, and history with who did what', async () => {
  const ui = boot({
    'GET /v1/lifelinks': top(),
    'GET /v1/lifelinks/list waiting': { show: 'waiting', rows: [] },
    'GET /v1/lifelinks/list clips': { show: 'clips', rows: [row({ status: 'approved', decidedBy: 'coach@example.test', decidedOn: '2026-12-29' })] },
    'GET /v1/lifelinks/list history': { show: 'history', rows: [
      row({ id: 'n3', status: 'handed_out', decidedBy: 'coach@example.test', decidedOn: '2026-12-20', handedBy: 'lead@example.test', handedOn: '2026-12-22' }),
      row({ id: 'n4', student: 'Cy Cedar', category: 'home', status: 'declined', decidedBy: 'lead@example.test', decidedOn: '2026-12-21', declineNote: 'Same as <last> month' }),
    ] },
    'POST /v1/lifelinks/n1/handed': { ok: true, status: 'handed_out', charged: false, sent: false },
  });
  assert.match(await ui.page(), /No nomination is waiting\./);
  await ui.press('lfl-view', { 'data-id': 'clips' });
  let html = await ui.page();
  assert.match(html, /Ana &lt;b&gt;Alder[\s\S]+Approved Dec 29, 2026 by coach@example\.test[\s\S]+data-act="lfl-handed" data-id="n1">Clip handed out</);
  assert.match(html, /Hand the clip to the student, then tap Clip handed out\. The family sees “Clip received” in the app\./);
  assert.doesNotMatch(html, /lfl-approve|lfl-decline/);
  await ui.press('lfl-handed', { 'data-id': 'n1' });
  assert.deepEqual(ui.calls.find(call => call.method === 'POST'), { path: '/v1/lifelinks/n1/handed', method: 'POST', body: {} });
  assert.match(await ui.page(), /Marked as handed out\. The family sees “Clip received”\./);

  await ui.press('lfl-view', { 'data-id': 'history' });
  html = await ui.page();
  assert.match(html, /class="lfl-state yes">Clip handed out<\/span><span class="lfl-who">Approved Dec 20, 2026 by coach@example\.test · Handed out Dec 22, 2026 by lead@example\.test/);
  assert.match(html, /--lfl:#2f9e44">Home<\/span><strong>Cy Cedar[\s\S]+class="lfl-state no">Declined<\/span><span class="lfl-who">Declined Dec 21, 2026 by lead@example\.test\. Staff note: Same as &lt;last&gt; month/);
  assert.doesNotMatch(html, /lfl-approve|lfl-handed|data-act="lfl-decline"/, 'history has no buttons');
  // An unknown tab name lands on the first one.
  await ui.press('lfl-view', { 'data-id': 'rewards' });
  assert.match(await ui.page(), /data-id="waiting" aria-pressed="true"/);
});

test('a login that may not approve reads the lists and has no button, and what the server refuses is said', async () => {
  const lists = { 'GET /v1/lifelinks/list waiting': { show: 'waiting', rows: [row()] }, 'GET /v1/lifelinks/list clips': { show: 'clips', rows: [row({ status: 'approved', decidedBy: 'coach@example.test', decidedOn: '2026-12-29' })] } };
  const desk = boot({ 'GET /v1/lifelinks': top({ canDecide: false }), ...lists });
  let html = await desk.page();
  assert.match(html, /Ana &lt;b&gt;Alder/);
  assert.match(html, /An instructor, a school lead or an owner approves nominations and hands out the clips\./);
  assert.doesNotMatch(html, /lfl-approve|data-act="lfl-decline"|lfl-handed/);
  assert.match(html, /\+ Add a nomination/, 'the desk can still write one down');
  await desk.press('lfl-view', { 'data-id': 'clips' });
  assert.doesNotMatch(await desk.page(), /lfl-handed/);

  const late = boot({ 'GET /v1/lifelinks': top(), ...lists, 'POST /v1/lifelinks/n1/approve': { error: { message: 'This nomination was already answered.' } } });
  await late.page();
  await late.press('lfl-approve', { 'data-id': 'n1' });
  assert.match(await late.page(), /role="alert">This nomination was already answered\./);

  const none = boot({ 'GET /v1/lifelinks': top({ schools: [], counts: { waiting: 0, clips: 0 } }) });
  assert.match(await none.page(), /LifeLinks are for the LVLUP schools\. Your login has none of them\./);
  const down = boot({});
  assert.match(await down.page(), /role="alert">Not found\. <button type="button" class="textbtn" data-act="lfl-again">Try again/);
});

test('the desk adds a nomination: find the student, pick one of the four in the form\'s colours, write the reason, and what was typed is kept when the server refuses', async () => {
  const answers: Record<string, any> = {
    'GET /v1/lifelinks': top(), 'GET /v1/lifelinks/list waiting': { show: 'waiting', rows: [] },
    'GET /v1/lifelinks/students': { students: [{ id: 'kid-9', name: 'Dee <Dogwood>', school: 'Waunakee' }] },
    'POST /v1/lifelinks': { error: { message: 'Write a few words about what the student did.' } },
  };
  // The search box is typed into through the page's own listener.
  const calls: any[] = [];
  const fields: Record<string, any> = {};
  let typing: any = null;
  const document = { addEventListener: (_: string, fn: any) => { typing = fn; }, querySelector: (selector: string) => fields[selector] || null };
  const window: any = { document, CrmTools: { flag: () => true } };
  let fire: any = null;
  vm.runInNewContext(read('../ui/lifelinks.js'), { window, document, setTimeout: (fn: any) => { fire = fn; return 1; }, clearTimeout: () => {}, Date, Object, Math, String, Number, encodeURIComponent });
  const ctx = {
    live: true, scope: () => 'waunakee', render: () => {}, esc: (text: unknown) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    api: async (path: string, opts?: any) => {
      calls.push(JSON.parse(JSON.stringify({ path, method: opts?.method || 'GET', body: opts?.body })));
      const hit = answers[(opts?.method || 'GET') + ' ' + path.split('?')[0]] || answers[(opts?.method || 'GET') + ' ' + path.split('?')[0] + ' waiting'];
      return hit.error ? { ok: false, status: 400, body: hit } : { ok: true, status: 200, body: hit };
    },
  };
  const settle = () => new Promise(done => setImmediate(done));
  const press = async (act: string, data: Record<string, string> = {}) => { window.CrmLifeLinks.handle(act, { getAttribute: (name: string) => data[name] ?? null }, ctx); await settle(); await settle(); };
  window.CrmLifeLinks.page(ctx); await settle();
  await press('lfl-add');
  window.CrmLifeLinks.page(ctx);
  typing({ target: { value: 'de', getAttribute: (name: string) => (name === 'data-lfl-q' ? '' : null) } });
  fire(); await settle();
  assert.equal(calls.at(-1).path, '/v1/lifelinks/students?q=de&locationId=waunakee', 'the search follows the school on screen');
  await press('lfl-student', { 'data-id': 'kid-9' });
  let html = window.CrmLifeLinks.page(ctx);
  assert.match(html, /<h3>Nominate Dee &lt;Dogwood&gt;<\/h3>/);
  for (const [name, colour] of [['Community', '#b7791f'], ['Home', '#2f9e44'], ['School/Work', '#e03131'], ['Tourney', '#5f3dc4']]) {
    assert.ok(html.includes('style="--lfl:' + colour + '" data-act="lfl-cat"') && html.includes('<strong>' + name + '</strong>'), name);
  }
  assert.equal((html.match(/data-act="lfl-cat"/g) || []).length, 4);
  assert.match(html, /<label for="lfl-reason">Reason for nomination<\/label><textarea id="lfl-reason" data-lfl-reason rows="4" maxlength="600"/);
  assert.match(html, /data-act="lfl-send" disabled>Save the nomination</, 'no sending before a category is picked');
  assert.match(html, /It waits under To review like one from a family\. No message is sent\./);

  typing({ target: { value: 'Led <the> warm-up', getAttribute: (name: string) => (name === 'data-lfl-reason' ? '' : null) } });
  await press('lfl-cat', { 'data-id': 'school_work' });
  html = window.CrmLifeLinks.page(ctx);
  assert.match(html, /data-id="school_work" aria-pressed="true"/);
  assert.match(html, />Led &lt;the&gt; warm-up<\/textarea>/, 'picking a category does not empty the box');
  assert.match(html, /data-act="lfl-send">Save the nomination</);
  await press('lfl-send');
  assert.deepEqual(calls.filter(call => call.method === 'POST')[0], { path: '/v1/lifelinks', method: 'POST', body: { memberId: 'kid-9', category: 'school_work', reason: 'Led <the> warm-up' } });
  html = window.CrmLifeLinks.page(ctx);
  assert.match(html, /role="alert">Write a few words about what the student did\./);
  assert.match(html, />Led &lt;the&gt; warm-up<\/textarea>/, 'and a refusal does not empty it either');

  answers['POST /v1/lifelinks'] = { ok: true, id: 'n9', sent: false };
  await press('lfl-send');
  html = window.CrmLifeLinks.page(ctx);
  assert.match(html, /Saved\. Dee &lt;Dogwood&gt;’s nomination is waiting under To review\./);
  assert.match(html, /data-id="waiting" aria-pressed="true"/);
  assert.doesNotMatch(html, /lfl-reason/);
});
