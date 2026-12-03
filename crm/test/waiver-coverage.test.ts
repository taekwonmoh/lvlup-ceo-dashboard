/**
 * Waiver coverage / compliance report (leg-waiver). DB-free and network-free.
 *
 * Two halves, both proven never-sign / never-charge:
 *   - The PURE classifier (evaluateCoverage): for each active member, classify the
 *     applicable membership waiver template(s) as covered / missing / needs_resign /
 *     not_applicable — across signed-current, unsigned, signed-older-with-resign,
 *     signed-older-no-resign, brand/location rule selection, add/remove overrides,
 *     and the rollup + per-location counts.
 *   - The DB-backed handlers (getCoverageReport / recordCoverageSnapshot /
 *     handleWaiverCoverage / subjectTypeFor) through an injected in-memory pg mock:
 *     finance-scoped; an unknown location is refused; a non-finance actor is refused;
 *     an all-schools view needs full-school access; a card/phone payload is rejected;
 *     the snapshot UPSERT is idempotent; and NO signature/charge/gateway SQL is ever
 *     issued.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCoverage,
  getCoverageReport,
  handleWaiverCoverage,
  isWaiverCoveragePath,
  recordCoverageSnapshot,
  subjectTypeFor,
  type CoverageInput,
  type CoverageMember,
  type CoverageOverride,
  type CoverageRule,
  type CoverageSignature,
  type CoverageVersion,
} from '../src/waiver-coverage.ts';
import type { Actor } from '../src/auth.ts';
import type { SqlPool } from '../src/query.ts';
import { CrmError } from '../src/errors.ts';

// ===========================================================================
// Part A — the pure classifier (no DB, no env)
// ===========================================================================

const CLOCK = { generatedAt: '2026-12-02T12:00:00Z' };

// A standard two-template library: an LVLUP membership waiver now on v2 (v2 demands a
// re-sign) and a Go Ninja membership waiver on v1.
const VERSIONS: CoverageVersion[] = [
  { templateCode: 'lvlup_membership', versionId: 'lvlup_membership-v1', versionNumber: 1, requireResign: false, published: true },
  { templateCode: 'lvlup_membership', versionId: 'lvlup_membership-v2', versionNumber: 2, requireResign: true, published: true },
  { templateCode: 'goninja_membership', versionId: 'goninja_membership-v1', versionNumber: 1, requireResign: false, published: true },
  { templateCode: 'fitboxing_adult', versionId: 'fitboxing_adult-v1', versionNumber: 1, requireResign: false, published: true },
];

const RULES: CoverageRule[] = [
  { subjectKind: 'membership', subjectType: 'tkd', templateCode: 'lvlup_membership', locationId: null, brand: '', required: true },
  { subjectKind: 'membership', subjectType: 'mini_tigers', templateCode: 'lvlup_membership', locationId: null, brand: '', required: true },
  { subjectKind: 'membership', subjectType: 'goninja', templateCode: 'goninja_membership', locationId: null, brand: '', required: true },
  { subjectKind: 'membership', subjectType: 'fitboxing', templateCode: 'fitboxing_adult', locationId: null, brand: 'lvlup', required: true },
];

const member = (over: Partial<CoverageMember> & { id: string }): CoverageMember => ({
  locationId: 'waunakee',
  brand: 'lvlup',
  subjectType: 'tkd',
  ...over,
});
const sig = (memberId: string, templateCode: string, versionNumber: number): CoverageSignature => ({
  memberId,
  templateCode,
  versionId: `${templateCode}-v${versionNumber}`,
  versionNumber,
});

function run(partial: Partial<CoverageInput> & { members: CoverageMember[] }) {
  return evaluateCoverage(
    { rules: RULES, templateVersions: VERSIONS, signatures: [], overrides: [], ...partial },
    CLOCK,
  );
}

test('isWaiverCoveragePath matches the leg-waiver coverage routes only', () => {
  assert.equal(isWaiverCoveragePath('GET', ['v1', 'waivers', 'coverage']), true);
  assert.equal(isWaiverCoveragePath('POST', ['v1', 'waivers', 'coverage', 'snapshot']), true);
  // Wrong methods / shapes
  assert.equal(isWaiverCoveragePath('POST', ['v1', 'waivers', 'coverage']), false);
  assert.equal(isWaiverCoveragePath('GET', ['v1', 'waivers', 'coverage', 'snapshot']), false);
  assert.equal(isWaiverCoveragePath('GET', ['v1', 'waivers', 'coverage', 'xyz']), false);
  // Does not steal the general waiver routes or anything else
  assert.equal(isWaiverCoveragePath('GET', ['v1', 'waivers', 'templates']), false);
  assert.equal(isWaiverCoveragePath('GET', ['v1', 'waivers', 'rules']), false);
  assert.equal(isWaiverCoveragePath('POST', ['v1', 'waivers', 'sign']), false);
});

test('covered: a valid signature on the current version', () => {
  const r = run({ members: [member({ id: 'm1' })], signatures: [sig('m1', 'lvlup_membership', 2)] });
  assert.equal(r.members[0].status, 'covered');
  assert.deepEqual(r.members[0].requiredTemplateCodes, ['lvlup_membership']);
  assert.equal(r.members[0].templates[0].currentVersionNumber, 2);
  assert.equal(r.members[0].templates[0].signedVersionNumber, 2);
  assert.deepEqual(r.counts, { covered: 1, missing: 0, needsResign: 0, notApplicable: 0, total: 1 });
});

test('missing: no signature for the applicable template', () => {
  const r = run({ members: [member({ id: 'm1' })] });
  assert.equal(r.members[0].status, 'missing');
  assert.equal(r.members[0].templates[0].signedVersionNumber, null);
  assert.deepEqual(r.counts, { covered: 0, missing: 1, needsResign: 0, notApplicable: 0, total: 1 });
});

test('needs_resign: signed an older version and a newer version requires a re-sign', () => {
  // Signed v1; current is v2 with require_resign = true.
  const r = run({ members: [member({ id: 'm1' })], signatures: [sig('m1', 'lvlup_membership', 1)] });
  assert.equal(r.members[0].status, 'needs_resign');
  assert.equal(r.members[0].templates[0].signedVersionNumber, 1);
  assert.equal(r.members[0].templates[0].currentVersionNumber, 2);
  assert.deepEqual(r.counts, { covered: 0, missing: 0, needsResign: 1, notApplicable: 0, total: 1 });
});

test('covered: signed an older version but no newer version requires a re-sign', () => {
  // Same library but v2 does NOT demand a re-sign -> an older signature still counts.
  const versions: CoverageVersion[] = VERSIONS.map(v =>
    v.versionId === 'lvlup_membership-v2' ? { ...v, requireResign: false } : v,
  );
  const r = evaluateCoverage(
    { members: [member({ id: 'm1' })], rules: RULES, templateVersions: versions, signatures: [sig('m1', 'lvlup_membership', 1)] },
    CLOCK,
  );
  assert.equal(r.members[0].status, 'covered');
  assert.deepEqual(r.counts, { covered: 1, missing: 0, needsResign: 0, notApplicable: 0, total: 1 });
});

test('brand selection: a Go Ninja member needs the Go Ninja membership waiver', () => {
  const r = run({
    members: [member({ id: 'm1', brand: 'goninja', locationId: 'goninjaW', subjectType: 'goninja' })],
    signatures: [sig('m1', 'goninja_membership', 1)],
  });
  assert.deepEqual(r.members[0].requiredTemplateCodes, ['goninja_membership']);
  assert.equal(r.members[0].status, 'covered');
});

test('brand selection: a brand-scoped rule only applies to its brand', () => {
  // fitboxing is lvlup-only. A member whose subjectType is fitboxing but brand goninja
  // matches no required rule -> not_applicable.
  const lvlupFit = run({ members: [member({ id: 'm1', subjectType: 'fitboxing' })] });
  assert.deepEqual(lvlupFit.members[0].requiredTemplateCodes, ['fitboxing_adult']);
  assert.equal(lvlupFit.members[0].status, 'missing');

  const ninjaFit = run({ members: [member({ id: 'm2', brand: 'goninja', locationId: 'goninjaW', subjectType: 'fitboxing' })] });
  assert.deepEqual(ninjaFit.members[0].requiredTemplateCodes, []);
  assert.equal(ninjaFit.members[0].status, 'not_applicable');
});

test('location selection: a location-scoped rule only applies at its location', () => {
  const rules: CoverageRule[] = [
    { subjectKind: 'membership', subjectType: 'tkd', templateCode: 'lvlup_membership', locationId: 'verona', brand: '', required: true },
  ];
  const atVerona = evaluateCoverage(
    { members: [member({ id: 'm1', locationId: 'verona' })], rules, templateVersions: VERSIONS, signatures: [] },
    CLOCK,
  );
  assert.deepEqual(atVerona.members[0].requiredTemplateCodes, ['lvlup_membership']);
  assert.equal(atVerona.members[0].status, 'missing');

  const elsewhere = evaluateCoverage(
    { members: [member({ id: 'm1', locationId: 'waunakee' })], rules, templateVersions: VERSIONS, signatures: [] },
    CLOCK,
  );
  assert.deepEqual(elsewhere.members[0].requiredTemplateCodes, []);
  assert.equal(elsewhere.members[0].status, 'not_applicable');
});

test('override add: pulls in an extra template the rules would not require', () => {
  const overrides: CoverageOverride[] = [
    { subjectKind: 'membership', subjectId: 'm1', templateCode: 'fitboxing_adult', mode: 'add' },
  ];
  // Covered on the rule template but missing the added one -> missing overall.
  const r = run({ members: [member({ id: 'm1' })], signatures: [sig('m1', 'lvlup_membership', 2)], overrides });
  assert.deepEqual(r.members[0].requiredTemplateCodes, ['fitboxing_adult', 'lvlup_membership']);
  assert.equal(r.members[0].status, 'missing');
  const fit = r.members[0].templates.find(t => t.templateCode === 'fitboxing_adult')!;
  assert.equal(fit.status, 'missing');
});

test('override remove: drops a template the rules would otherwise require', () => {
  const overrides: CoverageOverride[] = [
    { subjectKind: 'membership', subjectId: 'm1', templateCode: 'lvlup_membership', mode: 'remove' },
  ];
  const r = run({ members: [member({ id: 'm1' })], overrides });
  assert.deepEqual(r.members[0].requiredTemplateCodes, []);
  assert.equal(r.members[0].status, 'not_applicable');
});

test('rollup + per-location breakdown across a mixed roster', () => {
  const r = run({
    members: [
      member({ id: 'c1', locationId: 'waunakee' }),                                   // covered
      member({ id: 'm1', locationId: 'waunakee' }),                                   // missing
      member({ id: 'r1', locationId: 'verona' }),                                     // needs_resign
      member({ id: 'g1', locationId: 'goninjaW', brand: 'goninja', subjectType: 'goninja' }), // covered
      member({ id: 'n1', locationId: 'verona', subjectType: 'unmapped' }),            // not_applicable
    ],
    signatures: [
      sig('c1', 'lvlup_membership', 2),
      sig('r1', 'lvlup_membership', 1),
      sig('g1', 'goninja_membership', 1),
    ],
  });
  assert.deepEqual(r.counts, { covered: 2, missing: 1, needsResign: 1, notApplicable: 1, total: 5 });
  const byLoc = Object.fromEntries(r.byLocation.map(l => [l.locationId, l]));
  assert.equal(byLoc.waunakee.covered, 1);
  assert.equal(byLoc.waunakee.missing, 1);
  assert.equal(byLoc.waunakee.total, 2);
  assert.equal(byLoc.verona.needsResign, 1);
  assert.equal(byLoc.verona.notApplicable, 1);
  assert.equal(byLoc.verona.total, 2);
  assert.equal(byLoc.goninjaW.covered, 1);
  // per-location + company totals both add up
  const sum = r.byLocation.reduce((a, l) => a + l.total, 0);
  assert.equal(sum, r.counts.total);
  assert.equal(r.readOnly, true);
  assert.equal(r.live, false);
  assert.equal(r.generatedAt, CLOCK.generatedAt);
});

test('subjectTypeFor maps brand + program onto the waiver subject type', () => {
  assert.equal(subjectTypeFor('goninja', 'goninja'), 'goninja');
  assert.equal(subjectTypeFor('goninja', null), 'goninja');
  assert.equal(subjectTypeFor('lvlup', 'taekwondo'), 'tkd');
  assert.equal(subjectTypeFor('lvlup', 'tigers'), 'tkd');
  assert.equal(subjectTypeFor('lvlup', 'leadership'), 'tkd');
  assert.equal(subjectTypeFor('lvlup', 'mini_tigers'), 'mini_tigers');
  assert.equal(subjectTypeFor('lvlup', null), 'tkd');
  assert.equal(subjectTypeFor('lvlup', 'something_odd'), 'tkd');
});

// ===========================================================================
// Part B — the DB-backed handlers through an in-memory pg mock
// ===========================================================================

type Row = Record<string, any>;

/** SQL that WRITES any table other than this layer's own snapshot table. */
function forbiddenWrites(seenSql: string[]): string[] {
  return seenSql.filter(s => {
    const q = s.toLowerCase().trim();
    if (!/^(insert|update|delete)\b/.test(q)) return false;
    return !/waiver_coverage_snapshots/.test(q);
  });
}
/** Any marker that would mean a signature write, a charge, a gateway call, or a sync. */
function signOrChargeMarkers(seenSql: string[]): boolean {
  return seenSql.some(s =>
    /insert into waiver_signatures|authorize|gateway|refundtransaction|submit|intuit|\bcharge\b/i.test(s));
}

type MockData = {
  members?: Row[];
  rules?: Row[];
  versions?: Row[];
  signatures?: Row[];
  overrides?: Row[];
};

function makeMock(data: MockData = {}) {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const snapshots: Row[] = [];
  const seenSql: string[] = [];

  const query = async (sql: string, params: unknown[] = []) => {
    seenSql.push(sql);
    const q = sql.toLowerCase();

    if (q.includes('from members') && q.includes('join locations')) {
      const loc = params[0] == null ? null : String(params[0]);
      const brand = params[1] == null ? null : String(params[1]);
      const rows = (data.members ?? []).filter(
        r => (loc === null || r.location_id === loc) && (brand === null || r.brand === brand),
      );
      return { rows, rowCount: rows.length };
    }
    if (q.includes('from waiver_rules')) return { rows: data.rules ?? [], rowCount: (data.rules ?? []).length };
    if (q.includes('from waiver_template_versions')) return { rows: data.versions ?? [], rowCount: (data.versions ?? []).length };
    if (q.includes('from waiver_signatures')) return { rows: data.signatures ?? [], rowCount: (data.signatures ?? []).length };
    if (q.includes('from waiver_item_overrides')) return { rows: data.overrides ?? [], rowCount: (data.overrides ?? []).length };

    if (q.startsWith('insert into waiver_coverage_snapshots')) {
      const [taken_on, scope_location, scope_brand, covered, missing, needs_resign, not_applicable, total, prepared_by] = params as any[];
      const key = `${taken_on}|${scope_location ?? '__all__'}|${scope_brand ?? ''}`;
      let row = snapshots.find(r => r._key === key);
      let updated: boolean;
      if (row) {
        Object.assign(row, { covered, missing, needs_resign, not_applicable, total, prepared_by, updated_at: '2026-12-02T13:00:00Z' });
        updated = true;
      } else {
        row = {
          _key: key, id: uuid(), taken_on, scope_location: scope_location ?? null, scope_brand: scope_brand ?? null,
          covered, missing, needs_resign, not_applicable, total, prepared_by,
          created_at: '2026-12-02T12:00:00Z', updated_at: '2026-12-02T12:00:00Z',
        };
        snapshots.push(row);
        updated = false;
      }
      return { rows: [{ ...row, updated }], rowCount: 1 };
    }
    throw new Error('unexpected sql: ' + sql);
  };

  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client } as unknown as SqlPool;
  return { pool, snapshots, seenSql };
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

const DB_VERSIONS: Row[] = [
  { template_code: 'lvlup_membership', version_id: 'lvlup_membership-v1', version_number: 1, require_resign: false, published: true },
  { template_code: 'lvlup_membership', version_id: 'lvlup_membership-v2', version_number: 2, require_resign: true, published: true },
  { template_code: 'goninja_membership', version_id: 'goninja_membership-v1', version_number: 1, require_resign: false, published: true },
];
const DB_RULES: Row[] = [
  { subject_kind: 'membership', subject_type: 'tkd', template_code: 'lvlup_membership', location_id: null, brand: '', required: true },
  { subject_kind: 'membership', subject_type: 'goninja', template_code: 'goninja_membership', location_id: null, brand: '', required: true },
];

function fullData(): MockData {
  return {
    members: [
      { id: 'm-wau-cov', location_id: 'waunakee', brand: 'lvlup', program: 'taekwondo' },
      { id: 'm-wau-miss', location_id: 'waunakee', brand: 'lvlup', program: 'taekwondo' },
      { id: 'm-ver-res', location_id: 'verona', brand: 'lvlup', program: 'taekwondo' },
    ],
    rules: DB_RULES,
    versions: DB_VERSIONS,
    signatures: [
      { subject_id: 'm-wau-cov', template_code: 'lvlup_membership', version_id: 'lvlup_membership-v2', version_number: 2 },
      { subject_id: 'm-ver-res', template_code: 'lvlup_membership', version_id: 'lvlup_membership-v1', version_number: 1 },
    ],
    overrides: [],
  };
}

test('getCoverageReport: company-wide report for a finance admin', async () => {
  const mock = makeMock(fullData());
  const res = await getCoverageReport(mock.pool, financeAdmin(), {}, CLOCK);
  assert.equal(res.status, 200);
  const body = res.body as any;
  assert.deepEqual(body.scope, { brand: null, locationId: null });
  assert.deepEqual(body.counts, { covered: 1, missing: 1, needsResign: 1, notApplicable: 0, total: 3 });
  assert.equal(body.readOnly, true);
  assert.equal(body.live, false);
  // never a write, never a signature/charge
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
  assert.equal(signOrChargeMarkers(mock.seenSql), false);
});

test('getCoverageReport: a location filter scopes the read and the member SQL', async () => {
  const mock = makeMock(fullData());
  const res = await getCoverageReport(mock.pool, financeAdmin(), { location: 'waunakee' }, CLOCK);
  const body = res.body as any;
  assert.deepEqual(body.scope, { brand: null, locationId: 'waunakee' });
  assert.deepEqual(body.counts, { covered: 1, missing: 1, needsResign: 0, notApplicable: 0, total: 2 });
});

test('getCoverageReport: an unknown location is refused', async () => {
  const mock = makeMock(fullData());
  await assert.rejects(
    () => getCoverageReport(mock.pool, financeAdmin(), { location: 'eastmadison' }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.code === 'bad_location',
  );
});

test('getCoverageReport: a scoped finance staff cannot read another school', async () => {
  const mock = makeMock(fullData());
  await assert.rejects(
    () => getCoverageReport(mock.pool, financeStaff(['waunakee']), { location: 'verona' }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.status === 404,
  );
});

test('getCoverageReport: an all-schools view needs full-school access', async () => {
  const mock = makeMock(fullData());
  await assert.rejects(
    () => getCoverageReport(mock.pool, financeStaff(['waunakee']), {}, CLOCK),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('getCoverageReport: a non-finance actor is refused', async () => {
  const mock = makeMock(fullData());
  await assert.rejects(
    () => getCoverageReport(mock.pool, plainStaff(), { location: 'waunakee' }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.status === 403,
  );
});

test('getCoverageReport: a posted card/phone payload is rejected', async () => {
  const mock = makeMock(fullData());
  await assert.rejects(
    () => getCoverageReport(mock.pool, financeAdmin(), { location: 'waunakee', cardNumber: '4111111111111111' } as any, CLOCK),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
});

test('recordCoverageSnapshot: UPSERTs the attestation and is idempotent', async () => {
  const mock = makeMock(fullData());
  const first = await recordCoverageSnapshot(mock.pool, financeAdmin(), { locationId: 'waunakee' }, CLOCK);
  assert.equal(first.status, 201);
  const b1 = first.body as any;
  assert.deepEqual(b1.counts, { covered: 1, missing: 1, needsResign: 0, notApplicable: 0, total: 2 });
  assert.deepEqual(b1.scope, { brand: null, locationId: 'waunakee' });
  assert.equal(b1.idempotent, false);
  assert.equal(b1.charged, false);
  assert.equal(b1.live, false);

  // Re-attesting the same scope the same day updates in place (200), one row.
  const second = await recordCoverageSnapshot(mock.pool, financeAdmin(), { locationId: 'waunakee' }, CLOCK);
  assert.equal(second.status, 200);
  const b2 = second.body as any;
  assert.equal(b2.idempotent, true);
  assert.equal(b2.id, b1.id);
  assert.equal(mock.snapshots.length, 1);
  // only its own table is written
  assert.deepEqual(forbiddenWrites(mock.seenSql), []);
  assert.equal(signOrChargeMarkers(mock.seenSql), false);
});

test('recordCoverageSnapshot: a card payload is rejected before any write', async () => {
  const mock = makeMock(fullData());
  await assert.rejects(
    () => recordCoverageSnapshot(mock.pool, financeAdmin(), { locationId: 'waunakee', payment: { pan: '4111111111111111' } }, CLOCK),
    (e: unknown) => e instanceof CrmError && e.code === 'card_not_allowed',
  );
  assert.equal(mock.snapshots.length, 0);
});

test('handleWaiverCoverage: dispatches GET report and POST snapshot; refuses anon', async () => {
  const mock = makeMock(fullData());
  const search = new URLSearchParams({ locationId: 'waunakee' });
  const get = await handleWaiverCoverage({ method: 'GET', parts: ['v1', 'waivers', 'coverage'], search, actor: financeAdmin(), body: {}, pool: mock.pool });
  assert.equal(get.status, 200);

  const post = await handleWaiverCoverage({
    method: 'POST', parts: ['v1', 'waivers', 'coverage', 'snapshot'],
    search: new URLSearchParams(), actor: financeAdmin(), body: { locationId: 'waunakee' }, pool: mock.pool,
  });
  assert.equal(post.status, 201);

  await assert.rejects(
    () => handleWaiverCoverage({ method: 'GET', parts: ['v1', 'waivers', 'coverage'], search: new URLSearchParams(), actor: null, body: {}, pool: mock.pool }),
    (e: unknown) => e instanceof CrmError && e.status === 401,
  );
});
