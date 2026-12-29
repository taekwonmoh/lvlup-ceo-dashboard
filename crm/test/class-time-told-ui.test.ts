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
