/**
 * 2027 rate precedence for one GymDesk recurring line.
 * Override, then the final Option C file, then the live Option C file, then GymDesk.
 * Amounts in the log are cents. Names are not stored here.
 */
import { readFileSync } from 'node:fs';
import { CUTOVER_ON, importedNextBillOn, parseBillingFrequency, type RecurringCadence } from './billing.ts';
import { parseMoneyCents, parseExportDate } from './gymdesk-export.ts';
import { parseTable } from './gymdesk.ts';
import { matchOverrideLine, type BillingOverride } from './billing-overrides.ts';
import { privateInputRefusal } from './private-path.ts';

export type LiveLine = {
  key: string;
  memberId: string;
  plan: string;
  amountCents: number;
  cadence: RecurringCadence;
  anchorDay: number | null;
  nextPaymentOn: string | null;
  lastPaidOn: string | null;
  subscriptionId: string;
  stopped: boolean;
  manual: boolean;
  /** card or bank from the billing export. Null when the line is manual or the export did not say. */
  autopayMethod?: 'card' | 'bank' | null;
  locationId: string;
};

export type RateFileRow = {
  memberId: string;
  lineNo: number | null;
  newRateCents: number | null;
  firstCharge: string | null;
  currentCents: number | null;
  subscriptionId: string;
  blankId: boolean;
};

export type RateSource = 'override' | 'option_c_final' | 'option_c_live' | 'gymdesk';

export type RateStatus =
  | 'rate_differs'
  | 'same_as_gymdesk'
  | 'override_applies'
  | 'no_2027_rate_in_files'
  | 'ambiguous_multi_line_rate_rows'
  | 'rate_row_without_active_live_line'
  | 'rate_row_blank_id';

export type AppliedLine = LiveLine & {
  rate2027Cents: number;
  rateSource: RateSource;
  rateEffectiveOn: string | null;
  nextBillOn: string | null;
  anchorOn: string | null;
  ignoreGymdeskNext: boolean;
  gymdeskNextOn: string | null;
  firstChargeConflict: boolean;
  zeroAmount: boolean;
  override: BillingOverride | null;
};

export type RateDiffRow = {
  school: string;
  gymdeskId: string;
  subscriptionId: string;
  gymdeskFrequency: string;
  gymdeskAmount: number;
  rate2027: number | null;
  delta: number | null;
  first2027Charge: string;
  derivedFirstDraft: string;
  overrideApplies: boolean;
  status: RateStatus;
  firstChargeConflict: boolean;
};

function headerIndex(header: string[], names: string[]): number {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

function col(row: string[], index: number): string {
  if (index < 0) return '';
  return (row[index] || '').trim();
}

function profileId(raw: string): { memberId: string; lineNo: number | null; blank: boolean } {
  const value = raw.trim();
  if (!value) return { memberId: '', lineNo: null, blank: true };
  const match = value.match(/^(\d{4,12})(?:\.(\d+))?$/);
  if (!match) return { memberId: '', lineNo: null, blank: true };
  return { memberId: match[1], lineNo: match[2] ? Number(match[2]) : null, blank: false };
}

export function parseRateCsv(text: string, kind: 'final' | 'live'): RateFileRow[] {
  const table = parseTable(text);
  if (!table.length) return [];
  const header = table[0].map(value => value.trim().toLowerCase());
  const idCol = headerIndex(header, kind === 'final'
    ? ['profile_id', 'gymdesk_id', 'gymdesk_member_id', 'member_id']
    : ['gymdesk_member_id', 'gymdesk_id', 'member_id', 'profile_id']);
  const rateCol = headerIndex(header, kind === 'final'
    ? ['new_rate', 'option_c_new_rate']
    : ['option_c_new_rate', 'new_rate']);
  const firstCol = headerIndex(header, kind === 'final'
    ? ['first_2027_charge', 'option_c_first_2027_charge']
    : ['option_c_first_2027_charge', 'first_2027_charge']);
  const currentCol = headerIndex(header, ['current', 'amount', 'gymdesk_amount']);
  const subCol = headerIndex(header, ['subscription_id']);
  return table.slice(1).map(row => {
    const parsed = profileId(col(row, idCol) || col(row, headerIndex(header, ['gymdesk_member_id', 'member_id'])));
    const directId = col(row, headerIndex(header, ['gymdesk_member_id', 'gymdesk_id', 'member_id']));
    const memberId = /^\d{4,12}$/.test(directId) ? directId : parsed.memberId;
    const cents = parseMoneyCents(col(row, rateCol));
    const current = parseMoneyCents(col(row, currentCol));
    return {
      memberId,
      lineNo: parsed.lineNo,
      newRateCents: cents,
      firstCharge: parseExportDate(col(row, firstCol)),
      currentCents: current,
      subscriptionId: col(row, subCol),
      blankId: !memberId,
    };
  });
}

export function readRateFile(filePath: string): { text: string; refusal: string | null } {
  const refusal = privateInputRefusal(filePath, false);
  if (refusal) return { text: '', refusal };
  try {
    return { text: readFileSync(filePath, 'utf8'), refusal: null };
  } catch {
    return { text: '', refusal: 'rate file could not be read' };
  }
}

function pickRate(line: LiveLine, finalRows: RateFileRow[], liveRows: RateFileRow[]): {
  cents: number | null;
  first: string | null;
  source: RateSource;
  disagree: boolean;
  ambiguous: boolean;
} {
  const finals = finalRows.filter(row => row.memberId === line.memberId && !row.blankId);
  const lives = liveRows.filter(row => row.memberId === line.memberId && !row.blankId);
  const choose = (rows: RateFileRow[]): RateFileRow | null | 'ambiguous' => {
    if (!rows.length) return null;
    if (rows.length === 1) return rows[0];
    const byCurrent = rows.filter(row => row.currentCents != null && row.currentCents === line.amountCents);
    if (byCurrent.length === 1) return byCurrent[0];
    const bySub = line.subscriptionId
      ? rows.filter(row => row.subscriptionId && row.subscriptionId === line.subscriptionId)
      : [];
    if (bySub.length === 1) return bySub[0];
    return 'ambiguous';
  };
  const finalHit = choose(finals);
  const liveHit = choose(lives);
  if (finalHit === 'ambiguous' || liveHit === 'ambiguous') {
    return { cents: null, first: null, source: 'gymdesk', disagree: false, ambiguous: true };
  }
  const disagree = !!(finalHit && liveHit && finalHit.newRateCents != null && liveHit.newRateCents != null
    && finalHit.newRateCents !== liveHit.newRateCents);
  if (finalHit && finalHit.newRateCents != null) {
    return { cents: finalHit.newRateCents, first: finalHit.firstCharge, source: 'option_c_final', disagree, ambiguous: false };
  }
  if (liveHit && liveHit.newRateCents != null) {
    return { cents: liveHit.newRateCents, first: liveHit.firstCharge, source: 'option_c_live', disagree, ambiguous: false };
  }
  return { cents: null, first: null, source: 'gymdesk', disagree, ambiguous: false };
}

export function applyRateOverlay(input: {
  school: string;
  lines: LiveLine[];
  overrides: BillingOverride[];
  finalRows: RateFileRow[];
  liveRows: RateFileRow[];
}): {
  applied: AppliedLine[];
  rateDiff: RateDiffRow[];
  failures: { reason: string }[];
  rateFilesDisagree: number;
  nameMismatches: number;
} {
  const failures: { reason: string }[] = [];
  const applied: AppliedLine[] = [];
  const rateDiff: RateDiffRow[] = [];
  let rateFilesDisagree = 0;
  const usedOverride = new Set<BillingOverride>();
  for (const line of input.lines) {
    if (line.stopped) continue;
    const overrideHit = input.overrides
      .map(override => ({ override, match: matchOverrideLine(override, input.lines) }))
      .find(item => item.match.line?.key === line.key);
    if (overrideHit?.match.failure) {
      failures.push({ reason: overrideHit.match.failure.reason });
      continue;
    }
    const override = overrideHit?.match.line ? overrideHit.override : null;
    if (override) usedOverride.add(override);
    const picked = pickRate(line, input.finalRows, input.liveRows);
    if (picked.disagree) rateFilesDisagree += 1;
    const source: RateSource = override ? 'override' : picked.source;
    const rate2027 = override ? override.amountCents : (picked.cents ?? line.amountCents);
    const anchorDay = override?.anchorDay ?? line.anchorDay;
    const gymdeskNext = override?.ignoreGymdeskNextDraft ? null : line.nextPaymentOn;
    let nextBill: string | null = null;
    let anchorOn: string | null = null;
    let firstChargeConflict = false;
    if (override) {
      nextBill = override.firstChargeOn;
      anchorOn = override.firstChargeOn;
    } else if (picked.first && picked.first >= CUTOVER_ON) {
      const derived = importedNextBillOn({
        cadence: line.cadence,
        lastPaidOn: line.lastPaidOn,
        nextPaymentOn: line.nextPaymentOn,
        anchorDay: anchorDay ?? undefined,
      });
      if (derived && picked.first < derived) firstChargeConflict = true;
      nextBill = picked.first;
      // A 2027 rate file's first charge must not draft before GymDesk's next payment.
      if (line.nextPaymentOn && line.nextPaymentOn >= CUTOVER_ON && nextBill < line.nextPaymentOn) {
        nextBill = line.nextPaymentOn;
        firstChargeConflict = true;
      }
    } else {
      if (picked.cents != null && !picked.first) firstChargeConflict = true;
      if (picked.first && picked.first < CUTOVER_ON) firstChargeConflict = true;
      nextBill = importedNextBillOn({
        cadence: line.cadence,
        lastPaidOn: line.lastPaidOn,
        nextPaymentOn: gymdeskNext,
        anchorDay: anchorDay ?? undefined,
      });
    }
    const cadence = override ? override.cadence : line.cadence;
    const status: RateStatus = override
      ? 'override_applies'
      : picked.ambiguous
        ? 'ambiguous_multi_line_rate_rows'
        : picked.cents == null
          ? 'no_2027_rate_in_files'
          : picked.cents === line.amountCents
            ? 'same_as_gymdesk'
            : 'rate_differs';
    applied.push({
      ...line,
      cadence,
      anchorDay,
      amountCents: line.amountCents,
      rate2027Cents: rate2027,
      rateSource: source,
      rateEffectiveOn: nextBill,
      nextBillOn: nextBill,
      anchorOn,
      ignoreGymdeskNext: !!override?.ignoreGymdeskNextDraft,
      gymdeskNextOn: line.nextPaymentOn,
      firstChargeConflict,
      zeroAmount: line.amountCents === 0,
      override,
    });
    rateDiff.push({
      school: input.school,
      gymdeskId: line.memberId,
      subscriptionId: line.subscriptionId,
      gymdeskFrequency: line.cadence,
      gymdeskAmount: line.amountCents,
      rate2027: picked.ambiguous ? null : rate2027,
      delta: picked.ambiguous || rate2027 == null ? null : rate2027 - line.amountCents,
      first2027Charge: override?.firstChargeOn || picked.first || '',
      derivedFirstDraft: nextBill || '',
      overrideApplies: !!override,
      status,
      firstChargeConflict,
    });
  }
  const activeIds = new Set(input.lines.filter(line => !line.stopped && line.memberId).map(line => line.memberId));
  const seenRateIds = new Set<string>();
  for (const row of [...input.finalRows, ...input.liveRows]) {
    if (row.blankId) {
      rateDiff.push(orphan(input.school, '', 'rate_row_blank_id'));
      continue;
    }
    if (seenRateIds.has(row.memberId)) continue;
    seenRateIds.add(row.memberId);
    if (!activeIds.has(row.memberId)) {
      rateDiff.push(orphan(input.school, row.memberId, 'rate_row_without_active_live_line'));
    }
  }
  if (usedOverride.size !== input.overrides.length && !failures.length) {
    const missed = input.overrides.filter(override => !usedOverride.has(override));
    if (missed.length) failures.push({ reason: 'override_ambiguous' });
  }
  return { applied, rateDiff, failures, rateFilesDisagree, nameMismatches: 0 };
}

function orphan(school: string, gymdeskId: string, status: RateStatus): RateDiffRow {
  return {
    school,
    gymdeskId,
    subscriptionId: '',
    gymdeskFrequency: '',
    gymdeskAmount: 0,
    rate2027: null,
    delta: null,
    first2027Charge: '',
    derivedFirstDraft: '',
    overrideApplies: false,
    status,
    firstChargeConflict: false,
  };
}

export function rateDiffCsv(rows: RateDiffRow[]): string {
  const header = [
    'school', 'gymdesk_id', 'subscription_id', 'gymdesk_frequency', 'gymdesk_amount',
    'rate_2027', 'delta', 'first_2027_charge', 'derived_first_draft', 'override_applies',
    'status', 'first_charge_conflict',
  ];
  const lines = rows.map(row => [
    row.school,
    row.gymdeskId,
    row.subscriptionId,
    row.gymdeskFrequency,
    (row.gymdeskAmount / 100).toFixed(2),
    row.rate2027 == null ? '' : (row.rate2027 / 100).toFixed(2),
    row.delta == null ? '' : (row.delta / 100).toFixed(2),
    row.first2027Charge,
    row.derivedFirstDraft,
    row.overrideApplies ? 'yes' : 'no',
    row.status,
    row.firstChargeConflict ? 'yes' : 'no',
  ].join(','));
  return [header.join(','), ...lines].join('\n') + '\n';
}

export function assertKnownFrequency(raw: string): RecurringCadence {
  return parseBillingFrequency(raw);
}
