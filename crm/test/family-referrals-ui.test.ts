/** The staff side of family referral links, in a pretend page. Off draws nothing. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const LEAD = { id: 'lead-1', locationId: 'waunakee' }, KID = { id: 'kid-1', school: 'waunakee' };
const FROM = { familyId: 'fam-1', memberId: 'kid-1', name: 'Pat Alder', students: 'Ana', school: 'Waunakee' };
const row = (over = {}) => ({
  id: 'a1', status: 'placed', needsLook: false, why: null, from: FROM, to: { familyId: 'fam-2', memberId: 'kid-2', name: 'Fran <b>Fox', students: 'Finn', school: 'Waunakee' }, school: 'Waunakee', staffPicked: false,
  joinedOn: '2027-02-03', firstPayment: 'Paid February 3', payments: 1, free: [{ dueOn: '2027-02-15', day: 'February 15', used: false }], can: { confirm: false, decline: true, sender: true, student: true, seen: false }, ...over,
});

async function boot(answers: Record<string, any>) {
  const calls: Array<{ path: string; body?: any }> = [];
  const listeners: Record<string, (event: any) => void> = {};
  const document = { addEventListener: (name: string, run: any) => { listeners[name] = run; }, querySelector: () => null };
  const window: any = { document, navigator: {} };
  vm.runInNewContext(read('../ui/referrals.js'), { window, document, setTimeout, clearTimeout, Date, Object, encodeURIComponent });
  const settle = () => new Promise(done => setTimeout(done, 0));
  window.CrmReferrals.start(() => ({
    live: true, scope: () => 'all', render: () => {}, toast: () => {}, openMember: () => {}, money: (n: number) => '$' + (n / 100).toFixed(2),
    esc: (text: unknown) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    api: async (path: string, opts?: any) => { calls.push({ path, body: opts?.body }); const body = answers[path.split('?')[0]]; return body ? { ok: true, status: 200, body } : { ok: false, status: 404, body: null }; },
  }));
  window.CrmReferrals.learn();
  await settle();
  const press = async (act: string, data: Record<string, string> = {}) => {
    const el: any = { disabled: false, getAttribute: (name: string) => (name === 'data-rf' ? act : data[name] ?? null) };
    listeners.click({ target: { closest: (what: string) => (what === '[data-rf]' ? el : null) }, stopPropagation() {}, preventDefault() {} });
    await settle();
  };
  const type = async (picker: string, value: string) => {
    listeners.input({ target: { value, getAttribute: (name: string) => (name === 'data-rf-in' ? 'q' : name === 'data-picker' ? picker : null) } });
    await new Promise(done => setTimeout(done, 400));
  };
  return { R: window.CrmReferrals, calls, press, settle, type };
}

test('off: no page in the menu, and nothing on a lead, a profile, or the enrollment form', async () => {
  for (const settings of [{ on: false, canChange: false }, null]) {
    const { R, calls } = await boot(settings ? { '/v1/family-referrals/settings': settings } : {});
    R.enrollFor({ form: {}, schoolId: 'waunakee', leadId: 'lead-1' });
    assert.deepEqual([R.on(), R.leadHtml(LEAD), R.profileHtml(KID), R.enrollHtml(), R.enrollPick(), R.settingHtml()], [false, '', '', '', undefined, '']);
    assert.equal(calls.length, 1, 'only the switch was asked for');
  }
});

test('only an owner sees the switch, and it asks before it turns on or off', async () => {
  const { R, calls, press } = await boot({ '/v1/family-referrals/settings': { on: true, startsOn: '2027-02-01', contestUntil: null, canChange: true, open: { freePayments: 4, waiting: 1, toCheck: 0 } } });
  assert.match(R.settingHtml(), /<strong>On<\/strong> since Feb 1, 2027/);
  await press('set-ask-off');
  assert.match(R.settingHtml(), /4 free payments that are not used yet are canceled[\s\S]*1 new family does not earn/);
  assert.ok(calls.every(call => !call.body), 'nothing was changed by asking');
  await press('set-off');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { path: '/v1/family-referrals/settings', body: { on: false } });
});

test('Go Ninja students and leads have no referrals', async () => {
  const { R } = await boot({ '/v1/family-referrals/settings': { on: true, canChange: false } });
  R.enrollFor({ form: {}, schoolId: 'goninjaW', email: 'pat@example.test' });
  assert.deepEqual([R.leadHtml({ id: 'x', locationId: 'goninjaW' }), R.profileHtml({ id: 'x', school: 'goninjaV' }), R.enrollHtml()], ['', '', '']);
});

test('the enrollment form shows who the link says, and sends a family only when staff picked', async () => {
  const { R, settle, press, calls } = await boot({ '/v1/family-referrals/settings': { on: true }, '/v1/family-referrals/suggest': { on: true, sentBy: FROM, nobody: false, two: false } });
  R.enrollFor({ form: LEAD, schoolId: 'waunakee', leadId: 'lead-1', email: 'half@typed' });
  await settle();
  assert.match(calls.at(-1)!.path, /suggest\?leadId=lead-1$/, 'half an email is not looked up');
  assert.match(R.enrollHtml(), /Pat Alder[\s\S]*From their referral link/);
  assert.equal(R.enrollPick(), undefined);
  await press('open-pick', { 'data-picker': 'enroll' });
  await press('nobody', { 'data-picker': 'enroll' });
  assert.equal(R.enrollPick(), 'nobody');
});

test('a family picked for one lead is forgotten when the form is cleared or another lead is chosen', async () => {
  const BEN = { ...FROM, familyId: 'fam-9', name: 'Ben Sender' };
  const { R, settle, press, type } = await boot({ '/v1/family-referrals/settings': { on: true }, '/v1/family-referrals/suggest': { on: true, sentBy: BEN, nobody: false, two: false }, '/v1/family-referrals/search': { on: true, families: [FROM] } });
  const form = {};
  const about = (over = {}) => R.enrollFor({ form, schoolId: 'waunakee', leadId: 'lead-1', requestId: '', email: 'lee@example.test', phone: '', ...over });
  const pick = async () => { await press('open-pick', { 'data-picker': 'enroll' }); await type('enroll', 'pat'); await press('pick', { 'data-picker': 'enroll', 'data-id': 'fam-1' }); };
  for (const next of [{ leadId: 'lead-2' }, { leadId: '' }, { requestId: 'request-2' }]) {
    about();
    await settle();
    await pick();
    assert.equal(R.enrollPick(), 'fam-1');
    // The parent's email is corrected: it is still the same family.
    about({ email: 'lee.marsh@example.test' });
    assert.equal(R.enrollPick(), 'fam-1');
    about(next);
    await settle();
    assert.equal(R.enrollPick(), undefined, JSON.stringify(next));
    assert.match(R.enrollHtml(), /Ben Sender/);
    assert.doesNotMatch(R.enrollHtml(), /Pat Alder|type="search"/);
  }
  // A search that was open for the first lead does not stay open for the next one.
  about();
  await press('open-pick', { 'data-picker': 'enroll' });
  about({ leadId: 'lead-2' });
  assert.doesNotMatch(R.enrollHtml(), /type="search"/);
});

test('the page: names are escaped, no amount without the money right, and only the buttons the server allows', async () => {
  const list = { on: true, tab: 'check', counts: { check: 0, waiting: 0, coming: 1, used: 0, all: 1 }, rows: [row()], givenCents: null };
  const { R, press } = await boot({ '/v1/family-referrals/settings': { on: true }, '/v1/family-referrals': list });
  R.page();
  await press('open', { 'data-id': 'a1' });
  const html = R.page();
  assert.match(html, /Fran &lt;b>Fox/);
  assert.match(html, /Free on February 15/);
  assert.doesNotMatch(html, /\$|Count this referral/);
  assert.match(html, /Change who sent them[\s\S]*Use it for another student[\s\S]*Decline/);
});

test('Needs a look: the question, the family it looks like, and a yes only for the question on the screen', async () => {
  const asked = row({ status: 'check', needsLook: true, free: [], why: 'Is this a new family?', question: 'same_card:fam-7', like: { familyId: 'fam-7', memberId: 'kid-7', name: 'Jamie Vale', students: 'Ada', school: 'Verona' }, can: { confirm: true, decline: true, sender: true, student: false, seen: false } });
  const list = { on: true, tab: 'check', counts: { check: 1, waiting: 0, coming: 0, used: 0, all: 1 }, rows: [asked], givenCents: null };
  const { R, press, calls } = await boot({ '/v1/family-referrals/settings': { on: true }, '/v1/family-referrals': list, '/v1/family-referrals/a1/confirm': { row: asked } });
  R.page();
  await press('open', { 'data-id': 'a1' });
  assert.match(R.page(), /Is this a new family\?[\s\S]*Looks like[\s\S]*Jamie Vale/);
  await press('ask-confirm', { 'data-id': 'a1' });
  assert.match(R.page(), /<strong>Is this a new family\?<\/strong>[\s\S]*If there is another question, you will see it next/);
  await press('go-confirm', { 'data-id': 'a1' });
  assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(call => call.path.endsWith('/confirm')))), [{ path: '/v1/family-referrals/a1/confirm', body: { question: 'same_card:fam-7' } }]);
});

test('one month off a bill for a year is not called a free payment', async () => {
  const list = { on: true, tab: 'check', counts: {}, rows: [row({ free: [{ dueOn: '2027-02-15', day: 'February 15', used: false, oneMonth: true, cents: 20000 }] })], givenCents: null };
  const { R } = await boot({ '/v1/family-referrals/settings': { on: true }, '/v1/family-referrals': list });
  R.page();
  await new Promise(done => setTimeout(done, 0));
  assert.match(R.page(), /One month off on February 15 \(\$200\.00\)/);
});

test('the old sample words are gone, and the bill says what it is', () => {
  for (const file of ['referrals', 'growth-desk', 'member', 'staff']) assert.doesNotMatch(read(`../ui/${file}.js`), /Bonus months earned|Buddy pass/, file);
  assert.match(read('../ui/upcoming-payment.js'), /Referral: free payment/);
  assert.match(read('../ui/enroll-live.js'), /sentBy: root\.CrmReferrals/);
});
