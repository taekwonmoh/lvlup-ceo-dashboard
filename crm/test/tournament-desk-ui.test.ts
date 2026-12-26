/** Tournaments on the staff page: only a tournament shows it, the form sends what is on it, and every price is the server's. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BELT_CHOICES } from '../src/tournament-entries.ts';
import { BELT_NAMES, JERSEY_SIZES, LEVEL_NAMES, PRESET_NAMES, PRESETS, presetRules, WHO_NAMES } from '../src/tournament-rules.ts';
import { ANA, EVENT, full, ok } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const T = `/v1/events/${EVENT}/tournament`;
const SPRING = '00000000-0000-4000-8000-0000000000e9';
const SIGN_UP = '00000000-0000-4000-8000-0000000000f1';
const row = (more = {}) => ({ id: EVENT, title: 'Fall Invitational', name: 'Fall Invitational', type: 'tournament', eventType: 'tournament', date: '2027-02-06', endDate: '2027-02-06', time: '', locationId: 'waunakee', published: true, capacity: 50, registered: 1, tournamentOn: true, ...more });
const setup = (more = {}) => ({
  event: { id: EVENT, name: 'Fall Invitational', locationId: 'waunakee', startsOn: '2027-02-06', signedUp: 1 }, on: true, can: { edit: true, turnOn: false },
  saved: { active: true, version: 3, rules: presetRules('invitational'), partnerEventId: null }, presets: PRESETS.map(key => ({ key, name: PRESET_NAMES[key], rules: presetRules(key) })),
  copyFrom: [{ id: SPRING, name: 'Spring Invitational', startsOn: '2027-04-10', published: false, rules: { ...presetRules('regional'), paidTo: 'host' } }], partners: [{ id: SPRING, name: 'Spring Invitational', startsOn: '2027-04-10', published: false }],
  words: { who: WHO_NAMES, levels: LEVEL_NAMES, belts: BELT_NAMES, jerseySizes: JERSEY_SIZES, beltChoices: BELT_CHOICES }, ...more,
});
const entry = (more = {}) => ({ groupKey: 'traditional', groupName: 'Traditional', who: 'member', events: ['forms', 'combat'], eventNames: ['Traditional Forms', 'Combat Weapons'], package: false, jerseySize: null, totalCents: 8500, checkGroup: false, reason: null, pays: true, otherDate: null, birthDate: null, ...more });
const person = (more = {}) => ({ id: SIGN_UP, memberId: ANA, name: '=Ana <b>Alder', waitlisted: false, school: 'waunakee', visiting: false, age: 11, belt: 'camo', beltName: 'Camo', entry: entry(), state: 'paid', owedCents: 0, changes: [], ...more });
const roster = (people = [person()]) => ({
  event: setup().event, active: true, on: true, people, words: { beltChoices: BELT_CHOICES },
  counts: { people: people.length, waitlisted: 0, noEvents: people.filter(one => !one.entry).length, checkGroup: 0, byEvent: [{ key: 'forms', name: 'Traditional Forms', people: 1 }, { key: 'combat', name: 'Combat Weapons', people: 1 }], byGroup: [{ key: 'traditional', name: 'Traditional', people: 1 }], jerseys: [{ size: 'Youth L', people: 2 }] },
});
const person0 = { who: 'member', whoName: WHO_NAMES.member, levelName: 'Intermediate', beltName: 'Camo', suggested: 'traditional', extraCents: 2000, extraPackageCents: 4000, events: presetRules('invitational').events, groups: presetRules('invitational').groups, package: null };

async function desk(more: { row?: object; setup?: object; people?: any[]; say?: (sent: Sent) => Reply | undefined } = {}) {
  const page = await openDesk('#events', (path, _body, method) => (path === '/v1/desk/events' ? ok({ charges: false, payOnlineSchools: ['waunakee'], events: [row(more.row)] })
    : path === `/v1/events/${EVENT}/roster` ? ok({ eventId: EVENT, capacity: 50, registered: 1, checking: [], attendees: [{ id: SIGN_UP, memberId: ANA, name: 'Ana Alder', kind: 'member', status: 'registered', registeredAt: null, payment: null }] })
      : path === T && method === 'GET' ? ok(setup(more.setup)) : path === T + '/roster' ? ok(roster(more.people)) : full(path)), sent => more.say?.(sent));
  Object.assign(page.context, { confirm: () => true });
  await page.click('event-jump', { 'data-id': EVENT });
  const type = async (attrs: Record<string, string>, value: string | boolean) => { page.type('', attrs, value); await page.settle(); };
  return { ...page, set: type };
}

test('an ordinary event is as it was: nothing about tournaments is drawn or asked', async () => {
  for (const other of [{ type: 'summer_camp', eventType: 'summer_camp', tournamentOn: false }, { locationId: 'goninjaW', brand: 'goninja' }]) {
    const page = await desk({ row: other });
    assert.doesNotMatch(page.html(), /class="tn"|data-act="tn-/);
    assert.equal(page.paths().some(path => path.includes('/tournament')), false);
    assert.match(page.html(), /data-mode="member"/, 'people are added as before');
  }
});

test('off, a school lead sets up the prices, cannot turn it on, and nothing says families can sign up', async () => {
  const page = await desk({ row: { tournamentOn: false }, setup: { on: false, saved: null }, say: sent => (sent.method === 'PUT' ? ok(setup({ on: false, saved: { active: false, version: 1, rules: sent.body.rules, partnerEventId: null } })) : undefined) });
  assert.match(page.text(), /Tournament sign-up is off\..*No events or prices yet/);
  assert.doesNotMatch(page.html(), /data-act="tn-switch"/);
  await page.click('tn-rules');
  await page.tap('tn-preset', 'Intra-School');
  await page.click('tn-save');
  assert.deepEqual([page.sent[0].path, page.sent[0].body.version, page.sent[0].body.active, page.sent[0].body.rules.groups.map((one: any) => one.oneCents)], [T, 0, false, [3000, 5000, 6000]]);
  assert.match(page.text(), /does not use them until you check the box/);
});

test('staff change a price, an event, who it is for, the fee, and the package, and the server gets exactly that', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? { status: 409, body: { error: { code: 'stale', message: 'Somebody else changed this tournament.' } } } : undefined) });
  await page.click('tn-rules');
  assert.match(page.html(), /data-tn="groups\.1\.oneCents" value="60\.00"/);
  await page.set({ 'data-tn': 'groups.1.oneCents', 'data-money': '' }, '$62.50');
  await page.set({ 'data-tn': 'groups.1.name' }, 'Color Belts');
  await page.set({ 'data-tn': 'groups.0.who', 'data-in': 'visiting' }, false);
  await page.set({ 'data-tn': 'groups.0.allow.combat' }, 'extra');
  await page.set({ 'data-tn': 'groups.1.allow.weapons' }, '');
  await page.set({ 'data-tn': 'partner' }, SPRING);
  await page.set({ 'data-tn': 'fee' }, false);
  await page.set({ 'data-tn': 'levelOf.camo' }, 'beginner');
  await page.tap('tn-event-add', 'Add an event');
  await page.set({ 'data-tn': 'events.8.name' }, 'Board Breaking');
  await page.click('tn-save');
  const { rules, version, partnerEventId } = page.sent[0].body;
  assert.deepEqual([version, partnerEventId, rules.fee, rules.levelOf.camo, rules.events[8]], [3, SPRING, null, 'beginner', { key: 'event_1', name: 'Board Breaking' }]);
  assert.deepEqual([rules.groups[1].oneCents, rules.groups[1].name, rules.groups[1].included, rules.groups[0].who, rules.groups[0].extras], [6250, 'Color Belts', ['forms', 'sparring'], ['adp', 'member'], ['combat']]);
  assert.match(page.text(), /Somebody else changed this tournament/);
  assert.match(page.html(), /value="\$62\.50"/, 'nothing typed is lost when it is refused');
  // Closing asks first.
  Object.assign(page.context, { confirm: () => false });
  await page.click('event-close');
  assert.match(page.html(), /data-act="tn-save"/);
  assert.equal(page.leaving(), true);
});

test('the money and the copy of last time: a price that is not a price is sent as wrong, never as zero', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? { status: 400, body: { error: { message: 'Traditional, price: enter a price from $0 to $1,000.' } } } : undefined) });
  await page.click('tn-rules');
  await page.set({ 'data-tn': 'groups.1.oneCents', 'data-money': '' }, 'sixty');
  await page.click('tn-save');
  assert.equal(page.sent[0].body.rules.groups[1].oneCents, 'wrong');
  await page.set({ 'data-tn': 'copy' }, SPRING);
  await page.click('tn-save');
  assert.deepEqual([page.sent[1].body.rules.paidTo, page.sent[1].body.rules.groups[1].oneCents], ['host', 5500]);
});

test('staff sign up a student: the right group comes first, and the total is the one the server worked out', async () => {
  const page = await desk({ say: sent => {
    if (sent.path === T + '/quote') return ok({ person: person0, price: sent.body.entry ? { lines: [{ label: 'Traditional', cents: 6000 }, { label: 'Extra event: Combat Weapons', cents: 2000 }, { label: 'Processing fee (not refundable)', cents: 500 }], totalCents: 8500, paidTo: 'lvlup' } : null });
    if (sent.path === T + '/sign-up') return ok({ persisted: true, draft: { status: 'registered' } }, 201);
    return undefined;
  } });
  assert.doesNotMatch(page.html(), /data-act="roster-mode"/, 'the old add box would skip the events');
  await page.tap('tn-add', 'Sign up a student');
  await page.click('roster-pick', { 'data-event': EVENT, 'data-id': ANA, 'data-name': 'Ana Alder' });
  assert.match(page.text(), /Traditional, \$60 \(fits this student\)/);
  assert.match(page.html(), /data-act="tn-person-save" disabled/);
  await page.set({ 'data-tn-event': 'forms' }, true);
  await page.set({ 'data-tn-event': 'combat' }, true);
  assert.match(page.text(), /Processing fee \(not refundable\) \$5 Total \$85 .*Nothing is charged now/);
  await page.click('tn-person-save');
  const sent = page.posts(T + '/sign-up')[0].body;
  assert.deepEqual([sent.memberId, sent.entry, sent.plan, 'price' in sent, 'totalCents' in sent], [ANA, { group: 'traditional', events: ['forms', 'combat'], package: false, jerseySize: null }, undefined, false, false]);
  assert.match(page.text(), /Signed up\. Nothing was charged/);
});

test('a change shows the difference before it is saved, needs a reason, and the open difference stays on the roster', async () => {
  const page = await desk({ people: [person({ owedCents: 2000, changes: [{ on: '2027-01-05', by: 'kim@example.test', reason: 'Added <i>Xtreme', owedCents: 2000, handledBy: null }] })], say: sent => {
    if (sent.path === T + '/quote') return ok({ person: person0, price: null });
    if (sent.path === `${T}/entries/${SIGN_UP}`) return ok({ after: { ...entry(), lines: [{ label: 'Traditional', cents: 6000 }], totalCents: 6000 }, paid: true, owedCents: -2500, saved: sent.body.preview !== true });
    return sent.path.endsWith('/handled') ? ok({ handled: true }) : undefined;
  } });
  assert.match(page.text(), /\$20 more to collect/);
  assert.match(page.html(), /Added &lt;i&gt;Xtreme/);
  assert.match(page.html(), /=Ana &lt;b&gt;Alder/);
  await page.tap('tn-edit', 'Change');
  await page.set({ 'data-tn-event': 'combat' }, false);
  assert.match(page.text(), /Difference: \$25 to give back\. Nothing is charged or refunded by itself/);
  await page.click('tn-person-save');
  assert.match(page.text(), /Write a short reason/);
  await page.set({ 'data-tn-p': 'reason' }, 'Hurt wrist');
  await page.click('tn-person-save');
  const saves = page.posts(`${T}/entries/${SIGN_UP}`).filter(one => !one.body.preview);
  assert.deepEqual(saves.map(one => [one.body.reason, one.body.entry.events]), [['Hurt wrist', ['forms']]]);
  await page.tap('tn-handled', 'Mark as done');
  assert.equal(page.posts(`${T}/entries/${SIGN_UP}/handled`).length, 1);
});

test('the roster filters, prints a list for each event, and the file never runs what a family typed', async () => {
  const page = await desk({ people: [person(), person({ id: SIGN_UP.slice(0, -1) + '2', name: 'Kim Example', visiting: true, school: 'Sample, Martial Arts', belt: 'red', beltName: 'Red', age: 13, entry: entry({ events: ['combat'], eventNames: ['Combat Weapons'] }), state: 'unpaid' }), person({ id: SIGN_UP.slice(0, -1) + '3', name: 'Lee Example', entry: null, state: 'unpaid' })] });
  assert.match(page.text(), /3 competitors.*Traditional Forms 1.*Free jerseys: Youth L × 2.*3 of 3 shown/);
  const tool = page.context.CrmTournamentDesk as { csv(): string; paper(what: string): string };
  const csv = tool.csv();
  assert.match(csv, /'=Ana <b>Alder,/);
  assert.match(csv, /Kim Example,"Sample, Martial Arts",13,Red,Traditional,Signed up,,X,,,85\.00,Not paid/);
  assert.match(tool.paper('rings'), /Combat Weapons \(2\)<\/h2>.*Camo<\/td><td>11<\/td><td>=Ana &lt;b&gt;Alder.*Red<\/td><td>13<\/td><td>Kim Example/s);
  await page.tap('tn-filter', 'Traditional Forms');
  assert.match(page.text(), /1 of 3 shown/);
  assert.doesNotMatch(tool.csv(), /Kim Example/);
  await page.click('tn-clear');
  await page.tap('tn-filter', 'No events yet');
  assert.match(page.text(), /Lee Example Camo · Age 11 · Waunakee No events picked yet/);
});

test('only an owner sees the switch, and the words on the page are plain', async () => {
  const page = await desk({ setup: { can: { edit: true, turnOn: true } } });
  await page.click('tn-rules');
  assert.match(page.text(), /Turn off tournament sign-up for LVLUP/);
  assert.doesNotMatch(page.html().split('<section class="tn">')[1].split('</section>')[0], /—|–/);
});
