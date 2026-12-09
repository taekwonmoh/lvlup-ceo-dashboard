/** Read-only GymDesk import planning. Parses fixtures. Never calls the network. */

export type MemberRow = {
  memberId: string;
  firstName: string;
  lastName: string;
  status: string;
  joined: string | null;
  rank: string;
  email: string;
  locationName: string;
  plan: string;
  amountCents: number;
  /** GymDesk billing frequency when the export has that column. Null when the column is absent. */
  billingFrequency: string | null;
};

export type CimProfile = {
  locationId: string;
  customerProfileId: string;
  merchantCustomerId: string;
  paymentProfileId: string | null;
  brand: string | null;
  /** Authorize.net profile kind, when the CIM record says so. Absent on older fixtures. */
  methodType?: 'card' | 'bank' | null;
  /**
   * Masked card last-4 the CIM export carries, never a full PAN. Must be exactly
   * four digits. Absent on older fixtures and on bank profiles. This is display
   * metadata for reconciliation only — the charge path references the profile ids.
   */
  last4?: string | null;
  /** Card expiration month (1-12) the CIM export carries, when present. */
  expMonth?: number | null;
  /** Card expiration year (four digits) the CIM export carries, when present. */
  expYear?: number | null;
};

export type LeadRow = {
  gymdeskLeadId: string;
  locationId: string;
  guardianName: string;
  phone: string;
  email: string;
  childName: string;
  childAge: string;
  source: string;
};

const LOC: Record<string, string> = {
  waunakee: 'waunakee',
  verona: 'verona',
  'east madison': 'eastmad',
  eastmadison: 'eastmad',
  eastmad: 'eastmad',
  deforest: 'deforest',
  'go ninja waunakee': 'goninjaW',
  'go ninja verona': 'goninjaV',
  goninjaw: 'goninjaW',
  goninjav: 'goninjaV',
  'lvlup-waunakee': 'waunakee',
  'lvlup-verona': 'verona',
  'lvlup-east-madison': 'eastmad',
  'lvlup-eastmad': 'eastmad',
  'lvlup-deforest': 'deforest',
  'goninja-waunakee': 'goninjaW',
  'goninja-verona': 'goninjaV',
};

export function locationIdFromName(name: string) {
  const key = String(name || '').trim().toLowerCase();
  return LOC[key] || '';
}

/**
 * Pick the delimiter from the first non-empty line: a tab when the header has
 * more tabs than commas, otherwise a comma. GymDesk exports are offered as CSV
 * and TSV, so the shared parser reads both without a flag.
 */
function detectDelimiter(text: string): ',' | '\t' {
  const firstLine = (text.replace(/^﻿/, '').split('\n').find(l => l.trim()) || '');
  const tabs = (firstLine.match(/\t/g) || []).length;
  const commas = (firstLine.match(/,/g) || []).length;
  return tabs > commas ? '\t' : ',';
}

/**
 * Tolerant delimited-table reader shared by every GymDesk export parser.
 * Handles quoted fields, escaped quotes, CRLF, a leading BOM, and auto-detects
 * CSV vs TSV. Blank lines are dropped. Returns raw string cells; callers map
 * headers and coerce types.
 */
export function parseTable(text: string, delim?: ',' | '\t'): string[][] {
  const clean = text.replace(/^﻿/, '');
  const d = delim || detectDelimiter(clean);
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (q) {
      if (c === '"') {
        if (clean[i + 1] === '"') { cur += '"'; i++; }
        else q = false;
      } else cur += c;
    } else if (c === '"') q = true;
    else if (c === d) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}

function parseCsv(text: string) {
  return parseTable(text);
}

const MEMBER_FREQUENCY_HEADERS = ['billing_frequency', 'frequency', 'billing frequency'];

export type MemberCsvBlank = { row: number; message: string };

export type MemberCsvParse = { rows: MemberRow[]; blankMemberIds: MemberCsvBlank[] };

/** Members export plus the blank-id rows that used to be dropped with no report. */
export function parseMembersExport(text: string): MemberCsvParse {
  const rows = parseCsv(text);
  if (!rows.length) return { rows: [], blankMemberIds: [] };
  const hdr = rows[0].map(h => h.trim().toLowerCase());
  const col = (n: string) => hdr.indexOf(n);
  const frequencyHeader = MEMBER_FREQUENCY_HEADERS.find(name => hdr.includes(name)) || '';
  const out: MemberRow[] = [];
  const blankMemberIds: MemberCsvBlank[] = [];
  rows.slice(1).forEach((row, index) => {
    const rowNumber = index + 2;
    const memberId = (row[col('member_id')] || '').trim();
    const first = (row[col('first_name')] || '').trim();
    const last = (row[col('last_name')] || '').trim();
    if (!memberId) {
      blankMemberIds.push({
        row: rowNumber,
        message: `Row ${rowNumber} has a blank GymDesk member id and was not imported.`,
      });
      return;
    }
    if (!first) return;
    if (!/^\d{4,12}$/.test(memberId)) throw new Error('member_id must be the numeric GymDesk id');
    const amount = Number(row[col('amount')] || 0);
    const joinedRaw = (row[col('joined')] || '').trim();
    let joined: string | null = null;
    const m = joinedRaw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) joined = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(joinedRaw)) joined = joinedRaw;
    const frequency = frequencyHeader ? (row[col(frequencyHeader)] || '').trim() : '';
    out.push({
      memberId,
      firstName: first,
      lastName: last,
      status: (row[col('status')] || 'active').trim().toLowerCase(),
      joined,
      rank: (row[col('rank')] || '').trim(),
      email: (row[col('email')] || '').trim().toLowerCase(),
      locationName: (row[col('location')] || '').trim(),
      plan: (row[col('plan')] || 'Standard').trim(),
      amountCents: Math.round(amount * 100),
      billingFrequency: frequencyHeader ? frequency : null,
    });
  });
  return { rows: out, blankMemberIds };
}

export function parseMembersCsv(text: string): MemberRow[] {
  return parseMembersExport(text).rows;
}

export function parseAttendanceCsv(text: string) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const hdr = rows[0].map(h => h.trim().toLowerCase());
  const id = hdr.indexOf('member_id');
  const date = hdr.indexOf('date');
  return rows.slice(1).map(r => ({
    memberId: (r[id] || '').trim(),
    date: (r[date] || '').trim(),
  })).filter(r => r.memberId && r.date);
}

export type ProfileMatch = {
  memberId: string;
  locationId: string;
  customerProfileId: string;
  paymentProfileId: string | null;
  brand: string | null;
  hasPaymentMethod: boolean;
  methodType: 'card' | 'bank' | null;
  /** Masked card last-4 from the CIM export, or null. Never a full PAN. */
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
};

export type MatchReport = {
  matched: ProfileMatch[];
  memberWithoutProfile: string[];
  profileWithoutMember: string[];
  profileWithoutPaymentMethod: string[];
};

/**
 * Diagnostic report of merchant customer ids that equal a GymDesk member id.
 * This is not a payment link. Cutover links come from the payment crosswalk.
 */
export function matchCimProfiles(members: { memberId: string; locationId: string }[], profiles: CimProfile[]): MatchReport {
  const byMerchant = new Map<string, CimProfile>();
  for (const p of profiles) {
    byMerchant.set(p.locationId + ':' + p.merchantCustomerId, p);
  }
  const memberKeys = new Set(members.map(m => m.locationId + ':' + m.memberId));
  const matched: ProfileMatch[] = [];
  const memberWithoutProfile: string[] = [];
  const profileWithoutPaymentMethod: string[] = [];
  for (const m of members) {
    const p = byMerchant.get(m.locationId + ':' + m.memberId);
    if (!p) { memberWithoutProfile.push(m.memberId); continue; }
    if (!p.paymentProfileId) profileWithoutPaymentMethod.push(m.memberId);
    matched.push({
      memberId: m.memberId,
      locationId: m.locationId,
      customerProfileId: p.customerProfileId,
      paymentProfileId: p.paymentProfileId,
      brand: p.brand,
      hasPaymentMethod: !!p.paymentProfileId,
      methodType: p.methodType === 'card' || p.methodType === 'bank' ? p.methodType : null,
      last4: /^[0-9]{4}$/.test(String(p.last4 || '')) ? String(p.last4) : null,
      expMonth: Number.isInteger(p.expMonth as number) && (p.expMonth as number) >= 1 && (p.expMonth as number) <= 12 ? (p.expMonth as number) : null,
      expYear: Number.isInteger(p.expYear as number) && (p.expYear as number) >= 2000 && (p.expYear as number) <= 2199 ? (p.expYear as number) : null,
    });
  }
  const profileWithoutMember = profiles
    .filter(p => !memberKeys.has(p.locationId + ':' + p.merchantCustomerId))
    .map(p => p.customerProfileId);
  return { matched, memberWithoutProfile, profileWithoutMember, profileWithoutPaymentMethod };
}
