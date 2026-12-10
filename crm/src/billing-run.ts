/**
 * Cutover billing preview and the reconcile match.
 * Builds the drafts a window would create. Does not submit a charge.
 */
import {
  CUTOVER_ON,
  afterschoolWeekday,
  draftDates,
  importedNextBillOn,
  isGoNinjaAfterschool,
  merchantAccountFor,
  snapToWeekday,
  type Cadence,
} from './billing.ts';
import { netTuitionCents } from './shadow-billing.ts';

/**
 * `no_card` is the no-payment-method gate. A card profile satisfies a card
 * payer. A bank payer is satisfied by `card_on_file` yes, or by a stored bank
 * profile for that member and merchant. `card_on_file` no or blank does not.
 * `no_linked_profile` is a cutover family with no confirmed CIM link on this
 * school's merchant. `cross_merchant` is a confirmed link on a different
 * merchant. Neither one is a member-id lookup.
 */
export type GateReason = 'no_card' | 'manual_payment' | 'blank_member_id' | 'no_linked_profile' | 'cross_merchant';

export type GateMembership = {
  id: string;
  memberId: string | null;
  locationId: string;
  plan: string;
  email?: string;
  lastName?: string;
  amountCents: number;
  discountBps?: number | null;
  cadence: Cadence;
  nextBillOn: string | null;
  /** Scheduled date of the last successful tuition draft. Stale nextBillOn is recomputed from this. */
  lastPaidOn?: string | null;
  manualPayment: boolean;
  /** Card on file. A bank payer can be false here and still clear the gate. */
  hasCard: boolean;
  /** GymDesk auto-draft type. Absent on older callers, which keep the card check. */
  autopayMethod?: 'card' | 'bank' | null;
  /** A bank CIM profile is on file. */
  hasBankProfile?: boolean;
  /**
   * Import says a method is on file. For a bank payer this is true only when
   * the export's `card_on_file` is yes. No or blank is false.
   */
  paymentMethodOnFile?: boolean;
  /** Explicit no-method flag. A stored bank profile still clears the gate. */
  noPaymentMethod?: boolean;
  /** GymDesk import. Blank member ids are blocked only on these rows. */
  imported: boolean;
  /**
   * Confirmed CIM link on this school's merchant. Omit on older callers.
   * `missing` and `needs_staff_confirm` hold the draft. `cross_merchant` rejects it.
   */
  profileLink?: 'confirmed' | 'needs_staff_confirm' | 'missing' | 'cross_merchant';
  status?: string;
  /** Source row in the GymDesk export, when this membership came from a file. */
  row?: number | null;
};

/** A GymDesk export row that has no member id. Listed on the gate report even when the row was not imported. */
export type BlankMemberIdRef = {
  row: number | null;
  memberId: string;
  locationId: string;
  location: string;
  plan: string;
  email: string;
  message: string;
};

export type BlockedMembership = GateMembership & { reasons: GateReason[] };

export type BillingDraft = {
  id: string;
  memberId: string | null;
  locationId: string;
  plan: string;
  on: string;
  amountCents: number;
  cadence: Cadence;
};

const SKIP_STATUS = new Set(['hold', 'cancelled', 'trial', 'inactive', 'comp']);

/**
 * No payment method the draft can use. The reason code remains `no_card`.
 * A bank row is on file only when `paymentMethodOnFile` is true (`card_on_file`
 * yes) or a stored bank profile exists for the member and merchant. A blank
 * flag and `card_on_file` no are held for staff, the same as a card with no
 * card. Cash, check, and manual ACH are not decided here.
 */
export function paymentMethodMissing(row: Pick<GateMembership, 'hasCard' | 'autopayMethod' | 'hasBankProfile' | 'paymentMethodOnFile' | 'noPaymentMethod'>): boolean {
  if (row.autopayMethod === 'bank') {
    if (row.hasBankProfile) return false;
    if (row.noPaymentMethod) return true;
    return row.paymentMethodOnFile !== true;
  }
  if (row.noPaymentMethod) return true;
  return !row.hasCard;
}

function sameBlankMember(a: BlankMemberIdRef, b: BlankMemberIdRef): boolean {
  if (a.row != null && b.row != null) return a.row === b.row;
  if ((a.row == null) !== (b.row == null)) {
    return a.email !== '' && a.email === b.email && a.plan === b.plan && a.locationId === b.locationId;
  }
  return a.email === b.email && a.plan === b.plan && a.locationId === b.locationId;
}

/** Block auto-draft. Manual rows are listed for staff. Nothing here is charged. */
export function billingRunGates(rows: GateMembership[], blankMemberRows: BlankMemberIdRef[] = []): {
  ready: GateMembership[];
  blocked: BlockedMembership[];
  blankMemberIds: number;
  blankMemberIdRows: BlankMemberIdRef[];
} {
  const ready: GateMembership[] = [];
  const blocked: BlockedMembership[] = [];
  const blankMemberIdRows: BlankMemberIdRef[] = [];
  function remember(ref: BlankMemberIdRef) {
    if (blankMemberIdRows.some(existing => sameBlankMember(existing, ref))) return;
    blankMemberIdRows.push(ref);
  }
  for (const row of rows) {
    const reasons: GateReason[] = [];
    const memberId = (row.memberId || '').trim();
    if (row.imported && !memberId) {
      reasons.push('blank_member_id');
      const rowNumber = row.row ?? null;
      remember({
        row: rowNumber,
        memberId: '',
        locationId: row.locationId,
        location: row.locationId,
        plan: row.plan,
        email: row.email || '',
        message: rowNumber != null
          ? `Row ${rowNumber} has a blank GymDesk member id and was not drafted.`
          : `Membership ${row.id} has a blank GymDesk member id and was not drafted.`,
      });
    }
    if (row.manualPayment) reasons.push('manual_payment');
    if (paymentMethodMissing(row)) reasons.push('no_card');
    if (row.profileLink === 'cross_merchant') reasons.push('cross_merchant');
    else if (row.profileLink === 'missing' || row.profileLink === 'needs_staff_confirm') reasons.push('no_linked_profile');
    if (reasons.length) blocked.push({ ...row, memberId: memberId || null, reasons });
    else ready.push({ ...row, memberId: memberId || null });
  }
  for (const ref of blankMemberRows) {
    if (blankMemberIdRows.some(existing => sameBlankMember(existing, ref))) continue;
    blankMemberIdRows.push(ref);
    blocked.push({
      id: ref.row != null ? `import-row-${ref.row}` : `blank-member-${blankMemberIdRows.length}`,
      memberId: null,
      locationId: ref.locationId,
      plan: ref.plan,
      email: ref.email,
      amountCents: 0,
      cadence: 'monthly',
      nextBillOn: null,
      manualPayment: false,
      hasCard: true,
      imported: true,
      row: ref.row,
      reasons: ['blank_member_id'],
    });
  }
  return {
    ready,
    blocked,
    blankMemberIds: blankMemberIdRows.length,
    blankMemberIdRows,
  };
}

export function previewBillingRun(input: {
  memberships: GateMembership[];
  from: string;
  through: string;
  cutover?: string;
  /** Blank GymDesk ids dropped at parse time. They still appear on this report. */
  blankMemberIdRows?: BlankMemberIdRef[];
}): {
  submitted: false;
  charged: false;
  drafts: BillingDraft[];
  blocked: BlockedMembership[];
  manual: BlockedMembership[];
  draftCount: number;
  draftCents: number;
  blankMemberIds: number;
  blankMemberIdRows: BlankMemberIdRef[];
} {
  const cutover = input.cutover || CUTOVER_ON;
  const { ready, blocked, blankMemberIds, blankMemberIdRows } = billingRunGates(
    input.memberships,
    input.blankMemberIdRows || [],
  );
  const drafts: BillingDraft[] = [];
  for (const row of ready) {
    if (row.cadence === 'prepaid_term') continue;
    if (row.status && SKIP_STATUS.has(row.status)) continue;
    const windowFrom = input.from < cutover ? cutover : input.from;
    let anchor = row.nextBillOn;
    const stale = !anchor || anchor < cutover;
    if (row.lastPaidOn || stale) {
      anchor = importedNextBillOn({
        cadence: row.cadence,
        lastPaidOn: row.lastPaidOn,
        nextPaymentOn: anchor,
        cutover,
      });
    }
    if (!anchor) continue;
    if (isGoNinjaAfterschool(row.locationId, row.plan)) {
      anchor = snapToWeekday(anchor, afterschoolWeekday(row.autopayMethod));
    }
    const dates = draftDates({
      anchor,
      cadence: row.cadence,
      from: windowFrom,
      through: input.through,
    }).filter(day => day >= cutover && day >= anchor!);
    const amountCents = netTuitionCents(row.amountCents, row.discountBps || 0);
    if (!(amountCents > 0)) continue;
    for (const on of dates) {
      drafts.push({
        id: row.id,
        memberId: row.memberId,
        locationId: row.locationId,
        plan: row.plan,
        on,
        amountCents,
        cadence: row.cadence,
      });
    }
  }
  return {
    submitted: false,
    charged: false,
    drafts,
    blocked,
    manual: blocked.filter(row => row.reasons.includes('manual_payment')),
    draftCount: drafts.length,
    draftCents: drafts.reduce((sum, row) => sum + row.amountCents, 0),
    blankMemberIds,
    blankMemberIdRows,
  };
}

export type ReconcileRow = {
  memberId?: string | null;
  email?: string | null;
  lastName?: string | null;
  plan?: string | null;
  locationId: string;
  amountCents: number;
  on?: string | null;
};

/**
 * Merchant account plus member id plus plan. Two plans for one member stay apart.
 * A row with no GymDesk id falls back to email, last name, plan, and amount.
 * DeForest stays on the DeForest account. Each Go Ninja school uses its own account.
 */
export function reconcileMatchKey(row: ReconcileRow): { school: string; key: string; idMissing: boolean } {
  let school = row.locationId;
  try {
    school = merchantAccountFor(row.locationId).merchantLocationId;
  } catch {
    school = row.locationId;
  }
  const plan = String(row.plan || '').trim().toLowerCase();
  const id = String(row.memberId || '').trim();
  if (/^\d{4,12}$/.test(id)) {
    return { school, key: `${school}|id|${id}|${plan}`, idMissing: false };
  }
  const email = String(row.email || '').trim().toLowerCase();
  const last = String(row.lastName || '').trim().toLowerCase();
  return {
    school,
    key: `${school}|alt|${email}|${last}|${plan}|${row.amountCents}`,
    idMissing: true,
  };
}

export type ReconcileSchool = {
  locationId: string;
  matched: { key: string; amountCents: number; idMissing: boolean }[];
  amountMismatch: { key: string; crmCents: number; gymdeskCents: number; idMissing: boolean }[];
  crmOnly: { key: string; amountCents: number; idMissing: boolean }[];
  gymdeskOnly: { key: string; amountCents: number; idMissing: boolean }[];
};

/**
 * Match CRM drafts to a GymDesk payment export one Authorize.net merchant at a time.
 * Waunakee, Verona, East Madison, DeForest, Go Ninja Waunakee, and Go Ninja Verona are separate accounts.
 * A member id alone is not the match: the plan stays in the key.
 */
export function reconcileSchools(input: { crm: ReconcileRow[]; gymdesk: ReconcileRow[] }): {
  submitted: false;
  schools: ReconcileSchool[];
} {
  const schools = new Set<string>();
  const crmBySchool = new Map<string, Map<string, { amountCents: number; idMissing: boolean }>>();
  const gymBySchool = new Map<string, Map<string, { amountCents: number; idMissing: boolean }>>();
  function put(bucket: Map<string, Map<string, { amountCents: number; idMissing: boolean }>>, row: ReconcileRow) {
    const match = reconcileMatchKey(row);
    schools.add(match.school);
    let group = bucket.get(match.school);
    if (!group) {
      group = new Map();
      bucket.set(match.school, group);
    }
    const current = group.get(match.key);
    group.set(match.key, {
      amountCents: (current?.amountCents || 0) + row.amountCents,
      idMissing: match.idMissing,
    });
  }
  for (const row of input.crm) put(crmBySchool, row);
  for (const row of input.gymdesk) put(gymBySchool, row);
  const report: ReconcileSchool[] = [...schools].sort().map(locationId => {
    const crm = crmBySchool.get(locationId) || new Map();
    const gym = gymBySchool.get(locationId) || new Map();
    const matched: ReconcileSchool['matched'] = [];
    const amountMismatch: ReconcileSchool['amountMismatch'] = [];
    const crmOnly: ReconcileSchool['crmOnly'] = [];
    const gymdeskOnly: ReconcileSchool['gymdeskOnly'] = [];
    const seen = new Set<string>();
    for (const [key, pay] of gym) {
      seen.add(key);
      const ours = crm.get(key);
      if (ours && ours.amountCents === pay.amountCents) {
        matched.push({ key, amountCents: pay.amountCents, idMissing: pay.idMissing });
      } else if (ours) {
        amountMismatch.push({
          key,
          crmCents: ours.amountCents,
          gymdeskCents: pay.amountCents,
          idMissing: pay.idMissing,
        });
      } else {
        gymdeskOnly.push({ key, amountCents: pay.amountCents, idMissing: pay.idMissing });
      }
    }
    for (const [key, ours] of crm) {
      if (!seen.has(key)) crmOnly.push({ key, amountCents: ours.amountCents, idMissing: ours.idMissing });
    }
    return { locationId, matched, amountMismatch, crmOnly, gymdeskOnly };
  });
  return { submitted: false, schools: report };
}

export function scheduleImportedMembership(input: {
  cadence: Cadence;
  lastPaidOn?: string | null;
  nextPaymentOn?: string | null;
  cutover?: string;
}): string | null {
  return importedNextBillOn(input);
}
