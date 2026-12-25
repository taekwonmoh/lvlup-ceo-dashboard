/**
 * Dry-run and commit for one full GymDesk export folder.
 * Dry-run opens no database. Commit is only the test project, and only when
 * LOAD_CONFIRM matches the manifest hash.
 */
import { createHash } from 'node:crypto';
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import pg from 'pg';
import { CUTOVER_ON, merchantAccountFor } from './billing.ts';
import { parseBillingOverrides, readBillingOverrides, type BillingOverride } from './billing-overrides.ts';
import {
  adaptFullExport,
  canonicalSchool,
  expectCounts,
  SCHOOL_BY_FOLDER,
  type ExportFile,
} from './gymdesk-export-adapter.ts';
import {
  parseBalancesCsv,
  parseBookingsCsv,
  parseCheckinsCsv,
  parseEmergencyContactsCsv,
  parseLeadsCsv,
  parseMemberNotesCsv,
  parsePaymentHistoryCsv,
  parseProShopCsv,
  parseRankHistoryCsv,
  type RankHistoryRow,
} from './gymdesk-export.ts';
import { scrubDelimited, type PhoneInvalid } from './gymdesk-scrub.ts';
import {
  fillAutopayFromSavedProfiles,
  importAccountBalances,
  importAttendanceAndRankHistory,
  importBillingSchedules,
  importedCheckinRef,
  importStaging,
  importVisitors,
  fillMonthEndAnchors,
  supersedeImportedMemberships,
  parseStagingImport,
  redactRunSummary,
  unmappedRankLabels,
  type StagingMember,
} from './import-job.ts';
import { chicagoToday } from './dates.ts';
import { FILE_GOES_BACK_DAYS } from './gymdesk-loaded.ts';
import { summaryLines, type SummaryRow } from './gymdesk-load-summary.ts';
import {
  emptyRankLabelMap,
  parseRankLabelMap,
  safeRankLabel,
  saveRankLabelMap,
  saveRankUnmapped,
  type RankLabelMap,
} from './gymdesk-rank-map.ts';
import { importGymdeskArchive, planGymdeskArchive, type ArchiveDirectoryPerson, type ArchiveMember } from './mig-capture.ts';
import {
  applyHistoryRemovals,
  checkinFingerprint,
  exportedPayment,
  planSchoolRefresh,
  readHistorySnapshot,
  refreshCountLines,
  refreshCounts,
  type ExportedPayment,
  type HistoryIncoming,
} from './gymdesk-refresh.ts';
import { expandLinkedMemberIds, householdsAtSchool, importPaymentCrosswalk, parsePaymentCrosswalk } from './payment-link.ts';
import { insideGitWorkTree, privateInputRefusal } from './private-path.ts';
import { applyRateOverlay, parseRateCsv, readRateFile, rateDiffCsv, type LiveLine } from './rate-overlay.ts';
import { ALLOWED_DIRECT_HOST, loadConfirmRefusal, markerRefusal, targetRefusal } from './test-copy-guard.ts';

export const GYMDESK_LOAD_VERSION = '2026-12-10';

const SKIP_REASONS = new Set([
  'blank_person_id', 'person_not_in_export', 'status_not_history', 'dedup_same_class_same_day',
  'dedup_duplicate_invoice', 'rank_promotions_ids_only', 'no_target_in_scope', 'stopped_line',
  'member_not_live', 'blank_member_id', 'unknown_frequency', 'missing_frequency', 'missing_name',
  'missing_bill_date', 'no_billing_schedule',
  'missing_payment_method', 'unknown_payment_method', 'bad_discount', 'zero_amount_line',
  'override_ambiguous', 'card_like', 'unsafe_text', 'phone_invalid',
]);

export type FullExportOptions = {
  dir: string;
  manifestPath: string;
  tier: 'parked' | 'full';
  commit: boolean;
  expectHost: string;
  databaseUrl: string;
  school: string;
  overridesPath?: string;
  ratesFinalPath?: string;
  ratesLivePath?: string;
  crosswalkPath?: string;
  rejectPath?: string;
  expectCountsPath?: string;
  loadConfirm?: string;
  importDate?: string;
  /** The day somebody downloaded these files. Without it only the day of the load is known, and the files may be older. */
  exportedOn?: string;
  /** How many payment rows that could not be loaded somebody looked up in GymDesk. It has to be the number in the report. */
  paymentRowsChecked?: string;
  /** Nov 29 recurring plans, when the full-export folder does not include recurring.csv. */
  recurringPath?: string;
  /** Approved belt labels. The file stays outside git. */
  rankMapPath?: string;
  /** Upsert GymDesk history and reconcile rows the new export no longer has. */
  refresh?: boolean;
  /** Use GymDesk's own prices even where a rate file set one before. */
  plainPrices?: boolean;
};

type Skip = { entity: string; sourceFile: string; row: number; reason: string; gymdeskId: string };

function sha256(parts: { name: string; text: string }[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part.name);
    hash.update('\0');
    hash.update(part.text);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function folderMismatch(dir: string, school: string): boolean {
  const names = [basename(dir), basename(dirname(dir))];
  for (const name of names) {
    if (!SCHOOL_BY_FOLDER[name] && !SCHOOL_BY_FOLDER[name.toLowerCase()]) continue;
    if (canonicalSchool(name) !== school) return true;
  }
  return false;
}

type PhoneAudit = PhoneInvalid & { sourceFile: string };

function scrubCsv(name: string, raw: string, into: { cardLike: number; phoneInvalid: PhoneAudit[] }): string {
  if (!raw.trim()) return '';
  const scrubbed = scrubDelimited(raw);
  into.cardLike += scrubbed.cardLike;
  for (const row of scrubbed.phoneInvalid) into.phoneInvalid.push({ ...row, sourceFile: name });
  return scrubbed.text;
}

async function readDirFiles(dir: string): Promise<{ files: ExportFile[]; cardLike: number; phoneInvalid: PhoneAudit[] } | { error: string }> {
  if (insideGitWorkTree(dir)) return { error: 'input path is inside a git work tree' };
  let names: string[];
  try {
    names = (await readdir(dir)).filter(name => name.toLowerCase().endsWith('.csv')).sort();
  } catch {
    return { error: 'export folder could not be read' };
  }
  const files: ExportFile[] = [];
  const tally = { cardLike: 0, phoneInvalid: [] as PhoneAudit[] };
  for (const name of names) {
    const raw = await readFile(join(dir, name), 'utf8');
    files.push({ name, text: scrubCsv(name, raw, tally) });
  }
  return { files, cardLike: tally.cardLike, phoneInvalid: tally.phoneInvalid };
}

async function readRecurringFile(filePath: string, into: { cardLike: number; phoneInvalid: PhoneAudit[] }): Promise<{ text: string } | { error: string }> {
  const refusal = privateInputRefusal(filePath, false);
  if (refusal) return { error: refusal };
  let raw = '';
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return { error: 'recurring file could not be read' };
  }
  return { text: scrubCsv('recurring.csv', raw, into) };
}

function rosterById(members: StagingMember[]): Map<string, StagingMember> {
  const map = new Map<string, StagingMember>();
  for (const member of members) if (member.memberId && !map.has(member.memberId)) map.set(member.memberId, member);
  return map;
}

export async function executeFullExport(options: FullExportOptions): Promise<{ code: number; text: string }> {
  const school = canonicalSchool(options.school);
  if (!school) return { code: 1, text: 'school is required\n' };
  if (folderMismatch(options.dir, school)) return { code: 1, text: 'school does not match the export folder\n' };
  let merchant = '';
  try {
    merchant = merchantAccountFor(school).merchantLocationId;
  } catch {
    return { code: 1, text: 'school has no merchant route\n' };
  }
  const read = await readDirFiles(options.dir);
  if ('error' in read) return { code: 1, text: `${read.error}\n` };
  if (options.recurringPath) {
    const extra = await readRecurringFile(options.recurringPath, read);
    if ('error' in extra) return { code: 1, text: `${extra.error}\n` };
    const without = read.files.filter(file => file.name.toLowerCase() !== 'recurring.csv');
    without.push({ name: 'recurring.csv', text: extra.text });
    read.files = without;
  }
  if (read.cardLike > 0) return { code: 1, text: `cardLike: ${read.cardLike}\n` };

  const hashed: { name: string; text: string }[] = read.files.map(file => ({ name: file.name, text: file.text }));
  const importDate = options.importDate || chicagoToday();
  const exportedOn = options.exportedOn || '';
  if (exportedOn && (!/^\d{4}-\d{2}-\d{2}$/.test(exportedOn) || Number.isNaN(Date.parse(exportedOn)) || exportedOn > importDate)) {
    return { code: 1, text: 'exported-on is the day the files were downloaded, like 2027-01-05, and not a later day than today\n' };
  }
  const adapted = adaptFullExport(read.files, school, importDate);
  if ('error' in adapted) return { code: 1, text: `${adapted.error}\n` };

  let overrides: BillingOverride[] = [];
  let nameMismatches = 0;
  if (options.overridesPath) {
    const loaded = readBillingOverrides(options.overridesPath);
    if (loaded.refusal) return { code: 1, text: `${loaded.refusal}\n` };
    hashed.push({ name: 'overrides', text: loaded.text });
    const parsed = parseBillingOverrides(loaded.text, (rowSchool, id) => {
      const member = rosterPreview(adapted.rosterCsv).get(id);
      if (!member || canonicalSchool(rowSchool) !== school) return '';
      return `${member.firstName} ${member.lastName}`.trim();
    });
    if (parsed.failures.length) return { code: 1, text: `${parsed.failures[0].reason}\n` };
    nameMismatches = parsed.nameMismatches;
    overrides = parsed.rows.filter(row => canonicalSchool(row.school) === school);
  }

  let finalRows: ReturnType<typeof parseRateCsv> = [];
  let liveRows: ReturnType<typeof parseRateCsv> = [];
  let liveText = '';
  if (options.ratesFinalPath) {
    const loaded = readRateFile(options.ratesFinalPath);
    if (loaded.refusal) return { code: 1, text: `${loaded.refusal}\n` };
    hashed.push({ name: 'rates-final', text: loaded.text });
    finalRows = parseRateCsv(loaded.text, 'final');
  }
  if (options.ratesLivePath) {
    const loaded = readRateFile(options.ratesLivePath);
    if (loaded.refusal) return { code: 1, text: `${loaded.refusal}\n` };
    hashed.push({ name: 'rates-live', text: loaded.text });
    liveText = loaded.text;
    liveRows = parseRateCsv(loaded.text, 'live');
  }

  let crosswalkText = '';
  let crosswalkLinked = 0;
  if (options.crosswalkPath) {
    const refusal = privateInputRefusal(options.crosswalkPath, true);
    if (refusal) return { code: 1, text: `${refusal}\n` };
    try {
      crosswalkText = await readFile(options.crosswalkPath, 'utf8');
    } catch {
      return { code: 1, text: 'crosswalk file could not be read\n' };
    }
    hashed.push({ name: 'crosswalk', text: crosswalkText });
    try {
      crosswalkLinked = parsePaymentCrosswalk(crosswalkText).rows
        .filter(row => row.merchantLocationId === merchant).length;
    } catch {
      return { code: 1, text: 'crosswalk file could not be parsed\n' };
    }
  }
  if (options.rejectPath) {
    const refusal = privateInputRefusal(options.rejectPath, false);
    if (refusal) return { code: 1, text: `${refusal}\n` };
  }

  let rankLabelMap: RankLabelMap = emptyRankLabelMap();
  if (options.rankMapPath) {
    const refusal = privateInputRefusal(options.rankMapPath, true);
    if (refusal) return { code: 1, text: `${refusal}\n` };
    let raw = '';
    try {
      raw = await readFile(options.rankMapPath, 'utf8');
    } catch {
      return { code: 1, text: 'rank map could not be read\n' };
    }
    hashed.push({ name: 'rank-map', text: raw });
    const parsedMap = parseRankLabelMap(raw);
    if (parsedMap.failures.length) return { code: 1, text: `rank map row ${parsedMap.failures[0].row} ${parsedMap.failures[0].reason}\n` };
    rankLabelMap = parsedMap.map;
  }

  const roster = parseStagingImport(adapted.rosterCsv);
  const recurring = parseStagingImport(adapted.recurringCsv);
  const paymentsParsed = parsePaymentHistoryCsv(adapted.paymentsCsv);
  const payments = options.tier === 'full' ? paymentsParsed : { rows: [], rejected: [] };
  if (options.tier === 'full' && exportedOn && !payments.rows.length) {
    return { code: 1, text: 'exported-on says the payments are complete up to that day, and there is no payment in these files. Add the payments file, or leave exported-on out\n' };
  }
  // The first day billing can start is checked against this: see gymdesk-loaded.ts.
  const firstPaymentOn = payments.rows.filter(row => !['scheduled', 'upcoming', 'pending', 'overdue', 'canceled', 'cancelled'].includes(row.status))
    .reduce((first, row) => (!first || row.paidOn < first ? row.paidOn : first), '');
  const balancesParsed = parseBalancesCsv(adapted.balancesCsv);
  const balances = options.tier === 'full' ? balancesParsed : { rows: [], rejected: [] };
  const bookings = parseBookingsCsv(adapted.bookingsCsv);
  const checkins = parseCheckinsCsv(adapted.checkinsCsv);
  const leads = parseLeadsCsv(adapted.leadsCsv);
  const notes = parseMemberNotesCsv(adapted.notesCsv);
  const ranks = mergeRankRows(parseRankHistoryCsv(adapted.ranksCsv), parseRankHistoryCsv(adapted.rankHistoryCsv));
  stampSchool(paymentsParsed.rows, school);
  stampSchool(balancesParsed.rows, school);
  stampSchool(checkins.rows, school);
  stampSchool(ranks.rows, school);
  const emergency = parseEmergencyContactsCsv(adapted.emergencyCsv);
  const proshop = parseProShopCsv(adapted.proshopCsv);
  const rosterMap = rosterById(roster.members);
  const stopped = stoppedSubscriptions(liveText);
  const lastPaid = lastPaidByMember(payments.rows);

  const skips: Skip[] = read.phoneInvalid.map(row => ({
    entity: 'phone',
    sourceFile: row.sourceFile,
    row: row.row,
    reason: 'phone_invalid',
    gymdeskId: row.gymdeskId,
  }));
  const lines: LiveLine[] = [];
  let stoppedLines = 0;
  let blankMemberIds = 0;
  for (const rejected of recurring.rejected) {
    if (rejected.reason === 'blank_member_id') {
      blankMemberIds += 1;
      skips.push({ entity: 'billing', sourceFile: 'recurring.csv', row: rejected.row, reason: 'blank_member_id', gymdeskId: '' });
    } else if (SKIP_REASONS.has(rejected.reason)) {
      skips.push({ entity: 'billing', sourceFile: 'recurring.csv', row: rejected.row, reason: rejected.reason, gymdeskId: rejected.memberId || '' });
    }
  }
  for (const member of recurring.members) {
    const person = rosterMap.get(member.memberId);
    const live = !person || person.status === 'active' || person.status === 'hold';
    if (person && person.status !== 'active' && person.status !== 'hold') {
      skips.push({ entity: 'billing', sourceFile: 'recurring.csv', row: 0, reason: 'member_not_live', gymdeskId: member.memberId });
      continue;
    }
    if (!live) continue;
    if (stopped.has(member.memberId) || (member.subscriptionId && stopped.has(member.subscriptionId))) {
      stoppedLines += 1;
      skips.push({ entity: 'billing', sourceFile: 'recurring.csv', row: 0, reason: 'stopped_line', gymdeskId: member.memberId });
      continue;
    }
    if (!member.billingCadence) {
      skips.push({ entity: 'billing', sourceFile: 'recurring.csv', row: 0, reason: 'unknown_frequency', gymdeskId: member.memberId });
      continue;
    }
    lines.push({
      key: `${member.memberId}|${member.plan}|${member.amountCents}|${member.billingCadence}|${lines.length}`,
      memberId: member.memberId,
      plan: member.plan,
      amountCents: member.amountCents,
      cadence: member.billingCadence,
      anchorDay: member.anchorDay ?? null,
      nextPaymentOn: member.nextBillOn,
      lastPaidOn: lastPaid.get(member.memberId) || member.lastPaidOn,
      subscriptionId: member.subscriptionId || '',
      stopped: false,
      manual: member.manualPayment,
      autopayMethod: member.manualPayment ? null : member.autopayMethod,
      locationId: school,
    });
  }

  const overlay = applyRateOverlay({
    school,
    lines,
    overrides,
    finalRows,
    liveRows,
  });
  if (overlay.failures.length) return { code: 1, text: `${overlay.failures[0].reason}\n` };

  const lineIds = new Set(overlay.applied.map(line => line.memberId));
  const staged: StagingMember[] = [];
  let zeroAmount = 0;
  for (const line of overlay.applied) {
    const person = rosterMap.get(line.memberId);
    const base = person || recurring.members.find(member => member.memberId === line.memberId);
    if (!base) continue;
    if (line.zeroAmount || line.amountCents === 0) {
      zeroAmount += 1;
      skips.push({ entity: 'billing', sourceFile: 'recurring.csv', row: 0, reason: 'zero_amount_line', gymdeskId: line.memberId });
    }
    staged.push({
      ...base,
      locationId: school,
      plan: line.override?.plan || line.plan,
      amountCents: line.rate2027Cents,
      billingCadence: line.cadence,
      anchorDay: line.anchorDay,
      nextBillOn: line.gymdeskNextOn,
      lastPaidOn: line.lastPaidOn,
      explicitNextBillOn: line.nextBillOn,
      explicitAnchorOn: line.anchorOn,
      subscriptionId: line.subscriptionId || undefined,
      rate2027Cents: line.rate2027Cents,
      rateSource: line.rateSource,
      rateEffectiveOn: line.rateEffectiveOn,
      discountBps: 0,
      discountBlank: true,
      manualPayment: line.manual,
      autopayMethod: line.manual ? null : (line.autopayMethod ?? base.autopayMethod ?? null),
      paymentMethodOnFile: line.manual ? false : Boolean(line.autopayMethod || base.paymentMethodOnFile),
      zeroAmount: line.amountCents === 0 || line.rate2027Cents === 0,
      status: base.status === 'former' ? 'former' : base.status,
    });
  }
  let noRecurring = 0;
  let noRecurringLabeled = 0;
  for (const member of roster.members) {
    if (lineIds.has(member.memberId)) continue;
    staged.push({ ...member, locationId: member.locationId || school, billingCadence: null, amountCents: member.billingCadence ? member.amountCents : 0 });
    if (member.status === 'active' || member.status === 'hold') {
      noRecurring += 1;
      if (adapted.labeledMembershipIds.includes(member.memberId)) noRecurringLabeled += 1;
    }
  }
  const rejectedRecurring = new Map(recurring.rejected.filter(row => row.memberId).map(row => [row.memberId, row]));
  const linedIds = new Set(overlay.applied.map(line => line.memberId));
  for (const member of staged) {
    if (member.status !== 'active' && member.status !== 'hold') continue;
    if (member.billingCadence && linedIds.has(member.memberId)) continue;
    const rejected = rejectedRecurring.get(member.memberId);
    const hadRecurring = recurring.members.some(row => row.memberId === member.memberId);
    if (!rejected && !hadRecurring) continue;
    if (linedIds.has(member.memberId)) continue;
    skips.push({
      entity: 'billing',
      sourceFile: 'recurring.csv',
      row: rejected?.row || 0,
      reason: 'no_billing_schedule',
      gymdeskId: member.memberId,
    });
  }

  const people: ArchiveDirectoryPerson[] = [
    ...roster.members.map(member => ({
      id: member.memberId,
      locationId: school,
      kind: 'member' as const,
      former: member.status !== 'active' && member.status !== 'hold',
    })),
    ...roster.visitors.map(visitor => ({ id: visitor.memberId, locationId: school, kind: 'visitor' as const })),
    ...leads.rows.map(lead => ({ id: lead.leadId, locationId: school, kind: 'lead' as const })),
  ];
  const archiveMembers: ArchiveMember[] = roster.members.map(member => ({
    memberId: member.memberId,
    locationId: school,
    status: member.status,
    firstName: member.firstName,
    lastName: member.lastName,
    email: member.email,
    plan: '',
    joined: member.joined,
  }));
  const archive = planGymdeskArchive({
    members: archiveMembers,
    payments: payments.rows.map(row => ({ ...row, locationId: row.locationId || school })),
    bookings: bookings.rows.map(row => ({ ...row, locationId: row.locationId || school })),
    leads: leads.rows,
    notes: notes.rows,
    proShop: proshop.rows,
    checkins: checkins.rows.map(row => ({ ...row, locationId: row.locationId || school })),
    ranks: ranks.rows,
    people,
  });
  for (const skip of archive.skipped) {
    const reason = SKIP_REASONS.has(skip.reason) ? skip.reason : 'person_not_in_export';
    const gymdeskId = skip.entity === 'payments' ? payments.rows.find(row => row.ref === skip.ref)?.memberId || '' : '';
    skips.push({ entity: skip.entity, sourceFile: '', row: 0, reason, gymdeskId });
  }
  // Rows of the payment file that are not in the CRM after this load. The same payment listed twice is not one.
  const paymentsSkipped = paymentsParsed.rejected.length + archive.skipped.filter(skip => skip.entity === 'payments' && skip.reason !== 'dedup_duplicate_invoice').length;
  if (options.paymentRowsChecked && options.paymentRowsChecked !== String(paymentsSkipped)) {
    return { code: 1, text: `payment-rows-checked is the number of payment rows somebody looked up. This export has ${paymentsSkipped} that cannot be loaded\n` };
  }
  if (adapted.rankPromotionIds) {
    skips.push({
      entity: 'ranks',
      sourceFile: 'rank-promotions',
      row: 0,
      reason: 'rank_promotions_ids_only',
      gymdeskId: '',
    });
  }
  if (adapted.noTargetRows) {
    skips.push({ entity: 'files', sourceFile: '', row: 0, reason: 'no_target_in_scope', gymdeskId: '' });
  }

  const crosswalkIds = expandLinkedMemberIds(
    crosswalkIdsForMerchant(crosswalkText, merchant),
    householdsAtSchool(roster.members, school),
  );
  let held = 0;
  let eligible = 0;
  for (const line of overlay.applied) {
    if (line.amountCents === 0 || line.manual) continue;
    if (crosswalkIds.has(line.memberId)) eligible += 1;
    else held += 1;
  }

  const reasonCounts: Record<string, number> = {};
  for (const skip of skips) {
    if (!SKIP_REASONS.has(skip.reason)) return { code: 1, text: `unknown skip reason\n` };
    reasonCounts[skip.reason] = (reasonCounts[skip.reason] || 0) + 1;
  }
  const counts: Record<string, number> = {
    cardLike: 0,
    members: new Set(staged.filter(member => member.status === 'active' || member.status === 'hold').map(member => member.memberId)).size,
    former: new Set(staged.filter(member => member.status !== 'active' && member.status !== 'hold').map(member => member.memberId)).size,
    visitors: roster.visitors.length,
    leads: leads.rows.length,
    payments: archive.payments.length,
    bookings: archive.bookings.length,
    checkins: archive.formerCheckins.length + archive.otherCheckins.length + checkins.rows.filter(row => {
      const hit = people.find(person => person.kind === 'member' && !person.former && person.id === row.memberId);
      return !!hit;
    }).length,
    billingLines: lines.length + blankMemberIds + stoppedLines,
    billingLoaded: overlay.applied.length,
    billingRejected: blankMemberIds,
    stoppedLines,
    zeroAmountLines: zeroAmount,
    noRecurring,
    noRecurringLabeled,
    manualLines: overlay.applied.filter(line => line.manual).length,
    heldNoLinkedProfile: held,
    eligibleToCharge: crosswalkText ? eligible : 0,
    crosswalkRows: crosswalkLinked,
    overrideRows: overrides.length,
    overrideNameMismatches: nameMismatches,
    rateFilesDisagree: overlay.rateFilesDisagree,
    firstChargeConflicts: overlay.rateDiff.filter(row => row.firstChargeConflict).length,
    rateDiffRows: overlay.rateDiff.length,
    ataNonBlank: adapted.ataNonBlank,
    rankPromotionIds: adapted.rankPromotionIds,
    noTargetRows: adapted.noTargetRows,
    emptyFiles: adapted.emptyFiles,
    emergencyContacts: emergency.rows.length,
    balances: options.tier === 'full' ? balances.rows.length : 0,
    balancesParsed: balancesParsed.rows.length,
    paymentsParsed: paymentsParsed.rows.length,
    paymentsSkipped,
    ranks: ranks.rows.length,
    rankUnmapped: 0,
    rankMapRows: rankLabelMap.rows.length,
    scheduleGaps: skips.filter(row => row.reason === 'no_billing_schedule').length,
    siblingFamilies: siblingFamilyCount(overlay.applied, rosterMap),
    frozenOpen: staged.filter(member => member.frozenOpen).length,
    skipped: skips.length,
  };
  for (const [reason, count] of Object.entries(reasonCounts)) counts[`skip_${reason}`] = count;
  for (const status of ['rate_differs', 'same_as_gymdesk', 'override_applies', 'no_2027_rate_in_files', 'ambiguous_multi_line_rate_rows', 'rate_row_without_active_live_line', 'rate_row_blank_id']) {
    counts[`rate_${status}`] = overlay.rateDiff.filter(row => row.status === status).length;
  }

  const unmapped = unmappedRankLabels(ranks.rows, rankLabelMap).map(row => ({
    school: row.school === 'unknown' ? school : row.school,
    program: row.program,
    label: safeRankLabel(row.label),
    count: row.count,
  })).filter(row => row.label);
  counts.rankUnmapped = unmapped.reduce((sum, row) => sum + row.count, 0);
  const schoolSummary = fullSchoolSummary({
    school,
    parked: options.tier !== 'full',
    paymentsRead: paymentsParsed.rows.length + paymentsParsed.rejected.length,
    paymentsImport: archive.payments.length,
    paymentReasons: reasonBag(archive.skipped.filter(row => row.entity === 'payments').map(row => row.reason), paymentsParsed.rejected.map(row => row.reason)),
    balancesRead: balancesParsed.rows.length + balancesParsed.rejected.length,
    balancesImport: options.tier === 'full' ? balances.rows.length : 0,
    balanceReasons: reasonBag([], balancesParsed.rejected.map(row => row.reason)),
    attendanceRead: checkins.rows.length + checkins.rejected.length,
    attendanceImport: counts.checkins,
    attendanceReasons: reasonBag(archive.skipped.filter(row => row.entity === 'checkins').map(row => row.reason), checkins.rejected.map(row => row.reason)),
    ranksRead: ranks.rows.length + ranks.rejected.length,
    ranksImport: ranks.rows.filter(row => rosterMap.has(row.memberId)).length,
    rankReasons: reasonBag(
      ranks.rows.filter(row => !rosterMap.has(row.memberId)).map(() => 'member_not_in_export'),
      ranks.rejected.map(row => row.reason),
    ),
  });

  const digest = sha256(hashed);
  let expectFailure = '';
  if (options.expectCountsPath) {
    if (insideGitWorkTree(options.expectCountsPath)) return { code: 1, text: 'input path is inside a git work tree\n' };
    try {
      const expected = expectCounts(await readFile(options.expectCountsPath, 'utf8'));
      for (const [name, rows] of Object.entries(expected)) {
        if (name.startsWith('rank-promotions')) continue;
        if (adapted.sourceRows[name] !== rows) expectFailure = 'expect_counts';
      }
    } catch {
      expectFailure = 'expect_counts';
    }
  }
  const nextBillBad = overlay.applied.some(line => !line.nextBillOn || line.nextBillOn < CUTOVER_ON);
  const acceptanceFailed = !!expectFailure || nextBillBad || (crosswalkText === '' && eligible !== 0);
  const manifest = {
    dryRun: !options.commit,
    tier: options.tier,
    layout: 'full-export',
    school,
    toolVersion: GYMDESK_LOAD_VERSION,
    targetHostExpected: ALLOWED_DIRECT_HOST,
    sha256: digest,
    counts,
    schoolSummary,
    rankUnmapped: unmapped,
    acceptance: acceptanceFailed ? 'fail' : 'pass',
  };
  const manifestText = JSON.stringify(manifest, null, 2) + '\n';
  if (privateLeak(manifestText)) return { code: 1, text: 'manifest failed the privacy check\n' };
  try {
    await writeFile(options.manifestPath, manifestText, 'utf8');
  } catch {
    return { code: 1, text: 'manifest could not be written\n' };
  }
  if (options.rejectPath) {
    const body = rejectCsv(school, [...skips, ...paymentsParsed.rejected.map(row => ({ entity: 'payments', sourceFile: 'payments', row: row.row, reason: row.reason, gymdeskId: '' }))]) + rateDiffCsv(overlay.rateDiff);
    await writeFile(options.rejectPath, body, { encoding: 'utf8', mode: 0o600 });
    await chmod(options.rejectPath, 0o600);
  }
  if (acceptanceFailed) return { code: 1, text: report(manifest, counts, summaryLines(schoolSummary)) };

  const loadNotes: string[] = [];
  if (options.tier === 'full' && paymentsSkipped && !options.paymentRowsChecked) {
    loadNotes.push(`paymentsSkipped ${paymentsSkipped}: tuition cannot start here from this load. Look each row up in GymDesk (--reject-file lists them), fix the file or enter what is missing, and load again with --payment-rows-checked ${paymentsSkipped}`);
  }
  const historyIncoming = fullHistoryIncoming(school, archive, checkins.rows, people);
  if (options.refresh && !options.commit) {
    if (!options.databaseUrl) {
      loadNotes.push('refresh: database not read');
    } else {
      const refusal = targetRefusal(options.databaseUrl, options.expectHost);
      if (refusal) return { code: 1, text: `refused: ${refusal}\n` };
      const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 1 });
      try {
        const client = await pool.connect();
        try {
          await client.query('begin');
          await client.query('set transaction read only');
          const plan = planSchoolRefresh(await readHistorySnapshot(client, school), historyIncoming);
          Object.assign(counts, refreshCounts(plan));
          loadNotes.push(...refreshCountLines(plan));
          await client.query('rollback');
        } finally {
          client.release();
        }
      } catch {
        return { code: 1, text: 'refresh read failed\n' };
      } finally {
        await pool.end();
      }
    }
  }

  if (options.commit) {
    const refusal = targetRefusal(options.databaseUrl, options.expectHost);
    if (refusal) return { code: 1, text: `refused: ${refusal}\n` };
    const confirm = loadConfirmRefusal(digest, options.loadConfirm || '');
    if (confirm) return { code: 1, text: `refused: ${confirm}\n` };
    const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 1 });
    try {
      const marker = await pool.query(`select kind from crm_private.environment_marker`);
      const markerError = markerRefusal(marker.rows.map(row => String(row.kind || '')));
      if (markerError) return { code: 1, text: `refused: ${markerError}\n` };
      // Routed account id (goninja_waunakee / goninja_verona), the merchant_accounts key.
      const account = await pool.query(`select 1 from merchant_accounts where location_id = $1`, [merchant]);
      if (!account.rowCount) return { code: 1, text: 'refused: merchant account missing\n' };
      const client = await pool.connect();
      try {
        await client.query('begin');
        const refreshPlan = options.refresh
          ? planSchoolRefresh(await readHistorySnapshot(client, school), historyIncoming)
          : null;
        const liveMembers = staged.filter(member => member.status === 'active' || member.status === 'hold');
        const billedBefore = await activeLines(client, school);
        const stagedLoad = await importStaging(client, { members: liveMembers, profiles: [], holds: [], waivers: [], rejected: roster.rejected });
        const unreadMemberIds = [
          ...(roster.rejected || []).map(row => row.memberId || ''),
          ...skips.filter(row => row.entity === 'billing' && !['member_not_live', 'stopped_line', 'zero_amount_line'].includes(row.reason)).map(row => row.gymdeskId),
        ];
        await supersedeImportedMemberships(client, stagedLoad.keptByLocation, unreadMemberIds.filter(Boolean));
        await importVisitors(client, roster.visitors.map(visitor => ({ ...visitor, locationId: school })));
        if (options.tier === 'full') {
          const scheduleLoad = await importBillingSchedules(client, {
            schedules: overlay.applied.map(line => ({
              memberId: line.memberId,
              planName: line.override?.plan || line.plan,
              amountCents: line.amountCents,
              frequency: line.cadence,
              nextBillOn: line.gymdeskNextOn,
              paymentMethodType: line.manual ? 'manual' : (line.autopayMethod || ''),
              status: 'active',
              discountBps: 0,
              locationId: school,
              locationName: adapted.locationName,
              subscriptionId: line.subscriptionId,
              anchorDay: line.anchorDay,
              rate2027Cents: line.rate2027Cents,
              rateSource: line.rateSource,
              rateEffectiveOn: line.rateEffectiveOn,
              ignoreGymdeskNext: line.ignoreGymdeskNext,
            })),
            matchLine: true,
            completeFor: [school],
            unreadMemberIds,
            plainPricesOk: options.plainPrices,
          });
          for (const row of scheduleLoad.outcomes) {
            // Listed below, with the other canceled students.
            if (row.outcome !== 'skipped' || row.reason === 'canceled_here') continue;
            loadNotes.push(`scheduleSkip ${row.memberId} ${row.reason || 'skipped'}`);
          }
          counts.scheduleSkipped = scheduleLoad.skipped;
          counts.plansToPick = scheduleLoad.plansToPick.length;
          // The CRM bills them, and neither plan is charged until somebody answers under Billing, Billing run.
          for (const id of scheduleLoad.plansToPick) loadNotes.push(`pickPlan ${id}`);
        }
        // Canceled in the CRM and still active in GymDesk. They stay canceled. Stop them in GymDesk, or reactivate them in the CRM.
        counts.canceledHere = stagedLoad.canceledHere.length;
        for (const id of stagedLoad.canceledHere) loadNotes.push(`canceledHere ${id}`);
        // GymDesk no longer lists these plans, so they are not billed any more.
        const billedNow = await activeLines(client, school);
        const dropped = [...new Set([...billedBefore].filter(([line]) => !billedNow.has(line)).map(([, id]) => id))].sort();
        counts.plansDropped = dropped.length;
        for (const id of dropped) loadNotes.push(`planDropped ${id}`);
        const liveCheckins = checkins.rows.filter(row => people.some(person => person.kind === 'member' && !person.former && person.id === row.memberId));
        if (options.tier === 'full' && balances.rows.length) {
          await importAccountBalances(client, {
            balances: balances.rows.map(row => ({ ...row, locationId: row.locationId || school })),
            parserRejected: balances.rejected,
            keepUnmatched: true,
          });
        }
        if (liveCheckins.length || ranks.rows.length) {
          await importAttendanceAndRankHistory(client, {
            checkins: liveCheckins,
            rankHistory: ranks.rows,
            rankLabelMap,
            refresh: options.refresh,
          });
        }
        await importGymdeskArchive(client, {
          members: archiveMembers,
          payments: payments.rows,
          bookings: bookings.rows,
          leads: leads.rows,
          notes: notes.rows,
          proShop: proshop.rows,
          checkins: checkins.rows,
          ranks: ranks.rows,
          people,
        }, { refresh: options.refresh });
        await fillMonthEndAnchors(client, school);
        if (refreshPlan) {
          await applyHistoryRemovals(client, school, refreshPlan);
          Object.assign(counts, refreshCounts(refreshPlan));
          loadNotes.push(...refreshCountLines(refreshPlan));
        }
        if (crosswalkText) {
          await importPaymentCrosswalk(client, crosswalkText, {
            merchantLocationId: merchant,
            households: householdsAtSchool(roster.members, school),
          });
        }
        await fillAutopayFromSavedProfiles(client, school);
        if (rankLabelMap.rows.length) await saveRankLabelMap(client, rankLabelMap.rows);
        if (unmapped.length) await saveRankUnmapped(client, unmapped);
        for (const override of overrides) {
          await client.query(
            `insert into imported_billing_overrides
               (location_id, gymdesk_member_id, plan_name, amount_cents, billing_cadence,
                first_charge_on, ignore_gymdesk_next_draft, source, recorded_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             on conflict (location_id, gymdesk_member_id, plan_name) do update set
               amount_cents = excluded.amount_cents,
               billing_cadence = excluded.billing_cadence,
               first_charge_on = excluded.first_charge_on,
               ignore_gymdesk_next_draft = excluded.ignore_gymdesk_next_draft,
               source = excluded.source,
               recorded_at = excluded.recorded_at
             where imported_billing_overrides.amount_cents is distinct from excluded.amount_cents
                or imported_billing_overrides.billing_cadence is distinct from excluded.billing_cadence
                or imported_billing_overrides.first_charge_on is distinct from excluded.first_charge_on
                or imported_billing_overrides.ignore_gymdesk_next_draft is distinct from excluded.ignore_gymdesk_next_draft`,
            [
              school,
              override.gymdeskId,
              override.plan,
              override.amountCents,
              override.cadence,
              override.firstChargeOn,
              override.ignoreGymdeskNextDraft,
              override.source,
              override.recordedAt,
            ],
          );
        }
        await client.query(
          `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-full-export', 'ok', $1::jsonb, now())`,
          [JSON.stringify(redactRunSummary(options.tier === 'full' ? { ...counts, school, asOf: importDate, ...(exportedOn ? { exportedOn } : {}), ...(firstPaymentOn ? { firstPaymentOn } : {}), ...(options.paymentRowsChecked ? { paymentRowsChecked: paymentsSkipped } : {}) } : counts))],
        );
        await client.query('commit');
        if (options.tier === 'full' && !exportedOn) loadNotes.push('exportedOn missing: pass --exported-on near the first billing day, or a school with few payments cannot start');
        if (options.tier === 'full') loadNotes.push(firstPaymentOn ? `paymentsFrom ${firstPaymentOn}: tuition can start here from ${FILE_GOES_BACK_DAYS} days after that` : 'paymentsFrom none: this load does not show that GymDesk payments are here');
      } catch (err) {
        try {
          await client.query('rollback');
        } catch {
          // Report the commit error. A failed rollback does not replace it.
        }
        return { code: 1, text: loadFailureText(err) };
      } finally {
        client.release();
      }
    } catch (err) {
      return { code: 1, text: loadFailureText(err) };
    } finally {
      await pool.end();
    }
  }

  return { code: 0, text: report({ ...manifest, dryRun: !options.commit }, counts, [...summaryLines(schoolSummary), ...loadNotes]) };
}

/** The billing lines of this school that would be charged, with the GymDesk member of each. */
async function activeLines(client: pg.PoolClient, school: string): Promise<Map<string, string>> {
  const rows = (await client.query(
    `select id::text as id, gymdesk_member_id from imported_billing_schedules where location_id = $1 and source = 'gymdesk' and schedule_status = 'active'`, [school],
  )).rows;
  return new Map(rows.map(row => [String(row.id), String(row.gymdesk_member_id)]));
}

function fullHistoryIncoming(
  school: string,
  archive: {
    payments: ExportedPayment[];
    bookings: { locationId: string; ref: string; status: string }[];
    leads: { locationId: string; leadId: string; status: string }[];
    proShop: { locationId: string; ref: string; status: string }[];
    formerCheckins: { locationId: string; ref: string; checkinOn: string; className: string }[];
    otherCheckins?: { locationId: string; ref: string; checkinOn: string; className: string }[];
  },
  rows: { memberId: string; locationId: string; date: string; className: string; program: string; checkinTime?: string }[],
  people: { id: string; kind: string; former?: boolean }[],
): HistoryIncoming {
  const liveIds = new Set(people.filter(person => person.kind === 'member' && !person.former).map(person => person.id));
  const incoming: HistoryIncoming = {
    payments: [],
    bookings: [],
    checkins: [],
    formerCheckins: [],
    leads: [],
    proShop: [],
  };
  for (const row of archive.payments) if (row.locationId === school) incoming.payments.push({ key: row.ref, status: row.status, payment: exportedPayment(row) });
  for (const row of archive.bookings) if (row.locationId === school) incoming.bookings.push({ key: row.ref, status: row.status });
  for (const row of archive.leads) if (row.locationId === school) incoming.leads.push({ key: row.leadId, status: row.status });
  for (const row of archive.proShop) if (row.locationId === school) incoming.proShop.push({ key: row.ref, status: row.status });
  for (const row of archive.formerCheckins) {
    if (row.locationId === school) incoming.formerCheckins.push({ key: row.ref, status: checkinFingerprint(row.checkinOn, row.className) });
  }
  for (const row of archive.otherCheckins || []) {
    if (row.locationId === school) incoming.checkins.push({ key: row.ref, status: checkinFingerprint(row.checkinOn, row.className) });
  }
  for (const row of rows) {
    if (!liveIds.has(row.memberId)) continue;
    const locationId = row.locationId || school;
    incoming.checkins.push({
      key: importedCheckinRef({ ...row, locationId }),
      status: checkinFingerprint(row.date, row.className),
    });
  }
  return incoming;
}

function sqlIdent(value: unknown): string {
  const text = String(value || '');
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? text : '';
}

/**
 * The commit error the operator can act on: message, SQLSTATE, table, and
 * constraint. Connection strings, addresses, phone numbers, and long digit
 * runs are removed. Row detail and the stack are not included.
 */
export function loadFailureText(err: unknown): string {
  const record = err && typeof err === 'object' ? err as Record<string, unknown> : {};
  const raw = err instanceof Error ? err.message : '';
  let message = String(raw || '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted]')
    .replace(/(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)[\s.-]?|\d{3}[\s.-])\d{3}[\s.-]\d{4}/g, '[redacted]')
    .replace(/\d{7,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!message || message === '[redacted]') message = 'database error';
  const code = typeof record.code === 'string' && /^[0-9A-Z]{5}$/.test(record.code) ? record.code : '';
  const where = [code, sqlIdent(record.table), sqlIdent(record.constraint)].filter(Boolean).join(' ');
  const line = where ? `load failed: ${message} (${where})` : `load failed: ${message}`;
  return `${line.slice(0, 500)}\n`;
}

function report(manifest: { dryRun: boolean; tier: string; sha256: string; school: string; acceptance: string }, counts: Record<string, number>, extra: string[] = []): string {
  const lines = [
    `dryRun: ${manifest.dryRun}`,
    `tier: ${manifest.tier}`,
    `layout: full-export`,
    `school: ${manifest.school}`,
    `sha256: ${manifest.sha256}`,
    `acceptance: ${manifest.acceptance}`,
    ...Object.keys(counts).sort().map(key => `${key}: ${counts[key]}`),
    ...extra,
  ];
  return lines.join('\n') + '\n';
}

function stampSchool<T extends { locationId?: string }>(rows: T[], school: string) {
  for (const row of rows) if (!row.locationId) row.locationId = school;
}

function mergeRankRows(
  fromMembers: { rows: RankHistoryRow[]; rejected: { row: number; reason: string; message: string }[] },
  fromFile: { rows: RankHistoryRow[]; rejected: { row: number; reason: string; message: string }[] },
): { rows: RankHistoryRow[]; rejected: { row: number; reason: string; message: string }[] } {
  const seen = new Set<string>();
  const rows: RankHistoryRow[] = [];
  for (const row of [...fromMembers.rows, ...fromFile.rows]) {
    const key = `${row.memberId}|${row.rank}|${row.awardedOn || ''}|${row.program}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return { rows, rejected: [...fromMembers.rejected, ...fromFile.rejected] };
}

function reasonBag(skips: string[], rejected: string[]): Record<string, number> {
  const reasons: Record<string, number> = {};
  for (const reason of [...skips, ...rejected]) {
    if (!reason) continue;
    reasons[reason] = (reasons[reason] || 0) + 1;
  }
  return reasons;
}

function fullSchoolSummary(input: {
  school: string;
  parked: boolean;
  paymentsRead: number;
  paymentsImport: number;
  paymentReasons: Record<string, number>;
  balancesRead: number;
  balancesImport: number;
  balanceReasons: Record<string, number>;
  attendanceRead: number;
  attendanceImport: number;
  attendanceReasons: Record<string, number>;
  ranksRead: number;
  ranksImport: number;
  rankReasons: Record<string, number>;
}): SummaryRow[] {
  const paymentReasons = { ...input.paymentReasons };
  const balanceReasons = { ...input.balanceReasons };
  let paymentsImport = input.paymentsImport;
  let balancesImport = input.balancesImport;
  if (input.parked) {
    paymentsImport = 0;
    balancesImport = 0;
    if (input.paymentsRead) paymentReasons.parked_tier = input.paymentsRead;
    if (input.balancesRead) balanceReasons.parked_tier = input.balancesRead;
  }
  const row = (entity: SummaryRow['entity'], read: number, imported: number, reasons: Record<string, number>): SummaryRow => ({
    school: input.school,
    entity,
    read,
    import: imported,
    skip: Math.max(0, read - imported),
    reasons,
  });
  return [
    row('payments', input.paymentsRead, paymentsImport, paymentReasons),
    row('balances', input.balancesRead, balancesImport, balanceReasons),
    row('attendance', input.attendanceRead, Math.min(input.attendanceRead, input.attendanceImport), input.attendanceReasons),
    row('ranks', input.ranksRead, Math.min(input.ranksRead, input.ranksImport), input.rankReasons),
  ];
}

function rosterPreview(csv: string): Map<string, { firstName: string; lastName: string }> {
  const parsed = parseStagingImport(csv);
  const map = new Map<string, { firstName: string; lastName: string }>();
  for (const member of parsed.members) map.set(member.memberId, member);
  return map;
}

function lastPaidByMember(rows: { memberId: string; status: string; kind: string; amountCents: number; scheduledOn?: string | null; paidOn: string; countsAsHistory?: boolean }[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.countsAsHistory === false) continue;
    if (row.status !== 'paid' && row.status !== 'approved') continue;
    if (row.kind !== 'recurring') continue;
    if (!(row.amountCents > 0)) continue;
    const on = row.scheduledOn || row.paidOn;
    const prev = map.get(row.memberId);
    if (!prev || on > prev) map.set(row.memberId, on);
  }
  return map;
}

function stoppedSubscriptions(text: string): Set<string> {
  const stopped = new Set<string>();
  if (!text.trim()) return stopped;
  const table = text.split(/\r?\n/);
  if (!table.length) return stopped;
  const header = table[0].split(',').map(cell => cell.trim().toLowerCase());
  const status = header.indexOf('recurring_status');
  const id = header.indexOf('gymdesk_member_id');
  const sub = header.indexOf('subscription_id');
  if (status < 0) return stopped;
  for (const line of table.slice(1)) {
    const cells = line.split(',');
    if ((cells[status] || '').trim().toLowerCase() !== 'stopped') continue;
    if (id >= 0 && cells[id]) stopped.add(cells[id].trim());
    if (sub >= 0 && cells[sub]) stopped.add(cells[sub].trim());
  }
  return stopped;
}

function crosswalkIdsForMerchant(text: string, merchant: string): Set<string> {
  const ids = new Set<string>();
  if (!text.trim()) return ids;
  try {
    for (const row of parsePaymentCrosswalk(text).rows) {
      if (row.merchantLocationId === merchant) ids.add(row.gymdeskMemberId);
    }
  } catch {
    return ids;
  }
  return ids;
}

function siblingFamilyCount(lines: { memberId: string }[], roster: Map<string, StagingMember>): number {
  const byEmail = new Map<string, Set<string>>();
  for (const line of lines) {
    const email = (roster.get(line.memberId)?.email || '').trim().toLowerCase();
    if (!email) continue;
    const set = byEmail.get(email) || new Set<string>();
    set.add(line.memberId);
    byEmail.set(email, set);
  }
  let count = 0;
  for (const set of byEmail.values()) if (set.size >= 3) count += 1;
  return count;
}

function rejectCsv(school: string, skips: Skip[]): string {
  const lines = ['school,entity,source_file,row_number,reason,gymdesk_id'];
  for (const skip of skips) {
    lines.push([school, skip.entity, skip.sourceFile, String(skip.row), skip.reason, skip.gymdeskId].join(','));
  }
  return lines.join('\n') + '\n';
}

function privateLeak(text: string): boolean {
  if (/@/.test(text)) return true;
  if (/\(\d{3}\)\s*\d{3}/.test(text)) return true;
  if (/\+1\d{10}/.test(text)) return true;
  return false;
}
