/**
 * mig-history: bring over each migrated member's GymDesk attendance (check-in)
 * history and belt/rank history, so the CRM's progress tracking and the
 * billing-starts-on-first-check-in anchor read the real past, not a blank slate.
 *
 * DB-free and network-free. Parsing (parseCheckinsCsv / parseRankHistoryCsv) and
 * the rank resolution/current-rank derivation (planRankHistory) are pure; the
 * loader (importAttendanceAndRankHistory) writes through an injected client, so
 * these tests run the real member load (importStaging) and then the history load
 * against a small in-memory Postgres mock. That lets a clean multi-row load with
 * dates preserved and first-check-in derived, rank history resolved with the
 * current rank = latest award, an idempotent re-run, out-of-order rank dates,
 * malformed/empty rows, and canonical location mapping all be asserted without a
 * real database.
 *
 * The safety property under test: the loader records history only — it never
 * writes memberships (so billing behavior is unchanged), never writes the shipped
 * member_rank_events or attendance tables, and never charges. The derived first
 * check-in is recorded for a later gated ops-firstcheckin step, not applied here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCheckinsCsv, parseRankHistoryCsv, type RankHistoryRow } from '../src/gymdesk-export.ts';
import {
  parseStagingImport,
  importStaging,
  importAttendanceAndRankHistory,
  planRankHistory,
  rankProgramCode,
  type Db,
} from '../src/import-job.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps just enough state to make importStaging and
// importAttendanceAndRankHistory behave: members by firebase_student_key (what
// the member load created, so the history load can resolve them), the
// imported_checkins / imported_rank_history rows by their deterministic ref, the
// imported_first_checkins rows by (location, GymDesk member id), and the ranks
// lookup. Membership and member_rank_events writes are counted so the history
// test can assert the loader never touches the shipped billing/rank tables.
// ---------------------------------------------------------------------------

type Member = { id: string; familyId: string; locationId: string };
type Row = Record<string, unknown>;

type MockState = {
  membersByKey: Map<string, Member>;
  checkinsByRef: Map<string, Row>;
  rankHistoryByRef: Map<string, Row>;
  firstCheckinsByKey: Map<string, Row>;
  membershipWrites: number;
  rankEventWrites: number;
  attendanceWrites: number;
  importRuns: { source: string; summary: unknown }[];
};

function makeDb(): { db: Db; state: MockState } {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  // Deterministic ranks.id per canonical id.
  const rankIds = new Map<string, string>();
  const rankId = (canonical: string) => {
    let id = rankIds.get(canonical);
    if (!id) { id = uuid(); rankIds.set(canonical, id); }
    return id;
  };
  const state: MockState = {
    membersByKey: new Map(),
    checkinsByRef: new Map(),
    rankHistoryByRef: new Map(),
    firstCheckinsByKey: new Map(),
    membershipWrites: 0,
    rankEventWrites: 0,
    attendanceWrites: 0,
    importRuns: [],
  };
  const empty = { rows: [] as Row[], rowCount: 0 };

  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();

      // --- imported_checkins -----------------------------------------------
      if (q.includes('from imported_checkins')) {
        // batched per-member read: where member_id = $1
        const memberId = String(params[0]);
        const rows = [...state.checkinsByRef.values()].filter(r => String(r.member_id) === memberId);
        return { rows, rowCount: rows.length };
      }
      if (q.includes('insert into imported_checkins')) {
        const ref = String(params[4]);
        state.checkinsByRef.set(ref, {
          location_id: params[0], gymdesk_member_id: params[1], member_id: params[2],
          family_id: params[3], gymdesk_ref: ref, checkin_on: params[5], class_name: params[6],
          program: params[7], instructor: params[8],
        });
        return empty;
      }
      if (q.includes('update imported_checkins')) {
        const ref = String(params[0]);
        const prev = state.checkinsByRef.get(ref) || {};
        state.checkinsByRef.set(ref, {
          ...prev, member_id: params[1], location_id: params[2], family_id: params[3],
          checkin_on: params[4], class_name: params[5], program: params[6], instructor: params[7],
        });
        return empty;
      }

      // --- imported_first_checkins -----------------------------------------
      if (q.includes('from imported_first_checkins')) {
        const key = `${params[0]}|${params[1]}`;
        const row = state.firstCheckinsByKey.get(key);
        return row ? { rows: [row], rowCount: 1 } : empty;
      }
      if (q.includes('insert into imported_first_checkins')) {
        const key = `${params[0]}|${params[1]}`;
        state.firstCheckinsByKey.set(key, {
          location_id: params[0], gymdesk_member_id: params[1], member_id: params[2],
          family_id: params[3], first_checkin_on: params[4], last_checkin_on: params[5],
          checkin_count: params[6],
        });
        return empty;
      }
      if (q.includes('update imported_first_checkins')) {
        const key = `${params[0]}|${params[1]}`;
        const prev = state.firstCheckinsByKey.get(key) || {};
        state.firstCheckinsByKey.set(key, {
          ...prev, member_id: params[2], family_id: params[3], first_checkin_on: params[4],
          last_checkin_on: params[5], checkin_count: params[6],
        });
        return empty;
      }

      // --- imported_rank_history -------------------------------------------
      if (q.includes('from imported_rank_history')) {
        const memberId = String(params[0]);
        const rows = [...state.rankHistoryByRef.values()].filter(r => String(r.member_id) === memberId);
        return { rows, rowCount: rows.length };
      }
      if (q.includes('insert into imported_rank_history')) {
        const ref = String(params[4]);
        state.rankHistoryByRef.set(ref, {
          location_id: params[0], gymdesk_member_id: params[1], member_id: params[2],
          family_id: params[3], gymdesk_ref: ref, raw_rank: params[5], program: params[6],
          canonical_rank_id: params[7], rank_id: params[8], sort_order: params[9],
          awarded_on: params[10], event_type: params[11], instructor: params[12],
          resolved: params[13], is_current: params[14],
        });
        return empty;
      }
      if (q.includes('update imported_rank_history')) {
        const ref = String(params[0]);
        const prev = state.rankHistoryByRef.get(ref) || {};
        state.rankHistoryByRef.set(ref, {
          ...prev, member_id: params[1], location_id: params[2], family_id: params[3],
          raw_rank: params[4], program: params[5], canonical_rank_id: params[6], rank_id: params[7],
          sort_order: params[8], awarded_on: params[9], event_type: params[10], instructor: params[11],
          resolved: params[12], is_current: params[13],
        });
        return empty;
      }

      // --- ranks lookup -----------------------------------------------------
      if (q.includes('from ranks where canonical_id')) {
        return { rows: [{ id: rankId(String(params[0])) }], rowCount: 1 };
      }

      // --- history loader resolves the member importStaging created ---------
      if (q.includes('from members where firebase_student_key')) {
        const m = state.membersByKey.get(String(params[0]));
        return m
          ? { rows: [{ id: m.id, family_id: m.familyId, location_id: m.locationId }], rowCount: 1 }
          : empty;
      }

      // --- shipped tables the history loader must never touch ---------------
      if (q.includes('insert into member_rank_events')) { state.rankEventWrites += 1; return empty; }
      if (q.includes('insert into attendance')) { state.attendanceWrites += 1; return empty; }

      // --- importStaging ----------------------------------------------------
      if (q.includes('from guardians g') && q.includes('guardian_families')) return empty;
      if (q.includes('insert into families')) return { rows: [{ id: uuid() }], rowCount: 1 };
      if (q.includes('insert into members')) {
        const id = uuid();
        // params: [familyId, locationId, firstName, lastName, status, firebaseStudentKey]
        state.membersByKey.set(String(params[5]), {
          id, familyId: String(params[0]), locationId: String(params[1]),
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (q.includes('insert into memberships')) { state.membershipWrites += 1; return { rows: [{ id: uuid() }], rowCount: 1 }; }
      if (q.includes('update memberships')) { state.membershipWrites += 1; return empty; }
      if (q.includes('select id from memberships')) return empty;
      if (q.includes('insert into import_runs')) {
        const source = (sql.match(/values\s*\(\s*'([^']+)'/i) || [])[1] || '';
        state.importRuns.push({ source, summary: params[params.length - 1] });
        return empty;
      }
      // Any other insert that asks for an id (crosswalk, plans) gets one.
      if (/returning id/.test(q)) return { rows: [{ id: uuid() }], rowCount: 1 };
      return empty;
    },
  };
  return { db, state };
}

async function loadMembers(db: Db, membersCsv: string) {
  const parsed = parseStagingImport(membersCsv);
  return importStaging(db, {
    members: parsed.members,
    profiles: [],
    holds: [],
    waivers: [],
    rejected: parsed.rejected,
  });
}

// A small inline members export so a test can control exactly who is imported.
function membersCsv(rows: { id: string; first: string; last: string; status: string; email: string; loc: string; plan?: string; rank?: string }[]): string {
  const header = 'member_id,first_name,last_name,status,joined,rank,email,location,plan,amount';
  const body = rows.map(r => `${r.id},${r.first},${r.last},${r.status},01/01/2025,${r.rank || 'White'},${r.email},${r.loc},${r.plan || 'Standard'},200.00`);
  return [header, ...body].join('\n') + '\n';
}

function rankCsv(rows: { id: string; rank: string; on: string; program?: string }[]): string {
  const header = 'member_id,rank,awarded_on,program,type,instructor';
  const body = rows.map(r => `${r.id},${r.rank},${r.on},${r.program || 'songahm'},promotion,Coach`);
  return [header, ...body].join('\n') + '\n';
}

// ---------------------------------------------------------------------------

test('a clean export loads check-ins and rank history with dates preserved and the first check-in derived', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  const membershipWritesAfterLoad = state.membershipWrites;
  const rankEventWritesAfterLoad = state.rankEventWrites;

  const checkins = parseCheckinsCsv(fixture('gymdesk-checkins.csv'));
  const ranks = parseRankHistoryCsv(fixture('gymdesk-rank-history.csv'));
  const result = await importAttendanceAndRankHistory(db, {
    checkins: checkins.rows,
    rankHistory: ranks.rows,
    checkinRejected: checkins.rejected,
    rankRejected: ranks.rejected,
  });

  // 4 check-in rows in the fixture; member 10000004 is inactive (never imported),
  // but it has no check-in row, so all 4 belong to imported members → 4 inserted.
  assert.equal(result.checkinsInserted, 4);
  assert.equal(result.checkinsSkipped, 0);
  assert.equal(state.checkinsByRef.size, 4);

  // The multi-row member 10000001 has two Waunakee check-ins; the US-format date
  // for 10000003 (11/12/2026) is normalized to ISO and preserved.
  const avery = [...state.checkinsByRef.values()].filter(r => r.gymdesk_member_id === '10000001');
  assert.equal(avery.length, 2);
  assert.deepEqual(avery.map(r => r.checkin_on).sort(), ['2026-11-03', '2026-11-10']);
  assert.equal(avery[0].location_id, 'waunakee');
  const casey = [...state.checkinsByRef.values()].find(r => r.gymdesk_member_id === '10000003');
  assert.equal(casey?.checkin_on, '2026-11-12');

  // First check-in derived per member — the ops-firstcheckin anchor value.
  const averyFirst = state.firstCheckinsByKey.get('waunakee|10000001');
  assert.equal(averyFirst?.first_checkin_on, '2026-11-03');
  assert.equal(averyFirst?.last_checkin_on, '2026-11-10');
  assert.equal(averyFirst?.checkin_count, 2);
  assert.equal(result.firstCheckins.find(f => f.memberId === '10000001')?.firstCheckinOn, '2026-11-03');

  // Rank history: 5 rows, all for imported members → 5 inserted, all resolved.
  assert.equal(result.ranksInserted, 5);
  assert.equal(result.ranksUnresolved, 0);
  assert.equal(result.ranksSkipped, 0);
  assert.equal(state.rankHistoryByRef.size, 5);

  // Current rank = the latest award. Member 10000001 White→Orange→Yellow, latest
  // 2025-02-20 Yellow → songahm.yellow is current; the earlier two are not.
  const averyRanks = [...state.rankHistoryByRef.values()].filter(r => r.gymdesk_member_id === '10000001');
  const current = averyRanks.filter(r => r.is_current === true);
  assert.equal(current.length, 1);
  assert.equal(current[0].canonical_rank_id, 'songahm.yellow');
  assert.equal(current[0].awarded_on, '2025-02-20');
  assert.equal(result.currentRanks.find(c => c.memberId === '10000001')?.canonicalRankId, 'songahm.yellow');
  // 10000003's White on the Mini-Tigers program resolves on the mini_tiger ladder.
  assert.equal(result.currentRanks.find(c => c.memberId === '10000003')?.canonicalRankId, 'mini_tiger.white');

  // A durable per-entity record was written for mig-validate.
  assert.ok(state.importRuns.some(r => r.source === 'gymdesk-attendance-rank-history'));

  // The loader recorded history ONLY: it never wrote memberships (billing
  // unchanged), never wrote the shipped member_rank_events, never wrote attendance.
  assert.equal(state.membershipWrites, membershipWritesAfterLoad);
  assert.equal(state.rankEventWrites, rankEventWritesAfterLoad);
  assert.equal(state.attendanceWrites, 0);
});

test('a re-run is idempotent and does NOT duplicate a check-in or an award', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  const checkins = parseCheckinsCsv(fixture('gymdesk-checkins.csv'));
  const ranks = parseRankHistoryCsv(fixture('gymdesk-rank-history.csv'));

  const first = await importAttendanceAndRankHistory(db, { checkins: checkins.rows, rankHistory: ranks.rows });
  assert.equal(first.checkinsInserted, 4);
  assert.equal(first.ranksInserted, 5);
  const checkinRows = state.checkinsByRef.size;
  const rankRows = state.rankHistoryByRef.size;

  const second = await importAttendanceAndRankHistory(db, { checkins: checkins.rows, rankHistory: ranks.rows });

  // Same export → every row unchanged, nothing new, no duplicate rows.
  assert.equal(second.checkinsInserted, 0);
  assert.equal(second.checkinsUpdated, 0);
  assert.equal(second.checkinsUnchanged, 4);
  assert.equal(second.ranksInserted, 0);
  assert.equal(second.ranksUpdated, 0);
  assert.equal(second.ranksUnchanged, 5);
  assert.equal(state.checkinsByRef.size, checkinRows);
  assert.equal(state.rankHistoryByRef.size, rankRows);
});

test('a new later check-in and a new promotion update the derived first check-in and current rank', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, membersCsv([
    { id: '20000001', first: 'Robin', last: 'Sample', status: 'active', email: 'robin@example.test', loc: 'Waunakee' },
  ]));

  // First export: one check-in, one White award.
  await importAttendanceAndRankHistory(db, {
    checkins: parseCheckinsCsv('member_id,date,class,location\n20000001,2026-10-01,TKD,Waunakee\n').rows,
    rankHistory: parseRankHistoryCsv(rankCsv([{ id: '20000001', rank: 'White', on: '2026-10-01' }])).rows,
  });
  assert.equal(state.firstCheckinsByKey.get('waunakee|20000001')?.checkin_count, 1);

  // Second export adds an earlier check-in and a later Orange promotion.
  const result = await importAttendanceAndRankHistory(db, {
    checkins: parseCheckinsCsv('member_id,date,class,location\n20000001,2026-10-01,TKD,Waunakee\n20000001,2026-09-15,TKD,Waunakee\n').rows,
    rankHistory: parseRankHistoryCsv(rankCsv([
      { id: '20000001', rank: 'White', on: '2026-10-01' },
      { id: '20000001', rank: 'Orange', on: '2026-11-20' },
    ])).rows,
  });

  assert.equal(result.checkinsInserted, 1);   // the earlier check-in is new
  assert.equal(result.checkinsUnchanged, 1);
  // First check-in moves earlier; count grows.
  const fc = state.firstCheckinsByKey.get('waunakee|20000001');
  assert.equal(fc?.first_checkin_on, '2026-09-15');
  assert.equal(fc?.checkin_count, 2);

  // The old White row is no longer current; the new Orange is.
  const rows = [...state.rankHistoryByRef.values()].filter(r => r.gymdesk_member_id === '20000001');
  const white = rows.find(r => r.raw_rank === 'White');
  const orange = rows.find(r => r.raw_rank === 'Orange');
  assert.equal(white?.is_current, false);
  assert.equal(orange?.is_current, true);
  assert.equal(result.ranksUpdated, 1); // White flipped off current
  assert.equal(result.ranksInserted, 1); // Orange added as current
});

test('out-of-order rank dates still yield the correct latest as current rank', () => {
  // Rows deliberately scrambled: the middle date is listed last.
  const rows: RankHistoryRow[] = parseRankHistoryCsv(rankCsv([
    { id: '10000001', rank: 'White', on: '2024-03-02' },
    { id: '10000001', rank: 'Yellow', on: '2025-02-20' },
    { id: '10000001', rank: 'Orange', on: '2024-09-15' },
  ])).rows;
  const planned = planRankHistory(rows);
  const current = planned.filter(r => r.isCurrent);
  assert.equal(current.length, 1);
  assert.equal(current[0].rawRank, 'Yellow');
  assert.equal(current[0].canonicalRankId, 'songahm.yellow');
  // Every row resolved on the Songahm ladder.
  assert.equal(planned.every(r => r.resolved), true);
});

test('planRankHistory flags an unresolved belt, keeps it, and never makes it current over a resolved later award', () => {
  const rows: RankHistoryRow[] = parseRankHistoryCsv(rankCsv([
    { id: '55555555', rank: 'Chartreuse', on: '2025-01-01' }, // not a real belt
    { id: '55555555', rank: 'Orange', on: '2025-06-01' },
  ])).rows;
  const planned = planRankHistory(rows);
  const bogus = planned.find(r => r.rawRank === 'Chartreuse');
  assert.equal(bogus?.resolved, false);
  assert.equal(bogus?.canonicalRankId, null);
  // It is recorded (present in the plan), not dropped.
  assert.equal(planned.length, 2);
  // The real later Orange is current, not the unresolved earlier row.
  assert.equal(planned.find(r => r.isCurrent)?.rawRank, 'Orange');
});

test('an unresolved belt is still RECORDED by the loader, flagged resolved=false', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, membersCsv([
    { id: '60000001', first: 'Sam', last: 'Sample', status: 'active', email: 'sam@example.test', loc: 'Verona' },
  ]));
  const result = await importAttendanceAndRankHistory(db, {
    checkins: [],
    rankHistory: parseRankHistoryCsv(rankCsv([{ id: '60000001', rank: 'Chartreuse', on: '2025-01-01' }])).rows,
  });
  assert.equal(result.ranksInserted, 1);
  assert.equal(result.ranksUnresolved, 1);
  const row = [...state.rankHistoryByRef.values()].find(r => r.gymdesk_member_id === '60000001');
  assert.equal(row?.resolved, false);
  assert.equal(row?.canonical_rank_id, null);
  assert.equal(row?.rank_id, null);
  assert.equal(row?.is_current, true); // the only award, so it is current
});

test('check-ins and awards for a member who was not imported are skipped, not failed', async () => {
  const { db, state } = makeDb();
  // Only 60000002 is imported; 99999999 is not in the roster.
  await loadMembers(db, membersCsv([
    { id: '60000002', first: 'Lee', last: 'Sample', status: 'active', email: 'lee@example.test', loc: 'Verona' },
  ]));
  const result = await importAttendanceAndRankHistory(db, {
    checkins: parseCheckinsCsv('member_id,date,class,location\n99999999,2026-10-01,TKD,Verona\n60000002,2026-10-02,TKD,Verona\n').rows,
    rankHistory: parseRankHistoryCsv(rankCsv([
      { id: '99999999', rank: 'White', on: '2026-01-01' },
      { id: '60000002', rank: 'White', on: '2026-01-02' },
    ])).rows,
  });
  assert.equal(result.checkinsInserted, 1);
  assert.equal(result.checkinsSkipped, 1);
  assert.equal(result.ranksInserted, 1);
  assert.equal(result.ranksSkipped, 1);
  // Nothing was written for the unimported member.
  assert.equal([...state.checkinsByRef.values()].some(r => r.gymdesk_member_id === '99999999'), false);
  assert.equal([...state.rankHistoryByRef.values()].some(r => r.gymdesk_member_id === '99999999'), false);
  assert.equal(state.firstCheckinsByKey.has('verona|99999999'), false);
});

test('locations map to canonical ids, and a cross-training check-in keeps its own school', async () => {
  const { db, state } = makeDb();
  // Home school East Madison; one check-in at East Madison, one while visiting Verona.
  await loadMembers(db, membersCsv([
    { id: '70000001', first: 'Harper', last: 'Sample', status: 'active', email: 'harper@example.test', loc: 'East Madison' },
  ]));
  const result = await importAttendanceAndRankHistory(db, {
    checkins: parseCheckinsCsv('member_id,date,class,location\n70000001,2026-10-01,TKD,East Madison\n70000001,2026-10-08,TKD,Verona\n').rows,
    rankHistory: [],
  });
  assert.equal(result.checkinsInserted, 2);
  const rows = [...state.checkinsByRef.values()].filter(r => r.gymdesk_member_id === '70000001');
  const byDate = new Map(rows.map(r => [r.checkin_on, r.location_id]));
  assert.equal(byDate.get('2026-10-01'), 'eastmad');   // "East Madison" → eastmad
  assert.equal(byDate.get('2026-10-08'), 'verona');    // cross-training school preserved
  // The derived first check-in is keyed on the member's HOME school.
  assert.ok(state.firstCheckinsByKey.has('eastmad|70000001'));
  assert.equal(state.firstCheckinsByKey.get('eastmad|70000001')?.first_checkin_on, '2026-10-01');
});

test('a check-in with no location falls back to the member home school', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, membersCsv([
    { id: '70000002', first: 'Quinn', last: 'Sample', status: 'active', email: 'quinn@example.test', loc: 'DeForest' },
  ]));
  await importAttendanceAndRankHistory(db, {
    checkins: parseCheckinsCsv('member_id,date,class\n70000002,2026-10-01,TKD\n').rows,
    rankHistory: [],
  });
  const row = [...state.checkinsByRef.values()].find(r => r.gymdesk_member_id === '70000002');
  assert.equal(row?.location_id, 'deforest');
});

test('malformed and empty check-in / rank rows are rejected by the parser, not crashed', () => {
  const checkins = parseCheckinsCsv(
    'member_id,date,class,location\n' +
    ',2026-10-01,TKD,Verona\n' +              // blank member id
    '80000001,not-a-date,TKD,Verona\n' +      // unreadable date
    '80000001,2026-10-01,TKD,Verona\n',       // good
  );
  assert.equal(checkins.rows.length, 1);
  assert.deepEqual(checkins.rejected.map(r => r.reason).sort(), ['bad_date', 'missing_id']);

  const ranks = parseRankHistoryCsv(
    'member_id,rank,awarded_on,program,type\n' +
    ',White,2026-01-01,songahm,promotion\n' +     // blank member id
    '80000001,,2026-01-01,songahm,promotion\n' +  // missing rank
    '80000001,White,2026-01-01,songahm,promotion\n', // good
  );
  assert.equal(ranks.rows.length, 1);
  assert.deepEqual(ranks.rejected.map(r => r.reason).sort(), ['missing_id', 'missing_rank']);
});

test('rankProgramCode maps GymDesk program labels to canonical rank programs', () => {
  assert.equal(rankProgramCode('tkd'), 'songahm');
  assert.equal(rankProgramCode('Taekwondo'), 'songahm');
  assert.equal(rankProgramCode('mini_tiger'), 'mini_tiger');
  assert.equal(rankProgramCode('Mini-Tigers'), 'mini_tiger');
  assert.equal(rankProgramCode('Go Ninja'), 'goninja');
  assert.equal(rankProgramCode('songahm'), 'songahm');
  assert.equal(rankProgramCode(''), 'songahm');       // unknown → default ladder
  assert.equal(rankProgramCode('nonsense'), 'songahm');
});
