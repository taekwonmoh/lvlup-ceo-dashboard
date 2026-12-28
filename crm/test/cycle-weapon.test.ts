/** The weapon of the cycle, by the day. No database, no network. */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { CYCLE_WEAPON_WAIT_MS, cycleWeaponForCatalog, cycleWeaponOn, orNullAfter, readCycleWeapon, WEAPON_DAYS_AHEAD, type CycleWeaponRow } from '../src/cycle-weapon.ts';
import { chicagoToday } from '../src/dates.ts';

const KAMAS = 'Weapons - Ssahng Nat (Kama/Sickle)';
const BO = 'Weapons - Jahng Bong (Bo Staff)';

/** The table as migration 273 leaves it: only the cycle of January 2, 2027 has a weapon. */
const LIST: CycleWeaponRow[] = [
  { startOn: '2026-08-24', testOn: '2026-10-17', weapon: null },
  { startOn: '2026-10-19', testOn: '2026-12-19', weapon: null },
  { startOn: '2027-01-02', testOn: '2027-03-13', weapon: KAMAS },
  { startOn: '2027-03-15', testOn: '2027-05-22', weapon: null },
  { startOn: '2027-05-24', testOn: '2027-07-31', weapon: null },
  { startOn: '2027-08-02', testOn: '2027-10-02', weapon: null },
  { startOn: '2027-10-04', testOn: '2027-12-18', weapon: null },
];
const kamas = { category: KAMAS, startsOn: '2027-01-02' };
/** The same list with a weapon on the cycle that starts that day. */
const withWeapon = (startOn: string, weapon: string | null) => LIST.map(row => (row.startOn === startOn ? { ...row, weapon } : row));

test('the kamas show from December 19, 14 days before the cycle starts on January 2', () => {
  assert.equal(WEAPON_DAYS_AHEAD, 14);
  assert.equal(cycleWeaponOn(LIST, '2026-12-18'), null);
  assert.deepEqual(cycleWeaponOn(LIST, '2026-12-19'), kamas);
  assert.deepEqual(cycleWeaponOn(LIST, '2027-01-01'), kamas);
  assert.deepEqual(cycleWeaponOn(LIST, '2027-01-02'), kamas);
});

test('a cycle keeps its weapon to the day before the next cycle starts', () => {
  // The test days, and the one day between the test and the next start.
  assert.deepEqual(cycleWeaponOn(LIST, '2027-03-12'), kamas);
  assert.deepEqual(cycleWeaponOn(LIST, '2027-03-13'), kamas);
  assert.deepEqual(cycleWeaponOn(LIST, '2027-03-14'), kamas);
  // The next cycle has no weapon, so from its first day nothing is shown.
  assert.equal(cycleWeaponOn(LIST, '2027-03-15'), null);
  assert.equal(cycleWeaponOn(LIST, '2027-06-01'), null);
});

test('a next cycle with no weapon never hides the weapon of the cycle that is running', () => {
  for (const day of ['2027-03-01', '2027-03-02', '2027-03-10', '2027-03-14']) assert.deepEqual(cycleWeaponOn(LIST, day), kamas, day);
  // Spaces alone are not a weapon.
  assert.deepEqual(cycleWeaponOn(withWeapon('2027-03-15', '   '), '2027-03-10'), kamas);
});

test('a next cycle with a weapon takes over 14 days before it starts, and not a day sooner', () => {
  const list = withWeapon('2027-03-15', BO);
  assert.deepEqual(cycleWeaponOn(list, '2027-02-28'), kamas);
  assert.deepEqual(cycleWeaponOn(list, '2027-03-01'), { category: BO, startsOn: '2027-03-15' });
  assert.deepEqual(cycleWeaponOn(list, '2027-03-14'), { category: BO, startsOn: '2027-03-15' });
  assert.deepEqual(cycleWeaponOn(list, '2027-03-15'), { category: BO, startsOn: '2027-03-15' });
  // Only the next cycle is shown early, never the one after it.
  assert.equal(cycleWeaponOn(withWeapon('2027-05-24', BO), '2027-03-15'), null);
});

test('days with no cycle: before the first one, and after the last test on the list', () => {
  // Before the first cycle on the list.
  assert.equal(cycleWeaponOn(LIST, '2026-08-01'), null);
  const first = withWeapon('2026-08-24', BO);
  assert.equal(cycleWeaponOn(first, '2026-08-09'), null);
  assert.deepEqual(cycleWeaponOn(first, '2026-08-10'), { category: BO, startsOn: '2026-08-24' });
  // The last cycle on the list runs to its last test day. After it nobody knows, so nothing is shown.
  const last = withWeapon('2027-10-04', BO);
  assert.deepEqual(cycleWeaponOn(last, '2027-12-18'), { category: BO, startsOn: '2027-10-04' });
  assert.equal(cycleWeaponOn(last, '2027-12-19'), null);
  assert.equal(cycleWeaponOn(last, '2029-01-01'), null);
  assert.equal(cycleWeaponOn([{ startOn: '2027-10-04', weapon: BO }], '2027-10-05'), null);
});

test('an empty table, rows in any order, and a day that is not a day', () => {
  assert.equal(cycleWeaponOn([], '2027-01-02'), null);
  assert.deepEqual(cycleWeaponOn([...LIST].reverse(), '2027-01-02'), kamas);
  assert.deepEqual(cycleWeaponOn([...LIST, { startOn: 'soon', weapon: BO }], '2027-01-02'), kamas);
  assert.equal(cycleWeaponOn(LIST, ''), null);
  assert.equal(cycleWeaponOn(LIST, 'January 2'), null);
  // The words are sent as they are saved, without spaces around them.
  assert.deepEqual(cycleWeaponOn(withWeapon('2027-01-02', `  ${KAMAS} `), '2027-01-02'), kamas);
});

test('the day is the day in Chicago, not in London', () => {
  // 11:59 PM on December 18 and midnight on December 19, Central time.
  assert.equal(cycleWeaponOn(LIST, chicagoToday(new Date('2026-12-19T05:59:00Z'))), null);
  assert.deepEqual(cycleWeaponOn(LIST, chicagoToday(new Date('2026-12-19T06:00:00Z'))), kamas);
  // 11:59 PM on March 14 and midnight on March 15, 2027, the first day of daylight time.
  assert.deepEqual(cycleWeaponOn(LIST, chicagoToday(new Date('2027-03-15T04:59:00Z'))), kamas);
  assert.equal(cycleWeaponOn(LIST, chicagoToday(new Date('2027-03-15T05:00:00Z'))), null);
});

test('reading it never throws: no column, no table, or no answer is "no weapon"', async () => {
  const rows = LIST.map(row => ({ start_on: row.startOn, test_on: row.testOn, weapon: row.weapon }));
  const asked: string[] = [];
  const db = (answer: () => unknown) => ({ query: async (sql: string) => { asked.push(sql); return answer() as any; } });
  assert.deepEqual(await readCycleWeapon(db(() => ({ rows, rowCount: rows.length })), '2027-01-02'), kamas);
  // A column that is not there reads as empty, because the question never names it as a column.
  assert.match(asked[0], /to_jsonb\(c\) ->> 'shop_weapon_category'/);
  assert.doesNotMatch(asked[0], /c\.shop_weapon_category|insert|update|delete/i);
  assert.equal(await readCycleWeapon(db(() => ({ rows: rows.map(row => ({ ...row, weapon: null })), rowCount: rows.length })), '2027-01-02'), null);
  assert.equal(await readCycleWeapon(db(() => { throw new Error('relation "curriculum_cycles" does not exist'); }), '2027-01-02'), null);
  assert.equal(await readCycleWeapon(db(() => undefined), '2027-01-02'), null);
  assert.equal(await readCycleWeapon({ query: (() => { throw new Error('not async'); }) as any }, '2027-01-02'), null);
  assert.equal(await readCycleWeapon(db(() => ({ rows: [{ start_on: null, test_on: null, weapon: 7 }] })), '2027-01-02'), null);
});

test('an answer that is late is given up, and one that fails is "no weapon"', async () => {
  assert.equal(await orNullAfter(Promise.resolve('here'), 50), 'here');
  assert.equal(await orNullAfter(Promise.reject(new Error('no')), 50), null);
  const began = Date.now();
  assert.equal(await orNullAfter(new Promise<string>(() => { /* never answers */ }), 30), null);
  assert.ok(Date.now() - began < 1000);
});

/** A stand-in pool that writes down what it is asked, in order. */
function recordingPool(answer: (sql: string) => unknown) {
  const asked: string[] = [];
  let connects = 0;
  const client = {
    query: async (sql: string) => { asked.push(sql.replace(/\s+/g, ' ').trim()); return answer(sql) as any; },
    release: () => { asked.push('(given back)'); },
  };
  return {
    asked,
    connects: () => connects,
    pool: {
      query: async (sql: string) => { asked.push('(pool) ' + sql); return answer(sql) as any; },
      connect: async () => { connects += 1; return client; },
    },
  };
}
const logged = (spy: { mock: { calls: { arguments: unknown[] }[] } }) => spy.mock.calls.map(call => JSON.parse(String(call.arguments[0])));

test('on a pool the read has its own limits in the database, on one connection that is given back', async () => {
  const rows = LIST.map(row => ({ start_on: row.startOn, test_on: row.testOn, weapon: row.weapon }));
  const spy = mock.method(console, 'error', () => {});
  try {
    const ok = recordingPool(sql => (/curriculum_cycles/.test(sql) ? { rows, rowCount: rows.length } : { rows: [], rowCount: 0 }));
    assert.deepEqual(await readCycleWeapon(ok.pool, '2027-01-02'), kamas);
    assert.equal(ok.connects(), 1);
    assert.equal(ok.asked.length, 5);
    assert.equal(ok.asked[0], 'begin transaction read only');
    // A lock is waited for 300 ms at most, and the whole question takes 1 second at most. Both end with
    // the transaction (the "true"), so the connection goes back to the pool as it was.
    assert.equal(ok.asked[1], `select set_config('lock_timeout', '300ms', true), set_config('statement_timeout', '1s', true)`);
    assert.match(ok.asked[2], /from curriculum_cycles c order by c\.start_on$/);
    assert.equal(ok.asked[3], 'commit');
    assert.equal(ok.asked[4], '(given back)');
    assert.deepEqual(logged(spy), []);

    // The question fails (here: the lock was not free). Rolled back, given back, one line in the log.
    const locked = recordingPool(sql => {
      if (/curriculum_cycles/.test(sql)) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      return { rows: [], rowCount: 0 };
    });
    assert.equal(await readCycleWeapon(locked.pool, '2027-01-02'), null);
    assert.deepEqual(locked.asked.slice(3), ['rollback', '(given back)']);
    assert.deepEqual(logged(spy), [{ event: 'cycle_weapon_not_read', code: '55P03' }]);

    // No connection to be had: still no error, and one more line. The words of the error are not logged.
    const none = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => { throw new Error('postgres://someone:secret@host timed out'); } };
    assert.equal(await readCycleWeapon(none, '2027-01-02'), null);
    assert.deepEqual(logged(spy)[1], { event: 'cycle_weapon_not_read', code: 'error' });
    assert.doesNotMatch(JSON.stringify(logged(spy)), /secret|postgres:/);

    // A rollback that fails too changes nothing.
    const broken = recordingPool(sql => { if (sql !== 'begin transaction read only') throw new Error('gone'); return { rows: [], rowCount: 0 }; });
    assert.equal(await readCycleWeapon(broken.pool, '2027-01-02'), null);
    assert.equal(broken.asked.at(-1), '(given back)');
    assert.equal(logged(spy).length, 3);
  } finally {
    spy.mock.restore();
  }
});

test('the catalog waits up to 2 seconds for the weapon, and a wait that is given up is logged once', async () => {
  assert.equal(CYCLE_WEAPON_WAIT_MS, 2000);
  const spy = mock.method(console, 'error', () => {});
  try {
    let answer: (value: string) => void = () => {};
    const slow = new Promise<string>(resolve => { answer = resolve; });
    assert.equal(await orNullAfter(slow, 30, () => console.error(JSON.stringify({ event: 'cycle_weapon_given_up', ms: 30 }))), null);
    // The answer that comes after that is dropped without a second line.
    answer('late');
    await slow;
    assert.deepEqual(logged(spy), [{ event: 'cycle_weapon_given_up', ms: 30 }]);
    // In time: nothing is logged.
    assert.equal(await orNullAfter(Promise.resolve('here'), 30, () => console.error('never')), 'here');
    assert.equal(logged(spy).length, 1);
  } finally {
    spy.mock.restore();
  }
});

test('the catalog asks for the weapon through cycleWeaponForCatalog, which never throws', async () => {
  const spy = mock.method(console, 'error', () => {});
  try {
    const rows = LIST.map(row => ({ start_on: row.startOn, test_on: row.testOn, weapon: row.weapon }));
    const ok = recordingPool(sql => (/curriculum_cycles/.test(sql) ? { rows, rowCount: rows.length } : { rows: [], rowCount: 0 }));
    assert.deepEqual(await cycleWeaponForCatalog(ok.pool, '2027-01-02'), kamas);
    // A pool that never answers: given up after the wait, with one line.
    const never = { query: () => new Promise<never>(() => {}), connect: () => new Promise<never>(() => {}) };
    const began = Date.now();
    assert.equal(await cycleWeaponForCatalog(never, '2027-01-02', 40), null);
    assert.ok(Date.now() - began < 1500);
    assert.deepEqual(logged(spy), [{ event: 'cycle_weapon_given_up', ms: 40 }]);
  } finally {
    spy.mock.restore();
  }
});
