/**
 * Drops payment and ATA columns from a GymDesk export before any loader sees
 * it. A card-like value that remains anywhere else fails the run. Nothing here
 * prints cell contents.
 */
import { parseTable } from './gymdesk.ts';
import { findCardPayload } from './card-guard.ts';

const ALWAYS_SCRUB = new Set([
  'card_number',
  'cardnumber',
  'pan',
  'cvv',
  'cvc',
  'cvv2',
  'bank_account',
  'account_number',
  'routing',
  'routing_number',
  'expiry',
  'expiration',
  'exp',
  'exp_month',
  'exp_year',
  'card_exp',
  'last4',
  'last_4',
  'last_four',
  'card_last4',
  'customer_profile_id',
  'payment_profile_id',
  'cim_id',
  'cim_profile_id',
  'customer_profile',
  'payment_profile',
  'ata',
  'ata_number',
  'ata_no',
  'ata_membership',
  'ata_membership_number',
  'ata_member_number',
]);

const AMBIGUOUS = new Set(['card', 'bank']);

const PERSON_ID_HEADERS = new Set([
  'member_id',
  'gymdesk_member_id',
  'gymdesk_id',
  'lead_id',
  'id',
]);

export function normHeader(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/** Phone columns are not card columns. A digit run here is a phone, not a PAN. */
export function isPhoneHeader(header: string): boolean {
  const key = normHeader(header);
  if (!key) return false;
  if (key === 'phone' || key === 'mobile' || key === 'cell' || key === 'telephone') return true;
  if (key === 'phone_number' || key === 'phone_2' || key === 'second_phone' || key === '2nd_phone') return true;
  return key.endsWith('_phone') || key.endsWith('_mobile') || key.endsWith('_cell');
}

/**
 * Keep a 10-digit phone, or 11 digits that start with 1.
 * Anything else is not a phone. The original text is not returned.
 */
export function keepPhoneDigits(raw: string): { ok: true; digits: string } | { ok: false } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { ok: true, digits: '' };
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) return { ok: true, digits };
  if (digits.length === 11 && digits.startsWith('1')) return { ok: true, digits };
  return { ok: false };
}

export function hasCardLike(value: string): boolean {
  if (findCardPayload(value)) return true;
  if (/\d{13,19}/.test(value)) return true;
  const grouped = value.match(/\b(?:\d{4}[ -]){3}\d{3,7}\b/g) || [];
  return grouped.some(group => {
    const digits = group.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19;
  });
}

function scrubCell(header: string, value: string): string {
  const key = normHeader(header);
  if (ALWAYS_SCRUB.has(key)) return '';
  if (AMBIGUOUS.has(key) && hasCardLike(value)) return '';
  if (/\bata\b/i.test(value)) return value.replace(/\b\d{7,10}\b/g, '');
  return value;
}

function delimiterOf(text: string): ',' | '\t' {
  const first = text.replace(/^\uFEFF/, '').split('\n').find(line => line.trim()) || '';
  const tabs = (first.match(/\t/g) || []).length;
  const commas = (first.match(/,/g) || []).length;
  return tabs > commas ? '\t' : ',';
}

function serialize(rows: string[][], delim: ',' | '\t'): string {
  const cell = (value: string) => {
    if (delim === ',' && /[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
    if (delim === '\t' && /["\n\r\t]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
    return value;
  };
  return rows.map(row => row.map(cell).join(delim)).join('\n') + (rows.length ? '\n' : '');
}

export type PhoneInvalid = {
  row: number;
  gymdeskId: string;
};

export type ScrubbedText = {
  text: string;
  cardLike: number;
  scrubbedCells: number;
  phoneInvalid: PhoneInvalid[];
};

function personId(header: string[], row: string[]): string {
  for (let col = 0; col < header.length; col++) {
    if (!PERSON_ID_HEADERS.has(normHeader(header[col]))) continue;
    const value = String(row[col] ?? '').trim();
    if (/^\d{4,12}$/.test(value)) return value;
  }
  return '';
}

export function scrubDelimited(text: string): ScrubbedText {
  const delim = delimiterOf(text);
  const rows = parseTable(text, delim);
  if (!rows.length) return { text, cardLike: 0, scrubbedCells: 0, phoneInvalid: [] };
  const header = rows[0];
  let scrubbedCells = 0;
  let cardLike = 0;
  const phoneInvalid: PhoneInvalid[] = [];
  const next = rows.map((row, index) => {
    if (index === 0) return row;
    return header.map((name, col) => {
      const original = row[col] ?? '';
      if (isPhoneHeader(name)) {
        const phone = keepPhoneDigits(original);
        if (!phone.ok) {
          phoneInvalid.push({ row: index + 1, gymdeskId: personId(header, row) });
          if (original !== '') scrubbedCells += 1;
          return '';
        }
        if (phone.digits !== original) scrubbedCells += 1;
        return phone.digits;
      }
      const cleaned = scrubCell(name, original);
      if (cleaned !== original) scrubbedCells += 1;
      if (hasCardLike(cleaned)) cardLike += 1;
      return cleaned;
    });
  });
  return { text: serialize(next, delim), cardLike, scrubbedCells, phoneInvalid };
}

function scrubNode(node: unknown, key: string, tally: { cardLike: number; scrubbedCells: number; phoneInvalid: PhoneInvalid[] }): unknown {
  if (typeof node === 'string') {
    if (isPhoneHeader(key)) {
      const phone = keepPhoneDigits(node);
      if (!phone.ok) {
        tally.phoneInvalid.push({ row: 0, gymdeskId: '' });
        if (node !== '') tally.scrubbedCells += 1;
        return '';
      }
      if (phone.digits !== node) tally.scrubbedCells += 1;
      return phone.digits;
    }
    if (ALWAYS_SCRUB.has(normHeader(key)) || (AMBIGUOUS.has(normHeader(key)) && hasCardLike(node))) {
      tally.scrubbedCells += 1;
      return '';
    }
    const cleaned = /\bata\b/i.test(node) ? node.replace(/\b\d{7,10}\b/g, '') : node;
    if (cleaned !== node) tally.scrubbedCells += 1;
    if (hasCardLike(cleaned)) tally.cardLike += 1;
    return cleaned;
  }
  if (Array.isArray(node)) return node.map(item => scrubNode(item, key, tally));
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(node as Record<string, unknown>)) {
      if (ALWAYS_SCRUB.has(normHeader(childKey))) {
        tally.scrubbedCells += 1;
        out[childKey] = '';
      } else {
        out[childKey] = scrubNode(child, childKey, tally);
      }
    }
    return out;
  }
  return node;
}

export function scrubJson(text: string): ScrubbedText {
  const tally = { cardLike: 0, scrubbedCells: 0, phoneInvalid: [] as PhoneInvalid[] };
  const value = JSON.parse(text) as unknown;
  const cleaned = scrubNode(value, '', tally);
  return { text: JSON.stringify(cleaned), ...tally };
}
