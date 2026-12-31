/**
 * A page of one school lists that school only. Parties follow the location chosen at the top,
 * Private Lessons list the instructors of the chosen school, an event for every school stays on
 * its own side, and Family requests show where one of the students is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootDesk, type Reply } from './live-desk-harness.ts';
import { full } from './live-desk-fixtures.ts';
import { ninja } from './gn-pages-fixtures.ts';

const ok = (body: unknown): Reply => ({ status: 200, body });
const pick = (desk: ReturnType<typeof bootDesk>, school: string) => desk.click('school-pick', { 'data-id': school });
const main = (html: string) => html.slice(html.indexOf('<main')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

/* ---- Parties ---- */

test('Parties open on the Go Ninja location chosen at the top, and only that one', async () => {
  const S = ninja({ sides: null });
  const page = bootDesk('#parties', S.answer, 1360);
  await page.settle();
  const boards = () => S.calls.filter((row: any) => row.path === '/v1/parties/board').map((row: any) => row.query.match(/locationId=(\w+)/)[1]);
  const chip = () => (/data-act="pd-loc"[^>]*aria-pressed="true"[^>]*>([^<]*)/.exec(page.html()) || [])[1];
  assert.deepEqual(boards(), ['goninjaW'], 'all schools: the first location, as before');

  // Waunakee was on the screen. Go Ninja Verona is chosen at the top.
  pick(page, 'goninjaV');
  await page.settle();
  assert.equal(boards().at(-1), 'goninjaV');
  assert.match(page.html(), /<p class="lede">Go Ninja Verona<\/p>/);
  assert.doesNotMatch(page.html(), /data-act="pd-loc"/, 'no other location to tap');

  pick(page, 'goninjaW');
  await page.settle();
  assert.match(page.html(), /<p class="lede">Go Ninja Waunakee<\/p>/);
});

test('with a LVLUP school chosen, Parties open on the Go Ninja location in the same town', async () => {
  const S = ninja({ sides: null });
  const page = bootDesk('#parties', S.answer, 1360);
  await page.settle();
  const chip = () => (/data-act="pd-loc"[^>]*aria-pressed="true"[^>]*>([^<]*)/.exec(page.html()) || [])[1];
  assert.equal(chip(), 'Waunakee');
  pick(page, 'verona');
  await page.settle();
  assert.equal(chip(), 'Verona');
  assert.ok(S.calls.some((row: any) => row.path === '/v1/parties/board' && /locationId=goninjaV/.test(row.query)));
  // The other location is a tap away, and the tap stays.
  page.click('pd-loc', { 'data-id': 'goninjaW' });
  await page.settle();
  assert.equal(chip(), 'Waunakee');
  page.go('#today');
  await page.settle();
  page.go('#parties');
  await page.settle();
  assert.equal(chip(), 'Waunakee', 'a location tapped here stays while the school at the top does');
  pick(page, 'waunakee');
  await page.settle();
  pick(page, 'verona');
  await page.settle();
  assert.equal(chip(), 'Verona');
  // A LVLUP school with no Go Ninja location in town changes nothing.
  pick(page, 'eastmad');
  await page.settle();
  assert.equal(chip(), 'Verona');
});

/* ---- Private Lessons ---- */

const coach = (id: string, displayName: string, locationIds: string[]) => ({ id, slug: id, displayName, title: 'Instructor', bio: '', photoUrl: null, locationIds, defaultPriceCents: 3000, defaultDurationMin: 30, sortOrder: 100, active: true, upcomingSlotCount: 1 });
const COACHES = [coach('c1', 'Ana Stone', ['waunakee']), coach('c2', 'Ben Rivers', ['verona']), coach('c3', 'Cy Marsh', ['waunakee', 'eastmad']), coach('c4', 'Dee Hollow', [])];
const slot = (id: string, instructorId: string, locationId: string) => ({ id, instructorId, name: 'Lesson ' + id, startsOn: '2027-01-12', startTime: '16:00', endTime: '16:30', locationId, hostLocationId: locationId, reserved: false });
const SLOTS = [slot('s1', 'c1', 'waunakee'), slot('s2', 'c2', 'verona'), slot('s3', 'c3', 'eastmad')];
function lessons() {
  return bootDesk('#private-lessons', (path) => {
    if (path === '/v1/private-lessons/instructors') return ok({ instructors: COACHES });
    if (path === '/v1/private-lessons/slots') return ok({ slots: SLOTS });
    return full(path);
  }, 1180);
}

test('Private Lessons list the instructors and the slots of the chosen school only', async () => {
  const page = lessons();
  await page.settle();
  for (const name of ['Ana Stone', 'Ben Rivers', 'Cy Marsh', 'Dee Hollow']) assert.ok(main(page.html()).includes(name), 'all schools: ' + name);

  pick(page, 'verona');
  await page.settle();
  let text = main(page.html());
  assert.ok(text.includes('Ben Rivers'));
  assert.ok(text.includes('Dee Hollow'), 'an instructor with no school yet stays, so a school can be set');
  assert.doesNotMatch(text, /Ana Stone|Cy Marsh/);
  assert.match(text, /Upcoming slots 1 /);
  assert.doesNotMatch(page.html(), /data-act="pl-filter" data-filter="c1"/, 'no chip for an instructor of another school');

  pick(page, 'eastmad');
  await page.settle();
  text = main(page.html());
  assert.ok(text.includes('Cy Marsh'), 'an instructor of two schools shows at both');
  assert.doesNotMatch(text, /Ana Stone|Ben Rivers/);
});

test('a filter on an instructor of another school is dropped when the school changes', async () => {
  const page = lessons();
  await page.settle();
  page.click('pl-filter', { 'data-filter': 'c1' });
  await page.settle();
  assert.match(main(page.html()), /Upcoming slots 1 /);
  pick(page, 'verona');
  await page.settle();
  assert.match(page.html(), /data-act="pl-filter" data-filter="all" aria-pressed="true"/);
  assert.match(main(page.html()), /Upcoming slots 1 /);
  assert.ok(main(page.html()).includes('Lesson s2'));
});

/* ---- Events ---- */

const event = (id: string, title: string, locationId: string, brand: string) => ({ id, title, name: title, type: 'other', eventType: 'other', date: '2027-01-20', endDate: '2027-01-20', time: '', locationId, capacity: 0, registered: 0, published: true, brand, allSchools: !locationId });
const EVENTS = [event('e1', 'Board Break Night', '', 'lvlup'), event('e2', 'Ninja Glow Night', '', 'goninja'), event('e3', 'Verona Picnic', 'verona', 'lvlup'), event('e4', 'Obstacle Morning', 'goninjaV', 'goninja')];
const events = () => bootDesk('#events', (path) => path === '/v1/desk/events' ? ok({ charges: false, events: EVENTS }) : full(path), 1180);

test('an event for every school shows only at the schools of its own side', async () => {
  const page = events();
  await page.settle();
  for (const name of ['Board Break Night', 'Ninja Glow Night', 'Verona Picnic', 'Obstacle Morning']) assert.ok(main(page.html()).includes(name), 'all schools: ' + name);

  pick(page, 'verona');
  await page.settle();
  let text = main(page.html());
  assert.ok(text.includes('Board Break Night') && text.includes('Verona Picnic'));
  assert.doesNotMatch(text, /Ninja Glow Night|Obstacle Morning/, 'no Go Ninja event at a LVLUP school');

  pick(page, 'goninjaV');
  await page.settle();
  text = main(page.html());
  assert.ok(text.includes('Ninja Glow Night') && text.includes('Obstacle Morning'));
  assert.doesNotMatch(text, /Board Break Night|Verona Picnic/, 'no LVLUP event at a Go Ninja location');

  pick(page, 'waunakee');
  await page.settle();
  text = main(page.html());
  assert.ok(text.includes('Board Break Night'));
  assert.doesNotMatch(text, /Ninja Glow Night|Obstacle Morning|Verona Picnic/);
});

/* ---- Family requests ---- */

const kid = (id: string, name: string, locationId: string) => ({ id, name, locationId, adult: false });
const ask = (id: string, student: ReturnType<typeof kid>, family: ReturnType<typeof kid>[]) => ({
  id, kind: 'join', askedOn: '2026-12-20', startedBy: 'family', student, family: { name: 'Stone', students: family }, alsoMoving: [], askedBy: { name: 'Pat Stone', email: 'pat@example.test' }, saidYes: [], contactsThatStay: [], inTheWay: [], canJoin: true,
});
const REQUESTS = {
  on: true, canDecide: true,
  requests: [ask('r1', kid('m1', 'Ivy Stone', 'waunakee'), [kid('m2', 'Jo Stone', 'waunakee')]), ask('r2', kid('m3', 'Kit Marsh', 'verona'), [kid('m4', 'Lee Marsh', 'eastmad')])],
  emails: [{ contactId: 'c9', memberId: 'm5', name: 'Sam Hollow', relationship: 'Parent', email: 'sam@example.test', askedOn: '2026-12-21', students: [kid('m5', 'Mo Hollow', 'deforest')], alsoUsedBy: [], usedElsewhere: 0 }],
  unsent: [{ to: 'ray@example.test', kind: 'login_invite', family: ['Ray Fern'], on: '2026-12-22', why: 'gave_up', memberId: 'm6', locationId: 'verona' }],
};
const asks = () => bootDesk('#family-requests', (path) => path === '/v1/desk/family-requests' ? ok(REQUESTS) : full(path), 1360);
const badge = (html: string) => (/data-tab="family-requests"[^>]*>(?:(?!<\/button>).)*?<span class="nav-badge">(\d+)</s.exec(html) || [])[1] || '';

test('Family requests show at the school of one of the students, and the menu counts the same ones', async () => {
  const page = asks();
  await page.settle();
  let text = main(page.html());
  for (const name of ['Ivy Stone', 'Kit Marsh', 'Sam Hollow', 'ray@example.test']) assert.ok(text.includes(name), 'all schools: ' + name);
  assert.equal(badge(page.html()), '3');

  pick(page, 'waunakee');
  await page.settle();
  text = main(page.html());
  assert.ok(text.includes('Ivy Stone'));
  assert.doesNotMatch(text, /Kit Marsh|Sam Hollow|ray@example\.test/);
  assert.equal(badge(page.html()), '1');

  // A join between two schools shows at both.
  for (const school of ['verona', 'eastmad']) {
    pick(page, school);
    await page.settle();
    text = main(page.html());
    assert.ok(text.includes('Kit Marsh'), school);
    assert.doesNotMatch(text, /Ivy Stone|Sam Hollow/, school);
    assert.equal(text.includes('ray@example.test'), school === 'verona', school);
  }

  pick(page, 'goninjaW');
  await page.settle();
  assert.match(main(page.html()), /Nothing needs you right now\./);
  assert.equal(badge(page.html()), '');
});
