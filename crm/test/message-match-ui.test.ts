/** Messages: the Not matched filter, and "Who is this?" on a conversation with nobody on file. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const IN = 'in_00000000-0000-4000-8000-000000000001';
const AT = '2026-12-24T18:00:00.000Z';
const ROW = { id: IN, name: null, relation: null, student: null, memberId: null, locationId: 'waunakee', channels: ['sms'], addresses: 1, unmatched: true, unanswered: true, unread: 1,
  last: { from: 'them', channel: 'sms', address: '+16085550196', preview: 'Do you have a class tonight?', subject: null, status: 'received', at: AT } };
const WHO = { id: IN, channel: 'sms', address: '+16085550196', name: null, relation: null, memberId: null, student: null, locationId: 'waunakee', optedOut: false, deliveryOn: true };
const HITS = [
  { id: 'm-1', familyId: 'f-1', familyName: 'Fir family', locationId: 'waunakee', name: 'Wren Fir', membership: null, rank: null, status: 'active', parent: 'Remy Fir', kind: 'student' },
  { id: 'l-1', familyId: null, familyName: '', locationId: 'waunakee', name: 'Sky Lee', membership: null, rank: null, status: 'new', parent: 'Robin Lee', kind: 'lead' },
];

function open(o: { on?: boolean; who?: object; rows?: object[]; refuse?: boolean } = {}) {
  const asked: string[] = [];
  const posts: { path: string; body: any }[] = [];
  let who: Record<string, unknown> = { ...WHO, ...o.who };
  const desk = bootDesk('#messages-history', (path, body, _method, query) => {
    if (path === '/v1/health') return ok({ staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
    if (path === '/v1/staff/me') return ok({ allSchools: true, email: 's@example.test' });
    if (path === '/v1/crm-flags') return ok({ flags: { message_attach: o.on !== false, message_leads: true } });
    if (path === '/v1/messages/unread') return ok({ count: 0 });
    if (path === '/v1/messages/conversations') return ok({ conversations: [] });
    if (path === '/v1/messages/people') { asked.push(query ? query.toString() : ''); return ok({ threads: query?.get('view') === 'unmatched' ? (o.rows || [ROW]) : [], nextBefore: null }); }
    if (path === '/v1/members/search') { asked.push('search ' + (query ? query.toString() : '')); return ok({ members: HITS, more: false }); }
    if (body && path.startsWith('/v1/messages/conversations/')) {
      posts.push({ path, body });
      if (!path.endsWith('/person')) return ok({ read: true });
      if (o.refuse) return { status: 409, body: { error: { code: 'has_person', message: 'This conversation already belongs to somebody.' } } };
      who = { ...who, ...(body.leadId ? { leadId: body.leadId, name: 'Robin Lee', relation: 'Lead' } : { memberId: body.memberId, student: 'Wren Fir', relation: 'Contact' }) };
      return ok({ attached: 1, ...body, locationId: 'waunakee' });
    }
    if (path === '/v1/messages/conversations/' + IN) return ok({ conversation: who, messages: [{ id: IN, direction: 'received', kind: null, subject: null, body: 'Do you have a class tonight?', status: 'received', at: AT }] });
    return ok({});
  });
  return { desk, asked, posts };
}

test('Not matched is one filter: it asks for conversations with nobody on file and marks each row', async () => {
  const { desk, asked } = open();
  await desk.settle();
  assert.match(desk.html(), /data-act="mc-view" data-val="unmatched"[^>]*>Not matched</);
  desk.click('mc-view', { 'data-val': 'unmatched' });
  await desk.settle();
  const last = new URLSearchParams(asked.filter(q => !q.startsWith('search')).at(-1));
  assert.deepEqual([last.get('view'), last.get('direction')], ['unmatched', null]);
  const row = desk.html().split('class="mc-row mt-row')[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  assert.match(row, /\(608\) 555-0196 .*Text · Not on file · Waunakee · Not matched/);
});

test('an empty Not matched list says so in one line', async () => {
  const { desk } = open({ rows: [] });
  await desk.settle();
  desk.click('mc-view', { 'data-val': 'unmatched' });
  await desk.settle();
  assert.match(desk.html(), /Nothing is waiting to be matched\. Every incoming message here has a person and a school\./);
  assert.ok(!desk.html().includes('Show sent messages'));
});

test('with the switch on, staff search for the person, pick them, and the conversation is theirs', async () => {
  const { desk, asked, posts } = open();
  await desk.settle();
  desk.click('mc-view', { 'data-val': 'unmatched' });
  await desk.settle();
  desk.click('mc-open', { 'data-id': IN });
  await desk.settle();
  assert.match(desk.html(), /Who is this\?/);
  assert.match(desk.html(), /Nobody on file has this number\. Pick the student or lead it belongs to, and this conversation is kept with them\. Nothing is sent\./);
  desk.click('mc-who-find');
  await desk.settle();
  assert.ok(!asked.some(q => q.startsWith('search')), 'nothing is searched until something is typed');
  desk.fields['mc-who-q'] = 'fir';
  desk.click('mc-who-find');
  await desk.settle();
  const search = new URLSearchParams(asked.find(q => q.startsWith('search'))!.slice(7));
  assert.deepEqual([search.get('q'), search.get('leads'), search.get('locationId')], ['fir', '1', 'waunakee'], 'only people at the school that has the conversation');
  const picks = desk.html().split('data-act="mc-who-pick"').slice(1).map(part => part.split('</button>')[0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '));
  assert.equal(picks.length, 2);
  assert.match(desk.html(), /data-act="mc-who-pick" data-id="m-1" data-kind="student" data-name="Wren Fir"/);
  assert.match(desk.html(), /data-act="mc-who-pick" data-id="l-1" data-kind="lead" data-name="Sky Lee"/);
  assert.match(picks[0], /Wren Fir .*Student · Parent: Remy Fir · Waunakee/);
  assert.match(picks[1], /Sky Lee .*Lead · Parent: Robin Lee · Waunakee/);
  desk.click('mc-who-pick', { 'data-id': 'm-1', 'data-kind': 'student', 'data-name': 'Wren Fir' });
  await desk.settle();
  assert.deepEqual(posts.filter(row => row.path.endsWith('/person')), [{ path: '/v1/messages/conversations/' + IN + '/person', body: { memberId: 'm-1' } }]);
  assert.match(desk.html(), /Contact of Wren Fir/);
  assert.ok(!desk.html().includes('Who is this?'), 'the card goes once somebody is attached');
  assert.match(desk.html(), /Attached to Wren Fir\./);
});

test('a lead is attached by its own id, and a refusal is said in words', async () => {
  const lead = open();
  await lead.desk.settle();
  lead.desk.click('mc-view', { 'data-val': 'unmatched' });
  await lead.desk.settle();
  lead.desk.click('mc-open', { 'data-id': IN });
  await lead.desk.settle();
  lead.desk.fields['mc-who-q'] = 'lee';
  lead.desk.click('mc-who-find');
  await lead.desk.settle();
  lead.desk.click('mc-who-pick', { 'data-id': 'l-1', 'data-kind': 'lead', 'data-name': 'Sky Lee' });
  await lead.desk.settle();
  assert.deepEqual(lead.posts.filter(row => row.path.endsWith('/person')).map(row => row.body), [{ leadId: 'l-1' }]);
  assert.ok(!lead.desk.html().includes('Who is this?'));

  const no = open({ refuse: true });
  await no.desk.settle();
  no.desk.click('mc-view', { 'data-val': 'unmatched' });
  await no.desk.settle();
  no.desk.click('mc-open', { 'data-id': IN });
  await no.desk.settle();
  no.desk.fields['mc-who-q'] = 'fir';
  no.desk.click('mc-who-find');
  await no.desk.settle();
  no.desk.click('mc-who-pick', { 'data-id': 'm-1', 'data-kind': 'student', 'data-name': 'Wren Fir' });
  await no.desk.settle();
  assert.match(no.desk.html(), /This conversation already belongs to somebody\./);
  assert.match(no.desk.html(), /Who is this\?/);
});

test('with the switch off, or for somebody we know, there is no card', async () => {
  const off = open({ on: false });
  await off.desk.settle();
  off.desk.click('mc-view', { 'data-val': 'unmatched' });
  await off.desk.settle();
  off.desk.click('mc-open', { 'data-id': IN });
  await off.desk.settle();
  assert.match(off.desk.html(), /Not on file/);
  assert.ok(!off.desk.html().includes('Who is this?'));
  for (const who of [{ memberId: 'm-1', student: 'Wren Fir' }, { leadId: 'l-1', name: 'Robin Lee', relation: 'Lead' }, { name: 'Coach Reed', relation: 'Instructor' }]) {
    const known = open({ who });
    await known.desk.settle();
    known.desk.click('mc-view', { 'data-val': 'unmatched' });
    await known.desk.settle();
    known.desk.click('mc-open', { 'data-id': IN });
    await known.desk.settle();
    assert.ok(!known.desk.html().includes('Who is this?'), JSON.stringify(who));
  }
});
