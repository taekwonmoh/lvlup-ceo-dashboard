/**
 * Full GymDesk export (one school folder, Title Case headers) to the CSV
 * shapes the existing parsers already read. Nothing is written to disk.
 * Flat `gymdesk-*.csv` folders do not come through here.
 */
import { locationIdFromName, parseTable } from './gymdesk.ts';
import { parseRankPromotionIds, parseRanksCell } from './gymdesk-export.ts';

export const SCHOOL_BY_FOLDER: Record<string, string> = {
  'lvlup-waunakee': 'waunakee',
  'lvlup-verona': 'verona',
  'lvlup-east-madison': 'eastmad',
  'lvlup-deforest': 'deforest',
  'goninja-waunakee': 'goninjaW',
  'goninja-verona': 'goninjaV',
};

const LOCATION_LABEL: Record<string, string> = {
  waunakee: 'Waunakee',
  verona: 'Verona',
  eastmad: 'East Madison',
  deforest: 'DeForest',
  goninjaW: 'Go Ninja Waunakee',
  goninjaV: 'Go Ninja Verona',
};

export function canonicalSchool(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (SCHOOL_BY_FOLDER[trimmed]) return SCHOOL_BY_FOLDER[trimmed];
  const lower = trimmed.toLowerCase();
  if (SCHOOL_BY_FOLDER[lower]) return SCHOOL_BY_FOLDER[lower];
  if (lower === 'goninjaw') return 'goninjaW';
  if (lower === 'goninjav') return 'goninjaV';
  return locationIdFromName(trimmed);
}

export type ExportFile = { name: string; text: string };

export type AdaptedExport = {
  school: string;
  locationName: string;
  sourceRows: Record<string, number>;
  rosterCsv: string;
  recurringCsv: string;
  paymentsCsv: string;
  bookingsCsv: string;
  checkinsCsv: string;
  leadsCsv: string;
  notesCsv: string;
  ranksCsv: string;
  emergencyCsv: string;
  proshopCsv: string;
  guardiansCsv: string;
  balancesCsv: string;
  rankHistoryCsv: string;
  ataNonBlank: number;
  rankPromotionIds: number;
  rankPromotionPrograms: number;
  ignoredSubsetRows: number;
  noTargetRows: number;
  emptyFiles: number;
  labeledMembershipIds: string[];
  unlabeledLiveIds: string[];
};

const DROP_FROM_ROSTER = new Set([
  'membership',
  'ranks',
  'contacts',
  'notes',
  'last payment',
  'last visit',
  'last login',
  'sold by',
  'age',
  'gender',
  'source',
  'start date',
  'ata member number',
]);

function dataRows(text: string): number {
  if (!text || !text.trim()) return 0;
  const table = parseTable(text);
  if (!table.length) return 0;
  return Math.max(0, table.length - 1);
}

function unescapeCell(value: string): string {
  let text = String(value || '')
    .trim()
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function phoneDigits(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits;
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function writeCsv(header: string[], rows: string[][]): string {
  if (!rows.length) return header.join(',') + '\n';
  return [header.join(','), ...rows.map(row => row.map(csvEscape).join(','))].join('\n') + '\n';
}

function headerOf(table: string[][]): string[] {
  return table[0].map((cell, index) => {
    const name = cell.trim().toLowerCase().replace(/^\uFEFF/, '');
    return index === 0 ? name.replace(/^\uFEFF/, '') : name;
  });
}

function indexMap(header: string[]): Map<string, number> {
  const map = new Map<string, number>();
  header.forEach((name, index) => map.set(name, index));
  return map;
}

function mergeTables(texts: string[], extra: Record<string, string>): { header: string[]; rows: string[][] } {
  const tables = texts
    .filter(text => text.trim())
    .map(text => parseTable(text))
    .filter(table => table.length > 0);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const table of tables) {
    for (const name of headerOf(table)) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  for (const name of Object.keys(extra)) {
    if (!seen.has(name)) names.push(name);
  }
  const rows: string[][] = [];
  for (const table of tables) {
    const map = indexMap(headerOf(table));
    for (const raw of table.slice(1)) {
      rows.push(names.map(name => {
        if (Object.prototype.hasOwnProperty.call(extra, name) && !map.has(name)) return extra[name];
        const index = map.get(name);
        return index == null ? '' : unescapeCell(raw[index] || '');
      }));
    }
  }
  return { header: names, rows };
}

function project(header: string[], rows: string[][], keep: (name: string) => boolean, extra: Record<string, string>): string {
  const names = header.filter(keep);
  for (const name of Object.keys(extra)) if (!names.includes(name)) names.push(name);
  const indexes = names.map(name => header.indexOf(name));
  const out = rows.map(row => names.map((name, position) => {
    if (extra[name] != null && header.indexOf(name) < 0) return extra[name];
    const index = indexes[position];
    return index < 0 ? '' : row[index] || '';
  }));
  return writeCsv(names, out);
}

const CONTACT_LINE = /^(.+?)\s+\(([^)]+)\)\s+-\s+(.+)$/;

function contactRows(memberId: string, raw: string): string[][] {
  const out: string[][] = [];
  for (const line of raw.split(/\r?\n/).map(item => item.trim()).filter(Boolean)) {
    const match = line.match(CONTACT_LINE);
    if (!match) continue;
    out.push([memberId, unescapeCell(match[1]), phoneDigits(match[3]), match[2].trim().toLowerCase()]);
  }
  return out;
}

function classify(name: string): string {
  const file = name.toLowerCase();
  // Go Ninja's newer folders use visitors.csv and leads.csv, not the
  // members-*.csv / leads-*.csv names the older LVLUP exports use.
  if (/^members-/.test(file) || file === 'members.csv' || file === 'visitors.csv' || file.startsWith('visitors-')) return 'members';
  if (file.startsWith('leads-') || file === 'leads.csv') return 'leads';
  if (file === 'payments-all.csv') return 'payments';
  if (/^payments-(scheduled|pending|overdue|refunded|canceled)/.test(file)) return 'subset';
  if (file.startsWith('bookings-')) return 'bookings';
  if (file.startsWith('attendance-summary')) return 'no-target';
  if (file === 'attendance.csv' || file.startsWith('attendance-') || file.startsWith('checkins-')) return 'checkins';
  if (file === 'balances.csv' || file.startsWith('balances-') || file === 'account-balances.csv' || file === 'open-balances.csv') return 'balances';
  if (file === 'recurring.csv') return 'recurring';
  if (file.startsWith('proshop-sales-') || file === 'sales-all.csv') return 'proshop';
  if (file.startsWith('rank-promotions')) return 'ranks-ids';
  if (file === 'rank-history.csv' || file.startsWith('rank-history-') || file === 'ranks-history.csv' || file.startsWith('belt-history')) return 'rank-history';
  if (file.startsWith('proshop-products')) return 'catalog';
  if (
    file.startsWith('revenue-accounting')
    || file.startsWith('attendance-summary')
    || file.startsWith('cancellations-with-reason')
    || file.startsWith('proshop-product-revenue')
  ) return 'no-target';
  return 'other';
}

export function adaptFullExport(files: ExportFile[], schoolInput: string, importDate: string): AdaptedExport | { error: string } {
  const school = canonicalSchool(schoolInput);
  if (!school) return { error: 'school is required' };
  const locationName = LOCATION_LABEL[school] || school;
  const extra = { location: locationName };
  const grouped = new Map<string, string[]>();
  const sourceRows: Record<string, number> = {};
  let ataNonBlank = 0;
  let rankPromotionIds = 0;
  let rankPromotionPrograms = 0;
  let ignoredSubsetRows = 0;
  let noTargetRows = 0;
  let emptyFiles = 0;
  const proshopParts: string[] = [];
  const sawPaymentsAll = files.some(file => ((file.name.split('/').pop() || file.name).toLowerCase()) === 'payments-all.csv');

  for (const file of files) {
    const name = file.name.split('/').pop() || file.name;
    const kind = classify(name);
    const rows = file.text.trim() ? dataRows(file.text) : 0;
    sourceRows[name] = kind === 'ranks-ids' ? parseRankPromotionIds(file.text).ids : rows;
    if (!file.text.trim()) {
      emptyFiles += 1;
      continue;
    }
    if (kind === 'subset') {
      if (sawPaymentsAll) {
        ignoredSubsetRows += rows;
        continue;
      }
      const list = grouped.get('payments') || [];
      list.push(file.text);
      grouped.set('payments', list);
      continue;
    }
    if (kind === 'no-target' || kind === 'catalog' || kind === 'other') {
      noTargetRows += rows;
      continue;
    }
    if (kind === 'ranks-ids') {
      const parsed = parseRankPromotionIds(file.text);
      rankPromotionIds += parsed.ids;
      rankPromotionPrograms += parsed.programs;
      continue;
    }
    if (kind === 'proshop') {
      const channel = name.includes('online') ? 'online' : name.includes('pos') ? 'pos' : 'sales';
      proshopParts.push(withColumn(file.text, 'channel', channel));
      continue;
    }
    const list = grouped.get(kind) || [];
    list.push(file.text);
    grouped.set(kind, list);
  }

  const members = mergeTables(grouped.get('members') || [], extra);
  const ataIndex = members.header.indexOf('ata member number');
  if (ataIndex >= 0) ataNonBlank = members.rows.filter(row => (row[ataIndex] || '').trim()).length;

  const labeledMembershipIds: string[] = [];
  const unlabeledLiveIds: string[] = [];
  const idIndex = members.header.findIndex(name => name === 'member id' || name === 'member_id');
  const membershipIndex = members.header.indexOf('membership');
  const typeIndex = members.header.indexOf('type');
  const statusIndex = members.header.indexOf('status');
  members.rows.forEach(row => {
    const id = idIndex < 0 ? '' : (row[idIndex] || '').trim();
    const type = typeIndex < 0 ? '' : (row[typeIndex] || '').trim().toLowerCase();
    const status = statusIndex < 0 ? '' : (row[statusIndex] || '').trim().toLowerCase();
    if (!id || type === 'visitor' || status === 'canceled' || status === 'cancelled') return;
    const label = membershipIndex < 0 ? '' : (row[membershipIndex] || '').trim();
    if (label) labeledMembershipIds.push(id);
    else unlabeledLiveIds.push(id);
  });

  const rosterCsv = project(members.header, members.rows, name => !DROP_FROM_ROSTER.has(name), extra);
  const notes = noteRows(members, importDate);
  const ranks = rankRows(members);
  const emergency = emergencyRows(members);
  const guardians = guardianRows(members, locationName);

  const payments = mergeTables(grouped.get('payments') || [], extra);
  const bookings = mergeTables(grouped.get('bookings') || [], extra);
  const checkins = mergeTables(grouped.get('checkins') || [], extra);
  const leads = mergeTables(grouped.get('leads') || [], extra);
  const recurring = mergeTables(grouped.get('recurring') || [], extra);
  const balances = mergeTables(grouped.get('balances') || [], extra);
  const rankHistory = mergeTables(grouped.get('rank-history') || [], extra);

  const proshop = mergeTables(proshopParts, extra);

  return {
    school,
    locationName,
    sourceRows,
    rosterCsv,
    recurringCsv: writeCsv(recurring.header, recurring.rows),
    paymentsCsv: writeCsv(payments.header, payments.rows),
    bookingsCsv: writeCsv(bookings.header, bookings.rows),
    checkinsCsv: writeCsv(checkins.header, checkins.rows),
    leadsCsv: writeCsv(leads.header, leads.rows),
    notesCsv: writeCsv(['member_id', 'date', 'note', 'author', 'location'], notes),
    ranksCsv: writeCsv(['member_id', 'program', 'rank', 'awarded_on', 'type', 'location'], ranks),
    emergencyCsv: writeCsv(['member_id', 'name', 'phone', 'relationship'], emergency),
    proshopCsv: writeCsv(proshop.header, proshop.rows),
    guardiansCsv: writeCsv(['member_id', 'guardian_name', 'phone', 'email', 'location'], guardians),
    balancesCsv: balances.rows.length ? writeCsv(balances.header, balances.rows) : '',
    rankHistoryCsv: rankHistory.rows.length ? writeCsv(rankHistory.header, rankHistory.rows) : '',
    ataNonBlank,
    rankPromotionIds,
    rankPromotionPrograms,
    ignoredSubsetRows,
    noTargetRows,
    emptyFiles,
    labeledMembershipIds,
    unlabeledLiveIds,
  };
}

function withColumn(text: string, name: string, value: string): string {
  if (!text.trim()) return '';
  const table = parseTable(text);
  if (!table.length) return '';
  const header = headerOf(table);
  const rows = table.slice(1).map(row => [...row.map(unescapeCell), value]);
  return writeCsv([...header, name], rows);
}

function noteRows(members: { header: string[]; rows: string[][] }, _importDate: string): string[][] {
  const id = members.header.findIndex(name => name === 'member id' || name === 'member_id');
  const notes = members.header.indexOf('notes');
  const location = members.header.indexOf('location');
  if (id < 0 || notes < 0) return [];
  const out: string[][] = [];
  for (const row of members.rows) {
    // One cell is one note. Internal blank lines stay. The profile export has
    // no note date, and the member's join date is not used as one.
    const body = row[notes] || '';
    if (!body.trim()) continue;
    const stored = body.length > 4000 ? body.slice(0, 4000) : body;
    out.push([row[id] || '', '', stored, 'GymDesk import', location < 0 ? '' : row[location] || '']);
  }
  return out;
}

function rankRows(members: { header: string[]; rows: string[][] }): string[][] {
  const id = members.header.findIndex(name => name === 'member id' || name === 'member_id');
  const ranks = members.header.indexOf('ranks');
  const location = members.header.indexOf('location');
  if (id < 0 || ranks < 0) return [];
  const out: string[][] = [];
  members.rows.forEach((row, index) => {
    const parsed = parseRanksCell(row[id] || '', row[ranks] || '', index + 2);
    for (const item of parsed.rows) {
      out.push([
        item.memberId,
        item.program,
        item.rank,
        item.awardedOn || '',
        item.type,
        location < 0 ? '' : row[location] || '',
      ]);
    }
  });
  return out;
}

function emergencyRows(members: { header: string[]; rows: string[][] }): string[][] {
  const id = members.header.findIndex(name => name === 'member id' || name === 'member_id');
  const contacts = members.header.indexOf('contacts');
  if (id < 0 || contacts < 0) return [];
  const out: string[][] = [];
  for (const row of members.rows) out.push(...contactRows(row[id] || '', row[contacts] || ''));
  return out;
}

function guardianRows(members: { header: string[]; rows: string[][] }, locationName: string): string[][] {
  const id = members.header.findIndex(name => name === 'member id' || name === 'member_id');
  const first = members.header.indexOf('guardian first name');
  const last = members.header.indexOf('guardian last name');
  const phone = members.header.indexOf('phone');
  const email = members.header.indexOf('email');
  if (id < 0 || first < 0) return [];
  return members.rows
    .filter(row => (row[first] || '').trim())
    .map(row => [
      row[id] || '',
      [row[first] || '', last < 0 ? '' : row[last] || ''].filter(Boolean).join(' '),
      phone < 0 ? '' : phoneDigits(row[phone] || ''),
      email < 0 ? '' : (row[email] || '').toLowerCase(),
      locationName,
    ]);
}

export function expectCounts(text: string): Record<string, number> {
  const parsed = JSON.parse(text) as unknown;
  const out: Record<string, number> = {};
  const take = (name: string, value: unknown) => {
    if (typeof value === 'number') out[name] = value;
    else if (value && typeof value === 'object' && typeof (value as { data_rows?: unknown }).data_rows === 'number') {
      out[name] = (value as { data_rows: number }).data_rows;
    }
  };
  if (!parsed || typeof parsed !== 'object') return out;
  const record = parsed as Record<string, unknown>;
  const files = record.files && typeof record.files === 'object' ? record.files as Record<string, unknown> : record;
  for (const [name, value] of Object.entries(files)) {
    if (name === 'files') continue;
    take(name.split('/').pop() || name, value);
  }
  return out;
}
