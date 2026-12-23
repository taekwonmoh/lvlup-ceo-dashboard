/**
 * Member rank & belt system (member rank & belt system). DB-free and network-free.
 *
 * Two halves:
 *   - The PURE catalog (ranksFor / rankByKey / rankDelta / projectedTestDate): the
 *     three belt systems come back ordered with the visual descriptors the member
 *     app renders (stripes 1–4 and stars 1–5 on the black-belt degrees, the Rec/Dec
 *     split and Red/Black on taekwondo, the animal+pattern on tigers, the star color
 *     on mini tigers), and the projected test date follows the per-program cycle.
 *   - The HANDLERS (submit/confirm/getMemberRank) through an injected in-memory
 *     Postgres mock: a member self-report within ±2 lands pending and does NOT move
 *     the verified rank; a ±3 jump is rejected rank_change_too_large; staff confirm
 *     sets the verified rank; a member cannot act on another member's id; the write
 *     refuses while the gate is off; a card/phone payload is rejected. Nothing here
 *     charges a card or touches a gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BELT_SYSTEMS,
  confirmRankChange,
  getMemberRank,
  isRankPath,
  MAX_SELF_DELTA,
  projectedTestDate,
  rankByKey,
  rankDelta,
  rankIndex,
  ranksFor,
  submitRankCorrection,
  testingCycleWeeks,
} from '../src/rank.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// ===========================================================================
// Part A — the pure catalog
// ===========================================================================

test('isRankPath matches only the three rank routes', () => {
  assert.equal(isRankPath('GET', ['v1', 'members', 'abc', 'rank']), true);
  assert.equal(isRankPath('POST', ['v1', 'members', 'abc', 'rank', 'correct']), true);
  assert.equal(isRankPath('POST', ['v1', 'rank-requests', 'r1', 'confirm']), true);
  assert.equal(isRankPath('GET', ['v1', 'members', 'abc', 'rank', 'correct']), false);
  assert.equal(isRankPath('POST', ['v1', 'members', 'abc', 'rank']), false);
  assert.equal(isRankPath('DELETE', ['v1', 'rank-requests', 'r1', 'confirm']), false);
  assert.equal(isRankPath('GET', ['v1', 'members', 'abc']), false);
});

test('taekwondo ladder: ordered, with Rec/Dec, Red/Black, stripes 1-4, stars 1-5', () => {
  const tk = ranksFor('taekwondo');
  // indices are 0-based and contiguous
  tk.forEach((r, i) => assert.equal(r.index, i));
  // White/Orange/Yellow are single solid ranks
  assert.deepEqual(tk.slice(0, 3).map(r => r.key), ['white', 'orange', 'yellow']);
  // Camo splits into Recommended (solid) then Decided (black stripe)
  const camoR = rankByKey('taekwondo', 'camo_recommended')!;
  const camoD = rankByKey('taekwondo', 'camo_decided')!;
  assert.equal(camoR.recommended, true);
  assert.equal(camoR.decided, false);
  assert.equal(camoD.decided, true);
  assert.equal(camoD.index, camoR.index + 1);
  // Red/Black
  const rb = rankByKey('taekwondo', 'red_black')!;
  assert.equal(rb.redblack, true);
  // 1st–4th Degree carry gold STRIPES 1..4, no stars
  for (let n = 1; n <= 4; n++) {
    const r = rankByKey('taekwondo', `bb${n}`)!;
    assert.equal(r.degree, n);
    assert.equal(r.stripeCount, n);
    assert.equal(r.starCount, null);
  }
  // 5th–9th Degree carry gold STARS 1..5, no stripes
  for (let n = 5; n <= 9; n++) {
    const r = rankByKey('taekwondo', `bb${n}`)!;
    assert.equal(r.degree, n);
    assert.equal(r.stripeCount, null);
    assert.equal(r.starCount, n - 4);
  }
  // 25 ranks total: 3 + 6*2 + 1 (red/black) + 9 degrees
  assert.equal(tk.length, 25);
});

test('tigers ladder: nine ranks, each an animal mascot + patterned name', () => {
  const tigers = ranksFor('tigers');
  assert.equal(tigers.length, 9);
  assert.equal(tigers[0].mascot, 'Turtle');
  assert.equal(tigers[0].pattern, 'Ara');
  assert.equal(tigers[0].name, 'Turtle / Ara');
  assert.equal(tigers[8].mascot, 'Panther');
  assert.equal(tigers[8].pattern, 'Baron');
  // every tiger rank carries both a mascot and a pattern
  assert.ok(tigers.every(r => r.mascot && r.pattern));
});

test('mini tigers ladder: a white belt earning stars, by star color Orange→Red', () => {
  const mini = ranksFor('mini_tigers');
  assert.equal(mini.length, 6);
  assert.ok(mini.every(r => r.bandColor === '#f1f5f9')); // the belt stays white
  assert.deepEqual(mini.map(r => r.starColor), ['#f97316', '#facc15', '#16a34a', '#7c3aed', '#2563eb', '#dc2626']);
  assert.deepEqual(mini.map(r => r.starCount), [1, 2, 3, 4, 5, 6]); // a growing row of stars
  assert.equal(mini[0].key, 'star_orange');
  assert.equal(mini[5].key, 'star_red');
});

test('rankDelta is a signed rank distance; ranksFor returns copies', () => {
  const from = rankIndex('taekwondo', 'camo_decided');
  const to = rankIndex('taekwondo', 'green_decided');
  assert.equal(rankDelta('taekwondo', from, to), 2);
  assert.equal(rankDelta('taekwondo', to, from), -2);
  // mutating a returned rank does not corrupt the catalog
  const a = ranksFor('tigers');
  a[0].name = 'HACKED';
  assert.equal(ranksFor('tigers')[0].name, 'Turtle / Ara');
});

test('every belt system is exported and non-empty', () => {
  assert.deepEqual(BELT_SYSTEMS, ['taekwondo', 'tigers', 'mini_tigers']);
  for (const s of BELT_SYSTEMS) assert.ok(ranksFor(s).length > 0);
});

test('projectedTestDate follows the per-program testing cycle', () => {
  assert.equal(testingCycleWeeks('taekwondo'), 9);
  assert.equal(testingCycleWeeks('tigers'), 8);
  assert.equal(testingCycleWeeks('mini_tigers'), 6);
  // 0 stripes ⇒ a full cycle out
  const tk = projectedTestDate('taekwondo', 0, 0, '2026-01-01')!;
  assert.equal(tk.weeksOut, 9);
  assert.equal(tk.date, '2026-03-05'); // 2026-01-01 + 63 days
  // half the stripes ⇒ about half the cycle (ceil(9*2/4)=5)
  const half = projectedTestDate('taekwondo', 0, 2, '2026-01-01')!;
  assert.equal(half.weeksOut, 5);
  // all stripes ⇒ test due now
  const due = projectedTestDate('tigers', 0, 4, '2026-01-01')!;
  assert.equal(due.weeksOut, 0);
  assert.equal(due.date, '2026-01-01');
  // tigers cycle (8 wk) and mini cycle (6 wk) differ at 0 stripes
  assert.equal(projectedTestDate('tigers', 0, 0, '2026-01-01')!.weeksOut, 8);
  assert.equal(projectedTestDate('mini_tigers', 0, 0, '2026-01-01')!.weeksOut, 6);
  // top of the ladder ⇒ no next test
  assert.equal(projectedTestDate('taekwondo', 24, 0, '2026-01-01'), null);
  assert.equal(projectedTestDate('mini_tigers', 5, 0, '2026-01-01'), null);
});

// ===========================================================================
// Part B — the handlers through an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

function makeMock() {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members = new Map<string, { family_id: string | null; location_id: string }>();
  const status = new Map<string, Row>();
  const requests: Row[] = [];
  const empty = { rows: [] as Row[], rowCount: 0 };

  const query = async (sql: string, params: unknown[] = []) => {
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return empty;

    if (q.includes('from member_belt_status') && q.includes('any(')) {
      const ids = (params[0] as string[]) || [];
      const rows = ids.map(id => status.get(String(id))).filter(Boolean).map(s => ({ ...s, member_id: s!.member_id }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('rank_label') && q.includes('from members')) {
      const ids = Array.isArray(params[0]) ? params[0] as string[] : [String(params[0])];
      const rows = ids.filter(id => members.has(String(id))).map(id => ({ id, rank_label: null }));
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from member_rank_events')) return empty;
    if (q.includes('from legacy_progress')) return empty;
    if (q.includes('from black_belt_progress') || q.includes('from black_belt')) return empty;
    if (q.startsWith('select') && q.includes('from members where id =')) {
      const m = members.get(String(params[0]));
      return m ? { rows: [{ id: params[0], family_id: m.family_id, location_id: m.location_id }], rowCount: 1 } : empty;
    }
    if (q.startsWith('select') && q.includes('from member_belt_status where member_id =')) {
      const s = status.get(String(params[0]));
      return s ? { rows: [{ ...s }], rowCount: 1 } : empty;
    }
    if (q.startsWith('select') && q.includes('from rank_change_requests') && q.includes("status = 'pending'") && q.includes('order by created_at')) {
      const rows = requests.filter(r => r.member_id === String(params[0]) && r.status === 'pending');
      return { rows: rows.map(r => ({ ...r })), rowCount: rows.length };
    }
    // confirm: join members
    if (q.startsWith('select') && q.includes('from rank_change_requests r') && q.includes('join members m')) {
      const r = requests.find(x => x.id === String(params[0]));
      if (!r) return empty;
      const m = members.get(r.member_id);
      return { rows: [{ ...r, member_location_id: m ? m.location_id : null }], rowCount: 1 };
    }
    if (q.startsWith('delete from rank_change_requests')) {
      for (let i = requests.length - 1; i >= 0; i--) {
        if (requests[i].member_id === String(params[0]) && requests[i].status === 'pending') requests.splice(i, 1);
      }
      return empty;
    }
    if (q.startsWith('insert into rank_change_requests')) {
      const [member_id, belt_system, from_rank_key, to_rank_key, source, delta, actor, note] = params as any[];
      const row: Row = {
        id: uuid(), member_id, belt_system, from_rank_key, to_rank_key, source,
        status: 'pending', delta, actor, note,
        created_at: '2026-01-01T00:00:00Z', decided_at: null, decided_by: null,
      };
      requests.push(row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (q.startsWith('update rank_change_requests')) {
      const [id, newStatus, decidedBy] = params as any[];
      const r = requests.find(x => x.id === String(id) && x.status === 'pending');
      if (!r) return empty;
      r.status = newStatus;
      r.decided_by = decidedBy;
      r.decided_at = '2026-01-02T00:00:00Z';
      return { rows: [{ ...r }], rowCount: 1 };
    }
    if (q.startsWith('update member_belt_status')) {
      const s = status.get(String(params[0]));
      if (!s) return empty;
      if (q.includes('verified_rank_key =')) {
        // confirm path: params [member_id, to_rank_key]
        const toKey = String(params[1]);
        s.verified_rank_key = toKey;
        s.verified_source = 'staff';
        if (s.self_reported_rank_key === toKey) { s.self_reported_rank_key = null; s.self_reported_at = null; }
      } else if (q.includes('self_reported_rank_key = $2, self_reported_at = now()')) {
        // member self-report path: params [member_id, to_rank_key]
        s.self_reported_rank_key = String(params[1]);
        s.self_reported_at = '2026-01-01T00:00:00Z';
      } else {
        // deny path: params [member_id, to_rank_key] — drop self-report if it matched
        const toKey = String(params[1]);
        if (s.self_reported_rank_key === toKey) { s.self_reported_rank_key = null; s.self_reported_at = null; }
      }
      return empty;
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return {
    pool, requests, status,
    addMember: (id: string, family_id: string | null, location_id: string) => members.set(id, { family_id, location_id }),
    seedStatus: (member_id: string, belt_system: string, verified_rank_key: string, extra: Row = {}) =>
      status.set(member_id, {
        member_id, belt_system, verified_rank_key, verified_source: 'gymdesk_import',
        verified_at: '2025-01-01T00:00:00Z', self_reported_rank_key: null, self_reported_at: null,
        stripes_earned: 0, ...extra,
      }),
  };
}

const MEMBER = '00000000-0000-4000-8000-0000000a0001';
const OTHER = '00000000-0000-4000-8000-0000000a0002';

function memberActor(memberId = MEMBER): Actor {
  return { role: 'member', email: 'kid@example.com', locationIds: [], familyIds: ['fam1'], memberId, canFinance: false, exp: 9999999999 };
}
function staffActor(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'instructor@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
const ON = { RANK_SELF_SERVICE_ENABLED: '1' };
const OFF = { RANK_SELF_SERVICE_ENABLED: '0' };

test('a member ±3 self-report is rejected rank_change_too_large; ±2 is allowed', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided'); // index 4
  // +3 (to purple_recommended, index 7) → rejected
  await assert.rejects(
    () => submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'purple_recommended' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'rank_change_too_large',
  );
  // -3 (to white, index 0... that's -4) use blue→ actually test -3: from index 4 to index 1 (orange) = -3
  await assert.rejects(
    () => submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'orange' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'rank_change_too_large',
  );
  // +2 (to green_decided, index 6) → allowed, pending, verified unchanged
  const ok = await submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'green_decided' }, ON);
  assert.equal(ok.status, 201);
  const body = ok.body as any;
  assert.equal(body.request.status, 'pending');
  assert.equal(body.request.source, 'member_self_report');
  assert.equal(body.request.delta, 2);
  assert.equal(body.verifiedUnchanged, true);
  // verified rank in storage is still camo_decided; self-reported is green_decided
  assert.equal(db.status.get(MEMBER)!.verified_rank_key, 'camo_decided');
  assert.equal(db.status.get(MEMBER)!.self_reported_rank_key, 'green_decided');
});

test('staff confirm sets the verified rank and clears a matching self-report', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided');
  const sub = await submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'green_decided' }, ON);
  const reqId = (sub.body as any).request.id;

  const conf = await confirmRankChange(db.pool, staffActor(), reqId, { decision: 'confirm' }, ON);
  assert.equal(conf.status, 200);
  assert.equal((conf.body as any).request.status, 'confirmed');
  assert.equal((conf.body as any).verifiedRank.key, 'green_decided');
  assert.equal(db.status.get(MEMBER)!.verified_rank_key, 'green_decided');
  assert.equal(db.status.get(MEMBER)!.self_reported_rank_key, null); // cleared, now verified
});

test('staff deny leaves the verified rank and drops the self-report', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided');
  const sub = await submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'green_decided' }, ON);
  const reqId = (sub.body as any).request.id;

  const deny = await confirmRankChange(db.pool, staffActor(), reqId, { decision: 'deny' }, ON);
  assert.equal((deny.body as any).request.status, 'denied');
  assert.equal(db.status.get(MEMBER)!.verified_rank_key, 'camo_decided'); // unchanged
  assert.equal(db.status.get(MEMBER)!.self_reported_rank_key, null); // dropped
});

test('staff may submit beyond ±2 (no member limit)', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'white'); // index 0
  const ok = await submitRankCorrection(db.pool, staffActor(), MEMBER, { toRank: 'red_black' }, ON); // index 15
  assert.equal(ok.status, 201);
  assert.equal((ok.body as any).request.source, 'staff');
  assert.equal((ok.body as any).request.delta, 15);
  // staff submit is still pending; verified not moved until confirm; no self-report set
  assert.equal(db.status.get(MEMBER)!.verified_rank_key, 'white');
  assert.equal(db.status.get(MEMBER)!.self_reported_rank_key, null);
});

test('a member cannot correct another member’s rank', async () => {
  const db = makeMock();
  db.addMember(OTHER, 'fam9', 'waunakee');
  db.seedStatus(OTHER, 'taekwondo', 'camo_decided');
  await assert.rejects(
    () => submitRankCorrection(db.pool, memberActor(MEMBER), OTHER, { toRank: 'green_decided' }, ON),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('staff outside the member’s school cannot confirm', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'verona');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided');
  const sub = await submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'green_decided' }, ON);
  const reqId = (sub.body as any).request.id;
  await assert.rejects(
    () => confirmRankChange(db.pool, staffActor(['waunakee']), reqId, { decision: 'confirm' }, ON),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('the write refuses while the gate is off', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided');
  const res = await submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'green_decided' }, OFF);
  assert.equal(res.status, 503);
  assert.equal((res.body as any).error.code, 'rank_self_service_disabled');
  // nothing was written
  assert.equal(db.requests.length, 0);
  assert.equal(db.status.get(MEMBER)!.self_reported_rank_key, null);
  // confirm likewise refuses
  const conf = await confirmRankChange(db.pool, staffActor(), 'x', { decision: 'confirm' }, OFF);
  assert.equal(conf.status, 503);
});

test('a card/phone payload in a correction is rejected', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided');
  await assert.rejects(
    // rejected on the `cardNumber` field NAME alone (findCardPayload keys on it);
    // value is a non-card placeholder so the CI sensitive-value scan stays clean.
    () => submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'green_decided', cardNumber: 'redacted-not-a-card' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'card_payload_rejected',
  );
});

test('an unknown or no-change rank is rejected', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided');
  await assert.rejects(
    () => submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'nonsense' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'unknown_rank',
  );
  await assert.rejects(
    () => submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'camo_decided' }, ON),
    (e: unknown) => e instanceof CrmError && e.code === 'no_change',
  );
});

test('getMemberRank returns verified + pending self-report + next belt + projected date', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  db.seedStatus(MEMBER, 'taekwondo', 'camo_decided', { stripes_earned: 0 });
  await submitRankCorrection(db.pool, memberActor(), MEMBER, { toRank: 'green_decided' }, ON);

  const res = await getMemberRank(db.pool, memberActor(), MEMBER);
  assert.equal(res.status, 200);
  const b = res.body as any;
  assert.equal(b.system, 'taekwondo');
  assert.equal(b.verified.key, 'camo_decided');
  assert.equal(b.selfReported.key, 'green_decided');
  assert.equal(b.pendingRequests.length, 1);
  assert.equal(b.pendingRequests[0].toRank, 'green_decided');
  // projection + next belt are driven off the self-reported rank (green_decided, idx 6)
  assert.equal(b.nextRank.key, 'purple_recommended');
  assert.ok(typeof b.projectedTestDate === 'string');
  assert.equal(b.projectedTestWeeksOut, 9);
});

test('getMemberRank: staff in-school may read; a member with no belt gets an empty shell', async () => {
  const db = makeMock();
  db.addMember(MEMBER, 'fam1', 'waunakee');
  // no status row
  const shell = await getMemberRank(db.pool, staffActor(), MEMBER);
  assert.equal(shell.status, 200);
  assert.equal((shell.body as any).system, null);
  assert.equal((shell.body as any).verified, null);
  assert.equal((shell.body as any).pendingRequests.length, 0);
  assert.equal((shell.body as any).rankName, null);
  assert.equal((shell.body as any).beltRank, null);
  assert.notEqual((shell.body as any).rankName, 'White');
  // a member cannot read another family's student
  db.addMember(OTHER, 'fam2', 'waunakee');
  await assert.rejects(
    () => getMemberRank(db.pool, { ...memberActor(OTHER), familyIds: ['fam2'] }, MEMBER),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('MAX_SELF_DELTA is 2', () => {
  assert.equal(MAX_SELF_DELTA, 2);
});
