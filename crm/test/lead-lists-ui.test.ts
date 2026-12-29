/** The lead pages on the live desk: first classes coming up, possible duplicates and merging, and the event filter of one school. Invented people. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { full, ok, stage } from './live-desk-fixtures.ts';
import { openDesk, type Sent } from './live-desk-harness.ts';

const change = (id: string, value: string) => ({ target: { id, value, getAttribute: () => null, closest: () => null, matches: () => false, classList: { contains: () => false } } });
const klass = (over: Record<string, unknown>) => ({ bookingId: 'b1', leadId: 'l1', sessionId: 's1', name: 'Zoe Fox', parent: 'Lee Fox', age: 7, locationId: 'waunakee', school: 'LVLUP Waunakee', className: 'Tigers', startsAt: '2026-11-30T22:30:00.000Z', day: '2026-11-30', time: '4:30 PM', waitlist: false, confirmed: false, sourceLabel: 'lvlupma.com', ...over });
const dup = (id: string, over: Record<string, unknown> = {}) => ({ id, name: 'Mia Rowan', parent: 'Jo Rowan', unnamed: false, locationId: 'waunakee', school: 'LVLUP Waunakee', stage: 'new', stageLabel: 'New lead', sourceLabel: 'lvlupma.com', created: '2026-11-02', email: 'jo@example.test', phone: '(608) 555-0133', notes: 0, classes: 0, ...over });

test('Today\'s trials number opens the list of first classes that are coming, the soonest first', async () => {
  const asked: string[] = [];
  const page = await openDesk('#today', full, (sent: Sent, query) => {
    if (sent.path !== '/v1/leads/first-classes') return undefined;
    asked.push(query.toString());
    return ok({ today: '2026-11-30', side: 'lvlup', schools: ['waunakee', 'verona'], thisWeek: 2, rows: [klass({}), klass({ bookingId: 'b2', leadId: 'l2', name: 'Ben Ash', parent: '', age: null, locationId: 'verona', school: 'LVLUP Verona', className: 'Mini Tigers', day: '2026-12-02', time: '5:15 PM', waitlist: true })] });
  });
  assert.match(page.html(), /<a class="kpi" href="#first-classes"><span>Trials this week<\/span>/);
  page.go('#first-classes');
  await page.settle();
  assert.equal(page.where(), '#first-classes');
  assert.match(page.text(), /First classes coming up/);
  assert.match(page.text(), /2 first classes booked\. 2 in the next 7 days\./);
  assert.match(page.html(), /Today, Monday, November 30[\s\S]*4:30 PM[\s\S]*Zoe Fox[\s\S]*Age 7 · Parent Lee Fox · Tigers · LVLUP Waunakee[\s\S]*Wednesday, December 2[\s\S]*5:15 PM[\s\S]*Ben Ash[\s\S]*Waitlist/);
  // A name opens the lead's profile over the list, and Back returns to the list.
  await page.click('ll-open', { 'data-id': 'l1', 'data-name': 'Zoe Fox', 'data-school': 'waunakee' });
  assert.equal(page.where(), '#lead/l1');
  page.back();
  await page.settle();
  assert.equal(page.where(), '#first-classes');
  assert.match(page.text(), /First classes coming up/);
});

test('no first class booked says so', async () => {
  const page = await openDesk('#first-classes', full, (sent: Sent) => (sent.path === '/v1/leads/first-classes' ? ok({ today: '2026-11-30', side: 'lvlup', schools: ['waunakee'], thisWeek: 0, rows: [] }) : undefined));
  assert.match(page.text(), /No first class is booked from today on\./);
});

test('Possible duplicates shows each group with why it matched, and only reads while merging is off', async () => {
  const page = await openDesk('#lead-duplicates', full, (sent: Sent) => (sent.path === '/v1/leads/duplicates'
    ? ok({ total: 2, more: false, side: 'lvlup', canMerge: false, groups: [
      { key: 'g1', why: ['Same student and parent', 'Same email'], otherNames: false, schools: ['waunakee', 'verona'], leads: [dup('d1'), dup('d2', { locationId: 'verona', school: 'LVLUP Verona', sourceLabel: 'GymDesk sign-up', notes: 2, classes: 1 })] },
      { key: 'g2', why: ['Same phone'], otherNames: true, schools: ['waunakee'], leads: [dup('d3', { name: 'Noa Birch' }), dup('d4', { name: 'Ola Birch' })] },
    ] }) : undefined));
  assert.match(page.text(), /Possible duplicates/);
  assert.match(page.text(), /2 groups to look at\. Merging is turned off, so this list is only for looking\./);
  assert.match(page.html(), /Same student and parent<\/span> <span class="badge origin">Same email/);
  assert.match(page.text(), /Parent Jo Rowan · LVLUP Verona · New lead · GymDesk sign-up · Added 2026-11-02 · 2 notes · 1 first class/);
  assert.match(page.text(), /The student names are not the same\. These may be brothers and sisters, so look before you merge\./);
  assert.doesNotMatch(page.html(), /ll-merge-ask|ll-keep"/);
  assert.equal(page.posts('/v1/leads/merge').length, 0);
});

test('with merging on, staff pick the lead to keep, are asked first, and the other leads are merged into it', async () => {
  let merged = false;
  const page = await openDesk('#lead-duplicates', full, (sent: Sent) => {
    if (sent.path === '/v1/leads/merge') { merged = true; return ok({ ok: true, keptId: 'd2', merged: ['d1'], moved: {} }); }
    if (sent.path !== '/v1/leads/duplicates') return undefined;
    return ok({ total: merged ? 0 : 1, more: false, side: 'lvlup', canMerge: true, groups: merged ? [] : [{ key: 'g1', why: ['Same email'], otherNames: false, schools: ['waunakee', 'verona'], leads: [dup('d1'), dup('d2', { locationId: 'verona', school: 'LVLUP Verona' })] }] });
  });
  assert.match(page.html(), /data-act="ll-keep" data-group="g1" data-id="d1" aria-pressed="true">Keeping this one/);
  await page.click('ll-keep', { 'data-group': 'g1', 'data-id': 'd2' });
  assert.match(page.html(), /data-id="d2" aria-pressed="true">Keeping this one/);
  await page.click('ll-merge-ask', { 'data-group': 'g1' });
  assert.equal(page.posts('/v1/leads/merge').length, 0, 'nothing is merged before the answer');
  assert.match(page.text(), /Merge 1 lead into Mia Rowan at LVLUP Verona\? Their notes, first classes and sign-ups move to that lead\. Nothing is deleted\./);
  await page.click('ll-merge-no');
  assert.equal(page.posts('/v1/leads/merge').length, 0);
  await page.click('ll-merge-ask', { 'data-group': 'g1' });
  await page.click('ll-merge-yes', { 'data-group': 'g1' });
  assert.deepEqual(page.posts('/v1/leads/merge').map(row => row.body), [{ keepId: 'd2', mergeIds: ['d1'] }]);
  assert.match(page.text(), /No possible duplicates right now\./);
});

test('a merge the server refuses says why and changes nothing on the page', async () => {
  const page = await openDesk('#lead-duplicates', full, (sent: Sent) => {
    if (sent.path === '/v1/leads/merge') return { status: 409, body: { error: { code: 'lead_has_money', message: 'One of these leads has a credit, a payment or a party on it, so it cannot be merged here.' } } };
    if (sent.path !== '/v1/leads/duplicates') return undefined;
    return ok({ total: 1, more: false, side: 'lvlup', canMerge: true, groups: [{ key: 'g1', why: ['Same email'], otherNames: false, schools: ['waunakee'], leads: [dup('d1'), dup('d2')] }] });
  });
  await page.click('ll-merge-ask', { 'data-group': 'g1' });
  await page.click('ll-merge-yes', { 'data-group': 'g1' });
  assert.match(page.text(), /One of these leads has a credit, a payment or a party on it, so it cannot be merged here\./);
  assert.match(page.html(), /data-id="d1"[\s\S]*data-id="d2"/);
});

test('the event filter asks for the chosen school\'s events for leads, and typing narrows a long list', async () => {
  stage('leads');
  const asked: string[] = [];
  const events = Array.from({ length: 10 }, (_, i) => ({ id: 'e' + i, name: i === 3 ? 'Board Break Clinic' : 'Camp week ' + i, startsOn: '2027-02-0' + (i % 9 + 1), locationId: 'waunakee', school: 'LVLUP Waunakee', type: 'camp', upcoming: true }));
  const page = await openDesk('#leads', full, (sent: Sent, query) => {
    if (sent.path !== '/v1/leads/events') return undefined;
    asked.push(query.toString());
    return ok({ events });
  });
  const first = new URLSearchParams(asked[0]);
  assert.deepEqual([first.get('for'), first.get('locationId')], ['leads', null]);
  assert.equal((page.html().match(/<option value="e\d"/g) || []).length, 10);
  assert.match(page.html(), /<input id="pipe-event-q" type="search"/);
  page.typeInto('pipe-event-q', 'board');
  await page.settle();
  assert.deepEqual((page.html().match(/<option value="e\d"/g) || []), ['<option value="e3"']);
  assert.match(page.html(), /1 event matches/);
  assert.equal(asked.every(one => !/events\/admin/.test(one)), true);
  // Another school is another list.
  page.fire('change', change('school-scope', 'verona'));
  await page.settle();
  assert.equal(new URLSearchParams(asked[asked.length - 1]).get('locationId'), 'verona');
});
