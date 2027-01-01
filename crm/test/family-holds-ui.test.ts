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

function desk(hash: string, holds: any[], answer: (path: string, body: any) => any = () => null, pipeline: any = { rows: [], counts: {} }) {
  const sent: Array<{ path: string; body: any }> = [];
  const page = bootDesk(hash, (path, body) => {
    if (body && path.includes('family-holds')) sent.push({ path, body });
    const reply = body ? answer(path, body) : null;
    if (reply) return reply;
    if (path === '/v1/me') return { status: 200, body: { role: 'staff', email: 'lead@example.test', locationIds: ['waunakee'], canFinance: true, access: { revenue: true, billing: true } } };
    if (path === '/v1/members') return { status: 200, body: { members: [{ id: MEMBER, firstName: 'Lane', lastName: 'Sample', locationId: 'waunakee', status: 'active' }] } };
    if (path === '/v1/desk/members/' + MEMBER) return { status: 200, body: { memberId: MEMBER, payments: [], attendance: [], upcoming: null } };
    if (path === '/v1/family-holds') return { status: 200, body: { holds } };
    if (path === '/v1/members/pipeline') return { status: 200, body: pipeline };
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
  reply = { status: 200, body: { hold: staffHold({ state: 'withdrawn', gymdesk: null, withdrawnAt: '2026-12-25T18:00:00Z', withdrawnBy: 'lead@example.test', canceledBySchool: true, changedByStaff: true, startOn: '2027-02-01', lastDay: '2027-03-31' }) } };
  holds[0] = reply.body.hold;
  page.click('fh-save', { 'data-id': HOLD });
  await page.settle();
  assert.deepEqual(page.sent.at(-1)!.body, { cancel: true });
  assert.match(page.text(), /Earlier family holds \(1\) Placed online by the family Canceled It was set for Feb 1, 2027 to Mar 31, 2027\. Staff changed the dates\..* Canceled by lead@example\.test on Dec 25, 2026\./);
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
  assert.match(page.text(), /Take the freeze off in GymDesk This hold was taken back\. If you already froze this student in GymDesk for Feb 1, 2027 to Feb 28, 2027, take that freeze off there\./);
  assert.match(page.html(), /data-act="fh-done" data-task="unfreeze"/);
});

test('one job in GymDesk at a time: the hold that counts first, and the earlier freeze is part of it', async () => {
  const freeze = { task: 'freeze', doneAt: null, doneBy: null, frozenBefore: false, earlier: true, keep: null };
  const earlier = staffHold({ id: 'old', state: 'withdrawn', startOn: '2027-01-10', lastDay: '2027-02-09', withdrawnAt: '2026-12-25T18:00:00Z', withdrawnBy: 'pat@example.test', gymdesk: null });
  const holds = [staffHold({ startOn: '2027-02-05', lastDay: '2027-03-04', gymdesk: freeze }), earlier];
  const page = desk('#members', holds);
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  assert.match(page.text(), /Family holds Placed online by the family Coming up .*Also freeze this student in GymDesk .* An earlier hold was taken back\. Keep only the freeze for Feb 5, 2027 to Mar 4, 2027\. Done in GymDesk.*Earlier family holds \(1\)/);
  assert.doesNotMatch(page.text(), /Take the freeze off/);
  // The other way round: only the later hold comes off.
  const off = desk('#members', [staffHold(), staffHold({ id: 'later', state: 'withdrawn', startOn: '2028-02-01', lastDay: '2028-02-29', gymdesk: { task: 'unfreeze', doneAt: null, doneBy: null, keep: { startOn: '2027-02-01', lastDay: '2027-02-28' } } })]);
  await off.settle();
  off.click('open', { 'data-id': MEMBER });
  await off.settle();
  assert.match(off.text(), /in GymDesk for Feb 1, 2028 to Feb 29, 2028, take that freeze off there\. Keep the freeze for Feb 1, 2027 to Feb 28, 2027\./);
});

test('a freeze that was ticked before the dates changed is changed, not placed again', async () => {
  const page = desk('#members', [staffHold({ lastDay: '2027-05-18', returnOn: '2027-05-19', changedByStaff: true, gymdesk: { task: 'freeze', doneAt: null, doneBy: null, frozenBefore: true, earlier: false, keep: null } })]);
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  assert.match(page.text(), /Change the freeze in GymDesk to end May 18, 2027 The dates changed after this student was frozen there\. Then tell the family the new dates\. Done in GymDesk/);
  assert.doesNotMatch(page.text(), /Also freeze this student/);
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

test('a student whose family put them on hold is under On Hold, with a day back and without Resume', async () => {
  const open = async (holds: any[], rows: any[]) => {
    const page = desk('#pipeline', holds, () => null, { rows, counts: { active: 4, hold: rows.length }, status: 'hold' });
    await page.settle();
    page.click('pipe-bucket', { 'data-bucket': 'hold' });
    await page.settle();
    await page.settle();
    return page;
  };
  const page = await open([staffHold({ state: 'now', gymdesk: null })], [{ kind: 'member', id: MEMBER, locationId: 'waunakee', status: 'hold', familyHold: true, name: 'Lane Sample', holdResumeOn: '2027-03-01' }]);
  assert.match(page.text(), /On Hold 1 .*Placed online by families .*Everyone on hold today Lane Sample .*placed online by the family · resumes .* Cancel membership/);
  assert.doesNotMatch(page.html(), /data-tx="resume"/);
  assert.doesNotMatch(page.text(), /No one/);
  // Coming up, and nobody away yet.
  assert.match((await open([staffHold({ gymdesk: null })], [])).text(), /Everyone on hold today No one is on hold today\./);
  assert.match((await open([], [])).text(), /No one in this stage\./);
});

// ---- The family's own page --------------------------------------------------

const student = (over: Record<string, unknown> = {}) => ({
  memberId: MEMBER, firstName: 'Lane <x>', name: 'Lane Sample', schoolId: 'waunakee', canHold: true, why: null, message: null, earliestStartOn: '2027-01-08', latestStartOn: '2028-01-01', together: [], holds: [], ...over,
});
const familyPage = (over: Record<string, unknown> = {}, school: Record<string, unknown> = {}) => ({
  readOnly: false, today: '2027-01-01', students: [student()],
  schools: [{ id: 'waunakee', name: 'Waunakee', familyHolds: true, rules: { minMonths: 1, maxDays: 70, noticeDays: 7, perYear: 1, cycleDays: 70 }, email: 'waunakee@example.test', cancelNoticeDays: 0, ...school }], ...over,
});
const upcoming = { id: HOLD, students: [{ memberId: MEMBER, firstName: 'Lane' }], startOn: '2027-02-01', lastDay: '2027-02-28', returnOn: '2027-03-01', state: 'upcoming', placedBy: 'you', placedByName: 'Pat', canWithdraw: true, takeBack: 'Payments go back to their old dates.', payments: 'paused' };

function family(answers: (path: string, body?: any) => { status: number; body: any }, live = true, school = 'waunakee') {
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
    live, today: '2027-01-01', who: { id: MEMBER, first: 'Lane', last: 'Sample', school }, render() {}, toast: (_tone: string, text: string) => toasts.push(text),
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
  assert.match(page.text(), /1 month One testing cycle \(10 weeks\) Until a day I pick/);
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
  assert.match(page.text(), /To cancel your membership, email us at: waunakee@example\.test Copy/);
  assert.match(page.text(), /You can cancel anytime/);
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

test('Go Ninja: a family with nothing here sees no heading and no error', async () => {
  const none = family(() => ({ status: 200, body: familyPage({ students: [], schools: [] }) }), true, 'goninjaW');
  await none.load();
  assert.equal(none.html(), '');
  const broken = family(() => ({ status: 500, body: {} }), true, 'goninjaV');
  await broken.load();
  assert.equal(broken.html(), '');
  assert.equal(family(() => ({ status: 200, body: {} }), false, 'goninjaW').html(), '');
  // With a child in each program, the LVLUP child is the only one there.
  const two = family(() => ({ status: 200, body: familyPage({ students: [student({ memberId: 'other', firstName: 'Ana' })] }) }), true, 'goninjaW');
  await two.load();
  assert.match(two.text(), /Ana/);
  assert.doesNotMatch(two.text(), /Lane/);
});

test('with holds off and no address saved there is nothing to show, and a hold already there still is', async () => {
  const off = (over: Record<string, unknown> = {}, school: Record<string, unknown> = {}) => family(() => ({ status: 200, body: familyPage({ students: [student({ canHold: false, why: 'off', message: 'Email the school to put this membership on hold.', ...over })] }, { familyHolds: false, email: null, ...school }) }));
  const bare = off();
  assert.equal(bare.html(), '');
  await bare.load();
  assert.equal(bare.html(), '');
  const held = off({ holds: [upcoming] });
  await held.load();
  assert.match(held.text(), /Hold starts February 1, 2027/);
  assert.doesNotMatch(held.text(), /Ask the front desk for the email address/);
  const address = off({}, { email: 'waunakee@example.test' });
  await address.load();
  assert.match(address.text(), /To cancel your membership, email us at: waunakee@example\.test/);
});

test('the address is said once, and a second hold is asked for by email only when the button is not there', async () => {
  const shown = async (over: Record<string, unknown>) => { const page = family(() => ({ status: 200, body: familyPage({ students: [student({ holds: [upcoming], ...over })] }) })); await page.load(); return page.text(); };
  const used = await shown({ canHold: false, why: 'year_used', message: 'This is Lane’s one hold for 2027.' });
  assert.match(used, /This is Lane’s one hold for 2027\. To come back early, make a hold longer, or ask for another one, email us at waunakee@example\.test\./);
  const next = await shown({ message: 'The next hold can start on January 1, 2028.' });
  assert.match(next, /Put membership on hold To come back early or make a hold longer, email us at waunakee@example\.test\./);
  assert.doesNotMatch(next, /ask for another/);
  assert.doesNotMatch(await shown({ canHold: false, message: 'There is no hold left.', holds: [{ ...upcoming, state: 'over' }] }), /To come back early/);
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
    if (path === '/v1/family-holds') return { status: 403, body: { error: { code: 'forbidden', message: 'An instructor login cannot open family holds.' } } };
    return { status: 200, body: path === '/v1/members/pipeline' ? { rows: [], counts: {} } : {} };
  });
  await page.settle();
  page.click('open', { 'data-id': MEMBER });
  await page.settle();
  const text = flat(page.html());
  assert.match(text, /Lane Sample On hold/);
  assert.match(text, /Status On hold/);
  assert.match(text, /Hold back Mar 1, 2027/);
  assert.doesNotMatch(text, /Family holds|GymDesk may still|Change the return date|Next payment/);
  assert.doesNotMatch(text, /family holds did not load/i, 'a refusal is not shown as an error');
  assert.equal(asked.some(path => path.startsWith('/v1/family-holds')), false, 'and the desk does not ask for them');
});
