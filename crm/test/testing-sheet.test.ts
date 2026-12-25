/**
 * Multi-judge belt testing score sheet. Roster order, color-belt outcomes,
 * independent judge taps, head-judge finals, CRM midterm upsert, and the
 * touch sheet markup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';
import type { Actor } from '../src/auth.ts';
import { handleTestingEvents, isTestingEventsPath } from '../src/belt-testing.ts';
import {
  ageYears,
  averageRubric,
  compareRoster,
  crmTestingMidtermKey,
  isHeadJudge,
  orderRoster,
  placeRank,
  type RosterInput,
} from '../src/testing-sheet.ts';

const root = dirname(fileURLToPath(import.meta.url));
const ON = { BELT_TESTING_ENABLED: '1' };
const LUX = '00000000-0000-4000-8000-0000000000a1';
const ADA = '00000000-0000-4000-8000-0000000000a2';
const BEN = '00000000-0000-4000-8000-0000000000a3';
const NOA = '00000000-0000-4000-8000-0000000000a4';
const CY = '00000000-0000-4000-8000-0000000000a5';
const REMY = '00000000-0000-4000-8000-0000000000a6';
const SLOANE = '00000000-0000-4000-8000-0000000000a7';
const RED = '00000000-0000-4000-8000-0000000000a8';

function person(partial: Partial<RosterInput> & Pick<RosterInput, 'id' | 'firstName' | 'lastName'>): RosterInput {
  return {
    memberId: partial.memberId || partial.id,
    programLabel: partial.programLabel ?? 'Taekwondo',
    programCode: partial.programCode ?? null,
    rankLabel: partial.rankLabel ?? null,
    canonicalId: partial.canonicalId ?? null,
    sortOrder: partial.sortOrder ?? null,
    nextRank: partial.nextRank ?? null,
    birthDate: partial.birthDate ?? null,
    status: partial.status || 'registered',
    promoted: partial.promoted === true,
    ...partial,
  };
}

test('roster follows the CRM ladder, then youngest to oldest, missing birth dates last', () => {
  const rows = [
    person({ id: SLOANE, firstName: 'Sloane', lastName: 'Peck', rankLabel: '1st Degree Black Belt', birthDate: '2010-08-08', nextRank: '2nd Degree Black Belt' }),
    person({ id: NOA, firstName: 'Noa', lastName: 'Kim', rankLabel: 'White', birthDate: null }),
    person({ id: BEN, firstName: 'Ben', lastName: 'Ortiz', rankLabel: 'White', birthDate: '2015-02-02' }),
    person({ id: LUX, firstName: 'Lux', lastName: 'Patel', programLabel: 'Mini Tigers', rankLabel: 'White', birthDate: '2014-01-01' }),
    person({ id: ADA, firstName: 'Ada', lastName: 'Nguyen', rankLabel: 'White', birthDate: '2018-04-02' }),
    person({ id: CY, firstName: 'Cy', lastName: 'Park', rankLabel: 'Yellow', birthDate: '2017-01-01' }),
    person({ id: REMY, firstName: 'Remy', lastName: 'Cole', rankLabel: 'Red / Black', birthDate: '2012-05-05', nextRank: '1st Degree Black Belt' }),
  ];
  assert.deepEqual(orderRoster(rows).map(row => row.id), [LUX, ADA, BEN, NOA, CY, REMY, SLOANE]);
  const asOf = '2026-06-20';
  assert.equal(ageYears('2018-04-02', asOf), 8);
  assert.equal(ageYears('2018-08-01', asOf), 7);
  assert.equal(ageYears(null, asOf), null);
  assert.ok(compareRoster(rows[1], rows[2]) > 0);
});

test('color belts stay on recognition picks and only 1st degree and above carry the pass mark', () => {
  const yellow = placeRank({ programLabel: 'Taekwondo', rankLabel: 'Yellow' });
  assert.equal(yellow.sheet, 'color');
  assert.equal(yellow.blackBelt, false);
  assert.equal(yellow.passMark, null);
  assert.equal(yellow.canonicalId, 'songahm.yellow');
  const toward = placeRank({ programLabel: 'Taekwondo', rankLabel: 'Red - Decided' });
  assert.equal(toward.sheet, 'color');
  assert.equal(toward.canonicalId, 'songahm.red_decided');
  const candidate = placeRank({ programLabel: 'Taekwondo', rankLabel: 'Black Belt Recommended' });
  assert.equal(candidate.sheet, 'color');
  assert.equal(candidate.blackBelt, false);
  assert.equal(candidate.passMark, null);
  assert.equal(candidate.canonicalId, 'songahm.red_black');
  const redBlack = placeRank({ canonicalId: 'songahm.red_black' });
  assert.equal(redBlack.sheet, 'color');
  assert.equal(redBlack.passMark, null);
  const recommended = placeRank({ programCode: 'adp', rankLabel: '1st Degree Black Belt - R' });
  assert.equal(recommended.canonicalId, 'songahm.red_black');
  assert.equal(recommended.sheet, 'color');
  assert.equal(recommended.passMark, null);
  const decided = placeRank({ programCode: 'adp', rankLabel: '1st Degree Black Belt - D' });
  assert.equal(decided.canonicalId, 'songahm.bb1');
  assert.equal(decided.sheet, 'rubric');
  assert.equal(decided.passMark, 8);
  const looseRed = placeRank({ rankLabel: 'Red/Black' });
  assert.equal(looseRed.sheet, 'color');
  assert.equal(looseRed.passMark, null);
  const first = placeRank({ programLabel: 'Taekwondo', rankLabel: '1st Degree Black Belt' });
  assert.equal(first.sheet, 'rubric');
  assert.equal(first.blackBelt, true);
  assert.equal(first.passMark, 8);
  const second = placeRank({ canonicalId: 'songahm.bb2' });
  assert.equal(second.sheet, 'rubric');
  assert.equal(second.passMark, 8);
  const third = placeRank({ canonicalId: 'songahm.bb3' });
  assert.equal(third.sheet, 'rubric');
  assert.equal(third.passMark, 8);
  const looseDegree = placeRank({ rankLabel: '4th Degree Black Belt' });
  assert.equal(looseDegree.sheet, 'rubric');
  assert.equal(looseDegree.passMark, 8);
  assert.equal(isHeadJudge({ role: 'admin' }), true);
  assert.equal(isHeadJudge({ role: 'staff', platformRole: 'owner' }), true);
  assert.equal(isHeadJudge({ role: 'staff', platformRole: 'school_lead' }), true);
  assert.equal(isHeadJudge({ role: 'staff', platformRole: 'front_desk' }), false);
  assert.equal(isHeadJudge({ role: 'staff', platformRole: 'coach' }), false);
  assert.equal(isHeadJudge({ role: 'staff', platformRole: 'ops' }), false);
});

test('average rubric rounds halves up and waits for every part', () => {
  assert.equal(averageRubric([{ form: 3, weapons: null, spar: 4 }]), null);
  assert.deepEqual(averageRubric([
    { form: 4, weapons: 2, spar: 2 },
    { form: 2, weapons: 2, spar: 4 },
  ]), { form: 3, weapons: 2, spar: 3, total: 8 });
  assert.equal(averageRubric([{ form: 3, weapons: 1, spar: 1 }, { form: 4, weapons: 1, spar: 1 }])?.form, 4);
});

test('a CRM midterm key is stable for one registration', () => {
  const first = crmTestingMidtermKey(REMY);
  const second = crmTestingMidtermKey(REMY);
  assert.equal(first.entryHash, second.entryHash);
  assert.equal(first.sourceKey, `crm-testing:${REMY}`);
  assert.match(first.entryHash, /^[a-f0-9]{64}$/);
  assert.notEqual(crmTestingMidtermKey(ADA).entryHash, first.entryHash);
});

function actor(role: Actor['role'], platformRole?: Actor['platformRole']): Actor {
  return {
    role,
    platformRole,
    email: (platformRole || role) + '@example.test',
    locationIds: ['waunakee'],
    familyIds: [],
    memberId: null,
    canFinance: false,
    exp: 9999999999,
  };
}

function sheetPool() {
  const events: Record<string, any>[] = [];
  const regs: Record<string, any>[] = [];
  const marks: Record<string, any>[] = [];
  const official: Record<string, any>[] = [];
  const midterms: Record<string, any>[] = [];
  const winners: Record<string, any>[] = [];
  const people: Record<string, any> = {
    [LUX]: { location_id: 'waunakee', first_name: 'Lux', last_name: 'Patel', birth_date: '2014-01-01', rank_label: 'White', program_label: 'Mini Tigers' },
    [ADA]: { location_id: 'waunakee', first_name: 'Ada', last_name: 'Nguyen', birth_date: '2018-04-02', rank_label: 'White', program_label: 'Taekwondo' },
    [BEN]: { location_id: 'waunakee', first_name: 'Ben', last_name: 'Ortiz', birth_date: '2015-02-02', rank_label: 'White', program_label: 'Taekwondo' },
    [NOA]: { location_id: 'waunakee', first_name: 'Noa', last_name: 'Kim', birth_date: null, rank_label: 'White', program_label: 'Taekwondo' },
    [CY]: { location_id: 'waunakee', first_name: 'Cy', last_name: 'Park', birth_date: '2017-01-01', rank_label: 'Yellow', program_label: 'Taekwondo' },
    [REMY]: { location_id: 'waunakee', first_name: 'Remy', last_name: 'Cole', birth_date: '2012-05-05', rank_label: 'Red / Black', program_label: 'Taekwondo' },
    [SLOANE]: { location_id: 'waunakee', first_name: 'Sloane', last_name: 'Peck', birth_date: '2010-08-08', rank_label: '1st Degree Black Belt', program_label: 'Taekwondo' },
    [RED]: { location_id: 'waunakee', first_name: 'Rae', last_name: 'Cho', birth_date: '2013-03-03', rank_label: 'Red - Decided', program_label: 'Taekwondo' },
  };
  let seq = 0;
  const uid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const rosterRows = (eventId: string) => regs.filter(row => row.testing_event_id === eventId).map(row => ({ ...people[row.member_id], ...row }));
  const api: any = {
    marks, official, midterms, winners, regs,
    query: async (sql: string, params: unknown[] = []) => {
      if (/from member_rank_events/i.test(sql)) return { rows: [{ d: null }], rowCount: 1 };
      if (/from bookings b/i.test(sql) && /counts_toward_rank/i.test(sql)) return { rows: [{ n: 20 }], rowCount: 1 };
      if (/^\s*insert into testing_events/i.test(sql)) {
        const [name, held_on, location_id, price_cents] = params as any[];
        const row = { id: uid(), name, held_on, location_id, price_cents, status: 'planned' };
        events.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (/from testing_events where id/i.test(sql)) {
        const row = events.find(item => item.id === params[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/select id, location_id from members where id/i.test(sql)) {
        const personRow = people[params[0] as string];
        return { rows: personRow ? [{ id: params[0], location_id: personRow.location_id }] : [], rowCount: personRow ? 1 : 0 };
      }
      if (/^\s*insert into testing_registrations/i.test(sql)) {
        const [testing_event_id, member_id, next_rank, classes_at_registration, under_min_override] = params as any[];
        let row = regs.find(item => item.testing_event_id === testing_event_id && item.member_id === member_id);
        if (row) {
          if (next_rank) row.next_rank = next_rank;
          row.status = 'registered';
        } else {
          row = { id: uid(), testing_event_id, member_id, next_rank, score: null, paid: false, nominated: false, promoted: false, status: 'registered', classes_at_registration, under_min_override };
          regs.push(row);
        }
        return { rows: [row], rowCount: 1 };
      }
      if (/from testing_registrations r join members m/i.test(sql)) {
        const rows = rosterRows(String(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (/select id, member_id, next_rank, status, promoted from testing_registrations where id/i.test(sql)) {
        const row = regs.find(item => item.id === params[0] && item.testing_event_id === params[1]);
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }
      if (/^\s*update testing_registrations set/i.test(sql)) {
        const row = regs.find(item => item.id === params[0]);
        if (!row) return { rows: [], rowCount: 0 };
        for (const match of sql.matchAll(/(\w+) = \$(\d+)/g)) {
          if (match[1] !== 'id') row[match[1]] = params[Number(match[2]) - 1];
        }
        return { rows: [], rowCount: 1 };
      }
      if (/from testing_judge_marks/i.test(sql)) {
        const rows = marks.filter(item => item.testing_event_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (/^\s*insert into testing_judge_marks/i.test(sql)) {
        const [testing_event_id, testing_registration_id, judge_key, form, weapons, spar, top_form, top_weapons, top_sparring, top_attitude, note] = params as any[];
        let row = marks.find(item => item.testing_registration_id === testing_registration_id && item.judge_key === judge_key);
        const next = { testing_event_id, testing_registration_id, judge_key, form, weapons, spar, top_form, top_weapons, top_sparring, top_attitude, note };
        if (row) Object.assign(row, next);
        else { row = next; marks.push(row); }
        return { rows: [row], rowCount: 1 };
      }
      if (/from testing_official_scores/i.test(sql)) {
        const rows = official.filter(item => item.testing_event_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (/^\s*insert into black_belt_midterms/i.test(sql)) {
        const [member_id, midterm_on, form, weapons, spar, total, note, source_key, entry_hash, testing_registration_id, testing_event_id] = params as any[];
        let row = midterms.find(item => item.entry_hash === entry_hash);
        const next = { id: row?.id || uid(), member_id, midterm_on, form, weapons, spar, total, note, source_key, entry_hash, source: 'crm', testing_registration_id, testing_event_id, superseded_at: null };
        if (row) Object.assign(row, next, { id: row.id });
        else { row = next; midterms.push(row); }
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (/^\s*insert into testing_official_scores/i.test(sql)) {
        const [testing_registration_id, testing_event_id, form, weapons, spar, total, mode, finalized_by, midterm_id] = params as any[];
        let row = official.find(item => item.testing_registration_id === testing_registration_id);
        const next = { testing_registration_id, testing_event_id, form, weapons, spar, total, mode, finalized_by, midterm_id };
        if (row) Object.assign(row, next);
        else { row = next; official.push(row); }
        return { rows: [row], rowCount: 1 };
      }
      if (/^\s*delete from testing_award_winners/i.test(sql)) {
        const [eventId, award, rankGroup] = params as any[];
        for (let i = winners.length - 1; i >= 0; i--) {
          const row = winners[i];
          if (row.testing_event_id === eventId && row.award === award && row.rank_group === rankGroup) winners.splice(i, 1);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/from testing_award_winners/i.test(sql)) {
        const rows = winners.filter(item => item.testing_event_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (/^\s*insert into testing_award_winners/i.test(sql)) {
        const [testing_event_id, award, rank_group, testing_registration_id, finalized_by] = params as any[];
        let row = winners.find(item => item.testing_event_id === testing_event_id && item.award === award && item.rank_group === rank_group && item.testing_registration_id === testing_registration_id);
        if (!row) {
          row = { testing_event_id, award, rank_group, testing_registration_id, finalized_by };
          winners.push(row);
        }
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  api.connect = async () => ({ query: api.query, release() {} });
  return api as SqlPool & { marks: any[]; official: any[]; midterms: any[]; winners: any[]; regs: any[] };
}

async function openEvent(pool: SqlPool) {
  const created = await handleTestingEvents({
    method: 'POST', parts: ['v1', 'testing-events'], actor: actor('admin'),
    body: { name: 'Spring belt test', testOn: '2026-06-20', locationId: 'waunakee' }, pool, env: ON,
  });
  const eventId = (created.body as any).event.id as string;
  const roster = [
    [LUX, null], [ADA, 'Orange'], [BEN, 'Orange'], [NOA, 'Orange'], [CY, 'Camo - Recommended'],
    [RED, 'Red / Black'], [REMY, '1st Degree Black Belt'], [SLOANE, '2nd Degree Black Belt'],
  ] as const;
  const ids: Record<string, string> = {};
  for (const [memberId, nextRank] of roster) {
    const added = await handleTestingEvents({
      method: 'POST', parts: ['v1', 'testing-events', eventId, 'registrations'], actor: actor('admin'),
      body: { memberId, nextRank }, pool, env: ON,
    });
    ids[memberId] = (added.body as any).registration.id;
  }
  return { eventId, ids };
}

test('the score sheet route is recognized and the roster comes back rank then age', async () => {
  assert.equal(isTestingEventsPath('GET', ['v1', 'testing-events', 'x', 'score-sheet']), true);
  assert.equal(isTestingEventsPath('PUT', ['v1', 'testing-events', 'x', 'registrations', 'y', 'judge']), true);
  assert.equal(isTestingEventsPath('POST', ['v1', 'testing-events', 'x', 'registrations', 'y', 'official']), true);
  assert.equal(isTestingEventsPath('PUT', ['v1', 'testing-events', 'x', 'awards']), true);
  const pool = sheetPool();
  const { eventId } = await openEvent(pool);
  const res = await handleTestingEvents({
    method: 'GET', parts: ['v1', 'testing-events', eventId, 'score-sheet'], actor: actor('admin'), body: {}, pool, env: ON,
  });
  const names = (res.body as any).sheet.roster.map((row: { name: string }) => row.name);
  assert.deepEqual(names, ['Lux Patel', 'Ada Nguyen', 'Ben Ortiz', 'Noa Kim', 'Cy Park', 'Rae Cho', 'Remy Cole', 'Sloane Peck']);
  const sheet = (res.body as any).sheet;
  assert.equal(sheet.roster.find((row: { name: string }) => row.name === 'Noa Kim').missingDob, true);
  assert.equal(sheet.roster.find((row: { name: string }) => row.name === 'Ada Nguyen').sheet, 'color');
  assert.equal(sheet.roster.find((row: { name: string }) => row.name === 'Rae Cho').sheet, 'color');
  const remyRow = sheet.roster.find((row: { name: string }) => row.name === 'Remy Cole');
  assert.equal(remyRow.sheet, 'color');
  assert.equal(remyRow.blackBelt, false);
  assert.equal(remyRow.passMark, null);
  const sloaneRow = sheet.roster.find((row: { name: string }) => row.name === 'Sloane Peck');
  assert.equal(sloaneRow.sheet, 'rubric');
  assert.equal(sloaneRow.blackBelt, true);
  assert.equal(sloaneRow.passMark, 8);
  assert.equal(sheet.headJudge, true);
  assert.equal((res.body as any).charged, false);
});

test('judges score independently, color belts reject numbers, and outcomes do not promote', async () => {
  const pool = sheetPool() as any;
  const { eventId, ids } = await openEvent(pool);
  const lead = actor('staff', 'school_lead');
  const coach = actor('staff', 'coach');
  await assert.rejects(
    () => handleTestingEvents({
      method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[ADA], 'judge'],
      actor: coach, body: { form: 3, weapons: 1, spar: 2, topForm: true }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'color_belt',
  );
  assert.equal(pool.marks.length, 0);
  const ada = await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[ADA], 'judge'],
    actor: coach, body: { topForm: true, note: 'Clean form' }, pool, env: ON,
  });
  assert.equal((ada.body as any).persisted, true);
  assert.equal((ada.body as any).sheet.roster.find((row: { id: string }) => row.id === ids[ADA]).mine.topForm, true);
  assert.equal((ada.body as any).sheet.tallies, null);

  await assert.rejects(
    () => handleTestingEvents({
      method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[REMY], 'judge'],
      actor: coach, body: { form: 4, weapons: 2, spar: 2, topSparring: true }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'color_belt',
  );
  const remyPick = await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[REMY], 'judge'],
    actor: coach, body: { topSparring: true, topAttitude: true, note: 'Strong kick' }, pool, env: ON,
  });
  const remyMine = (remyPick.body as any).sheet.roster.find((row: { id: string }) => row.id === ids[REMY]);
  assert.equal(remyMine.sheet, 'color');
  assert.equal(remyMine.passMark, null);
  assert.equal(remyMine.mine.form, null);
  assert.equal(remyMine.mine.topSparring, true);

  await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'judge'],
    actor: coach, body: { form: 4, weapons: 2, spar: 2, topSparring: true }, pool, env: ON,
  });
  await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'judge'],
    actor: lead, body: { form: 2, weapons: 2, spar: 4, topForm: true }, pool, env: ON,
  });
  assert.equal(pool.marks.length, 4);
  const coachAgain = await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'judge'],
    actor: coach, body: { form: 4, weapons: 2, spar: 3, topSparring: true }, pool, env: ON,
  });
  assert.equal(pool.marks.filter((row: { testing_registration_id: string }) => row.testing_registration_id === ids[SLOANE]).length, 2);
  const headSheet = (await handleTestingEvents({
    method: 'GET', parts: ['v1', 'testing-events', eventId, 'score-sheet'], actor: lead, body: {}, pool, env: ON,
  })).body as any;
  const sloane = headSheet.sheet.roster.find((row: { id: string }) => row.id === ids[SLOANE]);
  assert.deepEqual(sloane.average, { form: 3, weapons: 2, spar: 4, total: 9 });
  assert.equal(sloane.judges.length, 2);
  assert.equal(sloane.passMark, 8);
  assert.equal(headSheet.sheet.roster.find((row: { id: string }) => row.id === ids[REMY]).sheet, 'color');
  assert.equal(headSheet.sheet.tallies[''].sparring.find((row: { registrationId: string }) => row.registrationId === ids[SLOANE]).votes, 1);
  assert.equal(coachAgain.body && (coachAgain.body as any).sheet.roster.find((row: { id: string }) => row.id === ids[SLOANE]).judges, null);

  const passed = await handleTestingEvents({
    method: 'PATCH', parts: ['v1', 'testing-events', eventId, 'registrations', ids[ADA]],
    actor: coach, body: { status: 'passed' }, pool, env: ON,
  });
  assert.equal((passed.body as any).registration.status, 'passed');
  assert.equal((passed.body as any).registration.promoted, false);
  assert.equal(pool.regs.find((row: { id: string }) => row.id === ids[ADA]).promoted, false);
  const missed = await handleTestingEvents({
    method: 'PATCH', parts: ['v1', 'testing-events', eventId, 'registrations', ids[BEN]],
    actor: coach, body: { status: 'not_passed' }, pool, env: ON,
  });
  assert.equal((missed.body as any).registration.status, 'not_passed');
  const absent = await handleTestingEvents({
    method: 'PATCH', parts: ['v1', 'testing-events', eventId, 'registrations', ids[NOA]],
    actor: coach, body: { status: 'no_show' }, pool, env: ON,
  });
  assert.equal((absent.body as any).registration.status, 'no_show');
  const back = await handleTestingEvents({
    method: 'PATCH', parts: ['v1', 'testing-events', eventId, 'registrations', ids[NOA]],
    actor: coach, body: { status: 'registered' }, pool, env: ON,
  });
  assert.equal((back.body as any).registration.status, 'registered');
  await assert.rejects(
    () => handleTestingEvents({
      method: 'PATCH', parts: ['v1', 'testing-events', eventId, 'registrations', ids[ADA]],
      actor: coach, body: { status: 'graduated' }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.status === 400,
  );
});

test('head judge average and override upsert one CRM midterm, and a refresh will not supersede it', async () => {
  const pool = sheetPool() as any;
  const { eventId, ids } = await openEvent(pool);
  const coach = actor('staff', 'coach');
  const lead = actor('staff', 'school_lead');
  const desk = actor('staff', 'front_desk');
  await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'judge'],
    actor: coach, body: { form: 4, weapons: 2, spar: 2 }, pool, env: ON,
  });
  await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'judge'],
    actor: lead, body: { form: 2, weapons: 2, spar: 4 }, pool, env: ON,
  });
  await assert.rejects(
    () => handleTestingEvents({
      method: 'POST', parts: ['v1', 'testing-events', eventId, 'registrations', ids[REMY], 'official'],
      actor: desk, body: { mode: 'average' }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  await assert.rejects(
    () => handleTestingEvents({
      method: 'POST', parts: ['v1', 'testing-events', eventId, 'registrations', ids[ADA], 'official'],
      actor: lead, body: { mode: 'average' }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'color_belt',
  );
  await assert.rejects(
    () => handleTestingEvents({
      method: 'POST', parts: ['v1', 'testing-events', eventId, 'registrations', ids[REMY], 'official'],
      actor: lead, body: { mode: 'average' }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'color_belt',
  );
  const averaged = await handleTestingEvents({
    method: 'POST', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'official'],
    actor: lead, body: { mode: 'average' }, pool, env: ON,
  });
  assert.equal(pool.midterms.length, 1);
  assert.equal(pool.midterms[0].source, 'crm');
  assert.equal(pool.midterms[0].total, 8);
  assert.equal(pool.midterms[0].testing_registration_id, ids[SLOANE]);
  assert.equal(pool.midterms[0].superseded_at, null);
  assert.equal((averaged.body as any).entryHash, pool.midterms[0].entry_hash);
  const official = (averaged.body as any).sheet.roster.find((row: { id: string }) => row.id === ids[SLOANE]).official;
  assert.equal(official.mode, 'average');
  assert.equal(official.passed, true);
  const overridden = await handleTestingEvents({
    method: 'POST', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'official'],
    actor: actor('admin'), body: { mode: 'override', form: 4, weapons: 2, spar: 4 }, pool, env: ON,
  });
  assert.equal(pool.midterms.length, 1);
  assert.equal(pool.midterms[0].total, 10);
  assert.equal(pool.midterms[0].id, (overridden.body as any).midtermId);
  assert.equal((overridden.body as any).sheet.roster.find((row: { id: string }) => row.id === ids[SLOANE]).official.mode, 'override');
  const gated = await handleTestingEvents({
    method: 'POST', parts: ['v1', 'testing-events', eventId, 'registrations', ids[SLOANE], 'official'],
    actor: lead, body: { mode: 'override', form: 4, weapons: 2, spar: 2 }, pool, env: { BELT_TESTING_ENABLED: '0' },
  });
  assert.equal((gated.body as any).disabled, true);
  assert.equal(pool.midterms.length, 1);
});

test('award tallies support a tie and a rank group, and a gated write saves nothing', async () => {
  const pool = sheetPool() as any;
  const { eventId, ids } = await openEvent(pool);
  const lead = actor('staff', 'school_lead');
  const coach = actor('staff', 'coach');
  await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[ADA], 'judge'],
    actor: coach, body: { topForm: true }, pool, env: ON,
  });
  await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[ADA], 'judge'],
    actor: lead, body: { topForm: true }, pool, env: ON,
  });
  await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[BEN], 'judge'],
    actor: coach, body: { topForm: true }, pool, env: ON,
  });
  const sheet = (await handleTestingEvents({
    method: 'GET', parts: ['v1', 'testing-events', eventId, 'score-sheet'], actor: lead, body: {}, pool, env: ON,
  })).body as any;
  const white = sheet.sheet.roster.find((row: { name: string }) => row.name === 'Ada Nguyen').rankGroup;
  const formVotes = sheet.sheet.tallies[''].form;
  assert.equal(formVotes[0].votes, 2);
  assert.equal(sheet.sheet.tallies[white].form.find((row: { registrationId: string }) => row.registrationId === ids[CY]), undefined);
  await assert.rejects(
    () => handleTestingEvents({
      method: 'PUT', parts: ['v1', 'testing-events', eventId, 'awards'],
      actor: coach, body: { award: 'form', rankGroup: '', registrationIds: [ids[ADA]] }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.status === 403,
  );
  await assert.rejects(
    () => handleTestingEvents({
      method: 'PUT', parts: ['v1', 'testing-events', eventId, 'awards'],
      actor: lead, body: { award: 'form', rankGroup: white, registrationIds: [ids[CY]] }, pool, env: ON,
    }),
    (err: unknown) => err instanceof CrmError && err.code === 'wrong_group',
  );
  const tied = await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'awards'],
    actor: lead, body: { award: 'form', rankGroup: '', registrationIds: [ids[ADA], ids[BEN]] }, pool, env: ON,
  });
  const winners = (tied.body as any).sheet.winners.filter((row: { award: string }) => row.award === 'form');
  assert.deepEqual(winners.map((row: { name: string }) => row.name).sort(), ['Ada Nguyen', 'Ben Ortiz']);
  const cleared = await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'awards'],
    actor: lead, body: { award: 'form', rankGroup: '', registrationIds: [ids[ADA]] }, pool, env: ON,
  });
  assert.equal((cleared.body as any).sheet.winners.filter((row: { award: string; rankGroup: string }) => row.award === 'form' && row.rankGroup === '').length, 1);
  const gated = await handleTestingEvents({
    method: 'PUT', parts: ['v1', 'testing-events', eventId, 'registrations', ids[BEN], 'judge'],
    actor: coach, body: { topWeapons: true }, pool, env: { BELT_TESTING_ENABLED: '0' },
  });
  assert.equal((gated.body as any).disabled, true);
  assert.equal(pool.marks.some((row: { top_weapons: boolean }) => row.top_weapons === true), false);
});

test('migration 149 enables RLS, tags CRM midterms, and adds no flag', () => {
  const sql = readFileSync(join(root, '../migrations/149_judges_testing_score_sheet.sql'), 'utf8');
  assert.match(sql, /create table if not exists testing_judge_marks/i);
  assert.match(sql, /create table if not exists testing_official_scores/i);
  assert.match(sql, /create table if not exists testing_award_winners/i);
  assert.match(sql, /source in \('firebase', 'crm'\)/);
  assert.equal((sql.match(/enable row level security/gi) || []).length, 3);
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/delete from/i.test(sql), false);
  const refresh = readFileSync(join(root, '../src/midterm-refresh.ts'), 'utf8');
  assert.match(refresh, /row\.source === 'crm'/);
  assert.match(refresh, /source = 'firebase'/);
  const ui = readFileSync(join(root, '../ui/judge-sheet.js'), 'utf8');
  assert.match(ui, /Top Traditional Form/);
  assert.match(ui, /Top Black Belt Attitude/);
  assert.match(ui, /lvlupJudgeSheetQueueV1/);
  const staff = readFileSync(join(root, '../ui/staff.js'), 'utf8');
  assert.match(staff, /Open score sheet/);
  assert.match(staff, /data-act="bt-promote"/);
});

test('the touch sheet renders fake students and keeps a tap when the queue replaces itself', () => {
  const store = new Map<string, string>();
  const sandbox: Record<string, unknown> = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
    },
  };
  vm.runInNewContext(readFileSync(join(root, '../ui/judge-sheet.js'), 'utf8'), sandbox);
  const api = sandbox.CrmJudgeSheet as {
    sample: (options: { view: string }) => any;
    applyTap: (model: any, tap: any) => any;
    render: (model: any) => string;
    enqueue: (item: { key: string; body: unknown }) => number;
    readQueue: () => Array<{ key: string; body: { form: number } }>;
  };
  const judge = api.sample({ view: 'judge' });
  const judgeHtml = api.render(judge);
  assert.ok(judgeHtml.indexOf('Ada Nguyen') < judgeHtml.indexOf('Ben Ortiz'));
  assert.ok(judgeHtml.indexOf('Cy Park') < judgeHtml.indexOf('Noa Kim'));
  assert.ok(judgeHtml.indexOf('Remy Cole') < judgeHtml.indexOf('Sloane Peck'));
  assert.match(judgeHtml, /Age not on file/);
  assert.match(judgeHtml, /Top Traditional Form/);
  assert.match(judgeHtml, /Top Black Belt Attitude/);
  assert.match(judgeHtml, /title="Passing 9\/8"/);
  assert.match(judgeHtml, />9\/10</);
  const ada = judgeHtml.split('Ben Ortiz')[0];
  assert.equal(ada.includes('Form 0'), false);
  const remyCard = judgeHtml.split('Remy Cole')[1].split('Quinn Adler')[0];
  assert.equal(remyCard.includes('data-part='), false);
  assert.match(remyCard, /data-act="js-award"/);
  const sloaneCard = judgeHtml.split('Sloane Peck')[1].split('Ellis Ward')[0];
  assert.match(sloaneCard, /data-act="js-score" data-id="r-sloane" data-part="form"/);
  assert.match(sloaneCard, /data-part="weapons"/);
  assert.match(sloaneCard, /data-part="spar"/);
  assert.equal(judgeHtml.includes('class="js-note"'), false);
  const opened = api.applyTap(judge, { type: 'expand', id: 'r-remy' });
  assert.match(api.render(opened), /class="js-note"/);
  assert.match(api.render(opened), /Strong kick/);
  const closed = api.applyTap(opened, { type: 'expand', id: 'r-remy' });
  assert.equal(api.render(closed).includes('class="js-note"'), false);
  const picked = api.applyTap(judge, { type: 'award', id: 'r-ben', award: 'weapons' });
  assert.equal(picked.sheet.roster.find((row: { id: string }) => row.id === 'r-ben').mine.topWeapons, true);
  const scored = api.applyTap(picked, { type: 'score', id: 'r-ada', part: 'form', value: 4 });
  assert.equal(scored.sheet.roster.find((row: { id: string }) => row.id === 'r-ada').mine.form, null);
  const redBlack = api.applyTap(scored, { type: 'score', id: 'r-remy', part: 'form', value: 1 });
  assert.equal(redBlack.sheet.roster.find((row: { id: string }) => row.id === 'r-remy').mine.form, null);
  const degree = api.applyTap(redBlack, { type: 'score', id: 'r-sloane', part: 'form', value: 1 });
  assert.equal(degree.sheet.roster.find((row: { id: string }) => row.id === 'r-sloane').mine.form, 1);
  const passed = api.applyTap(degree, { type: 'outcome', id: 'r-ada', status: 'passed' });
  const adaRow = passed.sheet.roster.find((row: { id: string }) => row.id === 'r-ada');
  assert.equal(adaRow.status, 'passed');
  assert.equal(adaRow.promoted, false);
  const asking = api.applyTap(passed, { type: 'confirm', id: 'r-ada' });
  assert.equal(asking.confirmId, 'r-ada');
  assert.equal(asking.sheet.roster.find((row: { id: string }) => row.id === 'r-ada').promoted, false);
  assert.match(api.render(asking), /Confirm promotion/);
  assert.match(api.render(asking), /Marking Passed does not promote/);
  const headHtml = api.render(api.sample({ view: 'head' }));
  assert.equal(headHtml.includes('pass 7/10'), false);
  assert.match(headHtml, /pass 8\/10/);
  assert.match(headHtml, /Final awards/);
  assert.match(headHtml, /Remy Cole, Sloane Peck/);
  assert.match(headHtml, /Use avg 9\/10/);
  assert.equal(headHtml.includes('data-act="js-override" data-id="r-remy"'), false);
  assert.match(headHtml, /data-act="js-override" data-id="r-sloane"/);
  assert.match(headHtml, /data-act="js-winner"/);
  api.enqueue({ key: 'judge:r-remy', body: { form: 1 } });
  api.enqueue({ key: 'judge:r-remy', body: { form: 4 } });
  const queued = api.readQueue();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].body.form, 4);
  const callScheme = ['t', 'e', 'l', ':'].join('');
  const textScheme = ['s', 'm', 's', ':'].join('');
  assert.equal(judgeHtml.includes(callScheme), false);
  assert.equal(headHtml.includes(textScheme), false);
});
