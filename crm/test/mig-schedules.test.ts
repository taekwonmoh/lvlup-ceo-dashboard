/**
 * mig-schedules: import the authoritative GymDesk recurring-billing schedules
 * for the members importStaging kept.
 *
 * DB-free and network-free. The schedule parser is pure; the loader
 * (`importBillingSchedules`) writes through an injected client, so these tests
 * run the real member load (`importStaging`) and then the schedule load against
 * a small in-memory Postgres mock that interprets the exact statements each
 * issues. That lets a clean load, an idempotent re-run that does NOT move a
 * next-bill date, a frequency→cadence mapping, a flagged conflict, and a
 * malformed row all be asserted without a real database.
 *
 * The safety property under test: the first CRM draft is derived from the exact
 * GymDesk next-bill date by stepping the cadence grid to cutover, never past it,
 * and the loader does not rewrite a membership amount, cadence, or next draft.
 * It does copy manual pay and card/bank onto the membership.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CUTOVER_ON } from '../src/billing.ts';
import { parseBillingSchedulesCsv } from '../src/gymdesk-export.ts';
import {
  parseStagingImport,
  importStaging,
  importBillingSchedules,
  type Db,
} from '../src/import-job.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

// ---------------------------------------------------------------------------
// In-memory Postgres mock. It keeps just enough state to make importStaging and
// importBillingSchedules behave: plans (for the membership's effective amount),
// memberships by GymDesk id (what the member load stored), and the
// imported_billing_schedules rows by (location, member). A schedule load must
// not rewrite amount, cadence, or the next draft. Those membership writes are
// counted. A manual-pay or autopay update is counted separately.
// ---------------------------------------------------------------------------

type Membership = {
  id: string;
  locationId: string;
  planId: string;
  cadence: string | null;
  nextBillOn: string | null;
  discountBps: number | null;
  paidThroughOn: string | null;
};

type ScheduleRow = Record<string, unknown>;

type MockState = {
  plansById: Map<string, { amountCents: number; cadence: string | null; locationId: string }>;
  membershipsByGymdesk: Map<string, Membership>;
  schedulesByKey: Map<string, ScheduleRow>;
  membershipWrites: number;
  importRuns: { source: string; summary: unknown }[];
};

function makeDb(): { db: Db; state: MockState } {
  let seq = 0;
  const uuid = () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0');
  const state: MockState = {
    plansById: new Map(),
    membershipsByGymdesk: new Map(),
    schedulesByKey: new Map(),
    membershipWrites: 0,
    importRuns: [],
  };
  const empty = { rows: [] as Record<string, unknown>[], rowCount: 0 };

  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();

      // --- imported_billing_schedules --------------------------------------
      if (q.includes('set family_count') || q.includes('set gymdesk_')) return empty;
      if (q.includes('from imported_billing_schedules')) {
        const key = `${params[0]}|${params[1]}`;
        const row = state.schedulesByKey.get(key);
        return row ? { rows: [row], rowCount: 1 } : empty;
      }
      if (q.includes('insert into imported_billing_schedules')) {
        const key = `${params[0]}|${params[1]}`;
        state.schedulesByKey.set(key, {
          id: key, location_id: params[0], gymdesk_member_id: params[1], membership_id: params[2],
          plan_name: params[3], amount_cents: params[4], billing_cadence: params[5],
          discount_bps: params[6], payment_method_type: params[7], schedule_status: params[8],
          merchant_location_id: params[9], gymdesk_next_bill_on: params[10], paid_through_on: params[11],
          crm_next_bill_on: params[12], reconciliation: params[13], conflict_fields: params[14],
          membership_amount_cents: params[15], membership_cadence: params[16], membership_next_bill_on: params[17],
        });
        return { rows: [{ id: key }], rowCount: 1 };
      }
      if (q.includes('update imported_billing_schedules')) {
        const key = `${params[0]}|${params[1]}`;
        const prev = state.schedulesByKey.get(key) || {};
        state.schedulesByKey.set(key, {
          ...prev,
          membership_id: params[2], plan_name: params[3], amount_cents: params[4], billing_cadence: params[5],
          discount_bps: params[6], payment_method_type: params[7], schedule_status: params[8],
          merchant_location_id: params[9], gymdesk_next_bill_on: params[10], paid_through_on: params[11],
          crm_next_bill_on: params[12], reconciliation: params[13], conflict_fields: params[14],
          membership_amount_cents: params[15], membership_cadence: params[16], membership_next_bill_on: params[17],
        });
        return empty;
      }

      // --- schedule loader: resolve the membership importStaging created ----
      if (q.includes('from memberships ms') && q.includes('join plans p')) {
        const ms = state.membershipsByGymdesk.get(String(params[0]));
        if (!ms) return empty;
        if (params[1] !== '' && ms.locationId !== String(params[1])) return empty;
        const plan = state.plansById.get(ms.planId);
        return {
          rows: [{
            id: ms.id,
            location_id: ms.locationId,
            billing_cadence: ms.cadence,
            next_bill_on: ms.nextBillOn,
            discount_bps: ms.discountBps,
            paid_through_on: ms.paidThroughOn,
            plan_amount_cents: plan ? plan.amountCents : null,
          }],
          rowCount: 1,
        };
      }

      // --- importStaging ----------------------------------------------------
      if (q.includes('from guardians g') && q.includes('guardian_families')) return empty;
      if (q.includes('insert into families')) return { rows: [{ id: uuid() }], rowCount: 1 };
      if (q.includes('insert into plans')) {
        const id = uuid();
        state.plansById.set(id, {
          amountCents: Number(params[3]),
          cadence: (params[4] as string | null) ?? null,
          locationId: String(params[0]),
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (q.includes('insert into memberships')) {
        state.membershipWrites += 1;
        const id = uuid();
        state.membershipsByGymdesk.set(String(params[7]), {
          id,
          locationId: String(params[1]),
          planId: String(params[2]),
          cadence: (params[10] as string | null) ?? null,
          nextBillOn: (params[5] as string | null) ?? null,
          discountBps: params[8] == null ? null : Number(params[8]),
          paidThroughOn: (params[6] as string | null) ?? null,
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (q.includes('update memberships') && q.includes('manual_payment')) return empty;
      if (q.includes('update memberships') && q.includes('autopay_method') && !q.includes('next_bill_on')) return empty;
      if (q.includes('update memberships')) { state.membershipWrites += 1; return empty; }
      if (q.includes('insert into import_runs')) {
        const source = (sql.match(/values\s*\(\s*'([^']+)'/i) || [])[1] || '';
        state.importRuns.push({ source, summary: params[params.length - 1] });
        return empty;
      }
      // Any other insert that asks for an id (members, guardians, waivers) gets one.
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

test('a clean schedule export loads with the right amount, cadence and cutover-safe next-bill', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  const parsed = parseBillingSchedulesCsv(fixture('gymdesk-billing-schedules.csv'));
  const result = await importBillingSchedules(db, { schedules: parsed.rows, parserRejected: parsed.rejected });

  // Three active members get a schedule; the inactive member (10000004) has no
  // membership, so its schedule is skipped — never written, never an error.
  assert.equal(result.inserted, 3);
  assert.equal(result.skipped, 1);
  assert.equal(result.conflicts, 0);
  assert.equal(state.schedulesByKey.size, 3);

  const byMember = new Map(result.outcomes.map(o => [o.memberId, o]));
  // The member CSV carried no frequency/next-bill, so the schedule only FILLS
  // those — no conflict.
  assert.equal(byMember.get('10000001')?.outcome, 'inserted');
  assert.equal(byMember.get('10000001')?.cadence, 'monthly');
  assert.equal(byMember.get('10000001')?.amountCents, 22400);
  // The exact GymDesk date is preserved, and the first CRM draft is one monthly
  // step onto/after cutover — never skipping a cycle (not 2027-02-02).
  assert.equal(byMember.get('10000001')?.gymdeskNextBillOn, '2026-12-02');
  assert.equal(byMember.get('10000001')?.crmNextBillOn, '2027-01-02');
  assert.equal(byMember.get('10000002')?.crmNextBillOn, '2027-01-15'); // 12/15/2026 US date
  assert.equal(byMember.get('10000003')?.crmNextBillOn, '2027-01-09');

  // The inactive member's schedule is reported skipped with a reason.
  const skipped = byMember.get('10000004');
  assert.equal(skipped?.outcome, 'skipped');
  assert.equal(skipped?.reason, 'member_not_imported');
  assert.equal(skipped?.membershipId, null);

  // A durable per-entity record was written for mig-validate.
  assert.ok(state.importRuns.some(r => r.source === 'gymdesk-billing-schedules'));
  // The loader never wrote memberships (3 inserts from the member load only).
  assert.equal(state.membershipWrites, 3);
});

test('a next-bill date already on/after cutover is preserved exactly, not stepped', async () => {
  const { db } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  // GymDesk already scheduled 10000001 for 2027-02-05 — after cutover.
  const csv = [
    'member_id,plan,amount,frequency,next_bill_on,payment_method_type,status,location',
    '10000001,Standard,224.00,monthly,2027-02-05,Payment Card,active,Waunakee',
  ].join('\n');
  const parsed = parseBillingSchedulesCsv(csv);
  const result = await importBillingSchedules(db, { schedules: parsed.rows });
  const o = result.outcomes[0];
  assert.equal(o.gymdeskNextBillOn, '2027-02-05');
  assert.equal(o.crmNextBillOn, '2027-02-05'); // kept verbatim, no extra month added
});

test('the GymDesk frequency maps to the matching cadence', async () => {
  const { db } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  const csv = [
    'member_id,plan,amount,frequency,next_bill_on,payment_method_type,status,location',
    '10000001,Standard,224.00,every 2 weeks,2026-12-20,Payment Card,active,Waunakee',
  ].join('\n');
  const result = await importBillingSchedules(db, { schedules: parseBillingSchedulesCsv(csv).rows });
  const o = result.outcomes[0];
  assert.equal(o.cadence, 'every_2_weeks');
  // 2026-12-20 + 14d = 2027-01-03, the first 2-week step on/after cutover.
  assert.equal(o.crmNextBillOn, '2027-01-03');
});

test('a re-run is idempotent and does NOT move a next-bill date', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  const rows = parseBillingSchedulesCsv(fixture('gymdesk-billing-schedules.csv')).rows;

  const first = await importBillingSchedules(db, { schedules: rows });
  assert.equal(first.inserted, 3);
  const firstDates = new Map([...state.schedulesByKey].map(([k, v]) => [k, v.crm_next_bill_on]));
  const rowsAfterFirst = state.schedulesByKey.size;

  const second = await importBillingSchedules(db, { schedules: rows });
  // Nothing new or changed on the re-run.
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 3);
  assert.equal(second.skipped, 1);
  assert.equal(state.schedulesByKey.size, rowsAfterFirst);
  // Every stored next-bill date is byte-for-byte what it was — nothing shifted.
  for (const [key, date] of firstDates) {
    assert.equal(state.schedulesByKey.get(key)?.crm_next_bill_on, date);
  }
  // Still never touched memberships.
  assert.equal(state.membershipWrites, 3);
});

test('a conflict between the member load and the schedule export is flagged, not applied over the membership', async () => {
  const { db, state } = makeDb();
  // This member CSV sets the membership's amount, cadence and next-bill (it has a
  // frequency + next payment date), so the schedule can disagree with it.
  const membersCsv = [
    'member_id,first_name,last_name,status,joined,email,location,plan,amount,billing_frequency,next_payment_date,payment_method_type',
    '10000001,Avery,Sample,active,03/02/2024,avery.sample@example.test,Waunakee,Standard,200.00,monthly,2026-12-10,Payment Card',
    '10000002,Blake,Sample,active,06/15/2025,blake.sample@example.test,Verona,Standard,209.00,monthly,2026-12-10,Bank Account',
  ].join('\n');
  await loadMembers(db, membersCsv);

  const scheduleCsv = [
    'member_id,plan,amount,frequency,next_bill_on,payment_method_type,status,location',
    // Amount differs (250 vs the membership's 200); next-bill matches -> amount-only conflict.
    '10000001,Standard,250.00,monthly,2026-12-10,Payment Card,active,Waunakee',
    // Amount matches (209); next-bill differs (2026-12-20 -> 2027-01-20 vs the membership's 2027-01-10).
    '10000002,Standard,209.00,monthly,2026-12-20,Bank Account,active,Verona',
  ].join('\n');
  const writesBefore = state.membershipWrites;
  const result = await importBillingSchedules(db, { schedules: parseBillingSchedulesCsv(scheduleCsv).rows });

  assert.equal(result.conflicts, 2);
  const byMember = new Map(result.outcomes.map(o => [o.memberId, o]));
  assert.equal(byMember.get('10000001')?.outcome, 'conflict');
  assert.deepEqual(byMember.get('10000001')?.conflictFields, ['amount']);
  assert.equal(byMember.get('10000002')?.outcome, 'conflict');
  assert.deepEqual(byMember.get('10000002')?.conflictFields, ['next_bill_on']);

  // The authoritative schedule is still RECORDED (so mig-validate can see it)...
  assert.equal(state.schedulesByKey.size, 2);
  const stored = state.schedulesByKey.get('waunakee|10000001');
  assert.equal(stored?.reconciliation, 'conflict');
  assert.equal(stored?.amount_cents, 25000);
  assert.equal(stored?.membership_amount_cents, 20000); // the member-load value kept for reconciliation
  // ...but the membership itself was never written during the schedule load.
  assert.equal(state.membershipWrites, writesBefore);
});

test('malformed rows are rejected, not crashed on', async () => {
  const { db, state } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));

  // Parser rejects the blank member id; the loader rejects the unmappable
  // frequency; the clean row loads.
  const csv = [
    'member_id,plan,amount,frequency,next_bill_on,payment_method_type,status,location',
    ',Standard,224.00,monthly,2026-12-02,Payment Card,active,Waunakee',   // blank member id -> parser
    '10000002,Standard,209.00,quarterly,2026-12-02,Bank Account,active,Verona', // unknown cadence -> loader
    '10000001,Standard,224.00,monthly,2026-12-02,Payment Card,active,Waunakee', // clean
  ].join('\n');
  const parsed = parseBillingSchedulesCsv(csv);
  assert.equal(parsed.rejected.length, 1);
  assert.equal(parsed.rejected[0].reason, 'missing_id');

  const result = await importBillingSchedules(db, { schedules: parsed.rows, parserRejected: parsed.rejected });
  assert.equal(result.inserted, 1);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].reason, 'unknown_frequency');
  assert.equal(result.rejected[0].memberId, '10000002');
  assert.equal(result.parserRejected.length, 1);
  assert.equal(state.schedulesByKey.size, 1);

  // An entirely empty export is a no-op, not a crash.
  const emptyResult = await importBillingSchedules(db, { schedules: [] });
  assert.equal(emptyResult.inserted, 0);
  assert.equal(emptyResult.skipped, 0);
});

test('cutover is deterministic and overridable', async () => {
  const { db } = makeDb();
  await loadMembers(db, fixture('gymdesk-members.csv'));
  const csv = [
    'member_id,plan,amount,frequency,next_bill_on,payment_method_type,status,location',
    '10000001,Standard,224.00,monthly,2026-12-02,Payment Card,active,Waunakee',
  ].join('\n');
  const rows = parseBillingSchedulesCsv(csv).rows;
  // Default cutover.
  const base = await importBillingSchedules(db, { schedules: rows });
  assert.equal(base.outcomes[0].crmNextBillOn, '2027-01-02');
  assert.equal(CUTOVER_ON, '2027-01-01');
  // A later cutover steps further forward along the same monthly grid.
  const later = await importBillingSchedules(db, { schedules: rows, cutoverOn: '2027-03-01' });
  assert.equal(later.outcomes[0].crmNextBillOn, '2027-03-02');
});
