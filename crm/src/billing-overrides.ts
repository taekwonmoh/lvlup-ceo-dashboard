/**
 * Private 2027 billing overrides. One row replaces GymDesk's plan, amount,
 * frequency, and first charge for a single recurring line. Names are compared
 * and then dropped. This module does not open a database.
 */
import { readFileSync } from 'node:fs';
import { anchorDayFromFrequency, parseBillingFrequency, type RecurringCadence } from './billing.ts';
import { parseTable } from './gymdesk.ts';
import { privateInputRefusal } from './private-path.ts';

export type BillingOverride = {
  school: string;
  gymdeskId: string;
  plan: string;
  amountCents: number;
  cadence: RecurringCadence;
  anchorDay: number | null;
  firstChargeOn: string;
  ignoreGymdeskNextDraft: boolean;
  source: string;
  recordedAt: string;
  nameMatches: boolean | null;
};

export type OverrideFailure = { reason: 'bad_override' | 'override_ambiguous'; message: string };

const PLAN_SUFFIX = /\s*\(2027 option c\)\s*$/i;

export function normalizePlanName(raw: string): string {
  return String(raw || '')
    .replace(PLAN_SUFFIX, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function cell(row: string[], header: string[], name: string): string {
  const index = header.indexOf(name);
  return index < 0 ? '' : (row[index] || '').trim();
}

export function parseBillingOverrides(text: string, rosterName?: (school: string, id: string) => string): {
  rows: BillingOverride[];
  failures: OverrideFailure[];
  nameMismatches: number;
} {
  const table = parseTable(text);
  const failures: OverrideFailure[] = [];
  const rows: BillingOverride[] = [];
  let nameMismatches = 0;
  if (!table.length) return { rows, failures, nameMismatches };
  const header = table[0].map(value => value.trim().toLowerCase());
  table.slice(1).forEach((raw, index) => {
    const rowNumber = index + 2;
    const school = cell(raw, header, 'school');
    const gymdeskId = cell(raw, header, 'gymdesk_id') || cell(raw, header, 'gymdesk id');
    if (!/^\d{4,12}$/.test(gymdeskId)) {
      failures.push({ reason: 'bad_override', message: `Override row ${rowNumber} has a missing or non-numeric id.` });
      return;
    }
    const amountRaw = cell(raw, header, 'amount_usd') || cell(raw, header, 'amount');
    if (!/^\d+\.\d{2}$/.test(amountRaw)) {
      failures.push({ reason: 'bad_override', message: `Override row ${rowNumber} amount must be dollars with 2 decimals.` });
      return;
    }
    const amountCents = Math.round(Number(amountRaw) * 100);
    if (amountCents < 0) {
      failures.push({ reason: 'bad_override', message: `Override row ${rowNumber} amount is negative.` });
      return;
    }
    const frequency = cell(raw, header, 'frequency');
    let cadence: RecurringCadence;
    try {
      cadence = parseBillingFrequency(frequency);
    } catch {
      failures.push({ reason: 'bad_override', message: `Override row ${rowNumber} frequency is not a known label.` });
      return;
    }
    const firstChargeOn = cell(raw, header, 'first_charge_date');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(firstChargeOn) || firstChargeOn < '2027-01-01') {
      failures.push({ reason: 'bad_override', message: `Override row ${rowNumber} first charge must be on or after 2027-01-01.` });
      return;
    }
    const ignoreRaw = (cell(raw, header, 'ignore_gymdesk_next_draft') || '').trim().toLowerCase();
    const ignoreGymdeskNextDraft = ignoreRaw.startsWith('yes');
    const memberName = cell(raw, header, 'member_name');
    let nameMatches: boolean | null = null;
    if (rosterName && memberName) {
      const roster = rosterName(school, gymdeskId).trim().toLowerCase();
      nameMatches = roster === memberName.trim().toLowerCase();
      if (roster && !nameMatches) nameMismatches += 1;
    }
    rows.push({
      school,
      gymdeskId,
      plan: cell(raw, header, 'plan'),
      amountCents,
      cadence,
      anchorDay: anchorDayFromFrequency(frequency),
      firstChargeOn,
      ignoreGymdeskNextDraft,
      source: cell(raw, header, 'source'),
      recordedAt: cell(raw, header, 'recorded_at'),
      nameMatches,
    });
  });
  return { rows, failures, nameMismatches };
}

export function readBillingOverrides(filePath: string): { text: string; refusal: string | null } {
  const refusal = privateInputRefusal(filePath, true);
  if (refusal) return { text: '', refusal };
  try {
    return { text: readFileSync(filePath, 'utf8'), refusal: null };
  } catch {
    return { text: '', refusal: 'override file could not be read' };
  }
}

export type LineMatch = { memberId: string; plan: string };

/** One recurring line, or a hard failure when the plan does not pick exactly one line. */
export function matchOverrideLine<T extends LineMatch>(override: BillingOverride, lines: T[]): { line: T | null; failure: OverrideFailure | null } {
  const mine = lines.filter(line => line.memberId === override.gymdeskId);
  if (mine.length === 1) return { line: mine[0], failure: null };
  const wanted = normalizePlanName(override.plan);
  const matched = mine.filter(line => normalizePlanName(line.plan) === wanted);
  if (matched.length !== 1) {
    return { line: null, failure: { reason: 'override_ambiguous', message: 'Override does not match exactly one recurring line.' } };
  }
  return { line: matched[0], failure: null };
}
