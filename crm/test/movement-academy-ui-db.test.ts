/**
 * Movement Academy on the real staff page against the real staff API: an owner adds a class with its
 * weekly days, ages, limit and price, opens it for the website, and turns the program on.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { full } from './live-desk-fixtures.ts';
import { ask, clearCamps, closeCamps, day, front, openCamps, owner } from './camps-desk.ts';
import { pool } from './money-desk.ts';
import { plusDays } from '../src/gn-words.ts';

const REAL = /^\/v1\/(goninja|staff\/me|billing|parties)/;

async function open(who: string, hash: string) {
  let waiting = 0;
  const calls: { method: string; path: string; body: any }[] = [];
  const answer = async (path: string, body: any, method = 'GET', query = new URLSearchParams()): Promise<Reply> => {
    waiting += 1;
    try {
      calls.push({ method, path, body });
      if (!REAL.test(path)) return full(path) as Reply;
      const reply = await ask(who, method, path + (String(query) ? '?' + query : ''), body);
      return { status: reply.status, body: JSON.parse(JSON.stringify(reply.body)) };
    } finally { waiting -= 1; }
  };
  const desk = bootDesk(hash, answer, 1360, '', { lvlupStaffSide: JSON.stringify({ side: 'goninja', goninja: 'goninjaW' }) });
  desk.context.setTimeout = (fn: () => void, ms = 0) => { if (ms <= 3000) fn(); return 0; };
  const quiet = async () => { for (let still = 0; still < 3;) { await desk.settle(); still = waiting ? 0 : still + 1; if (waiting) await new Promise(resolve => setTimeout(resolve, 5)); } };
  await quiet();
  const text = () => desk.html().replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;|’/g, "'").replace(/\s+/g, ' ');
  return {
    desk, calls, text, html: () => desk.html(),
    press: async (act: string, attrs: Record<string, string> = {}) => { desk.click(act, attrs); await quiet(); },
    type: async (id: string, value: string | boolean) => {
      if (typeof value === 'string') desk.typeInto(id, value);
      else desk.fire('input', { target: { id, type: 'checkbox', checked: value, value: 'on', getAttribute: (name: string) => (name === 'id' ? id : null), closest: () => null, matches: () => false, classList: { contains: () => false } } });
      await quiet();
    },
    has: (words: string) => assert.ok(text().includes(words), words + ' <- ' + text().slice(0, 4000)),
    sent: (path: string) => calls.filter(row => row.method !== 'GET' && row.path === path),
  };
}

before(() => openCamps('crm_movement_academy_ui'));
after(closeCamps);
beforeEach(clearCamps);

test('an owner adds a class, opens it for the website and turns Movement Academy on, and the front desk only looks', async () => {
  await pool.query(`update gn_settings set book_academy_on = false`);
  const boss = await open(owner, '#academy');
  assert.match(boss.html(), /<h1>Movement Academy<\/h1>/);
  await boss.press('cd-date');
  for (const [id, value] of Object.entries({ name: 'Ages 7 to 9', from: day(21), weeks: '7', start: '19:00', end: '19:30', minAge: '7', maxAge: '9', spots: '12', price: '119' })) await boss.type('cd-f-' + id, value);
  await boss.press('cd-date-save');
  const added = boss.sent('/v1/goninja/sessions')[0].body;
  assert.deepEqual([added.kind, added.days.length, added.days[6].on, added.minAge, added.maxAge, added.spots, added.priceCents], ['movement_academy', 7, plusDays(day(21), 42), 7, 9, 12, 11900]);
  const row = (await pool.query(`select s.id::text as id, s.kind, s.spots, s.price_cents, s.min_age, s.max_age, s.book_open, (select count(*)::int from gn_session_days d where d.session_id = s.id) as days from gn_sessions s where s.name = 'Ages 7 to 9'`)).rows[0];
  assert.deepEqual([row.kind, row.spots, row.price_cents, row.min_age, row.max_age, row.book_open, row.days], ['movement_academy', 12, 11900, 7, 9, false, 7], 'the class starts closed for the website');
  boss.has('Ages 7 to 9');
  boss.has('(7 classes)');
  boss.has('7:00 PM to 7:30 PM');
  assert.doesNotMatch(boss.text(), /7:30 PM · Ages/, 'the name says the ages already');

  // The card of the program: its own prices, no "Change the prices", and the class is opened with one press.
  await boss.press('gb-fold');
  boss.has('Each class has its own price. Open the class to change it. There is no early price.');
  boss.has('0 of 1 class is open for the website.');
  assert.doesNotMatch(boss.html(), /data-act="gb-prices"/);
  await boss.press('gb-open', { 'data-id': row.id, 'data-at': 'p' });
  boss.has('1 of 1 class is open for the website.');
  await boss.press('gb-switch', { 'data-kind': 'movement_academy' });
  boss.has('Turn Movement Academy on?');
  boss.has('These classes are open:');
  boss.has('0 of 12 kids');
  await boss.type('gb-f-sure', true);
  await boss.press('gb-switch-save');
  assert.deepEqual(boss.sent('/v1/goninja/booking')[0].body, { locationId: 'goninjaW', on: { movement_academy: true } });
  assert.equal((await pool.query(`select book_academy_on from gn_settings where location_id = 'goninjaW'`)).rows[0].book_academy_on, true);
  assert.equal((await pool.query(`select book_academy_on from gn_settings where location_id = 'goninjaV'`)).rows[0].book_academy_on, false, 'the other location stays off');

  // Both locations are said once, and booking for a family talks about classes, not dates.
  await pool.query(`update gn_settings set book_academy_on = true where location_id = 'goninjaV'`);
  const both = await open(owner, '#academy');
  await both.press('sd-pick', { 'data-id': 'all' });
  both.has('Families can book Movement Academy in Waunakee and Verona');
  await boss.press('gc-open');
  await boss.press('gc-new', { 'data-ref': 'k1' });
  assert.match(boss.html(), /<h3 id="gc-k1-dates" tabindex="-1">Classes<\/h3>/);
  boss.has('Choose a class, and the price shows here.');
  assert.doesNotMatch(boss.html(), />Dates</);

  // The front desk sees the class and its list, and has no button to add a class or to turn anything on.
  const desk = await open(front, '#academy/' + row.id);
  desk.has('Ages 7 to 9 ·');
  desk.has('All classes');
  assert.doesNotMatch(desk.html(), /id="cd-date"|data-act="gb-switch"/);
});
