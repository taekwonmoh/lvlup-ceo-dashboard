/**
 * Scheduled tuition only: recurring membership drafts.
 * Pro shop, events, camps, fees, and processing-fee pass-through are left out.
 * Belt testing is included with tuition and never has its own price.
 * Go Ninja is not added into the LVLUP Martial Arts total.
 */
import { draftDates, membershipCadence, type Cadence } from './billing.ts';
import { asDay } from './dates.ts';
import { isSchoolId, SCHOOL_LIST, type SchoolId } from './school-scope.ts';

export type TuitionKind = 'tuition' | 'proshop' | 'event' | 'camp' | 'party' | 'testing' | 'fee' | 'processing_fee';

export type TuitionStatus = 'active' | 'past_due' | 'pending_cancel' | 'hold' | 'cancelled' | 'trial' | 'inactive';

export type TuitionMembership = {
  id: string;
  locationId: string;
  status: TuitionStatus;
  anchor: string;
  cadence: Cadence;
  /** Net tuition in cents. Processing fees are not part of this number. */
  amountCents: number;
  endsOn?: string | null;
  /** Drafts on or after this date are not created. A scheduled cancellation. */
  cancelEffectiveOn?: string | null;
  kind?: TuitionKind;
  /** Ignored. A pass-through fee is never added to scheduled tuition. */
  feeCents?: number;
};

export type TuitionHold = {
  membershipId: string;
  startOn: string;
  endOn: string | null;
  status: string;
};

export type TuitionMonth = {
  month: string;
  label: string;
  scheduledCents: number;
  remainingCents: number;
  chargeCount: number;
  memberCount: number;
  current: boolean;
};

export type TuitionSeries = {
  label: string;
  brand: 'lvlup' | 'goninja';
  months: TuitionMonth[];
  current: TuitionMonth;
};

export type TuitionSchoolMonth = TuitionMonth & { locationId: SchoolId };

export type ScheduledTuitionReport = {
  fixture: boolean;
  live: false;
  charges: false;
  asOf: string;
  locationId: 'all' | SchoolId;
  beltTesting: 'included';
  excludes: string[];
  months: number;
  lvlup: TuitionSeries | null;
  goninja: TuitionSeries | null;
  schools: Array<{
    locationId: SchoolId;
    name: string;
    brand: 'lvlup' | 'goninja';
    months: TuitionMonth[];
    current: TuitionMonth;
  }>;
};

const BILLABLE = new Set<TuitionStatus>(['active', 'past_due', 'pending_cancel']);
const HOLD_SKIPS = new Set(['approved', 'active']);
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export class TuitionInputError extends Error {
  status: 400 | 403;
  code: string;
  constructor(status: 400 | 403, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const COUNTS: Record<SchoolId, number> = {
  waunakee: 120,
  verona: 100,
  eastmad: 80,
  deforest: 60,
  goninjaW: 40,
  goninjaV: 30,
};

function planFor(brand: 'lvlup' | 'goninja', index: number): { amountCents: number; cadence: Cadence } {
  const slot = index % 20;
  if (brand === 'goninja') {
    return slot < 14
      ? { amountCents: 8900, cadence: 'every_4_weeks' }
      : { amountCents: 5000, cadence: 'monthly' };
  }
  if (slot < 11) return { amountCents: 20900, cadence: 'every_4_weeks' };
  if (slot < 15) return { amountCents: 24900, cadence: 'every_4_weeks' };
  if (slot < 17) return { amountCents: 29900, cadence: 'every_4_weeks' };
  if (slot < 19) return { amountCents: 11900, cadence: 'monthly' };
  return { amountCents: 34900, cadence: 'every_4_weeks' };
}

/** Anonymous sandbox memberships. No names, no phone numbers, no live ids. */
export function demoMemberships(): TuitionMembership[] {
  const rows: TuitionMembership[] = [];
  for (const school of SCHOOL_LIST) {
    const count = COUNTS[school.id];
    for (let i = 0; i < count; i += 1) {
      const plan = planFor(school.brand, i);
      const day = String((i % 28) + 1).padStart(2, '0');
      rows.push({
        id: school.id + '-' + i,
        locationId: school.id,
        status: i % 17 === 0 ? 'past_due' : 'active',
        anchor: '2024-01-' + day,
        cadence: plan.cadence,
        amountCents: plan.amountCents,
        kind: 'tuition',
      });
    }
  }
  rows.push({
    id: 'waunakee-hold',
    locationId: 'waunakee',
    status: 'active',
    anchor: '2026-11-03',
    cadence: 'every_4_weeks',
    amountCents: 20900,
    kind: 'tuition',
  });
  const noise: TuitionMembership[] = [
    { id: 'noise-shop', locationId: 'waunakee', status: 'active', anchor: '2026-11-01', cadence: 'monthly', amountCents: 4500, kind: 'proshop' },
    { id: 'noise-camp', locationId: 'eastmad', status: 'active', anchor: '2026-11-01', cadence: 'monthly', amountCents: 12000, kind: 'camp' },
    { id: 'noise-event', locationId: 'verona', status: 'active', anchor: '2026-11-01', cadence: 'monthly', amountCents: 8000, kind: 'event' },
    { id: 'noise-party', locationId: 'goninjaW', status: 'active', anchor: '2026-11-01', cadence: 'monthly', amountCents: 18900, kind: 'party' },
    { id: 'noise-test', locationId: 'deforest', status: 'active', anchor: '2026-11-01', cadence: 'monthly', amountCents: 4500, kind: 'testing' },
    { id: 'noise-fee', locationId: 'waunakee', status: 'active', anchor: '2026-11-01', cadence: 'monthly', amountCents: 3500, kind: 'fee' },
    { id: 'noise-proc', locationId: 'waunakee', status: 'active', anchor: '2026-11-01', cadence: 'monthly', amountCents: 607, kind: 'processing_fee', feeCents: 607 },
    { id: 'noise-cancel', locationId: 'waunakee', status: 'cancelled', anchor: '2026-11-01', cadence: 'monthly', amountCents: 20900, kind: 'tuition' },
    { id: 'noise-trial', locationId: 'verona', status: 'trial', anchor: '2026-11-01', cadence: 'monthly', amountCents: 0, kind: 'tuition' },
    { id: 'noise-frozen', locationId: 'eastmad', status: 'hold', anchor: '2026-11-01', cadence: 'monthly', amountCents: 20900, kind: 'tuition' },
  ];
  return rows.concat(noise);
}

export function demoHolds(): TuitionHold[] {
  return [{ membershipId: 'waunakee-hold', startOn: '2026-12-01', endOn: '2026-12-31', status: 'approved' }];
}

export function normalizeMonths(raw: string | null | undefined): number {
  if (raw == null || raw === '') return 12;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 13) {
    throw new TuitionInputError(400, 'bad_months', 'months must be a whole number from 1 to 13.');
  }
  return n;
}

function monthKey(iso: string) {
  return iso.slice(0, 7);
}

function shiftMonth(key: string, offset: number) {
  const [y, m] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + offset, 1));
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  return year + '-' + month;
}

function monthLabel(key: string) {
  const [y, m] = key.split('-').map(Number);
  return MONTH_NAMES[m - 1] + ' ' + y;
}

function monthEnd(key: string) {
  const [y, m] = key.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return key + '-' + String(last).padStart(2, '0');
}

function netAmount(cents: number, discountBps: number) {
  const bps = Math.min(10000, Math.max(0, Math.round(discountBps) || 0));
  return Math.round(Math.max(0, cents) * (10000 - bps) / 10000);
}

function held(holds: TuitionHold[], membershipId: string, day: string) {
  return holds.some(hold => (
    hold.membershipId === membershipId
    && HOLD_SKIPS.has(hold.status)
    && hold.startOn <= day
    && (hold.endOn == null || hold.endOn >= day)
  ));
}

function draftsFor(row: TuitionMembership, from: string, through: string, holds: TuitionHold[]) {
  if ((row.kind || 'tuition') !== 'tuition') return [];
  if (!BILLABLE.has(row.status)) return [];
  if (!row.amountCents || row.amountCents < 0) return [];
  if (row.cadence === 'prepaid_term') return [];
  return draftDates({ anchor: row.anchor, cadence: row.cadence, from, through }).filter(day => {
    if (row.cancelEffectiveOn && day >= row.cancelEffectiveOn) return false;
    if (row.endsOn && day > row.endsOn) return false;
    return !held(holds, row.id, day);
  });
}

/** Draft dates the tuition report would schedule. Same filter as the report. */
export function tuitionDraftDays(row: TuitionMembership, from: string, through: string, holds: TuitionHold[] = []): string[] {
  return draftsFor(row, from, through, holds);
}

function blankMonth(key: string, currentKey: string): TuitionMonth {
  return {
    month: key,
    label: monthLabel(key),
    scheduledCents: 0,
    remainingCents: 0,
    chargeCount: 0,
    memberCount: 0,
    current: key === currentKey,
  };
}

function addDraft(bucket: Map<string, { cents: number; remaining: number; charges: number; members: Set<string> }>, key: string, row: TuitionMembership, day: string, asOf: string) {
  const found = bucket.get(key) || { cents: 0, remaining: 0, charges: 0, members: new Set<string>() };
  found.cents += row.amountCents;
  if (day >= asOf) found.remaining += row.amountCents;
  found.charges += 1;
  found.members.add(row.id);
  bucket.set(key, found);
}

function monthsFrom(
  rows: TuitionMembership[],
  holds: TuitionHold[],
  keys: string[],
  asOf: string,
): TuitionMonth[] {
  const from = keys[0] + '-01';
  const through = monthEnd(keys[keys.length - 1]);
  const currentKey = monthKey(asOf);
  const bucket = new Map<string, { cents: number; remaining: number; charges: number; members: Set<string> }>();
  for (const row of rows) {
    for (const day of draftsFor(row, from, through, holds)) {
      const key = monthKey(day);
      if (!keys.includes(key)) continue;
      addDraft(bucket, key, row, day, asOf);
    }
  }
  return keys.map(key => {
    const found = bucket.get(key);
    if (!found) return blankMonth(key, currentKey);
    return {
      month: key,
      label: monthLabel(key),
      scheduledCents: found.cents,
      remainingCents: found.remaining,
      chargeCount: found.charges,
      memberCount: found.members.size,
      current: key === currentKey,
    };
  });
}

function seriesFor(label: string, brand: 'lvlup' | 'goninja', parts: TuitionMonth[][]): TuitionSeries | null {
  if (!parts.length) return null;
  const months = parts[0].map((month, index) => {
    const rows = parts.map(part => part[index]);
    return {
      month: month.month,
      label: month.label,
      scheduledCents: rows.reduce((sum, row) => sum + row.scheduledCents, 0),
      remainingCents: rows.reduce((sum, row) => sum + row.remainingCents, 0),
      chargeCount: rows.reduce((sum, row) => sum + row.chargeCount, 0),
      memberCount: rows.reduce((sum, row) => sum + row.memberCount, 0),
      current: month.current,
    };
  });
  return { label, brand, months, current: months[0] };
}

export function scheduledTuitionReport(input: {
  memberships: TuitionMembership[];
  holds?: TuitionHold[];
  locationId?: string | null;
  months?: number;
  asOf?: string;
  allowedLocationIds?: string[] | null;
  fixture?: boolean;
}): ScheduledTuitionReport {
  const asOf = input.asOf && /^\d{4}-\d{2}-\d{2}$/.test(input.asOf) ? input.asOf : '2026-11-24';
  const count = input.months == null ? 12 : input.months;
  if (!Number.isInteger(count) || count < 1 || count > 13) {
    throw new TuitionInputError(400, 'bad_months', 'months must be a whole number from 1 to 13.');
  }
  const requested = !input.locationId || input.locationId === 'all' ? 'all' : input.locationId;
  if (requested !== 'all' && !isSchoolId(requested)) {
    throw new TuitionInputError(400, 'bad_location', 'Unknown school.');
  }
  if (requested !== 'all' && input.allowedLocationIds != null && !input.allowedLocationIds.includes(requested)) {
    throw new TuitionInputError(403, 'forbidden', 'That school is outside this login.');
  }
  const allowed = input.allowedLocationIds;
  const schools = SCHOOL_LIST.filter(school => {
    if (requested !== 'all' && school.id !== requested) return false;
    if (allowed != null && !allowed.includes(school.id)) return false;
    return true;
  });
  const keys = Array.from({ length: count }, (_, index) => shiftMonth(monthKey(asOf), index));
  const holds = input.holds || [];
  const bySchool = schools.map(school => {
    const rows = input.memberships.filter(row => row.locationId === school.id);
    const months = monthsFrom(rows, holds, keys, asOf);
    return { locationId: school.id, name: school.name, brand: school.brand, months, current: months[0] };
  });
  const lvlup = bySchool.filter(school => school.brand === 'lvlup');
  const goninja = bySchool.filter(school => school.brand === 'goninja');
  const lvlupLabel = requested === 'all' ? 'LVLUP Martial Arts' : (lvlup[0] ? lvlup[0].name : 'LVLUP Martial Arts');
  const goninjaLabel = goninja.length === 1 ? goninja[0].name : 'Go Ninja';
  return {
    fixture: input.fixture !== false,
    live: false,
    charges: false,
    asOf,
    locationId: requested === 'all' ? 'all' : requested,
    beltTesting: 'included',
    excludes: ['pro shop', 'events', 'camps', 'parties', 'fees', 'processing fees'],
    months: count,
    lvlup: seriesFor(lvlupLabel, 'lvlup', lvlup.map(school => school.months)),
    goninja: seriesFor(goninjaLabel, 'goninja', goninja.map(school => school.months)),
    schools: bySchool,
  };
}

export function demoReport(input: {
  locationId?: string | null;
  months?: number;
  asOf?: string;
  allowedLocationIds?: string[] | null;
} = {}) {
  return scheduledTuitionReport({
    memberships: demoMemberships(),
    holds: demoHolds(),
    locationId: input.locationId,
    months: input.months,
    asOf: input.asOf,
    allowedLocationIds: input.allowedLocationIds,
    fixture: true,
  });
}

/** Collected plus 96% of tuition still ahead. Sandbox decline allowance. */
export function projectMonth(collectedCents: number, remainingTuitionCents: number) {
  return collectedCents + Math.round(Math.max(0, remainingTuitionCents) * 0.96);
}

export function formatTuition(cents: number) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents));
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  const coins = abs % 100;
  return coins ? sign + '$' + dollars + '.' + String(coins).padStart(2, '0') : sign + '$' + dollars;
}

type Querier = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

export function tuitionMembershipFromRow(row: Record<string, unknown>): TuitionMembership {
  return {
    id: String(row.id),
    locationId: String(row.location_id),
    status: String(row.status) as TuitionStatus,
    anchor: asDay(row.anchor) || asDay(row.started_on) || '2026-11-01',
    cadence: membershipCadence({
      billingCadence: row.billing_cadence == null ? null : String(row.billing_cadence),
      plan: {
        name: row.name == null ? '' : String(row.name),
        program: row.program == null ? '' : String(row.program),
        grandfathered: row.grandfathered === true,
        interval: row.interval == null ? null : String(row.interval),
      },
    }),
    amountCents: netAmount(Number(row.amount_cents || 0), Number(row.discount_bps || 0)),
    endsOn: asDay(row.ends_on),
    kind: 'tuition',
  };
}

export function tuitionHoldFromRow(row: Record<string, unknown>): TuitionHold {
  return {
    membershipId: String(row.membership_id),
    startOn: asDay(row.start_on) || '',
    endOn: asDay(row.end_on) || '',
    status: String(row.status || ''),
  };
}

const MEMBER_SQL = `
select ms.id::text as id,
       ms.location_id,
       ms.status::text as status,
       coalesce(ms.anchor_on, ms.started_on)::text as anchor,
       ms.started_on::text as started_on,
       ms.ends_on::text as ends_on,
       ms.discount_bps,
       ms.billing_cadence,
       p.amount_cents,
       p.interval::text as interval,
       p.grandfathered,
       p.name,
       p.program::text as program
  from memberships ms
  join plans p on p.id = ms.plan_id
 where ms.status in ('active', 'past_due', 'pending_cancel')
`;

const HOLD_SQL = `
select membership_id::text as membership_id,
       start_on::text as start_on,
       end_on::text as end_on,
       status::text as status
  from holds
 where status in ('approved', 'active')
`;

const CANCEL_SQL = `
select membership_id::text as membership_id,
       effective_on::text as effective_on,
       status::text as status
  from scheduled_cancellations
 where status = 'scheduled'
`;

function scheduledCancelEffective(row: Record<string, unknown>): { membershipId: string; effectiveOn: string } | null {
  if (String(row.status || '') !== 'scheduled') return null;
  const membershipId = row.membership_id == null ? '' : String(row.membership_id);
  const effectiveOn = asDay(row.effective_on);
  if (!membershipId || !effectiveOn) return null;
  return { membershipId, effectiveOn };
}

export async function loadTuitionSource(db: Querier): Promise<{
  memberships: TuitionMembership[];
  holds: TuitionHold[];
  fixture: boolean;
}> {
  try {
    const members = await db.query(MEMBER_SQL);
    const holds = await db.query(HOLD_SQL);
    const memberships = members.rows.map(tuitionMembershipFromRow);
    try {
      const cancels = await db.query(CANCEL_SQL);
      const byId = new Map<string, string>();
      for (const row of cancels.rows) {
        const hit = scheduledCancelEffective(row);
        if (hit) byId.set(hit.membershipId, hit.effectiveOn);
      }
      for (const row of memberships) {
        const effective = byId.get(row.id);
        if (effective) row.cancelEffectiveOn = effective;
      }
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
      // The table is added by migration 111, which is not applied on older databases.
      if (code !== '42P01') throw err;
    }
    return {
      memberships,
      holds: holds.rows.map(tuitionHoldFromRow),
      fixture: false,
    };
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : '';
    if (code === 'database_unconfigured') {
      return { memberships: demoMemberships(), holds: demoHolds(), fixture: true };
    }
    throw err;
  }
}
