/** Already paid, package, on the staff page: nothing while the switch is off, the server's answer first, and one press is one message. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BELT_CHOICES } from '../src/tournament-entries.ts';
import { BELT_NAMES, JERSEY_SIZES, LEVEL_NAMES, PRESET_NAMES, PRESETS, presetRules, WHO_NAMES } from '../src/tournament-rules.ts';
import { ANA, EVENT, full, ok } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const T = `/v1/events/${EVENT}/tournament`;
const SIGN_UP = '00000000-0000-4000-8000-0000000000f1';
const rules = presetRules('invitational');
const row = { id: EVENT, title: 'Spring Open', name: 'Spring Open', type: 'tournament', eventType: 'tournament', date: '2027-04-23', endDate: '2027-04-24', time: '', locationId: 'waunakee', published: true, capacity: 50, registered: 1, tournamentOn: true };
const event = { id: EVENT, name: 'Spring Open', locationId: 'waunakee', startsOn: '2027-04-23', signedUp: 1 };
const setup = {
  event, on: false, can: { edit: true, turnOn: true }, saved: { active: true, version: 3, rules, partnerEventId: null }, presets: PRESETS.map(key => ({ key, name: PRESET_NAMES[key], rules: presetRules(key) })), copyFrom: [], partners: [],
  words: { who: WHO_NAMES, levels: LEVEL_NAMES, belts: BELT_NAMES, jerseySizes: JERSEY_SIZES, beltChoices: BELT_CHOICES },
};
const list = { on: true, notice: true, can: { add: true, day: true, notice: true }, chooseBy: '2027-04-09', lastDay: '2027-04-09', columns: ['Student', 'School', 'Amount paid', 'Paid as', 'Extra events', 'Note'], groups: rules.groups.map(group => ({ key: group.key, name: group.name, extras: group.extras.length })) };
const paid = { covers: 'Traditional', coversGroup: 'traditional', coversExtras: 0, boughtExtras: 0, chosen: false, checkGroup: false, told: null, amountPaidCents: 12000, boughtCents: 0, notPaidCents: 0, note: 'Bought <i>early</i>' };
const person = (more = {}) => ({ id: SIGN_UP, memberId: ANA, name: 'Ana <b>Alder', waitlisted: false, school: 'waunakee', visiting: false, age: 11, belt: 'camo', beltName: 'Camo', entry: null, state: 'prepaid', prepaid: paid, owedCents: 0, changes: [], ...more });
const roster = (people: any[], paidList: unknown) => ({
  event, active: true, on: false, people, words: { beltChoices: BELT_CHOICES }, paidList,
  counts: { people: people.length, waitlisted: 0, noEvents: 1, checkGroup: 0, byEvent: [{ key: 'forms', name: 'Traditional Forms', people: 0 }], byGroup: [{ key: 'traditional', name: 'Traditional', people: 0 }], jerseys: [],
    alreadyPaid: { people: people.filter(one => one.prepaid).length, chosen: people.filter(one => one.prepaid?.chosen).length, notChosen: people.filter(one => one.prepaid && !one.prepaid.chosen).length } },
});
const family = { familyId: 'f1', family: 'Alder family', students: ['Ana Alder', 'Bo Alder'], schools: ['LVLUP Waunakee'], reminder: false, lastTold: null, emails: ['alder@example.test'], noEmail: null, subject: 'Choose your events for the Spring Open', body: 'Hi Pat,\n\nAna and Bo are <already> paid.' };
const check = (more = {}) => ({ token: 'token-1', blockers: [], on: true, counts: { families: 1, students: 2, emails: 1, reminders: 0 }, families: [family], toldToday: [], unfinished: null, sent: false, ...more });

async function desk(more: { people?: any[]; list?: unknown; say?: (sent: Sent) => Reply | undefined } = {}) {
  const page = await openDesk('#events', (path, _body, method) => (path === '/v1/desk/events' ? ok({ charges: false, payOnlineSchools: ['waunakee'], events: [row] })
    : path === `/v1/events/${EVENT}/roster` ? ok({ eventId: EVENT, capacity: 50, registered: 1, checking: [], attendees: [{ id: SIGN_UP, memberId: ANA, name: 'Ana Alder', kind: 'member', status: 'registered', registeredAt: null, payment: null }] })
      : path === T && method === 'GET' ? ok(setup) : path === T + '/roster' ? ok(roster(more.people ?? [person()], more.list === undefined ? list : more.list)) : full(path)), sent => more.say?.(sent));
  Object.assign(page.context, { confirm: () => true, crypto: { randomUUID: () => '00000000-0000-4000-8000-00000000abcd' } });
  await page.click('event-jump', { 'data-id': EVENT });
  return { ...page, set: async (id: string, attrs: Record<string, string>, value: string) => { page.type('', id ? { id, ...attrs } : attrs, value); await page.settle(); } };
}

test('switched off, the roster is as it was', async () => {
  const page = await desk({ list: null, people: [person({ prepaid: null, state: 'unpaid' })] });
  assert.doesNotMatch(page.html(), /tn-paid|data-act="tn-(list|one|notice|day-save)"|Mark as already paid/);
});

test('a login that may not add students sees who has chosen, and no buttons for the list', async () => {
  const page = await desk({ list: { ...list, can: { add: false, day: false, notice: false } } });
  assert.match(page.text(), /1 student paid before the CRM\. 0 chose their events, 1 did not yet/);
  assert.match(page.text(), /Package covers Traditional\. Bought &lt;i&gt;early&lt;\/i&gt;.*Has not chosen events yet/);
  assert.match(page.text(), /Already paid, package · \$120/);
  assert.doesNotMatch(page.html(), /data-act="tn-(list|one|notice|day-save)"/);
  assert.doesNotMatch(page.html(), /<b>Alder|<i>early/, 'what somebody typed stays text');
});

test('the list: the answer of the server first, then exactly that many are added, and a new word starts over', async () => {
  const rows = [
    { row: 2, name: 'Ana Alder', state: 'add', message: 'Will be added to the roster.', memberId: ANA, student: 'Ana Alder', school: 'LVLUP Waunakee', amountPaidCents: 12000, groupName: 'Traditional', extras: 1, note: null },
    { row: 3, name: 'No Body', state: 'no_match', message: 'Nobody has this name.', memberId: null, student: null, school: null, amountPaidCents: 8000, groupName: 'Traditional', extras: 0, note: null }];
  const page = await desk({ say: sent => (sent.path.endsWith('/paid/check') ? ok({ rows, adding: 1, saved: false }) : sent.path.endsWith('/paid/save') ? ok({ rows, added: 1, saved: true }) : undefined) });
  await page.click('tn-list');
  await page.click('tn-list-check');
  assert.match(page.text(), /Paste the list first/);
  assert.equal(page.sent.length, 0);
  await page.set('tn-list-text', { 'data-tn-list': '' }, 'Student,Amount paid,Paid as,Extra events\nAna Alder,120,Traditional,1');
  await page.click('tn-list-check');
  assert.match(page.text(), /1 student will be added\..*1 line needs a look, and will not be added/);
  assert.ok(page.text().indexOf('No match') < page.text().indexOf('Will be added to the roster'), 'what needs a look comes first');
  assert.match(page.html(), /Add 1 student</);
  await page.set('tn-list-text', { 'data-tn-list': '' }, 'Student,Amount paid,Paid as,Extra events\nAna Alder,130,Traditional,1');
  assert.doesNotMatch(page.html(), /data-act="tn-list-save"/, 'a changed list is checked again');
  await page.click('tn-list-check');
  await page.click('tn-list-save');
  assert.deepEqual([page.sent.at(-1)!.path, page.sent.at(-1)!.body.adding], [T + '/paid/save', 1]);
  assert.match(page.text(), /1 student was added as already paid\. Nothing was charged/);
});

test('one student, and the last day', async () => {
  const page = await desk({ say: sent => (sent.path.endsWith('/paid/student') ? ok({ added: false, saved: true }) : sent.path.endsWith('/choose-by') ? ok({ chooseBy: sent.body.day }) : undefined) });
  await page.click('tn-one', { 'data-id': SIGN_UP });
  assert.match(page.html(), /id="tn-one-amount"[^>]*value="120\.00"/);
  await page.set('tn-one-amount', { 'data-tn-one': 'amount' }, '135');
  await page.set('', { 'data-tn-one': 'extras' }, '1');
  await page.click('tn-one-save');
  assert.deepEqual(page.sent[0].body, { memberId: ANA, amount: '135', paidAs: 'traditional', extras: 1, note: 'Bought <i>early</i>' });
  assert.doesNotMatch(page.html(), /data-act="tn-day-save"/);
  page.typeInto('tn-day', '2027-04-12');
  await page.settle();
  assert.match(page.html(), /data-act="tn-day-save"/);
  await page.click('tn-day-save');
  assert.deepEqual([page.sent.at(-1)!.path, page.sent.at(-1)!.body], [T + '/choose-by', { day: '2027-04-12' }]);
});

test('the message: the words and the list are shown before Send, and the emails go on until none are left', async () => {
  let sends = 0;
  const page = await desk({ say: sent => {
    if (sent.path.endsWith('/notice/check')) return ok(check());
    if (!sent.path.endsWith('/notice/send')) return undefined;
    sends += 1;
    return ok({ families: 25, emailed: sends === 1 ? 20 : 24, noEmail: 1, failed: 0, left: sends === 1 ? 5 : 0, problems: [{ family: 'Birch family', status: 'none', note: 'No email on file' }], sent: true });
  } });
  await page.click('tn-notice');
  assert.match(page.text(), /1 family, 2 students, 1 email\./);
  assert.match(page.text(), /Choose your events for the Spring Open.*Ana and Bo are &lt;already&gt; paid/s);
  assert.match(page.text(), /Send to 1 family/);
  await page.click('tn-notice-send');
  const pressed = page.sent.filter(sent => sent.path.endsWith('/send'));
  assert.deepEqual([pressed.length, new Set(pressed.map(sent => sent.body.sendId)).size, pressed[0].body.token, pressed[0].body.confirm], [2, 1, 'token-1', true]);
  assert.match(page.text(), /25 families have the message in the app\. 24 emails sent.*Birch family: No email on file/);
});

test('not ready, or nobody left: there is nothing to press', async () => {
  const page = await desk({ say: sent => (sent.path.endsWith('/notice/check') ? ok(check({ blockers: ['Set the last day to choose first.'] })) : undefined) });
  await page.click('tn-notice');
  assert.match(page.html(), /data-act="tn-notice-send" disabled/);
  assert.match(page.text(), /Not ready to send.*Set the last day to choose first/);
  const none = await desk({ say: sent => (sent.path.endsWith('/notice/check') ? ok(check({ families: [], counts: { families: 0, students: 0, emails: 0, reminders: 0 } })) : undefined) });
  await none.click('tn-notice');
  assert.match(none.text(), /nobody to ask now/);
  assert.doesNotMatch(none.html(), /tn-notice-send/);
});

test('paper and the file: the counts, who has not chosen, and what the package covers', async () => {
  const page = await desk({ people: [person(), person({ id: 'x2', name: 'Bo Alder', prepaid: { ...paid, chosen: true }, entry: { groupKey: 'traditional', groupName: 'Traditional', who: 'member', events: ['forms'], eventNames: ['Traditional Forms'], package: false, totalCents: 0, checkGroup: false, reason: null, pays: true } })] });
  const tool = (page.context as any).window?.CrmTournamentDesk ?? (page.context as any).CrmTournamentDesk;
  assert.match(tool.paper('roster'), /By event: Traditional Forms 1.*By group: Traditional 1.*Already paid, package: 2 · chose their events 1 · not yet 1/);
  assert.match(tool.paper('notchosen'), /no events chosen yet: 1.*Ana &lt;b&gt;Alder/s);
  assert.doesNotMatch(tool.paper('notchosen'), /Bo Alder/);
  assert.match(tool.csv(), /Paid before the CRM,Package covers,Chose events\r\n.*120\.00,Traditional,No\r\n.*120\.00,Traditional,Yes/s);
});

test('paid for one event: it can be picked, the roster says when more were picked, and when a part went back', async () => {
  const groups = [...list.groups, { key: 'traditional:one', name: 'Traditional (one event)', extras: 0 }];
  const entry = { groupKey: 'traditional', groupName: 'Traditional', who: 'adp', events: ['forms', 'weapons', 'sparring'], eventNames: ['Traditional Forms', 'Traditional Weapons', 'Traditional Sparring'], package: false, totalCents: 0, checkGroup: false, pays: true };
  const page = await desk({
    list: { ...list, groups },
    people: [person({ name: 'Ana Alder', entry, prepaid: { ...paid, note: null, chosen: true, overOne: true, amountPaidCents: 8000 } }),
      person({ id: '00000000-0000-4000-8000-0000000000f2', name: 'Bo Alder', prepaid: { ...paid, note: null, boughtCents: 500, backCents: 2000, notPaidCents: 2000 } })],
    say: sent => (sent.path.endsWith('/paid/student') ? ok({ added: true, saved: true, warning: 'Their family cannot see this tournament.' }) : undefined),
  });
  assert.match(page.text(), /Check: paid the price for one event, and picked 3/);
  assert.match(page.text(), /Check: \$20 of the payment for extra events was given back/);
  assert.match(page.text(), /Needs a check 2/);
  await page.click('tn-one', { 'data-id': SIGN_UP });
  assert.match(page.html(), /<option value="traditional:one"[^>]*>Traditional \(one event\)/);
  await page.set('', { 'data-tn-one': 'paidAs' }, 'traditional:one');
  await page.click('tn-one-save');
  assert.equal(page.sent.at(-1)!.body.paidAs, 'traditional:one');
  assert.match(page.text(), /Their family cannot see this tournament\./, 'a warning stays on the page');
});

test('an email the mail service did not take: the page says so, and the same press goes on later', async () => {
  let taken = false;
  const page = await desk({ say: sent => {
    if (sent.path.endsWith('/notice/check')) return ok(check());
    if (!sent.path.endsWith('/notice/send')) return undefined;
    return ok({ families: 3, emailed: taken ? 3 : 1, noEmail: 0, failed: 0, left: taken ? 0 : 2, refused: taken ? 0 : 2, problems: taken ? [{ family: 'Birch family', status: 'failed', note: 'The connection was lost, so this email may have gone out. Look in Messages.' }] : [], sent: true });
  } });
  await page.click('tn-notice');
  await page.click('tn-notice-send');
  assert.match(page.text(), /The mail service did not take 2 emails\. Nothing was lost\. Wait a few minutes and press the button again\./);
  taken = true;
  await page.click('tn-notice-send');
  const pressed = page.sent.filter(sent => sent.path.endsWith('/send'));
  assert.equal(new Set(pressed.map(sent => sent.body.sendId)).size, 1);
  assert.match(page.text(), /Look at these:.*Birch family: The connection was lost, so this email may have gone out/s);
  assert.doesNotMatch(page.text(), /No email went to:/);
});

test('the preview says who reads only about one student, and who is not an active student', async () => {
  const more = { ...family, emails: ['alder@example.test', 'momtwo@example.test'], only: [{ emails: ['momtwo@example.test'], students: ['Bo <i>Alder'], subject: 's', body: 'b' }], notActive: ['Ana Alder'] };
  const page = await desk({ people: [person({ notActive: true }), person({ id: 'x2', name: 'Bo Alder', maybeTwice: true })], say: sent => (sent.path.endsWith('/notice/check') ? ok(check({ families: [more] })) : undefined) });
  assert.match(page.text(), /Not an active student now/);
  assert.match(page.text(), /May be here twice: on the already paid list, and as a guest with the same name/);
  await page.click('tn-notice');
  assert.match(page.html(), /momtwo@example\.test reads only about Bo &lt;i&gt;Alder\./);
  assert.match(page.text(), /Ana Alder: not an active student now/);
});

test('the list says that a payment is being checked', async () => {
  const page = await desk({ say: sent => (sent.path.endsWith('/paid/check') ? ok({ rows: [{ row: 2, name: 'Ana Alder', state: 'checking', message: 'A payment is still being checked. Not added.' }], adding: 0, already: 0, notAdded: 1 }) : undefined) });
  await page.click('tn-list');
  await page.set('', { 'data-tn-list': 'text' }, 'x');
  await page.click('tn-list-check');
  assert.match(page.text(), /Payment being checked/);
});
