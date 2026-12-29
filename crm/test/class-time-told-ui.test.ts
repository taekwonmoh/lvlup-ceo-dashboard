/** The task the desk gets on Today when a first class changed its time: it says how it is closed. Invented people. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk } from './live-desk-harness.ts';
import { full, ok } from './live-desk-fixtures.ts';

const main = (html: string) => html.slice(html.indexOf('<main')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('a class time that changed says how to close the task, and I told them closes it', async () => {
  const person = {
    bookingId: 'b1', leadId: 'l1', sessionId: 's1', locationId: 'waunakee', name: 'Ava Example', first: 'Ava', age: '6', program: 'Tigers', startsAt: new Date(Date.now() + 86_400_000).toISOString(), when: 'Tue, Jan 5 at 4:30 PM',
    mark: '', waiver: false, note: '', enrolled: false, flags: [], parent: 'Dana Example', phone: '+16085550100', email: 'dana@example.test',
  };
  let tasks: unknown[] = [{ kind: 'school_moved', id: 'b1', locationId: 'waunakee', at: '', people: [person] }];
  const posts: string[] = [];
  const page = bootDesk('?school=waunakee#today', (path, _body, method) => {
    if (path === '/v1/first-classes/desk') return ok({ today: [], unmarked: [], tasks, introFollowUps: [], canBook: true });
    if (path === '/v1/first-classes/b1/confirm' && method === 'POST') { posts.push(path); tasks = []; return ok({ ok: true }); }
    return full(path);
  }, 1180, '10:00');
  await page.settle();
  let words = main(page.html());
  assert.match(words, /The class time changed: Ava Example is now booked for Tue, Jan 5 at 4:30 PM\. Call them or text them\. Nobody has told them yet\. Then press I told them\./);
  assert.match(page.html(), /data-act="fc-confirm" data-id="b1"[^>]*>I told them</);

  page.click('fc-confirm', { 'data-id': 'b1' });
  await page.settle();
  assert.deepEqual(posts, ['/v1/first-classes/b1/confirm']);
  words = main(page.html());
  assert.doesNotMatch(words, /The class time changed/);
});

test('the task for a class we canceled says nobody has told them, and it is gone once the class was told', async () => {
  const person = {
    bookingId: 'b2', leadId: 'l2', sessionId: 's2', locationId: 'waunakee', name: 'Ben Example', first: 'Ben', age: '6', program: 'Tigers', startsAt: new Date(Date.now() + 86_400_000).toISOString(), when: 'Wed, Jan 6 at 4:30 PM',
    mark: '', waiver: false, note: '', enrolled: false, flags: [], parent: 'Robin Example', phone: '+16085550101', email: 'robin@example.test',
  };
  // The server lists the task until a text or an email to the canceled class reaches this family. Then it leaves it out.
  let tasks: unknown[] = [{ kind: 'school_canceled', id: 'b2', locationId: 'waunakee', at: '', people: [person] }];
  const page = bootDesk('?school=waunakee#today', path => {
    if (path === '/v1/first-classes/desk') return ok({ today: [], unmarked: [], tasks, introFollowUps: [], canBook: true });
    return full(path);
  }, 1180, '10:00');
  await page.settle();
  assert.match(main(page.html()), /Call back: we canceled Ben Example’s class on Wed, Jan 6 at 4:30 PM\. Nobody has told them yet\./);
  assert.match(page.html(), /data-act="fc-book"[^>]*>Book a new time</, 'the desk can still book a new time or press Done');
  assert.match(page.html(), /data-act="fc-called" data-id="b2"[^>]*>Done</);
  tasks = [];
  page.click('fc-retry');
  await page.settle();
  assert.doesNotMatch(main(page.html()), /we canceled Ben Example/);
});

test('Tell the families on a canceled class reads the desk\'s call list again when the message reached somebody', async () => {
  const CLASS_ID = '00000000-0000-4000-8000-0000000000c1';
  for (const reached of [1, 0]) {
    let deskAsked = 0; const posts: string[] = [];
    const page = bootDesk('?school=waunakee#schedule', (path, _body, method) => {
      if (path === '/v1/first-classes/desk') { deskAsked += 1; return ok({ today: [], unmarked: [], tasks: [], introFollowUps: [], canBook: true }); }
      if (path === '/v1/schedule/sessions') {
        const sessions = (full(path) as any).body.sessions as any[];
        return ok({ sessions: [{ ...sessions[0], id: CLASS_ID, title: 'First Class Tigers', status: 'cancelled', cancelReason: 'Snow', firstClass: true }], charges: false, sample: false });
      }
      if (path === `/v1/schedule/sessions/${CLASS_ID}/notify` && method === 'POST') { posts.push(path); return ok({ persisted: true, reached, notReached: 1 - reached }); }
      return full(path);
    }, 1180, '10:00', { lvlupScheduleHideCanceled: JSON.stringify({ 'kim@example.test': { day: false, week: false } }) });
    await page.settle();
    page.click('class-open', { 'data-id': CLASS_ID });
    await page.settle();
    assert.match(page.html(), /data-act="sched-tell"[^>]*>Tell the families who were booked</);
    const before = deskAsked;
    page.click('sched-tell', { 'data-id': CLASS_ID });
    await page.settle();
    assert.deepEqual(posts, [`/v1/schedule/sessions/${CLASS_ID}/notify`]);
    assert.equal(deskAsked - before, reached, reached ? 'the call list is read again' : 'nobody was told, so nothing changed on the call list');
  }
});
