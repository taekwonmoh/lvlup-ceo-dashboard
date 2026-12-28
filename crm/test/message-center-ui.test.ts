/**
 * The message center on the live desk, against a stubbed API. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const IN = 'in_00000000-0000-4000-8000-000000000001';
const ROWS = [
  { id: 'in:1', direction: 'received', channel: 'sms', party: 'Dana Alder', from: '+15555550107', locationId: 'waunakee', conversationId: IN, subjectOrPreview: 'Can we come at 5?', body: 'Can we come at 5?', status: 'received', at: '2026-12-24T18:00:00Z' },
  { id: 'out:2', direction: 'sent', channel: 'email', party: 'Ana Alder', to: 'pat@example.test', locationId: 'verona', conversationId: null, subjectOrPreview: 'Snow day', body: 'No class <b>tonight</b>.', status: 'failed', at: '2026-12-24T17:00:00Z' },
];
const WHO = { id: IN, channel: 'sms', address: '+15555550107', name: 'Dana Alder', relation: 'Dad', memberId: 'm1', student: 'Ana Alder', locationId: 'waunakee', optedOut: false, deliveryOn: true };

function api(opts: { who?: object; text?: string; school?: object; history?: Reply; reply?: () => Reply } = {}) {
  const posts: { path: string; body: any }[] = [];
  const answer = (path: string, body?: any): Reply => {
    if (path === '/v1/health') return ok({ staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
    if (path === '/v1/staff/me') return ok({ allSchools: true, email: 's@example.test' });
    if (path === '/v1/messages/unread') return ok({ count: 2 });
    if (path === '/v1/messages/history') return opts.history || ok({ items: ROWS, nextBefore: null });
    if (path === '/v1/messages/conversations') return ok({ conversations: [{ ...WHO, ...opts.who, preview: 'Can we come at 5?', lastFrom: 'them', at: ROWS[0].at, unread: 2 }] });
    if (body && path.startsWith('/v1/messages/conversations/')) {
      posts.push({ path, body });
      if (path.endsWith('/school')) return ok(opts.school);
      return path.endsWith('/reply') && opts.reply ? opts.reply() : ok({ status: 'sent', sent: true });
    }
    if (path === '/v1/messages/conversations/' + IN) return ok({ conversation: { ...WHO, ...opts.who }, messages: [{ id: IN, direction: 'received', kind: null, subject: null, body: opts.text || 'Can we come at 5?', status: 'received', at: ROWS[0].at }] });
    return ok({});
  };
  return { answer, posts, replies: () => posts.filter(row => row.path.endsWith('/reply')) };
}

test('Messages opens on what came in, and In and out is one press away', async () => {
  const asked: (string | null)[] = [];
  const net = api();
  const desk = bootDesk('#messages-history', (path, body, method, query) => {
    if (path !== '/v1/messages/history') return net.answer(path, body);
    const direction = query?.get('direction') ?? null;
    asked.push(direction);
    return ok({ items: direction ? ROWS.filter(row => row.direction === direction) : ROWS, nextBefore: null });
  });
  await desk.settle();
  assert.deepEqual([...new Set(asked)], ['received']);
  assert.match(desk.html(), /data-act="mc-dir" data-val="received" aria-pressed="true"/);
  assert.ok(desk.html().includes('Dana Alder'));
  assert.ok(!desk.html().includes('pat@example.test'));
  desk.click('mc-dir', { 'data-val': '' });
  await desk.settle();
  assert.equal(asked.at(-1), null);
  assert.ok(desk.html().includes('pat@example.test'));
});

test('an empty inbox says nothing has come in, not that a filter hid it', async () => {
  const desk = bootDesk('#messages-history', api({ history: ok({ items: [], nextBefore: null }) }).answer);
  await desk.settle();
  assert.match(desk.html(), /Nothing has come in yet\./);
  assert.ok(!desk.html().includes('No messages match these filters.'));
});

test('All messages lists both directions with the person, address, school, and status', async () => {
  const desk = bootDesk('#messages-history', api().answer);
  await desk.settle();
  const html = desk.html();
  for (const text of ['Dana Alder', '(555) 555-0107', 'Waunakee', 'pat@example.test', 'Verona', 'Failed', 'id="mc-school"']) assert.ok(html.includes(text), text);
  assert.match(html, /mc-way in">In</);
  assert.match(html, /mc-way out">Out</);
  assert.ok(!html.includes('<b>tonight</b>'));
  assert.match(html, /nav-badge">2</);
});

test('a failed load says so and never shows sample messages', async () => {
  const desk = bootDesk('#messages-history', api({ history: { status: 500, body: {} } }).answer);
  await desk.settle();
  assert.match(desk.html(), /Messages could not be loaded\./);
  assert.ok(!desk.html().includes('Riley Chen'));
});

test('opening a message shows the conversation, marks it read, and replies once to that person', async () => {
  const net = api();
  const desk = bootDesk('#messages-history', net.answer);
  await desk.settle();
  desk.click('mc-open', { 'data-id': IN });
  await desk.settle();
  assert.match(desk.html(), /Dad of Ana Alder/);
  assert.match(desk.html(), /Goes right away to \(555\) 555-0107 only\./);
  assert.ok(net.posts.some(row => row.path.endsWith('/read')));
  desk.fields['staff-draft'] = 'Yes, 5 works.';
  desk.click('mc-send');
  desk.click('mc-send');
  await desk.settle();
  assert.deepEqual(net.replies().map(row => row.body.body), ['Yes, 5 works.']);
  assert.match(desk.html(), /Text sent to \(555\) 555-0107\./);
});

test('an instructor whose number this login may not see is answered by name', async () => {
  const net = api({ who: { name: 'Sam Coachman', relation: 'Instructor', memberId: null, student: null, address: 'the number ending in 11' } });
  const desk = bootDesk('#inbox', net.answer);
  await desk.settle();
  desk.click('mc-open', { 'data-id': IN });
  await desk.settle();
  assert.match(desk.html(), /<h2>Sam Coachman<\/h2><p class="meta">the number ending in 11 · /);
  assert.match(desk.html(), /Goes right away to the number ending in 11 only\./);
  desk.fields['staff-draft'] = 'Thank you.';
  desk.click('mc-send');
  await desk.settle();
  assert.match(desk.html(), /Text sent to the number ending in 11\./);
});

test('a lost answer keeps the draft and retries with the same id', async () => {
  const net = api({ reply: () => ({ status: 502, body: { error: { message: 'The reply did not send.' } } }) });
  const desk = bootDesk('#inbox', net.answer);
  await desk.settle();
  desk.click('mc-open', { 'data-id': IN });
  await desk.settle();
  desk.fields['staff-draft'] = 'Hello there';
  desk.click('mc-send');
  await desk.settle();
  assert.match(desk.html(), /The reply did not send\./);
  assert.match(desk.html(), />Hello there<\/textarea>/);
  desk.click('mc-send');
  await desk.settle();
  const [first, second] = net.replies();
  assert.equal(first.body.sendId, second.body.sendId);
});

test('a lead shows by name as a lead, not as a member', async () => {
  const desk = bootDesk('#inbox', api({ who: { name: 'Lee Sample', relation: 'Lead', student: null, memberId: null } }).answer);
  await desk.settle();
  desk.click('mc-open', { 'data-id': IN });
  await desk.settle();
  assert.match(desk.html(), /<h2>Lee Sample<\/h2><p class="meta">Lead · /);
  assert.ok(!desk.html().includes('Open profile'));
});

test('an opted-out phone has no reply box, and an unmatched sender asks for a school', async () => {
  for (const [who, expected] of [[{ optedOut: true }, /opted out of texts/], [{ locationId: null, name: null, student: null, memberId: null }, /Which school is this for\?/]] as const) {
    const desk = bootDesk('#inbox', api({ who }).answer);
    await desk.settle();
    desk.click('mc-open', { 'data-id': IN });
    await desk.settle();
    assert.match(desk.html(), expected);
    assert.ok(!desk.html().includes('data-act="mc-send"'));
  }
});

test('an email that bounced asks for a new address, and an unsubscribed one still says so', async () => {
  for (const [bounced, words, wrong] of [[true, 'This email address does not work. Ask the family for a new one.', 'unsubscribed'], [undefined, 'This email unsubscribed, so we cannot email it.', 'does not work']] as const) {
    const desk = bootDesk('#inbox', api({ who: { channel: 'email', address: 'dana@example.test', optedOut: true, bounced } }).answer);
    await desk.settle();
    desk.click('mc-open', { 'data-id': IN });
    await desk.settle();
    assert.ok(desk.html().includes(words));
    assert.ok(!desk.html().includes(wrong));
    assert.ok(!desk.html().includes('data-act="mc-send"'));
  }
});

test('a text with no school explains the number it was sent to, when it says one', async () => {
  const who = { locationId: null, name: null, student: null, memberId: null };
  for (const [text, hint] of [['When is open gym?\n\n[Sent to the Go Ninja number.]', true], ['When is open gym?', false]] as const) {
    const desk = bootDesk('#inbox', api({ who, text }).answer);
    await desk.settle();
    desk.click('mc-open', { 'data-id': IN });
    await desk.settle();
    assert.match(desk.html(), /Which school is this for\?/);
    assert.equal(desk.html().includes('If it says Go Ninja, pick a Go Ninja school.'), hint);
  }
});

test('picking a school says when texts to the other number still need one, and asks again from blank', async () => {
  const who = { locationId: null, name: null, student: null, memberId: null };
  for (const waiting of [1, 0]) {
    const net = api({ who, text: 'Open gym?\n\n[Sent to the Go Ninja number.]', school: { locationId: 'waunakee', waiting } });
    const desk = bootDesk('#inbox', net.answer);
    await desk.settle();
    desk.click('mc-open', { 'data-id': IN });
    await desk.settle();
    desk.fields['mc-assign'] = 'waunakee';
    desk.click('mc-assign-save');
    await desk.settle();
    assert.deepEqual(net.posts.filter(row => row.path.endsWith('/school')).map(row => row.body.locationId), ['waunakee']);
    assert.match(desk.html(), /Moved to /);
    assert.equal(desk.html().includes('What they sent to our other number still needs a school.'), waiting === 1);
    assert.ok(!/<option value="waunakee" selected>[^<]*<\/option>(?=[^]*Save school)/.test(desk.html().split('id="mc-assign"')[1]));
  }
});

test('an email conversation says when newsletters stopped, and staff can undo it', async () => {
  const who = { channel: 'email', address: 'pat@example.test', name: 'Pat Alder', newsletters: { stopped: true, by: 'reply' } };
  const net = api({ who });
  const desk = bootDesk('#inbox', (path: string, body?: any) => path.endsWith('/newsletters') ? (net.answer(path, body), ok({ newsletters: { stopped: !body.on, by: body.on ? null : 'staff' } })) : net.answer(path, body));
  await desk.settle();
  desk.click('mc-open', { 'data-id': IN });
  await desk.settle();
  assert.match(desk.html(), /<strong>Newsletters stopped\.<\/strong> They wrote to us to stop\. Other emails still go out\./);
  assert.match(desk.html(), /data-act="mc-send"/, 'an email to them still goes out');
  desk.click('mc-news-ask');
  assert.match(desk.html(), /Did the family ask for newsletters again\?/);
  desk.click('mc-news-on');
  await desk.settle();
  assert.match(desk.html(), /Newsletters are on<\/p>/);
  desk.click('mc-news-off');
  await desk.settle();
  assert.match(desk.html(), /Newsletters stopped\.<\/strong> Staff turned them off\./);
  assert.deepEqual(net.posts.filter(row => row.path.endsWith('/newsletters')).map(row => row.body), [{ on: true }, { on: false }]);
});

test('an email our mail service held says so in the conversation and in the history', async () => {
  const history = ok({ items: [{ ...ROWS[1], status: 'held' }], nextBefore: null });
  const desk = bootDesk('#messages-history', api({ history }).answer);
  await desk.settle();
  desk.click('mc-dir', { 'data-val': 'sent' });
  await desk.settle();
  assert.match(desk.html(), /Not delivered\. Held by our mail service\./);
});
