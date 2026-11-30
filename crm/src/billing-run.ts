/**
 * Cutover billing preview and the reconcile match.
 * Builds the drafts a window would create. Does not submit a charge.
 */
import {
  CUTOVER_ON,
  draftDates,
  nextBillOnAfterCutover,
  type Cadence,
} from './billing.ts';
import { netTuitionCents } from './shadow-billing.ts';

export type GateReason = 'no_card' | 'manual_payment' | 'blank_member_id';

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
  manualPayment: boolean;
  hasCard: boolean;
  /** GymDesk import. Blank member ids are blocked only on these rows. */
  imported: boolean;
  status?: string;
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

/** Block auto-draft. Manual rows are listed for staff. Nothing here is charged. */
export function billingRunGates(rows: GateMembership[]): {
  ready: GateMembership[];
  blocked: BlockedMembership[];
} {
  const ready: GateMembership[] = [];
  const blocked: BlockedMembership[] = [];
  for (const row of rows) {
    const reasons: GateReason[] = [];
    const memberId = (row.memberId || '').trim();
    if (row.imported && !memberId) reasons.push('blank_member_id');
    if (row.manualPayment) reasons.push('manual_payment');
    if (!row.hasCard) reasons.push('no_card');
    if (reasons.length) blocked.push({ ...row, memberId: memberId || null, reasons });
    else ready.push({ ...row, memberId: memberId || null });
  }
  return { ready, blocked };
}

export function previewBillingRun(input: {
  memberships: GateMembership[];
  from: string;
  through: string;
  cutover?: string;
}): {
  submitted: false;
  charged: false;
  drafts: BillingDraft[];
  blocked: BlockedMembership[];
  manual: BlockedMembership[];
  draftCount: number;
  draftCents: number;
} {
  const cutover = input.cutover || CUTOVER_ON;
  const { ready, blocked } = billingRunGates(input.memberships);
  const drafts: BillingDraft[] = [];
  for (const row of ready) {
    if (!row.nextBillOn || row.cadence === 'prepaid_term') continue;
    if (row.status && SKIP_STATUS.has(row.status)) continue;
    const dates = draftDates({
      anchor: row.nextBillOn,
      cadence: row.cadence,
      from: input.from < cutover ? cutover : input.from,
      through: input.through,
    }).filter(day => day >= cutover && day >= row.nextBillOn!);
    const amountCents = netTuitionCents(row.amountCents, row.discountBps || 0);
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

/** School plus member id plus plan, or a fallback when the GymDesk id is missing. */
export function reconcileMatchKey(row: ReconcileRow): { school: string; key: string; idMissing: boolean } {
  const school = row.locationId;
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
 * Match CRM drafts to a GymDesk payment export one school at a time.
 * DeForest and Go Ninja are not folded into Waunakee.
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
  anchor: string;
  lastPaidOn?: string | null;
  cutover?: string;
}): string | null {
  return nextBillOnAfterCutover(input);
}
