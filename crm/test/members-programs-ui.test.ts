/**
 * The program menu on the Members list: Fitboxing members are "Fitboxing", a student with no program
 * is "No program yet", and "Active Taekwondo students" is every active student who is not in
 * Fitboxing only. Invented people.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDesk } from './live-desk-harness.ts';
import { full, ok, TODAY } from './live-desk-fixtures.ts';

type Row = Record<string, any>;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const who = (n: number, firstName: string, over: Row = {}): Row => ({
  id: id(n), school: 'waunakee', firstName, lastName: 'Sample', age: 9, belt: 'Orange', beltOrder: 201, program: 'Taekwondo', plan: 'Standard', status: 'active', backOn: '', leavingOn: '', canceledOn: '',
  parent: 'Pat Sample', phone: '6085550101', email: 'pat@example.test', since: '2025-01-05', isNew: false, birthdayOn: '', lastClassOn: TODAY, awayDays: 0, classes30: 8, sinceBelt: 3, ...over,
});
const fit = (n: number, firstName: string, over: Row = {}) => who(n, firstName, { program: 'Fitboxing', fitboxingOnly: true, belt: '', beltOrder: null, plan: 'Fitboxing 1X / Week', age: 34, ...over });
const PEOPLE = [
  who(1, 'Ana'), who(2, 'Ben', { program: 'Tigers', belt: 'White', beltOrder: 100 }), who(3, 'Cal', { program: 'Mini Tigers' }), who(4, 'Dot', { program: 'Legacy' }),
  who(5, 'Eve', { program: '', belt: '' }),                       // new, no belt yet
  fit(6, 'Fay'), fit(7, 'Gus'),
  who(8, 'Hal', { status: 'hold', backOn: TODAY }), fit(9, 'Ivy', { status: 'hold', backOn: TODAY }),
  who(10, 'Jon', { status: 'trial', program: '' }),
  who(11, 'Kai', { school: 'verona' }), fit(12, 'Lou', { school: 'verona' }),
  who(13, 'Max', { school: 'goninjaW', program: '', belt: '' }),
];
const GONE = [who(14, 'Ned', { status: 'cancelled', canceledOn: '2026-10-01' })];

async function members(hash = '#members') {
  const page = await openDesk(hash, full, (call, query) => {
    if (call.path !== '/v1/desk/members-list') return undefined;
    if (query.get('cards')) return ok({ cardProblems: {}, nextPayments: {}, charges: false });
    const school = query.get('school') || 'all';
    const rows = (query.get('view') === 'canceled' ? GONE : PEOPLE).filter(row => school === 'all' || row.school === school);
    return ok({ today: TODAY, seesMoney: false, canDownload: false, canceled: 1, charges: false, members: rows });
  }, 1440);
  const names = () => [...page.html().matchAll(/class="ml-name"[^>]*>(\w+)/g)].map(row => row[1]);
  const pickIn = async (box: string, value: string) => { page.typeInto(box, value); await page.settle(); };
  const programs = () => [...(/<select id="ml-program"[^>]*>(.*?)<\/select>/s.exec(page.html()) || ['', ''])[1].matchAll(/<option value="([^"]*)"( selected)?>([^<]*)</g)].map(row => row[3] + (row[2] ? ' *' : ''));
  return { page, names, pickIn, programs };
}

test('the program menu: Taekwondo students first, Fitboxing by its name, and no "None"', async () => {
  const { programs, page } = await members();
  // All schools, the Active list: 10 active, 3 of them in Fitboxing only, 1 at Go Ninja.
  assert.deepEqual(programs(), ['Every program', 'Active Taekwondo students (6)', 'Fitboxing (3)', 'Legacy (1)', 'Mini Tigers (1)', 'Taekwondo (2)', 'Tigers (1)', 'No program yet (1)']);
  assert.doesNotMatch(/<select id="ml-program".*?<\/select>/s.exec(page.html())![0], /None/);
});

test('Active Taekwondo students is every active LVLUP student who is not in Fitboxing only', async () => {
  const { names, pickIn, page, programs } = await members();
  await pickIn('ml-program', 'taekwondo-active');
  assert.deepEqual(names(), ['Ana', 'Ben', 'Cal', 'Dot', 'Eve', 'Kai']);
  assert.equal(page.where(), '#members/~taekwondo-active');
  assert.match(page.html(), /All 6 shown/);
  assert.ok(programs().includes('Active Taekwondo students (6) *'));
  // A link opens the same rows.
  const again = await members('#members/~taekwondo-active');
  assert.deepEqual(again.names(), ['Ana', 'Ben', 'Cal', 'Dot', 'Eve', 'Kai']);
});

test('Fitboxing and No program yet are two lists', async () => {
  const { names, pickIn } = await members();
  await pickIn('ml-program', 'Fitboxing');
  assert.deepEqual(names(), ['Fay', 'Gus', 'Lou']);
  await pickIn('ml-program', 'No program yet');
  assert.deepEqual(names(), ['Eve'], 'a Go Ninja student is in no program of this menu');
  // An address saved before the name changed.
  const old = await members('#members/~None');
  assert.deepEqual(old.names(), ['Eve']);
});

test('picked from another list, the Taekwondo choice opens Active, and another list lets go of it', async () => {
  const { names, pickIn, page } = await members('#members/on-hold');
  assert.deepEqual(names(), ['Hal', 'Ivy']);
  await pickIn('ml-program', 'Fitboxing');
  assert.deepEqual(names(), ['Ivy'], 'a Fitboxing member on hold is in the On hold list');
  await pickIn('ml-program', 'taekwondo-active');
  assert.equal(page.where(), '#members/~taekwondo-active');
  assert.equal(names().length, 6);
  assert.equal(names().includes('Hal'), false, 'on hold is not in it');
  await page.click('ml-list', { 'data-view': 'on-hold' });
  assert.equal(page.where(), '#members/on-hold');
  assert.deepEqual(names(), ['Hal', 'Ivy']);
});

test('one school counts its own students, and a Go Ninja location has no program menu', async () => {
  const one = await members();
  one.page.click('school-pick', { 'data-id': 'verona' });
  await one.page.settle();
  assert.deepEqual(one.programs(), ['Every program', 'Active Taekwondo students (1)', 'Fitboxing (1)', 'Taekwondo (1)']);
  await one.pickIn('ml-program', 'taekwondo-active');
  assert.deepEqual(one.names(), ['Kai']);
  await one.pickIn('ml-program', '');
  one.page.click('school-pick', { 'data-id': 'goninjaW' });
  await one.page.settle();
  assert.deepEqual(one.names(), ['Max']);
  assert.doesNotMatch(one.page.html(), /id="ml-program"|Active Taekwondo students|No program yet/);
});

test('the belt menu and the count follow the Taekwondo choice', async () => {
  const { pickIn, names, programs } = await members();
  await pickIn('ml-belt', 'White');
  assert.ok(programs().includes('Active Taekwondo students (1)'));
  await pickIn('ml-program', 'taekwondo-active');
  assert.deepEqual(names(), ['Ben']);
});
