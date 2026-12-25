/** Family holds on the live staff desk, and the hold card on a family's own page. Invented people, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bootDesk } from './live-desk-harness.ts';

const MEMBER = '00000000-0000-4000-8000-000000000001';
const HOLD = '00000000-0000-4000-8000-0000000000aa';
const flat = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const staffHold = (over: Record<string, unknown> = {}) => ({
  id: HOLD, schoolId: 'waunakee', schoolName: 'LVLUP Waunakee', memberId: MEMBER, students: [{ memberId: MEMBER, name: '<b>Lane</b> Sample' }],
  startOn: '2027-02-01', lastDay: '2027-02-28', returnOn: '2027-03-01', state: 'upcoming', changedByStaff: false, placedBy: 'Pat <i>Sample</i>', placedByEmail: 'pat@example.test',
  placedAt: '2026-12-24T18:00:00Z', withdrawnAt: null, withdrawnBy: null, gymdesk: { task: 'freeze', doneAt: null, doneBy: null }, ...over,
});

function desk(hash: string, holds: any[], answer: (path: string, body: any) => any = () => null) {
  const sent: Array<{ path: string; body: any }> = [];
  const page = bootDesk(hash, (path, body) => {
    if (body && path.includes('family-holds')) sent.push({ path, body });
    const reply = body ? answer(path, body) : null;
    if (reply) return reply;
    if (path === '/v1/me') return { status: 200, body: { role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], canFinance: true, access: { revenue: true, billing: true } } };
    if (path === '/v1/members') return { status: 200, body: { members: [{ id: MEMBER, firstName: 'Lane', lastName: 'Sample', locationId: 'waunakee', status: 'active' }] } };
    if (path === '/v1/desk/members/' + MEMBER) return { status: 200, body: { memberId: MEMBER, payments: [], attendance: [], upcoming: null } };
    if (path === '/v1/family-holds') return { status: 200, body: { holds } };
    if (path === '/v1/members/pipeline') return { status: 200, body: { rows: [], counts: {} } };
    return { status: 200, body: {} };
  });
  return { ...page, sent, text: () => flat(page.html()) };
}

test('the profile shows who placed a hold and when, and the GymDesk reminder until it is ticked', async () => {
  const page = desk('#members', [staffHold()], path => (path.endsWith('/gymdesk')
    ? { status: 200, body: { hold: staffHold({ gymdesk: { task: 'freeze', doneAt: '2026-12-25T18:00:00Z', doneBy: 'lead@example.test' } }) } } : null));
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  assert.match(page.text(), /Family holds Placed online by the family Coming up Feb 1, 2027 to Feb 28, 2027\. First day back Mar 1, 2027\./);
  assert.match(page.text(), /\(pat@example\.test\), Dec 24, 2026/);
  assert.match(page.text(), /Also freeze this student in GymDesk/);
  assert.ok(page.html().includes('Pat &lt;i&gt;Sample') && !page.html().includes('Pat <i>'));
  assert.match(page.html(), /data-act="fh-done" data-task="freeze"/);
  page.click('fh-done', { 'data-id': HOLD, 'data-task': 'freeze' });
  await page.settle();
  assert.deepEqual(page.sent, [{ path: `/v1/family-holds/${HOLD}/gymdesk`, body: { done: true, task: 'freeze' } }]);
  assert.match(page.text(), /Frozen in GymDesk\. Ticked by lead@example\.test, Dec 25, 2026/);
  assert.doesNotMatch(page.text(), /Also freeze this student/);
});

test('staff change the return date or cancel, after one more look, and a refusal stays on screen', async () => {
  let reply: any = { status: 409, body: { error: { message: 'Another hold on this membership is in the way.' } } };
  const holds = [staffHold({ gymdesk: null })];
  const page = desk('#members', holds, () => reply);
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  page.click('fh-date', { 'data-id': HOLD });
  page.fields['fh-return'] = '2027-04-01';
  page.click('fh-save', { 'data-id': HOLD });
  await page.settle();
  assert.deepEqual(page.sent.at(-1), { path: `/v1/family-holds/${HOLD}/change`, body: { returnOn: '2027-04-01' } });
  assert.match(page.text(), /Another hold on this membership is in the way/);
  delete page.fields['fh-return'];
  page.click('fh-cancel', { 'data-id': HOLD });
  assert.match(page.text(), /Cancel this hold\?.*The family is not told automatically/);
  reply = { status: 200, body: { hold: staffHold({ state: 'withdrawn', gymdesk: null, withdrawnAt: '2026-12-25T18:00:00Z', withdrawnBy: 'lead@example.test' }) } };
  holds[0] = reply.body.hold;
  page.click('fh-save', { 'data-id': HOLD });
  await page.settle();
  assert.deepEqual(page.sent.at(-1)!.body, { cancel: true });
  assert.match(page.text(), /Earlier family holds \(1\).*Taken back by lead@example\.test/);
});

test('with a freeze to do in GymDesk, staff are told the dates there do not follow', async () => {
  let reply: any = null;
  const holds = [staffHold()];
  const page = desk('#members', holds, () => reply);
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  page.click('fh-date', { 'data-id': HOLD });
  assert.match(page.text(), /Change the dates in GymDesk too\. The payment there does not move by itself\./);
  assert.doesNotMatch(page.text(), /The next payment moves with it/);
  page.click('fh-close', { 'data-id': HOLD });
  page.click('fh-cancel', { 'data-id': HOLD });
  assert.match(page.text(), /Take the freeze off in GymDesk too, if it is on\./);
  assert.doesNotMatch(page.text(), /Payments go back to their old dates/);
  page.click('fh-close', { 'data-id': HOLD });
  // The family took it back while this page was open. The tick is refused and the page catches up.
  holds[0] = staffHold({ state: 'withdrawn', gymdesk: { task: 'unfreeze', doneAt: null, doneBy: null } });
  reply = { status: 409, body: { error: { code: 'taken_back', message: 'This hold was taken back.' } } };
  page.click('fh-done', { 'data-id': HOLD, 'data-task': 'freeze' });
  await page.settle();
  await page.settle();
  assert.match(page.text(), /Take the freeze off in GymDesk This hold was taken back\. If you already froze this student in GymDesk, take the freeze off there\./);
  assert.match(page.html(), /data-act="fh-done" data-task="unfreeze"/);
});

test('staff see when the payment does not follow the new date', async () => {
  const note = 'The next payment stays on March 20, 2027, because staff picked that day by hand. Move it if that should change too.';
  const page = desk('#members', [staffHold({ gymdesk: null })], () => ({ status: 200, body: { hold: staffHold({ gymdesk: null, changedByStaff: true }), note } }));
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  page.click('fh-date', { 'data-id': HOLD });
  assert.match(page.text(), /The next payment moves with it/);
  page.fields['fh-return'] = '2027-02-20';
  page.click('fh-save', { 'data-id': HOLD });
  await page.settle();
  assert.ok(page.text().includes('Nothing was charged. ' + note), page.text().slice(-600));
});

test('the pipeline lists them under On Hold and reminds about GymDesk on the other stages', async () => {
  const page = desk('#pipeline', [staffHold(), staffHold({ id: 'x', gymdesk: null })]);
  await page.settle();
  page.click('pipe-bucket', { 'data-bucket': 'active' });
  await page.settle();
  assert.match(page.text(), /1 family hold still needs a change in GymDesk/);
  page.click('pipe-bucket', { 'data-bucket': 'hold' });
  await page.settle();
  assert.match(page.text(), /Placed online by families/);
  assert.equal(page.html().split('class="card family-hold"').length - 1, 2);
});

// ---- The family's own page --------------------------------------------------

const student = (over: Record<string, unknown> = {}) => ({
  memberId: MEMBER, firstName: 'Lane <x>', name: 'Lane Sample', schoolId: 'waunakee', canHold: true, why: null, message: null, earliestStartOn: '2027-01-08', latestStartOn: '2028-01-01', together: [], holds: [], ...over,
});
const familyPage = (over: Record<string, unknown> = {}, school: Record<string, unknown> = {}) => ({
  readOnly: false, today: '2027-01-01', students: [student()],
  schools: [{ id: 'waunakee', name: 'Waunakee', familyHolds: true, rules: { minMonths: 1, maxDays: 70, noticeDays: 7, perYear: 1, cycleDays: 70 }, email: 'waunakee@example.test', cancelNoticeDays: 30, ...school }], ...over,
});
const upcoming = { id: HOLD, students: [{ memberId: MEMBER, firstName: 'Lane' }], startOn: '2027-02-01', lastDay: '2027-02-28', returnOn: '2027-03-01', state: 'upcoming', placedBy: 'you', placedByName: 'Pat', canWithdraw: true, takeBack: 'Payments go back to their old dates.', payments: 'paused' };

function family(answers: (path: string, body?: any) => { status: number; body: any }, live = true) {
  const fields: Record<string, string> = {};
  const sent: Array<{ path: string; body: any }> = [];
  const toasts: string[] = [];
  const copied: string[] = [];
  const context: Record<string, any> = {
    document: { getElementById: (id: string) => (id in fields ? { value: fields[id] } : null) }, navigator: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
    encodeURIComponent, Promise, Date, Array, Object, String,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('../ui/my-hold.js', import.meta.url), 'utf8'), context);
  const ctx = {
    esc: (text: unknown) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    live, today: '2027-01-01', who: { id: MEMBER, first: 'Lane', last: 'Sample' }, render() {}, toast: (_tone: string, text: string) => toasts.push(text),
    api: async (path: string, init?: { body: any }) => {
      if (init) sent.push({ path, body: JSON.parse(JSON.stringify(init.body)) });
      const res = answers(path, init?.body);
      return { ok: res.status < 300, ...res };
    },
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return {
    fields, sent, toasts, copied, settle, html: () => context.CrmMyHold.html(ctx) as string, text: () => flat(context.CrmMyHold.html(ctx)),
    load: async () => { context.CrmMyHold.load(ctx); await settle(); },
    click: async (act: string, attrs: Record<string, string> = {}) => { context.CrmMyHold.handle(act, { getAttribute: (name: string) => attrs[name] ?? null }, ctx); await settle(); },
  };
}

test('a parent picks dates, sees exactly what changes, confirms once, and can take it back', async () => {
  const text = { payments: ['Nothing is charged on February 5, 2027.', 'The next payment is $179.00 on March 5, 2027.'], stops: ['Lane cannot book classes.'], keeps: ['Anything you already owe is still due.'] };
  const page = family((path) => {
    if (path === '/v1/me/holds/preview') return { status: 200, body: { preview: { startOn: '2027-02-01', lastDay: '2027-02-28', returnOn: '2027-03-01', students: [{ firstName: 'Lane' }], text } } };
    if (path === `/v1/me/holds/${HOLD}/withdraw`) return { status: 200, body: { ...familyPage(), message: 'The hold is taken back.' } };
    return { status: 200, body: sentOnce ? { ...familyPage({ students: [student({ holds: [upcoming], canHold: false, message: null })] }), message: 'Your hold is saved.' } : familyPage() };
  });
  let sentOnce = false;
  await page.load();
  assert.match(page.text(), /Put membership on hold/);
  assert.match(page.text(), /One hold each calendar year, from one month to 10 weeks\. Ask at least 7 days ahead\./);
  assert.ok(page.html().includes('Lane &lt;x&gt;') && !page.html().includes('<x>'));
  await page.click('mh-open', { 'data-member': MEMBER });
  assert.match(page.html(), /id="mh-start" min="2027-01-08" max="2028-01-01"/);
  assert.match(page.text(), /1 month One testing cycle \(up to 10 weeks\) Until a day I pick/);
  await page.click('mh-length', { 'data-value': 'date' });
  await page.click('mh-next');
  assert.match(page.text(), /Pick the first day back/);
  assert.equal(page.sent.length, 0);
  page.fields['mh-start'] = '2027-02-01';
  page.fields['mh-return'] = '2027-03-01';
  await page.click('mh-next');
  assert.deepEqual(page.sent, [{ path: '/v1/me/holds/preview', body: { memberId: MEMBER, startOn: '2027-02-01', length: 'date', returnOn: '2027-03-01' } }]);
  assert.match(page.text(), /First day back: March 1, 2027 Payments Nothing is charged on February 5, 2027\. The next payment is \$179\.00 on March 5, 2027\. What stops Lane cannot book classes\./);
  sentOnce = true;
  await page.click('mh-save');
  assert.equal(page.sent.at(-1)!.path, '/v1/me/holds');
  assert.deepEqual(page.toasts, ['Your hold is saved.']);
  assert.match(page.text(), /Hold starts February 1, 2027.*To come back early, make a hold longer, or ask for another one, email us at waunakee@example\.test/);
  await page.click('mh-back', { 'data-id': HOLD, 'data-member': MEMBER });
  assert.match(page.text(), /Take this hold back\? Payments go back to their old dates/);
  assert.equal(page.sent.length, 2, 'asked once more first');
  await page.click('mh-back-yes');
  assert.equal(page.sent.at(-1)!.path, `/v1/me/holds/${HOLD}/withdraw`);
  assert.equal(page.toasts.at(-1), 'The hold is taken back.');
  assert.match(page.text(), /Put membership on hold/);
});

test('cancelling is an address to write to, with a copy button and the notice, and never a button that cancels', async () => {
  const page = family(() => ({ status: 200, body: familyPage() }));
  await page.load();
  assert.match(page.text(), /To cancel your membership, email us at: waunakee@example\.test Copy We need 30 days’ notice/);
  assert.doesNotMatch(page.html(), /mailto:|href=/);
  await page.click('mh-copy', { 'data-id': 'waunakee' });
  assert.deepEqual(page.copied, ['waunakee@example.test']);
  const none = family(() => ({ status: 200, body: familyPage({}, { email: null }) }));
  await none.load();
  assert.match(none.text(), /Ask the front desk for the email address/);
  const acts = [...readFileSync(new URL('../ui/my-hold.js', import.meta.url), 'utf8').matchAll(/data-act="([a-z-]+)/g)].map(row => row[1]);
  assert.deepEqual(acts.filter(act => /cancel/.test(act)), []);
});

test('a refusal is shown, a staff view cannot place one, and nothing is promised while the school has work to do', async () => {
  const no = family((path) => (path.endsWith('/preview') ? { status: 409, body: { error: { message: 'Lane has already used the hold for 2027.' } } } : { status: 200, body: familyPage() }));
  await no.load();
  await no.click('mh-open', { 'data-member': MEMBER });
  no.fields['mh-start'] = '2027-02-01';
  await no.click('mh-next');
  assert.match(no.text(), /Lane has already used the hold for 2027/);
  const view = family(() => ({ status: 200, body: familyPage({ readOnly: true, students: [student({ holds: [{ ...upcoming, payments: 'waiting' }] })] }) }));
  await view.load();
  assert.doesNotMatch(view.html(), /mh-open|mh-back/);
  assert.match(view.text(), /The school still has to pause your payments and will confirm it with you/);
  await view.click('mh-open', { 'data-member': MEMBER });
  assert.equal(view.sent.length, 0);
  // Off at this school: only the address.
  const off = family(() => ({ status: 200, body: familyPage({ students: [student({ canHold: false, why: 'off', message: 'Email us at waunakee@example.test to put this membership on hold.' })] }, { familyHolds: false }) }));
  await off.load();
  assert.doesNotMatch(off.html(), /mh-open/);
  assert.match(off.text(), /Email us at waunakee@example\.test to put this membership on hold/);
  // An adult without a date of birth on file cannot place one, and still sees how to cancel.
  const undated = family(() => ({ status: 200, body: familyPage({ students: [student({ canHold: false, why: 'age_unknown', message: 'We do not have your date of birth.' })] }) }));
  await undated.load();
  assert.doesNotMatch(undated.html(), /mh-open/);
  assert.match(undated.text(), /We do not have your date of birth\..*To cancel your membership, email us at: waunakee@example\.test/);
  // A child's own login sees nothing here.
  const child = family(() => ({ status: 403, body: { error: { code: 'guardian_only', message: 'x' } } }));
  await child.load();
  assert.equal(child.html(), '');
});

test('the practice page never says a hold was saved', async () => {
  const page = family(() => { throw new Error('no request in practice'); }, false);
  assert.match(page.text(), /Put membership on hold/);
  await page.click('mh-open', { 'data-member': MEMBER });
  await page.click('mh-next');
  assert.match(page.text(), /This is practice, so no real payment is shown here/);
  await page.click('mh-save');
  assert.match(page.text(), /This is practice\. Nothing was saved/);
  assert.deepEqual(page.toasts, []);
});

test('an instructor sees on hold and the day back, and not the family holds card', async () => {
  const asked: string[] = [];
  const page = bootDesk('#members', path => {
    asked.push(path);
    if (path === '/v1/me') return { status: 200, body: { role: 'staff', platformRole: 'coach', email: 'coach@example.test', locationIds: ['waunakee'], access: null } };
    if (path === '/v1/members') return { status: 200, body: { members: [{ id: MEMBER, firstName: 'Lane', lastName: 'Sample', locationId: 'waunakee', status: 'active' }] } };
    if (path === '/v1/desk/members/' + MEMBER) return { status: 200, body: { memberId: MEMBER, canSeeMoney: false, canSeeFamilyHolds: false, payments: [], attendance: [], upcoming: null, profile: { status: 'hold', holdReason: '', holdResumeOn: '2027-03-01' } } };
    // What the server answers. The desk may ask once for the list, before it knows who signed in.
    if (path === '/v1/family-holds') return { status: 403, body: { error: { code: 'forbidden', message: 'An instructor login cannot open family holds.' } } };
    return { status: 200, body: path === '/v1/members/pipeline' ? { rows: [], counts: {} } : {} };
  });
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  const text = flat(page.html());
  assert.match(text, /on hold/);
  assert.match(text, /Status On hold/);
  assert.match(text, /Hold back Mar 1, 2027/);
  assert.doesNotMatch(text, /Family holds|GymDesk may still|Change the return date|Next payment/);
  assert.doesNotMatch(text, /family holds did not load/i, 'a refusal is not shown as an error');
  assert.ok(asked.filter(path => path.startsWith('/v1/family-holds')).length <= 1, 'and the profile does not ask for them');
});
