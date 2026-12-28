/** Email and Text on an event roster, pressed for real against a stubbed API. Invented people. Nothing is sent. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANA, EVENT, full, ok } from './live-desk-fixtures.ts';
import { openDesk, type Reply, type Sent } from './live-desk-harness.ts';

const id = (n: number) => `00000000-0000-4000-8000-0000000004${String(n).padStart(2, '0')}`;
const PEOPLE = [
  { id: id(1), name: 'Ava Alder', status: 'registered', unpaid: false, noWaiver: false, guest: false },
  { id: id(2), name: 'Ben Alder', status: 'registered', unpaid: true, noWaiver: false, guest: false },
  { id: id(3), name: 'Eli <i>Elm</i>', status: 'waitlisted', unpaid: false, noWaiver: true, guest: false },
];
const PATH = `/v1/events/${EVENT}/messages`;
const EVENTS = ok({ charges: false, payOnlineSchools: [], events: [{
  id: EVENT, title: 'Winter Camp', name: 'Winter Camp', type: 'camp', eventType: 'camp', date: '2027-01-20', endDate: '2027-01-20', time: '', locationId: 'waunakee', capacity: 9, registered: 2, tiers: [] }] });
const roster = (more = {}) => ok({ eventId: EVENT, capacity: 9, registered: 2, checking: [], attendees: [{ id: id(1), memberId: ANA, name: 'Ava Alder', kind: 'member', status: 'registered' }], ...more });
const page = (messages: unknown[] = []) => ok({ event: { id: EVENT, name: 'Winter Camp', when: 'Wednesday, January 20', locationId: 'waunakee' }, people: PEOPLE, messages });
const plan = (more = {}) => ok({
  channel: 'sms', held: [{ id: id(3), name: 'Eli <i>Elm</i>', reason: 'opted_out' }], removed: 0, batchSize: 1,
  recipients: [
    { id: id(1), ids: [id(1), id(2)], name: 'Ava Alder and Ben Alder', to: [{ key: 'k1', address: '+16085550101', name: 'Pat Alder', relation: 'Mom', on: true }, { key: 'k2', address: '+16085550102', name: 'Sam Alder', relation: 'Dad', on: true, people: 'Ben Alder' }] },
    { id: id(4), ids: [id(4)], name: 'Bo Birch', to: [{ key: 'k3', address: 'Number ending in 0103', name: 'Robin Birch', relation: 'Parent', on: true }] }],
  samples: [{ name: 'Ava Alder and Ben Alder', subject: '', text: 'Hi! Ava and Ben can bring a snack.' }], size: { characters: 170, parts: 2 }, replyElsewhere: ['LVLUP Verona'],
  deliveryOn: true, testMode: false, quietHours: false, ...more });

type Special = (sent: Sent) => Reply | undefined;
const desk = async (special: Special = () => undefined, more: object = { canMessage: true }) => {
  const at = await openDesk('#events', path => path === '/v1/desk/events' ? EVENTS : path === `/v1/events/${EVENT}/roster` ? roster(more) : full(path), sent => {
    const own = special(sent);
    if (own) return own;
    if (sent.path !== PATH) return undefined;
    return sent.method === 'GET' ? page() : sent.body.confirm ? ok({ sent: true, results: [{ id: 'x', ids: sent.body.registrationIds, status: 'sent', reason: null }] }) : plan();
  });
  await at.click('event-jump', { 'data-id': EVENT });
  return at;
};
const write = async (at: Awaited<ReturnType<typeof desk>>, words = 'Hi! {first} can bring a snack.') => {
  await at.click('em-open', { 'data-kind': 'events', 'data-id': EVENT, 'data-channel': 'sms' });
  at.typeInto('em-body', words);
};

test('without the switch the roster has no buttons and asks for nothing', async () => {
  const at = await desk(() => undefined, {});
  assert.doesNotMatch(at.html(), /em-bar|em-open/);
  assert.equal(at.count(PATH), 0);
});

test('Email and Text open the list, and each group ticks its people', async () => {
  const at = await desk();
  assert.match(at.html(), /data-act="em-open"[^>]*data-channel="email">Email<\/button>/);
  await write(at);
  assert.match(at.text(), /Everyone 3 *Going 2 *Waitlist 1 *Not paid 1 *No waiver 1/);
  assert.match(at.text(), /3 people picked\. Each family gets one message\./);
  assert.match(at.html(), /Eli &lt;i&gt;Elm/);
  await at.click('em-group', { 'data-id': 'unpaid' });
  assert.match(at.text(), /1 person picked/);
  await at.click('em-pick', { 'data-id': id(1) });
  await at.click('em-review');
  assert.deepEqual([at.sent[0].body.registrationIds, at.sent[0].body.audience, at.sent[0].body.confirm], [[id(1), id(2)], 'picked', undefined]);
  assert.equal(at.sent[0].body.body, 'Hi! {first} can bring a snack.');
});

test('the review says who gets it, who does not and why, the words, and the length', async () => {
  const at = await desk();
  await write(at);
  await at.click('em-review');
  assert.match(at.text(), /2 families will get it/);
  assert.match(at.text(), /Hi! Ava and Ben can bring a snack\./);
  assert.match(at.text(), /Up to 170 characters, 2 texts for each phone\./);
  assert.match(at.text(), /Asked us to stop texting \(1\)/);
  assert.match(at.text(), /Some families go to LVLUP Verona\. Their replies go to that school’s inbox\./);
  assert.match(at.text(), /Sam Alder · Dad · only for Ben Alder/);
  assert.equal(at.sent.some(row => row.body.confirm), false);
});

test('Send goes out in batches with one id, only to what is ticked, and a double press sends once', async () => {
  const at = await desk();
  await write(at);
  await at.click('em-review');
  await at.click('em-to', { 'data-id': id(1), 'data-to': 'k2' });
  await Promise.all([at.click('em-send'), at.click('em-send')]);
  const sends = at.sent.filter(row => row.body.confirm);
  assert.deepEqual(sends.map(row => [row.body.registrationIds, row.body.to]), [[[id(1), id(2)], ['k1']], [[id(4)], ['k3']]]);
  assert.equal(new Set(at.sent.map(row => row.body.sendId)).size, 1);
  assert.match(at.text(), /Texted 2 families\./);
  assert.doesNotMatch(at.html(), /em-sheet/);
});

test('when the CRM stops halfway it says how many are left, keeps the words, and uses the same id again', async () => {
  let n = 0;
  const at = await desk(sent => (sent.path === PATH && sent.body?.confirm && (n += 1) === 2 ? { status: 409, body: { error: { code: 'quiet_hours', message: 'Texts do not go out from 9 PM to 8 AM. Nothing was sent.' } } } : undefined));
  await write(at);
  await at.click('em-review');
  await at.click('em-send');
  assert.match(at.text(), /Texted 1 family\. Stopped with 1 left\. Texts do not go out from 9 PM to 8 AM\..*Review and send again to finish\. Nobody gets it twice\./);
  assert.match(at.html(), /<textarea id="em-body"[^>]*>Hi! \{first\} can bring a snack\.<\/textarea>/);
  await at.click('em-review');
  assert.equal(new Set(at.sent.map(row => row.body.sendId)).size, 1);
  at.typeInto('em-body', 'New words.');
  await at.click('em-review');
  assert.equal(new Set(at.sent.map(row => row.body.sendId)).size, 2, 'other words are another message');
});

test('at night, in test mode, and when delivery is off there is no send button', async () => {
  for (const [more, says] of [[{ quietHours: true }, /Texts do not go out at night/], [{ testMode: true }, /test mode/], [{ deliveryOn: false }, /Texting is turned off/], [{ recipients: [], samples: [] }, /Nobody here can get this message/]] as const) {
    const at = await desk(sent => (sent.method === 'POST' && sent.path === PATH ? plan(more) : undefined));
    await write(at);
    await at.click('em-review');
    assert.match(at.text(), says);
    assert.doesNotMatch(at.html(), /data-act="em-send"/);
  }
});

test('the event lists what was sent, and a family opens as a conversation', async () => {
  const at = await desk(sent => (sent.path === PATH && sent.method === 'GET' ? page([{
    id: id(9), channel: 'sms', audience: 'all', by: 'desk@example.test', at: '2026-12-28T18:00:00.000Z', subject: null, text: 'Hi! {first} can bring a snack.', families: 1,
    sends: [{ names: 'Ava Alder', contact: 'Pat Alder', status: 'sent', conversationId: 'out_' + id(8) }, { names: 'Bo Birch', contact: null, status: 'unclear', conversationId: null }],
  }]) : undefined));
  assert.match(at.text(), /Messages sent \(1\).*Text to 1 family.*desk@example\.test.*Hi! \(first names\) can bring a snack\..*Ava Alder.*Bo Birch may have it/);
  await at.click('em-chat', { 'data-id': 'out_' + id(8) });
  assert.ok(at.paths().includes('/v1/messages/conversations/out_' + id(8)));
});

test('closing keeps the words, and a list that does not load can be asked for again', async () => {
  let down = false;
  const at = await desk(sent => (down && sent.path === PATH ? { status: 500, body: {} } : undefined));
  await write(at);
  await at.click('em-close');
  assert.doesNotMatch(at.html(), /em-sheet/);
  await at.click('em-open', { 'data-kind': 'events', 'data-id': EVENT, 'data-channel': 'email' });
  assert.match(at.html(), />Hi! \{first\} can bring a snack\.<\/textarea>/);
  assert.match(at.html(), /id="em-subject"/);
  down = true;
  await at.click('em-open', { 'data-kind': 'events', 'data-id': EVENT, 'data-channel': 'sms' });
  assert.match(at.text(), /The CRM did not accept that message|Try again/);
  down = false;
  await at.click('em-again');
  assert.match(at.text(), /Who gets it/);
});
