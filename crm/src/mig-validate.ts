/**
 * mig-validate — reconcile the migrated CRM state against the GymDesk export.
 *
 * This is the final migration item: a READ-ONLY reconciliation pass that proves
 * the migrated data matches the source of truth (the GymDesk export) BEFORE the
 * data is trusted for cutover. It compares, per location and company-wide:
 *
 *   * member count          — in-scope members in the export vs. loaded members
 *   * recurring billing $    — sum of the export schedules vs. imported_billing_schedules
 *   * account balances $     — signed balance + creditable, export vs. imported_account_balances
 *   * CIM link coverage      — every imported member has a reconciliation record;
 *                              linked vs. unlinked (by reason) and orphan profiles
 *   * attendance / rank rows — export vs. imported_checkins / imported_rank_history
 *
 * For each metric it reports source total, migrated total, delta, and a
 * PASS/FAIL within an explicit tolerance (exact for counts, zero-cent for dollar
 * totals). It rolls up the loader outcomes it does not recompute: a schedule
 * flagged `reconciliation='conflict'` is surfaced as a FAIL with the member id,
 * parser/normalizer rejections are surfaced as dropped-data FAILs, and unlinked
 * CIM families and unresolved belts are surfaced for review.
 *
 * SAFETY: this module only READS. It never writes a table, never runs a loader,
 * never charges a card, and flips no gate. `computeSourceTotals` and
 * `buildReconciliationReport` are pure (totals in, verdict out); only
 * `readMigratedTotals` touches the database, through plain SELECTs.
 */

import { parseStagingImport, planRankHistory } from './import-job.ts';
import {
  parseBillingSchedulesCsv,
  parseBalancesCsv,
  parseBookingsCsv,
  parseCheckinsCsv,
  parseLeadsCsv,
  parseMemberNotesCsv,
  parseOptOutsCsv,
  parsePaymentHistoryCsv,
  parseProShopCsv,
  parseRankHistoryCsv,
  parseWaiverDocumentsCsv,
} from './gymdesk-export.ts';
import type { CimProfile } from './gymdesk.ts';
import { planGymdeskArchive } from './mig-capture.ts';
import { normalizeCimProfiles, planCimLinks } from './payment-link.ts';

// --- shared shapes ---------------------------------------------------------

/** The GymDesk export bundle the validator reconciles against. Any CSV may be
 *  absent (the entity was not exported); the source totals for it are then 0. */
export type ValidationSource = {
  membersCsv?: string;
  billingSchedulesCsv?: string;
  balancesCsv?: string;
  checkinsCsv?: string;
  rankHistoryCsv?: string;
  profiles?: CimProfile[];
  /** GymDesk payment / transaction history. Optional. */
  paymentsHistoryCsv?: string;
  bookingsCsv?: string;
  leadsCsv?: string;
  notesCsv?: string;
  proShopCsv?: string;
  waiverDocumentsCsv?: string;
  optOutsCsv?: string;
};

export type RejectionRollup = {
  /** The export entity whose rows were dropped. */
  entity: string;
  count: number;
  /** Distinct reason codes, for a quick read of why rows were dropped. */
  reasons: string[];
};

export type ConflictRef = { locationId: string; memberId: string; fields: string[] };
export type UnlinkedRef = { locationId: string; memberId: string; reason: string };

export type SourceLocationTotals = {
  members: number;
  billingRows: number;
  billingCents: number;
  balanceRows: number;
  balanceCents: number;
  creditableCents: number;
  checkins: number;
  ranks: number;
  /** Every imported member needs a CIM reconciliation record; equals `members`. */
  cimExpected: number;
  formerMembers: number;
  payments: number;
  bookings: number;
  leads: number;
  notes: number;
  proShop: number;
  waiverDocuments: number;
  emailOptOuts: number;
  smsOptOuts: number;
  formerCheckins: number;
  formerRanks: number;
};

export type SourceTotals = {
  byLocation: Record<string, SourceLocationTotals>;
  /** CIM customer profiles that matched no in-scope member. */
  orphanCimProfiles: string[];
  /** Export rows that could not be parsed/placed, per entity. */
  rejections: RejectionRollup[];
};

export type MigratedLocationTotals = {
  members: number;
  billingRows: number;
  billingCents: number;
  billingConflicts: number;
  balanceRows: number;
  balanceCents: number;
  creditableCents: number;
  checkins: number;
  ranks: number;
  ranksUnresolved: number;
  cimRows: number;
  cimLinked: number;
  cimUnlinkedNoProfile: number;
  cimUnlinkedNoPaymentMethod: number;
  formerMembers: number;
  payments: number;
  bookings: number;
  leads: number;
  notes: number;
  proShop: number;
  waiverDocuments: number;
  emailOptOuts: number;
  smsOptOuts: number;
  formerCheckins: number;
  formerRanks: number;
};

export type MigratedTotals = {
  byLocation: Record<string, MigratedLocationTotals>;
  /** Schedules the loader flagged as disagreeing with the member load. */
  billingConflicts: ConflictRef[];
  /** Members recorded without a usable CIM payment method. */
  cimUnlinked: UnlinkedRef[];
};

export type MetricVerdict = {
  metric: string;
  unit: 'count' | 'cents';
  source: number;
  migrated: number;
  /** source - migrated. */
  delta: number;
  tolerance: number;
  pass: boolean;
  failReasons: string[];
};

export type LocationReport = {
  locationId: string;
  pass: boolean;
  metrics: MetricVerdict[];
  cim: {
    expected: number;
    rows: number;
    linked: number;
    unlinkedNoProfile: number;
    unlinkedNoPaymentMethod: number;
  };
  billingConflicts: number;
  ranksUnresolved: number;
};

export type ReconciliationReport = {
  generatedAt: string;
  /** This pass only reads; it never migrates, charges, or flips a gate. */
  readOnly: true;
  live: false;
  tolerances: { counts: number; cents: number };
  /** Company-wide verdict: every location metric and company metric passed. */
  pass: boolean;
  locations: LocationReport[];
  company: { pass: boolean; metrics: MetricVerdict[] };
  details: {
    billingConflicts: ConflictRef[];
    cimUnlinked: UnlinkedRef[];
    cimUnlinkedByReason: Record<string, number>;
    orphanCimProfiles: string[];
    ranksUnresolved: number;
    rejections: RejectionRollup[];
  };
};

// --- source extraction (pure) ---------------------------------------------

/** Lowercase, collapse non-alphanumeric runs to a dash, trim — identical to the
 *  slug `import-job.ts` builds the check-in ref from, so source de-dup matches
 *  the loader's `imported_checkins` de-dup exactly. */
function slug(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function blankSourceLoc(): SourceLocationTotals {
  return {
    members: 0,
    billingRows: 0,
    billingCents: 0,
    balanceRows: 0,
    balanceCents: 0,
    creditableCents: 0,
    checkins: 0,
    ranks: 0,
    cimExpected: 0,
    formerMembers: 0,
    payments: 0,
    bookings: 0,
    leads: 0,
    notes: 0,
    proShop: 0,
    waiverDocuments: 0,
    emailOptOuts: 0,
    smsOptOuts: 0,
    formerCheckins: 0,
    formerRanks: 0,
  };
}

function distinctReasons(rows: { reason: string }[]): string[] {
  return [...new Set(rows.map(r => r.reason))].sort();
}

/**
 * The source-of-truth totals the migrated state must match. Pure and DB-free:
 * it re-parses the export, applies the SAME in-scope rule `importStaging` uses
 * (a member is in scope when it is active/hold AND maps to a canonical school),
 * and scopes every child entity (schedules, balances, check-ins, ranks, CIM) to
 * that in-scope member set — exactly what each loader would have kept. Check-ins
 * and ranks are de-duplicated on the loader's natural key so the source count
 * mirrors the de-duplicated `imported_*` tables.
 */
export function computeSourceTotals(src: ValidationSource): SourceTotals {
  const byLocation: Record<string, SourceLocationTotals> = {};
  const loc = (id: string): SourceLocationTotals => (byLocation[id] ||= blankSourceLoc());

  const parsedMembers = parseStagingImport(src.membersCsv || '');
  const inScope = parsedMembers.members.filter(
    m => m.locationId && (m.status === 'active' || m.status === 'hold'),
  );
  // GymDesk member id -> home school, for the in-scope members only.
  const memberHome = new Map<string, string>();
  for (const m of inScope) {
    if (!memberHome.has(m.memberId)) memberHome.set(m.memberId, m.locationId);
  }
  for (const m of inScope) {
    const l = loc(m.locationId);
    l.members += 1;
    l.cimExpected += 1;
  }

  // Recurring billing — sum the export schedule amounts for in-scope members,
  // grouped by the member's home school (where the imported schedule is keyed).
  const schedules = parseBillingSchedulesCsv(src.billingSchedulesCsv || '');
  for (const r of schedules.rows) {
    const home = memberHome.get(r.memberId);
    if (!home) continue; // not imported -> the loader would skip it
    const l = loc(home);
    l.billingRows += 1;
    l.billingCents += r.amountCents;
  }

  // Account balances — signed verbatim, with creditable = account credit + prepaid,
  // mirroring the loader's sign split.
  const balances = parseBalancesCsv(src.balancesCsv || '');
  for (const r of balances.rows) {
    const home = memberHome.get(r.memberId);
    if (!home) continue;
    const l = loc(home);
    l.balanceRows += 1;
    l.balanceCents += r.balanceCents;
    l.creditableCents += Math.max(0, -r.balanceCents) + Math.max(0, r.prepaidCreditsCents);
  }

  // Attendance — de-dup on the loader's ref; resolved school is the check-in's
  // own canonical school, else the member's home (cross-training).
  const checkins = parseCheckinsCsv(src.checkinsCsv || '');
  const seenCheckin = new Set<string>();
  for (const r of checkins.rows) {
    const home = memberHome.get(r.memberId);
    if (!home) continue;
    const ref = `ci:${r.memberId}:${r.date}:${slug(r.className || r.program || 'class')}`;
    if (seenCheckin.has(ref)) continue;
    seenCheckin.add(ref);
    loc(r.locationId || home).checkins += 1;
  }

  // Rank history — planRankHistory de-dups on the loader's ref; grouped by home.
  const ranks = parseRankHistoryCsv(src.rankHistoryCsv || '');
  const planned = planRankHistory(ranks.rows);
  const seenRank = new Set<string>();
  for (const r of planned) {
    const home = memberHome.get(r.memberId);
    if (!home) continue;
    if (seenRank.has(r.ref)) continue;
    seenRank.add(r.ref);
    loc(home).ranks += 1;
  }

  // CIM — orphan profiles are customer profiles matching no in-scope member.
  const normalized = normalizeCimProfiles(src.profiles || []);
  const cimPlan = planCimLinks(
    inScope.map(m => ({ memberId: m.memberId, locationId: m.locationId })),
    normalized.profiles,
  );

  const rejections: RejectionRollup[] = [];
  const addRej = (entity: string, rows: { reason: string }[]) => {
    if (rows.length) rejections.push({ entity, count: rows.length, reasons: distinctReasons(rows) });
  };
  addRej('members', parsedMembers.rejected);
  addRej('billingSchedules', schedules.rejected);
  addRej('balances', balances.rejected);
  addRej('checkins', checkins.rejected);
  addRej('rankHistory', ranks.rejected);
  addRej('cimProfiles', normalized.rejected);

  // Archive categories, including former and inactive members. Active/hold
  // billing totals above are unchanged. These counts follow planGymdeskArchive,
  // the same keep rules the loader writes.
  const payments = parsePaymentHistoryCsv(src.paymentsHistoryCsv || '');
  const bookings = parseBookingsCsv(src.bookingsCsv || '');
  const leads = parseLeadsCsv(src.leadsCsv || '');
  const notes = parseMemberNotesCsv(src.notesCsv || '');
  const proShop = parseProShopCsv(src.proShopCsv || '');
  const waiverDocuments = parseWaiverDocumentsCsv(src.waiverDocumentsCsv || '');
  const optOuts = parseOptOutsCsv(src.optOutsCsv || '');
  const archive = planGymdeskArchive({
    members: parsedMembers.members.map(member => ({
      memberId: member.memberId,
      locationId: member.locationId,
      status: member.status,
      firstName: member.firstName,
      lastName: member.lastName,
      email: member.email,
      plan: member.plan,
      joined: member.joined,
    })),
    payments: payments.rows,
    bookings: bookings.rows,
    leads: leads.rows,
    notes: notes.rows,
    proShop: proShop.rows,
    waivers: waiverDocuments.rows,
    optOuts: optOuts.rows,
    checkins: checkins.rows,
    ranks: ranks.rows,
  });
  const bump = (locationId: string, key: keyof SourceLocationTotals) => {
    const row = loc(locationId);
    (row[key] as number) += 1;
  };
  for (const row of archive.formerMembers) bump(row.locationId, 'formerMembers');
  for (const row of archive.payments) bump(row.locationId, 'payments');
  for (const row of archive.bookings) bump(row.locationId, 'bookings');
  for (const row of archive.leads) bump(row.locationId, 'leads');
  for (const row of archive.notes) bump(row.locationId, 'notes');
  for (const row of archive.proShop) bump(row.locationId, 'proShop');
  for (const row of archive.waiverDocuments) bump(row.locationId, 'waiverDocuments');
  for (const row of archive.emailOptOuts) bump(row.locationId, 'emailOptOuts');
  for (const row of archive.smsOptOuts) bump(row.locationId, 'smsOptOuts');
  for (const row of archive.formerCheckins) bump(row.locationId, 'formerCheckins');
  for (const row of archive.formerRanks) bump(row.locationId, 'formerRanks');
  addRej('payments', payments.rejected);
  addRej('bookings', bookings.rejected);
  addRej('leads', leads.rejected);
  addRej('notes', notes.rejected);
  addRej('proShop', proShop.rejected);
  addRej('waiverDocuments', waiverDocuments.rejected);
  addRej('optOuts', [...optOuts.rejected, ...archive.rejections]);

  return { byLocation, orphanCimProfiles: cimPlan.orphanProfiles, rejections };
}

// --- migrated extraction (read-only DB) -----------------------------------

type QueryClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

function toNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function blankMigratedLoc(): MigratedLocationTotals {
  return {
    members: 0,
    billingRows: 0,
    billingCents: 0,
    billingConflicts: 0,
    balanceRows: 0,
    balanceCents: 0,
    creditableCents: 0,
    checkins: 0,
    ranks: 0,
    ranksUnresolved: 0,
    cimRows: 0,
    cimLinked: 0,
    cimUnlinkedNoProfile: 0,
    cimUnlinkedNoPaymentMethod: 0,
    formerMembers: 0,
    payments: 0,
    bookings: 0,
    leads: 0,
    notes: 0,
    proShop: 0,
    waiverDocuments: 0,
    emailOptOuts: 0,
    smsOptOuts: 0,
    formerCheckins: 0,
    formerRanks: 0,
  };
}

/**
 * The migrated totals, read straight from the additive `imported_*` record
 * tables and the identity crosswalk. READ-ONLY: every statement is a SELECT, in
 * no transaction, and nothing is written. The caller passes a pool or client;
 * the validator never opens one of its own.
 */
export async function readMigratedTotals(client: QueryClient): Promise<MigratedTotals> {
  const byLocation: Record<string, MigratedLocationTotals> = {};
  const loc = (id: string): MigratedLocationTotals => (byLocation[id] ||= blankMigratedLoc());

  // Members — the GymDesk-sourced members the staging load created (one crosswalk
  // row per imported member), grouped by their resolved canonical school.
  const members = await client.query(
    `select location_id, count(*)::int as n
       from crm_private.identity_crosswalk
      where gymdesk_member_id is not null
      group by location_id`,
  );
  for (const row of members.rows) loc(String(row.location_id)).members = toNum(row.n);

  // Recurring billing schedules.
  const billing = await client.query(
    `select location_id,
            count(*)::int as rows,
            coalesce(sum(amount_cents), 0)::bigint as amount_cents,
            coalesce(sum((reconciliation = 'conflict')::int), 0)::int as conflicts
       from imported_billing_schedules
      where source = 'gymdesk'
      group by location_id`,
  );
  for (const row of billing.rows) {
    const l = loc(String(row.location_id));
    l.billingRows = toNum(row.rows);
    l.billingCents = toNum(row.amount_cents);
    l.billingConflicts = toNum(row.conflicts);
  }
  const billingConflictRows = await client.query(
    `select location_id, gymdesk_member_id, conflict_fields
       from imported_billing_schedules
      where source = 'gymdesk' and reconciliation = 'conflict'`,
  );
  const billingConflicts: ConflictRef[] = billingConflictRows.rows.map(row => ({
    locationId: String(row.location_id),
    memberId: String(row.gymdesk_member_id),
    fields: Array.isArray(row.conflict_fields) ? row.conflict_fields.map(String) : [],
  }));

  // Account balances — signed verbatim + creditable.
  const bal = await client.query(
    `select location_id,
            count(*)::int as rows,
            coalesce(sum(balance_cents), 0)::bigint as balance_cents,
            coalesce(sum(creditable_cents), 0)::bigint as creditable_cents
       from imported_account_balances
      group by location_id`,
  );
  for (const row of bal.rows) {
    const l = loc(String(row.location_id));
    l.balanceRows = toNum(row.rows);
    l.balanceCents = toNum(row.balance_cents);
    l.creditableCents = toNum(row.creditable_cents);
  }

  // CIM links — coverage + the linked / unlinked-by-reason split.
  const cim = await client.query(
    `select location_id, link_state, coalesce(unlinked_reason, '') as unlinked_reason, count(*)::int as n
       from imported_cim_links
      group by location_id, link_state, unlinked_reason`,
  );
  for (const row of cim.rows) {
    const l = loc(String(row.location_id));
    const n = toNum(row.n);
    l.cimRows += n;
    if (String(row.link_state) === 'linked') l.cimLinked += n;
    else if (String(row.unlinked_reason) === 'no_profile') l.cimUnlinkedNoProfile += n;
    else if (String(row.unlinked_reason) === 'no_payment_method') l.cimUnlinkedNoPaymentMethod += n;
  }
  const cimUnlinkedRows = await client.query(
    `select location_id, gymdesk_member_id, unlinked_reason
       from imported_cim_links
      where link_state = 'unlinked'`,
  );
  const cimUnlinked: UnlinkedRef[] = cimUnlinkedRows.rows.map(row => ({
    locationId: String(row.location_id),
    memberId: String(row.gymdesk_member_id),
    reason: String(row.unlinked_reason || ''),
  }));

  // Attendance.
  const checkins = await client.query(
    `select location_id, count(*)::int as n
       from imported_checkins
      group by location_id`,
  );
  for (const row of checkins.rows) loc(String(row.location_id)).checkins = toNum(row.n);

  // Rank history, with the unresolved-belt count surfaced for review.
  const ranks = await client.query(
    `select location_id,
            count(*)::int as n,
            coalesce(sum((not resolved)::int), 0)::int as unresolved
       from imported_rank_history
      group by location_id`,
  );
  for (const row of ranks.rows) {
    const l = loc(String(row.location_id));
    l.ranks = toNum(row.n);
    l.ranksUnresolved = toNum(row.unresolved);
  }

  const countByLocation = async (sql: string, key: keyof MigratedLocationTotals) => {
    const result = await client.query(sql);
    for (const row of result.rows) {
      const target = loc(String(row.location_id)) as unknown as Record<string, number>;
      target[key] = toNum(row.n);
    }
  };
  await countByLocation(
    `select location_id, count(*)::int as n from imported_former_members group by location_id`,
    'formerMembers',
  );
  await countByLocation(
    `select location_id, count(*)::int as n from imported_payments group by location_id`,
    'payments',
  );
  await countByLocation(
    `select location_id, count(*)::int as n from imported_bookings group by location_id`,
    'bookings',
  );
  await countByLocation(
    `select location_id, count(*)::int as n from imported_leads group by location_id`,
    'leads',
  );
  await countByLocation(
    `select location_id, count(*)::int as n from imported_member_notes group by location_id`,
    'notes',
  );
  await countByLocation(
    `select location_id, count(*)::int as n from imported_pro_shop_sales group by location_id`,
    'proShop',
  );
  await countByLocation(
    `select location_id, count(*)::int as n from imported_waiver_documents group by location_id`,
    'waiverDocuments',
  );
  const optOuts = await client.query(
    `select location_id, channel, count(*)::int as n
       from imported_message_suppressions
      group by location_id, channel`,
  );
  for (const row of optOuts.rows) {
    const l = loc(String(row.location_id));
    if (String(row.channel) === 'sms') l.smsOptOuts += toNum(row.n);
    else l.emailOptOuts += toNum(row.n);
  }
  await countByLocation(
    `select location_id, count(*)::int as n from imported_former_checkins group by location_id`,
    'formerCheckins',
  );
  await countByLocation(
    `select location_id, count(*)::int as n from imported_former_rank_history group by location_id`,
    'formerRanks',
  );

  return { byLocation, billingConflicts, cimUnlinked };
}

// --- verdict assembly (pure) ----------------------------------------------

const COUNT_TOLERANCE = 0;
const CENTS_TOLERANCE = 0;

function metricVerdict(
  name: string,
  unit: 'count' | 'cents',
  source: number,
  migrated: number,
  tolerance: number,
  extraFailReasons: string[] = [],
): MetricVerdict {
  const delta = source - migrated;
  const failReasons = [...extraFailReasons];
  if (Math.abs(delta) > tolerance) {
    failReasons.unshift(
      `${unit === 'cents' ? 'dollar' : 'count'} delta ${delta} exceeds tolerance ${tolerance} (source ${source}, migrated ${migrated})`,
    );
  }
  return { metric: name, unit, source, migrated, delta, tolerance, pass: failReasons.length === 0, failReasons };
}

/** Which company metric a dropped-row rejection should fail. */
const REJECTION_METRIC: Record<string, string> = {
  members: 'memberCount',
  billingSchedules: 'recurringBillingCents',
  balances: 'accountBalanceCents',
  checkins: 'checkinRows',
  rankHistory: 'rankHistoryRows',
  cimProfiles: 'cimCoverage',
  payments: 'paymentRows',
  bookings: 'bookingRows',
  leads: 'leadRows',
  notes: 'noteRows',
  proShop: 'proShopRows',
  waiverDocuments: 'waiverDocumentRows',
  optOuts: 'emailOptOutRows',
};

/**
 * Compare source totals to migrated totals and produce the reconciliation
 * report. Pure: totals in, verdict out — no DB, no clock beyond the injected
 * `generatedAt`. Every metric is exact (count tolerance 0, cents tolerance 0).
 * A billing conflict fails the billing metric even when the dollar totals tie;
 * a dropped-row rejection fails the matching company metric even when both
 * sides exclude the dropped row.
 */
export function buildReconciliationReport(
  source: SourceTotals,
  migrated: MigratedTotals,
  opts: { generatedAt?: string } = {},
): ReconciliationReport {
  const locationIds = [
    ...new Set([...Object.keys(source.byLocation), ...Object.keys(migrated.byLocation)]),
  ].sort();

  const conflictsByLoc = new Map<string, ConflictRef[]>();
  for (const c of migrated.billingConflicts) {
    const list = conflictsByLoc.get(c.locationId);
    if (list) list.push(c);
    else conflictsByLoc.set(c.locationId, [c]);
  }

  const locations: LocationReport[] = locationIds.map(id => {
    const s = source.byLocation[id] || blankSourceLoc();
    const m = migrated.byLocation[id] || blankMigratedLoc();
    const conflicts = conflictsByLoc.get(id) || [];
    const conflictFail = conflicts.length
      ? [`${conflicts.length} schedule conflict(s): ${conflicts.map(c => c.memberId).join(', ')}`]
      : [];

    const metrics: MetricVerdict[] = [
      metricVerdict('memberCount', 'count', s.members, m.members, COUNT_TOLERANCE),
      metricVerdict('recurringBillingCents', 'cents', s.billingCents, m.billingCents, CENTS_TOLERANCE, conflictFail),
      metricVerdict('accountBalanceCents', 'cents', s.balanceCents, m.balanceCents, CENTS_TOLERANCE),
      metricVerdict('creditableCents', 'cents', s.creditableCents, m.creditableCents, CENTS_TOLERANCE),
      metricVerdict('checkinRows', 'count', s.checkins, m.checkins, COUNT_TOLERANCE),
      metricVerdict('rankHistoryRows', 'count', s.ranks, m.ranks, COUNT_TOLERANCE),
      metricVerdict('cimCoverage', 'count', s.cimExpected, m.cimRows, COUNT_TOLERANCE),
      metricVerdict('formerMemberRows', 'count', s.formerMembers, m.formerMembers, COUNT_TOLERANCE),
      metricVerdict('paymentRows', 'count', s.payments, m.payments, COUNT_TOLERANCE),
      metricVerdict('bookingRows', 'count', s.bookings, m.bookings, COUNT_TOLERANCE),
      metricVerdict('leadRows', 'count', s.leads, m.leads, COUNT_TOLERANCE),
      metricVerdict('noteRows', 'count', s.notes, m.notes, COUNT_TOLERANCE),
      metricVerdict('proShopRows', 'count', s.proShop, m.proShop, COUNT_TOLERANCE),
      metricVerdict('waiverDocumentRows', 'count', s.waiverDocuments, m.waiverDocuments, COUNT_TOLERANCE),
      metricVerdict('emailOptOutRows', 'count', s.emailOptOuts, m.emailOptOuts, COUNT_TOLERANCE),
      metricVerdict('smsOptOutRows', 'count', s.smsOptOuts, m.smsOptOuts, COUNT_TOLERANCE),
      metricVerdict('formerCheckinRows', 'count', s.formerCheckins, m.formerCheckins, COUNT_TOLERANCE),
      metricVerdict('formerRankRows', 'count', s.formerRanks, m.formerRanks, COUNT_TOLERANCE),
    ];

    return {
      locationId: id,
      pass: metrics.every(v => v.pass),
      metrics,
      cim: {
        expected: s.cimExpected,
        rows: m.cimRows,
        linked: m.cimLinked,
        unlinkedNoProfile: m.cimUnlinkedNoProfile,
        unlinkedNoPaymentMethod: m.cimUnlinkedNoPaymentMethod,
      },
      billingConflicts: conflicts.length,
      ranksUnresolved: m.ranksUnresolved,
    };
  });

  // Company-wide: sum across locations, then fold in dropped-row rejections.
  const sum = (pick: (l: SourceLocationTotals) => number) =>
    Object.values(source.byLocation).reduce((a, l) => a + pick(l), 0);
  const msum = (pick: (l: MigratedLocationTotals) => number) =>
    Object.values(migrated.byLocation).reduce((a, l) => a + pick(l), 0);

  const rejectionFail: Record<string, string[]> = {};
  for (const r of source.rejections) {
    const metric = REJECTION_METRIC[r.entity];
    if (!metric) continue;
    (rejectionFail[metric] ||= []).push(`${r.count} ${r.entity} row(s) dropped (${r.reasons.join(', ')})`);
  }
  const allConflictFail = migrated.billingConflicts.length
    ? [`${migrated.billingConflicts.length} schedule conflict(s): ${migrated.billingConflicts.map(c => c.memberId).join(', ')}`]
    : [];

  const companyMetrics: MetricVerdict[] = [
    metricVerdict('memberCount', 'count', sum(l => l.members), msum(l => l.members), COUNT_TOLERANCE, rejectionFail.memberCount),
    metricVerdict('recurringBillingCents', 'cents', sum(l => l.billingCents), msum(l => l.billingCents), CENTS_TOLERANCE, [...allConflictFail, ...(rejectionFail.recurringBillingCents || [])]),
    metricVerdict('accountBalanceCents', 'cents', sum(l => l.balanceCents), msum(l => l.balanceCents), CENTS_TOLERANCE, rejectionFail.accountBalanceCents),
    metricVerdict('creditableCents', 'cents', sum(l => l.creditableCents), msum(l => l.creditableCents), CENTS_TOLERANCE),
    metricVerdict('checkinRows', 'count', sum(l => l.checkins), msum(l => l.checkins), COUNT_TOLERANCE, rejectionFail.checkinRows),
    metricVerdict('rankHistoryRows', 'count', sum(l => l.ranks), msum(l => l.ranks), COUNT_TOLERANCE, rejectionFail.rankHistoryRows),
    metricVerdict('cimCoverage', 'count', sum(l => l.cimExpected), msum(l => l.cimRows), COUNT_TOLERANCE, rejectionFail.cimCoverage),
    metricVerdict('formerMemberRows', 'count', sum(l => l.formerMembers), msum(l => l.formerMembers), COUNT_TOLERANCE),
    metricVerdict('paymentRows', 'count', sum(l => l.payments), msum(l => l.payments), COUNT_TOLERANCE, rejectionFail.paymentRows),
    metricVerdict('bookingRows', 'count', sum(l => l.bookings), msum(l => l.bookings), COUNT_TOLERANCE, rejectionFail.bookingRows),
    metricVerdict('leadRows', 'count', sum(l => l.leads), msum(l => l.leads), COUNT_TOLERANCE, rejectionFail.leadRows),
    metricVerdict('noteRows', 'count', sum(l => l.notes), msum(l => l.notes), COUNT_TOLERANCE, rejectionFail.noteRows),
    metricVerdict('proShopRows', 'count', sum(l => l.proShop), msum(l => l.proShop), COUNT_TOLERANCE, rejectionFail.proShopRows),
    metricVerdict('waiverDocumentRows', 'count', sum(l => l.waiverDocuments), msum(l => l.waiverDocuments), COUNT_TOLERANCE, rejectionFail.waiverDocumentRows),
    metricVerdict('emailOptOutRows', 'count', sum(l => l.emailOptOuts), msum(l => l.emailOptOuts), COUNT_TOLERANCE, rejectionFail.emailOptOutRows),
    metricVerdict('smsOptOutRows', 'count', sum(l => l.smsOptOuts), msum(l => l.smsOptOuts), COUNT_TOLERANCE, rejectionFail.smsOptOutRows),
    metricVerdict('formerCheckinRows', 'count', sum(l => l.formerCheckins), msum(l => l.formerCheckins), COUNT_TOLERANCE),
    metricVerdict('formerRankRows', 'count', sum(l => l.formerRanks), msum(l => l.formerRanks), COUNT_TOLERANCE),
  ];

  const cimUnlinkedByReason: Record<string, number> = {};
  for (const u of migrated.cimUnlinked) {
    cimUnlinkedByReason[u.reason] = (cimUnlinkedByReason[u.reason] || 0) + 1;
  }

  const companyPass = companyMetrics.every(v => v.pass);
  const pass = companyPass && locations.every(l => l.pass);

  return {
    generatedAt: opts.generatedAt || new Date().toISOString(),
    readOnly: true,
    live: false,
    tolerances: { counts: COUNT_TOLERANCE, cents: CENTS_TOLERANCE },
    pass,
    locations,
    company: { pass: companyPass, metrics: companyMetrics },
    details: {
      billingConflicts: migrated.billingConflicts,
      cimUnlinked: migrated.cimUnlinked,
      cimUnlinkedByReason,
      orphanCimProfiles: source.orphanCimProfiles,
      ranksUnresolved: msum(l => l.ranksUnresolved),
      rejections: source.rejections,
    },
  };
}

/**
 * The read-only reconciliation: parse the export (source of truth), read the
 * migrated `imported_*` tables, and compare. Nothing here writes, migrates,
 * charges, or flips a gate.
 */
export async function runMigrationValidation(
  client: QueryClient,
  src: ValidationSource,
  opts: { generatedAt?: string } = {},
): Promise<ReconciliationReport> {
  const source = computeSourceTotals(src);
  const migrated = await readMigratedTotals(client);
  return buildReconciliationReport(source, migrated, opts);
}
