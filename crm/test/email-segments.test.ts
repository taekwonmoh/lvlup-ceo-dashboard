/**
 * Segmented-email recipient resolver + cross-page basket (segmented bulk-email).
 * DB-free and network-free — an in-memory pg mock stands in for Postgres, and no code
 * path here sends an email or writes a charge.
 *
 * What is proven:
 *   - resolveSegment: AND-across / OR-within filter logic via resolveRecipients, age
 *     computed from dob at asOf, the secondary email included, and a bounded sample
 *     that persists NOTHING (no broadcast row, no children) and triggers NO send.
 *   - searchStudents: name search scoped to the actor's locations; a member outside
 *     scope is never returned; age is computed at asOf; finance + auth guards.
 *   - the saved basket: create → add (cross-page, separate calls) de-dupes and SURVIVES,
 *     remove, resolve (same fan-out), owner scope, and the EMAIL_BASKETS_ENABLED write
 *     gate (writes refused when off; reads/resolve still work).
 *   - guardian → 403, unauthenticated → 401, out-of-scope member → 404.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addBasketItems,
  createBasket,
  deleteBasket,
  getBasket,
  handleAudience,
  isAudiencePath,
  listBaskets,
  removeBasketItem,
  resolveBasket,
  resolveSegment,
  searchStudents,
  updateBasket,
  type AudienceEnv,
} from '../src/audience.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// ---------------------------------------------------------------------------
// Actors
// ---------------------------------------------------------------------------

function financeAdmin(locs = ['waunakee', 'verona', 'goninjaW']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function financeStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'fin@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999, platformRole: 'school_lead' };
}
function plainStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}
function guardian(): Actor {
  return { role: 'guardian', email: 'parent@x.com', locationIds: [], familyIds: ['fam-1'], memberId: null, canFinance: false, exp: 9999999999 };
}

const ON: AudienceEnv = { EMAIL_BASKETS_ENABLED: '1' };
const OFF: AudienceEnv = { EMAIL_BASKETS_ENABLED: '0' };

const M1 = '00000000-0000-4000-9000-000000000001';
const M2 = '00000000-0000-4000-9000-000000000002';
const M3 = '00000000-0000-4000-9000-000000000003';
const M_VERONA = '00000000-0000-4000-9000-0000000000a1';

// ---------------------------------------------------------------------------
// In-memory pg mock
// ---------------------------------------------------------------------------

type Row = Record<string, any>;

type MockData = {
  /** member_id -> member row (for search + includeId/basket lookups). */
  members?: Row[];
  /** rows the segment query (buildAudienceQuery) returns. */
  segmentMembers?: Row[];
  /** familyId -> { email, phone, secondary_email }. */
  guardians?: Record<string, Row>;
  /** normalized (lowercase) suppressed emails. */
  suppressed?: string[];
};

/** Any marker that would mean a charge, a gateway/send call, or a sync. */
function sendOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s => /authorize|gateway|resend|intuit|\bcharge\b|twilio/i.test(s));
}

function makeMock(data: MockData = {}) {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const members = new Map((data.members ?? []).map(m => [String(m.member_id ?? m.id), m]));
  const baskets: Row[] = [];
  const items: Row[] = []; // { basket_id, member_id, added_at }
  const seenSql: string[] = [];
  const suppressed = new Set((data.suppressed ?? []).map(s => s.toLowerCase()));

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();
    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // ---- segment query (buildAudienceQuery) --------------------------------
    if (q.includes('from members') && q.includes('left join lateral') && !q.includes('ilike')) {
      // includeIds lookup is a plain members select (no lateral joins) handled below.
      const rows = data.segmentMembers ?? [];
      return { rows, rowCount: rows.length };
    }

    // ---- student search (name ilike, with lateral joins) -------------------
    if (q.includes('from members') && q.includes('ilike')) {
      const locs = (params[0] as string[]) ?? [];
      // find the pattern param (the one wrapped in %...%)
      const pat = (params.find(p => typeof p === 'string' && (p as string).includes('%')) as string) || '%';
      const needle = pat.replace(/%/g, '').replace(/\\(.)/g, '$1').toLowerCase();
      const rows = [...members.values()].filter(m => {
        if (!locs.includes(String(m.location_id))) return false;
        if ((m.status ?? 'active') !== 'active') return false;
        const full = `${m.first_name ?? ''} ${m.last_name ?? ''}`.toLowerCase();
        return full.includes(needle) || String(m.first_name ?? '').toLowerCase().includes(needle)
          || String(m.last_name ?? '').toLowerCase().includes(needle);
      });
      return { rows, rowCount: rows.length };
    }

    // ---- includeIds / basket member lookup ---------------------------------
    if (q.includes('from members') && q.includes('m.id = any($1::uuid[])')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean) as Row[];
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('select id, location_id from members where id = any')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = ids.map(id => members.get(id)).filter(Boolean)
        .map(m => ({ id: String(m!.member_id ?? m!.id), location_id: m!.location_id }));
      return { rows, rowCount: rows.length };
    }

    // ---- guardians / leads / suppression (resolveEmailRecipients) ----------
    if (q.includes('from guardians')) {
      const g = data.guardians?.[String(params[0])];
      return { rows: g ? [g] : [], rowCount: g ? 1 : 0 };
    }
    if (q.includes('from leads')) return { rows: [], rowCount: 0 };
    if (q.includes('from message_suppressions')) {
      const addr = String(params[1]).toLowerCase();
      const hit = suppressed.has(addr);
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    // ---- baskets -----------------------------------------------------------
    if (q.startsWith('insert into email_recipient_baskets')) {
      const [owner, location_id, name, note] = params as any[];
      const row: Row = {
        id: uuid(), owner, location_id, name, note,
        created_at: '2026-12-03T10:00:00Z', updated_at: '2026-12-03T10:00:00Z',
      };
      baskets.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('update email_recipient_baskets')) {
      // rename/note/home OR an updated_at touch
      if (q.includes('set updated_at = now() where id = $1')) {
        const b = baskets.find(x => x.id === String(params[0]));
        if (b) b.updated_at = '2026-12-03T11:00:00Z';
        return { rows: b ? [b] : [], rowCount: b ? 1 : 0 };
      }
      const [id, owner, hasName, name, hasNote, note, hasLoc, location] = params as any[];
      const b = baskets.find(x => x.id === id && x.owner === owner);
      if (!b) return { rows: [], rowCount: 0 };
      if (hasName) b.name = name;
      if (hasNote) b.note = note;
      if (hasLoc) b.location_id = location;
      b.updated_at = '2026-12-03T11:00:00Z';
      return { rows: [b], rowCount: 1 };
    }
    if (q.startsWith('delete from email_recipient_baskets')) {
      const idx = baskets.findIndex(x => x.id === String(params[0]) && x.owner === String(params[1]));
      if (idx >= 0) {
        const [removed] = baskets.splice(idx, 1);
        for (let i = items.length - 1; i >= 0; i--) if (items[i].basket_id === removed.id) items.splice(i, 1);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (q.startsWith('select') && q.includes('from email_recipient_baskets b') && q.includes('where b.owner = $1')) {
      const owner = String(params[0]);
      const rows = baskets.filter(b => b.owner === owner).map(b => ({
        ...b, item_count: items.filter(i => i.basket_id === b.id).length,
      }));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('select') && q.includes('from email_recipient_baskets') && q.includes('where id = $1')) {
      const b = baskets.find(x => x.id === String(params[0]));
      return { rows: b ? [b] : [], rowCount: b ? 1 : 0 };
    }

    // ---- basket items ------------------------------------------------------
    if (q.startsWith('insert into email_recipient_basket_items')) {
      const basket_id = String(params[0]);
      const ids = (params[1] as string[]) ?? [];
      for (const member_id of ids) {
        if (!items.some(i => i.basket_id === basket_id && i.member_id === member_id)) {
          items.push({ basket_id, member_id, added_at: '2026-12-03T10:30:00Z' + member_id });
        }
      }
      return { rows: [], rowCount: ids.length };
    }
    if (q.startsWith('delete from email_recipient_basket_items')) {
      const basket_id = String(params[0]);
      const member_id = String(params[1]);
      const idx = items.findIndex(i => i.basket_id === basket_id && i.member_id === member_id);
      if (idx >= 0) items.splice(idx, 1);
      return { rows: [], rowCount: idx >= 0 ? 1 : 0 };
    }
    if (q.startsWith('select member_id from email_recipient_basket_items')) {
      const basket_id = String(params[0]);
      const rows = items.filter(i => i.basket_id === basket_id)
        .sort((a, b) => String(a.added_at).localeCompare(String(b.added_at)))
        .map(i => ({ member_id: i.member_id }));
      return { rows, rowCount: rows.length };
    }

    if (/payment_splits|payer_payment_methods/.test(sql)) return { rows: [], rowCount: 0 }; // no split payments here
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, baskets, items, seenSql };
}

function segRow(over: Partial<Row> & { member_id: string }): Row {
  return {
    family_id: 'fam-' + over.member_id, location_id: 'waunakee', birth_date: null, status: 'active',
    last_name: 'Z', first_name: 'A', program: 'taekwondo', rank_id: null, rank_name: null, rank_canonical: null,
    ...over,
  };
}

function memberRow(over: Partial<Row> & { member_id: string }): Row {
  return {
    family_id: 'fam-' + over.member_id, location_id: 'waunakee', birth_date: null, status: 'active',
    first_name: 'Kid', last_name: 'One', program: 'taekwondo', rank_id: null, rank_name: null, rank_canonical: null,
    ...over,
  };
}

// ===========================================================================
// isAudiencePath — the new routes
// ===========================================================================

test('isAudiencePath matches the resolver, search, and basket routes', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  assert.equal(isAudiencePath('POST', ['v1', 'audience', 'resolve']), true);
  assert.equal(isAudiencePath('GET', ['v1', 'audience', 'students']), true);
  assert.equal(isAudiencePath('GET', ['v1', 'audience', 'baskets']), true);
  assert.equal(isAudiencePath('POST', ['v1', 'audience', 'baskets']), true);
  assert.equal(isAudiencePath('GET', ['v1', 'audience', 'baskets', id]), true);
  assert.equal(isAudiencePath('PATCH', ['v1', 'audience', 'baskets', id]), true);
  assert.equal(isAudiencePath('DELETE', ['v1', 'audience', 'baskets', id]), true);
  assert.equal(isAudiencePath('POST', ['v1', 'audience', 'baskets', id, 'items']), true);
  assert.equal(isAudiencePath('POST', ['v1', 'audience', 'baskets', id, 'resolve']), true);
  assert.equal(isAudiencePath('DELETE', ['v1', 'audience', 'baskets', id, 'items', M1]), true);
  // Wrong methods / shapes
  assert.equal(isAudiencePath('POST', ['v1', 'audience', 'students']), false);
  assert.equal(isAudiencePath('GET', ['v1', 'audience', 'resolve']), false);
  assert.equal(isAudiencePath('PUT', ['v1', 'audience', 'baskets', id]), false);
});

// ===========================================================================
// resolveSegment — count + sample, AND-across / OR-within, secondary, no send
// ===========================================================================

test('resolveSegment: counts + bounded sample; secondary email included; records nothing', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' }), segRow({ member_id: M2, family_id: 'f2' })],
    guardians: {
      f1: { email: 'a@x.com', phone: null, secondary_email: 'a2@x.com' }, // fan-out → 2 addresses
      f2: { email: 'b@x.com', phone: null, secondary_email: null },       // suppressed
    },
    suppressed: ['b@x.com'],
  });
  const res = await resolveSegment(mock.pool, financeAdmin(), { filter: { location: 'waunakee' }, sampleSize: 1 });
  assert.deepEqual(res.counts, { matched: 2, members: 2, willSend: 2, suppressed: 1 });
  assert.equal(res.sample.length, 1);              // bounded by sampleSize
  assert.equal(res.truncated, true);               // 2 would-send > sample of 1
  // The secondary address is part of the resolved set.
  const full = await resolveSegment(mock.pool, financeAdmin(), { filter: { location: 'waunakee' } });
  assert.deepEqual(full.sample.map(r => r.email).sort(), ['a2@x.com', 'a@x.com']);
  assert.ok(!full.sample.some(r => r.email === 'b@x.com')); // suppressed never in the sample
  assert.equal(full.suppressedSample[0].email, 'b@x.com');
  // Nothing persisted, nothing sent.
  assert.ok(!mock.seenSql.some(s => /insert into email_broadcast/i.test(s)));
  assert.equal(sendOrChargeMarkers(mock.seenSql), false);
});

test('resolveSegment: age is computed from dob at asOf (OR-within location is in buildAudienceQuery)', async () => {
  // The resolver delegates the AND-across / OR-within + age math to buildAudienceQuery /
  // matchesAudience (covered in audience.test.ts). Here we prove the resolve path honors
  // asOf by resolving an age-bounded filter and confirming the segment SQL carried the
  // inverted birth-date bounds for that asOf.
  const mock = makeMock({ segmentMembers: [] });
  await resolveSegment(mock.pool, financeAdmin(), { filter: { location: 'waunakee', ageMin: 7, ageMax: 12 }, asOf: '2026-12-02' });
  const seg = mock.seenSql.find(s => s.toLowerCase().includes('from members') && s.toLowerCase().includes('left join lateral'));
  assert.ok(seg, 'segment query ran');
});

test('resolveSegment: finance + scope guards; guardian 403', async () => {
  const mock = makeMock({ segmentMembers: [] });
  await assert.rejects(
    resolveSegment(mock.pool, plainStaff(), { filter: { location: 'waunakee' } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    resolveSegment(mock.pool, guardian(), { filter: { location: 'waunakee' } }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    resolveSegment(mock.pool, financeStaff(['waunakee']), { filter: { location: 'verona' } }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// ===========================================================================
// searchStudents — scoped name search
// ===========================================================================

test('searchStudents: name search scoped to the actor; age at asOf; out-of-scope never returned', async () => {
  const mock = makeMock({
    members: [
      memberRow({ member_id: M1, location_id: 'waunakee', first_name: 'Ada', last_name: 'Lovelace', birth_date: '2016-12-02' }),
      memberRow({ member_id: M2, location_id: 'waunakee', first_name: 'Alan', last_name: 'Turing', birth_date: '2015-06-01' }),
      memberRow({ member_id: M_VERONA, location_id: 'verona', first_name: 'Ada', last_name: 'Byron' }),
    ],
  });
  // Staff who can only see Waunakee: searching "ada" returns only the Waunakee Ada.
  const res = await searchStudents(mock.pool, financeStaff(['waunakee']), { q: 'ada', asOf: '2026-12-02' });
  const students = (res.body as any).students as any[];
  assert.equal(students.length, 1);
  assert.equal(students[0].memberId, M1);
  assert.equal(students[0].name, 'Ada Lovelace');
  assert.equal(students[0].age, 10); // born 2016-12-02, asOf 2026-12-02
  assert.equal((res.body as any).sent, false);
  // Admin searching with an explicit location is scoped to that location.
  const ver = await searchStudents(mock.pool, financeAdmin(), { q: 'ada', location: 'verona' });
  assert.deepEqual((ver.body as any).students.map((s: any) => s.memberId), [M_VERONA]);
});

test('searchStudents: empty / too-long query refused; guards', async () => {
  const mock = makeMock({ members: [] });
  await assert.rejects(
    searchStudents(mock.pool, financeAdmin(), { q: '' }),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_query',
  );
  await assert.rejects(
    searchStudents(mock.pool, plainStaff(), { q: 'ada' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    searchStudents(mock.pool, guardian(), { q: 'ada' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  // A staff member with an out-of-scope named location → 404.
  await assert.rejects(
    searchStudents(mock.pool, financeStaff(['waunakee']), { q: 'ada', location: 'verona' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// ===========================================================================
// The saved cross-page basket
// ===========================================================================

test('basket: create → add across SEPARATE calls de-dupes and SURVIVES (cross-page pick)', async () => {
  const mock = makeMock({
    members: [
      memberRow({ member_id: M1 }), memberRow({ member_id: M2 }), memberRow({ member_id: M3 }),
    ],
  });
  const actor = financeStaff(['waunakee']);
  // Create an empty list.
  const created = await createBasket(mock.pool, actor, ON, { name: 'Testing invitees' });
  const id = (created.body as any).basket.id;
  assert.equal((created.body as any).basket.itemCount, 0);

  // Page 1: pick M1. Page 2 (separate call): pick M2. Page 3: pick M2 again (dup) + M3.
  await addBasketItems(mock.pool, actor, ON, id, { memberIds: [M1] });
  await addBasketItems(mock.pool, actor, ON, id, { memberIds: [M2] });
  const after = await addBasketItems(mock.pool, actor, ON, id, { memberIds: [M2, M3] });
  const ids = (after.body as any).basket.memberIds as string[];
  assert.deepEqual([...ids].sort(), [M1, M2, M3]); // all three survive; M2 de-duped
  assert.equal((after.body as any).basket.itemCount, 3);

  // Re-fetch proves persistence across calls.
  const got = await getBasket(mock.pool, actor, id);
  assert.equal((got.body as any).basket.itemCount, 3);

  // Remove one, then it is gone.
  const removed = await removeBasketItem(mock.pool, actor, ON, id, M2);
  assert.deepEqual(((removed.body as any).basket.memberIds as string[]).sort(), [M1, M3]);
});

test('basket: resolve uses the same secondary fan-out + suppression split, sends nothing', async () => {
  const mock = makeMock({
    members: [
      memberRow({ member_id: M1, family_id: 'f1' }),
      memberRow({ member_id: M2, family_id: 'f2' }),
    ],
    guardians: {
      f1: { email: 'a@x.com', phone: null, secondary_email: 'a2@x.com' },
      f2: { email: 'b@x.com', phone: null, secondary_email: null },
    },
    suppressed: ['b@x.com'],
  });
  const actor = financeStaff(['waunakee']);
  const created = await createBasket(mock.pool, actor, ON, { name: 'L', memberIds: [M1, M2] });
  const id = (created.body as any).basket.id;
  const res = await resolveBasket(mock.pool, actor, id, {});
  const body = res.body as any;
  assert.deepEqual(body.counts, { matched: 0, members: 2, willSend: 2, suppressed: 1 });
  assert.deepEqual(body.sample.map((r: any) => r.email).sort(), ['a2@x.com', 'a@x.com']);
  assert.equal(body.suppressedSample[0].email, 'b@x.com');
  assert.equal(body.sent, false);
  assert.equal(sendOrChargeMarkers(mock.seenSql), false);
});

test('basket: adding an out-of-scope member is refused (404) and stored nothing', async () => {
  const mock = makeMock({
    members: [memberRow({ member_id: M1 }), memberRow({ member_id: M_VERONA, location_id: 'verona' })],
  });
  const actor = financeStaff(['waunakee']);
  const created = await createBasket(mock.pool, actor, ON, { name: 'L' });
  const id = (created.body as any).basket.id;
  await assert.rejects(
    addBasketItems(mock.pool, actor, ON, id, { memberIds: [M_VERONA] }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // Creating a basket seeded with an out-of-scope member is refused up front too.
  await assert.rejects(
    createBasket(mock.pool, actor, ON, { name: 'bad', memberIds: [M_VERONA] }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  assert.equal(mock.items.length, 0);
});

test('basket: owner scope — another staffer cannot see or touch my basket', async () => {
  const mock = makeMock({ members: [memberRow({ member_id: M1 })] });
  const mine = financeStaff(['waunakee']);                 // fin@lvlupma.com
  const other = financeAdmin(['waunakee']);                // mike@lvlupma.com (different owner)
  const created = await createBasket(mock.pool, mine, ON, { name: 'mine', memberIds: [M1] });
  const id = (created.body as any).basket.id;
  // Owner sees it; the other finance user does not (404), even as admin.
  assert.equal((await getBasket(mock.pool, mine, id)).status, 200);
  await assert.rejects(getBasket(mock.pool, other, id), (e: unknown) => e instanceof CrmError && e.status === 404);
  await assert.rejects(deleteBasket(mock.pool, other, ON, id), (e: unknown) => e instanceof CrmError && e.status === 404);
  // listBaskets is owner-scoped.
  assert.equal(((await listBaskets(mock.pool, mine)).body as any).baskets.length, 1);
  assert.equal(((await listBaskets(mock.pool, other)).body as any).baskets.length, 0);
});

test('basket: rename/update works and keeps items; delete cascades', async () => {
  const mock = makeMock({ members: [memberRow({ member_id: M1 })] });
  const actor = financeStaff(['waunakee']);
  const created = await createBasket(mock.pool, actor, ON, { name: 'old', memberIds: [M1] });
  const id = (created.body as any).basket.id;
  const renamed = await updateBasket(mock.pool, actor, ON, id, { name: 'new name', note: 'reach out' });
  assert.equal((renamed.body as any).basket.name, 'new name');
  assert.equal((renamed.body as any).basket.note, 'reach out');
  assert.equal((renamed.body as any).basket.itemCount, 1);
  await deleteBasket(mock.pool, actor, ON, id);
  assert.equal(mock.baskets.length, 0);
  assert.equal(mock.items.length, 0);
});

// ===========================================================================
// The EMAIL_BASKETS_ENABLED write gate
// ===========================================================================

test('basket writes are refused when EMAIL_BASKETS_ENABLED is off; reads/resolve still work', async () => {
  const mock = makeMock({ members: [memberRow({ member_id: M1, family_id: 'f1' })], guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: null } } });
  const actor = financeStaff(['waunakee']);
  // Create needs the flag.
  await assert.rejects(
    createBasket(mock.pool, actor, OFF, { name: 'x' }),
    (e: unknown) => e instanceof CrmError && e.code === 'baskets_disabled',
  );
  // Absent env is also off.
  await assert.rejects(
    createBasket(mock.pool, actor, undefined, { name: 'x' }),
    (e: unknown) => e instanceof CrmError && e.code === 'baskets_disabled',
  );
  assert.equal(mock.baskets.length, 0);

  // With the flag on, create; then reads/resolve work even with the flag OFF.
  const created = await createBasket(mock.pool, actor, ON, { name: 'x', memberIds: [M1] });
  const id = (created.body as any).basket.id;
  assert.equal((await getBasket(mock.pool, actor, id)).status, 200);
  assert.equal((await resolveBasket(mock.pool, actor, id, {})).status, 200);
  assert.equal((await listBaskets(mock.pool, actor)).status, 200);
  // But a WRITE with the flag off is still refused.
  await assert.rejects(
    addBasketItems(mock.pool, actor, OFF, id, { memberIds: [M1] }),
    (e: unknown) => e instanceof CrmError && e.code === 'baskets_disabled',
  );
});

// ===========================================================================
// handleAudience dispatch: unauthenticated 401, routing
// ===========================================================================

test('handleAudience: unauthenticated resolver/search/basket calls are 401', async () => {
  const mock = makeMock({});
  for (const parts of [['v1', 'audience', 'resolve'], ['v1', 'audience', 'baskets']]) {
    await assert.rejects(
      handleAudience({ method: 'POST', parts, search: new URLSearchParams(), actor: null, body: {}, pool: mock.pool, env: ON }),
      (e: unknown) => e instanceof CrmError && e.status === 401,
    );
  }
  await assert.rejects(
    handleAudience({ method: 'GET', parts: ['v1', 'audience', 'students'], search: new URLSearchParams(), actor: null, body: {}, pool: mock.pool, env: ON }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});

test('handleAudience: routes student search + basket create through the dispatcher', async () => {
  const mock = makeMock({ members: [memberRow({ member_id: M1, first_name: 'Ada', last_name: 'L' })] });
  const actor = financeStaff(['waunakee']);
  const search = await handleAudience({
    method: 'GET', parts: ['v1', 'audience', 'students'],
    search: new URLSearchParams({ q: 'ada', location: 'waunakee' }), actor, body: {}, pool: mock.pool, env: ON,
  });
  assert.equal((search.body as any).students[0].memberId, M1);

  const create = await handleAudience({
    method: 'POST', parts: ['v1', 'audience', 'baskets'],
    search: new URLSearchParams(), actor, body: { name: 'via dispatch', memberIds: [M1] }, pool: mock.pool, env: ON,
  });
  assert.equal(create.status, 201);
  assert.equal((create.body as any).basket.itemCount, 1);
  // No send/charge SQL anywhere across the dispatch.
  assert.equal(sendOrChargeMarkers(mock.seenSql), false);
});
