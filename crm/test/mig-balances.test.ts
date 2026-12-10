/**
 * mig-balances: record each imported member's authoritative GymDesk account
 * balance and prepaid credit — the financial opening position at cutover.
 *
 * DB-free and network-free. The balance parser is pure; the loader
 * (`importAccountBalances`) writes through an injected client, so these tests
 * run the real member load (`importStaging`) and then the balance load against a
 * small in-memory Postgres mock that interprets the exact statements each
 * issues. That lets a clean load (debits and credits with signed cents), an
 * idempotent re-run that double-counts nothing, a prepaid credit distinguished
 * from an outstanding balance, malformed/zero rows, and canonical location
 * mapping all be asserted without a real database.
 *
 * The safety property under test: the loader preserves the GymDesk figures
 * verbatim (signed), never writes `memberships`, and never materializes a
 * tuition credit — a carried credit is only flagged for a later gated step.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBalancesCsv } from '../src/gymdesk-export.ts';
import {
  parseStagingImport,
  importStaging,
  importAccountBalances,
  type Db,
} from '../src/import-job.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps just enough state to make importStaging and
// importAccountBalances behave: members by firebase_student_key (what the member
// load created, so the balance load can resolve them), and the
// imported_account_balances rows by (location, account key). A membership write
// is counted so the balance test can assert the loader never touches memberships.
// ---------------------------------------------------------------------------

type Member = { id: string; familyId: string; locationId: string };
type BalanceRow = Record<string, unknown>;

type MockState = {
  membersByKey: Map<string, Member>;
  balancesByKey: Map<string, BalanceRow>;
  membershipWrites: number;
  importRuns: { source: string; summary: unknown }[];
};

function makeDb(): { db: Db; state: MockState } {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const state: MockState = {
    membersByKey: new Map(),
    balancesByKey: new Map(),
    membershipWrites: 0,
    importRuns: [],
  };
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();

      // --- imported_account_balances ---------------------------------------
      if (q.includes('from imported_account_balances')) {
        const key = `${params[0]}|${params[1]}`;
        const row = state.balancesByKey.get(key);
        return row ? { rows: [row], rowCount: 1 } : empty;
      }
      if (q.includes('insert into imported_account_balances')) {
        const key = `${params[0]}|${params[1]}`;
        state.balancesByKey.set(key, {
          location_id: params[0], gymdesk_account_key: params[1], gymdesk_member_id: params[2],
          gymdesk_household_id: params[3], member_id: params[4], family_id: params[5],
          balance_cents: params[6], owed_cents: params[7], account_credit_cents: params[8],
          prepaid_credit_cents: params[9], creditable_cents: params[10], credit_reason: params[11],
          as_of: params[12],
        });
        return empty;
      }
      if (q.includes('update imported_account_balances')) {
        const key = `${params[0]}|${params[1]}`;
        const prev = state.balancesByKey.get(key) || {};
        state.balancesByKey.set(key, {
          ...prev,
          gymdesk_member_id: params[2], gymdesk_household_id: params[3], member_id: params[4],
          family_id: params[5], balance_cents: params[6], owed_cents: params[7],
          account_credit_cents: params[8], prepaid_credit_cents: params[9], creditable_cents: params[10],
          credit_reason: params[11], as_of: params[12],
        });
        return empty;
      }

      // --- balance loader: resolve the member importStaging created ---------
      if (q.includes('from members where firebase_student_key')) {
        const m = state.membersByKey.get(String(params[0]));
        return m
          ? { rows: [{ id: m.id, family_id: m.familyId, location_id: m.locationId }], rowCount: 1 }
          : empty;
      }

      // --- importStaging ----------------------------------------------------
      if (q.includes('from guardians g') && q.includes('guardian_families')) return empty;
      if (q.includes('insert into families')) return { rows: [{ id: uuid() }], rowCount: 1 };
      if (q.includes('insert into members')) {
        const id = uuid();
        // params: [familyId, locationId, firstName, lastName, status, firebaseStudentKey]
        state.membersByKey.set(String(params[5]), {
          id,
          familyId: String(params[0]),
          locationId: String(params[1]),
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (q.includes('insert into memberships')) {
        state.membershipWrites += 1;
        return { rows: [{ id: uuid() }], rowCount: 1 };
      }
      if (q.includes('update memberships')) { state.membershipWrites += 1; return empty; }
      if (q.includes('select id from memberships')) return empty;
      if (q.includes('insert into import_runs')) {
        const source = (sql.match(/values\s*\(\s*'([^']+)'/i) || [])[1] || '';
        state.importRuns.push({ source, summary: params[params.length - 1] });
        return empty;
      }
      // Any other insert that asks for an id (crosswalk, plans, waivers) gets one.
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

// ---------------------------------------------------------------------------

test('a clean balances export loads debits and credits with correct signed cents', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  const parsed = parseBalancesCsv(fixture('gymdesk-balances.csv'));
  const result = await importAccountBalances(db, { balances: parsed.rows, parserRejected: parsed.rejected });

  // Three active members get a balance record; the inactive member (10000004)
  // has no member in the CRM, so its balance is skipped — never written.
  assert.equal(result.inserted, 3);
  assert.equal(result.skipped, 1);
  assert.equal(state.balancesByKey.size, 3);

  const byMember = new Map(result.outcomes.map(o => [o.memberId, o]));

  // A zero balance is still the authoritative opening position — recorded, not dropped.
  assert.equal(byMember.get('10000001')?.outcome, 'inserted');
  assert.equal(byMember.get('10000001')?.balanceCents, 0);
  assert.equal(byMember.get('10000001')?.owedCents, 0);
  assert.equal(byMember.get('10000001')?.creditableCents, 0);

  // A debit: owes $45.00 → positive balance, owed half set, no credit.
  const owes = byMember.get('10000002');
  assert.equal(owes?.outcome, 'inserted');
  assert.equal(owes?.balanceCents, 4500);
  assert.equal(owes?.owedCents, 4500);
  assert.equal(owes?.accountCreditCents, 0);
  assert.equal(owes?.creditableCents, 0);

  // The inactive member's balance is reported skipped with a reason, nothing written.
  const skipped = byMember.get('10000004');
  assert.equal(skipped?.outcome, 'skipped');
  assert.equal(skipped?.reason, 'member_not_imported');
  assert.equal(skipped?.memberDbId, null);

  // A durable per-entity record was written for mig-validate.
  assert.ok(state.importRuns.some(r => r.source === 'gymdesk-account-balances'));
  // The loader never wrote memberships (every membership write came from the member load).
  const membershipWritesAfter = state.membershipWrites;
  await importAccountBalances(db, { balances: parsed.rows });
  assert.equal(state.membershipWrites, membershipWritesAfter);
});

test('a prepaid credit is distinguished from an outstanding balance', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  const parsed = parseBalancesCsv(fixture('gymdesk-balances.csv'));
  const result = await importAccountBalances(db, { balances: parsed.rows });

  // Member 10000003: GymDesk balance "(25.00)" is a $25 account CREDIT (negative,
  // not owed), plus $120.00 prepaid credit.
  const byMember = new Map(result.outcomes.map(o => [o.memberId, o]));
  const credit = byMember.get('10000003');
  assert.equal(credit?.balanceCents, -2500);     // signed, preserved verbatim
  assert.equal(credit?.owedCents, 0);             // a credit is NOT a debit
  assert.equal(credit?.accountCreditCents, 2500);
  assert.equal(credit?.prepaidCreditCents, 12000);
  assert.equal(credit?.creditableCents, 14500);   // 2500 + 12000 drawable later

  // The stored row flags it for the downstream (separately gated) credit-apply
  // step via credit_reason — but nothing is applied here.
  const stored = state.balancesByKey.get('waunakee|10000003');
  assert.equal(stored?.account_credit_cents, 2500);
  assert.equal(stored?.prepaid_credit_cents, 12000);
  assert.equal(stored?.credit_reason, 'adjustment');

  // A zero-credit row carries no credit_reason.
  assert.equal(state.balancesByKey.get('verona|10000002')?.credit_reason, null);

  // Signed and creditable totals reconcile for mig-validate (0 + 4500 - 2500 = 2000).
  assert.equal(result.totalBalanceCents, 2000);
  assert.equal(result.totalCreditableCents, 14500);
});

test('a re-run is idempotent and does NOT double-count a balance', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  const rows = parseBalancesCsv(fixture('gymdesk-balances.csv')).rows;

  const first = await importAccountBalances(db, { balances: rows });
  assert.equal(first.inserted, 3);
  const firstRows = state.balancesByKey.size;
  const firstTotals = [...state.balancesByKey].map(([k, v]) => [k, v.balance_cents, v.creditable_cents]);

  const second = await importAccountBalances(db, { balances: rows });
  // Nothing new or changed on the re-run — the opening position is stable.
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 3);
  assert.equal(second.skipped, 1);
  assert.equal(state.balancesByKey.size, firstRows);
  // Every stored balance is byte-for-byte what it was — no double-count.
  for (const [key, balance, creditable] of firstTotals) {
    assert.equal(state.balancesByKey.get(key as string)?.balance_cents, balance);
    assert.equal(state.balancesByKey.get(key as string)?.creditable_cents, creditable);
  }
  // A changed figure is picked up as an update, not a duplicate row.
  const changed = rows.map(r => r.memberId === '10000002' ? { ...r, balanceCents: 6000 } : r);
  const third = await importAccountBalances(db, { balances: changed });
  assert.equal(third.updated, 1);
  assert.equal(third.inserted, 0);
  assert.equal(state.balancesByKey.size, firstRows); // still no new rows
  assert.equal(state.balancesByKey.get('verona|10000002')?.balance_cents, 6000);
});

test('zero, blank and malformed rows are handled (skipped or rejected), never crash', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  const csv = [
    'member_id,household_id,balance,prepaid_credits,as_of,location',
    '10000001,H-70001,0.00,0.00,2026-11-30,Waunakee',      // zero → recorded
    ',,,,2026-11-30,Waunakee',                              // no ids → parser rejects (missing_id)
    '10000002,H-70002,notmoney,0.00,2026-11-30,Verona',    // bad balance → parser rejects (bad_amount)
    '99999999,H-70099,30.00,0.00,2026-11-30,Verona',       // unknown member → loader skips
  ].join('\n');
  const parsed = parseBalancesCsv(csv);
  // The parser rejects the two malformed rows; two rows survive to the loader.
  assert.equal(parsed.rejected.length, 2);
  assert.equal(parsed.rows.length, 2);

  const result = await importAccountBalances(db, { balances: parsed.rows, parserRejected: parsed.rejected });
  assert.equal(result.inserted, 1);                 // the zero row
  assert.equal(result.skipped, 1);                  // the unknown member
  assert.equal(result.parserRejected.length, 2);
  assert.equal(state.balancesByKey.size, 1);

  // An entirely empty export is a no-op, not a crash.
  const emptyResult = await importAccountBalances(db, { balances: [] });
  assert.equal(emptyResult.inserted, 0);
  assert.equal(emptyResult.skipped, 0);
});

test('balances map to the canonical location of the resolved member', async () => {
  const { db, state } = makeDb();
  // East Madison member, ACTIVE this time so it resolves (the shared fixture's
  // 10000004 is inactive). The export writes the location name "East Madison".
  const membersCsv = [
    'member_id,first_name,last_name,status,joined,rank,email,location,plan,amount',
    '10000005,Erin,Sample,active,02/01/2025,White,erin.sample@example.test,East Madison,Standard,180.00',
  ].join('\n');
  await loadMembers(db, membersCsv);

  const csv = [
    'member_id,household_id,balance,prepaid_credits,as_of,location',
    '10000005,H-70005,75.00,0.00,2026-11-30,East Madison',
  ].join('\n');
  const result = await importAccountBalances(db, { balances: parseBalancesCsv(csv).rows });

  assert.equal(result.inserted, 1);
  // Canonical id is eastmad (never eastmadison), and the record is keyed under it,
  // following the resolved member's school rather than the raw export name.
  assert.equal(result.outcomes[0].locationId, 'eastmad');
  assert.ok(state.balancesByKey.has('eastmad|10000005'));
});

test('keepUnmatched records an owed amount when the member row is absent', async () => {
  const { db, state } = makeDb();
  const parsed = parseBalancesCsv([
    'Member ID,Open Balance,As Of,Location',
    '9000009,15.00,1/2/2027,Verona',
  ].join('\n'));
  assert.equal(parsed.rows[0].balanceCents, 1500);
  const result = await importAccountBalances(db, { balances: parsed.rows, keepUnmatched: true });
  assert.equal(result.inserted, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.outcomes[0].memberDbId, null);
  assert.equal(result.outcomes[0].owedCents, 1500);
  assert.equal(state.balancesByKey.get('verona|9000009')?.member_id, null);
});
