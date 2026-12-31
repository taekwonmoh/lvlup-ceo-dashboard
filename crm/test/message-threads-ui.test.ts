/**
 * All messages on the live desk: one row per person or family, the whole thread when opened, and system
 * messages hidden until asked for. Stubbed API, invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const T1 = 'in_00000000-0000-4000-8000-000000000011';
const T2 = 'out_00000000-0000-4000-8000-000000000012';
const T3 = 'in_00000000-0000-4000-8000-000000000013';
const DAD = 'in_00000000-0000-4000-8000-000000000021';
const MAIL = 'in_00000000-0000-4000-8000-000000000022';
const AT = '2026-12-24T18:00:00.000Z';

const THREADS = [
  { id: T1, name: 'Dana Alder', relation: 'Dad', student: 'Ana Alder', memberId: 'm1', locationId: 'waunakee', channels: ['sms', 'email'], addresses: 2,
    last: { from: 'them', channel: 'sms', address: '+15555550107', preview: 'Can we come at 5?', subject: null, status: 'received', at: AT }, unanswered: true, unread: 2 },
  { id: T2, name: 'Pat Elm', relation: 'Mom', student: 'Eli Elm', memberId: 'm2', locationId: 'verona', channels: ['email'], addresses: 1,
    last: { from: 'us', channel: 'email', address: 'pat.elm@example.test', preview: 'It is set aside <b>for you</b>.', subject: 'Uniform', status: 'sent', at: '2026-12-24T17:00:00.000Z' }, unanswered: false, unread: 0 },
  { id: T3, name: null, relation: null, student: null, memberId: null, locationId: null, channels: ['sms'], addresses: 1, unmatched: true,
    last: { from: 'them', channel: 'sms', address: '+16085550196', preview: 'Do you have a class tonight?', subject: null, status: 'received', at: '2026-12-24T16:00:00.000Z' }, unanswered: true, unread: 1 },
];
const SYSTEM_ONLY = { id: 'out_00000000-0000-4000-8000-000000000014', name: 'Ola Oak', relation: null, student: 'Ola Oak', memberId: 'm4', locationId: 'verona', channels: ['email'], addresses: 1,
  last: { from: 'us', channel: 'email', address: 'pat.oak@example.test', preview: 'Payment receipt', subject: null, status: 'sent', system: true, at: '2026-12-24T15:00:00.000Z' }, unanswered: false, unread: 0 };

const person = (id: string, channel: string, address: string, name: string, more: object = {}) =>
  ({ id, channel, address, name, relation: 'Dad', memberId: 'm1', student: 'Ana Alder', locationId: 'waunakee', optedOut: false, deliveryOn: true, wroteAt: AT, ...more });
const OPEN = {
  thread: {
    id: T1, name: 'Dana Alder', relation: 'Dad', student: 'Ana Alder', memberId: 'm1', locationId: 'waunakee', replyTo: DAD, unanswered: true, unread: 2, system: 2,
    addresses: [person(DAD, 'sms', '+15555550107', 'Dana Alder'), person(MAIL, 'email', 'dana@example.test', 'Dana Alder')],
  },
  messages: [
    { id: 'in_a', direction: 'received', sort: 'received', channel: 'email', address: 'dana@example.test', from: 'Dana Alder', subject: 'Belt test', body: 'Which day is the belt test?', status: 'received', at: '2026-12-22T18:00:00.000Z' },
    { id: 'out_b', direction: 'sent', sort: 'personal', channel: 'email', address: 'dana@example.test', subject: 'Re: Belt test', body: 'Saturday at 10.', by: 'Kim Vale', status: 'sent', at: '2026-12-22T19:00:00.000Z' },
    { id: 'out_c', direction: 'sent', sort: 'notice', system: true, notice: 'Payment receipt', channel: 'email', address: 'dana@example.test', subject: null, body: null, status: 'sent', at: '2026-12-23T08:00:00.000Z' },
    { id: 'out_d', direction: 'sent', sort: 'group', system: true, people: 140, channel: 'sms', address: '+15555550107', subject: null, body: 'No class on Friday.', status: 'sent', at: '2026-12-23T09:00:00.000Z' },
    { id: DAD, direction: 'received', sort: 'received', channel: 'sms', address: '+15555550107', from: 'Dana Alder', subject: null, body: 'Can we come at <i>5</i>?', status: 'received', at: AT },
  ],
};

function open(o: { threads?: object[]; one?: object; flags?: object; fail?: boolean; reply?: (body: any) => Reply } = {}) {
  const asked: URLSearchParams[] = [];
  const posts: { path: string; body: any }[] = [];
  const desk = bootDesk('#messages-history', (path, body, _method, query) => {
    if (path === '/v1/health') return ok({ staffMessages: '1', smsDelivery: '1', emailDelivery: '1', outboundMode: 'live' });
    if (path === '/v1/staff/me') return ok({ allSchools: true, email: 's@example.test' });
    if (path === '/v1/crm-flags') return ok({ flags: o.flags || {} });
    if (path === '/v1/messages/unread') return ok({ count: 3 });
    if (path === '/v1/messages/conversations') return ok({ conversations: [] });
    if (path === '/v1/messages/people') {
      asked.push(new URLSearchParams(query ? query.toString() : ''));
      if (o.fail) return { status: 500, body: {} };
      const rows = (o.threads || THREADS) as any[];
      const view = query?.get('view');
      return ok({
        threads: rows.concat(query?.get('system') === '1' ? [SYSTEM_ONLY] : []).filter(row => view === 'unmatched' ? row.unmatched : view === 'unanswered' ? row.unanswered : true)
          .filter(row => !query?.get('channel') || row.channels.includes(query.get('channel'))),
        nextBefore: null,
      });
    }
    if (body) { posts.push({ path, body }); return path.endsWith('/reply') ? (o.reply ? o.reply(body) : ok({ status: 'sent', sent: true })) : ok({ read: true }); }
    if (path.startsWith('/v1/messages/people/')) return ok(o.one || OPEN);
    return ok({});
  });
  return { desk, asked, posts, text: () => desk.html().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}
const rows = (html: string) => html.split('class="mc-row mt-row').slice(1).map(row => row.split('</button>')[0].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '));

test('All messages is one list of conversations, both directions, with no In or Out views', async () => {
  const { desk, asked } = open();
  await desk.settle();
  const html = desk.html();
  assert.ok(!/In and out|data-act="mc-dir"|mc-way/.test(html), 'the In / Out buttons and badges are gone');
  assert.deepEqual([asked[0].get('direction'), asked[0].get('view'), asked[0].get('system')], [null, null, null]);
  const list = rows(html);
  assert.equal(list.length, 3);
  assert.match(list[0], /Dana Alder No answer yet 2 .*They wrote Can we come at 5\? Text and Email · Dad of Ana Alder · Waunakee/);
  assert.match(list[1], /Pat Elm .*We wrote Uniform · It is set aside &lt;b&gt;for you&lt;\/b&gt;\. Email · Mom of Eli Elm · Verona/);
  assert.doesNotMatch(list[1], /No answer yet/);
  assert.match(list[2], /\(608\) 555-0196 No answer yet 1 .*They wrote Do you have a class tonight\? Text · Not on file · No school yet · Not matched/);
  for (const kept of ['id="mc-school"', 'data-act="mc-channel" data-val="sms"', 'data-act="mc-channel" data-val="email"', 'data-act="mc-view" data-val="unmatched"']) assert.ok(html.includes(kept), kept);
  assert.match(html, /nav-badge">3</);
});

test('the filters ask the server: texts or emails, no answer yet, and not matched', async () => {
  const { desk, asked } = open();
  await desk.settle();
  desk.click('mc-channel', { 'data-val': 'email' });
  await desk.settle();
  assert.equal(asked.at(-1)!.get('channel'), 'email');
  assert.equal(rows(desk.html()).length, 2);
  desk.click('mc-channel', { 'data-val': '' });
  desk.click('mc-view', { 'data-val': 'unmatched' });
  await desk.settle();
  assert.deepEqual([asked.at(-1)!.get('channel'), asked.at(-1)!.get('view')], [null, 'unmatched']);
  assert.equal(rows(desk.html()).length, 1);
  assert.match(desk.html(), /data-act="mc-view" data-val="unmatched" aria-pressed="true"/);
  desk.click('mc-view', { 'data-val': 'unanswered' });
  await desk.settle();
  assert.equal(asked.at(-1)!.get('view'), 'unanswered');
  assert.equal(rows(desk.html()).length, 2);
});

test('system messages are hidden first, and one switch shows them in the list and in the thread', async () => {
  const { desk, asked, text } = open();
  await desk.settle();
  assert.match(desk.html(), /data-act="mc-system" aria-pressed="false">Show system messages</);
  assert.match(text(), /Receipts, reminders, bulk mail and other system messages are hidden\./);
  assert.ok(!text().includes('Ola Oak'), 'a thread of only a receipt is not listed');
  desk.click('mc-thread', { 'data-id': T1 });
  await desk.settle();
  assert.match(text(), /2 system messages are hidden: receipts, reminders and bulk mail\./);
  assert.ok(!text().includes('Payment receipt') && !text().includes('No class on Friday.'));
  assert.ok(text().includes('Can we come at') && text().includes('Saturday at 10.'), 'what people wrote is never hidden');

  desk.click('mc-system');
  await desk.settle();
  assert.equal(asked.at(-1)!.get('system'), '1');
  assert.match(desk.html(), /data-act="mc-system" aria-pressed="true"/);
  assert.match(text(), /Ola Oak .*System Payment receipt/);
  assert.match(text(), /System Email · Payment receipt · /);
  assert.match(text(), /System Group text to 140 people · “No class on Friday\.” · /);
  assert.match(text(), /System messages are showing\./);
  desk.click('mc-system');
  await desk.settle();
  assert.equal(asked.at(-1)!.get('system'), null);
  assert.ok(!text().includes('Payment receipt'));
});

test('an open thread is oldest to newest, texts and emails labelled, with who on staff sent it', async () => {
  const { desk, posts, text } = open();
  await desk.settle();
  desk.click('mc-thread', { 'data-id': T1 });
  await desk.settle();
  const html = desk.html();
  const log = html.split('role="log"')[1].split('mt-to')[0];
  const order = ['Which day is the belt test?', 'Saturday at 10.', 'Can we come at'].map(words => log.indexOf(words));
  assert.ok(order.every(at => at >= 0) && order[0] < order[1] && order[1] < order[2], 'oldest first');
  assert.match(log, /class="mc-msg in"><span class="mt-tag email">Email from Dana Alder · dana@example\.test<\/span><strong>Belt test<\/strong>/);
  assert.match(log, /class="mc-msg out"><span class="mt-tag email">Email to dana@example\.test<\/span>/);
  assert.match(log, /Sent by Kim Vale · /);
  assert.match(log, /class="mt-tag txt">Text from Dana Alder · \(555\) 555-0107</);
  assert.ok(!log.includes('<i>5</i>'), 'their words are shown as text, not as a page');
  assert.match(text(), /Dana Alder Dad of Ana Alder · 2 phones and emails · Waunakee No answer yet Open profile/);
  assert.ok(posts.some(row => row.path === '/v1/messages/people/' + T1 + '/read'), 'opening marks it read');
  assert.match(html, /data-act="mc-back">‹ All messages</);
});

test('the reply box is the one that already existed: it goes to who wrote last, or to the address staff pick', async () => {
  const { desk, posts } = open();
  await desk.settle();
  desk.click('mc-thread', { 'data-id': T1 });
  await desk.settle();
  assert.match(desk.html(), /data-act="mc-to" data-key="sms \+15555550107" aria-pressed="true">Text Dana Alder · \(555\) 555-0107</);
  assert.match(desk.html(), /Goes right away to \(555\) 555-0107 only\./);
  desk.fields['staff-draft'] = 'Yes, 5 works.';
  desk.click('mc-send');
  desk.click('mc-send');
  await desk.settle();
  const sent = posts.filter(row => row.path.endsWith('/reply'));
  assert.deepEqual(sent.map(row => [row.path, row.body.body]), [['/v1/messages/conversations/' + DAD + '/reply', 'Yes, 5 works.']]);
  assert.match(desk.html(), /Text sent to \(555\) 555-0107\./);

  desk.click('mc-to', { 'data-key': 'email dana@example.test' });
  assert.match(desk.html(), /Reply by email/);
  assert.match(desk.html(), /Goes right away to dana@example\.test only\./);
  desk.fields['staff-draft'] = 'The test is Saturday.';
  desk.click('mc-send');
  await desk.settle();
  assert.equal(posts.filter(row => row.path.endsWith('/reply')).at(-1)!.path, '/v1/messages/conversations/' + MAIL + '/reply');
});

const QUIET = 'Texts do not go out from 9 PM to 8 AM. Nothing was sent.';
const refused = (details?: object): Reply => ({ status: 409, body: { error: { code: 'quiet_hours', message: QUIET, ...(details ? { details } : {}) } } });

test('after hours, Send anyway shows only when the server offers it, and takes a second press that names who gets it', async () => {
  const { desk, posts, text } = open({ reply: body => body.afterHours === true ? ok({ status: 'sent', sent: true }) : refused({ sendAnyway: true }) });
  const replies = () => posts.filter(row => row.path.endsWith('/reply'));
  await desk.settle();
  desk.click('mc-thread', { 'data-id': T1 });
  await desk.settle();
  assert.ok(!/mc-late/.test(desk.html()), 'nothing about after hours before a send is refused');
  desk.fields['staff-draft'] = 'Yes, 5 works.';
  desk.click('mc-send');
  await desk.settle();
  assert.ok(text().includes(QUIET));
  assert.match(text(), /It is after hours, so this text was not sent\. Dana Alder at \(555\) 555-0107 texted us in the last day, so you can still answer now\. Send anyway/);
  assert.ok(!desk.html().includes('data-act="mc-late-send"'), 'the first press only asks');
  assert.deepEqual(replies().map(row => row.body.afterHours), [undefined]);

  desk.click('mc-late-ask');
  await desk.settle();
  assert.equal(replies().length, 1, 'asking sends nothing');
  assert.match(text(), /Send this text now to Dana Alder at \(555\) 555-0107\? It is after hours\. Their phone gets it right away, and only this one text goes out\. Yes, send it now Do not send/);
  desk.click('mc-late-cancel');
  await desk.settle();
  assert.ok(!/mc-late/.test(desk.html()) && replies().length === 1, 'Do not send closes it and sends nothing');
  assert.equal(desk.fields['staff-draft'], 'Yes, 5 works.', 'the words stay in the box');

  desk.click('mc-send');
  await desk.settle();
  desk.click('mc-late-ask');
  desk.click('mc-late-send');
  desk.click('mc-late-send');
  await desk.settle();
  const sent = replies();
  assert.deepEqual(sent.map(row => [row.path, row.body.body, row.body.afterHours]), [
    ['/v1/messages/conversations/' + DAD + '/reply', 'Yes, 5 works.', undefined],
    ['/v1/messages/conversations/' + DAD + '/reply', 'Yes, 5 works.', undefined],
    ['/v1/messages/conversations/' + DAD + '/reply', 'Yes, 5 works.', true],
  ]);
  assert.equal(new Set(sent.map(row => row.body.sendId)).size, 1, 'the same words keep one send id');
  assert.match(desk.html(), /Text sent to \(555\) 555-0107\./);
  assert.ok(!/mc-late/.test(desk.html()));
});

test('Send anyway is for those words to that number: new words or another address start over', async () => {
  const { desk, posts } = open({ reply: body => body.afterHours === true ? ok({ status: 'sent', sent: true }) : refused({ sendAnyway: true }) });
  await desk.settle();
  desk.click('mc-thread', { 'data-id': T1 });
  await desk.settle();
  desk.fields['staff-draft'] = 'Yes, 5 works.';
  desk.click('mc-send');
  await desk.settle();
  desk.click('mc-late-ask');
  desk.fields['staff-draft'] = 'Different words.';
  desk.click('mc-late-send');
  await desk.settle();
  assert.deepEqual(posts.filter(row => row.path.endsWith('/reply')).map(row => [row.body.body, row.body.afterHours]), [['Yes, 5 works.', undefined], ['Different words.', undefined]]);
  assert.ok(!desk.html().includes('data-act="mc-late-send"'), 'it is asked again for the new words');
  desk.click('mc-to', { 'data-key': 'email dana@example.test' });
  assert.ok(!/mc-late/.test(desk.html()), 'an email reply never shows it');
});

test('an older server, or a login that is not an owner, sees the refusal as before with no Send anyway', async () => {
  for (const reply of [() => refused(), () => refused({ sendAnyway: 'yes' }), (): Reply => ({ status: 409, body: { error: { code: 'opted_out', message: 'This family opted out of that channel.', details: { sendAnyway: true } } } })]) {
    const { desk, posts, text } = open({ reply });
    await desk.settle();
    desk.click('mc-thread', { 'data-id': T1 });
    await desk.settle();
    desk.fields['staff-draft'] = 'Yes, 5 works.';
    desk.click('mc-send');
    await desk.settle();
    assert.ok(!/mc-late|Send anyway/.test(desk.html()));
    assert.match(text(), /Texts do not go out|opted out/);
    desk.click('mc-late-send');
    await desk.settle();
    assert.deepEqual(posts.filter(row => row.path.endsWith('/reply')).map(row => row.body.afterHours), [undefined]);
  }
});

test('an unmatched number is its own thread: it asks who this is and which school, with no reply box yet', async () => {
  const one = {
    thread: { id: T3, name: null, relation: null, student: null, memberId: null, locationId: null, replyTo: T3, unanswered: true, unread: 1, system: 0,
      addresses: [{ id: T3, channel: 'sms', address: '+16085550196', name: null, relation: null, memberId: null, student: null, locationId: null, optedOut: false, deliveryOn: true, wroteAt: AT }] },
    messages: [{ id: T3, direction: 'received', sort: 'received', channel: 'sms', address: '+16085550196', subject: null, body: 'Do you have a class tonight?', status: 'received', at: AT }],
  };
  const { desk, posts, text } = open({ one, flags: { message_attach: true } });
  await desk.settle();
  desk.click('mc-thread', { 'data-id': T3 });
  await desk.settle();
  assert.match(text(), /\(608\) 555-0196 Not on file · No school yet/);
  assert.match(desk.html(), /Who is this\?/);
  assert.match(desk.html(), /Which school is this for\?/);
  assert.ok(!desk.html().includes('data-act="mc-send"'));
  assert.ok(!desk.html().includes('data-act="mc-to"'), 'one address, so nothing to choose');
  desk.fields['mc-assign'] = 'deforest';
  desk.click('mc-assign-save');
  await desk.settle();
  assert.deepEqual(posts.filter(row => row.path.endsWith('/school')).map(row => [row.path, row.body]), [['/v1/messages/conversations/' + T3 + '/school', { locationId: 'deforest' }]]);
});

test('empty lists say what is empty, and a failed load never shows samples', async () => {
  const none = open({ threads: [] });
  await none.desk.settle();
  assert.match(none.desk.html(), /No conversations yet\. When a family writes, or you write to one, it shows here\./);
  none.desk.click('mc-view', { 'data-val': 'unanswered' });
  await none.desk.settle();
  assert.match(none.desk.html(), /Nobody is waiting for an answer\./);
  none.desk.click('mc-view', { 'data-val': 'unmatched' });
  await none.desk.settle();
  assert.match(none.desk.html(), /Nothing is waiting to be matched\. Every incoming message here has a person and a school\./);
  none.desk.click('mc-view', { 'data-val': '' });
  none.desk.click('mc-channel', { 'data-val': 'sms' });
  await none.desk.settle();
  assert.match(none.desk.html(), /No conversations match these filters\./);

  const bad = open({ fail: true });
  await bad.desk.settle();
  assert.match(bad.desk.html(), /Messages could not be loaded\./);
  assert.ok(!bad.desk.html().includes('Riley Chen'));
});

test('a reply that failed or was held says so on the row and in the thread', async () => {
  const held = { ...OPEN, messages: [...OPEN.messages, { id: 'out_z', direction: 'sent', sort: 'personal', channel: 'email', address: 'dana@example.test', subject: 'Re: Belt test', body: 'See you then.', status: 'held', at: AT }] };
  const failed = { ...THREADS[1], last: { ...THREADS[1].last, status: 'failed' } };
  const { desk, text } = open({ threads: [THREADS[0], failed], one: held });
  await desk.settle();
  assert.match(rows(desk.html())[1], /We wrote, not sent/);
  desk.click('mc-thread', { 'data-id': T1 });
  await desk.settle();
  assert.match(text(), /Not delivered\. Held by our mail service\./);
});

test('the page keeps a white background and the system type on every width', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../ui/portal.css', import.meta.url), 'utf8');
  const wrap = /\.mt-wrap \{([^}]*)\}/.exec(css)![1];
  assert.match(wrap, /background: #fff/);
  assert.match(wrap, /font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text"/);
  assert.match(css, /@media \(min-width: 1000px\) \{\s*\.mt-wrap \{ display: grid/);
  assert.match(css, /\.mt-wrap\.has-open \.mt-side \{ display: none; \}/);
});
