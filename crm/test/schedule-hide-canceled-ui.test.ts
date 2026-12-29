/**
 * Canceled classes on the Schedule and on Today. A class that was canceled and replaced does not sit
 * beside its replacement, and a closed day says so once. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { full, ok, TODAY } from './live-desk-fixtures.ts';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const klass = (n: number, title: string, time: string, more: Record<string, unknown> = {}) => ({
  id: id(n), title, locationId: 'waunakee', date: TODAY, time, dur: 30, capacity: 6, booked: 1, waitlisted: 0, status: 'scheduled', instructor: 'Kim Ortega', program: 'Taekwondo', firstClass: true, ...more,
});
const main = (html: string) => html.slice(html.indexOf('<main')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const KEY = 'lvlupScheduleHideCanceled';

function desk(hash: string, sessions: unknown[], saved: Record<string, string> = {}, closures: unknown[] = []) {
  const answer = (path: string): Reply => {
    if (path === '/v1/schedule/sessions') return ok({ sessions, charges: false, sample: false });
    if (path === '/v1/schedule/closures') return ok({ closures });
    return full(path);
  };
  return bootDesk(hash, answer, 1180, '10:00', saved);
}

// The first classes of the day were canceled, and new ones took their place.
const REPLACED = [
  klass(1, 'First Class Tigers', '16:30', { status: 'cancelled', cancelReason: 'Moved' }),
  klass(2, 'First Class Tigers New', '16:45'),
  klass(3, 'First Class Juniors', '17:30', { status: 'cancelled', cancelReason: 'Moved' }),
  klass(4, 'First Class Juniors New', '17:45'),
];

test('the day view hides canceled classes until staff ask for them, and says how many', async () => {
  const page = desk('#schedule', REPLACED);
  await page.settle();
  let words = main(page.html());
  assert.match(page.html(), /data-act="sched-hide-canceled" aria-pressed="true">Hide canceled</);
  assert.match(words, /2 canceled classes are hidden\./);
  assert.match(words, /First Class Tigers New/);
  assert.doesNotMatch(words, /First Class Tigers (?!New)/, 'the canceled one is not beside its replacement');

  page.click('sched-hide-canceled');
  await page.settle();
  words = main(page.html());
  assert.match(page.html(), /data-act="sched-hide-canceled" aria-pressed="false">Hide canceled</);
  assert.match(words, /First Class Tigers (?!New).*Canceled/);
  assert.doesNotMatch(words, /are hidden/);
});

test('the choice is kept for the login on this device, one for the day and one for the week', async () => {
  const page = desk('#schedule', REPLACED);
  await page.settle();
  page.click('sched-hide-canceled');
  await page.settle();
  const kept = JSON.parse((page.context.localStorage as any).getItem(KEY));
  assert.deepEqual(kept, { 'kim@example.test': { day: false } });

  // The same login comes back: still shown. Another login on this device starts with them hidden.
  const again = desk('#schedule', REPLACED, { [KEY]: JSON.stringify(kept) });
  await again.settle();
  assert.match(again.html(), /data-act="sched-hide-canceled" aria-pressed="false"/);
  const other = desk('#schedule', REPLACED, { [KEY]: JSON.stringify({ 'somebody@example.test': { day: false } }) });
  await other.settle();
  assert.match(other.html(), /data-act="sched-hide-canceled" aria-pressed="true"/);

  // The week starts with canceled classes on it, and has its own switch.
  page.click('view', { 'data-view': 'week' });
  await page.settle();
  assert.match(page.html(), /data-act="sched-hide-canceled" aria-pressed="false"/);
  assert.match(main(page.html()), /First Class Juniors (?!New)/);
  page.click('sched-hide-canceled');
  await page.settle();
  assert.match(page.html(), /data-act="sched-hide-canceled" aria-pressed="true"/);
  assert.match(main(page.html()), /2 canceled classes are hidden\./);
  assert.doesNotMatch(main(page.html()), /First Class Juniors (?!New)/);
  assert.deepEqual(JSON.parse((page.context.localStorage as any).getItem(KEY)), { 'kim@example.test': { day: false, week: true } });
});

test('Today keeps canceled classes under one fold, away from the classes that run', async () => {
  const page = desk('#today', REPLACED);
  await page.settle();
  let words = main(page.html());
  assert.match(words, /First Class Tigers New/);
  assert.doesNotMatch(words, /First Class Tigers (?!New)/);
  assert.match(page.html(), /data-act="home-canceled" aria-expanded="false"><strong>Canceled today<\/strong><span class="meta">2 classes</);
  page.click('home-canceled');
  await page.settle();
  words = main(page.html());
  assert.match(words, /Canceled today 2 classes .*First Class Tigers Canceled.*First Class Juniors Canceled/);
});

test('a day the school is closed says so once on Today, and no class is listed as if it ran', async () => {
  const shut = [
    klass(1, 'First Class Tigers', '16:30', { status: 'cancelled', cancelReason: 'Snow day', closedDay: true }),
    klass(2, 'Color Belts', '17:15', { status: 'cancelled', cancelReason: 'Snow day', closedDay: true, firstClass: false }),
  ];
  const page = desk('#today', shut);
  await page.settle();
  const words = main(page.html());
  assert.match(words, /Classes Closed today\. Snow day\./);
  assert.doesNotMatch(words, /Later today|No more classes today|Next class/);
  assert.doesNotMatch(words, /First Class Tigers/);
  assert.match(page.html(), /data-act="home-canceled" aria-expanded="false"/);

  // The schedule: closed, and the canceled classes come back with the switch.
  const sched = desk('?school=waunakee#schedule', shut, {}, [{ locationId: 'waunakee', on: TODAY, reason: 'Snow day' }]);
  await sched.settle();
  assert.match(main(sched.html()), /Closed this day\./);
  sched.click('sched-hide-canceled');
  await sched.settle();
  assert.match(main(sched.html()), /First Class Tigers .*Canceled · Snow day/);
});

test('a class put back on a closed day is a class: the day does not read as closed', async () => {
  const mixed = [
    klass(1, 'First Class Tigers', '16:30'),
    klass(2, 'Color Belts', '17:15', { status: 'cancelled', cancelReason: 'Snow day', closedDay: true, firstClass: false }),
  ];
  const sched = desk('?school=waunakee#schedule', mixed, {}, [{ locationId: 'waunakee', on: TODAY, reason: 'Snow day' }]);
  await sched.settle();
  const html = sched.html();
  const chip = new RegExp('<button type="button" class="day-chip[^"]*" data-act="pick-day" data-date="' + TODAY + '">(?:(?!</button>).)*</button>').exec(html);
  assert.ok(chip);
  assert.doesNotMatch(chip![0], /Closed/);
  // With no class that runs, the same day does say closed.
  const all = desk('?school=waunakee#schedule', mixed.map(row => ({ ...row, status: 'cancelled', closedDay: true })), {}, [{ locationId: 'waunakee', on: TODAY, reason: 'Snow day' }]);
  await all.settle();
  assert.match(new RegExp('data-act="pick-day" data-date="' + TODAY + '">(?:(?!</button>).)*</button>').exec(all.html())![0], /Closed/);
  assert.match(main(html), /First Class Tigers/);
  assert.doesNotMatch(main(html), /Closed this day/);

  const today = desk('#today', mixed);
  await today.settle();
  assert.match(main(today.html()), /First Class Tigers/);
  assert.doesNotMatch(main(today.html()), /Closed today/);
});
