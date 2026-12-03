/**
 * mig-validate: READ-ONLY reconciliation of the migrated CRM state against the
 * GymDesk export — the final migration item, proving member counts and dollar
 * totals match before cutover trusts the data.
 *
 * DB-free and network-free. `computeSourceTotals` and `buildReconciliationReport`
 * are pure (totals in, verdict out), so most cases are asserted with no database
 * at all; `readMigratedTotals` is exercised against a tiny query-mock that
 * returns the canned aggregate rows the SELECTs would. The safety property under
 * test: the validator only reads — it never writes, migrates, charges, or flips a
 * gate — and it catches a member-count shortfall, a dollar mismatch, a flagged
 * schedule conflict, and dropped (rejected) rows, while counting unlinked CIM
 * families by reason.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CimProfile } from '../src/gymdesk.ts';
import {
  computeSourceTotals,
  buildReconciliationReport,
  readMigratedTotals,
  type SourceTotals,
  type MigratedTotals,
  type MigratedLocationTotals,
  type MetricVerdict,
} from '../src/mig-validate.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string) => readFileSync(join(root, 'fixtures', name), 'utf8');

function loadSource(): Parameters<typeof computeSourceTotals>[0] {
  const cim = JSON.parse(fixture('cim-profiles.json')) as { profiles: CimProfile[] };
  return {
    membersCsv: fixture('gymdesk-members.csv'),
    billingSchedulesCsv: fixture('gymdesk-billing-schedules.csv'),
    balancesCsv: fixture('gymdesk-balances.csv'),
    checkinsCsv: fixture('gymdesk-checkins.csv'),
    rankHistoryCsv: fixture('gymdesk-rank-history.csv'),
    profiles: cim.profiles,
  };
}

/** A migrated-totals set that exactly matches the source (every delta zero). */
function migratedMatching(source: SourceTotals): MigratedTotals {
  const byLocation: Record<string, MigratedLocationTotals> = {};
  for (const [id, s] of Object.entries(source.byLocation)) {
    byLocation[id] = {
      members: s.members,
      billingRows: s.billingRows,
      billingCents: s.billingCents,
      billingConflicts: 0,
      balanceRows: s.balanceRows,
      balanceCents: s.balanceCents,
      creditableCents: s.creditableCents,
      checkins: s.checkins,
      ranks: s.ranks,
      ranksUnresolved: 0,
      cimRows: s.cimExpected,
      cimLinked: s.cimExpected,
      cimUnlinkedNoProfile: 0,
      cimUnlinkedNoPaymentMethod: 0,
      formerMembers: s.formerMembers,
      payments: s.payments,
      bookings: s.bookings,
      leads: s.leads,
      notes: s.notes,
      proShop: s.proShop,
      waiverDocuments: s.waiverDocuments,
      emailOptOuts: s.emailOptOuts,
      smsOptOuts: s.smsOptOuts,
      formerCheckins: s.formerCheckins,
      formerRanks: s.formerRanks,
    };
  }
  return { byLocation, billingConflicts: [], cimUnlinked: [] };
}

const metric = (ms: MetricVerdict[], name: string) => ms.find(m => m.metric === name)!;

// ---------------------------------------------------------------------------

test('computeSourceTotals derives in-scope counts and dollar totals from the export', () => {
  const source = computeSourceTotals(loadSource());

  // Active/hold billing stays on the live schools. 10000004 is inactive, so it
  // is excluded from member and billing totals and counted as a former member.
  assert.deepEqual(Object.keys(source.byLocation).sort(), ['eastmad', 'verona', 'waunakee']);

  const w = source.byLocation.waunakee;
  assert.equal(w.members, 2);                 // 10000001 + 10000003
  assert.equal(w.billingCents, 34300);        // 22400 + 11900
  assert.equal(w.billingRows, 2);
  assert.equal(w.balanceCents, -2500);        // 0 + (25.00) credit
  assert.equal(w.creditableCents, 14500);     // 2500 account credit + 12000 prepaid
  assert.equal(w.checkins, 3);                // 2x 10000001 + 1x 10000003
  assert.equal(w.ranks, 4);                   // 3x 10000001 + 1x 10000003
  assert.equal(w.cimExpected, 2);

  const east = source.byLocation.eastmad;
  assert.equal(east.members, 0);
  assert.equal(east.formerMembers, 1);
  assert.equal(east.billingCents, 0);

  const v = source.byLocation.verona;
  assert.equal(v.members, 1);
  assert.equal(v.billingCents, 20900);
  assert.equal(v.balanceCents, 4500);
  assert.equal(v.creditableCents, 0);
  assert.equal(v.checkins, 1);
  assert.equal(v.ranks, 1);

  // A CIM customer profile matching no in-scope member is an orphan.
  assert.deepEqual(source.orphanCimProfiles, ['900000099']);
  // The fixtures are clean — nothing dropped.
  assert.equal(source.rejections.length, 0);
});

test('a fully-matching migration reports all PASS with zero deltas', () => {
  const source = computeSourceTotals(loadSource());
  const report = buildReconciliationReport(source, migratedMatching(source), { generatedAt: 'T' });

  assert.equal(report.pass, true);
  assert.equal(report.company.pass, true);
  assert.equal(report.readOnly, true);
  assert.equal(report.live, false);
  // Every metric, company-wide and per location, is a zero-delta PASS.
  for (const v of report.company.metrics) {
    assert.equal(v.delta, 0, `${v.metric} delta`);
    assert.equal(v.pass, true, `${v.metric} pass`);
  }
  for (const loc of report.locations) {
    assert.equal(loc.pass, true, `${loc.locationId} pass`);
    for (const v of loc.metrics) assert.equal(v.pass, true, `${loc.locationId}/${v.metric}`);
  }
  // Company member count is the sum of the two schools, dollar total too.
  assert.equal(metric(report.company.metrics, 'memberCount').source, 3);
  assert.equal(metric(report.company.metrics, 'recurringBillingCents').source, 55200);
  assert.equal(metric(report.company.metrics, 'accountBalanceCents').source, 2000);
});

test('a member-count shortfall FAILs with the right delta', () => {
  const source = computeSourceTotals(loadSource());
  const migrated = migratedMatching(source);
  migrated.byLocation.waunakee.members -= 1; // one member did not load

  const report = buildReconciliationReport(source, migrated, { generatedAt: 'T' });
  assert.equal(report.pass, false);

  const waunakee = report.locations.find(l => l.locationId === 'waunakee')!;
  assert.equal(waunakee.pass, false);
  const mc = metric(waunakee.metrics, 'memberCount');
  assert.equal(mc.source, 2);
  assert.equal(mc.migrated, 1);
  assert.equal(mc.delta, 1);
  assert.equal(mc.pass, false);
  assert.match(mc.failReasons[0], /delta 1/);

  // It rolls up to the company member count (3 expected, 2 loaded).
  const company = metric(report.company.metrics, 'memberCount');
  assert.equal(company.delta, 1);
  assert.equal(company.pass, false);
});

test('a dollar-total mismatch FAILs (zero-cent tolerance)', () => {
  const source = computeSourceTotals(loadSource());
  const migrated = migratedMatching(source);
  migrated.byLocation.verona.billingCents -= 1; // a single cent off

  const report = buildReconciliationReport(source, migrated, { generatedAt: 'T' });
  assert.equal(report.pass, false);

  const verona = report.locations.find(l => l.locationId === 'verona')!;
  const bill = metric(verona.metrics, 'recurringBillingCents');
  assert.equal(bill.delta, 1);
  assert.equal(bill.tolerance, 0);
  assert.equal(bill.pass, false);
  assert.equal(metric(report.company.metrics, 'recurringBillingCents').pass, false);
});

test('a schedule flagged reconciliation=conflict FAILs with the member id, even when dollars tie', () => {
  const source = computeSourceTotals(loadSource());
  const migrated = migratedMatching(source); // dollar totals already match exactly
  migrated.byLocation.waunakee.billingConflicts = 1;
  migrated.billingConflicts = [{ locationId: 'waunakee', memberId: '10000003', fields: ['amount', 'next_bill_on'] }];

  const report = buildReconciliationReport(source, migrated, { generatedAt: 'T' });
  assert.equal(report.pass, false);

  const waunakee = report.locations.find(l => l.locationId === 'waunakee')!;
  const bill = metric(waunakee.metrics, 'recurringBillingCents');
  assert.equal(bill.delta, 0);          // the dollar totals still tie
  assert.equal(bill.pass, false);       // but the conflict fails it
  assert.ok(bill.failReasons.some(r => r.includes('10000003')));
  assert.equal(waunakee.billingConflicts, 1);

  // The conflict is surfaced in the report details with its fields.
  assert.deepEqual(report.details.billingConflicts, [
    { locationId: 'waunakee', memberId: '10000003', fields: ['amount', 'next_bill_on'] },
  ]);
  assert.equal(metric(report.company.metrics, 'recurringBillingCents').pass, false);
});

test('unlinked CIM families are counted by reason and surfaced; coverage still passes', () => {
  const source = computeSourceTotals(loadSource());
  const migrated = migratedMatching(source);
  // Waunakee has one member (10000003) with a profile but no payment method.
  migrated.byLocation.waunakee.cimLinked = 1;
  migrated.byLocation.waunakee.cimUnlinkedNoPaymentMethod = 1;
  migrated.cimUnlinked = [{ locationId: 'waunakee', memberId: '10000003', reason: 'no_payment_method' }];

  const report = buildReconciliationReport(source, migrated, { generatedAt: 'T' });

  // Coverage (every imported member has a reconciliation record) still passes —
  // an unlinked family is recorded, not missing.
  const waunakee = report.locations.find(l => l.locationId === 'waunakee')!;
  assert.equal(metric(waunakee.metrics, 'cimCoverage').pass, true);
  assert.equal(waunakee.cim.unlinkedNoPaymentMethod, 1);
  assert.equal(waunakee.cim.linked, 1);

  assert.deepEqual(report.details.cimUnlinkedByReason, { no_payment_method: 1 });
  assert.deepEqual(report.details.orphanCimProfiles, ['900000099']);
  assert.equal(report.pass, true);
});

test('dropped (rejected) export rows FAIL the matching metric even when both sides exclude them', () => {
  // A member CSV with a blank member id: the parser drops it, so it is in
  // neither the source totals nor the migrated table — the delta is zero, but
  // the dropped row must still be surfaced as a FAIL.
  const src = {
    membersCsv: [
      'member_id,first_name,last_name,status,joined,rank,email,location,plan,amount',
      '20000001,Sam,Sample,active,03/02/2024,White,sam.sample@example.test,Waunakee,Standard,200.00',
      ',Nobody,Sample,active,03/02/2024,White,nobody.sample@example.test,Waunakee,Standard,200.00',
    ].join('\n'),
  };
  const source = computeSourceTotals(src);
  assert.equal(source.byLocation.waunakee.members, 1); // the blank-id row is not in scope
  assert.ok(source.rejections.some(r => r.entity === 'members' && r.count === 1));

  const migrated = migratedMatching(source); // migrated has the 1 good member, delta 0
  const report = buildReconciliationReport(source, migrated, { generatedAt: 'T' });

  const mc = metric(report.company.metrics, 'memberCount');
  assert.equal(mc.delta, 0);
  assert.equal(mc.pass, false); // dropped row fails it despite the zero delta
  assert.ok(mc.failReasons.some(r => r.includes('dropped')));
  assert.equal(report.pass, false);
  assert.ok(report.details.rejections.some(r => r.entity === 'members'));
});

test('an empty export reconciles cleanly against an empty migration', () => {
  const report = buildReconciliationReport(
    computeSourceTotals({}),
    { byLocation: {}, billingConflicts: [], cimUnlinked: [] },
    { generatedAt: 'T' },
  );
  assert.equal(report.pass, true);
  assert.equal(report.locations.length, 0);
  for (const v of report.company.metrics) {
    assert.equal(v.source, 0);
    assert.equal(v.migrated, 0);
    assert.equal(v.pass, true);
  }
});

test('readMigratedTotals reads the imported_* tables with SELECT-only statements', async () => {
  const seen: string[] = [];
  const client = {
    async query(sql: string) {
      const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      seen.push(q);
      // Every statement the validator issues must be a read.
      assert.ok(q.startsWith('select'), `non-SELECT statement: ${q.slice(0, 40)}`);

      if (q.includes('from crm_private.identity_crosswalk')) {
        return { rows: [{ location_id: 'waunakee', n: 2 }, { location_id: 'verona', n: 1 }], rowCount: 2 };
      }
      if (q.includes('from imported_billing_schedules') && q.includes('group by')) {
        return {
          rows: [
            { location_id: 'waunakee', rows: 2, amount_cents: '34300', conflicts: 1 },
            { location_id: 'verona', rows: 1, amount_cents: '20900', conflicts: 0 },
          ],
          rowCount: 2,
        };
      }
      if (q.includes('from imported_billing_schedules') && q.includes("'conflict'")) {
        return { rows: [{ location_id: 'waunakee', gymdesk_member_id: '10000003', conflict_fields: ['amount'] }], rowCount: 1 };
      }
      if (q.includes('from imported_account_balances')) {
        return {
          rows: [
            { location_id: 'waunakee', rows: 2, balance_cents: '-2500', creditable_cents: '14500' },
            { location_id: 'verona', rows: 1, balance_cents: '4500', creditable_cents: '0' },
          ],
          rowCount: 2,
        };
      }
      if (q.includes('from imported_cim_links') && q.includes('group by')) {
        return {
          rows: [
            { location_id: 'waunakee', link_state: 'linked', unlinked_reason: '', n: 1 },
            { location_id: 'waunakee', link_state: 'unlinked', unlinked_reason: 'no_payment_method', n: 1 },
            { location_id: 'verona', link_state: 'linked', unlinked_reason: '', n: 1 },
          ],
          rowCount: 3,
        };
      }
      if (q.includes('from imported_cim_links') && q.includes("'unlinked'")) {
        return { rows: [{ location_id: 'waunakee', gymdesk_member_id: '10000003', unlinked_reason: 'no_payment_method' }], rowCount: 1 };
      }
      if (q.includes('from imported_checkins')) {
        return { rows: [{ location_id: 'waunakee', n: 3 }, { location_id: 'verona', n: 1 }], rowCount: 2 };
      }
      if (q.includes('from imported_rank_history')) {
        return { rows: [{ location_id: 'waunakee', n: 4, unresolved: 1 }, { location_id: 'verona', n: 1, unresolved: 0 }], rowCount: 2 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const migrated = await readMigratedTotals(client);

  assert.equal(migrated.byLocation.waunakee.members, 2);
  assert.equal(migrated.byLocation.waunakee.billingCents, 34300); // bigint string coerced
  assert.equal(migrated.byLocation.waunakee.billingConflicts, 1);
  assert.equal(migrated.byLocation.waunakee.balanceCents, -2500);
  assert.equal(migrated.byLocation.waunakee.creditableCents, 14500);
  assert.equal(migrated.byLocation.waunakee.cimRows, 2);
  assert.equal(migrated.byLocation.waunakee.cimLinked, 1);
  assert.equal(migrated.byLocation.waunakee.cimUnlinkedNoPaymentMethod, 1);
  assert.equal(migrated.byLocation.waunakee.checkins, 3);
  assert.equal(migrated.byLocation.waunakee.ranks, 4);
  assert.equal(migrated.byLocation.waunakee.ranksUnresolved, 1);
  assert.equal(migrated.byLocation.verona.billingCents, 20900);

  assert.deepEqual(migrated.billingConflicts, [{ locationId: 'waunakee', memberId: '10000003', fields: ['amount'] }]);
  assert.deepEqual(migrated.cimUnlinked, [{ locationId: 'waunakee', memberId: '10000003', reason: 'no_payment_method' }]);

  // Reconciling that migrated read against the fixture source: counts and dollars
  // all tie, so only the flagged conflict fails — proving the whole pipeline.
  const report = buildReconciliationReport(computeSourceTotals(loadSource()), migrated, { generatedAt: 'T' });
  assert.equal(metric(report.company.metrics, 'memberCount').delta, 0);
  assert.equal(metric(report.company.metrics, 'recurringBillingCents').delta, 0);
  assert.equal(metric(report.company.metrics, 'accountBalanceCents').delta, 0);
  assert.equal(metric(report.company.metrics, 'recurringBillingCents').pass, false); // the conflict
  assert.equal(report.details.ranksUnresolved, 1);
});

test('archive categories count former members, not only active ones', () => {
  const source = computeSourceTotals({
    ...loadSource(),
    paymentsHistoryCsv: fixture('gymdesk-payments.csv'),
    bookingsCsv: fixture('gymdesk-bookings.csv'),
    leadsCsv: fixture('gymdesk-leads-export.csv'),
    notesCsv: fixture('gymdesk-notes.csv'),
    proShopCsv: fixture('gymdesk-pro-shop.csv'),
    waiverDocumentsCsv: fixture('gymdesk-waiver-documents.csv'),
    optOutsCsv: fixture('gymdesk-opt-outs.csv'),
  });
  const east = source.byLocation.eastmad;
  assert.equal(east.formerMembers, 1);
  assert.equal(east.payments, 1);
  assert.equal(east.notes, 1);
  assert.equal(east.waiverDocuments, 1);
  assert.equal(east.emailOptOuts, 1);
  assert.equal(east.members, 0);
  assert.equal(source.byLocation.goninjaV.leads, 1);
  assert.equal(source.byLocation.waunakee.smsOptOuts, 1);
  assert.equal(metric(
    buildReconciliationReport(source, migratedMatching(source), { generatedAt: 'T' }).company.metrics,
    'paymentRows',
  ).delta, 0);
});
