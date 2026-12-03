/**
 * Segmented bulk-email backend (segmented bulk email). DB-free and network-free.
 *
 * Three concerns, all proven never-send / never-charge:
 *   - The PURE segment: `matchesAudience` across the age boundaries, multi-program,
 *     multi-rank, and location-only; `buildAudienceQuery` emits the right clauses +
 *     params; `computeAge` / `ageBirthdateBounds` are calendar-correct.
 *   - Recipient resolution: `resolveRecipients` UNIONs the filter with hand-picked
 *     includeIds (an id OUTSIDE the filter is still included), applies excludeIds,
 *     fans out to a household's secondary email, de-dupes addresses, and splits
 *     suppressed vs willSend — a suppressed address is NEVER in willSend.
 *   - The gated handlers through an injected in-memory pg mock: `previewBroadcast`
 *     UPSERTs a broadcast + children with the right counts and dry_run true; the
 *     send path refuses when delivery is off and calls NO sender/fetch; per-location
 *     sender resolves and falls back; finance + location scope is enforced; a
 *     card/phone payload is rejected; and NO charge/gateway/send SQL is ever issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ageBirthdateBounds,
  audienceOptions,
  buildAudienceQuery,
  computeAge,
  countAudience,
  getBroadcast,
  handleAudience,
  isAudiencePath,
  listBroadcasts,
  matchesAudience,
  previewBroadcast,
  resolveRecipients,
  senderForLocation,
  sendBroadcast,
  unappliedDimensions,
  type AudienceMember,
  type AudienceFilter,
} from '../src/audience.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// ===========================================================================
// Part A — the pure segment (no DB)
// ===========================================================================

const ASOF = '2026-12-02';

const mem = (over: Partial<AudienceMember> & { memberId: string }): AudienceMember => ({
  familyId: 'fam-' + over.memberId,
  locationId: 'waunakee',
  birthDate: null,
  program: 'taekwondo',
  rankId: null,
  rankName: null,
  rankCanonical: null,
  status: 'active',
  ...over,
});

test('isAudiencePath matches only the segmented bulk-email routes', () => {
  assert.equal(isAudiencePath('GET', ['v1', 'audience', 'options']), true);
  assert.equal(isAudiencePath('POST', ['v1', 'audience', 'count']), true);
  assert.equal(isAudiencePath('POST', ['v1', 'broadcasts', 'preview']), true);
  assert.equal(isAudiencePath('GET', ['v1', 'broadcasts']), true);
  assert.equal(isAudiencePath('GET', ['v1', 'broadcasts', '00000000-0000-4000-8000-000000000001']), true);
  assert.equal(isAudiencePath('GET', ['v1', 'locations', 'waunakee', 'email-sender']), true);
  // Wrong methods / shapes
  assert.equal(isAudiencePath('GET', ['v1', 'audience', 'count']), false);
  assert.equal(isAudiencePath('POST', ['v1', 'broadcasts']), false);
  assert.equal(isAudiencePath('POST', ['v1', 'broadcasts', '00000000-0000-4000-8000-000000000001']), false);
  assert.equal(isAudiencePath('GET', ['v1', 'locations', 'waunakee', 'automation-settings']), false);
  assert.equal(isAudiencePath('POST', ['v1', 'audience', 'other']), false);
});

test('computeAge is calendar-correct across the birthday', () => {
  assert.equal(computeAge('2016-12-02', ASOF), 10);           // birthday today → 10
  assert.equal(computeAge('2016-12-03', ASOF), 9);            // birthday tomorrow → still 9
  assert.equal(computeAge('2016-12-01', ASOF), 10);           // birthday yesterday → 10
  assert.equal(computeAge('2017-01-01', ASOF), 9);            // later in year not yet reached
  assert.equal(computeAge(null, ASOF), null);
  assert.equal(computeAge('not-a-date', ASOF), null);
});

test('ageBirthdateBounds inverts the age window to birth_date cutoffs', () => {
  const b = ageBirthdateBounds(ASOF, 7, 12);
  assert.equal(b.latest, '2019-12-02');            // at least 7 → born on/before this
  assert.equal(b.earliestExclusive, '2013-12-02'); // at most 12 → born strictly after this
  assert.deepEqual(ageBirthdateBounds(ASOF, null, null), { latest: null, earliestExclusive: null });
});

test('matchesAudience: location is required and always checked', () => {
  const f: AudienceFilter = { location: 'waunakee' };
  assert.equal(matchesAudience(mem({ memberId: 'a', locationId: 'waunakee' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'b', locationId: 'verona' }), f, ASOF), false);
});

test('matchesAudience: empty programs/ranks = whole location', () => {
  const f: AudienceFilter = { location: 'waunakee', programs: [], ranks: [] };
  assert.equal(matchesAudience(mem({ memberId: 'a', program: 'goninja' }), f, ASOF), true);
});

test('matchesAudience: multi-program matches any listed program', () => {
  const f: AudienceFilter = { location: 'waunakee', programs: ['taekwondo', 'leadership'] };
  assert.equal(matchesAudience(mem({ memberId: 'a', program: 'taekwondo' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'b', program: 'leadership' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'c', program: 'mini_tigers' }), f, ASOF), false);
  assert.equal(matchesAudience(mem({ memberId: 'd', program: null }), f, ASOF), false);
});

test('matchesAudience: multi-rank matches id OR name OR canonical_id', () => {
  const f: AudienceFilter = { location: 'waunakee', ranks: ['songahm.orange', 'Yellow Belt'] };
  assert.equal(matchesAudience(mem({ memberId: 'a', rankCanonical: 'songahm.orange' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'b', rankName: 'Yellow Belt' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'c', rankId: 'songahm.orange' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'd', rankName: 'White Belt', rankCanonical: 'songahm.white' }), f, ASOF), false);
});

test('matchesAudience: age window is inclusive; no birth date is excluded when age-bounded', () => {
  const f: AudienceFilter = { location: 'waunakee', ageMin: 7, ageMax: 12 };
  assert.equal(matchesAudience(mem({ memberId: 'min', birthDate: '2019-12-02' }), f, ASOF), true);  // exactly 7
  assert.equal(matchesAudience(mem({ memberId: 'under', birthDate: '2019-12-03' }), f, ASOF), false); // 6
  assert.equal(matchesAudience(mem({ memberId: 'max', birthDate: '2014-12-02' }), f, ASOF), true);  // exactly 12 today
  assert.equal(matchesAudience(mem({ memberId: 'over', birthDate: '2013-12-02' }), f, ASOF), false); // exactly 13
  assert.equal(matchesAudience(mem({ memberId: 'nobd', birthDate: null }), f, ASOF), false);
  // Unbounded age keeps the no-birth-date member.
  assert.equal(matchesAudience(mem({ memberId: 'nobd2', birthDate: null }), { location: 'waunakee' }, ASOF), true);
});

test('matchesAudience: status defaults to active; any drops the filter', () => {
  const active = mem({ memberId: 'a', status: 'active' });
  const inactive = mem({ memberId: 'b', status: 'inactive' });
  assert.equal(matchesAudience(active, { location: 'waunakee' }, ASOF), true);
  assert.equal(matchesAudience(inactive, { location: 'waunakee' }, ASOF), false);
  assert.equal(matchesAudience(inactive, { location: 'waunakee', status: 'any' }, ASOF), true);
});

test('buildAudienceQuery: location-only emits one param and an active-status clause', () => {
  const q = buildAudienceQuery({ location: 'waunakee' }, ASOF);
  assert.match(q.text, /from members/);
  assert.match(q.text, /m\.location_id = \$1/);
  assert.match(q.text, /m\.status = \$2::member_status/);
  assert.deepEqual(q.params, ['waunakee', 'active']);
});

test('buildAudienceQuery: programs, ranks, and age add parameterized clauses', () => {
  const q = buildAudienceQuery(
    { location: 'verona', programs: ['taekwondo', 'leadership'], ranks: ['songahm.orange'], ageMin: 7, ageMax: 12 },
    ASOF,
  );
  assert.match(q.text, /prog\.program = any\(\$\d+::text\[\]\)/);
  assert.match(q.text, /rk\.id::text = any|rk\.name = any|rk\.canonical_id = any/);
  assert.match(q.text, /m\.birth_date <= \$\d+::date/);
  assert.match(q.text, /m\.birth_date > \$\d+::date/);
  assert.ok(q.params.includes('verona'));
  assert.deepEqual(q.params.find(p => Array.isArray(p) && (p as string[]).includes('taekwondo')), ['taekwondo', 'leadership']);
  assert.ok(q.params.includes('2019-12-02')); // ageMin → latest birth date
  assert.ok(q.params.includes('2013-12-02')); // ageMax → earliest-exclusive
  // No SQL ever writes or charges here.
  assert.doesNotMatch(q.text.toLowerCase(), /insert|update|delete|charge|authorize/);
});

test('program filter is not tied to a hard-coded enum — an expanded program code matches', () => {
  // 'adp' / 'legacy' are not in today's 5-value enum; the opaque-string match still works.
  const f: AudienceFilter = { location: 'waunakee', programs: ['adp', 'legacy'] };
  assert.equal(matchesAudience(mem({ memberId: 'a', program: 'adp' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'b', program: 'legacy' }), f, ASOF), true);
  assert.equal(matchesAudience(mem({ memberId: 'c', program: 'taekwondo' }), f, ASOF), false);
  // buildAudienceQuery passes them straight through as params (no enum cast on program).
  const q = buildAudienceQuery(f, ASOF);
  assert.deepEqual(q.params.find(p => Array.isArray(p)), ['adp', 'legacy']);
});

test('unappliedDimensions: tiers/teams are accepted but reported as not-yet-backed', () => {
  // A backed-only filter has nothing unapplied.
  assert.deepEqual(unappliedDimensions({ location: 'waunakee', programs: ['adp'], ranks: ['songahm.orange'] }), []);
  assert.deepEqual(unappliedDimensions({ location: 'waunakee', tiers: [], teams: [] }), []);
  // A tier/team selection is surfaced, not refused.
  assert.deepEqual(unappliedDimensions({ location: 'waunakee', tiers: ['adp'] }), ['tiers']);
  assert.deepEqual(unappliedDimensions({ location: 'waunakee', teams: ['demo_team'] }), ['teams']);
  assert.deepEqual(
    unappliedDimensions({ location: 'waunakee', tiers: ['legacy'], teams: ['competition_team', 'fight_team'] }),
    ['tiers', 'teams'],
  );
});

test('tiers/teams are a no-op in the predicate and the query (accepted, not applied)', () => {
  // A tier/team selection must NOT narrow the match while unbacked — it degrades to a no-op.
  const f: AudienceFilter = { location: 'waunakee', tiers: ['adp'], teams: ['demo_team'] };
  assert.equal(matchesAudience(mem({ memberId: 'a', program: 'taekwondo' }), f, ASOF), true);
  // buildAudienceQuery emits no tier/team clause (and never an enum cast for them).
  const q = buildAudienceQuery(f, ASOF);
  assert.doesNotMatch(q.text.toLowerCase(), /tier|team|member_teams/);
  assert.doesNotMatch(q.text.toLowerCase(), /insert|update|delete|charge|authorize/);
});

// ===========================================================================
// Part B — the DB-backed handlers through an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

type MockData = {
  segmentMembers?: Row[];           // what the segment query returns
  memberPool?: Row[];               // members looked up by includeIds
  guardians?: Record<string, Row>;  // familyId -> { email, phone, secondary_email }
  suppressed?: string[];            // normalized (lowercase) suppressed emails
  senders?: Record<string, Row>;    // locationId -> location_email_senders row
  optionPrograms?: string[];        // audienceOptions: distinct programs present
  optionRanks?: Row[];              // audienceOptions: distinct { id, name, canonical_id }
};

function segRow(over: Partial<Row> & { member_id: string }): Row {
  return {
    family_id: 'fam-' + over.member_id,
    location_id: 'waunakee',
    birth_date: null,
    status: 'active',
    last_name: 'Z',
    first_name: 'A',
    program: 'taekwondo',
    rank_id: null,
    rank_name: null,
    rank_canonical: null,
    ...over,
  };
}

/** Any marker that would mean a charge, a gateway/send call, or a sync. */
function sendOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /authorize|gateway|resend|refundtransaction|intuit|\bcharge\b|twilio/i.test(s));
}

function makeMock(data: MockData = {}) {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const broadcasts: Row[] = [];
  const recipients: Row[] = [];
  const seenSql: string[] = [];
  const suppressed = new Set((data.suppressed ?? []).map(s => s.toLowerCase()));

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase().trim();

    if (q === 'begin' || q === 'commit' || q === 'rollback') return { rows: [], rowCount: 0 };

    // audienceOptions — distinct programs present at the location
    if (q.includes('select distinct') && q.includes('p.program')) {
      const rows = (data.optionPrograms ?? []).map(program => ({ program }));
      return { rows, rowCount: rows.length };
    }
    // audienceOptions — distinct current ranks present at the location
    if (q.includes('select distinct') && q.includes('rk.id')) {
      const rows = data.optionRanks ?? [];
      return { rows, rowCount: rows.length };
    }

    // Segment query (buildAudienceQuery)
    if (q.includes('from members') && q.includes('left join lateral')) {
      const rows = data.segmentMembers ?? [];
      return { rows, rowCount: rows.length };
    }
    // includeIds lookup
    if (q.includes('from members') && q.includes('m.id = any($1::uuid[])')) {
      const ids = (params[0] as string[]) ?? [];
      const rows = (data.memberPool ?? []).filter(r => ids.includes(String(r.member_id)));
      return { rows, rowCount: rows.length };
    }
    // familyContact (resolveEmailRecipients)
    if (q.includes('from guardians')) {
      const famId = String(params[0]);
      const g = data.guardians?.[famId];
      return { rows: g ? [g] : [], rowCount: g ? 1 : 0 };
    }
    if (q.includes('from leads')) return { rows: [], rowCount: 0 };
    // suppression check
    if (q.includes('from message_suppressions')) {
      const addr = String(params[1]).toLowerCase();
      const hit = suppressed.has(addr);
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }
    // per-location sender
    if (q.includes('from location_email_senders')) {
      const row = data.senders?.[String(params[0])];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    // email_broadcasts insert
    if (q.startsWith('insert into email_broadcasts')) {
      const [location_id, subject, from_name, from_email, reply_to, audience_json,
        recipient_count, suppressed_count, actor] = params as any[];
      const row: Row = {
        id: uuid(), location_id, subject, from_name, from_email, reply_to,
        audience_json: JSON.parse(audience_json), recipient_count, suppressed_count,
        status: 'previewed', dry_run: true, actor,
        created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z',
      };
      broadcasts.push(row);
      return { rows: [row], rowCount: 1 };
    }
    // email_broadcasts update (re-preview)
    if (q.startsWith('update email_broadcasts')) {
      const [id, subject, from_name, from_email, reply_to, audience_json,
        recipient_count, suppressed_count, actor, location_id] = params as any[];
      const row = broadcasts.find(b => b.id === id && b.location_id === location_id && ['draft', 'previewed'].includes(b.status));
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, {
        subject, from_name, from_email, reply_to, audience_json: JSON.parse(audience_json),
        recipient_count, suppressed_count, status: 'previewed', dry_run: true, actor,
        updated_at: '2026-12-02T13:00:00Z',
      });
      return { rows: [row], rowCount: 1 };
    }
    // children
    if (q.startsWith('delete from email_broadcast_recipients')) {
      const id = String(params[0]);
      for (let i = recipients.length - 1; i >= 0; i--) if (recipients[i].broadcast_id === id) recipients.splice(i, 1);
      return { rows: [], rowCount: 0 };
    }
    if (q.startsWith('insert into email_broadcast_recipients')) {
      const [broadcast_id, member_id, email] = params as any[];
      const skip_reason = q.includes("'suppressed'") ? 'suppressed' : null;
      recipients.push({ id: uuid(), broadcast_id, member_id, email, skip_reason });
      return { rows: [], rowCount: 1 };
    }
    // list / drill
    if (q.startsWith('select') && q.includes('from email_broadcasts') && q.includes('order by created_at desc')) {
      const location = params[0] == null ? null : String(params[0]);
      const owner = params[1] === true;
      const locs = (params[2] as string[]) ?? [];
      const rows = broadcasts.filter(b =>
        (location == null || b.location_id === location) && (owner || locs.includes(b.location_id)));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('select') && q.includes('from email_broadcasts where id = $1')) {
      const row = broadcasts.find(b => b.id === String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('from email_broadcast_recipients where broadcast_id = $1')) {
      const rows = recipients.filter(r => r.broadcast_id === String(params[0]));
      return { rows, rowCount: rows.length };
    }

    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, broadcasts, recipients, seenSql };
}

function financeAdmin(locs = ['waunakee', 'verona', 'goninjaW']): Actor {
  return { role: 'admin', email: 'mike@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999 };
}
function financeStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'fin@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: true, exp: 9999999999, platformRole: 'school_lead' };
}
function plainStaff(locs = ['waunakee']): Actor {
  return { role: 'staff', email: 'desk@lvlupma.com', locationIds: locs, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 };
}

const M1 = '00000000-0000-4000-9000-000000000001';
const M2 = '00000000-0000-4000-9000-000000000002';
const M3 = '00000000-0000-4000-9000-000000000003';

// ---- senderForLocation --------------------------------------------------

test('senderForLocation: stored row wins; absent/inactive falls back to the documented default', async () => {
  const mock = makeMock({
    senders: {
      waunakee: { location_id: 'waunakee', from_name: 'LVLUP Waunakee', from_email: 'waunakee@lvlupma.com', reply_to: null, active: true },
      verona: { location_id: 'verona', from_name: 'Parked', from_email: 'verona@lvlupma.com', reply_to: null, active: false },
    },
  });
  const stored = await senderForLocation(mock.pool, 'waunakee');
  assert.equal(stored.source, 'stored');
  assert.equal(stored.fromEmail, 'waunakee@lvlupma.com');

  const inactive = await senderForLocation(mock.pool, 'verona');
  assert.equal(inactive.source, 'default');
  assert.equal(inactive.brand, 'lvlup');

  const goninja = await senderForLocation(mock.pool, 'goninjaW');
  assert.equal(goninja.source, 'default');
  assert.equal(goninja.brand, 'goninja');
  assert.match(goninja.fromEmail!, /goninjama\.com$/);
});

// ---- resolveRecipients --------------------------------------------------

test('resolveRecipients: filter ∪ includeIds (outside filter) − excludeIds, with secondary fan-out and suppression split', async () => {
  const mock = makeMock({
    segmentMembers: [
      segRow({ member_id: M1, family_id: 'f1' }),
      segRow({ member_id: M2, family_id: 'f2' }),
    ],
    memberPool: [
      { member_id: M3, family_id: 'f3', location_id: 'waunakee', birth_date: null, status: 'active' },
    ],
    guardians: {
      f1: { email: 'a@x.com', phone: null, secondary_email: 'a2@x.com' }, // fan-out: two addresses
      f2: { email: 'b@x.com', phone: null, secondary_email: null },       // suppressed below
      f3: { email: 'c@x.com', phone: null, secondary_email: null },       // hand-picked, outside filter
    },
    suppressed: ['b@x.com'],
  });

  const res = await resolveRecipients(mock.pool, financeStaff(), {
    filter: { location: 'waunakee' },
    includeIds: [M3],
    excludeIds: [],
  });

  const willAddrs = res.willSend.map(r => r.email).sort();
  assert.deepEqual(willAddrs, ['a2@x.com', 'a@x.com', 'c@x.com']); // M1 primary+secondary, M3; M2 suppressed
  assert.equal(res.suppressed.length, 1);
  assert.equal(res.suppressed[0].email, 'b@x.com');
  // A suppressed address is NEVER in willSend.
  assert.ok(!res.willSend.some(r => r.email === 'b@x.com'));
  // M3 is outside the filter but included.
  assert.ok(res.memberIds.includes(M3));
  assert.equal(res.filterMatched, 2);
});

test('resolveRecipients: excludeIds removes a member even if the filter matched it', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' }), segRow({ member_id: M2, family_id: 'f2' })],
    guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: null }, f2: { email: 'b@x.com', phone: null, secondary_email: null } },
  });
  const res = await resolveRecipients(mock.pool, financeStaff(), { filter: { location: 'waunakee' }, excludeIds: [M2] });
  assert.deepEqual(res.willSend.map(r => r.email), ['a@x.com']);
  assert.ok(!res.memberIds.includes(M2));
});

test('resolveRecipients: a shared household address is de-duplicated to one recipient', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' }), segRow({ member_id: M2, family_id: 'f1' })], // siblings
    guardians: { f1: { email: 'parent@x.com', phone: null, secondary_email: null } },
  });
  const res = await resolveRecipients(mock.pool, financeStaff(), { filter: { location: 'waunakee' } });
  assert.deepEqual(res.willSend.map(r => r.email), ['parent@x.com']);
});

test('resolveRecipients: a hand-picked member outside the actor\'s scope is refused', async () => {
  const mock = makeMock({
    memberPool: [{ member_id: M3, family_id: 'f3', location_id: 'verona', birth_date: null, status: 'active' }],
  });
  await assert.rejects(
    resolveRecipients(mock.pool, financeStaff(['waunakee']), { includeIds: [M3] }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('resolveRecipients: empty audience (no filter, no includes) is refused', async () => {
  const mock = makeMock();
  await assert.rejects(
    resolveRecipients(mock.pool, financeStaff(), {}),
    (e: unknown) => e instanceof CrmError && e.code === 'empty_audience',
  );
});

test('resolveRecipients: a tiers/teams filter is accepted as a no-op and surfaced in unapplied', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' }), segRow({ member_id: M2, family_id: 'f2' })],
    guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: null }, f2: { email: 'b@x.com', phone: null, secondary_email: null } },
  });
  const res = await resolveRecipients(mock.pool, financeAdmin(), {
    filter: { location: 'waunakee', tiers: ['adp'], teams: ['demo_team'] },
  });
  // The segment query DID run (no over-send guard throwing), and tier/team didn't narrow it.
  assert.ok(mock.seenSql.some(s => s.toLowerCase().includes('from members')));
  assert.equal(res.filterMatched, 2);
  assert.deepEqual(res.willSend.map(r => r.email).sort(), ['a@x.com', 'b@x.com']);
  // The no-op is surfaced, not silent.
  assert.deepEqual(res.unapplied, ['tiers', 'teams']);
});

// ---- audienceOptions (data-driven) --------------------------------------

test('audienceOptions: programs + ranks come from the data; tiers/teams are reserved, unavailable dimensions', async () => {
  const mock = makeMock({
    optionPrograms: ['mini_tigers', 'taekwondo', 'tigers'],
    optionRanks: [
      { id: 'r-white', name: 'White Belt', canonical_id: 'songahm.white' },
      { id: 'r-orange', name: 'Orange Belt', canonical_id: 'songahm.orange' },
    ],
  });
  const res = await audienceOptions(mock.pool, financeAdmin(), 'waunakee');
  const body = res.body as any;
  assert.deepEqual(body.programs, ['mini_tigers', 'taekwondo', 'tigers']); // whatever the data holds, not a hard-coded list
  assert.equal(body.ranks.length, 2);
  assert.equal(body.ranks[0].canonical, 'songahm.white');
  assert.deepEqual(body.tiers, { available: false, values: [] });
  assert.deepEqual(body.teams, { available: false, values: [] });
  // Finance + location scope still applies.
  await assert.rejects(
    audienceOptions(mock.pool, plainStaff(), 'waunakee'),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  await assert.rejects(
    audienceOptions(mock.pool, financeStaff(['waunakee']), 'verona'),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

// ---- countAudience ------------------------------------------------------

test('countAudience: returns matched members and suppressed address count', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' }), segRow({ member_id: M2, family_id: 'f2' })],
    guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: null }, f2: { email: 'b@x.com', phone: null, secondary_email: null } },
    suppressed: ['b@x.com'],
  });
  const res = await countAudience(mock.pool, financeAdmin(), { location: 'waunakee' });
  assert.deepEqual(res, { matched: 2, suppressed: 1, unappliedDimensions: [] });
  // A tier/team selection is counted (as a no-op) and the no-op is reported back.
  const withTier = await countAudience(mock.pool, financeAdmin(), { location: 'waunakee', tiers: ['adp'] });
  assert.equal(withTier.matched, 2);
  assert.deepEqual(withTier.unappliedDimensions, ['tiers']);
});

// ---- previewBroadcast ---------------------------------------------------

test('previewBroadcast: records a gated broadcast + recipient children with correct counts and dry_run true', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' }), segRow({ member_id: M2, family_id: 'f2' })],
    guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: 'a2@x.com' }, f2: { email: 'b@x.com', phone: null, secondary_email: null } },
    suppressed: ['b@x.com'],
  });
  const res = await previewBroadcast(mock.pool, financeAdmin(), {
    locationId: 'waunakee',
    subject: 'Holiday schedule',
    filter: { location: 'waunakee' },
  });
  assert.equal(res.status, 201);
  const body = res.body as any;
  assert.equal(body.broadcast.status, 'previewed');
  assert.equal(body.broadcast.dryRun, true);
  assert.equal(body.broadcast.recipientCount, 2);  // a@x.com + a2@x.com
  assert.equal(body.broadcast.suppressedCount, 1); // b@x.com
  // The From is the selected location's identity (no stored row here → documented default).
  assert.equal(body.broadcast.from.email, body.sender.fromEmail);
  assert.equal(body.sender.source, 'default');
  assert.equal(body.sent, false);
  assert.deepEqual(body.unappliedDimensions, []); // backed-only filter → nothing unapplied
  // Children persisted: 2 will-send + 1 suppressed.
  assert.equal(mock.recipients.filter(r => r.skip_reason == null).length, 2);
  assert.equal(mock.recipients.filter(r => r.skip_reason === 'suppressed').length, 1);
  // Exactly one broadcast row, dry_run true.
  assert.equal(mock.broadcasts.length, 1);
  assert.equal(mock.broadcasts[0].dry_run, true);
  // No charge / gateway / send SQL anywhere.
  assert.equal(sendOrChargeMarkers(mock.seenSql), false);
});

test('previewBroadcast: re-preview by broadcastId UPSERTs in place and replaces children', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' })],
    memberPool: [{ member_id: M2, family_id: 'f2', location_id: 'waunakee', birth_date: null, status: 'active' }],
    guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: null }, f2: { email: 'b@x.com', phone: null, secondary_email: null } },
  });
  const first = await previewBroadcast(mock.pool, financeAdmin(), { locationId: 'waunakee', subject: 'v1', filter: { location: 'waunakee' } });
  const id = (first.body as any).broadcast.id;
  assert.equal(mock.recipients.length, 1);

  const second = await previewBroadcast(mock.pool, financeAdmin(), {
    locationId: 'waunakee', subject: 'v2', filter: { location: 'waunakee' }, includeIds: [M2], broadcastId: id,
  });
  assert.equal(second.status, 200);
  assert.equal(mock.broadcasts.length, 1);                 // still one row
  assert.equal((second.body as any).broadcast.subject, 'v2');
  assert.equal((second.body as any).broadcast.recipientCount, 2);
  assert.equal(mock.recipients.length, 2);                 // children replaced (not appended)
});

test('previewBroadcast: filter targeting another school is refused', async () => {
  const mock = makeMock();
  await assert.rejects(
    previewBroadcast(mock.pool, financeAdmin(), { locationId: 'waunakee', subject: 's', filter: { location: 'verona' } }),
    (e: unknown) => e instanceof CrmError && e.code === 'location_mismatch',
  );
});

// ---- list / drill -------------------------------------------------------

test('getBroadcast / listBroadcasts: drill shows recipient lines; list is location-scoped', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' })],
    guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: null } },
  });
  const made = await previewBroadcast(mock.pool, financeAdmin(), { locationId: 'waunakee', subject: 's', filter: { location: 'waunakee' } });
  const id = (made.body as any).broadcast.id;

  const drill = await getBroadcast(mock.pool, financeAdmin(), id);
  assert.equal((drill.body as any).willSend[0].email, 'a@x.com');

  const list = await listBroadcasts(mock.pool, financeStaff(['waunakee']));
  assert.equal((list.body as any).broadcasts.length, 1);
  // A staff member who cannot see the school gets nothing.
  const other = await listBroadcasts(mock.pool, financeStaff(['verona']));
  assert.equal((other.body as any).broadcasts.length, 0);
});

// ---- the send path is a guarded stub ------------------------------------

test('sendBroadcast: refuses when delivery is off and calls NO sender/fetch', async () => {
  const mock = makeMock();
  let senderCalls = 0;
  const sender = async () => { senderCalls++; return { providerMessageId: 'x' }; };
  await assert.rejects(
    sendBroadcast(mock.pool, financeAdmin(), { locationId: 'waunakee', subject: 's' }, { AUTOMATION_DELIVERY_ENABLED: '0' }, { sender }),
    (e: unknown) => e instanceof CrmError && e.code === 'email_delivery_disabled',
  );
  // Absent flag is also off.
  await assert.rejects(
    sendBroadcast(mock.pool, financeAdmin(), { locationId: 'waunakee', subject: 's' }, {}, { sender }),
    (e: unknown) => e instanceof CrmError && e.code === 'email_delivery_disabled',
  );
  assert.equal(senderCalls, 0);
  // Even past the gate, there is no live send path in this build.
  await assert.rejects(
    sendBroadcast(mock.pool, financeAdmin(), { locationId: 'waunakee', subject: 's' }, { AUTOMATION_DELIVERY_ENABLED: '1' }, { sender }),
    (e: unknown) => e instanceof CrmError && e.code === 'broadcast_send_not_implemented',
  );
  assert.equal(senderCalls, 0);
});

// ---- scope + payload guards ---------------------------------------------

test('finance + location scope is enforced across the handlers', async () => {
  const mock = makeMock({ segmentMembers: [] });
  // Non-finance staff → 403.
  await assert.rejects(
    countAudience(mock.pool, plainStaff(), { location: 'waunakee' }),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
  // Finance staff, school out of scope → 404.
  await assert.rejects(
    countAudience(mock.pool, financeStaff(['waunakee']), { location: 'verona' }),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
  // Unknown school → 400.
  await assert.rejects(
    countAudience(mock.pool, financeAdmin(), { location: 'eastmadison' }),
    (e: unknown) => e instanceof CrmError && e.status === 400,
  );
});

test('a card/phone payload is rejected before any resolution', async () => {
  const mock = makeMock({ segmentMembers: [] });
  await assert.rejects(
    previewBroadcast(mock.pool, financeAdmin(), { locationId: 'waunakee', subject: 'Hi', includeIds: ['4111 1111 1111 1111'], filter: { location: 'waunakee' } }),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  // No segment query ever ran.
  assert.ok(!mock.seenSql.some(s => s.toLowerCase().includes('left join lateral')));
});

test('handleAudience: unauthenticated is refused; routes dispatch to the right handler', async () => {
  const mock = makeMock({
    segmentMembers: [segRow({ member_id: M1, family_id: 'f1' })],
    guardians: { f1: { email: 'a@x.com', phone: null, secondary_email: null } },
  });
  await assert.rejects(
    handleAudience({ method: 'POST', parts: ['v1', 'audience', 'count'], search: new URLSearchParams(), actor: null, body: {}, pool: mock.pool }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
  const count = await handleAudience({
    method: 'POST', parts: ['v1', 'audience', 'count'], search: new URLSearchParams(),
    actor: financeAdmin(), body: { location: 'waunakee' }, pool: mock.pool,
  });
  assert.equal((count.body as any).matched, 1);
  const sender = await handleAudience({
    method: 'GET', parts: ['v1', 'locations', 'waunakee', 'email-sender'], search: new URLSearchParams(),
    actor: financeAdmin(), body: {}, pool: mock.pool,
  });
  assert.equal((sender.body as any).sender.locationId, 'waunakee');
});
