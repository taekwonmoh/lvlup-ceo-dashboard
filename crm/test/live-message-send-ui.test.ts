/**
 * The live compose and reply buttons, pressed for real against a stubbed API.
 * Invented people. Nothing here reaches the network or a provider.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ids = Array.from({ length: 3 }, (_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`);
const HEALTH = { staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' };
const MEMBERS = [
  { id: ids[0], firstName: 'Ana', lastName: 'Alder', locationId: 'waunakee', status: 'active' },
  { id: ids[1], firstName: 'Bo', lastName: 'Birch', locationId: 'waunakee', status: 'active' },
  { id: ids[2], firstName: 'Cy', lastName: 'Cedar', locationId: 'waunakee', status: 'cancelled' },
];
const ok = (body: unknown): Reply => ({ status: 200, body });

function api(opts: { health?: object; send?: (body: any) => Reply; reply?: (body: any) => Reply } = {}) {
  const posts: { path: string; body: any }[] = [];
  const answer = (path: string, body?: any): Reply => {
    if (path === '/v1/health') return ok(opts.health || HEALTH);
    if (path === '/v1/members') return ok({ members: MEMBERS });
    if (path === '/v1/messages/threads') {
      return ok({ threads: [{ id: 't1', family_name: 'Birch family', subject: 'Schedule', location_id: 'waunakee', status: 'open', staff_unread_count: 1 }] });
    }
    if (path === '/v1/messages/threads/t1') return ok({ thread: { id: 't1' }, messages: [{ sender_type: 'family', body: 'Is 5 PM open?', created_at: '2026-12-24T18:00:00Z' }] });
    if (path === '/v1/messages/send' || path.endsWith('/reply')) {
      posts.push({ path, body });
      if (path.endsWith('/reply')) return opts.reply ? opts.reply(body) : ok({ status: 'sent', sent: true });
      if (opts.send) return opts.send(body);
      return body.confirm
        ? ok({ results: body.memberIds.map((memberId: string) => ({ memberId, status: 'sent' })) })
        : ok({ channel: body.channel, readyIds: body.memberIds, held: [], batchSize: 1, deliveryOn: true, testMode: false, quietHours: false, sample: { name: 'Ana Alder', subject: '', text: 'Hi Ana' } });
    }
    return ok({});
  };
  return { posts, answer };
}

async function compose(opts: Parameters<typeof api>[0] = {}) {
  const net = api(opts);
  const desk = bootDesk('#messages', net.answer);
  await desk.settle();
  for (const m of MEMBERS.slice(0, 2)) desk.click('aud-basket', { 'data-id': m.id, 'data-name': m.firstName + ' ' + m.lastName });
  desk.fields['msg-body'] = 'Hi {first}';
  return { desk, posts: net.posts };
}

test('Review checks recipients without sending; Send now sends in batches with one id', async () => {
  const { desk, posts } = await compose();
  assert.match(desk.html(), /Review text to 2 students/);
  desk.click('msg-send');
  await desk.settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.confirm, undefined);
  assert.match(desk.html(), /Text 2 families\?/);
  assert.match(desk.html(), /Send now to 2 families/);

  desk.click('msg-send-confirm');
  desk.click('msg-send-confirm');
  await desk.settle();
  const sends = posts.slice(1);
  assert.deepEqual(sends.map(p => p.body.memberIds), [[ids[0]], [ids[1]]]);
  assert.ok(sends.every(p => p.body.confirm === true && p.body.sendId === posts[0].body.sendId && p.body.body === 'Hi {first}'));
  assert.match(desk.html(), /Texted 2 families\./);
  assert.match(desk.html(), /Recipients · 0/);
});

test('changing the message after the review stops the send', async () => {
  const { desk, posts } = await compose();
  desk.click('msg-send');
  await desk.settle();
  desk.fields['msg-body'] = 'Something else';
  desk.click('msg-send-confirm');
  await desk.settle();
  assert.equal(posts.length, 1);
  assert.match(desk.html(), /Review it again before sending/);
});

test('a dropped connection keeps the unsent family and retries with the same id', async () => {
  let down = true;
  const { desk, posts } = await compose({
    send: body => {
      if (body.confirm && body.memberIds[0] === ids[1] && down) throw new Error('offline');
      return body.confirm
        ? ok({ results: [{ memberId: body.memberIds[0], status: 'sent' }] })
        : ok({ channel: 'sms', readyIds: body.memberIds, held: [], batchSize: 1, deliveryOn: true });
    },
  });
  desk.click('msg-send');
  await desk.settle();
  desk.click('msg-send-confirm');
  await desk.settle();
  assert.match(desk.html(), /Texted 1 family\. Stopped with 1 left/);
  assert.match(desk.html(), /Recipients · 1/);
  down = false;
  desk.click('msg-send');
  await desk.settle();
  desk.click('msg-send-confirm');
  await desk.settle();
  assert.deepEqual(posts.at(-1)!.body.memberIds, [ids[1]]);
  assert.equal(new Set(posts.map(p => p.body.sendId)).size, 1);
});

test('quiet hours and held families show in the review, with no send button', async () => {
  const { desk } = await compose({
    send: () => ok({ channel: 'sms', readyIds: [ids[0]], held: [{ memberId: ids[1], name: 'Bo <Birch>', reason: 'no_contact' }], batchSize: 20, deliveryOn: true, quietHours: true }),
  });
  desk.click('msg-send');
  await desk.settle();
  assert.match(desk.html(), /No mobile number on file \(1\):<\/strong> Bo &lt;Birch&gt;/);
  assert.match(desk.html(), /quiet hours/);
  assert.equal(desk.html().includes('data-act="msg-send-confirm"'), false);
});

test('an older API or messages turned off shows no send button and posts nothing', async () => {
  for (const health of [{ ...HEALTH, staffMessages: undefined }, { ...HEALTH, outboundMode: 'test' }, { ...HEALTH, smsDelivery: '0' }]) {
    const { desk, posts } = await compose({ health });
    assert.doesNotMatch(desk.html(), /data-act="msg-send"|Preview/);
    assert.match(desk.html(), /nothing can be sent yet|turned off right now/);
    desk.click('msg-send');
    desk.click('msg-send-confirm');
    await desk.settle();
    assert.equal(posts.length, 0);
  }
});

test('Add all skips inactive students, and an unknown age never matches an age filter', async () => {
  const desk = bootDesk('#messages', api().answer);
  await desk.settle();
  desk.click('aud-resolve');
  assert.match(desk.html(), /Add all 2 to recipients/);
  desk.click('aud-add-matched');
  assert.match(desk.html(), /Recipients · 2/);
  desk.fields['aud-agemin'] = '4';
  desk.click('aud-resolve');
  assert.match(desk.html(), /0 students match this filter/);
  assert.match(desk.html(), /Ages are not loaded on this screen yet/);
});

test('the live inbox shows real threads and sends one reply to that thread', async () => {
  const net = api();
  const desk = bootDesk('#messages', net.answer);
  await desk.settle();
  desk.click('inbox-view', { 'data-view': 'family' });
  await desk.settle();
  assert.match(desk.html(), /Birch family/);
  assert.match(desk.html(), /1 new/);
  desk.click('thread-open', { 'data-id': 't1' });
  await desk.settle();
  assert.match(desk.html(), /Is 5 PM open\?/);
  desk.fields['staff-draft'] = 'Yes {first}, it is.';
  desk.click('reply');
  desk.click('reply');
  await desk.settle();
  assert.equal(net.posts.length, 1);
  assert.equal(net.posts[0].path, '/v1/messages/threads/t1/reply');
  assert.deepEqual([net.posts[0].body.channel, net.posts[0].body.body], ['sms', 'Yes {first}, it is.']);
  assert.match(desk.html(), /Reply texted/);
});

test('a refused reply keeps the draft and says why', async () => {
  const net = api({ reply: () => ({ status: 409, body: { error: { code: 'opted_out', message: 'This family opted out of that channel.' } } }) });
  const desk = bootDesk('#inbox', net.answer);
  await desk.settle();
  desk.click('thread-open', { 'data-id': 't1' });
  await desk.settle();
  desk.fields['staff-draft'] = 'Hello there';
  desk.click('reply');
  await desk.settle();
  assert.match(desk.html(), /This family opted out of that channel\./);
  assert.match(desk.html(), />Hello there<\/textarea>/);
});
