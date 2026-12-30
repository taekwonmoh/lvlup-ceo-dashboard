/** Tournaments on the staff page: only a tournament shows it, the form sends what is on it, and every price is the server's. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  for (const other of [{ type: 'summer_camp', eventType: 'summer_camp', tournamentOn: false }, { locationId: 'goninjaW', brand: 'goninja', tournamentOn: false }]) {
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
  assert.deepEqual([page.sent[0].path, page.sent[0].body.version, page.sent[0].body.active, page.sent[0].body.rules.groups.map((one: any) => one.oneCents)], [T, 0, false, [3000, 3000, 5000, 6000]]);
  assert.match(page.text(), /does not use them until you check “Use these events and prices for this tournament” and save again/);
});

test('staff change a price, an event, who it is for, the fee, and the package, and the server gets exactly that', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? { status: 409, body: { error: { code: 'stale', message: 'Somebody else changed this tournament.' } } } : undefined) });
  await page.click('tn-rules');
  assert.match(page.text(), /Traditional \$60, package \$120\. \$40 for one event only\. For everybody\. Traditional Forms, Traditional Weapons, Traditional Sparring, and 5 that cost extra\./, 'closed, a part says what is in it');
  assert.ok((page.html().match(/data-tn="/g) || []).length < 12, 'the form opens short');
  await page.click('tn-fold', { 'data-key': 'group.traditional' });
  assert.match(page.html(), /data-tn="groups\.2\.oneCents" value="60\.00"/);
  await page.set({ 'data-tn': 'groups.2.oneCents', 'data-money': '' }, '$62.50');
  await page.set({ 'data-tn': 'groups.2.name' }, 'Color Belts');
  await page.set({ 'data-tn': 'groups.0.who', 'data-in': 'visiting' }, false);
  await page.set({ 'data-tn': 'groups.0.allow.combat' }, 'extra');
  await page.set({ 'data-tn': 'groups.2.allow.weapons' }, '');
  await page.set({ 'data-tn': 'partner' }, SPRING);
  await page.set({ 'data-tn': 'fee' }, false);
  await page.set({ 'data-tn': 'levelOf.camo' }, 'beginner');
  await page.click('tn-fold', { 'data-key': 'events' });
  await page.tap('tn-event-add', 'Add an event');
  await page.set({ 'data-tn': 'events.8.name' }, 'Board Breaking');
  await page.click('tn-save');
  const { rules, version, partnerEventId } = page.sent[0].body;
  assert.deepEqual([version, partnerEventId, rules.fee, rules.levelOf.camo, rules.events[8]], [3, SPRING, null, 'beginner', { key: 'event_1', name: 'Board Breaking' }]);
  assert.deepEqual([rules.groups[2].oneCents, rules.groups[2].name, rules.groups[2].included, rules.groups[0].who, rules.groups[0].extras], [6250, 'Color Belts', ['forms', 'sparring'], ['adp', 'member'], ['combat']]);
  assert.match(page.text(), /Somebody else changed this tournament/);
  assert.match(page.html(), /value="\$62\.50"/, 'nothing typed is lost when it is refused');
  // Closing asks first.
  Object.assign(page.context, { confirm: () => false });
  await page.click('event-close');
  assert.match(page.html(), /data-act="tn-save"/);
  assert.equal(page.leaving(), true);
});

test('the fee: none at the Invitational, one for each person at an ATA Regional, staff can still pick only with extra events, and a new fee starts as one for each person', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? ok(setup({ saved: { active: true, version: 4, rules: sent.body.rules, partnerEventId: null } })) : undefined) });
  const HINT = /The Invitational and the Intra-School are LVLUP tournaments and have no fee\. A Standard ATA Regional has one ATA sign-up fee for each person, because the ATA sign-up site charges the school for each person\. A promo code never lowers a fee\./;
  const ATA_FEE = { name: 'ATA sign-up fee', cents: 500, who: ['adp', 'member', 'visiting'], when: 'always', per: 'sign_up', keep: true };
  await page.click('tn-rules');
  assert.match(page.text(), /Fee No fee/, 'the Invitational is an LVLUP tournament');
  await page.click('tn-fold', { 'data-key': 'fee' });
  assert.match(page.text(), HINT);
  assert.doesNotMatch(page.text(), /Once for each person means/);
  // The ready-made Regional set has the fee, for everybody the school signs up there.
  await page.tap('tn-preset', 'Standard ATA Regional');
  assert.match(page.text(), /Fee ATA sign-up fee, \$5, once for each person\. Not refundable/, 'closed, the part says the rule');
  assert.doesNotMatch(page.text(), /Processing fee/);
  await page.click('tn-fold', { 'data-key': 'fee' });
  assert.match(page.text(), HINT);
  assert.match(page.text(), /Once for each person means one fee in this tournament\. Adding or changing events later never adds it again\./);
  assert.match(page.html(), /<option value="always" selected>With the first event, whatever it is<\/option><option value="extras">Only with extra events<\/option>/);
  assert.match(page.html(), /<option value="sign_up" selected>Once for each person<\/option><option value="event">For each event<\/option>/);
  await page.click('tn-save');
  assert.deepEqual(page.sent[0].body.rules.fee, ATA_FEE, 'the $5 is kept on a refund, by the owner\'s rule');
  // The older kind of fee is still one of the two choices, and it is sent as staff set it.
  await page.click('tn-rules');
  await page.click('tn-fold', { 'data-key': 'fee' });
  await page.set({ 'data-tn': 'fee.when' }, 'extras');
  await page.click('tn-save');
  assert.deepEqual(page.sent.at(-1)!.body.rules.fee, { ...ATA_FEE, when: 'extras' });
  // Keeping the fee on a refund: the hint says what a refund leaves and what a second sign-up costs. It is not there while the box is off.
  await page.click('tn-rules');
  await page.click('tn-fold', { 'data-key': 'fee' });
  const KEPT = /With Keep the fee on, a refund from the roster leaves the fee at the school\. Somebody who cancels and signs up again pays the fee again\. Give one of them back by hand in Billing, under Transactions\./;
  assert.match(page.text(), KEPT, 'the ready-made Regional keeps the fee');
  await page.set({ 'data-tn': 'fee.keep' }, false);
  assert.doesNotMatch(page.text(), KEPT);
  await page.set({ 'data-tn': 'fee.keep' }, true);
  assert.match(page.text(), KEPT);
  // Taken out and added again, a fee starts as one for each person, for everybody: a guest that staff sign up pays it too.
  await page.click('tn-rules');
  await page.click('tn-fold', { 'data-key': 'fee' });
  await page.set({ 'data-tn': 'fee' }, false);
  await page.set({ 'data-tn': 'fee' }, true);
  await page.click('tn-save');
  assert.deepEqual(page.sent.at(-1)!.body.rules.fee, ATA_FEE);
});

test('a tournament that families do not pay LVLUP for: Fee says there is none, and the saved fee is not shown as one', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? ok(setup({ saved: { active: true, version: 4, rules: sent.body.rules, partnerEventId: null } })) : undefined) });
  const NONE = /Fee No fee\. Families do not pay LVLUP for this tournament/;
  await page.click('tn-rules');
  await page.tap('tn-preset', 'Standard ATA Regional');
  assert.match(page.text(), /Fee ATA sign-up fee, \$5/);
  assert.doesNotMatch(page.text(), NONE);
  // Out of our region: families register on the ATA site.
  await page.set({ 'data-tn': 'paidTo' }, 'ata');
  assert.match(page.text(), NONE);
  assert.doesNotMatch(page.text(), /Fee ATA sign-up fee, \$5/);
  await page.click('tn-fold', { 'data-key': 'fee' });
  assert.match(page.text(), /Families do not pay LVLUP for this tournament, so this fee is not added and nobody is shown it\./);
  // Back to LVLUP: the fee is there again, as it was.
  await page.set({ 'data-tn': 'paidTo' }, 'lvlup');
  assert.doesNotMatch(page.text(), NONE);
  await page.click('tn-save');
  assert.deepEqual([page.sent[0].body.rules.paidTo, page.sent[0].body.rules.fee.name, page.sent[0].body.rules.fee.keep], ['lvlup', 'ATA sign-up fee', true]);
  // An older tournament that is paid to the host, copied: the same.
  await page.click('tn-rules');
  await page.set({ 'data-tn': 'copy' }, SPRING);
  assert.match(page.text(), NONE);
});

test('a fee that staff add to an Invitational by hand starts for everybody, visiting schools too', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? ok(setup({ saved: { active: true, version: 4, rules: sent.body.rules, partnerEventId: null } })) : undefined) });
  await page.click('tn-rules');
  await page.click('tn-fold', { 'data-key': 'fee' });
  await page.set({ 'data-tn': 'fee' }, true);
  await page.click('tn-save');
  assert.deepEqual(page.sent[0].body.rules.fee, { name: 'ATA sign-up fee', cents: 500, who: ['adp', 'member', 'visiting'], when: 'always', per: 'sign_up', keep: true });
});

test('the money and the copy of last time: a price that is not a price is sent as wrong, never as zero', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? { status: 400, body: { error: { message: 'Traditional, price: enter a price from $0 to $1,000.' } } } : undefined) });
  await page.click('tn-rules');
  await page.set({ 'data-tn': 'groups.2.oneCents', 'data-money': '' }, 'sixty');
  await page.click('tn-save');
  assert.equal(page.sent[0].body.rules.groups[2].oneCents, 'wrong');
  await page.set({ 'data-tn': 'copy' }, SPRING);
  await page.click('tn-save');
  assert.deepEqual([page.sent[1].body.rules.paidTo, page.sent[1].body.rules.groups[2].oneCents], ['host', 5500]);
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
  assert.match(page.text(), /Check the events\./);
  assert.doesNotMatch(page.text(), /Pick a group and check/, 'the group is already picked');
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
  assert.deepEqual(page.posts(`${T}/entries/${SIGN_UP}/handled`).map(one => one.body), [{ owedCents: 2000 }], 'the amount on the screen goes with it');
});

test('the roster filters, prints a list for each event, and the file never runs what a family typed', async () => {
  const page = await desk({ people: [person(), person({ id: SIGN_UP.slice(0, -1) + '2', name: 'Kim Example', visiting: true, school: 'Sample, Martial Arts', belt: 'red', beltName: 'Red', age: 13, entry: entry({ events: ['combat'], eventNames: ['Combat Weapons'] }), state: 'unpaid' }), person({ id: SIGN_UP.slice(0, -1) + '3', name: 'Lee Example', entry: null, state: 'unpaid' })] });
  assert.match(page.text(), /3 competitors.*Traditional Forms 1.*Free jerseys: Youth L × 2.*3 of 3 shown/);
  const tool = page.context.CrmTournamentDesk as { csv(): string; paper(what: string): string };
  const csv = tool.csv();
  assert.match(csv, /'=Ana <b>Alder,/);
  assert.match(csv, /Kim Example,"Sample, Martial Arts",13,Red,Traditional,Signed up,,X,,,85\.00,,Not paid/);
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

test('the roster says what was paid, what it costs now, and where the money of a package is', async () => {
  const pack = (more = {}) => entry({ package: true, jerseySize: 'Youth L', otherDate: 'Spring Invitational', otherDateOff: false, ...more });
  const list = [
    person({ id: 'a1', name: 'Changed Down', entry: entry({ totalCents: 15000 }), paidCents: 18000, owedCents: -3000 }),
    person({ id: 'a2', name: 'Paid Even', paidCents: 8500 }),
    person({ id: 'a3', name: 'Second Unpaid', entry: pack({ pays: false, totalCents: 0 }), state: 'package_unpaid', packageDueCents: 12000 }),
    person({ id: 'a4', name: 'Second Alone', entry: pack({ pays: false, totalCents: 0, otherDateOff: true }), state: 'package' }),
    person({ id: 'a5', name: 'Went Back', state: 'refunded' }), person({ id: 'a6', name: 'Old System', state: 'gymdesk', paidCents: 4500, entry: entry({ totalCents: 4500 }) }),
  ];
  const page = await desk({ people: list });
  const text = page.text();
  assert.match(text, /Changed Down.*?Paid · \$180, price \$150 \$30 to give back/);
  assert.match(text, /Paid Even.*?Paid · \$85 (?!,)/);
  assert.match(text, /Second Unpaid.*?Package, also Spring Invitational.*?Package not paid · \$120, due on Spring Invitational/);
  assert.match(text, /Second Alone.*?Package\. Spring Invitational was canceled · Jersey Youth L.*?Paid with the package/);
  assert.match(text, /Went Back.*?Refunded · price \$85/);
  assert.match(text, /Old System.*?Paid before, in GymDesk · \$45/);
  await page.tap('tn-filter', 'Payment went back');
  assert.match(page.text(), /1 of 6 shown/);
  await page.click('tn-clear');
  assert.match((page.context.CrmTournamentDesk as { csv(): string }).csv(), /Changed Down,.*,150\.00,180\.00,Paid,\$30 to give back,/);
  await page.tap('tn-filter', 'Not paid');
  assert.match(page.text(), /1 of 6 shown.*Second Unpaid/, 'a package nobody paid for is not paid on this date either');
});

test('the printed roster asks for paper on its side, and still fits on upright paper', async () => {
  const page = await desk();
  const paper = (page.context.CrmTournamentDesk as { paper(what: string): string }).paper('roster');
  assert.match(paper, /<table class="tn-wide">.*<th class="x"><span>Combat Weapons<\/span><\/th>/s, 'the names of the events stand up');
  const css = readFileSync(new URL('../ui/tournament-desk.css', import.meta.url), 'utf8');
  assert.match(css, /@page tn-side \{ size: letter landscape;/);
  assert.match(css, /#tn-print\.tn-side \{ page: tn-side; \}/);
  assert.match(css, /\.tn-wide \{ table-layout: fixed;/);
  assert.match(css, /\.tn-form \.ev-form-group \{ grid-template-columns: minmax\(0, 1fr\)/, 'a long name does not push the form off a phone');
  assert.match(css, /#tn-print table \{ width: calc\(100% - 2pt\)/, 'the outside border stays on the paper');
});

test('the front desk is told who sets the prices, and nobody is told to press a button that is not there', async () => {
  const page = await desk({ row: { tournamentOn: false, noPrice: ['member', 'guest'] }, setup: { on: true, saved: null, can: { edit: false, turnOn: false } } });
  const text = page.text();
  assert.match(text, /No events or prices yet\. A school lead or an admin sets them up\. Until then, nobody can sign up for this tournament\./);
  assert.doesNotMatch(text, /You can set up|Pick a ready-made set/);
  assert.match(text, /Waunakee · No prices yet/, 'not "Included", which reads as free');
  const note = (page.context.CrmTournamentDesk as { editorNote(...args: unknown[]): string }).editorNote;
  assert.match(note('Tournament', '', { locationId: 'waunakee' }, false), /ask a school lead or an admin/);
  assert.doesNotMatch(note('Tournament', '', { locationId: 'waunakee' }, false), /press Tournament events and prices/);
  assert.match(note('Tournament', '', { locationId: 'waunakee' }, true), /press Tournament events and prices.*For an Invitational, pick All LVLUP schools under Visibility/);
});

test('an Invitational for one school says so, and the list for the second date says why one is missing', async () => {
  const winter = { id: SIGN_UP, name: 'Winter Warrior', startsOn: '2027-01-30', published: true, preset: 'intra_school', isSet: true };
  const page = await desk({ setup: { partners: [{ id: SPRING, name: 'Spring Invitational', startsOn: '2027-04-10', published: false, preset: null, isSet: false }, winter] } });
  await page.click('tn-rules');
  assert.match(page.text(), /Only Waunakee families can sign up\. For every LVLUP school, press Edit/);
  assert.match(page.text(), /2-Invitational Package\. Pick the other tournament, or families do not see the package/);
  await page.click('tn-fold', { 'data-key': 'package' });
  assert.match(page.text(), /Spring Invitational, [^<]*? \(draft, no prices yet\)/);
  assert.match(page.text(), /Set up the other tournament first.*Not in the list, because the set is another one: Winter Warrior\./);
  assert.doesNotMatch(page.html(), /<option[^>]*>Winter Warrior/);
  const all = await desk({ row: { allSchools: true } });
  await all.click('tn-rules');
  assert.doesNotMatch(all.text(), /families can sign up\. For every/);
});

test('after the prices are saved the page goes back to the top of the tournament part', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? ok(setup()) : undefined) });
  const went: unknown[] = [];
  const document = page.context.document as any;
  const find = document.querySelector;
  document.querySelector = (what: string) => (what === '.tn' ? { scrollIntoView: (how: unknown) => went.push(how) } : find.call(document, what));
  await page.click('tn-rules');
  await page.click('tn-save');
  assert.equal(went.length, 2, 'once when the form opens and once when it is saved');
  assert.match(page.text(), /Saved\. New sign-ups use these events and prices/);
});

test('a tournament that was moved to a Go Ninja school can be turned off there, and nothing else', async () => {
  const page = await desk({ row: { locationId: 'goninjaW', brand: 'goninja' }, say: sent => (sent.method === 'PUT' ? ok(setup({ saved: { active: false, version: 4, rules: sent.body.rules, partnerEventId: null } })) : undefined) });
  assert.match(page.text(), /This event is at a Go Ninja school now\. Tournaments are only for LVLUP/);
  assert.doesNotMatch(page.html(), /data-act="tn-(rules|add|edit)"/);
  await page.click('tn-off');
  assert.deepEqual([page.sent[0].body.active, page.sent[0].body.version], [false, 3]);
});

test('Take on the roster closes the event, so the register is not hidden behind it', async () => {
  const page = await desk();
  const answer = { eventId: EVENT, capacity: 50, registered: 1, checking: [], attendees: [{ id: SIGN_UP, memberId: ANA, name: 'Ana Alder', kind: 'member', status: 'registered', registeredAt: null, payment: null, unpaid: { amountCents: 8500 } }] };
  const due = await openDesk('#events', path => (path === '/v1/desk/events' ? ok({ charges: false, events: [row()] }) : path === `/v1/events/${EVENT}/roster` ? ok(answer) : path === T ? ok(setup()) : path === T + '/roster' ? ok(roster()) : full(path)));
  await due.click('event-jump', { 'data-id': EVENT });
  assert.match(due.html(), /id="event-detail"/);
  await due.click('roster-pay', { 'data-event': EVENT, 'data-rid': SIGN_UP });
  assert.doesNotMatch(due.html(), /id="event-detail"/);
  assert.match(due.text(), /Event payment/);
  assert.ok(page);
});

test('taking somebody off one date of a package says what happens to the other date', async () => {
  const page = await desk({ say: sent => (sent.path.endsWith('/cancel') ? ok({ persisted: true, cancelled: true, paid: true, leftCents: 12000, paidCents: 12000, paymentCents: 12000, people: 1, tournament: { text: 'This was one date of a 2-tournament package. The other date, Spring Invitational, is still on.', told: true } }) : undefined) });
  await page.click('roster-cancel', { 'data-event': EVENT, 'data-rid': SIGN_UP });
  assert.match(page.text(), /Spring Invitational, is still on\. Someone who handles billing has a task about it\./);
});

test('while tournaments are not in use, the front desk sees no tournament part, and nobody is told that families cannot sign up for an event with its own price', async () => {
  const front = { edit: false, turnOn: false };
  const priced = { tournamentOn: false, memberPriceCents: 6000, nonMemberPriceCents: 6000, noPrice: [] };
  assert.doesNotMatch((await desk({ row: priced, setup: { on: false, saved: null, can: front } })).html(), /class="tn"|nobody can sign up/i);
  for (const can of [front, { edit: true, turnOn: false }]) {
    const text = (await desk({ row: priced, setup: { on: true, saved: null, can } })).text();
    assert.match(text, /Until then, families sign up at the price of the event\./);
    assert.doesNotMatch(text, /nobody can sign up/i);
  }
  // A price for students only, on an event for everybody, still lets students sign up.
  assert.match((await desk({ row: { ...priced, noPrice: ['guest'] }, setup: { on: false, saved: null } })).text(), /families sign up at the price of the event/);
  assert.match((await desk({ row: { ...priced, noPrice: ['member', 'guest'] }, setup: { on: false, saved: null } })).text(), /nobody can sign up for this tournament/);
});

test('a change on a package after its first date says that nothing goes back', async () => {
  const noRefund = 'A 2-tournament package cannot be refunded after the first tournament.';
  const page = await desk({ say: sent => {
    if (sent.path === T + '/quote') return ok({ person: person0, price: null });
    if (sent.path === `${T}/entries/${SIGN_UP}`) return ok({ after: { ...entry(), lines: [{ label: 'Traditional', cents: 12000 }], totalCents: 12000 }, paid: true, owedCents: 0, noRefund, saved: sent.body.preview !== true });
    return undefined;
  } });
  await page.tap('tn-edit', 'Change');
  await page.set({ 'data-tn-event': 'combat' }, false);
  assert.match(page.text(), /Nothing to give back\. A 2-tournament package cannot be refunded after the first tournament\./);
  assert.doesNotMatch(page.text(), /\$\d+ to give back/);
});

test('the family price: staff see it with the other prices, change it, turn it off, and the server gets exactly that', async () => {
  const page = await desk({ say: sent => (sent.method === 'PUT' ? ok(setup({ saved: { active: true, version: 4, rules: sent.body.rules, partnerEventId: null } })) : undefined) });
  await page.click('tn-rules');
  assert.match(page.text(), /Family price From the 3rd person of a family: Tigers &amp; Beginners \$25, Tiger Leaders \$25, Traditional \$35, each extra event \$10/, 'closed, it says the amounts');
  await page.click('tn-fold', { 'data-key': 'family' });
  assert.match(page.text(), /two others of the same family account are already signed up for this tournament at the usual price/);
  assert.match(page.text(), /nobody is billed again and nobody gets money back by itself/);
  assert.match(page.text(), /Traditional Usual price \$60, package \$120/);
  assert.match(page.html(), /data-tn="groups\.2\.family\.oneCents" value="35\.00"/);
  assert.match(page.html(), /data-tn="groups\.2\.family\.packageCents" value="70\.00"/);
  assert.match(page.html(), /data-tn="family\.extra\.oneCents" value="10\.00"/);
  await page.set({ 'data-tn': 'groups.0.family.oneCents', 'data-money': '' }, '$20');
  await page.set({ 'data-tn': 'groups.0.family.packageCents', 'data-money': '' }, '');
  await page.set({ 'data-tn': 'family.extra.oneCents', 'data-money': '' }, '12.50');
  await page.click('tn-save');
  let { rules } = page.sent[0].body;
  assert.deepEqual([rules.family, rules.groups[0].family, rules.groups[2].family], [{ from: 3, extra: { oneCents: 1250, packageCents: 2000 } }, { oneCents: 2000, packageCents: null }, { oneCents: 3500, packageCents: 7000 }]);
  // Turned off, and on again: it starts at the usual prices, so nothing is lower until somebody types it.
  await page.click('tn-rules');
  await page.click('tn-fold', { 'data-key': 'family' });
  await page.set({ 'data-tn': 'family' }, false);
  assert.match(page.text(), /Family price No family price/);
  assert.doesNotMatch(page.html(), /data-tn="groups\.\d\.family\./);
  await page.click('tn-save');
  rules = page.sent[1].body.rules;
  assert.equal(rules.family, null);
  // A set with no family price, the Regional: nothing is shown until the box is checked.
  await page.click('tn-rules');
  await page.tap('tn-preset', 'Regional');
  await page.click('tn-fold', { 'data-key': 'family' });
  assert.doesNotMatch(page.html(), /data-tn="family\.extra/);
  await page.set({ 'data-tn': 'family' }, true);
  assert.match(page.html(), /data-tn="groups\.0\.family\.oneCents" value="55\.00"/);
  assert.match(page.html(), /data-tn="family\.extra\.oneCents" value="20\.00"/);
  await page.set({ 'data-tn': 'groups.0.family.oneCents', 'data-money': '' }, '45');
  await page.click('tn-save');
  rules = page.sent[2].body.rules;
  assert.deepEqual([rules.family, rules.groups.map((group: any) => group.family)], [{ from: 3, extra: { oneCents: 2000, packageCents: 4000 } }, [{ oneCents: 4500, packageCents: null }, null, null]]);
});

test('signing up the third child of a family: the page says what the CRM counts, shows its price, and asks for a reason when staff say otherwise', async () => {
  const third = { ...person0, groups: (person0 as any).groups.map((group: any) => (group.key === 'traditional' ? { ...group, oneCents: 3500, fullCents: 6000 } : group)), extraCents: 1000, familyPrice: { name: '3rd family member price', from: 3 } };
  const page = await desk({ say: sent => {
    if (sent.path === T + '/quote') {
      const used = sent.body.familyPrice !== false;
      return ok({
        person: used ? third : person0, family: { name: '3rd family member price', from: 3, counted: true, used },
        price: sent.body.entry ? { lines: [{ label: used ? 'Traditional, 3rd family member price' : 'Traditional', cents: used ? 3500 : 6000 }], totalCents: used ? 3500 : 6000, paidTo: 'lvlup' } : null,
      });
    }
    if (sent.path === T + '/sign-up') return ok({ persisted: true, draft: { status: 'registered' } }, 201);
    return undefined;
  } });
  await page.tap('tn-add', 'Sign up a student');
  await page.click('roster-pick', { 'data-event': EVENT, 'data-id': ANA, 'data-name': 'Ana Alder' });
  assert.match(page.text(), /Traditional, \$35 \(fits this student\)/, 'the price of the third one, as the server sent it');
  assert.equal('familyPrice' in page.posts(T + '/quote')[0].body, false, 'the page does not say who is the third: the CRM counts');
  await page.set({ 'data-tn-event': 'forms' }, true);
  assert.match(page.html(), /data-tn-p="family" checked/);
  assert.match(page.text(), /3rd family member price Two others of this family are signed up at the usual price, so the CRM counts this one as the 3rd family member\./);
  assert.match(page.text(), /Traditional, 3rd family member price \$35 Total \$35/);
  assert.doesNotMatch(page.html(), /id="tn-reason"/);
  // Staff untick it: the usual price, and a reason is asked for.
  await page.set({ 'data-tn-p': 'family' }, false);
  assert.match(page.text(), /Total \$60/);
  assert.match(page.text(), /You changed it, so write a reason\./);
  assert.match(page.html(), /id="tn-reason"[^>]*placeholder="Why the family price, or why not"/);
  await page.set({ 'data-tn-p': 'reason' }, 'Billed with the other household');
  await page.click('tn-person-save');
  const sent = page.posts(T + '/sign-up')[0].body;
  assert.deepEqual([sent.familyPrice, sent.reason, 'price' in sent], [false, 'Billed with the other household', false]);
});

test('the roster says who has the family price, and a change keeps it without counting the family again', async () => {
  const has = person({ entry: entry({ totalCents: 4500, familyPrice: true }) });
  const page = await desk({ people: [has], say: sent => {
    if (sent.path === T + '/quote') return ok({ person: person0, family: { name: '3rd family member price', from: 3, counted: false, used: sent.body.familyPrice === true }, price: null });
    if (sent.path === `${T}/entries/${SIGN_UP}`) return ok({ before: entry({ totalCents: 4500 }), after: { ...entry({ totalCents: 4500 }), lines: [{ label: 'Traditional, 3rd family member price', cents: 3500 }], paidTo: 'lvlup' }, owedCents: 0, paid: false, family: { name: '3rd family member price', from: 3, counted: true, used: true }, saved: false });
    return undefined;
  } });
  assert.match(page.text(), /Traditional · Family price/);
  await page.tap('tn-edit', 'Change');
  assert.equal(page.posts(T + '/quote')[0].body.familyPrice, true, 'the price they have is sent, so nothing is counted again');
  assert.equal(page.posts(`${T}/entries/${SIGN_UP}`)[0].body.familyPrice, true);
  assert.match(page.html(), /data-tn-p="family" checked/);
  assert.match(page.text(), /They signed up at this price, and keep it\./);
  assert.doesNotMatch(page.text(), /You changed it/);
});
