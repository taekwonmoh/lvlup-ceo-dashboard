/**
 * Practice-load fixes: driver dates, January override drafts, household
 * payment links, a single-school crosswalk, and superseding a re-import.
 * Synthetic ids only. No names, phones, or contact addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scheduleImportedMember, isoOrNull, importBillingSchedules, supersedeImportedMemberships, type Db } from '../src/import-job.ts';
import { applyRateOverlay, type LiveLine } from '../src/rate-overlay.ts';
import type { BillingOverride } from '../src/billing-overrides.ts';
import {
  expandLinkedMemberIds,
  householdsAtSchool,
  importPaymentCrosswalk,
  type Queryable,
} from '../src/payment-link.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MEMBER = '1001';
const SIBLING = '1002';
const OTHER = '1003';

test('a Date from the driver is a calendar day, not a weekday slice', () => {
  const day = new Date(2026, 0, 11);
  assert.equal(isoOrNull(day), '2026-01-11');
  assert.equal(isoOrNull('2026-01-11T00:00:00.000Z'), '2026-01-11');
  assert.equal(isoOrNull(null), null);
  assert.equal(/^\d{4}-\d{2}-\d{2}$/.test(String(day).slice(0, 10)), false);
});

type ScheduleState = { rows: Map<string, Record<string, unknown>>; datesAsObjects: boolean };

function scheduleDb(): { db: Db; state: ScheduleState } {
  const state: ScheduleState = { rows: new Map(), datesAsObjects: false };
  const asDriver = (value: unknown) => {
    if (!state.datesAsObjects || typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const [y, m, d] = value.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();
      if (q.includes('set_actor') || q.includes('import_runs')) return { rows: [], rowCount: 0 };
      if (q.includes('from memberships')) {
        if (String(params[0]) !== MEMBER) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            id: '00000000-0000-4000-8000-000000000011',
            location_id: 'waunakee',
            billing_cadence: 'monthly',
            next_bill_on: asDriver('2027-01-01'),
            discount_bps: 0,
            paid_through_on: null,
            plan_amount_cents: 1000,
            plan_name: 'Alpha',
          }],
          rowCount: 1,
        };
      }
      if (q.includes('from imported_billing_schedules')) {
        const row = state.rows.get(`${params[0]}|${params[1]}|${params[4] || ''}`);
        if (!row) return { rows: [], rowCount: 0 };
        const dated = { ...row };
        for (const key of ['gymdesk_next_bill_on', 'paid_through_on', 'crm_next_bill_on', 'membership_next_bill_on']) {
          dated[key] = asDriver(dated[key]);
        }
        return { rows: [dated], rowCount: 1 };
      }
      if (q.includes('insert into imported_billing_schedules') || (q.includes('update imported_billing_schedules') && q.includes('crm_next_bill_on'))) {
        const key = `${params[0]}|${params[1]}|${params[3] || ''}`;
        state.rows.set(key, {
          id: key,
          membership_id: params[2],
          plan_name: params[3],
          amount_cents: params[4],
          billing_cadence: params[5],
          discount_bps: params[6],
          payment_method_type: params[7],
          schedule_status: params[8],
          merchant_location_id: params[9],
          gymdesk_next_bill_on: params[10],
          paid_through_on: params[11],
          crm_next_bill_on: params[12],
          reconciliation: params[13],
          conflict_fields: params[14],
          membership_amount_cents: params[15],
          membership_cadence: params[16],
          membership_next_bill_on: params[17],
        });
        return { rows: [{ id: key }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  return { db, state };
}

test('an override effective Jan 1 drafts Jan 1 even when GymDesk next is February', async () => {
  const ignored: LiveLine = {
    key: 'a',
    memberId: MEMBER,
    plan: 'Alpha',
    amountCents: 1000,
    cadence: 'monthly',
    anchorDay: 1,
    nextPaymentOn: '2027-02-01',
    lastPaidOn: '2027-01-01',
    subscriptionId: '',
    stopped: false,
    manual: false,
    locationId: 'waunakee',
  };
  const kept: LiveLine = {
    ...ignored,
    key: 'b',
    memberId: SIBLING,
    anchorDay: null,
    nextPaymentOn: '2027-01-01',
    lastPaidOn: null,
  };
  const override = (id: string, ignore: boolean): BillingOverride => ({
    school: 'waunakee',
    gymdeskId: id,
    plan: 'Alpha',
    amountCents: 1000,
    cadence: 'monthly',
    anchorDay: ignore ? 1 : null,
    firstChargeOn: '2027-01-01',
    ignoreGymdeskNextDraft: ignore,
    source: 'sheet',
    recordedAt: '2026-12-01',
    nameMatches: null,
  });
  const overlay = applyRateOverlay({
    school: 'waunakee',
    lines: [ignored, kept],
    overrides: [override(MEMBER, true), override(SIBLING, false)],
    finalRows: [],
    liveRows: [],
  });
  assert.equal(overlay.failures.length, 0);
  assert.deepEqual(overlay.applied.map(line => line.nextBillOn), ['2027-01-01', '2027-01-01']);
  assert.equal(scheduleImportedMember({
    billingCadence: 'monthly',
    lastPaidOn: '2027-01-01',
    nextBillOn: '2027-02-01',
    explicitNextBillOn: '2027-01-01',
    anchorDay: 1,
  }), '2027-01-01');

  const { db, state } = scheduleDb();
  const ignoredLine = overlay.applied[0];
  const first = await importBillingSchedules(db, {
    schedules: [{
      memberId: MEMBER,
      planName: 'Alpha',
      amountCents: 1000,
      frequency: 'monthly',
      nextBillOn: ignoredLine.gymdeskNextOn,
      paymentMethodType: '',
      status: 'active',
      discountBps: 0,
      locationId: 'waunakee',
      locationName: 'Waunakee',
      anchorDay: 1,
      rateEffectiveOn: ignoredLine.rateEffectiveOn,
      ignoreGymdeskNext: true,
    }],
    matchLine: true,
  });
  assert.equal(first.outcomes[0].gymdeskNextBillOn, '2027-02-01');
  assert.equal(first.outcomes[0].crmNextBillOn, '2027-01-01');
  assert.equal([...state.rows.values()][0].crm_next_bill_on, '2027-01-01');

  state.datesAsObjects = true;
  const again = await importBillingSchedules(db, {
    schedules: [{
      memberId: MEMBER,
      planName: 'Alpha',
      amountCents: 1000,
      frequency: 'monthly',
      nextBillOn: '2027-02-01',
      paymentMethodType: '',
      status: 'active',
      discountBps: 0,
      locationId: 'waunakee',
      locationName: 'Waunakee',
      anchorDay: 1,
      rateEffectiveOn: '2027-01-01',
      ignoreGymdeskNext: true,
    }],
    matchLine: true,
  });
  assert.equal(again.outcomes[0].outcome === 'conflict' ? again.outcomes[0].write : again.outcomes[0].outcome, 'unchanged');
  assert.equal([...state.rows.values()][0].crm_next_bill_on, '2027-01-01');
  assert.equal(String([...state.rows.values()][0].crm_next_bill_on).slice(0, 10) === 'Mon Jan 01', false);
});

test('a sibling at the same school shares the payment profile, and another school does not', async () => {
  const households = householdsAtSchool([
    { memberId: MEMBER, locationId: 'waunakee', firebaseFamilyId: 'fam-1' },
    { memberId: SIBLING, locationId: 'waunakee', firebaseFamilyId: 'fam-1' },
    { memberId: OTHER, locationId: 'verona', firebaseFamilyId: 'fam-1' },
  ], 'waunakee');
  assert.deepEqual(households, [[MEMBER, SIBLING]]);
  const linked = expandLinkedMemberIds(new Set([MEMBER]), households);
  assert.equal(linked.has(SIBLING), true);
  assert.equal(linked.has(OTHER), false);

  const families: string[] = [];
  const merchants: string[] = [];
  const linkFamilies: string[] = [];
  const linkSchools: string[] = [];
  const linkMerchants: string[] = [];
  let profileSql = '';
  const db: Queryable = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.toLowerCase();
      if (q.includes('set_actor') || q.includes('identity_crosswalk')) return { rows: [], rowCount: 0 };
      if (q.includes('from memberships')) {
        const id = String(params[0]);
        const school = String(params[1] || '');
        if (id === MEMBER && !school) {
          return { rows: [{ family_id: 'fam-a', location_id: 'waunakee' }], rowCount: 1 };
        }
        if (id === SIBLING && school === 'waunakee') {
          return {
            rows: [
              { family_id: 'fam-b', location_id: 'waunakee' },
              { family_id: 'fam-c', location_id: 'verona' },
            ],
            rowCount: 2,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      if (q.includes('insert into payment_profiles')) {
        profileSql = sql;
        merchants.push(String(params[0]));
        families.push(String(params[1]));
        return { rows: [], rowCount: 1 };
      }
      if (q.includes('insert into payment_profile_links')) {
        linkFamilies.push(String(params[0]));
        linkSchools.push(String(params[1]));
        linkMerchants.push(String(params[2]));
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const csv = [
    'location,gymdesk_member_id,customer_profile_id,payment_profile_id,method_type',
    `${'waunakee'},${MEMBER},910000020,810000012,card`,
    `${'verona'},${OTHER},910000021,810000013,card`,
  ].join('\n');
  const result = await importPaymentCrosswalk(db, csv, {
    merchantLocationId: 'waunakee',
    households,
  });
  assert.equal(result.linked.length, 1);
  assert.deepEqual(families.sort(), ['fam-a', 'fam-b']);
  assert.deepEqual(merchants, ['waunakee', 'waunakee']);
  assert.equal(/family_id\s*=\s*excluded\.family_id/i.test(profileSql), false);
  assert.deepEqual(linkFamilies.sort(), ['fam-a', 'fam-b']);
  assert.deepEqual(linkSchools, ['waunakee', 'waunakee']);
  assert.deepEqual(linkMerchants, ['waunakee', 'waunakee']);
  assert.equal(linkFamilies.includes('fam-c'), false);
  assert.equal(result.rejected.some(row => row.gymdeskMemberId === OTHER), false);
});

test('a re-import supersedes earlier GymDesk rows at that school and does not delete them', async () => {
  const seen: { sql: string; params: unknown[] }[] = [];
  const db: Db = {
    async query(sql: string, params: unknown[] = []) {
      seen.push({ sql, params });
      return { rows: [], rowCount: 2 };
    },
  };
  const kept = '00000000-0000-4000-8000-0000000000aa';
  const count = await supersedeImportedMemberships(db, { waunakee: [kept] });
  assert.equal(count, 2);
  assert.match(seen[0].sql, /status = 'superseded'/);
  assert.match(seen[0].sql, /biller = 'gymdesk'/);
  assert.equal(seen[0].sql.toLowerCase().includes('delete'), false);
  assert.deepEqual(seen[0].params, ['waunakee', [kept], []]);
  const none = await supersedeImportedMemberships(db, { verona: [] });
  assert.equal(none, 0);
  assert.equal(seen.length, 1);
});

test('migration 126 lets a lead check-in omit the GymDesk member id', async () => {
  const sql = await readFile(join(root, '../migrations/126_lead_checkins_and_superseded.sql'), 'utf8');
  assert.match(sql, /imported_checkins alter column gymdesk_member_id drop not null/);
  assert.match(sql, /membership_status add value if not exists 'superseded'/);
  assert.equal(sql.toLowerCase().includes('delete from'), false);
});
