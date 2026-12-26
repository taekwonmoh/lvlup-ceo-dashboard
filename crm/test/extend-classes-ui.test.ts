/** Schedule: the switch that keeps weekly classes going, and "Edit this class" from Today. Invented classes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';
import { CLASS, full, ok, TODAY } from './live-desk-fixtures.ts';

const day = (n: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const weekly = (n: number, title: string, over: Record<string, unknown> = {}) => ({
  id: id(n), location_id: 'waunakee', program: 'taekwondo', title, weekdays: [1, 3], weekday: 1, start_local: '17:15', duration_min: 45, capacity: 20, waitlist_capacity: 4,
  instructors: ['Kim Ortega'], ends_on: null, active: true, scheduled_through: day(50), cancel_cutoff_min: 120, ...over,
});
const TEMPLATES = [weekly(900, 'Color Belts'), weekly(901, 'Spring Class', { ends_on: '2027-08-31' }), weekly(902, 'Dawn Class', { scheduled_through: day(12) })];

async function desk(hash: string, extend: unknown, special: (call: Sent) => Reply | undefined = () => undefined) {
  return openDesk(hash, full, call => {
    const other = special(call);
    if (other) return other;
    if (call.path === '/v1/me') return ok({ role: 'staff', platformRole: 'school_lead', email: 'kim@example.test', locationIds: ['waunakee'] });
    if (call.path === '/v1/staff/me') return ok({ email: 'kim@example.test', name: 'Kim', role: 'staff', locationIds: ['waunakee'], allSchools: false, access: { messaging: true } });
    if (call.path === '/v1/schedule/templates') return ok({ templates: TEMPLATES });
    if (call.path === '/v1/schedule/staff') return ok({ staff: [{ name: 'Kim Ortega', locationIds: ['waunakee'] }] });
    if (call.path === '/v1/schedule/closures') return ok({ closures: [] });
    if (call.path === '/v1/schedule/extend' && call.method !== 'POST') return extend ? ok(extend) : { status: 404, body: {} };
    if (call.path === '/v1/schedule/sessions') return ok({ sessions: [{ id: CLASS, templateId: id(900), title: 'Color Belts', locationId: 'waunakee', date: TODAY, time: '17:15', dur: 45, capacity: 20, booked: 2, waitlisted: 0, status: 'scheduled', instructor: 'Kim Ortega', program: 'Taekwondo' }] });
    return undefined;
  }, 1280, '17:00');
}
const state = (on: boolean, over: Record<string, unknown> = {}) => ({ available: true, mayChange: true, schools: [{ locationId: 'waunakee', on }], leftAlone: [{ id: id(902), why: 'canceled', days: [3] }], ...over });

test('the switch says what it does, who has a last day, and turning it on says what was added', async () => {
  let on = false;
  const page = await openSwitch();
  assert.match(page.text(), /Keep classes on the calendar 8 weeks ahead Off\. Weekly classes stop when the last added week is over\./);
  assert.match(page.text(), /1 class has a last day, Aug 31, 2027\. It is never added past it\./);
  assert.match(page.text(), /Last day Aug 31, 2027/);
  assert.doesNotMatch(page.text(), /not added by itself|Only an owner turns this/);
  assert.match(page.text(), /Add 8 more weeks/, 'the button for one class is still there');
  await page.click('sched-extend', { 'data-school': 'waunakee' });
  assert.deepEqual(page.posts('/v1/schedule/extend').map((call: any) => call.body), [{ locationId: 'waunakee', on: true }]);
  assert.match(page.text(), /On\. 12 classes added to the calendar\./);
  assert.match(page.html(), /role="switch" aria-checked="true"/);
  assert.match(page.text(), /Wed not added by itself: the last ones on the calendar were canceled\. To keep it going, put one back, or add 8 more weeks\./);
  await page.click('sched-extend', { 'data-school': 'waunakee' });
  assert.match(page.text(), /Off\. Classes already on the calendar stay there\./);

  function openSwitch() {
    return desk('#schedule', null, call => {
      if (call.path !== '/v1/schedule/extend') return undefined;
      if (call.method === 'POST') { on = (call.body as any).on; return ok({ ...state(on), persisted: true, added: on ? 12 : 0, failed: 0 }); }
      return ok(state(on));
    });
  }
});

test('Add 8 more weeks is named only where its button is', async () => {
  const page = await desk('#schedule', state(true, { leftAlone: [{ id: id(900), why: 'canceled', days: [] }] }));
  assert.match(page.text(), /Color Belts[^]*?Not added by itself: the last ones on the calendar were canceled\. To keep it going, put one back\. Edit/);
});

test('somebody who may not change it sees whether it is on, and an older server shows no switch', async () => {
  const reader = await desk('#schedule', state(true, { mayChange: false }));
  assert.match(reader.text(), /On\. Every morning the next days are added/);
  assert.match(reader.text(), /Only an owner turns this on or off\./);
  assert.doesNotMatch(reader.html(), /data-act="sched-extend"/);
  for (const answer of [null, state(false, { available: false })]) {
    const page = await desk('#schedule', answer);
    assert.match(page.text(), /Weekly classes/);
    assert.doesNotMatch(page.text(), /8 weeks ahead/);
  }
});

test('"Edit this class" from Today opens Schedule with the form, for this day or every day after', async () => {
  const page = await desk('#today', state(false));
  await page.click('class-open', { 'data-id': CLASS });
  await page.click('sched-edit-one', { 'data-id': CLASS });
  assert.equal(page.where(), '#schedule');
  assert.match(page.html(), /id="sched-live-form"/);
  assert.match(page.html(), /data-sl="title" value="Color Belts"/);
  assert.match(page.text(), /Every class from this day on/);
  page.back();
  await page.settle();
  assert.equal(page.where().split('/')[0], '#class', 'Back returns to the class on Today');
});
