/** An invented Go Ninja week that answers in the shapes of the agreement and remembers what was saved.
 *  Every name, phone and email here is made up. */
import { full, ok, TODAY } from './live-desk-fixtures.ts';
import type { Reply } from './live-desk-harness.ts';

type Row = Record<string, any>;
export { TODAY };
export const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
export const ahead = (n: number) => new Date(Date.parse(TODAY + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
export const no = (status: number, code: string, message: string, more: Row = {}): Reply => ({ status, body: { error: { code, message }, ...more } });
export const SIDES = { list: ['both', 'lvlup', 'goninja'], start: 'both', goninja: ['goninjaW', 'goninjaV'], lvlup: ['waunakee', 'verona', 'eastmad', 'deforest'], afterSchool: ['goninjaW'], camps: ['goninjaW', 'goninjaV'] };

const plural = (n: number) => (n === 1 ? '1 kid is' : n + ' kids are') + ' signed up. Nobody is removed. Sign-up is closed.';

export function kid(n: number, first: string, last: string, more: Row = {}): Row {
  return {
    kidId: id(1000 + n), memberId: id(2000 + n), version: 'v1', first, last, age: 7, birthDate: '2019-05-02', allergies: [], noAllergiesOn: null,
    parents: [{ name: 'Robin ' + last, phone: '(555) 010-01' + String(n).padStart(2, '0'), email: 'robin@example.test' }], pickup: [], mayNot: [],
    emergency: [{ name: 'Lee ' + last, phone: '(555) 010-0199', relation: 'Grandparent', from: 'student' }],
    grade: '2nd', school: 'Oak Elementary', arrives: 'Bus 12', days: null, waiver: { on: '2026-09-01', note: null }, note: '', visit: null, ...more,
  };
}

/** Invented Go Ninja months. Amounts are made up and are not live figures. */
function ninjaToday(S: Row, query: URLSearchParams) {
  const money = S.may?.money !== false;
  const place = query.get('locationId') || '';
  const keys: string[] = [];
  const [year, month] = TODAY.split('-').map(Number);
  for (let i = 11; i >= 0; i -= 1) {
    const dt = new Date(Date.UTC(year, month - 1 - i, 1));
    keys.push(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const months = keys.map((key, i) => {
    const revenueCents = 10000 * (i + 1);
    const row: Row = { key, label: key.slice(5), afterSchoolKids: place === 'goninjaV' ? undefined : 4 + (i % 3), parties: 1 + (i % 4) };
    if (place === 'goninjaV') delete row.afterSchoolKids;
    if (money) {
      row.revenueCents = revenueCents;
      row.collected = { taxCents: 0, feeCents: 0, totalCents: revenueCents, refundedCents: 0 };
    }
    return row;
  });
  const last = months[months.length - 1];
  return {
    enabled: true, source: 'crm', live: true, sample: false, asOf: TODAY, month: TODAY.slice(0, 7),
    ...(money ? { revenueCents: last.revenueCents, collected: last.collected } : { revenueCents: null, collected: null }),
    ...(money && S.moneySchools ? { revenueSchools: S.moneySchools } : {}),
    headcount: 2, classesToday: 0, attendanceToday: 0, trialsThisWeek: 0, leads: 0, failedPayments: 0,
    recentCheckins: [], schools: [{ locationId: 'goninjaW', members: 2 }], months, charges: false,
  };
}

/** After School with spots on, 29 children here, one who starts later, and a line. It answers in the shapes of src/after-school-spots.ts. */
export function spotsOn(more: Row = {}): Row {
  const A: Row = { limit: 30, students: 29, startLater: 1, held: 0, on: { staff: true, wait: true, join: true, email: false }, joinNeeds: [], leaving: [], may: { add: true, price: true, settings: true, switches: true }, version: 1, calls: [], ...more };
  const link = 'https://goninja.net/after-school-join#' + 'a1b2'.repeat(16);
  const row = (n: number, first: string, last: string, extra: Row = {}): Row => ({
    id: id(700 + n), version: 'v1', state: 'waiting', place: null, first, last, age: 7, birthDate: '2019-05-02', school: 'Oak Elementary', grade: '2nd', wantsOn: ahead(25), note: '', askedAt: ahead(-n) + 'T18:00:00.000Z', source: 'website', saysLvlup: false, saysSibling: false,
    parent: { name: 'Robin ' + last, phone: '(555) 010-02' + String(n).padStart(2, '0'), email: first.toLowerCase() + '@example.test' }, offer: null, joined: null, alreadyIn: false, askedAgain: [], ...extra,
  });
  A.rows ||= [
    row(1, 'Avery', 'Birch', { note: 'Call after 3' }), row(2, 'Riley', 'Alder', { grade: '3rd', age: 8, saysLvlup: true }), row(3, 'Kai', 'Lowell', { grade: 'Kindergarten', age: 5, wantsOn: null, source: 'staff' }),
  ];
  A.row = row;
  A.offer = (over: Row = {}): Row => ({ until: ahead(2) + 'T22:30:00.000Z', by: 'Sam Test', startsOn: ahead(25), weeklyCents: 12900, link, copyWords: 'Hi Robin, a spot opened for Avery in After School at Go Ninja Waunakee. It is held until ' + new Date(ahead(2) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }) + ' at 4:30 PM. Join here: ' + link, ...over });
  A.spots = (): Row => {
    const held = A.rows.filter((one: Row) => ['offered', 'joining', 'joined'].includes(one.state)).length + A.held, taken = A.students + A.startLater + held, free = Math.max(0, A.limit - taken);
    const waiting = A.rows.filter((one: Row) => one.state === 'waiting'), first = waiting[0];
    return { limit: A.limit, taken, free, words: taken > A.limit ? `${taken} of ${A.limit}. Nobody is removed. Sign-up is closed.` : !free ? 'Full.' : free === 1 ? '1 spot is open.' : `${free} spots are open.`, students: A.students, startLater: A.startLater, held, leaving: A.leaving,
      waiting: waiting.length, toFinish: A.rows.filter((one: Row) => one.state === 'joined').length, offers: A.rows.filter((one: Row) => one.state === 'offered').length, ranOut: A.rows.filter((one: Row) => one.state === 'ran_out').length, firstInLine: first ? { id: first.id, first: first.first, last: first.last, grade: first.grade, wantsOn: first.wantsOn } : null };
  };
  A.settings = (): Row => ({ version: String(A.version), spots: A.limit, lastDay: '2027-06-09', weeklyCents: 12900, lvlupOffCents: 1000, siblingOffCents: 1000, signupFeeCents: 10000, billWeekday: 2, offerHours: 48, on: A.on, joinNeeds: A.joinNeeds });
  const weekLater = (day: string) => new Date(Date.parse(day + 'T12:00:00Z') + 7 * 864e5).toISOString().slice(0, 10);
  const tuesday = ahead(5 + ((2 - new Date(ahead(5) + 'T12:00:00Z').getUTCDay() + 7) % 7));
  A.quote = (over: Row = {}): Row => ({ weeklyCents: 12900, why: [], words: '$129 a week. The usual price.', signupCents: 10000, usualSignupCents: 10000, signupWords: null, firstBillOn: tuesday, firstBillChoices: [tuesday, weekLater(tuesday)], missed: [], askedBefore: 0, sameName: null, noSchool: null, also: null, earlier: null, told: null, firstPaymentCents: 22900, cardFeeCents: 664, weeklyFeeCents: 374, lastBillOn: '2027-06-08', lastDay: '2027-06-09', family: { state: 'new' }, card: { onFile: false, words: 'No card yet. Add one before the first payment.' }, spot: { free: 1, words: '1 spot is open.' }, alreadyIn: false, ...over });
  A.answer = (method: string, what: string | undefined, body: Row): Reply => {
    A.calls.push({ method, what, body });
    const number = () => A.rows.filter((one: Row) => one.state === 'waiting').forEach((one: Row, i: number) => { one.place = i + 1; });
    number();
    const said = A.replies?.[method + ' ' + (what ?? '')];
    if (said) return typeof said === 'function' ? said(body, A) : said;
    if (method === 'PUT') {
      if (body.spots) A.limit = body.spots;
      Object.assign(A.on, body.on || {}); A.version += 1;
      return ok({ settings: A.settings(), spots: A.on.staff ? A.spots() : null });
    }
    if (what === 'waitlist' && method === 'GET') return ok({ rows: ['joined', 'ran_out', 'offered', 'joining', 'waiting'].flatMap((state) => A.rows.filter((one: Row) => one.state === state)) });
    if (what === 'waitlist') { const one = row(90, body.child.first, body.child.last, { grade: body.child.grade, school: body.child.school, wantsOn: body.wantsOn }); A.rows.push(one); number(); return ok({ row: one, emailed: 'off', spots: A.spots() }, 201); }
    if (what === 'quote') return ok(A.quote());
    if (what === 'students') { const quote = A.quote(); A.rows = A.rows.filter((one: Row) => one.id !== body.requestId); A.students += 1; return ok({ memberId: id(2001), startsOn: body.startsOn, lastDay: '2027-06-09', weeklyCents: body.weeklyCents, signupCents: body.signupCents, firstBillOn: body.firstBillOn, firstPaymentCents: body.weeklyCents + body.signupCents, waits: false, card: quote.card, spots: A.spots() }, 201); }
    if (what === 'leave') { A.leaving = [{ memberId: body.memberId, first: 'Milo', last: 'Fern', lastDay: body.lastDay }]; const s = A.spots(); return ok({ lastDay: body.lastDay, freeFrom: new Date(Date.parse(body.lastDay + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10), backOn: null, firstInLine: s.firstInLine, spots: s }); }
    const one = A.rows.find((it: Row) => it.id === what);
    if (!one) return no(404, 'not_found', 'Not found.');
    if (body.action === 'offer') { Object.assign(one, { state: 'offered', place: null, offer: A.offer() }); return ok({ row: one, link, copyWords: one.offer.copyWords, emailed: 'off', spots: A.spots() }); }
    if (body.action === 'take_back') { Object.assign(one, { state: 'waiting', offer: null }); number(); return ok({ row: one, spots: A.spots() }); }
    if (body.action === 'remove') { A.rows = A.rows.filter((it: Row) => it !== one); return ok({ row: { ...one, state: 'removed' }, spots: A.spots() }); }
    Object.assign(one, body.child, { wantsOn: body.wantsOn });
    return ok({ row: one, spots: A.spots() });
  };
  return A;
}

export function ninja(more: Row = {}) {
  const S: Row = {
    who: { role: 'admin', platformRole: 'owner' }, sides: SIDES, may: { facts: true, takeOffMayNot: true, pickupNames: true, money: true, same: true }, spots: true, paidOther: true, canCheckIn: true,
    /** Set one to change a single answer: 'METHOD path' -> a Reply, or a function of the body. */
    replies: {} as Record<string, unknown>, calls: [] as Row[], unread: 3, visits: 0, ...more,
  };
  const school = (n: number, first: string, last: string, extra: Row = {}, bill: Row = {}): Row => ({
    ...kid(n, first, last, extra), comesToday: true, startsOn: '2026-09-01', startsLater: false, lastDay: '2027-06-09',
    tuition: { weeklyCents: 12900, nextBillOn: ahead(4), declined: false, sharedWith: [], ...bill }, ...(extra.more || {}),
  });
  S.after ||= [
    school(1, 'Milo', 'Fern', { allergies: [{ text: 'Peanuts. EpiPen in the front pocket', from: 'student' }], pickup: [{ name: 'Dana Fern', phone: '(555) 010-0121', relation: 'Aunt', from: 'goninja' }], mayNot: [{ name: 'Pat Fern', note: 'Court paper in the file' }] }, { sharedWith: ['Ivy'] }),
    school(2, 'Ivy', 'Fern', { age: 9, grade: '4th', noAllergiesOn: '2027-01-05', days: ['mon', 'wed', 'fri'] }, { sharedWith: ['Milo'] }),
    school(3, 'Theo', 'Park', { age: 6, visit: { id: id(301), arrivedAt: TODAY + 'T21:04:00.000Z', arrivedBy: 'Sam Test', leftAt: null, pickedUpBy: null, how: null, releasedBy: null } }, { declined: true }),
    school(4, 'June', 'Hale', { age: 8, visit: { id: id(302), arrivedAt: TODAY + 'T20:58:00.000Z', arrivedBy: 'Sam Test', leftAt: TODAY + 'T22:52:00.000Z', pickedUpBy: 'Robin Hale', how: 'parent', releasedBy: 'Alex Test' } }),
    school(5, 'Owen', 'Birch', { parents: [], emergency: [], grade: null, school: null, arrives: null, kidId: null, version: null }),
    school(6, 'Zoe', 'Lark', { days: ['tue'], more: { comesToday: false } }),
    school(7, 'Finn', 'Moss', { more: { startsLater: true, comesToday: false, startsOn: ahead(20) } }),
  ];
  const kids = (from: number, count: number, extra: (n: number) => Row = () => ({})) => Array.from({ length: count }, (_, i) => {
    const k = kid(from + i, ['Ruby', 'Leo', 'Nora', 'Eli', 'Maya', 'Jude', 'Cleo', 'Hugo'][i % 8], ['Stone', 'Reed', 'Vale', 'Frost', 'Lane'][i % 5] + (i > 39 ? 'son' : ''), { visit: null, waiver: i % 3 ? { on: '2026-12-01', note: null } : { on: null, note: null } });
    return { spotId: id(4000 + from + i), version: 'v1', arrives: i % 2 ? 'Dropped off' : null, note: '', source: 'staff', paid: { how: i % 4 ? 'gymdesk' : 'not_paid', cents: i % 4 ? 7000 : null, note: '' }, kid: { ...k, allergies: i % 5 ? [] : [{ text: 'Tree nuts', from: 'goninja' }], ...extra(i) } };
  });
  const make = (n: number, locationId: string, kind: string, name: string, days: string[], spots: number, list: Row[], start = '09:00', end = '16:00'): Row => ({
    base: { id: id(500 + n), locationId, kind, name, status: 'on', days: days.map((on) => ({ on, start, end })), from: days[0], to: days.at(-1), spots }, kids: list, off: [], changes: [],
  });
  const week = (from: number) => [0, 1, 2, 3, 4].map((n) => ahead(from + n));
  S.sessions ||= [
    make(1, 'goninjaW', 'parent_night_out', 'Parent Night Out', [TODAY], 40, kids(10, 6, (n) => (n === 1 ? { mayNot: [{ name: 'Kai Reed', note: '' }], pickup: [{ name: 'Ada Reed', phone: '(555) 010-0144', relation: 'Aunt', from: 'goninja' }] } : {})), '18:00', '21:00'),
    make(2, 'goninjaV', 'parent_night_out', 'Parent Night Out', [ahead(7)], 40, [], '18:00', '21:00'),
    make(3, 'goninjaW', 'parent_night_out', 'Parent Night Out', [ahead(28)], 12, kids(20, 12), '18:00', '21:00'),
    make(4, 'goninjaW', 'no_school_day', 'No School Day Camp', [ahead(24)], 40, kids(40, 43)),
    make(5, 'goninjaW', 'summer_week', 'Week 1: Ninja Games', week(172), 40, kids(100, 31)),
    make(6, 'goninjaW', 'summer_week', 'Week 2: Parkour', week(179), 40, kids(140, 40)),
    make(7, 'goninjaV', 'summer_week', 'Week 1: Ninja Games', week(172), 40, kids(190, 1)),
  ];
  const view = (row: Row): Row => {
    const taken = row.kids.length;
    const { spots, status, days } = row.base;
    const over = row.base.to < TODAY;
    const left = Math.max(0, spots - taken);
    const signUp = status !== 'on' || over || taken > spots ? 'closed' : taken === spots ? 'full' : 'open';
    const seen = row.kids.map((one: Row) => one.kid.visit).filter(Boolean);
    return {
      ...row.base, taken, left, signUp,
      words: status !== 'on' ? 'This date was canceled.' : over ? 'This is over.' : taken > spots ? plural(taken) : left === 0 ? 'Full. Sign-up is closed.' : left === 1 ? '1 spot left.' : left + ' spots left.',
      missing: { allergies: row.kids.filter((one: Row) => !one.kid.allergies.length && !one.kid.noAllergiesOn).length, pickup: row.kids.filter((one: Row) => !one.kid.pickup.length).length, waiver: row.kids.filter((one: Row) => !one.kid.waiver.on).length },
      here: days.some((day: Row) => day.on === TODAY) ? { in: seen.filter((v: Row) => !v.leftAt).length, pickedUp: seen.filter((v: Row) => v.leftAt).length } : null,
      late: row.late ? seen.filter((v: Row) => !v.leftAt).length : 0, // `late`: it was last night
    };
  };
  S.view = view;
  const find = (key: string) => S.sessions.find((row: Row) => row.base.id === key);
  const everybody = (): Row[] => S.after.concat(S.sessions.flatMap((row: Row) => row.kids.map((one: Row) => one.kid)));

  function goNinja(method: string, path: string, body: Row, query: URLSearchParams): Reply {
    const at = path.split('/').slice(3);
    if (path === '/v1/goninja/after-school' && method === 'GET') {
      const on = S.after.filter((one: Row) => !one.startsLater);
      // A camp in Waunakee today: no After School, so nobody comes today.
      const camp = S.sessions.map((row: Row) => row.base).find((one: Row) => one.locationId === 'goninjaW' && one.kind !== 'parent_night_out' && one.status === 'on' && one.days.some((day: Row) => day.on === TODAY));
      if (camp) S.after.forEach((one: Row) => { one.comesToday = false; });
      return ok({ locationId: 'goninjaW', on: TODAY, camp: camp ? { id: camp.id, name: camp.name } : null, canCheckIn: S.canCheckIn, count: on.length, here: on.filter((one: Row) => one.visit && !one.visit.leftAt).length, pickedUp: on.filter((one: Row) => one.visit?.leftAt).length, may: { ...S.may, ...(S.as ? S.as.may : {}) }, ...(S.as ? { spots: S.as.on.staff ? S.as.spots() : null, settings: S.as.settings() } : {}), kids: S.after.map((one: Row) => (S.may.money ? one : { ...one, tuition: null })) });
    }
    if (at[0] === 'after-school' && S.as) return S.as.answer(method, at[1], body);
    if (at[0] === 'visits') {
      if (!at[1]) {
        const one = body.program === 'session' ? S.sessions.flatMap((row: Row) => row.kids).find((row: Row) => row.spotId === body.spotId).kid : S.after.find((row: Row) => row.memberId === body.memberId);
        if (one.visit?.leftAt && body.again === one.visit.id) one.visit = { id: id(900 + (S.visits += 1)), arrivedAt: TODAY + 'T23:10:00.000Z', arrivedBy: 'Sam Test', leftAt: null, pickedUpBy: null, how: null, releasedBy: null, earlier: [one.visit] };
        one.visit ||= { id: id(900 + (S.visits += 1)), arrivedAt: TODAY + 'T21:10:00.000Z', arrivedBy: 'Sam Test', leftAt: null, pickedUpBy: null, how: null, releasedBy: null };
        return ok({ visit: one.visit, kidId: one.kidId || id(1999) }, 201);
      }
      const one = everybody().find((row) => row.visit?.id === at[1]);
      if (!one) return no(404, 'not_found', 'Not found.');
      if (at[2] === 'undo') {
        if (body.what === 'here' && one.visit.leftAt) return no(409, 'undo_left_first', one.first + ' was picked up. Undo that first.');
        one.visit = body.what === 'here' ? null : { ...one.visit, id: id(900 + (S.visits += 1)), leftAt: null, pickedUpBy: null, how: null, releasedBy: null };
        return ok({ visit: one.visit });
      }
      const is = (list: Row[]) => list.some((row) => row.name.toLowerCase() === body.name.trim().toLowerCase());
      if (is(one.mayNot)) return no(409, 'may_not_pick_up', `${body.name} may NOT pick up ${one.first}. Do not let ${one.first} leave. Call the parent.`);
      const barred = [...one.mayNot, ...(one.twins || []).flatMap((twin: Row) => twin.mayNot || [])];
      const known = [...one.parents, ...one.pickup].find((row: Row) => row.name.toLowerCase() === body.name.trim().toLowerCase());
      const noName = known?.askId === 'no_name';
      if ((!known || known.askId) && barred.length && !body.idName) return no(409, 'check_id', `Somebody may NOT pick up ${one.first}${noName ? `, and “${body.name}” does not say who this is` : ''}. Look at this person’s photo ID first.`, { needId: true, ...(noName ? { noName } : {}) });
      if ((!known || noName) && !body.parentSaidYes) return no(409, 'not_on_list', `${body.name} is not on ${one.first}'s pickup list. Call the parent first.`);
      one.visit = { ...one.visit, leftAt: TODAY + 'T22:55:00.000Z', pickedUpBy: body.name, how: is(one.parents) ? 'parent' : is(one.pickup) ? 'pickup' : 'parent_said_yes', releasedBy: 'Sam Test', idName: body.idName || null };
      return ok({ visit: one.visit });
    }
    if (path === '/v1/goninja/kids/same') {
      const isOne = (who: Row, row: Row) => (who.kidId ? row.kidId === who.kidId : row.memberId === who.memberId);
      const one = everybody().find((row) => isOne(body.one, row))!;
      for (const row of everybody()) if (isOne(body.one, row) || isOne(body.other, row)) {
        if (body.same === null) [row.twins, row.apart] = [row.apart || [], []];
        else if (body.same === false) [row.twins, row.apart] = [[], row.twins || []];
        else row.twins = [];
      }
      return ok({ kid: one });
    }
    if (path === '/v1/goninja/find') {
      const q = (query.get('q') || '').toLowerCase();
      const hit = (one: Row) => (one.first + ' ' + one.last).toLowerCase().includes(q);
      const line = (one: Row) => ({ first: one.first, last: one.last, age: one.age, parentName: one.parents[0]?.name || '', memberId: one.memberId, kidId: one.kidId, sessionId: null, kind: null, on: null, partyId: null });
      return ok({ found: S.after.filter(hit).map((one: Row) => ({ ...line(one), where: 'after_school', locationId: 'goninjaW', name: 'After School' }))
        .concat('nora'.includes(q) ? [{ ...line({ first: 'Nora', last: '', age: 8, parents: [{ name: 'Robin Vale' }], memberId: null, kidId: null }), where: 'party', locationId: 'goninjaW', name: 'Birthday party', on: TODAY, partyId: id(601) }] : [])
        .concat(S.sessions.flatMap((row: Row) => row.kids.filter((spot: Row) => hit(spot.kid)).map((spot: Row) => ({ ...line(spot.kid), where: 'session', locationId: row.base.locationId, sessionId: row.base.id, kind: row.base.kind, name: row.base.name, on: row.base.from })))).slice(0, 12), more: false });
    }
    if (path === '/v1/goninja/kids' && method === 'GET') {
      const q = (query.get('q') || '').toLowerCase();
      return ok({ kids: everybody().filter((one) => (one.first + ' ' + one.last).toLowerCase().includes(q)).slice(0, 10).map((one) => ({ kidId: one.kidId, memberId: one.memberId, first: one.first, last: one.last, age: one.age, parentName: one.parents[0]?.name || null, school: 'Go Ninja Waunakee' })) });
    }
    if (path === '/v1/goninja/kids') {
      const one = everybody().find((row) => (body.kidId ? row.kidId === body.kidId : row.memberId === body.memberId))!;
      const mine = (list: Row[] | undefined, old: Row[]) => (list ? old.filter((row) => row.from === 'student').concat(list.map((row) => ({ ...row, from: 'goninja' }))) : old);
      Object.assign(one, { kidId: one.kidId || id(1999), version: String(one.version || 'v') + '+', pickup: mine(body.pickup, one.pickup), mayNot: body.mayNot || one.mayNot });
      for (const key of ['grade', 'school', 'arrives', 'days', 'note']) if (key in body) one[key] = body[key];
      if (body.noAllergies) Object.assign(one, { allergies: one.allergies.filter((row: Row) => row.from === 'student'), noAllergiesOn: TODAY });
      if ('allergies' in body) Object.assign(one, { allergies: one.allergies.filter((row: Row) => row.from === 'student').concat(body.allergies ? [{ text: body.allergies, from: 'goninja' }] : []), noAllergiesOn: null });
      return ok({ kid: one });
    }
    if (path === '/v1/goninja/sessions' && method === 'GET') {
      const place = query.get('locationId');
      return ok({ today: TODAY, may: { addDate: S.who.platformRole === 'owner', addKid: true, spots: S.spots, price: S.priceAt || [] }, sessions: S.sessions.filter((row: Row) => !place || row.base.locationId === place).map(view).sort((a: Row, b: Row) => a.from.localeCompare(b.from)) });
    }
    if (path === '/v1/goninja/sessions') {
      const row = make(60 + S.sessions.length, body.locationId, body.kind, body.name, body.days.map((day: Row) => day.on), body.spots ?? 40, [], body.days[0].start, body.days[0].end);
      if (body.kind === 'movement_academy') Object.assign(row.base, { minAge: body.minAge ?? null, maxAge: body.maxAge ?? null });
      S.sessions.push(row);
      return ok({ session: view(row) }, 201);
    }
    if (at[0] === 'sessions') {
      const row = find(at[1]);
      if (!row) return no(404, 'not_found', 'This date was not found.');
      if (!at[2] && method === 'PATCH') {
        const times = (days: Row[]) => JSON.stringify(days.map((day) => [day.on, day.start || null, day.end || null]));
        if (body.was.name !== row.base.name || times(body.was.days) !== times(row.base.days)) return no(409, 'changed', 'Somebody else changed this date just now. Nothing was saved. Look again.', { session: view(row) });
        row.base.name = body.name;
        row.base.days = row.base.days.map((day: Row) => ({ on: day.on, start: body.start, end: body.end }));
        if ('minAge' in body) Object.assign(row.base, { minAge: body.minAge, maxAge: body.maxAge });
        return ok({ session: view(row) });
      }
      if (at[2] === 'spots') {
        if (body.was !== row.base.spots && body.spots !== row.base.spots) return no(409, 'changed', `Somebody changed this to ${row.base.spots} just now. Press Save again to change it to ${body.spots}.`, { session: view(row) });
        if (body.spots === row.base.spots) return ok({ session: view(row), change: null });
        const change = { from: row.base.spots, to: body.spots, by: 'Sam Test', at: TODAY + 'T22:10:00.000Z' };
        row.base.spots = body.spots;
        row.changes.unshift(change);
        return ok({ session: view(row), change });
      }
      if (at[2] === 'kids') {
        if (view(row).signUp !== 'open') return no(409, 'full', 'This date is full.', { session: view(row) });
        const one = body.new ? kid(700, body.new.first, body.new.last, { memberId: null, age: body.new.age ?? 7, parents: [{ name: body.new.parentName, phone: body.new.parentPhone }], emergency: [], waiver: { on: null, note: null } }) : everybody().find((k) => (body.kidId ? k.kidId === body.kidId : k.memberId === body.memberId))!;
        if (body.new && !body.sameChildOk && everybody().some((k) => k.first === one.first && k.last === one.last)) return no(409, 'same_child', `${one.first} ${one.last} is already in the CRM. Is this the same child?`, { kids: everybody().filter((k) => k.first === one.first && k.last === one.last) });
        const spot = { spotId: id(4900 + row.kids.length), version: 'v1', arrives: body.arrives || null, note: body.note || '', source: 'staff', paid: { how: body.paidHow, cents: body.paidCents, note: body.paidNote }, kid: { ...one, visit: null, ...(body.facts?.allergies ? { allergies: [{ text: body.facts.allergies, from: 'goninja' }] } : {}) } };
        row.kids.push(spot);
        return ok({ row: spot, session: view(row) }, 201);
      }
      if (at[2] === 'cancel') { row.base.status = 'canceled'; return ok({ session: view(row) }); }
      const on = query.get('on') || (row.base.days.find((day: Row) => day.on >= TODAY) || row.base.days[0]).on;
      return ok({ session: view(row), on, canCheckIn: on === TODAY, canPickUp: on === TODAY || !!row.late, may: { spots: S.spots, addKid: true, facts: S.may.facts, takeOffMayNot: S.may.takeOffMayNot, pickupNames: S.may.pickupNames, same: S.may.same, editDate: S.who.platformRole === 'owner', cancelDate: S.who.platformRole === 'owner', paid: !!S.may.money, paidOther: S.paidOther }, kids: row.kids.map((one: Row) => (S.may.money ? one : { ...one, paid: null })), off: row.off, changes: row.changes });
    }
    if (at[0] === 'spots') {
      const row = S.sessions.find((one: Row) => one.kids.some((spot: Row) => spot.spotId === at[1]));
      const spot = row.kids.find((one: Row) => one.spotId === at[1]);
      if (at[2] === 'remove') {
        row.kids = row.kids.filter((one: Row) => one !== spot);
        row.off.push({ spotId: spot.spotId, name: spot.kid.first + ' ' + spot.kid.last, by: 'Sam Test', at: TODAY + 'T22:10:00.000Z', reason: body.reason });
        return ok({ session: view(row) });
      }
      Object.assign(spot, { version: spot.version + '+' }, 'arrives' in body ? { arrives: body.arrives } : {}, 'note' in body ? { note: body.note } : {}, body.paidHow ? { paid: { how: body.paidHow, cents: body.paidCents, note: body.paidNote } } : {});
      return ok({ row: spot, session: view(row) });
    }
    return no(404, 'not_found', 'Not found.');
  }

  const party = (n: number, childName: string, childAge: number, children: number, waiversMissing: number) => ({ id: id(600 + n), childName, childAge, children, maxChildren: 20, waiversSigned: 8, waiversMissing, parentName: 'Robin Vale', status: 'booked', balanceCents: 0, needsCheck: false });
  S.answer = (path: string, body: any = {}, method = 'GET', query = new URLSearchParams()): Reply | Promise<Reply> => {
    S.calls.push({ method, path, query: String(query), body });
    const set = S.replies[method + ' ' + path] ?? S.replies[path];
    if (set !== undefined) { const reply = typeof set === 'function' ? set(body, query) : set; if (reply !== undefined) return reply; }
    if (path === '/v1/staff/me') return ok({ email: 'sam@example.test', name: 'Sam Test', firstName: 'Sam', role: S.who.role, platformRole: S.who.platformRole, canEnroll: S.who.canEnroll ?? S.who.platformRole !== 'instructor', locationIds: S.places || ['waunakee', 'verona', 'eastmad', 'deforest', 'goninjaW', 'goninjaV'], allSchools: !S.places, canFinance: S.who.platformRole === 'owner', ...(S.freeClassSchools ? { freeClassSchools: S.freeClassSchools } : {}), ...(S.sides ? { sides: S.sides } : {}) });
    if (path === '/v1/me') return ok({ role: 'staff', platformRole: S.who.platformRole, email: 'sam@example.test', name: 'Sam Test', firstName: 'Sam', locationIds: S.places || [] });
    if (path === '/v1/messages/unread') return ok({ count: S.unread, conversations: S.unread, sides: { lvlup: 4, goninja: S.unread } });
    if (path === '/v1/parties/board') {
      const w = query.get('locationId') === 'goninjaW';
      return ok({ times: S.noParties ? [] : w ? [{ slotId: id(610), date: TODAY, time: '10:00', end: '12:00', state: 'booked', party: party(1, 'Nora', 8, 14, 4) }, { slotId: id(611), date: ahead(3), time: '12:30', end: '14:30', state: 'booked', party: party(2, 'Eli', 6, 9, 0) }] : [{ slotId: id(612), date: ahead(3), time: '10:00', end: '12:00', state: 'booked', party: party(3, 'Hugo', 7, 11, 0) }], attention: { paidWithoutTime: [], beingChecked: [], needsCheck: [], refundsOwed: [] }, may: { book: true } });
    }
    if (path.startsWith('/v1/goninja/')) return goNinja(method, path, body || {}, query);
    if (path === '/v1/desk/today' && query.get('side') === 'goninja') return ok(ninjaToday(S, query));
    return full(path);
  };
  return S;
}
