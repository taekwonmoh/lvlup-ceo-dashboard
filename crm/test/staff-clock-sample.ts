/** One made-up staff clock, for the browser test and the pictures. Everybody and everything in it is invented.
 * The days count from `today`, so it looks the same on every day. */
import '../ui/clock-people.js';
import '../ui/clock-rules.js';

const R = (globalThis as any).CrmClockRules;
type Tree = Record<string, any>;

export const ME = 'tc_kim';
/** PIN 1234 for everybody. */
export async function sampleClock(now: number): Promise<Tree> {
  const today = R.dateKey(now);
  const monday = R.monday(today);
  const on = (n: number) => R.addDays(monday, n);
  const tree: Tree = {
    staff: {
      tc_kim: { name: 'Kim Sample', loc: 'waunakee', email: 'kim@example.test', fullTime: true, ptoDays: 10, hireDate: '2024-08-12', schedAll: true },
      tc_avery: { name: 'Avery Oak', loc: 'waunakee', email: 'avery@example.test', fullTime: true, ptoDays: 10, ptoAnchor: '08-01', schedLocs: ['waunakee', 'deforest'] },
      tc_blake: { name: 'Blake Pine', loc: 'verona', schedLocs: ['verona'] },
      tc_casey: { name: 'Casey Birch', loc: 'eastmad', schedLocs: ['eastmad', 'waunakee'] },
      tc_drew: { name: 'Drew Elm', loc: 'goninjaW', fullTime: true, ptoDays: 8, schedLocs: ['goninjaW', 'goninjaV'] },
      tc_emery: { name: 'Emery Ash', loc: 'goninjaV', schedLocs: ['goninjaV'] },
      tc_finley: { name: 'Finley Rowan', loc: 'deforest', schedLocs: ['deforest'] },
      tc_gray: { name: 'Gray Cedar', loc: 'waunakee', schedLocs: ['waunakee'] },
    },
    pins: {}, config: { waunakee: { lat: 40.0001, lng: -75.0001, radiusM: 150, label: 'WAU' } }, schedule: {}, schedulePublished: {}, timeoff: {}, pto: {}, entries: {}, trades: {}, holidays: {}, schedulers: {}, notices: {},
  };
  const pin = await R.pinHash('1234');
  for (const id of Object.keys(tree.staff)) tree.pins[id] = pin;
  let n = 0;
  const shift = (id: string, day: string, start: string, end: string, loc: string, role?: string) => { ((tree.schedule[id] ??= {})[day] ??= {})['s_' + (n += 1)] = { start, end, loc, ...(role ? { role } : {}) }; };
  for (const w of [-7, 0]) {
    for (const d of [0, 1, 2, 3]) {
      shift('tc_kim', on(w + d), '15:30', '20:00', 'waunakee', 'Lead instructor');
      shift('tc_gray', on(w + d), '16:00', '19:30', 'waunakee', 'Front desk');
      shift('tc_blake', on(w + d), '16:00', '20:15', 'verona');
    }
    for (const d of [0, 2, 4]) { shift('tc_avery', on(w + d), '15:30', '20:00', d === 4 ? 'deforest' : 'waunakee', 'Instructor'); shift('tc_casey', on(w + d), '16:00', '20:00', 'eastmad'); shift('tc_finley', on(w + d), '16:15', '19:00', 'deforest', 'Front desk'); }
    for (const d of [1, 3, 5]) { shift('tc_drew', on(w + d), '09:00', '17:00', 'goninjaW'); shift('tc_emery', on(w + d), '16:00', '20:30', 'goninjaV', 'Party host'); }
    shift('tc_kim', on(w + 5), '08:30', '13:00', 'eastmad');
  }
  tree.schedulePublished[on(-7)] = { snap: R.snapshot(tree, on(-7)), publishedAt: now - 8 * 86400000, label: R.weekLabel(on(-7)) };
  tree.schedulePublished[monday] = { snap: R.snapshot(tree, monday), publishedAt: now - 2 * 86400000, label: R.weekLabel(monday) };
  // Changed after posting.
  shift('tc_casey', on(5), '09:00', '12:00', 'waunakee', 'Front desk');
  shift('tc_gray', on(4), '16:00', '19:30', 'waunakee', 'Front desk');
  const off = (id: string, empId: string, start: string, end: string, type: string, status: string, note?: string) => { tree.timeoff[id] = { empId, start, end, days: R.daysIn(start, end), type, status, reqAt: now - 90000000, reqVia: 'dash', ...(note ? { note } : {}), ...(status === 'approved' ? { decidedAt: now - 80000000 } : {}) }; };
  off('to_a', 'tc_avery', on(3), on(4), 'pto', 'approved', 'Family visit');
  tree.timeoff.to_a.ptoLogged = 'p_a';
  tree.pto.tc_avery = { p_a: { date: on(3), days: 2, note: 'Approved time off (' + on(3) + '→' + on(4) + ')', enteredAt: now - 80000000, fromRequest: 'to_a' } };
  tree.pto.tc_kim = { p_k: { date: on(-20), days: 1.5, note: 'Dentist', enteredAt: now - 90000000 } };
  off('to_b', 'tc_blake', on(3), on(3), 'unpaid', 'pending', 'Moving day');
  off('to_c', 'tc_drew', on(9), on(12), 'pto', 'pending');
  off('to_d', 'tc_kim', on(15), on(16), 'pto', 'pending', 'Wedding');
  off('to_e', 'tc_kim', on(-30), on(-30), 'unpaid', 'denied');
  const sid = (id: string, day: string) => Object.keys(tree.schedule[id][day])[0];
  tree.trades.tr_a = { empId: 'tc_gray', dateKey: on(2), sid: sid('tc_gray', on(2)), start: '16:00', end: '19:30', loc: 'waunakee', reason: 'Class at school', status: 'covered', coverBy: 'tc_casey', offeredAt: now - 5000000, coveredAt: now - 4000000 };
  tree.trades.tr_b = { empId: 'tc_emery', dateKey: on(5), sid: sid('tc_emery', on(5)), start: '16:00', end: '20:30', loc: 'goninjaV', status: 'open', offeredAt: now - 3000000 };
  tree.notices.scheduleUpdated = { weekKey: monday, label: R.weekLabel(monday), ts: now - 2 * 86400000, mode: 'all', affected: [], note: 'Camp on Friday, so look at the start times.' };
  // Punches: last week, and this week up to now. One clock-out is forgotten.
  const punch = (id: string, day: string, from: string, to: string | null, more: Tree = {}) => { const inAt = R.msAt(day, from); if (inAt > now) return; const outAt = to && R.msAt(day, to) <= now ? R.msAt(day, to) : null; ((tree.entries[id] ??= {})[day] ??= {})['e_' + (n += 1)] = { inAt, inOk: true, inLoc: 'waunakee', inDist: 20, ...(outAt ? { outAt, outOk: true } : {}), ...more }; };
  for (let d = -7; d <= 6; d += 1) if (on(d) < today) {
    if (d % 7 !== 6) punch('tc_kim', on(d), '15:24', '20:06');
    if ([0, 1, 2, 3].includes((d + 7) % 7)) { punch('tc_gray', on(d), '15:55', '19:34'); punch('tc_blake', on(d), '16:02', '20:15'); }
    if ([1, 3, 5].includes((d + 7) % 7)) punch('tc_drew', on(d), '08:52', '17:05');
  }
  punch('tc_kim', today, '15:24', null);
  punch('tc_gray', today, '15:58', null);
  punch('tc_casey', on(-3), '15:58', '20:01', { manualOut: true, manualBy: 'manager', edited: true });
  punch('tc_finley', R.addDays(today, -1), '16:10', null);
  return tree;
}
