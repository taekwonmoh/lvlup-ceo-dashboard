/** A lead's own profile on the live desk, with a stubbed server: how it opens, what Back does, and the saves. Invented people. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { full, ok, stage } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const LEE = '00000000-0000-4000-8000-0000000000f1';
const profile = (over: Record<string, unknown> = {}, can: Record<string, boolean> = {}) => ({
  lead: {
    id: 'l1', locationId: 'waunakee', school: 'LVLUP Waunakee', side: 'lvlup', stage: 'new', stageLabel: 'New lead', name: 'Nia Fox', unnamed: false,
    studentName: 'Nia Fox', studentFirst: 'Nia', studentLast: 'Fox', parentName: 'Lee Fox', parentFirst: 'Lee', parentLast: 'Fox',
    birthDate: null, age: 7, ageFrom: 'typed', ageText: null, email: 'lee@example.test', secondaryEmail: null, phone: '+16085550111',
    source: 'gymdesk_visitor', sourceLabel: 'GymDesk sign-up', sourceGroup: 'gymdesk', createdAt: '2027-01-02T16:00:00.000Z', created: 'Sat, Jan 2 at 10:00 AM',
    trialOn: null, memberId: null, mergedInto: null, mergedFrom: [], ...over,
  },
  tags: [{ id: 't1', name: 'Summer camp', color: null }],
  notes: [{ id: 'n1', body: 'Called on Monday.', at: null, when: 'Mon, Jan 4 at 3:00 PM', by: 'Robin' }],
  firstClass: { bookingId: 'b1', title: 'Tigers', startsAt: '2027-01-09T16:00:00.000Z', when: 'Sat, Jan 9 at 10:00 AM', school: 'LVLUP Waunakee', locationId: 'waunakee', mark: 'ahead' },
  requests: [],
  history: [{ at: null, when: 'Sat, Jan 2 at 10:00 AM', what: 'Came in as a lead. Source: GymDesk sign-up.', by: null }],
  messages: [
    { id: 'in_1', direction: 'received', channel: 'sms', at: '', when: 'Mon, Jan 4 at 9:00 AM', subject: null, body: 'Is there a uniform?', kind: null, status: 'Received' },
    { id: 'out_1', direction: 'sent', channel: 'email', at: '', when: 'Sat, Jan 2 at 10:01 AM', subject: null, body: null, kind: 'First class confirmation', status: 'Sent' },
  ],
  can: { contact: true, edit: false, note: false, message: true, ...can },
});

async function desk(hash: string, body: () => unknown, extra: (sent: Sent, query: URLSearchParams) => Reply | undefined = () => undefined, width = 1280) {
  stage('leads');
  const asked: string[] = [];
  const page = await openDesk(hash, full, (sent, query) => {
    const other = extra(sent, query);
    if (other) return other;
    // The lists under /v1/leads (events, first classes, duplicates, options) are not a profile.
    if (/^\/v1\/leads\/(?!events$|first-classes$|duplicates$|options$|merge$)[^/]+(\/notes)?$/.test(sent.path)) { asked.push(`${sent.method} ${sent.path}`); return ok(body(), sent.method === 'POST' ? 201 : 200); }
    return undefined;
  }, width);
  return { ...page, asked };
}

test('a tap on a lead card opens the profile, and Back closes it and leaves the list where it was', async () => {
  const page = await desk('#leads', () => profile());
  assert.match(page.html(), /data-act="lead-pick" data-kind="lead" data-id="l1"/);
  await page.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  assert.deepEqual(page.asked, ['GET /v1/leads/l1']);
  assert.equal(page.where(), '#lead/l1');
  assert.match(page.html(), /class="drawer lead-drawer"/);
  const text = page.text();
  assert.match(text, /Nia Fox/);
  assert.match(text, /Student Nia Fox/);
  assert.match(text, /Parent Lee Fox/);
  assert.match(text, /Date of birth 7 years old No date of birth yet\./);
  assert.match(text, /Email lee@example\.test/);
  assert.match(text, /Phone \(608\) 555-0111/);
  assert.match(text, /School LVLUP Waunakee/);
  assert.match(text, /Source GymDesk sign-up/);
  assert.match(text, /Stage New lead/);
  assert.match(text, /Summer camp/);
  assert.match(text, /First class Tigers Sat, Jan 9 at 10:00 AM · LVLUP Waunakee Coming up\./);
  assert.match(text, /Called on Monday\. Robin · Mon, Jan 4 at 3:00 PM/);
  assert.match(text, /They wrote · Text · Mon, Jan 4 at 9:00 AM Is there a uniform\?/);
  assert.match(text, /We sent · Email · Sat, Jan 2 at 10:01 AM First class confirmation/);
  assert.match(text, /Came in as a lead\. Source: GymDesk sign-up\./);
  assert.doesNotMatch(page.html(), /gymdesk_visitor/, 'no raw label');
  assert.doesNotMatch(page.html(), /data-act="lp-edit"|id="lp-note"/, 'nothing to save while the switch is off');

  page.back();
  await page.settle();
  assert.equal(page.where(), '#leads');
  assert.doesNotMatch(page.html(), /lead-drawer/);
  assert.match(page.html(), /pipe-card/);
});

test('Close is the same as Back, so the two never pile up', async () => {
  const page = await desk('#leads', () => profile());
  const deep = page.depth();
  await page.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  assert.equal(page.depth(), deep + 1);
  await page.click('close');
  assert.doesNotMatch(page.html(), /lead-drawer/);
  assert.equal(page.where(), '#leads');
  assert.equal(page.depth(), deep);
});

test('a lead picked in Find opens the profile over the page that was there', async () => {
  const hit = { id: LEE, kind: 'lead', name: 'Zoe Fox', locationId: 'verona', status: 'trial_booked', rank: null, age: 7, parent: 'Lee Fox' };
  const page = await desk('#today', () => profile({ id: LEE, name: 'Zoe Fox', studentName: 'Zoe Fox' }), call => call.path === '/v1/members/search' ? ok({ members: [hit] }) : undefined);
  page.click('cmd-open'); page.typeInto('cmd-q', 'zoe'); await page.settle();
  page.press('Enter');
  await page.settle();
  assert.deepEqual(page.asked, [`GET /v1/leads/${LEE}`]);
  assert.match(page.html(), /class="drawer lead-drawer"[\s\S]*Zoe Fox/);
  assert.doesNotMatch(page.html(), /class="cmd-layer"/);
  assert.equal(page.where(), `#lead/${LEE}`);
  page.back();
  await page.settle();
  assert.equal(page.where(), '#today');
  assert.doesNotMatch(page.html(), /lead-drawer/);
});

test('a lead opened from Find is never put on top of a list it is not in', async () => {
  const hit = { id: LEE, kind: 'lead', name: 'Zoe Fox', locationId: 'verona', status: 'trial_booked', rank: null, age: 7, parent: 'Lee Fox' };
  const page = await desk('#today', () => profile({ id: LEE, name: 'Zoe Fox' }), call => call.path === '/v1/members/search' ? ok({ members: [hit] }) : undefined);
  page.click('cmd-open'); page.typeInto('cmd-q', 'zoe'); await page.settle();
  await page.click('cmd-go', { 'data-kind': 'lead', 'data-id': LEE });
  await page.click('close');
  stage('trials');
  await page.click('member-stage', { 'data-stage': 'trials' });
  assert.equal(page.where(), '#trials');
  assert.doesNotMatch(page.html(), /Zoe Fox/, 'only the rows the server listed');
  assert.equal((page.html().match(/class="card pipe-card/g) || []).length, 1);
  stage('leads');
});

test('on an iPad on its side the profile opens beside the list', async () => {
  const page = await desk('#leads', () => profile(), undefined, 1180);
  await page.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  assert.match(page.html(), /ipad-split-detail[\s\S]*class="lead-profile" data-lead="l1"/);
  assert.doesNotMatch(page.html(), /lead-drawer/);
  assert.match(page.html(), /pipe-card on/);
});

test('with the switch on, Edit sends only what was changed, and the page shows what was saved', async () => {
  let now = profile({}, { edit: true, note: true });
  const page = await desk('#leads', () => now);
  await page.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  await page.click('lp-edit');
  assert.match(page.html(), /id="lp-studentFirst" value="Nia"/);
  assert.match(page.html(), /id="lp-birthDate" value="" type="date"/);
  assert.match(page.html(), /id="lp-age" value="7"/);
  page.typeInto('lp-birthDate', '2019-05-06');
  page.typeInto('lp-email', 'lee.fox@example.test');
  await page.settle();
  assert.doesNotMatch(page.html(), /id="lp-age"/, 'the age box leaves when there is a date');
  now = profile({ birthDate: '2019-05-06', age: 7, ageFrom: 'birthDate', email: 'lee.fox@example.test' }, { edit: true, note: true });
  await page.click('lp-save');
  assert.deepEqual(page.sent.filter(row => row.method === 'PATCH').map(row => [row.path, row.body]), [['/v1/leads/l1', { birthDate: '2019-05-06', email: 'lee.fox@example.test' }]]);
  assert.match(page.text(), /Date of birth May 6, 2019 7 years old/);
  assert.match(page.text(), /Email lee\.fox@example\.test/);
  assert.doesNotMatch(page.html(), /data-lp-form/);
});

test('a refused save says why in plain words and keeps what was typed', async () => {
  const page = await desk('#leads', () => profile({}, { edit: true }), call => call.method === 'PATCH' ? { status: 400, body: { error: { code: 'bad_email', message: 'That email does not look right.' } } } : undefined);
  await page.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  await page.click('lp-edit');
  page.typeInto('lp-email', 'nope');
  await page.click('lp-save');
  assert.match(page.html(), /role="alert">That email does not look right\./);
  assert.match(page.html(), /id="lp-email" value="nope"/);
});

test('a note is saved from the profile, and closing a lead asks first on the page', async () => {
  const page = await desk('#leads', () => profile({}, { edit: true, note: true }));
  await page.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  await page.click('lp-note-save');
  assert.match(page.html(), /Write the note first\./);
  page.typeInto('lp-note', 'Wants Saturday.');
  await page.click('lp-note-save');
  assert.deepEqual(page.posts('/v1/leads/l1/notes').map(row => row.body), [{ body: 'Wants Saturday.' }]);
  await page.click('lp-close-ask');
  assert.match(page.text(), /Close this lead\? It leaves the Leads list\. You can open it again later\./);
  assert.equal(page.sent.filter(row => row.method === 'PATCH').length, 0);
  await page.click('lp-close-yes');
  assert.deepEqual(page.sent.filter(row => row.method === 'PATCH').map(row => row.body), [{ closed: true }]);
});

test('Message opens the message window with the lead, the way a class list does', async () => {
  const page = await desk('#leads', () => profile());
  await page.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  assert.match(page.html(), /data-act="lp-message"/);
  await page.click('lp-message');
  assert.match(page.html(), /Nia Fox \(parent Lee Fox\)/);
  assert.equal(page.sent.filter(row => /messages|broadcast|outbound/.test(row.path)).length, 0, 'nothing is sent by opening it');
});

test('a lead that cannot be opened says so, and a merged lead points at the one that was kept', async () => {
  const gone = await desk('#leads', () => ({}), call => call.path === '/v1/leads/l1' ? { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } } : undefined);
  await gone.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  assert.match(gone.text(), /This lead could not be opened with your login\./);
  const merged = await desk('#leads', () => profile({ stage: 'merged', stageLabel: 'Merged into another lead', mergedInto: { id: 'l2', name: 'Nia Fox' } }));
  await merged.click('lead-pick', { 'data-id': 'l1', 'data-kind': 'lead' });
  assert.match(merged.text(), /This lead was merged into Nia Fox\. Nothing was deleted\./);
  assert.doesNotMatch(merged.html(), /data-act="lp-message"|data-act="lp-enroll"/);
  await merged.click('lp-open', { 'data-id': 'l2' });
  assert.deepEqual(merged.asked, ['GET /v1/leads/l1', 'GET /v1/leads/l2']);
});
