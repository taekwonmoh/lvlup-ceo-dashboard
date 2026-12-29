/**
 * Switching schools on Today: nothing of the school before is on the page while the new one loads,
 * no number is drawn until every part of it has arrived, and an answer that comes late for the
 * school before is dropped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { TODAY, full, ok } from './live-desk-fixtures.ts';

/** An answer that waits until the test lets it go. */
function held(reply: Reply) {
  let go = () => {};
  const answer = new Promise<Reply>((resolve) => { go = () => resolve(reply); });
  return { answer, go: () => go() };
}
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const main = (html: string) => words(html.slice(html.indexOf('<main'), html.indexOf('</main>')));
const rail = (html: string) => words(html.slice(html.indexOf('<nav class="rail'), html.indexOf('</nav>')));
const tile = (html: string, label: string) => new RegExp('<span>' + label + '</span><strong>([^<]*)</strong>').exec(html)?.[1];
const pick = (desk: ReturnType<typeof bootDesk>, school: string) => desk.click('school-pick', { 'data-id': school });

const session = (id: string, locationId: string, time: string, more = {}) => ({ id, title: 'Class ' + id, locationId, date: TODAY, time, dur: 45, capacity: 20, booked: 2, waitlisted: 0, status: 'scheduled', instructor: 'Kim Ortega', program: 'Taekwondo', ...more });
const today = (headcount: number, attendanceToday: number, more = {}) => ({ ...(full('/v1/desk/today').body as object), headcount, attendanceToday, failedPayments: 0, ...more });
const pipeline = (leads: number) => ({ ...(full('/v1/members/pipeline').body as object), counts: { leads, trials: 0, active: 0, hold: 0, canceled: 0 } });

/** What each school answers. `all` is the whole company: big numbers that must never show at one school. */
const WORLD: Record<string, { today: unknown; sessions: unknown[]; leadTotal: number; pipeline: unknown }> = {
  all: { today: today(901, 77), sessions: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].map((id, i) => session(id, i % 2 ? 'verona' : 'waunakee', '1' + i + ':00')), leadTotal: 12345, pipeline: pipeline(64) },
  waunakee: { today: today(149, 21), sessions: [session('w1', 'waunakee', '16:00'), session('w2', 'waunakee', '17:00'), session('w3', 'waunakee', '18:00', { status: 'cancelled' })], leadTotal: 4321, pipeline: pipeline(5) },
  verona: { today: today(88, 9), sessions: [session('v1', 'verona', '16:00')], leadTotal: 2222, pipeline: pipeline(3) },
};

type Gate = Record<string, ReturnType<typeof held> | undefined>;
/** A desk where the answers for one school can be kept waiting, path by path. */
function desk(slow: { school: string; gate: Gate }) {
  const answer = (path: string, school: string): Reply | undefined => {
    const world = WORLD[school];
    if (path === '/v1/desk/today') return ok(world.today);
    if (path === '/v1/schedule/sessions') return ok({ sessions: world.sessions, charges: false });
    if (path === '/v1/desk/leads') return ok({ leads: [], total: world.leadTotal });
    if (path === '/v1/members/pipeline') return ok(world.pipeline);
    return undefined;
  };
  return bootDesk('#today', (path, _body, _method, query) => {
    const school = query?.get('locationId') || 'all';
    const reply = answer(path, school);
    if (!reply) return full(path);
    if (school !== slow.school) return reply;
    const wait = slow.gate[path] = slow.gate[path] || held(reply);
    return wait.answer;
  }, 1180);
}

test('while the new school loads, the page shows that it is loading and none of the old numbers', async () => {
  const slow = { school: 'waunakee', gate: {} as Gate };
  const page = desk(slow);
  await page.settle();
  // The whole company first.
  assert.equal(tile(page.html(), 'Active members'), '901');
  assert.equal(tile(page.html(), 'Classes today'), '7');
  assert.match(main(page.html()), /64 new leads/);
  assert.match(main(page.html()), / · 7 classes today/);
  assert.doesNotMatch(page.html(), /12,?345/, 'every lead ever is not the number of new leads');

  pick(page, 'waunakee');
  await page.settle();
  let html = page.html();
  assert.doesNotMatch(html, /901|12,?345|4,?321/, 'no number of the school before, and no count of every lead');
  assert.doesNotMatch(main(html), /64 new leads|\d+ new leads?/);
  assert.doesNotMatch(rail(html), /64/, 'the badge in the menu waits too');
  assert.equal(tile(html, 'Active members'), '—');
  assert.equal(tile(html, 'Classes today'), '—');
  assert.equal(tile(html, 'Checked in'), '—');
  assert.doesNotMatch(main(html), /\d+ class(es)? today/, 'the greeting has no count yet, and never 0 classes');
  assert.match(main(html), / · 1 school/);
  assert.match(main(html), /What needs you (?:(?!Classes today).)*Loading… Classes today/, 'the list says it is still loading');
  assert.doesNotMatch(main(html), /Nothing is waiting/);

  // The classes arrive first. The other tiles still wait.
  slow.gate['/v1/schedule/sessions']!.go();
  await page.settle();
  html = page.html();
  assert.equal(tile(html, 'Classes today'), '2', 'the canceled class is not counted');
  assert.match(main(html), / · 2 classes today/, 'the greeting and the tile agree');
  assert.equal(tile(html, 'Active members'), '—');
  assert.doesNotMatch(main(html), /Nothing is waiting/);

  // Today's numbers arrive. The leads have not, so the page does not yet say that nothing is waiting.
  slow.gate['/v1/desk/today']!.go();
  await page.settle();
  html = page.html();
  assert.equal(tile(html, 'Active members'), '149');
  assert.equal(tile(html, 'Checked in'), '21');
  assert.doesNotMatch(main(html), /new leads?/);
  assert.doesNotMatch(main(html), /Nothing is waiting/);
  assert.match(main(html), /Loading…/);

  slow.gate['/v1/members/pipeline']!.go();
  await page.settle();
  html = page.html();
  assert.match(main(html), /5 new leads/);
  assert.doesNotMatch(html, /901|12,?345|4,?321/);
});

test('an answer for the school before that comes late is dropped, whichever school it was for', async () => {
  const slow = { school: 'waunakee', gate: {} as Gate };
  const page = desk(slow);
  await page.settle();
  pick(page, 'waunakee');
  await page.settle();
  // Waunakee is still on its way when Verona is picked.
  pick(page, 'verona');
  await page.settle();
  const before = page.html();
  assert.equal(tile(before, 'Active members'), '88');
  assert.equal(tile(before, 'Classes today'), '1');
  assert.match(main(before), /3 new leads/);
  for (const wait of Object.values(slow.gate)) wait!.go();
  await page.settle();
  assert.equal(page.html(), before, 'the late answers changed nothing');
  assert.doesNotMatch(page.html(), /149|4,?321/);
});

test('going back to All Schools while one school is still loading shows the company, not a mix', async () => {
  const slow = { school: 'waunakee', gate: {} as Gate };
  const page = desk(slow);
  await page.settle();
  pick(page, 'waunakee');
  await page.settle();
  pick(page, 'all');
  await page.settle();
  slow.gate['/v1/desk/today']!.go();
  slow.gate['/v1/schedule/sessions']!.go();
  await page.settle();
  assert.equal(tile(page.html(), 'Active members'), '901');
  assert.equal(tile(page.html(), 'Classes today'), '7');
  assert.match(main(page.html()), /64 new leads/);
  assert.doesNotMatch(page.html(), />149</);
});

test('first classes of a LVLUP school that answer late never show on a Go Ninja page', async () => {
  const late = held(ok({ today: [{ bookingId: 'b1', name: 'Nia Fox', age: 7, program: 'Tigers', locationId: 'waunakee', startsAt: TODAY + 'T22:00:00.000Z', mark: '' }], unmarked: [], tasks: [], canBook: false }));
  const page = bootDesk('#today', (path, _body, _method, query) => {
    if (path === '/v1/first-classes/desk') return query?.get('locationId') === 'waunakee' ? late.answer : ok({ today: [], unmarked: [], tasks: [], canBook: false });
    return full(path);
  }, 1180);
  await page.settle();
  pick(page, 'waunakee');
  await page.settle();
  pick(page, 'goninjaW');
  await page.settle();
  late.go();
  await page.settle();
  assert.doesNotMatch(main(page.html()), /First classes today|Nia Fox/);
});
