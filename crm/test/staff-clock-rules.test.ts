/** The CRM's schedule, time off and hours against the classic dashboard: the same made-up record goes into both, and
 * both must show the same people and numbers and save the same shapes. Everybody here is invented. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { after, classic, kept, put, same } from './classic-clock.ts';
import '../ui/clock-people.js';
import '../ui/clock-rules.js';

const R = (globalThis as any).CrmClockRules;
const P = (globalThis as any).LvlupClockPeople;
type Tree = Record<string, any>;
const ADMIN = { role: 'admin', email: 'kim@example.test', me: '', schools: [] };
const plain = (value: any) => JSON.parse(JSON.stringify(value ?? null));
const at = (day: string, time: string) => new Date(`${day}T${time}:00`).getTime();

function dice(seed: number) { let s = seed; const next = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; }; return { next, n: (max: number) => Math.floor(next() * max), of: <T>(list: T[]): T => list[Math.floor(next() * list.length)], yes: (chance: number) => next() < chance }; }
const LOCS = R.LOCS.map((row: Tree) => row.id);
const FIRST = ['Avery', 'Blake', 'Casey', 'Drew', 'Emery', 'Finley', 'Gray', 'Harper', 'Indy', 'Jules', 'Kit', 'Logan'];

/** Everything the clock can hold, for five weeks around `now`. The special cases of the list are in it under invented names. */
function made(seed: number, now: number): Tree {
  const r = dice(seed);
  const today = R.dateKey(now);
  const from = R.addDays(R.monday(today), -14);
  const tree: Tree = { staff: {}, schedule: {}, schedulePublished: {}, timeoff: {}, pto: {}, entries: {}, trades: {}, holidays: {}, config: {}, pins: {} };
  FIRST.forEach((name, i) => {
    const one: Tree = { name: r.yes(0.6) ? name + ' ' + r.of(['Oak', 'Pine', 'B', 'Birch']) : name, loc: r.of(LOCS) };
    if (r.yes(0.5)) { one.fullTime = true; if (r.yes(0.8)) one.ptoDays = r.of([8, 10, '12', 7.5]); if (r.yes(0.6)) one.ptoAnchor = r.of(['05-12', '12-28', '02-29', '01-01', 'x']); if (r.yes(0.6)) { one.hireDate = r.of(['2026-05-12', '2026-05-11', '2025-12-30', '2020-01-02', '2027-01-04']); one.ptoFirstYearDays = r.of([5, 8, '6']); } }
    if (r.yes(0.2)) one.scheduleOnly = true;
    if (r.yes(0.2)) one.schedAll = true;
    if (r.yes(0.2)) one.schedLocs = [r.of(LOCS), r.of(LOCS)];
    if (r.yes(0.5)) one.email = name.toLowerCase() + '@example.test';
    tree.staff['tc_' + i] = one;
  });
  P.also.forEach((row: Tree) => { tree.staff[row.ids[0]] = { name: 'Morgan ' + row.loc, loc: 'waunakee' }; });
  tree.staff.tc_mail = { name: 'Nico Elm', loc: 'verona', email: P.also[0].emails[0].toUpperCase() };
  tree.staff.tc_word = { name: 'Olive', loc: 'verona', email: Object.keys(P.last).find(key => key.includes('@')) };
  tree.staff[P.off[0]] = { name: 'Bot One' };
  tree.staff.tc_bot = { name: 'Grok Bot' };
  tree.staff[P.hidden.ids[0]] = { name: 'Double Entry', loc: 'verona' };
  tree.staff.tc_bare = { name: P.hidden.bare[0] };
  const ids = Object.keys(tree.staff);
  for (const id of ids) for (let i = 0; i < 35; i += 1) {
    const day = R.addDays(from, i);
    if (r.yes(0.35)) for (let k = 0; k <= r.n(2); k += 1) put(tree, `schedule/${id}/${day}/s_${i}x${k}`, { start: r.of(['16:00', '9:05', '09:30', '20:15', '']), end: r.of(['19:00', '20:30', '02:00', '12:45']), loc: r.of(LOCS), ...(r.yes(0.4) ? { role: r.of(['Lead Instructor', 'Desk']) } : {}) });
    if (day <= today && r.yes(0.3)) {
      const inAt = at(day, r.of(['08:58', '15:47', '21:30', '00:20'])) + r.n(60) * 1000;
      const long = r.of([3, 4.25, 7.01, 9.5]) * 3600000;
      put(tree, `entries/${id}/${day}/e_${i}`, { inAt, inOk: r.of([true, true, false, null]), ...(r.yes(0.85) ? { outAt: inAt + long, outOk: r.of([true, false, null]), ...(r.yes(0.3) ? { manualOut: true } : {}) } : {}) });
      if (r.yes(0.2)) put(tree, `entries/${id}/${day}/e_${i}b`, { inAt: inAt + long + 1800000, outAt: inAt + long + 7200000 });
    }
  }
  for (let i = 0; i < 14; i += 1) {
    const start = R.addDays(from, r.n(33));
    const id = 'to_' + i;
    const type = r.of(['pto', 'unpaid']);
    const status = r.of(['pending', 'approved', 'denied', undefined]);
    const row: Tree = { empId: r.of(ids), start, end: R.addDays(start, r.of([0, 0, 1, 4, 9])), type, reqAt: now - i, reqVia: 'kiosk', ...(status ? { status } : {}), ...(r.yes(0.4) ? { note: 'A trip' } : {}) };
    row.days = R.daysIn(row.start, row.end);
    if (status === 'approved' && type === 'pto' && r.yes(0.8)) { row.ptoLogged = 'p_old' + i; put(tree, `pto/${row.empId}/p_old${i}`, { date: start, days: row.days, fromRequest: id }); }
    tree.timeoff[id] = row;
  }
  for (let i = 0; i < 10; i += 1) put(tree, `pto/${r.of(ids)}/p_x${i}`, { date: R.addDays(today, r.n(700) - 500), days: r.of([1, 0.5, 2]) });
  put(tree, 'holidays/' + R.addDays(today, 2), { name: 'Staff day' });
  put(tree, 'holidays/2026-12-31', { off: true });
  put(tree, 'config/waunakee', { lat: 43.19, lng: -89.45, radiusM: 150, label: 'WAU' });
  put(tree, 'config/verona', { lat: 42.99, lng: -89.53, label: 'VER' });
  // The week of `now` was posted, and then some shifts changed. The week after is not posted.
  const monday = R.monday(today);
  if (r.yes(0.8)) {
    tree.schedulePublished[monday] = { snap: R.snapshot(tree, monday), publishedAt: now - 3600000, label: 'x' };
    for (const id of ids) if (r.yes(0.2) && tree.schedule[id]?.[monday]) delete tree.schedule[id][monday];
  }
  return kept(tree);
}

const MOMENTS: [string, string][] = [['2026-12-29', '15:00'], ['2027-01-03', '23:30'], ['2027-03-14', '12:00'], ['2027-03-16', '09:00'], ['2026-11-01', '20:00'], ['2026-11-04', '01:15'], ['2028-02-29', '10:00']];
const CASES = MOMENTS.flatMap(([day, time], i) => [1, 2, 3].map(n => ({ day, now: at(day, time), seed: i * 10 + n })));

test('the same people, names, schools and hours in every week', () => {
  for (const { now, seed } of CASES) {
    const d = made(seed, now);
    const page = classic(d, now);
    assert.deepEqual(R.schedStaff(d).map((one: Tree) => [one.id, R.label(one)]), plain(page.run('tcSchedStaff().map(s => [s.id, tcStaffLabel(s)])')));
    assert.deepEqual(R.clockStaff(d).map((one: Tree) => one.id), plain(page.run('tcClockStaff().map(s => s.id)')));
    for (const off of [-1, 0, 1]) {
      page.run(`state.tcWeekOffset = ${off}`);
      const monday = R.addDays(R.monday(R.dateKey(now)), off * 7);
      const days = R.week(monday);
      assert.deepEqual(days, plain(page.run('tcSchedDays().map(d => tcDateKey(d))')));
      assert.deepEqual(kept(R.snapshot(d, monday)), kept(plain(page.run('tcWeekSnapshot()'))));
      assert.deepEqual(R.unposted(d, monday).sort(), plain(page.run('tcDiffAffected((tcPublishedRec(tcWeekKey()) || {}).snap || {}, tcWeekSnapshot())')).sort());
      for (const one of R.schedStaff(d)) {
        assert.equal(R.weekMins(d, one.id, days), page.run(`tcWeekMins('${one.id}', tcSchedDays())`));
        assert.equal(R.postedMins(d, one.id, days), page.run(`tcWeekMinsPosted('${one.id}', tcSchedDays())`));
        for (const day of days) {
          const theirs = plain(page.run(`tcDayOff('${one.id}', '${day}')`));
          const ours = R.offOn(d, one.id, day);
          assert.equal(ours && ours.kind + R.offWords(ours.items), theirs && theirs.kind + page.run(`tcOffKindLabel(tcDayOff('${one.id}', '${day}').items)`));
        }
      }
      for (const loc of ['all', ...LOCS]) {
        // The rows of both grids, from the page as classic draws it.
        page.run(`state.schedLoc = '${loc}'; state.tcTeamLoc = '${loc}'`);
        const grid = String(page.run('renderTcSchedule()'));
        const rows = (html: string) => [...new Set([...html.split('sc-mobile')[0].matchAll(/data-staff="([^"]+)"/g)].map(hit => hit[1]))];
        const locs = loc === 'all' ? null : [loc];
        assert.deepEqual(R.rows(d, days, locs).map((one: Tree) => one.id), rows(grid), loc + ' ' + monday);
        const board = String(page.run('renderTcTeamSchedule()'));
        if (R.postedWeek(d, monday)) assert.deepEqual(R.postedRows(d, days, locs).map((one: Tree) => one.id), rows(board), 'posted ' + loc);
      }
    }
  }
});

test('paid days, holidays, forgotten clock-outs, timesheets and payroll count the same', () => {
  for (const { now, seed } of CASES) {
    const d = made(seed, now);
    const page = classic(d, now);
    const today = R.dateKey(now);
    for (const one of R.staff(d)) {
      const ours = R.pto(d, one, today);
      assert.deepEqual([ours.start, ours.end, ours.allot, ours.used], plain(page.run(`(p => [tcDateKey(p.start), tcDateKey(p.end), p.allot, tcPtoUsedInPeriod('${one.id}', p.start, p.end)])(tcPtoPeriod((tcData().staff)['${one.id}']))`)), one.id);
    }
    assert.deepEqual(R.nextHolidays(d, today, 12).map((row: Tree) => [row.day, row.name]), plain(page.run('tcUpcomingHolidays(12).map(x => [x.dk, x.name])')));
    assert.deepEqual(R.missed(d, now).map((row: Tree) => [row.id, row.day, row.eid, row.inAt, row.name]), plain(page.run('tcMissedClockouts().map(m => [m.id, m.dk, m.eid, m.inAt, m.name])')));
    const monday = R.monday(today);
    for (const [from, to] of [[monday, R.addDays(monday, 6)], [R.addDays(monday, -14), R.addDays(monday, 6)], [today.slice(0, 8) + '01', today]]) {
      page.run(`state.payStart = '${from}'; state.payEnd = '${to}'`);
      assert.equal(R.csv(d, from, to), page.run('tcPayCsvString()'));
      assert.deepEqual(plain(R.pay(d, from, to).map((row: Tree) => [row.id, row.loc, row.mins, row.days.map((day: Tree) => [day.day, day.mins, day.punches])])), plain(page.run('tcPayData().map(r => [r.id, r.loc, r.totalMins, r.days.map(x => [x.dk, x.mins, x.punches.map(p => ({ in: p.in, out: p.out, mins: p.mins, open: p.open, away: p.flag, manual: p.manual }))])])')));
    }
  }
});

/** Runs one step in both, and compares the whole record. */
function both(d: Tree, now: number, ours: () => Tree, theirs: (page: ReturnType<typeof classic>) => void, login?: Tree) {
  const page = classic(d, now, login);
  theirs(page);
  const save = ours();
  assert.deepEqual(same(d, after(d, save)), same(d, page.tree));
  assert.notDeepEqual(kept(page.tree), kept(d), 'this step changed something');
  return page;
}

test('shifts: add, edit, duplicate, delete, move, copy last week, and post', () => {
  for (const { now, seed } of CASES.filter((_, i) => i % 3 === 0)) {
    const d = made(seed, now);
    const monday = R.monday(R.dateKey(now));
    const [id, other] = R.schedStaff(d).map((one: Tree) => one.id);
    const day = R.week(monday).find((one: string) => R.planned(d, id, one).length) || monday;
    if (!R.planned(d, id, day).length) put(d, `schedule/${id}/${day}/s_first`, { start: '16:00', end: '19:00', loc: 'verona', role: 'Desk' });
    const shift = R.planned(d, id, day)[0];
    const was = { id, day, sid: shift.sid };
    both(d, now, () => R.saveShift({ id, day, start: '15:30', end: '18:00', loc: 'eastmad', role: ' Helper ' }, null, now), page => page.run(`tcShiftOpen('${id}','${day}','','eastmad'); state.tcShiftEdit.start='15:30'; state.tcShiftEdit.end='18:00'; state.tcShiftEdit.role=' Helper '; tcShiftSave()`));
    both(d, now, () => R.saveShift({ id, day, start: '10:00', end: '11:00', loc: 'verona', role: '' }, was, now), page => page.run(`tcShiftOpen('${id}','${day}','${shift.sid}'); Object.assign(state.tcShiftEdit, { start: '10:00', end: '11:00', loc: 'verona', role: '' }); tcShiftSave()`));
    const full = { ...shift, start: R.padTime(shift.start) || '16:00', end: R.padTime(shift.end) || '19:00' };
    both(d, now, () => R.saveShift({ ...full, id, day }, null, now), page => page.run(`tcShiftOpen('${id}','${day}','${shift.sid}'); tcShiftDuplicate()`));
    both(d, now, () => R.dropShift(was), page => page.run(`tcShiftOpen('${id}','${day}','${shift.sid}'); tcShiftDelete()`));
    const to = R.addDays(day, 1);
    both(d, now, () => R.saveShift({ ...shift, id: other, day: to }, was, now), page => page.run(`_tcDrag = { staffId: '${id}', dk: '${day}', sid: '${shift.sid}' }; tcDrop({ preventDefault() {}, currentTarget: { style: {} } }, '${other}', '${to}')`));
    for (const loc of ['all', 'verona']) {
      const locs = loc === 'all' ? null : [loc];
      const copy = R.copyWeek(d, ADMIN, monday, locs, now);
      const page = both(d, now, () => copy.save, one => one.run(`state.schedLoc = '${loc}'; tcCopyLastWeek()`));
      assert.match(page.box.asked[0], new RegExp(`Copy ${copy.many} shift`));
      if (copy.there) assert.match(page.box.asked[0], new RegExp(`already has ${copy.there} shift`));
    }
    for (const tell of ['all', 'affected', 'none']) {
      const post = R.post(d, monday, tell, ' Camp week ', now);
      const page = classic(d, now);
      page.run(`tcPublishOpen(); state.tcPublish.note = ' Camp week '; tcPublishConfirm('${tell}')`);
      assert.deepEqual(kept(after(d, post.save)), kept(page.tree), tell);
      assert.equal(!!post.slack, tell !== 'none');
      assert.equal(R.unposted(after(d, post.save), monday).length, 0, 'nothing waits after posting');
    }
  }
});

test('a school lead can change what classic lets them change, and nothing else', () => {
  const now = at('2026-12-29', '15:00');
  const d = made(5, now);
  const me = 'tc_2';
  d.staff[me].email = 'kim@example.test';
  const sets: Tree[] = [{}, { locs: ['goninjaW', 'verona'] }, { locs: ['eastmad'], self: true }, { self: true }];
  for (const [role, login] of [['admin', { isAdmin: true, dashRole: 'admin' }], ['ops', { dashRole: 'ops' }], ['lead', { dashRole: 'lead', schools: ['waunakee'] }], ['frontdesk', { dashRole: 'frontdesk', schools: ['waunakee'] }]] as [string, Tree][]) for (const set of sets) {
    d.schedulers = Object.keys(set).length ? { 'kim@example,test': set } : {};
    const page = classic(d, now, login);
    const who = { role, email: 'Kim@example.test', me, schools: login.schools || [] };
    for (const id of [me, 'tc_3']) for (const loc of [...LOCS, '']) {
      assert.equal(R.canEdit(d, who, loc, id), !!page.run(`tcCanEditShift('${loc}', '${id}')`), [role, JSON.stringify(set), id, loc].join(' '));
      assert.equal(R.canAdd(d, who, id, loc), !!page.run(`tcCanAddShift('${id}', '${loc}')`), 'add ' + [role, JSON.stringify(set), id, loc].join(' '));
    }
    assert.equal(R.may(who, 'edit'), page.run(`dashCan('shiftEdit')`));
    assert.equal(R.may(who, 'decide'), page.run(`dashCan('timeoffDecide')`));
    assert.equal(R.may(who, 'hours'), page.run(`dashCan('payroll')`));
    if (role === 'lead') {
      const monday = R.monday(R.dateKey(now));
      page.run('tcCopyLastWeek()');
      assert.deepEqual(same(d, after(d, R.copyWeek(d, who, monday, null, now).save)), same(d, page.tree));
    }
  }
});

test('a lead with no schools on either login changes their own shifts only', () => {
  const now = at('2026-12-29', '15:00');
  const d = made(5, now);
  const me = 'tc_2';
  d.staff[me].email = 'kim@example.test';
  const page = classic(d, now, { dashRole: 'lead', schools: [] });
  const who = { role: 'lead', email: 'kim@example.test', me, schools: R.schoolsOf({ dashRole: 'lead' }, []) };
  assert.deepEqual(who.schools, []);
  for (const loc of LOCS) for (const id of [me, 'tc_3']) assert.equal(R.canEdit(d, who, loc, id), !!page.run(`tcCanEditShift('${loc}', '${id}')`), loc + id);
  assert.equal(R.canEdit(d, who, 'verona', 'tc_3'), false);
  assert.deepEqual(R.schoolsOf({}, null), LOCS, 'null is what the server says for every school');
  assert.deepEqual(R.schoolsOf({ schools: { verona: true } }, []), ['verona']);
});

test('copy last week counts the shifts that land on approved time off, and can leave them out', () => {
  const now = at('2027-01-13', '12:00');
  const shift = { start: '16:00', end: '19:00', loc: 'verona' };
  const d: Tree = { staff: { tc_a: { name: 'Avery Oak' }, tc_b: { name: 'Blake Pine' } }, schedule: { tc_a: { '2027-01-04': { s_1: shift }, '2027-01-08': { s_2: shift } }, tc_b: { '2027-01-08': { s_3: shift } } },
    timeoff: { to_1: { empId: 'tc_a', start: '2027-01-14', end: '2027-01-15', type: 'unpaid', status: 'approved' }, to_2: { empId: 'tc_b', start: '2027-01-15', end: '2027-01-15', type: 'unpaid', status: 'pending' } } };
  const all = R.copyWeek(d, ADMIN, '2027-01-11', null, now);
  assert.deepEqual([all.many, all.off], [3, [{ id: 'tc_a', day: '2027-01-15' }]]);
  const some = after(d, R.copyWeek(d, ADMIN, '2027-01-11', null, now, true).save);
  assert.deepEqual([R.planned(some, 'tc_a', '2027-01-11').length, R.planned(some, 'tc_a', '2027-01-15').length, R.planned(some, 'tc_b', '2027-01-15').length], [1, 0, 1]);
});

test('the role: the CRM and the classic record together, and the lower one counts', () => {
  const role = (rec: Tree | null, crm: string, guessed = false) => R.roleOf(rec, crm, guessed);
  assert.equal(role(null, 'owner'), 'admin');
  assert.equal(role({ dashRole: 'ops' }, 'coach'), 'frontdesk', 'an instructor has ops in the classic record and still only reads');
  assert.equal(role({ role: 'admin' }, 'front_desk'), 'frontdesk');
  assert.equal(role({ dashRole: 'ops' }, 'school_lead'), 'ops');
  assert.equal(role({ dashRole: 'lead' }, 'school_lead'), 'lead');
  assert.equal(role({ dashRole: 'lead' }, 'ops'), 'lead');
  assert.equal(role({ dashRole: 'frontdesk' }, 'school_lead'), 'frontdesk');
  assert.equal(role({ dashRole: 'admin' }, 'school_lead'), 'lead');
  assert.equal(role(null, 'ops'), 'ops');
  assert.equal(role(null, 'school_lead'), 'lead');
  assert.equal(role(null, 'school_lead', true), 'frontdesk', 'a role the server guessed is not enough');
  assert.equal(role(null, ''), 'frontdesk');
});

test('time off: ask, write down, approve, deny again, and paid days are logged as in classic', () => {
  const now = at('2026-12-29', '15:00');
  const d = made(7, now);
  for (const [i, id] of R.schedStaff(d).map((one: Tree) => one.id).entries()) {
    const type = i % 2 ? 'pto' : 'unpaid';
    const ask = { empId: id, start: '2027-01-30', end: i % 3 ? '2027-02-02' : '2027-01-30', type, note: i % 2 ? ' Family ' : '' };
    both(d, now, () => R.askOff(d, ask, 'kiosk', now), page => page.run(`tcTimeoffReqOpen('${id}', 'kiosk'); Object.assign(state.tcTimeoffReq, ${JSON.stringify(ask)}); tcTimeoffReqSubmit()`));
    both(d, now, () => R.giveOff(d, ask, now), page => page.run(`tcShiftOpen('${id}', '2027-01-30', ''); Object.assign(state.tcShiftEdit, { mode: 'timeoff', offStart: '${ask.start}', offEnd: '${ask.end}', offType: '${type}', offNote: '${ask.note}' }); tcShiftSave()`));
  }
  let logged = 0;
  for (const row of R.timeOff(d)) for (const status of ['approved', 'denied']) {
    both(d, now, () => R.decideOff(row, status, now), page => page.run(`tcTimeoffDecision('${row.id}', '${status}')`));
    const then = after(d, R.decideOff(row, status, now));
    const again = R.timeOff(then).find((one: Tree) => one.id === row.id);
    if (again.ptoLogged) { logged += 1; assert.equal(then.pto[row.empId][again.ptoLogged].fromRequest, row.id); assert.deepEqual(R.decideOff(again, 'approved', now), { [`timeoff/${row.id}/status`]: 'approved', [`timeoff/${row.id}/decidedAt`]: now }, 'approving twice counts the days once'); }
    // Not as in classic: taking an approved paid request away gives its days back.
    const gone = after(then, R.dropOff(again));
    assert.equal(gone.timeoff[row.id], undefined);
    assert.ok(!again.ptoLogged || !gone.pto?.[row.empId]?.[again.ptoLogged]);
  }
  assert.ok(logged > 2);
  // Two managers, each with the page as it was before the other one answered.
  const row = { id: 'to_z', empId: 'tc_1', start: '2027-02-01', end: '2027-02-04', days: 4, type: 'pto', status: 'pending', reqAt: now };
  const base: Tree = { ...d, pto: {}, timeoff: { to_z: row } };
  const paid = (tree: Tree) => R.ptoRows(tree, 'tc_1').map((one: Tree) => one.days);
  const crm = (tree: Tree, way: string) => after(tree, R.decideOff(row, way, now + 9));
  const old = (tree: Tree, way: string) => { const page = classic(base, now + 5); page.box.tree.timeclock = kept(tree); page.run(`state.timeclock = ${JSON.stringify(base)}; tcTimeoffDecision('to_z', '${way}')`); return page.tree; };
  for (const [one, two] of [[crm, crm], [crm, old], [old, crm], [old, old]]) {
    const twice = two(one(base, 'approved'), 'approved');
    assert.deepEqual(paid(twice), [4], 'two times yes takes the days once');
    assert.ok(twice.pto.tc_1[twice.timeoff.to_z.ptoLogged]);
    const no = two(one(base, 'approved'), 'denied');
    assert.deepEqual([no.timeoff.to_z.status, no.timeoff.to_z.ptoLogged ?? null, paid(no)], ['denied', null, []], 'a later no gives them back');
    assert.deepEqual(paid(two(one(base, 'denied'), 'approved')), [4]);
  }
  // Somebody takes their request back while a manager approves it.
  assert.deepEqual(paid(after(crm(base, 'approved'), R.dropOff(row))), []);
  assert.match(R.askWrong({ empId: 'x', start: '2027-02-02', end: '2027-02-01' }), /before/);
  assert.match(R.askWrong({ empId: 'x', start: '2027-02-31', end: '2027-03-01' }), /first and a last/);
});

test('covering a shift: offer, take it, approve or look for somebody else', async () => {
  const now = at('2026-12-29', '15:00');
  const d = made(11, now);
  d.pins = { tc_0: await R.pinHash('1234'), tc_1: await R.pinHash('1234') };
  const day = '2026-12-30';
  put(d, `schedule/tc_0/${day}`, { s_a: { start: '16:00', end: '19:00', loc: 'verona' } });
  put(d, 'schedulePublished/2026-12-28', { snap: R.snapshot(d, '2026-12-28'), publishedAt: now });
  const shift = R.offerable(d, 'tc_0', day)[0];
  const page = classic(d, now);
  Object.assign(page.box, { pin: '1234', answers: [' Dentist '] });
  await page.run(`tcOfferShift('tc_0', '${day}', 's_a')`);
  const offered = after(d, R.offer('tc_0', day, shift, ' Dentist ', now));
  assert.deepEqual(same(d, offered), same(d, page.tree));
  assert.equal(R.offerable(offered, 'tc_0', day).length, 0, 'not offered twice');
  const trade = R.trades(offered)[0];
  const second = classic(offered, now + 5);
  second.box.pin = '1234';
  await second.run(`tcClaimShift('${trade.id}', 'tc_1')`);
  const covered = after(offered, R.cover(trade.id, 'tc_1', now + 5));
  assert.deepEqual(kept(covered), kept(second.tree));
  const row = R.trades(covered)[0];
  both(covered, now + 9, () => R.decideTrade(covered, row, 'approved', now + 9), one => one.run(`tcTradeDecision('${trade.id}', 'approved')`));
  both(covered, now + 9, () => R.decideTrade(covered, row, 'open', now + 9), one => one.run(`tcTradeDecision('${trade.id}', 'open')`));
  // Not as in classic: the role goes along, and a shift that is gone is not made again.
  put(covered, `schedule/tc_0/${day}/s_a/role`, 'Desk');
  const moved = after(covered, R.decideTrade(covered, row, 'approved', now));
  assert.equal(R.planned(moved, 'tc_1', day).find((one: Tree) => one.start === '16:00' && one.loc === 'verona').role, 'Desk');
  // Not as in classic: a shift that was changed after the offer goes as it is now, and the page can say that it changed.
  assert.equal(R.tradeShift(covered, row).moved, false);
  const later = after(covered, { [`schedule/tc_0/${day}/s_a/start`]: '12:00', [`schedule/tc_0/${day}/s_a/loc`]: 'eastmad' });
  assert.equal(R.tradeShift(later, row).moved, true);
  assert.deepEqual(R.planned(after(later, R.decideTrade(later, row, 'approved', now)), 'tc_1', day).filter((one: Tree) => one.role === 'Desk' && one.end === '19:00').map((one: Tree) => [one.start, one.loc]), [['12:00', 'eastmad']]);
  put(covered, `schedule/tc_0/${day}`, null);
  assert.equal(R.decideTrade(covered, row, 'approved', now), null);
  // A shift that is planned and not posted cannot be given away.
  put(d, `schedule/tc_0/${day}/s_b`, { start: '09:00', end: '10:00', loc: 'verona' });
  assert.deepEqual(R.offerable(d, 'tc_0', day).map((one: Tree) => one.sid), ['s_a']);
});

test('the clock: in, out, far away, no place, and a forgotten clock-out', async () => {
  const evening = at('2026-12-29', '21:55');
  const base = kept({ ...made(13, evening), entries: null });
  base.staff.tc_0 = { name: 'Avery Oak', loc: 'waunakee' };
  base.pins = { tc_0: await R.pinHash('1234') };
  const places = [{ lat: 43.1901, lng: -89.4501, acc: 12.4 }, { lat: 43.1935, lng: -89.4501, acc: 300 }, { lat: 43.1935, lng: -89.4501, acc: 10 }, { lat: 43.6, lng: -89.4, acc: 5 }, { error: 'denied' }, { error: 'unavailable' }];
  const punch = async (d: Tree, now: number, pos: Tree, way: string, answers: string[] = []) => {
    const page = classic(d, now);
    page.clock(true);
    Object.assign(page.box, { pin: '1234', pos, answers });
    await page.run(`tcPunch('tc_0', '${way}')`);
    return page.tree;
  };
  for (const pos of places) {
    const ours = R.clockIn(base, 'tc_0', pos, evening);
    const theirs = await punch(base, evening, pos, 'in');
    assert.deepEqual(kept(after(base, ours.save || {})), kept(theirs), JSON.stringify(pos));
    const inside = after(base, R.clockIn(base, 'tc_0', places[0], evening).save);
    const open = R.openPunch(inside, 'tc_0');
    assert.equal(R.clockIn(inside, 'tc_0', places[0], evening).stop, 'already');
    const later = evening + 90 * 60000; // the same evening
    assert.equal(R.forgotten(open, later), false);
    assert.deepEqual(kept(after(inside, R.clockOut(inside, 'tc_0', open, pos, later).save)), kept(await punch(inside, later, pos, 'out')));
  }
  const without = kept({ ...base, config: null });
  assert.deepEqual(kept(after(without, R.clockIn(without, 'tc_0', { error: 'denied' }, evening).save)), kept(await punch(without, evening, { error: 'denied' }, 'in')), 'no places set yet: anybody can clock in');
  // Forgotten: the next morning, typed by the person, and by a manager.
  const inside = after(base, R.clockIn(base, 'tc_0', places[0], evening).save);
  const open = R.openPunch(inside, 'tc_0');
  const morning = at('2026-12-30', '09:00');
  assert.equal(R.forgotten(open, morning), true);
  for (const time of ['23:10', '0:45']) {
    const end = R.endAt(open.day, open.row.inAt, time);
    assert.deepEqual(kept(after(inside, R.fillOut('tc_0', open.day, open.eid, end, 'self', morning))), kept(await punch(inside, morning, places[0], 'out', [time])));
    const page = classic(inside, morning);
    page.box.answers = [time];
    page.run(`tcFixMissedOut('tc_0', '${open.day}', '${open.eid}')`);
    assert.deepEqual(kept(after(inside, R.fillOut('tc_0', open.day, open.eid, end, 'manager', morning))), kept(page.tree));
  }
});

test('a time card: a typed time, a new line, one taken away, over midnight, and lines nobody touched', () => {
  const now = at('2027-03-15', '09:00');
  const day = '2027-03-13';
  const d: Tree = { staff: { tc_0: { name: 'Avery Oak', loc: 'waunakee' } }, entries: { tc_0: { [day]: { e_1: { inAt: at(day, '15:47') + 31000, outAt: at(day, '19:02') + 12000, inOk: true, outOk: false }, e_2: { inAt: at(day, '21:00') } } } } };
  const card = R.card(d, 'tc_0', day);
  const ours = [{ ...card[0], in: '15:45', out: '19:05' }, { ...card[1], out: '23:30' }, { in: '08:00', out: '09:15' }, { in: '10:00', out: '' }];
  both(d, now, () => R.saveCard(d, 'tc_0', day, ours, now).save, page => page.run(`tcCardOpen('tc_0', '${day}'); Object.assign(state.tcCardEdit.rows[0], { in: '15:45', out: '19:05' }); state.tcCardEdit.rows[1].out = '23:30'; tcCardAddRow(); tcCardAddRow(); state.tcCardEdit.newRows[0] = { in: '08:00', out: '09:15' }; state.tcCardEdit.newRows[1] = { in: '10:00', out: '' }; tcCardSave()`));
  both(d, now, () => R.saveCard(d, 'tc_0', day, [{ ...card[0], gone: true }, card[1]], now).save, page => page.run(`tcCardOpen('tc_0', '${day}'); tcCardDeleteRow(0)`));
  // Not as in classic: opening and saving a card changes nothing, and a new start keeps the end as it was punched.
  assert.deepEqual(R.saveCard(d, 'tc_0', day, card, now).save, {});
  const start = after(d, R.saveCard(d, 'tc_0', day, [{ ...card[0], in: '15:30' }, card[1]], now).save).entries.tc_0[day].e_1;
  assert.equal(start.outAt, d.entries.tc_0[day].e_1.outAt);
  assert.equal(start.manualOut, undefined);
  // In and Out are both possible in classic and here: another start can move the end to another day.
  const HOUR = 3600000;
  const cases: [string, string, string, Tree, number | null][] = [
    ['20:00', '17:00', '+1', { in: '09:00' }, 8], ['20:00', '02:00', '+1', { in: '01:00' }, 1], ['20:00', '15:00', '+1', { in: '08:00' }, 7], ['20:00', '02:00', '+1', { in: '19:00' }, 7],
    ['09:00', '17:00', '', { in: '18:00' }, null], ['09:00', '17:00', '', { in: '22:00', out: '06:00' }, 8], ['09:00', '17:00', '', { out: '08:00' }, null], ['06:00', '17:00', '', { out: '22:00' }, 16],
  ];
  for (const [from, to, next, typed, want] of cases) {
    const start = '2027-02-10';
    const e: Tree = { inAt: at(start, from) + 31000, outAt: at(next ? R.addDays(start, 1) : start, to) + 12000, inOk: true, outOk: true };
    const old: Tree = { staff: d.staff, entries: { tc_0: { [start]: { e_1: e } } } };
    const typedCard = [{ ...R.card(old, 'tc_0', start)[0], ...typed }];
    const got = R.saveCard(old, 'tc_0', start, typedCard, now);
    const page = classic(old, now);
    page.run(`tcCardOpen('tc_0', '${start}'); Object.assign(state.tcCardEdit.rows[0], ${JSON.stringify(typed)}); tcCardSave()`);
    const theirs = R.dayHours(page.tree, 'tc_0', start).mins / 60;
    const name = `${from} to ${to}, ${JSON.stringify(typed)}`;
    if (want === null) { assert.ok(theirs > 16, name); assert.match(got.wrong, /would be 2\dh\. Look at both times/, name); continue; }
    assert.ok(Math.abs(theirs - want) < 0.001, name);
    const mine = after(old, got.save);
    // Classic drops the seconds. Here the start or the end keeps them when it is the same minute as before.
    assert.ok(Math.abs(R.dayHours(mine, 'tc_0', start).mins / 60 - theirs) < 0.02, name);
    const row = mine.entries.tc_0[start].e_1;
    const moved = row.outAt !== e.outAt;
    assert.equal(moved, page.tree.entries.tc_0[start].e_1.outAt !== Math.floor(e.outAt / 60000) * 60000, name);
    assert.deepEqual([row.manualOut, row.manualBy], moved ? [true, 'manager'] : [undefined, undefined], name + ': a moved end has the star');
    assert.ok(row.outAt > row.inAt && row.outAt - row.inAt <= 16 * HOUR);
  }
  assert.match(R.saveCard(d, 'tc_0', day, [{ in: '09:00', out: '09:00' }], now).wrong, /same as the time in/);
  // The night the clocks go forward: 9 PM to 3:30 AM is five and a half hours.
  const night = after(d, R.saveCard(d, 'tc_0', day, [card[0], { ...card[1], out: '03:30' }], now).save);
  assert.equal(R.punches(night, 'tc_0', day)[1].outAt - R.punches(night, 'tc_0', day)[1].inAt, 5.5 * 3600000);
  assert.match(R.saveCard(d, 'tc_0', day, [{ in: '', out: '10:00' }], now).wrong, /time in/);
});

test('hours over the days the clocks change, in any time zone', () => {
  const d: Tree = { staff: { tc_0: { name: 'Avery Oak', loc: 'waunakee' } }, entries: { tc_0: { '2027-03-13': { e_1: { inAt: R.msAt('2027-03-13', '22:00'), outAt: R.msAt('2027-03-14', '06:00') } }, '2027-11-06': { e_1: { inAt: R.msAt('2027-11-06', '22:00'), outAt: R.msAt('2027-11-07', '06:00') } } } } };
  assert.equal(R.pay(d, '2027-03-08', '2027-03-14')[0].mins / 60, 7);
  assert.equal(R.pay(d, '2027-11-01', '2027-11-07')[0].mins / 60, 9);
  const zone = process.env.TZ;
  try {
    for (const tz of ['America/New_York', 'Asia/Seoul', 'UTC']) {
      process.env.TZ = tz;
      assert.equal(R.dateKey(R.msAt('2027-03-14', '23:59')), '2027-03-14');
      assert.equal(R.timeOf(R.msAt('2027-07-01', '16:05')), '4:05 PM');
      assert.equal(R.hm(R.msAt('2027-11-07', '01:30')), '01:30');
    }
  } finally { process.env.TZ = zone; }
});

test('somebody taken off the clock still has their hours in the file', () => {
  const now = at('2026-12-29', '15:00');
  const d: Tree = { staff: {}, entries: { tc_gone: { '2026-12-28': { e_1: { inAt: now - 90000000, outAt: now - 82800000 } } } } };
  const row = R.pay(d, '2026-12-28', '2027-01-03')[0];
  assert.equal(row.mins, 120);
  assert.match(R.csv(d, '2026-12-28', '2027-01-03'), /Not on the clock any more \(tc_gone\)/);
});

test('classic without the list of people: the schedule and what is posted are the same', () => {
  const now = at('2027-01-13', '12:00');
  const day = '2027-01-12';
  const shift = { s_1: { start: '16:00', end: '19:00', loc: 'eastmad' } };
  const tree: Tree = { staff: { tc_tarik: { name: 'Sam Reed', loc: 'waunakee' }, tc_mvvjbiq88fhd: { name: 'Lee' }, tc_z: { name: 'Zoe Oak', loc: 'eastmad' } }, schedule: { tc_mvvjbiq88fhd: { [day]: shift }, tc_z: { [day]: shift } } };
  const [with_, without] = [true, false].map(list => plain(classic(tree, now, undefined, list).run(`[tcWeekSnapshot(), tcSchedStaff().map(s => s.id), tcSchedStaff().filter(s => tcSchedulableAt(s, 'eastmad')).map(s => s.id)]`)));
  assert.deepEqual(without, with_);
  assert.deepEqual(Object.keys(without[0]), ['tc_z']);
});

test('two punches at the same time are marked, in the week, in payroll and on the card', () => {
  const day = '2027-01-13';
  const punch = (from: string, to: string | null, on = day): Tree => ({ inAt: at(on, from), ...(to ? { outAt: at(on, to) } : {}), inOk: true });
  const d = (rows: Tree, before: Tree = {}): Tree => ({ staff: { tc_0: { name: 'Avery Oak', loc: 'waunakee' } }, entries: { tc_0: { '2027-01-12': before, [day]: rows } } });
  const both = d({ e_1: punch('17:20', '20:20'), e_2: punch('17:25', '20:21') });
  assert.deepEqual(R.twice(both, 'tc_0', day), ['e_1', 'e_2']);
  assert.equal(R.dayHours(both, 'tc_0', day).twice, true);
  assert.equal(R.pay(both, day, day)[0].twice, 2);
  assert.deepEqual(R.card(both, 'tc_0', day).map((row: Tree) => row.twice), [true, true]);
  assert.equal(R.twice(d({ e_1: punch('17:20', null), e_2: punch('17:25', '20:21') }), 'tc_0', day).length, 2, 'one has no end yet');
  assert.equal(R.twice(d({ e_1: punch('09:00', '12:00'), e_2: punch('12:00', '15:00'), e_3: punch('16:00', null) }), 'tc_0', day).length, 0, 'one after the other');
  assert.equal(R.twice(d({ e_1: punch('09:00', null) }, { e_0: punch('16:00', null, '2027-01-12') }), 'tc_0', day).length, 0, 'forgotten the day before');
  assert.equal(R.twice(d({ e_1: punch('00:30', '02:00') }, { e_0: { inAt: at('2027-01-12', '22:00'), outAt: at(day, '01:00') } }), 'tc_0', day).length, 1, 'over midnight');
});

test('whose clock record a login has', () => {
  const d = { staff: { a: { name: 'Avery Oak', email: 'avery@example.test' }, b: { name: 'Blake Pine' }, c: { name: 'Casey' }, d: { name: 'Drew Elm' }, e: { name: 'Drew Elm' } } };
  assert.equal(R.mine(d, 'Avery@Example.test', ''), 'a');
  assert.equal(R.mine(d, 'blake@example.test', 'Blake Pine'), 'b');
  assert.equal(R.mine(d, 'x@example.test', 'Avery Oak'), '', 'that record has another email');
  assert.equal(R.mine(d, 'x@example.test', 'Casey'), '', 'a first name is not enough');
  assert.equal(R.mine(d, 'x@example.test', 'Drew Elm'), '', 'two people have it');
});

test('copies and saves never hold a value Firebase refuses, and special cases come from the one list', () => {
  const page = classic({ staff: {} }, Date.now());
  assert.deepEqual(plain(page.run('TC_PEOPLE')), plain(P));
  // If the file does not load, classic hides and lists the same people. Only the last names are missing.
  const without = classic({ staff: {} }, Date.now(), undefined, false);
  assert.deepEqual(plain(without.run('TC_PEOPLE')), { ...plain(P), full: {}, last: {} });
  assert.ok(!/@/.test(String(Object.values(R).map(String))), 'no email in the rules');
});
