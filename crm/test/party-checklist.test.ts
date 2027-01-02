/** The playbook catalog, last-party rule, and the staff checklist page against pretend answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { PARTY_CHECKLIST_SECTIONS, PARTY_CHECKLIST_STEPS, requiredStepKeys } from '../src/party-checklist.ts';

const PHONE_LINK = new RegExp('href="(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):');

test('the catalog has the 24 playbook steps, the CRM wording on step 4, and no Slack webhook or photo host key', () => {
  assert.equal(PARTY_CHECKLIST_STEPS.length, 24);
  assert.deepEqual(PARTY_CHECKLIST_SECTIONS.map(section => section.label), [
    'Pre-Party Setup', 'Host Family Arrival', 'Guest Arrival', 'Party Activities', 'Cake Time & Post-Party', 'Post-Party Cleanup',
  ]);
  const four = PARTY_CHECKLIST_STEPS.find(step => step.n === 4)!;
  assert.equal(four.t, 'Pull up the party in the CRM');
  assert.equal(four.d, 'Pull up the party in the CRM, Go Ninja, Parties.');
  assert.equal(PARTY_CHECKLIST_STEPS[0].extra?.label, 'Time Clocked In');
  assert.equal(PARTY_CHECKLIST_STEPS.find(step => step.n === 22)?.lp, true);
  assert.equal(PARTY_CHECKLIST_STEPS.find(step => step.n === 5)?.d, 'Open Spotify and use the GoNinja Birthday Parties playlist on the iPad.');
  const source = readFileSync(fileURLToPath(new URL('../src/party-checklist.ts', import.meta.url)), 'utf8')
    + readFileSync(fileURLToPath(new URL('../ui/party-checklist.js', import.meta.url)), 'utf8');
  assert.equal(source.includes('hooks.slack.com'), false);
  assert.equal(source.includes('imgbb'), false);
  assert.equal(source.includes('Gymdesk'), false);
});

test('step 22 is required only when Last party of the day is on', () => {
  assert.equal(requiredStepKeys(false).includes('22'), false);
  assert.equal(requiredStepKeys(false).length, 23);
  assert.equal(requiredStepKeys(true).includes('22'), true);
  assert.equal(requiredStepKeys(true).length, 24);
});

const deskCode = readFileSync(fileURLToPath(new URL('../ui/party-desk.js', import.meta.url)), 'utf8');
const checkCode = readFileSync(fileURLToPath(new URL('../ui/party-checklist.js', import.meta.url)), 'utf8');
const ok = (body: unknown, status = 200) => ({ status, body });
const PARTY = {
  id: 'p1', version: 'v1', status: 'booked', locationId: 'goninjaW', school: 'Waunakee', date: '2027-01-16', time: '13:00', end: '14:45',
  hostName: 'Jordan Sample', child: { first: 'Riley', last: 'Sample', age: 7 }, counted: 12, guests: [], may: { book: false },
};
const CHECK = {
  on: true, bookingId: 'p1', locationId: 'goninjaW', status: 'booked', lastParty: false, tipCents: null,
  incident: { occurred: false, who: '', what: '', firstAid: false, parentNotified: false, managerNotified: false },
  suppliesLow: '', partyStartedAt: null, photoSkipped: false, photoTodo: 'Party group photos are not stored yet.',
  completedAt: null, done: 1, required: 23,
  sections: PARTY_CHECKLIST_SECTIONS.map(section => ({
    id: section.id, label: section.label, hasLastParty: !!section.hasLastParty,
    steps: section.steps.map(step => ({
      n: step.n, key: step.key, title: step.t, description: step.d || null, extra: step.extra || null, lastPartyOnly: !!step.lp,
      required: !step.lp, initialed: step.n === 1, initialedName: step.n === 1 ? 'Coach Sample' : null,
      initialedAtText: step.n === 1 ? 'Jan 16, 12:40 PM' : null, note: '', extraValue: step.n === 1 ? '12:30' : '',
    })),
  })),
};

function mount(answers: Record<string, any> = {}) {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const fields: Record<string, any> = {};
  const root: any = { crypto: globalThis.crypto, scrollTo() {}, setTimeout: (fn: () => void) => { fn(); return 1; }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const document: any = { getElementById: (id: string) => fields[id] || null, activeElement: null };
  vm.runInNewContext(checkCode, { globalThis: root, document, Date, Intl });
  vm.runInNewContext(deskCode, { globalThis: root, document, Date, Intl, Uint8Array, console });
  const all: Record<string, any> = {
    'GET /v1/parties/board': ok({ locationId: 'goninjaW', school: 'Waunakee', bookingOn: false, today: '2027-01-05', may: {}, times: [], attention: { paidWithoutTime: [], beingChecked: [], needsCheck: [], refundsOwed: [] } }),
    'GET /v1/parties/bookings/p1': ok(PARTY),
    'GET /v1/parties/bookings/p1/checklist': ok(CHECK),
    ...answers,
  };
  const ctx: any = {
    live: true, known: true, allowed: null, shown: true, inView: () => true, can: () => true, token: () => 'token-1', render() {}, toast() {},
    school: (id: string) => ({ name: id === 'goninjaW' ? 'Go Ninja Waunakee' : 'Go Ninja Verona' }), schoolId: () => 'goninjaW',
    esc: (value: unknown) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), money: (cents: number) => '$' + (cents / 100).toFixed(2),
    api: async (url: string, options: any = {}) => {
      const [path] = url.split('?');
      const call = { method: options.method || 'GET', path, body: options.body };
      calls.push(call);
      const answer = all[`${call.method} ${path}`];
      const reply = typeof answer === 'function' ? await answer(call.body) : answer || { status: 404, body: { error: { code: 'not_found' } } };
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, body: reply.body };
    },
  };
  const desk = root.CrmPartyDesk;
  const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const html = () => desk.page(ctx);
  return {
    desk, ctx, calls, fields, html,
    show: async () => { html(); await settle(); html(); await settle(); return html(); },
    press: async (act: string, attrs: Record<string, string> = {}) => { desk.handle(act, { getAttribute: (key: string) => attrs[key] ?? null }, ctx); await settle(); html(); await settle(); return html(); },
  };
}

test('the staff party page shows a Checklist tab for a Go Ninja party, with tap to initial, who, when, and undo', async () => {
  const page = mount({
    'POST /v1/parties/bookings/p1/checklist/steps/2': (body: any) => ok({ ...CHECK, done: 2, sections: CHECK.sections.map(section => ({ ...section, steps: section.steps.map(step => step.n === 2 ? { ...step, initialed: true, initialedName: 'Coach Sample', initialedAtText: 'Jan 16, 12:41 PM' } : step) })) }),
    'POST /v1/parties/bookings/p1/checklist/steps/2/undo': () => ok(CHECK),
  });
  await page.show();
  await page.press('pd-party', { 'data-id': 'p1' });
  let html = await page.show();
  assert.match(html, /Checklist/);
  html = await page.press('pd-tab', { 'data-tab': 'checklist' });
  for (const word of ['Tap to initial', 'Coach Sample', 'Jan 16, 12:40 PM', 'Undo', 'Pre-Party Setup', 'Pull up the party in the CRM', 'Last party of the day', 'Time Clocked In', 'Tip amount', 'Supplies running low', '1 of 23 steps']) {
    assert.ok(html.includes(word), word);
  }
  assert.match(html, /Last Party Only/);
  assert.doesNotMatch(html, PHONE_LINK);
  html = await page.press('pcl-initial', { 'data-n': '2' });
  assert.equal(page.calls.filter(call => call.method === 'POST' && call.path.endsWith('/steps/2')).length, 1);
  assert.match(html, /Undo/);
  html = await page.press('pcl-undo', { 'data-n': '2' });
  assert.equal(page.calls.filter(call => call.path.endsWith('/undo')).length, 1);
});

test('the Checklist tab stays hidden while the switch is off', async () => {
  const page = mount({ 'GET /v1/parties/bookings/p1/checklist': ok({ on: false, bookingId: 'p1' }) });
  await page.show();
  await page.press('pd-party', { 'data-id': 'p1' });
  const html = await page.show();
  assert.equal(html.includes('Tap to initial'), false);
  assert.equal(html.includes('>Checklist<'), false);
});
