/**
 * Reads a GymDesk export folder, scrubs payment and ATA columns, and runs the
 * existing loaders. Dry-run is the default. Prints counts only.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import {
  applyGymdeskSchedules,
  importAccountBalances,
  importAttendanceAndRankHistory,
  importBillingSchedules,
  importHouseholdsAndContacts,
  importStaging,
  supersedeImportedMemberships,
  importedCheckinRef,
  parseStagingImport,
  unmappedRankLabels,
  type StagingHold,
  type StagingWaiver,
} from './import-job.ts';
import {
  parseBalancesCsv,
  parseBillingSchedulesCsv,
  parseBookingsCsv,
  parseCheckinsCsv,
  parseEmergencyContactsCsv,
  parseGuardiansCsv,
  parseLeadsCsv,
  parseMemberNotesCsv,
  parseOptOutsCsv,
  parsePaymentHistoryCsv,
  parseProShopCsv,
  parseRankHistoryCsv,
  parseWaiverDocumentsCsv,
} from './gymdesk-export.ts';
import { importGymdeskArchive, planGymdeskArchive, type ArchiveMember } from './mig-capture.ts';
import { scrubDelimited, scrubJson } from './gymdesk-scrub.ts';
import { executeFullExport } from './gymdesk-full-export.ts';
import { blankSummary, bump, summaryLines, type SummaryRow } from './gymdesk-load-summary.ts';
import {
  emptyRankLabelMap,
  parseRankLabelMap,
  safeRankLabel,
  saveRankLabelMap,
  saveRankUnmapped,
  type RankLabelMap,
} from './gymdesk-rank-map.ts';
import { privateInputRefusal } from './private-path.ts';
import { loadConfirmRefusal, targetRefusal } from './test-copy-guard.ts';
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
  type HistoryRefreshPlan,
} from './gymdesk-refresh.ts';

export type LoadTier = 'parked' | 'full';

export type GymdeskLoadOptions = {
  dir: string;
  manifestPath: string;
  tier: LoadTier;
  commit: boolean;
  expectHost: string;
  databaseUrl: string;
  layout?: 'flat' | 'full-export';
  school?: string;
  overridesPath?: string;
  ratesFinalPath?: string;
  ratesLivePath?: string;
  crosswalkPath?: string;
  rejectPath?: string;
  expectCountsPath?: string;
  loadConfirm?: string;
  recurringPath?: string;
  rankMapPath?: string;
  /** Upsert GymDesk history and drop rows this export no longer has, per school. */
  refresh?: boolean;
  /** Use GymDesk's own prices even where a rate file set one before. */
  plainPrices?: boolean;
  /** The day somebody downloaded these files. Full export only. */
  exportedOn?: string;
  /** See FullExportOptions. */
  paymentRowsChecked?: string;
};

type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

type FileText = { name: string; text: string };

const NAMES: Record<string, string[]> = {
  members: ['gymdesk-members.csv'],
  guardians: ['gymdesk-guardians.csv'],
  emergency: ['gymdesk-emergency-contacts.csv'],
  schedules: ['gymdesk-billing-schedules.csv'],
  balances: ['gymdesk-balances.csv'],
  checkins: ['gymdesk-checkins.csv', 'gymdesk-attendance.csv'],
  ranks: ['gymdesk-rank-history.csv'],
  payments: ['gymdesk-payments.csv'],
  bookings: ['gymdesk-bookings.csv'],
  leads: ['gymdesk-leads-export.csv', 'gymdesk-leads.csv'],
  notes: ['gymdesk-notes.csv'],
  proShop: ['gymdesk-pro-shop.csv'],
  waivers: ['gymdesk-waiver-documents.csv'],
  optOuts: ['gymdesk-opt-outs.csv'],
  holds: ['holds.json'],
  signedWaivers: ['waivers.json'],
};

function pick(files: Map<string, string>, names: string[]): string {
  for (const name of names) {
    const text = files.get(name);
    if (text != null) return text;
  }
  return '';
}

function numericCounts(value: unknown, prefix = ''): Record<string, number> {
  const out: Record<string, number> = {};
  if (Array.isArray(value)) {
    if (prefix) out[prefix] = value.length;
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'number' && Number.isFinite(child)) out[path] = child;
    else if (typeof child === 'boolean') out[path] = child ? 1 : 0;
    else Object.assign(out, numericCounts(child, path));
  }
  return out;
}

async function readExport(dir: string): Promise<{ files: FileText[]; cardLike: number; scrubbedCells: number }> {
  const names = (await readdir(dir)).filter(name => /\.(csv|tsv|json)$/i.test(name)).sort();
  const files: FileText[] = [];
  let cardLike = 0;
  let scrubbedCells = 0;
  for (const name of names) {
    const raw = await readFile(join(dir, name), 'utf8');
    const scrubbed = name.toLowerCase().endsWith('.json') ? scrubJson(raw) : scrubDelimited(raw);
    cardLike += scrubbed.cardLike;
    scrubbedCells += scrubbed.scrubbedCells;
    files.push({ name: name.toLowerCase(), text: scrubbed.text });
  }
  return { files, cardLike, scrubbedCells };
}

function sha256(files: FileText[]): string {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file.name);
    hash.update('\0');
    hash.update(file.text);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readList<T>(text: string, key: string): T[] {
  if (!text.trim()) return [];
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) return parsed as T[];
  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)[key])) {
    return (parsed as Record<string, T[]>)[key];
  }
  return [];
}

async function withTx<T>(pool: pg.Pool, fn: (client: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

function archiveMembers(members: { memberId: string; locationId: string; status: string; firstName: string; lastName: string; email: string; plan: string; joined: string | null }[]): ArchiveMember[] {
  return members.map(member => ({
    memberId: member.memberId,
    locationId: member.locationId,
    status: member.status,
    firstName: member.firstName,
    lastName: member.lastName,
    email: member.email,
    plan: member.plan,
    joined: member.joined,
  }));
}

async function detectLayout(dir: string, requested?: string): Promise<'flat' | 'full-export' | 'bad'> {
  if (requested === 'flat' || requested === 'full-export') return requested;
  try {
    const names = await readdir(dir);
    if (names.some(name => name.toLowerCase() === 'gymdesk-members.csv')) return 'flat';
    if (names.some(name => name.toLowerCase().startsWith('members-'))) return 'full-export';
  } catch {
    return 'bad';
  }
  return 'flat';
}

export async function executeGymdeskLoad(options: GymdeskLoadOptions): Promise<{ code: number; text: string }> {
  if (options.tier !== 'parked' && options.tier !== 'full') {
    return { code: 1, text: 'tier must be parked or full\n' };
  }
  const layout = await detectLayout(options.dir, options.layout);
  if (layout === 'bad') return { code: 1, text: 'export folder could not be read\n' };
  if (layout === 'full-export') {
    return executeFullExport({
      dir: options.dir,
      manifestPath: options.manifestPath,
      tier: options.tier,
      commit: options.commit,
      expectHost: options.expectHost,
      databaseUrl: options.databaseUrl,
      school: options.school || '',
      overridesPath: options.overridesPath,
      ratesFinalPath: options.ratesFinalPath,
      ratesLivePath: options.ratesLivePath,
      crosswalkPath: options.crosswalkPath,
      rejectPath: options.rejectPath,
      expectCountsPath: options.expectCountsPath,
      loadConfirm: options.loadConfirm,
      recurringPath: options.recurringPath,
      rankMapPath: options.rankMapPath,
      refresh: options.refresh,
      plainPrices: options.plainPrices,
      exportedOn: options.exportedOn,
      paymentRowsChecked: options.paymentRowsChecked,
    });
  }
  if (options.paymentRowsChecked) return { code: 1, text: 'payment-rows-checked is only for a full export folder\n' };
  if (options.exportedOn) return { code: 1, text: 'exported-on is only for a full export folder\n' };
  let read: { files: FileText[]; cardLike: number; scrubbedCells: number };
  try {
    read = await readExport(options.dir);
  } catch {
    return { code: 1, text: 'export folder could not be read\n' };
  }
  if (read.cardLike > 0) {
    return { code: 1, text: `cardLike: ${read.cardLike}\n` };
  }
  const byName = new Map(read.files.map(file => [file.name, file.text]));
  const membersText = pick(byName, NAMES.members);
  if (!membersText.trim()) return { code: 1, text: 'members export is required\n' };

  let parsed: ReturnType<typeof parseStagingImport>;
  try {
    parsed = parseStagingImport(membersText);
  } catch {
    return { code: 1, text: 'members export could not be parsed\n' };
  }

  const schedulesParsedEarly = parseBillingSchedulesCsv(pick(byName, NAMES.schedules));
  const scheduled = applyGymdeskSchedules({
    members: parsed.members,
    schedules: schedulesParsedEarly.rows,
    scheduleRejected: schedulesParsedEarly.rejected,
  });
  parsed = {
    ...parsed,
    members: scheduled.members,
    rejected: [...parsed.rejected, ...scheduled.rejected],
  };

  const includePayments = options.tier === 'full';
  const guardians = parseGuardiansCsv(pick(byName, NAMES.guardians));
  const emergency = parseEmergencyContactsCsv(pick(byName, NAMES.emergency));
  const schedulesParsed = schedulesParsedEarly;
  const balancesParsed = parseBalancesCsv(pick(byName, NAMES.balances));
  const paymentsParsed = parsePaymentHistoryCsv(pick(byName, NAMES.payments));
  const schedules = includePayments ? schedulesParsed : { rows: [], rejected: [] };
  const balances = includePayments ? balancesParsed : { rows: [], rejected: [] };
  const payments = includePayments ? paymentsParsed : { rows: [], rejected: [] };
  const checkins = parseCheckinsCsv(pick(byName, NAMES.checkins));
  const ranks = parseRankHistoryCsv(pick(byName, NAMES.ranks));
  const bookings = parseBookingsCsv(pick(byName, NAMES.bookings));
  const leads = parseLeadsCsv(pick(byName, NAMES.leads));
  const notes = parseMemberNotesCsv(pick(byName, NAMES.notes));
  const proShop = parseProShopCsv(pick(byName, NAMES.proShop));
  const waiverDocs = parseWaiverDocumentsCsv(pick(byName, NAMES.waivers));
  const optOuts = parseOptOutsCsv(pick(byName, NAMES.optOuts));
  const holds = readList<StagingHold>(pick(byName, NAMES.holds), 'holds');
  const signed = readList<StagingWaiver>(pick(byName, NAMES.signedWaivers), 'waivers');
  let rankLabelMap: RankLabelMap = emptyRankLabelMap();
  let rankMapText = '';
  if (options.rankMapPath) {
    const refusal = privateInputRefusal(options.rankMapPath, true);
    if (refusal) return { code: 1, text: `${refusal}\n` };
    try {
      rankMapText = await readFile(options.rankMapPath, 'utf8');
    } catch {
      return { code: 1, text: 'rank map could not be read\n' };
    }
    const parsedMap = parseRankLabelMap(rankMapText);
    if (parsedMap.failures.length) return { code: 1, text: `rank map row ${parsedMap.failures[0].row} ${parsedMap.failures[0].reason}\n` };
    rankLabelMap = parsedMap.map;
  }
  const schoolOf = (memberId: string, locationId?: string) => {
    if (locationId) return locationId;
    return parsed.members.find(member => member.memberId === memberId)?.locationId || 'unknown';
  };
  const rankRows = ranks.rows.map(row => ({ ...row, locationId: schoolOf(row.memberId, row.locationId) }));
  const unmapped = unmappedRankLabels(rankRows, rankLabelMap).map(row => ({
    ...row,
    label: safeRankLabel(row.label),
  })).filter(row => row.label);

  const archivePlan = planGymdeskArchive({
    members: archiveMembers(parsed.members),
    payments: payments.rows,
    bookings: bookings.rows,
    leads: leads.rows,
    notes: notes.rows,
    proShop: proShop.rows,
    waivers: waiverDocs.rows,
    optOuts: optOuts.rows,
    checkins: checkins.rows,
    ranks: ranks.rows,
  });
  const schoolSummary = flatSchoolSummary({
    schools: schoolSet(parsed.members.map(member => member.locationId), [
      ...paymentsParsed.rows.map(row => row.locationId),
      ...balancesParsed.rows.map(row => row.locationId),
      ...checkins.rows.map(row => row.locationId),
      ...rankRows.map(row => row.locationId || ''),
    ]),
    parked: !includePayments,
    payments: paymentsParsed.rows,
    paymentRejected: paymentsParsed.rejected.length,
    paymentSkips: archivePlan.skipped.filter(row => row.entity === 'payments'),
    paymentImport: archivePlan.payments,
    balances: balancesParsed.rows,
    balanceRejected: balancesParsed.rejected.length,
    checkins: checkins.rows.map(row => ({ ...row, locationId: schoolOf(row.memberId, row.locationId) })),
    ranks: rankRows,
    memberIds: new Set(parsed.members.map(member => member.memberId)),
  });

  const counts: Record<string, number> = {
    files: read.files.length,
    scrubbedCells: read.scrubbedCells,
    cardLike: 0,
    members: parsed.members.length,
    membersRejected: parsed.rejected.length,
    frequenciesApplied: scheduled.frequenciesApplied,
    secondPlans: scheduled.secondPlans,
    blankMemberIds: parsed.rejected.filter(row => row.reason === 'blank_member_id').length + scheduled.blankMemberIds,
    unknownFrequencies: parsed.rejected.filter(row => row.reason === 'unknown_frequency').length,
    guardians: guardians.rows.length,
    emergencyContacts: emergency.rows.length,
    billingSchedules: schedules.rows.length,
    billingSchedulesParsed: schedulesParsed.rows.length,
    balances: balances.rows.length,
    balancesParsed: balancesParsed.rows.length,
    checkins: checkins.rows.length,
    ranks: ranks.rows.length,
    payments: payments.rows.length,
    paymentsParsed: paymentsParsed.rows.length,
    bookings: bookings.rows.length,
    leads: leads.rows.length,
    notes: notes.rows.length,
    proShop: proShop.rows.length,
    waiverDocuments: waiverDocs.rows.length,
    optOuts: optOuts.rows.length,
    holds: holds.length,
    signedWaivers: signed.length,
    formerMembers: archivePlan.formerMembers.length,
    archiveSkipped: archivePlan.skipped.length,
    rankUnmapped: unmapped.reduce((sum, row) => sum + row.count, 0),
    rankMapRows: rankLabelMap.rows.length,
  };

  const refreshLines: string[] = [];
  const historyIncoming = flatHistoryIncoming(
    archivePlan,
    checkins.rows.map(row => ({ ...row, locationId: schoolOf(row.memberId, row.locationId) })),
    schoolSet(parsed.members.map(member => member.locationId), []),
  );
  if (options.refresh && !options.commit) {
    if (!options.databaseUrl) {
      refreshLines.push('refresh: database not read');
    } else {
      const refusal = targetRefusal(options.databaseUrl, options.expectHost);
      if (refusal) return { code: 1, text: `refused: ${refusal}\n` };
      const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 1 });
      try {
        const client = await pool.connect();
        try {
          await client.query('begin');
          await client.query('set transaction read only');
          for (const item of historyIncoming) {
            const plan = planSchoolRefresh(await readHistorySnapshot(client, item.school), item.incoming);
            Object.assign(counts, prefixedRefresh(item.school, plan));
            refreshLines.push(`refresh.school: ${item.school}`, ...refreshCountLines(plan));
          }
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
    const confirm = loadConfirmRefusal(sha256(hashedFiles(read.files, rankMapText)), options.loadConfirm || '');
    if (confirm) return { code: 1, text: `refused: ${confirm}\n` };
    const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 2 });
    try {
      const loaded = await withTx(pool, async client => {
        const refreshPlans: { school: string; plan: HistoryRefreshPlan }[] = [];
        if (options.refresh) {
          for (const item of historyIncoming) {
            const plan = planSchoolRefresh(await readHistorySnapshot(client, item.school), item.incoming);
            refreshPlans.push({ school: item.school, plan });
          }
        }
        const staging = await importStaging(client, {
          members: parsed.members,
          profiles: [],
          holds,
          waivers: signed,
          rejected: parsed.rejected,
        });
        await supersedeImportedMemberships(client, staging.keptByLocation, parsed.rejected.flatMap(row => row.memberId || []));
        const household = (guardians.rows.length || emergency.rows.length)
          ? await importHouseholdsAndContacts(client, { guardians: guardians.rows, emergencyContacts: emergency.rows })
          : null;
        const schedule = schedules.rows.length
          ? await importBillingSchedules(client, { schedules: schedules.rows, parserRejected: schedules.rejected })
          : null;
        const balance = balances.rows.length
          ? await importAccountBalances(client, {
            balances: balances.rows,
            parserRejected: balances.rejected,
            keepUnmatched: true,
          })
          : null;
        const history = (checkins.rows.length || ranks.rows.length)
          ? await importAttendanceAndRankHistory(client, {
            checkins: checkins.rows,
            rankHistory: rankRows,
            checkinRejected: checkins.rejected,
            rankRejected: ranks.rejected,
            rankLabelMap,
            refresh: options.refresh,
          })
          : null;
        if (rankLabelMap.rows.length) await saveRankLabelMap(client, rankLabelMap.rows);
        if (unmapped.length) await saveRankUnmapped(client, unmapped);
        const archive = await importGymdeskArchive(client, {
          members: archiveMembers(parsed.members),
          payments: payments.rows,
          bookings: bookings.rows,
          leads: leads.rows,
          notes: notes.rows,
          proShop: proShop.rows,
          waivers: waiverDocs.rows,
          optOuts: optOuts.rows,
          checkins: checkins.rows,
          ranks: ranks.rows,
        }, { refresh: options.refresh });
        for (const item of refreshPlans) {
          await applyHistoryRemovals(client, item.school, item.plan);
          Object.assign(counts, prefixedRefresh(item.school, item.plan));
          refreshLines.push(`refresh.school: ${item.school}`, ...refreshCountLines(item.plan));
        }
        const scheduleSkips = schedule?.outcomes.filter(row => row.outcome === 'skipped') || [];
        return { staging, household, schedule, balance, history, archive, scheduleSkips: scheduleSkips.length };
      });
      Object.assign(counts, numericCounts(loaded, 'loaded'));
      for (const row of loaded.schedule?.outcomes.filter(item => item.outcome === 'skipped') || []) {
        refreshLines.push(`scheduleSkip ${row.memberId} ${row.reason || 'skipped'}`);
      }
    } catch {
      return { code: 1, text: 'load failed\n' };
    } finally {
      await pool.end();
    }
  }

  const manifest = {
    dryRun: !options.commit,
    tier: options.tier,
    sha256: sha256(hashedFiles(read.files, rankMapText)),
    counts,
    schoolSummary,
    rankUnmapped: unmapped,
  };
  try {
    await writeFile(options.manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  } catch {
    return { code: 1, text: 'manifest could not be written\n' };
  }
  const blankRows = [
    ...parsed.rejected.filter(row => row.reason === 'blank_member_id').map(row => row.row),
    ...scheduled.blankMemberIdRows.map(row => row.row),
  ];
  const lines = [
    `dryRun: ${manifest.dryRun}`,
    `tier: ${manifest.tier}`,
    `sha256: ${manifest.sha256}`,
    ...Object.keys(counts).sort().map(key => `${key}: ${counts[key]}`),
    ...summaryLines(schoolSummary),
    ...refreshLines,
    `blankMemberIdRows: ${blankRows.join(',')}`,
  ];
  return { code: 0, text: lines.join('\n') + '\n' };
}

function prefixedRefresh(school: string, plan: HistoryRefreshPlan): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(refreshCounts(plan))) out[`${school}.${key}`] = value;
  return out;
}

function blankIncoming(): HistoryIncoming {
  return { payments: [], bookings: [], checkins: [], formerCheckins: [], leads: [], proShop: [] };
}

function flatHistoryIncoming(
  plan: {
    payments: ExportedPayment[];
    bookings: { locationId: string; ref: string; status: string }[];
    leads: { locationId: string; leadId: string; status: string }[];
    proShop: { locationId: string; ref: string; status: string }[];
    formerCheckins: { locationId: string; ref: string; checkinOn: string; className: string }[];
    otherCheckins?: { locationId: string; ref: string; checkinOn: string; className: string }[];
  },
  checkins: { memberId: string; locationId: string; date: string; className: string; program: string; checkinTime?: string }[],
  schools: string[],
): { school: string; incoming: HistoryIncoming }[] {
  return schools.filter(Boolean).map(school => {
    const incoming = blankIncoming();
    for (const row of plan.payments) if (row.locationId === school) incoming.payments.push({ key: row.ref, status: row.status, payment: exportedPayment(row) });
    for (const row of plan.bookings) if (row.locationId === school) incoming.bookings.push({ key: row.ref, status: row.status });
    for (const row of plan.leads) if (row.locationId === school) incoming.leads.push({ key: row.leadId, status: row.status });
    for (const row of plan.proShop) if (row.locationId === school) incoming.proShop.push({ key: row.ref, status: row.status });
    for (const row of plan.formerCheckins) {
      if (row.locationId === school) incoming.formerCheckins.push({ key: row.ref, status: checkinFingerprint(row.checkinOn, row.className) });
    }
    for (const row of plan.otherCheckins || []) {
      if (row.locationId === school) incoming.checkins.push({ key: row.ref, status: checkinFingerprint(row.checkinOn, row.className) });
    }
    for (const row of checkins) {
      if ((row.locationId || '') !== school) continue;
      incoming.checkins.push({
        key: importedCheckinRef(row),
        status: checkinFingerprint(row.date, row.className),
      });
    }
    return { school, incoming };
  });
}

function hashedFiles(files: FileText[], rankMapText: string): FileText[] {
  if (!rankMapText) return files;
  return [...files, { name: 'rank-map', text: rankMapText }];
}

function schoolSet(memberSchools: string[], extra: string[]): string[] {
  const schools = new Set<string>();
  for (const school of [...memberSchools, ...extra]) if (school) schools.add(school);
  if (!schools.size) schools.add('unknown');
  return [...schools];
}

function flatSchoolSummary(input: {
  schools: string[];
  parked: boolean;
  payments: { locationId: string }[];
  paymentRejected: number;
  paymentSkips: { reason: string; school?: string }[];
  paymentImport: { locationId: string }[];
  balances: { locationId: string }[];
  balanceRejected: number;
  checkins: { memberId: string; locationId: string }[];
  ranks: { memberId: string; locationId?: string }[];
  memberIds: Set<string>;
}): SummaryRow[] {
  const rows: SummaryRow[] = [];
  for (const school of input.schools) {
    const pay = blankSummary(school, 'payments');
    const payRows = input.payments.filter(row => (row.locationId || 'unknown') === school).length;
    const payRejected = school === input.schools[0] ? input.paymentRejected : 0;
    pay.read = payRows + payRejected;
    if (input.parked) {
      if (pay.read) bump(pay.reasons, 'parked_tier', pay.read);
    } else {
      pay.import = input.paymentImport.filter(row => row.locationId === school).length;
      for (const skip of input.paymentSkips) {
        if ((skip.school || 'unknown') === school) bump(pay.reasons, skip.reason);
      }
    }
    pay.skip = Math.max(0, pay.read - pay.import);
    rows.push(pay);

    const bal = blankSummary(school, 'balances');
    const balRows = input.balances.filter(row => (row.locationId || 'unknown') === school).length;
    const balRejected = school === input.schools[0] ? input.balanceRejected : 0;
    bal.read = balRows + balRejected;
    if (input.parked) {
      if (bal.read) bump(bal.reasons, 'parked_tier', bal.read);
    } else {
      bal.import = balRows;
      if (balRejected) bump(bal.reasons, 'rejected', balRejected);
    }
    bal.skip = Math.max(0, bal.read - bal.import);
    rows.push(bal);

    const attendance = blankSummary(school, 'attendance');
    const seen = input.checkins.filter(row => (row.locationId || 'unknown') === school);
    attendance.read = seen.length;
    attendance.import = seen.filter(row => input.memberIds.has(row.memberId)).length;
    const missing = seen.length - attendance.import;
    if (missing) bump(attendance.reasons, 'member_not_in_export', missing);
    attendance.skip = missing;
    rows.push(attendance);

    const rank = blankSummary(school, 'ranks');
    const rankSeen = input.ranks.filter(row => (row.locationId || 'unknown') === school);
    rank.read = rankSeen.length;
    rank.import = rankSeen.filter(row => input.memberIds.has(row.memberId)).length;
    const rankMissing = rankSeen.length - rank.import;
    if (rankMissing) bump(rank.reasons, 'member_not_in_export', rankMissing);
    rank.skip = rankMissing;
    rows.push(rank);
  }
  return rows;
}
