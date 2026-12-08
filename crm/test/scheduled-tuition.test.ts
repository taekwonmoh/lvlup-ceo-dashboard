import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import {
  demoHolds,
  demoMemberships,
  demoReport,
  formatTuition,
  loadTuitionSource,
  projectMonth,
  scheduledTuitionReport,
  type TuitionMembership,
} from '../src/scheduled-tuition.ts';
import { parseHomeSchool, resolveSchoolScope, schoolsForStaff, SCHOOL_SCOPE_KEY } from '../src/school-scope.ts';

const here = dirname(fileURLToPath(import.meta.url));

function row(partial: Partial<TuitionMembership> & Pick<TuitionMembership, 'id' | 'locationId' | 'amountCents'>): TuitionMembership {
  return {
    status: 'active',
    anchor: '2026-11-03',
    cadence: 'every_4_weeks',
    kind: 'tuition',
    ...partial,
  };
}

test('scheduled tuition counts drafts and skips everything that is not tuition', () => {
  const memberships: TuitionMembership[] = [
    row({ id: 'a', locationId: 'waunakee', amountCents: 20900, cadence: 'every_4_weeks', anchor: '2026-11-03' }),
    row({ id: 'b', locationId: 'waunakee', amountCents: 11900, cadence: 'monthly', anchor: '2026-11-15' }),
    row({ id: 'i', locationId: 'waunakee', amountCents: 20000, cadence: 'monthly', anchor: '2026-11-20', feeCents: 580 }),
    row({ id: 'c', locationId: 'goninjaW', amountCents: 8900, cadence: 'every_4_weeks', anchor: '2026-11-10' }),
    row({ id: 'test', locationId: 'verona', amountCents: 4500, kind: 'testing', cadence: 'monthly', anchor: '2026-11-01' }),
    row({ id: 'shop', locationId: 'waunakee', amountCents: 4500, kind: 'proshop', cadence: 'monthly', anchor: '2026-11-01' }),
    row({ id: 'camp', locationId: 'eastmad', amountCents: 12000, kind: 'camp', cadence: 'monthly', anchor: '2026-11-01' }),
    row({ id: 'event', locationId: 'verona', amountCents: 8000, kind: 'event', cadence: 'monthly', anchor: '2026-11-01' }),
    row({ id: 'fee', locationId: 'waunakee', amountCents: 607, kind: 'processing_fee', cadence: 'monthly', anchor: '2026-11-01', feeCents: 607 }),
    row({ id: 'gone', locationId: 'eastmad', amountCents: 20900, status: 'cancelled', cadence: 'monthly', anchor: '2026-11-01' }),
    row({ id: 'frozen', locationId: 'waunakee', amountCents: 20900, status: 'hold', cadence: 'monthly', anchor: '2026-11-01' }),
  ];
  const report = scheduledTuitionReport({
    memberships,
    holds: [{ membershipId: 'i', startOn: '2026-12-01', endOn: '2026-12-31', status: 'approved' }],
    locationId: 'all',
    months: 3,
    asOf: '2026-11-24',
    fixture: true,
  });

  assert.equal(report.charges, false);
  assert.equal(report.beltTesting, 'included');
  assert.equal(report.lvlup && report.lvlup.current.scheduledCents, 20900 + 11900 + 20000);
  assert.equal(report.lvlup && report.lvlup.current.chargeCount, 3);
  assert.equal(report.lvlup && report.lvlup.current.memberCount, 3);
  const dec = report.lvlup && report.lvlup.months[1];
  assert.equal(dec && dec.scheduledCents, 20900 * 2 + 11900);
  assert.equal(dec && dec.chargeCount, 3);
  assert.equal(dec && dec.memberCount, 2);
  assert.equal(report.goninja && report.goninja.current.scheduledCents, 8900);
  assert.equal((report.lvlup ? report.lvlup.current.scheduledCents : 0) + 0, 52800);

  const text = JSON.stringify(report);
  assert.equal(text.includes('beltTestFee'), false);
  assert.equal(text.includes('tel:'), false);
  assert.equal(text.includes('sms:'), false);
  assert.equal(text.includes('4500'), false);
  assert.equal(text.includes('607'), false);
  assert.equal(formatTuition(52800), '$528');
});

test('a single school and a Go Ninja school stay out of the other brand', () => {
  const report = demoReport({ locationId: 'verona', asOf: '2026-11-24', months: 12 });
  assert.equal(report.schools.length, 1);
  assert.equal(report.schools[0].locationId, 'verona');
  assert.ok(report.lvlup);
  assert.equal(report.goninja, null);
  assert.equal(report.lvlup.label, 'Verona');

  const ninja = demoReport({ locationId: 'goninjaW', asOf: '2026-11-24', months: 12 });
  assert.equal(ninja.lvlup, null);
  assert.equal(ninja.goninja && ninja.goninja.label, 'Go Ninja Waunakee');
  assert.ok((ninja.goninja ? ninja.goninja.current.scheduledCents : 0) > 0);
});

test('all schools LVLUP total excludes Go Ninja and matches the four schools', () => {
  const all = demoReport({ locationId: 'all', asOf: '2026-11-24', months: 12 });
  const parts = ['waunakee', 'verona', 'eastmad', 'deforest'].map(id => demoReport({ locationId: id, asOf: '2026-11-24', months: 12 }));
  const sum = parts.reduce((total, report) => total + (report.lvlup ? report.lvlup.current.scheduledCents : 0), 0);
  assert.equal(all.lvlup && all.lvlup.current.scheduledCents, sum);
  const gn = ['goninjaW', 'goninjaV'].reduce((total, id) => {
    const report = demoReport({ locationId: id, asOf: '2026-11-24', months: 12 });
    return total + (report.goninja ? report.goninja.current.scheduledCents : 0);
  }, 0);
  assert.equal(all.goninja && all.goninja.current.scheduledCents, gn);
  assert.ok(gn > 0);
  assert.equal(all.lvlup && all.lvlup.months.length, 12);
  assert.equal(all.lvlup && all.lvlup.months[0].current, true);
  assert.equal(all.lvlup && all.lvlup.months[0].month, '2026-11');
  const held = all.schools.find(school => school.locationId === 'waunakee');
  const open = scheduledTuitionReport({
    memberships: demoMemberships().filter(row => row.id !== 'waunakee-hold'),
    holds: [],
    locationId: 'waunakee',
    months: 12,
    asOf: '2026-11-24',
    fixture: true,
  });
  const decHeld = held && held.months.find(month => month.month === '2026-12');
  const decOpen = open.lvlup && open.lvlup.months.find(month => month.month === '2026-12');
  assert.ok(decHeld && decOpen);
  assert.equal(decHeld.scheduledCents, decOpen.scheduledCents);
  assert.equal(demoHolds()[0].membershipId, 'waunakee-hold');
  const withHold = scheduledTuitionReport({
    memberships: demoMemberships(),
    holds: demoHolds(),
    locationId: 'waunakee',
    months: 2,
    asOf: '2026-11-24',
  });
  const without = scheduledTuitionReport({
    memberships: demoMemberships(),
    holds: [],
    locationId: 'waunakee',
    months: 2,
    asOf: '2026-11-24',
  });
  assert.equal(
    (without.lvlup ? without.lvlup.months[1].scheduledCents : 0) - (withHold.lvlup ? withHold.lvlup.months[1].scheduledCents : 0),
    20900 * 2,
  );
});

test('a restricted login only totals the schools on the login', () => {
  assert.throws(
    () => demoReport({ locationId: 'eastmad', allowedLocationIds: ['verona'] }),
    (err: unknown) => err instanceof Error && (err as { status?: number }).status === 403,
  );
  const report = demoReport({ locationId: 'all', allowedLocationIds: ['verona', 'goninjaV'], asOf: '2026-11-24' });
  assert.deepEqual(report.schools.map(school => school.locationId), ['verona', 'goninjaV']);
  assert.equal(report.lvlup && report.lvlup.label, 'LVLUP Martial Arts');
  assert.equal(report.goninja && report.goninja.label, 'Go Ninja Verona');
  const verona = demoReport({ locationId: 'verona', asOf: '2026-11-24' });
  assert.equal(report.lvlup && report.lvlup.current.scheduledCents, verona.lvlup && verona.lvlup.current.scheduledCents);
});

test('an unconfigured database serves the demo tuition book', async () => {
  const err = Object.assign(new Error('Database is unavailable.'), { code: 'database_unconfigured' });
  const source = await loadTuitionSource({
    query: async () => { throw err; },
  });
  assert.equal(source.fixture, true);
  assert.ok(source.memberships.length > 100);
  const report = scheduledTuitionReport({ ...source, locationId: 'all', asOf: '2026-11-24', months: 12 });
  assert.equal(report.fixture, true);
  assert.ok(report.lvlup && report.lvlup.current.memberCount >= 120);
});

test('database rows use the plan price after the membership discount', async () => {
  const calls: string[] = [];
  const source = await loadTuitionSource({
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('from holds')) return { rows: [] };
      return {
        rows: [{
          id: 'm1',
          location_id: 'waunakee',
          status: 'active',
          anchor: '2026-11-01',
          started_on: '2026-11-01',
          ends_on: null,
          discount_bps: 5000,
          amount_cents: 20000,
          interval: 'monthly',
          grandfathered: false,
          name: 'Core',
          program: 'taekwondo',
        }],
      };
    },
  });
  assert.equal(source.fixture, false);
  assert.equal(source.memberships[0].amountCents, 10000);
  const report = scheduledTuitionReport({ ...source, locationId: 'waunakee', months: 1, asOf: '2026-11-24' });
  assert.equal(report.fixture, false);
  assert.equal(report.lvlup && report.lvlup.current.scheduledCents, 10000);
  assert.equal(calls.length, 3);
  assert.equal(calls.some(sql => sql.includes('scheduled_cancellations')), true);
});

test('school selector remembers a valid school and drops one the login cannot see', () => {
  const all = schoolsForStaff(null);
  assert.deepEqual(all.map(option => option.id), ['all', 'waunakee', 'verona', 'eastmad', 'deforest', 'goninjaW', 'goninjaV']);
  assert.equal(all[0].name, 'All Schools');
  assert.equal(resolveSchoolScope('verona', all), 'verona');
  assert.equal(resolveSchoolScope(null, all), 'all');
  assert.equal(resolveSchoolScope('nope', all), 'all');

  const one = schoolsForStaff(['eastmad']);
  assert.deepEqual(one.map(option => option.id), ['eastmad']);
  assert.equal(resolveSchoolScope('all', one), 'eastmad');
  assert.equal(resolveSchoolScope('verona', one), 'eastmad');

  const two = schoolsForStaff(['goninjaV', 'verona']);
  assert.deepEqual(two.map(option => option.id), ['all', 'verona', 'goninjaV']);
  assert.equal(resolveSchoolScope('goninjaW', two), 'all');
  assert.equal(SCHOOL_SCOPE_KEY, 'lvlupStaffSchoolScope');

  assert.deepEqual(parseHomeSchool('verona', ['verona']), { ok: true, value: 'verona' });
  assert.deepEqual(parseHomeSchool('all', ['verona']), { ok: true, value: 'all' });
  assert.deepEqual(parseHomeSchool('waunakee', ['verona']), { ok: false, error: 'forbidden' });
  assert.deepEqual(parseHomeSchool('eastmadison', null), { ok: false, error: 'bad' });
  assert.deepEqual(parseHomeSchool('', null), { ok: true, value: null });
});

test('projection uses collected plus 96 percent of tuition still ahead', () => {
  assert.equal(projectMonth(2400000, 800000), 2400000 + 768000);
  const report = demoReport({ locationId: 'waunakee', asOf: '2026-11-24', months: 1 });
  const current = report.lvlup && report.lvlup.current;
  assert.ok(current);
  assert.ok(current.remainingCents < current.scheduledCents);
  assert.ok(current.remainingCents > 0);
});

test('the preview bundle matches the report module', async () => {
  await import(pathToFileURL(join(here, '../ui/school-home.js')).href);
  const bundled = (globalThis as typeof globalThis & {
    LvlupSchoolHome: { demoReport: typeof demoReport; STORAGE_KEY: string };
  }).LvlupSchoolHome;
  const direct = demoReport({ locationId: 'all', asOf: '2026-11-24', months: 12 });
  const fromBundle = bundled.demoReport({ locationId: 'all', asOf: '2026-11-24', months: 12 });
  assert.equal(fromBundle.lvlup && fromBundle.lvlup.current.scheduledCents, direct.lvlup && direct.lvlup.current.scheduledCents);
  assert.equal(bundled.STORAGE_KEY, 'lvlupStaffSchoolScope');
  const html = readFileSync(join(here, '../preview/staff.html'), 'utf8');
  const staff = readFileSync(join(here, '../ui/staff.js'), 'utf8');
  const css = readFileSync(join(here, '../ui/portal.css'), 'utf8');
  assert.match(html, /school-home\.js/);
  assert.match(staff, /school-scope/);
  assert.match(staff, /lvlupStaffSchoolScope/);
  assert.match(staff, /Vital Stats|vital/);
  assert.match(css, /\.school-bar/);
  assert.match(css, /\.tuition-check/);
});
