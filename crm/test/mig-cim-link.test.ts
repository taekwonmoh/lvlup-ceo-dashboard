/**
 * mig-cim-link: map each migrated member/household to its Authorize.net CIM
 * customer profile so cutover recurring billing can later resolve the right
 * saved payment method — an IDENTIFIER crosswalk only (merchantCustomerId /
 * customerProfileId / paymentProfileId are opaque references, never card data).
 *
 * DB-free and network-free. The mapping (`normalizeCimProfiles`, `planCimLinks`)
 * is pure; the loader (`importCimLinks`) writes through an injected client, so
 * these tests run the real member load (`importStaging`) and then the CIM-link
 * load against a small in-memory Postgres mock. That lets a clean link, an
 * explicit UNLINKED outcome (no profile / no payment method, never fabricated),
 * an idempotent re-run, an update-in-place, masked brand/last-4/exp carried
 * without any PAN, canonical location mapping, and malformed rows rejected all
 * be asserted without a real database.
 *
 * The safety property under test: the loader records IDENTIFIERS and masked
 * metadata only, never writes payment_profiles or memberships, never charges,
 * and a last-4 is stored only when it is exactly four digits (a PAN is refused).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseStagingImport,
  importStaging,
  importCimLinks,
  type Db,
} from '../src/import-job.ts';
import {
  normalizeCimProfiles,
  planCimLinks,
} from '../src/payment-link.ts';
import type { CimProfile } from '../src/gymdesk.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');
const cimFixture = () => (JSON.parse(fixture('cim-profiles.json')) as { profiles: CimProfile[] }).profiles;

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps just enough state to make importStaging and
// importCimLinks behave: the identity crosswalk importStaging writes (which the
// CIM-link load enumerates to find every imported member) and the
// imported_cim_links rows by (location, GymDesk member id). payment_profiles and
// membership writes are counted so the test can assert the loader never touches
// the charge path.
// ---------------------------------------------------------------------------

type CrosswalkRow = { gymdesk_member_id: string; member_id: string; family_id: string; location_id: string };
type LinkRow = Record<string, unknown>;

type MockState = {
  crosswalkByKey: Map<string, CrosswalkRow>;
  cimLinksByKey: Map<string, LinkRow>;
  membershipWrites: number;
  paymentProfileWrites: number;
  importRuns: { source: string; summary: unknown }[];
};

function makeDb(): { db: Db; state: MockState } {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const state: MockState = {
    crosswalkByKey: new Map(),
    cimLinksByKey: new Map(),
    membershipWrites: 0,
    paymentProfileWrites: 0,
    importRuns: [],
  };
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();

      // --- imported_cim_links ----------------------------------------------
      if (q.includes('from imported_cim_links')) {
        const key = `${params[0]}|${params[1]}`;
        const row = state.cimLinksByKey.get(key);
        return row ? { rows: [row], rowCount: 1 } : empty;
      }
      if (q.includes('insert into imported_cim_links')) {
        const key = `${params[0]}|${params[1]}`;
        state.cimLinksByKey.set(key, {
          location_id: params[0], gymdesk_member_id: params[1], member_id: params[2], family_id: params[3],
          link_state: params[4], unlinked_reason: params[5], customer_profile_id: params[6],
          payment_profile_id: params[7], method_type: params[8], brand: params[9], card_last4: params[10],
          exp_month: params[11], exp_year: params[12],
        });
        return empty;
      }
      if (q.includes('update imported_cim_links')) {
        const key = `${params[0]}|${params[1]}`;
        const prev = state.cimLinksByKey.get(key) || {};
        state.cimLinksByKey.set(key, {
          ...prev,
          member_id: params[2], family_id: params[3], link_state: params[4], unlinked_reason: params[5],
          customer_profile_id: params[6], payment_profile_id: params[7], method_type: params[8],
          brand: params[9], card_last4: params[10], exp_month: params[11], exp_year: params[12],
        });
        return empty;
      }

      // --- identity crosswalk: importStaging writes it; the CIM load reads it -
      if (q.includes('insert into crm_private.identity_crosswalk')) {
        // params: [memberUuid, familyId, locationId, merchantLocationId, memberId, studentKey, keptIds]
        const key = `${params[2]}|${params[4]}`;
        state.crosswalkByKey.set(key, {
          gymdesk_member_id: String(params[4]),
          member_id: String(params[0]),
          family_id: String(params[1]),
          location_id: String(params[2]),
        });
        return empty;
      }
      if (q.includes('from crm_private.identity_crosswalk')) {
        return { rows: [...state.crosswalkByKey.values()], rowCount: state.crosswalkByKey.size };
      }

      // --- charge-path tables the loader must never touch -------------------
      if (q.includes('into payment_profiles')) { state.paymentProfileWrites += 1; return empty; }

      // --- importStaging ----------------------------------------------------
      if (q.includes('from guardians g') && q.includes('guardian_families')) return empty;
      if (q.includes('insert into families')) return { rows: [{ id: uuid() }], rowCount: 1 };
      if (q.includes('insert into memberships')) { state.membershipWrites += 1; return { rows: [{ id: uuid() }], rowCount: 1 }; }
      if (q.includes('update memberships')) { state.membershipWrites += 1; return empty; }
      if (q.includes('select id from memberships')) return empty;
      if (q.includes('insert into import_runs')) {
        const source = (sql.match(/values\s*\(\s*'([^']+)'/i) || [])[1] || '';
        state.importRuns.push({ source, summary: params[params.length - 1] });
        return empty;
      }
      // Any other insert that asks for an id (members, crosswalk returning, plans) gets one.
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
function membersCsv(rows: { id: string; first: string; last: string; status: string; email: string; loc: string }[]): string {
  const header = 'member_id,first_name,last_name,status,joined,rank,email,location,plan,amount';
  const body = rows.map(r => `${r.id},${r.first},${r.last},${r.status},01/01/2025,White,${r.email},${r.loc},Standard,200.00`);
  return [header, ...body].join('\n') + '\n';
}

// ---------------------------------------------------------------------------

test('a family with a matching CIM profile links with the right customer and payment profile ids', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  const normalized = normalizeCimProfiles(cimFixture());
  assert.equal(normalized.rejected.length, 0);
  const result = await importCimLinks(db, { profiles: normalized.profiles, parserRejected: normalized.rejected });

  // Members 10000001 (waunakee) and 10000002 (verona) each have a CIM profile
  // with a stored payment method → linked. 10000003 has a profile but no payment
  // method → unlinked. The inactive member (10000004) was never imported, so it
  // is not even enumerated.
  assert.equal(result.linked, 2);
  assert.equal(result.unlinked, 1);
  assert.equal(state.cimLinksByKey.size, 3);

  const byMember = new Map(result.outcomes.map(o => [o.gymdeskMemberId, o]));
  const avery = byMember.get('10000001');
  assert.equal(avery?.outcome, 'linked');
  assert.equal(avery?.linkState, 'linked');
  assert.equal(avery?.locationId, 'waunakee');
  assert.equal(avery?.customerProfileId, '900000001');
  assert.equal(avery?.paymentProfileId, '800000001');
  assert.equal(avery?.brand, 'Visa');

  const blake = byMember.get('10000002');
  assert.equal(blake?.outcome, 'linked');
  assert.equal(blake?.locationId, 'verona');
  assert.equal(blake?.customerProfileId, '900000002');
  assert.equal(blake?.paymentProfileId, '800000002');

  // The CIM profile for a merchant customer id that matches no imported member
  // (99999999 → customer 900000099) is reported for mig-validate, not linked.
  assert.deepEqual(result.orphanProfiles, ['900000099']);

  // A durable per-entity record was written for mig-validate, and the loader
  // never touched the charge path.
  assert.ok(state.importRuns.some(r => r.source === 'gymdesk-cim-links'));
  assert.equal(state.paymentProfileWrites, 0);
});

test('a family with no matching CIM profile is recorded UNLINKED, never fabricated', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  // Drop 10000002's profile entirely → that member has NO profile. Keep
  // 10000003's method-less profile → that member has a profile but no method.
  const profiles = cimFixture().filter(p => p.merchantCustomerId !== '10000002');
  const result = await importCimLinks(db, { profiles });

  const byMember = new Map(result.outcomes.map(o => [o.gymdeskMemberId, o]));

  // No profile at all → unlinked / no_profile, every id null (nothing invented).
  const noProfile = byMember.get('10000002');
  assert.equal(noProfile?.outcome, 'unlinked');
  assert.equal(noProfile?.linkState, 'unlinked');
  assert.equal(noProfile?.unlinkedReason, 'no_profile');
  assert.equal(noProfile?.customerProfileId, null);
  assert.equal(noProfile?.paymentProfileId, null);

  // A profile with no stored payment method → unlinked / no_payment_method. The
  // customer profile id is kept for reference, but there is no chargeable method.
  const noMethod = byMember.get('10000003');
  assert.equal(noMethod?.outcome, 'unlinked');
  assert.equal(noMethod?.unlinkedReason, 'no_payment_method');
  assert.equal(noMethod?.customerProfileId, '900000003');
  assert.equal(noMethod?.paymentProfileId, null);

  // The stored unlinked rows carry the reason, not a guessed profile.
  assert.equal(state.cimLinksByKey.get('verona|10000002')?.link_state, 'unlinked');
  assert.equal(state.cimLinksByKey.get('waunakee|10000003')?.unlinked_reason, 'no_payment_method');
  assert.equal(result.linked, 1);
  assert.equal(result.unlinked, 2);
});

test('a re-run is idempotent and does NOT duplicate a link', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  const profiles = normalizeCimProfiles(cimFixture()).profiles;

  const first = await importCimLinks(db, { profiles });
  assert.equal(first.linked + first.unlinked, 3);
  assert.equal(first.updated, 0);
  assert.equal(first.unchanged, 0);

  const sizeAfterFirst = state.cimLinksByKey.size;
  const second = await importCimLinks(db, { profiles });

  // Same export → every row unchanged, nothing new, no duplicate rows.
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 3);
  assert.equal(second.outcomes.every(o => o.outcome === 'unchanged'), true);
  assert.equal(state.cimLinksByKey.size, sizeAfterFirst);
  assert.equal(state.paymentProfileWrites, 0);
});

test('a changed CIM profile updates the existing link in place', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  const base = normalizeCimProfiles(cimFixture()).profiles;
  await importCimLinks(db, { profiles: base });
  const sizeAfterFirst = state.cimLinksByKey.size;

  // The family re-collected: member 10000001 now has a new payment profile id
  // plus masked metadata the first export lacked.
  const changed = base.map(p =>
    p.merchantCustomerId === '10000001'
      ? { ...p, paymentProfileId: '800000111', last4: '4242', expMonth: 7, expYear: 2029, methodType: 'card' as const }
      : p,
  );
  const result = await importCimLinks(db, { profiles: changed });

  assert.equal(result.updated, 1);
  assert.equal(result.unchanged, 2);
  assert.equal(state.cimLinksByKey.size, sizeAfterFirst); // updated in place, not duplicated

  const stored = state.cimLinksByKey.get('waunakee|10000001');
  assert.equal(stored?.payment_profile_id, '800000111');
  assert.equal(stored?.card_last4, '4242');
  assert.equal(stored?.exp_month, 7);
  assert.equal(stored?.exp_year, 2029);
  assert.equal(stored?.method_type, 'card');
});

test('masked card metadata is carried; canonical locations map; a PAN is never stored', async () => {
  const { db, state } = makeDb();
  // An East Madison member — the export names the school "East Madison"; it must
  // map to the canonical eastmad on both the member and the CIM profile.
  await loadMembers(db, membersCsv([
    { id: '30000001', first: 'Harper', last: 'Sample', status: 'active', email: 'harper@example.test', loc: 'East Madison' },
  ]));

  const normalized = normalizeCimProfiles([
    {
      locationId: 'East Madison',
      customerProfileId: '950000001',
      merchantCustomerId: '30000001',
      paymentProfileId: '850000001',
      brand: 'Visa',
      methodType: 'card',
      last4: '1111',
      expMonth: 4,
      expYear: 2030,
    },
  ]);
  assert.equal(normalized.rejected.length, 0);
  assert.equal(normalized.profiles[0].locationId, 'eastmad'); // name → canonical

  const result = await importCimLinks(db, { profiles: normalized.profiles });
  const linked = result.outcomes.find(o => o.gymdeskMemberId === '30000001');
  assert.equal(linked?.outcome, 'linked');
  assert.equal(linked?.locationId, 'eastmad');
  assert.equal(linked?.brand, 'Visa');
  assert.equal(linked?.last4, '1111');
  assert.equal(linked?.methodType, 'card');
  assert.equal(state.cimLinksByKey.get('eastmad|30000001')?.card_last4, '1111');

  // A PAN in the last-4 field (a full card number) is refused outright by the
  // shared card-payload guard — the row is rejected and never reaches the store.
  const pan = normalizeCimProfiles([
    { locationId: 'waunakee', customerProfileId: '950000002', merchantCustomerId: '30000002', paymentProfileId: '850000002', last4: '4111111111111111' },
  ]);
  assert.equal(pan.profiles.length, 0);
  assert.equal(pan.rejected[0].reason, 'card_not_allowed');

  // A last-4 that is simply malformed (not four digits, not a PAN) is rejected
  // too — a partial value is never stored.
  const shortLast4 = normalizeCimProfiles([
    { locationId: 'waunakee', customerProfileId: '950000004', merchantCustomerId: '30000004', paymentProfileId: '850000004', last4: '12' },
  ]);
  assert.equal(shortLast4.profiles.length, 0);
  assert.equal(shortLast4.rejected[0].reason, 'bad_last4');

  // An entry carrying an actual card number field is refused as card_not_allowed.
  const card = normalizeCimProfiles([
    { locationId: 'waunakee', customerProfileId: '950000003', merchantCustomerId: '30000003', paymentProfileId: '850000003', card_number: '4111111111111111' } as unknown,
  ]);
  assert.equal(card.profiles.length, 0);
  assert.equal(card.rejected[0].reason, 'card_not_allowed');
});

test('malformed CIM export rows are rejected, not crashed', async () => {
  const normalized = normalizeCimProfiles([
    null,                                                                                   // not an object
    { locationId: 'nowhere', customerProfileId: '1', merchantCustomerId: '10000001' },      // bad location
    { locationId: 'waunakee', customerProfileId: 'abc', merchantCustomerId: '10000001' },   // non-numeric customer id
    { locationId: 'waunakee', customerProfileId: '1', merchantCustomerId: 'x' },            // bad merchant id
    { locationId: 'waunakee', customerProfileId: '1', merchantCustomerId: '10000001', paymentProfileId: 'nope' }, // bad payment id
    { locationId: 'waunakee', customerProfileId: '900000001', merchantCustomerId: '10000001', paymentProfileId: '800000001', brand: 'Visa' }, // good
  ]);
  assert.equal(normalized.profiles.length, 1);
  assert.equal(normalized.profiles[0].customerProfileId, '900000001');
  assert.deepEqual(
    normalized.rejected.map(r => r.reason).sort(),
    ['bad_customer_id', 'bad_location', 'bad_merchant_id', 'bad_payment_id', 'bad_shape'],
  );
});

test('planCimLinks is a pure split of members into linked and unlinked with orphan profiles', () => {
  const profiles: CimProfile[] = [
    { locationId: 'waunakee', customerProfileId: '900000001', merchantCustomerId: '10000001', paymentProfileId: '800000001', brand: 'Visa' },
    { locationId: 'waunakee', customerProfileId: '900000003', merchantCustomerId: '10000003', paymentProfileId: null, brand: null },
    { locationId: 'waunakee', customerProfileId: '900000099', merchantCustomerId: '99999999', paymentProfileId: '800000099', brand: 'Visa' },
  ];
  const members = [
    { memberId: '10000001', locationId: 'waunakee' }, // has profile + method → linked
    { memberId: '10000003', locationId: 'waunakee' }, // profile, no method → unlinked
    { memberId: '10000002', locationId: 'verona' },   // no profile → unlinked
  ];
  const { rows, orphanProfiles } = planCimLinks(members, profiles);

  const byMember = new Map(rows.map(r => [r.gymdeskMemberId, r]));
  assert.equal(byMember.get('10000001')?.linkState, 'linked');
  assert.equal(byMember.get('10000001')?.paymentProfileId, '800000001');
  assert.equal(byMember.get('10000003')?.linkState, 'unlinked');
  assert.equal(byMember.get('10000003')?.unlinkedReason, 'no_payment_method');
  assert.equal(byMember.get('10000002')?.linkState, 'unlinked');
  assert.equal(byMember.get('10000002')?.unlinkedReason, 'no_profile');
  assert.deepEqual(orphanProfiles, ['900000099']);
});
