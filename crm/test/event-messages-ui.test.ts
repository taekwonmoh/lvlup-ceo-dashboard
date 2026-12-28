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

test('an email address that bounced is said as that, and not as somebody who asked us to stop', async () => {
  const bounced = { key: 'k9', address: 'old@example.test', name: 'Sam Alder', relation: 'Dad', on: false, optedOut: true, bounced: true };
  const at = await desk(sent => sent.path !== PATH || sent.method === 'GET' ? undefined
    : plan({ channel: 'email', held: [{ id: id(3), name: 'Eli Elm', reason: 'bounced' }], recipients: [{ id: id(1), ids: [id(1)], name: 'Ava Alder', to: [{ key: 'k1', address: 'pat@example.test', name: 'Pat Alder', relation: 'Mom', on: true }, bounced] }] }));
  await at.click('em-open', { 'data-kind': 'events', 'data-id': EVENT, 'data-channel': 'email' });
  at.typeInto('em-subject', 'Snack');
  at.typeInto('em-body', 'Hi!');
  await at.click('em-review');
  assert.match(at.text(), /This email address does not work\. Ask the family for a new one \(1\)/);
  assert.match(at.text(), /Sam Alder · Dad · does not work/);
  assert.doesNotMatch(at.text(), /asked us to stop/i);
});

test('a guest who did not agree to texts, and a student who did not come, are said as such', async () => {
  const at = await desk(sent => sent.path !== PATH ? undefined
    : sent.method === 'GET' ? ok({ event: { id: EVENT, name: 'Winter Camp', when: '', locationId: 'waunakee' }, people: [...PEOPLE, { id: id(5), name: 'Cam Cedar', status: 'no_show', unpaid: false, noWaiver: false, guest: false }], messages: [] })
      : plan({ held: [{ id: id(3), name: 'Nia', reason: 'no_consent' }] }));
  await write(at);
  assert.match(at.text(), /Everyone 4 *Going 2 *Waitlist 1/);
  assert.match(at.text(), /Cam Cedar *Did not come/);
  await at.click('em-review');
  assert.match(at.text(), /Did not agree to texts \(1\) *Nia/);
});

test('Send goes out in batches with one id, only to what is ticked, and a double press sends once', async () => {
  const at = await desk();
  await write(at);
  await at.click('em-review');
  await at.click('em-to', { 'data-id': id(1), 'data-to': 'k2' });
  await Promise.all([at.click('em-send'), at.click('em-send')]);
  const sends = at.sent.filter(row => row.body.confirm);
  assert.deepEqual(sends.map(row => [row.body.registrationIds, row.body.to]), [
    [[id(1), id(2)], [{ ids: [id(1), id(2)], keys: ['k1'] }]], [[id(4)], [{ ids: [id(4)], keys: ['k3'] }]]]);
  assert.equal(new Set(at.sent.map(row => row.body.sendId)).size, 1);
  assert.match(at.text(), /Texted 2 families\./);
  assert.doesNotMatch(at.html(), /em-sheet/);
});

test('a phone off for one family and on for another keeps each tick on its own family', async () => {
  const jo = (on: boolean, relation: string) => ({ key: 'jo', address: '+16085550111', name: 'Jo Zelk', relation, on });
  const recipients = [
    { id: id(1), ids: [id(1)], name: 'Abe Aspen', to: [{ key: 'pat', address: '+16085550112', name: 'Pat Aspen', relation: 'Mom', on: true }, jo(false, 'Aunt')] },
    { id: id(3), ids: [id(3)], name: 'Cam Cedar', to: [{ key: 'lee', address: '+16085550113', name: 'Lee Cedar', relation: 'Dad', on: true }] },
    { id: id(2), ids: [id(2)], name: 'Zoe Zelk', to: [jo(true, 'Mom')] }];
  const open = async () => {
    const at = await desk(sent => (sent.path !== PATH || sent.method !== 'POST' ? undefined
      : sent.body.confirm ? ok({ sent: true, results: sent.body.to.map((row: { ids: string[] }) => ({ id: row.ids[0], ids: row.ids, status: 'sent', reason: null })) })
      : plan({ recipients: structuredClone(recipients), batchSize: 2, held: [] })));
    await write(at);
    await at.click('em-review');
    return at;
  };
  const sends = (at: Awaited<ReturnType<typeof desk>>) => at.sent.filter(row => row.body.confirm).map(row => row.body.to);
  const at = await open();
  await at.click('em-send');
  assert.deepEqual(sends(at), [[{ ids: [id(1)], keys: ['pat'] }, { ids: [id(3)], keys: ['lee'] }], [{ ids: [id(2)], keys: ['jo'] }]]);
  assert.match(at.text(), /Texted 3 families\./);
  // Ticked for both: the page says it is one message, and both families go in the same call.
  const both = await open();
  assert.doesNotMatch(both.text(), /one message, also for/);
  await both.click('em-to', { 'data-id': id(1), 'data-to': 'jo' });
  assert.match(both.text(), /Aunt · one message, also for Zoe Zelk.*Mom · one message, also for Abe Aspen/);
  await both.click('em-send');
  assert.deepEqual(sends(both), [[{ ids: [id(1)], keys: ['pat', 'jo'] }, { ids: [id(2)], keys: ['jo'] }], [{ ids: [id(3)], keys: ['lee'] }]]);
});

test('somebody who paid since is counted out, in the review and after sending', async () => {
  const at = await desk(sent => (sent.path !== PATH || sent.method !== 'POST' ? undefined
    : sent.body.confirm ? ok({ sent: true, moved: sent.body.registrationIds.includes(id(4)) ? 1 : 0, removed: 0, results: sent.body.registrationIds.includes(id(4)) ? [] : [{ id: 'x', ids: [], status: 'sent', reason: null }] }) : plan({ moved: 2 })));
  await write(at);
  await at.click('em-group', { 'data-id': 'unpaid' });
  await at.click('em-review');
  assert.match(at.text(), /2 people are no longer on the list “Not paid”\./);
  await at.click('em-send');
  assert.match(at.text(), /Texted 1 family\. 1 person came off this list before it went out, so they did not get it\./);
});

test('the review says when a phone already heard about another child', async () => {
  const at = await desk(sent => (sent.path === PATH && sent.method === 'POST' ? plan({ recipients: [{ id: id(1), ids: [id(1), id(2)], name: 'Ava Alder and Ben Alder',
    to: [{ key: 'k1', address: '+16085550101', name: 'Pat Alder', relation: 'Mom', on: true, people: 'Ben Alder', before: 'Ava Alder' }] }] }) : undefined));
  await write(at);
  await at.click('em-review');
  assert.match(at.text(), /Pat Alder · Mom · only for Ben Alder · already got it for Ava Alder/);
  assert.match(at.html(), /aria-checked="true" data-act="em-to"[^>]*data-to="k1">/);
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

test('an email switched to Text leaves its picture out, says so, and has it again as an email', async () => {
  const mark = '[picture:00000000-0000-4000-8000-0000000000aa:360:The mats]', long = 'Bring a snack. '.repeat(40).trim();
  for (const words of ['Hi {first}', '', long]) {
    const at = await desk();
    await at.click('em-open', { 'data-kind': 'events', 'data-id': EVENT, 'data-channel': 'email' });
    const full = (words + '\n' + mark).trim();
    at.typeInto('em-body', full);
    await at.click('em-channel', { 'data-channel': 'sms' });
    assert.match(at.text(), /Texts cannot have pictures\. Your picture is left out\. Switch to Email to send it\./);
    assert.ok(!at.html().includes('[picture:'));
    await at.click('em-group', { 'data-id': 'unpaid' }); // draws it again
    await at.click('em-channel', { 'data-channel': 'email' });
    assert.match(at.html(), /<textarea id="em-body"[^>]*data-pictures="roster-\d+"/);
    assert.ok(at.html().includes(full), 'whole again');
  }
});

test('the review and what was sent show the picture, not its mark', async () => {
  const pic = '00000000-0000-4000-8000-0000000000aa', mark = `[picture:${pic}:360:The mats]`;
  const at = await desk(sent => sent.path !== PATH ? undefined : sent.method === 'GET'
    ? page([{ id: 'm1', channel: 'email', audience: 'all', by: 'a@example.test', at: '2026-12-27T15:00:00Z', subject: 'Camp', text: 'Hi {first}', pictured: 'Hi {first}\n' + mark, picturesIn: 'out_' + pic, families: 1, sends: [{ names: 'Bo Birch', contact: 'Robin', status: 'held', reason: null, conversationId: null }] }])
    : plan({ channel: 'email', size: null, samples: [{ name: 'Bo Birch', subject: 'Camp', text: 'Hi Bo\n' + mark }] }));
  await at.click('em-sent', { 'data-id': EVENT });
  assert.match(at.html(), new RegExp(`<img class="ep-shown" data-ep="${pic}" data-ep-in="out_${pic}" alt="The mats"`));
  assert.match(at.text(), /not delivered, held by our mail service/);
  await at.click('em-open', { 'data-kind': 'events', 'data-id': EVENT, 'data-channel': 'email' });
  at.typeInto('em-body', 'Hi {first}\n' + mark);
  await at.click('em-review');
  assert.match(at.html(), new RegExp(`Hi Bo\\s*<img class="ep-shown" data-ep="${pic}" alt="The mats"`));
  assert.ok(!at.text().includes('[picture:'));
});
