/**
 * Upcoming events on Today: the next few published events of the chosen school, under the front
 * desk tools, in a section that folds shut. An event with no limit says "4 booked".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, openDesk } from './live-desk-harness.ts';
import { full, ok } from './live-desk-fixtures.ts';

await import(new URL('../ui/rules.js', import.meta.url).href);
const rules = (globalThis as any).CrmRules;

const event = (id: string, title: string, date: string, more = {}) => ({
  id, title, name: title, type: 'clinic', eventType: 'clinic', date, endDate: date, time: '10:00', locationId: 'waunakee', brand: 'lvlup',
  capacity: 20, registered: 3, published: true, allSchools: false, tiers: [], ...more,
});
const EVENTS = [
  event('e1', 'Board Breaking', '2031-01-05', { capacity: null, registered: 4 }),
  event('e2', 'Sparring Clinic', '2031-01-06'),
  event('e3', 'Secret Draft', '2031-01-07', { published: false, capacity: null, registered: 0 }),
  event('e4', 'Verona Seminar', '2031-01-08', { locationId: 'verona' }),
  event('e5', 'Ninja Night', '2031-01-09', { locationId: '', brand: 'goninja', allSchools: true }),
  event('e6', 'Leadership Day', '2031-01-10', { locationId: '', brand: 'lvlup', allSchools: true, capacity: 0, registered: 0 }),
  event('e7', 'Weapons Seminar', '2031-01-11'),
  event('e8', 'Parent Night', '2031-01-12'),
  event('e9', 'Winter Camp', '2031-01-13'),
];
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const main = (html: string) => html.slice(html.indexOf('<main'), html.indexOf('</main>'));
const strip = (html: string) => { const at = html.indexOf('class="event-strip'); return at < 0 ? '' : html.slice(at, html.indexOf('</section>', at)); };

function desk(saved: Record<string, string> = {}, me: Record<string, unknown> = {}) {
  return bootDesk('#today', (path) => {
    if (path === '/v1/desk/events') return ok({ charges: false, events: EVENTS });
    if (path === '/v1/staff/me') return ok({ ...(full(path).body as object), ...me });
    return full(path);
  }, 1180, '', saved);
}

test('the same words for a count on every staff page', () => {
  assert.equal(rules.eventBookedText({ registered: 4, capacity: 0 }), '4 booked');
  assert.equal(rules.eventBookedText({ registered: 4, capacity: null }), '4 booked');
  assert.equal(rules.eventBookedText({ registered: 0 }), '0 booked');
  assert.equal(rules.eventBookedText({ registered: 8, capacity: 20 }), '8 / 20 booked');
  assert.equal(rules.eventRoomText(0), 'No limit');
  assert.equal(rules.eventRoomText(null, 3), 'No limit');
  assert.equal(rules.eventRoomText(20, 0), 'Full');
  assert.equal(rules.eventRoomText(20, 1), '1 spot left');
  assert.equal(rules.eventRoomText(20, 12), '12 spots left');
});

test('Today shows the next few published events of the chosen school, never a draft or the other side', async () => {
  const page = desk();
  await page.settle();
  page.click('school-pick', { 'data-id': 'waunakee' });
  await page.settle();
  const said = words(strip(page.html()));
  assert.match(said, /Upcoming events 6 events/);
  assert.match(said, /Board Breaking .* 4 booked/);
  assert.match(said, /Sparring Clinic .* 3 \/ 20 booked/);
  assert.match(said, /Leadership Day .* 0 booked/, 'an event for every LVLUP school shows at a LVLUP school');
  assert.doesNotMatch(said, /\/ 0 booked/);
  assert.doesNotMatch(said, /Secret Draft/, 'a draft stays on the Events page');
  assert.doesNotMatch(said, /Verona Seminar/, 'another school');
  assert.doesNotMatch(said, /Ninja Night/, 'a Go Ninja event is not listed at a LVLUP school');
  assert.equal((strip(page.html()).match(/class="event-banner"/g) || []).length, 4, 'at most four');
  assert.match(said, /2 more events are in All events\./);
  assert.doesNotMatch(said, /Winter Camp/);
});

test('the front desk tools come before the events', async () => {
  const page = desk();
  await page.settle();
  const said = words(main(page.html()));
  const order = ['Find or check in', 'What needs you', 'Upcoming events', 'Vital Stats'].map(text => said.indexOf(text));
  assert.ok(order.every(at => at > 0), order.join(' '));
  assert.deepEqual(order, order.slice().sort((a, b) => a - b));
  assert.equal(said.indexOf('Upcoming events'), said.lastIndexOf('Upcoming events'), 'listed once');
});

test('an owner sees the numbers, then the tools, then the events', async () => {
  const page = desk({}, { canFinance: true });
  await page.settle();
  const said = words(main(page.html()));
  const order = ['Vital Stats', 'Find or check in', 'Upcoming events'].map(text => said.indexOf(text));
  assert.ok(order.every(at => at > 0), order.join(' '));
  assert.deepEqual(order, order.slice().sort((a, b) => a - b));
});

test('the section folds shut, and the choice is kept for that login', async () => {
  const page = desk();
  await page.settle();
  assert.match(strip(page.html()), /aria-expanded="true"/);
  page.click('home-events-fold');
  await page.settle();
  assert.match(strip(page.html()), /aria-expanded="false"/);
  assert.doesNotMatch(strip(page.html()), /event-banner/);
  assert.match(words(strip(page.html())), /Upcoming events \d+ events? All events/);
  const kept = (page.context.localStorage as any).getItem('lvlupTodayEventsFolded');
  assert.deepEqual(JSON.parse(kept), { 'kim@example.test': true });

  const again = desk({ lvlupTodayEventsFolded: kept });
  await again.settle();
  assert.match(strip(again.html()), /aria-expanded="false"/, 'still shut after a reload');
  again.click('home-events-fold');
  await again.settle();
  assert.match(strip(again.html()), /aria-expanded="true"/);
  assert.match(strip(again.html()), /event-banner/);

  const other = desk({ lvlupTodayEventsFolded: JSON.stringify({ 'somebody@example.test': true }) });
  await other.settle();
  assert.match(strip(other.html()), /aria-expanded="true"/, 'another login on this device is not folded');
});

test('the Events page, the roster and the move list say No limit and 4 booked', async () => {
  const page = await openDesk('#events', full, (call) => (call.path === '/v1/desk/events' ? ok({ charges: false, events: EVENTS }) : undefined));
  const said = page.text();
  assert.doesNotMatch(said, /No cap|∞/);
  assert.match(said, /4 booked No limit/);
  assert.match(said, /3 \/ 20 17 spots left/);
});
