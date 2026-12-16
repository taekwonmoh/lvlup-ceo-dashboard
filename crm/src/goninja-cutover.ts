/**
 * Go Ninja party hosts, camp passes, placeholder events, and Movement Academy
 * terms. No charges, no messages, and no billing schedules.
 */
import { createHash } from 'node:crypto';
import { parseExportDate, parseMoneyCents } from './gymdesk-export.ts';

export type PartyPay = {
  ref: string;
  personId: string;
  amountCents: number;
  status: 'paid' | 'refunded';
  paidOn: string;
  importedPaymentId: string | null;
};

export type PartyAssignment = {
  paymentStatus: 'paid' | 'free' | 'unknown';
  amountPaidCents: number | null;
  paidOn: string | null;
  importedPaymentId: string | null;
  notes: string[];
};

/** One paid payment at this date and time. The payer must be on the booking list. */
export function assignPartyHost(input: {
  bookings: { ref: string; personId: string }[];
  payments: PartyPay[];
  expectsPayment: boolean;
}): {
  byRef: Map<string, PartyAssignment>;
  hostPersonId: string | null;
  payment: PartyPay | null;
  notes: string[];
  usedPaymentRefs: string[];
} {
  const paid = input.payments.filter(row => row.status === 'paid');
  const notes: string[] = [];
  const byRef = new Map<string, PartyAssignment>();
  const free = (): PartyAssignment => ({
    paymentStatus: 'free', amountPaidCents: 0, paidOn: null, importedPaymentId: null, notes: [],
  });
  if (paid.length !== 1) {
    if (paid.length > 1 || input.expectsPayment) notes.push(paid.length === 0 ? 'party_payment_unmatched' : 'party_payment_ambiguous');
    for (const booking of input.bookings) byRef.set(booking.ref, free());
    return { byRef, hostPersonId: null, payment: null, notes, usedPaymentRefs: paid.map(row => row.ref) };
  }
  const payment = paid[0];
  const host = input.bookings.find(row => row.personId === payment.personId);
  if (!host) {
    notes.push('host_not_booked');
    for (const booking of input.bookings) byRef.set(booking.ref, free());
    return { byRef, hostPersonId: null, payment: null, notes, usedPaymentRefs: [payment.ref] };
  }
  for (const booking of input.bookings) {
    if (booking.personId === payment.personId) {
      const hostNotes = payment.importedPaymentId ? [] : ['payment_not_in_archive'];
      byRef.set(booking.ref, {
        paymentStatus: 'paid',
        amountPaidCents: payment.amountCents,
        paidOn: payment.paidOn,
        importedPaymentId: payment.importedPaymentId,
        notes: hostNotes,
      });
    } else {
      byRef.set(booking.ref, free());
    }
  }
  return { byRef, hostPersonId: payment.personId, payment, notes, usedPaymentRefs: [payment.ref] };
}

export function partySlotRef(locationId: string, date: string, time: string): string {
  return createHash('sha256').update(['party', locationId, date, time].join('\n')).digest('hex');
}

export type MovementFee = {
  personId: string;
  locationId: string;
  paidOn: string;
  amountCents: number;
  description: string;
};

export type ParsedMovementClass = { label: string; day: string; time: string; ages: string };

/** "Movement Academy (ages 6-7) Tuesday 5:00pm Fees" */
export function parseMovementAcademyFee(description: string): ParsedMovementClass | null {
  const text = String(description || '').trim().replace(/\s+/g, ' ');
  const match = text.match(/^movement academy \(([^)]+)\)\s+([A-Za-z]+)\s+(\d{1,2}:\d{2}\s*[ap]m)\s+fees$/i);
  if (!match) return null;
  const ages = match[1].trim();
  const day = match[2];
  const time = match[3].replace(/\s+/g, '').toLowerCase();
  return { label: `Movement Academy (${ages}) ${day} ${time}`, day, time, ages };
}

export function movementEnrollments(input: {
  rows: MovementFee[];
  termStart: string;
  termEnd: string;
  members: { personId: string; familyId: string | null }[];
}): {
  plans: { key: string; locationId: string; name: string; amountCents: number; signature: string }[];
  memberships: { key: string; planKey: string; personId: string; familyId: string; locationId: string; startedOn: string; endsOn: string; amountCents: number; label: string; signature: string }[];
  skipped: { reason: string }[];
} {
  const members = new Map(input.members.map(row => [row.personId, row]));
  const plans = new Map<string, { key: string; locationId: string; name: string; amountCents: number; signature: string }>();
  const memberships: {
    key: string; planKey: string; personId: string; familyId: string; locationId: string;
    startedOn: string; endsOn: string; amountCents: number; label: string; signature: string;
  }[] = [];
  const skipped: { reason: string }[] = [];
  for (const row of input.rows) {
    if (row.paidOn < input.termStart || row.paidOn > input.termEnd) {
      skipped.push({ reason: 'outside_term' });
      continue;
    }
    const parsed = parseMovementAcademyFee(row.description);
    if (!parsed) {
      skipped.push({ reason: 'unparsed_fee' });
      continue;
    }
    const member = members.get(row.personId);
    if (!member) {
      skipped.push({ reason: 'person_not_found' });
      continue;
    }
    if (!member.familyId) {
      skipped.push({ reason: 'member_without_family' });
      continue;
    }
    const planKey = createHash('sha256').update(['maplan', row.locationId, parsed.label, String(row.amountCents)].join('\n')).digest('hex');
    if (!plans.has(planKey)) {
      plans.set(planKey, {
        key: planKey,
        locationId: row.locationId,
        name: parsed.label,
        amountCents: row.amountCents,
        signature: JSON.stringify([row.locationId, parsed.label, row.amountCents]),
      });
    }
    const key = createHash('sha256').update(['materm', row.locationId, row.personId, parsed.label, input.termStart].join('\n')).digest('hex');
    memberships.push({
      key,
      planKey,
      personId: row.personId,
      familyId: member.familyId,
      locationId: row.locationId,
      startedOn: row.paidOn,
      endsOn: input.termEnd,
      amountCents: row.amountCents,
      label: parsed.label,
      signature: JSON.stringify([row.paidOn, input.termEnd, parsed.label, row.amountCents, member.familyId]),
    });
  }
  return { plans: [...plans.values()], memberships, skipped };
}

export type CampPassMode = 'single' | 'per-week';

export function campPassWeekRefs(input: {
  mode: CampPassMode;
  holderRefs: { ref: string; personId: string; locationId: string; sessionName: string; paymentStatus: string; importedPaymentId: string | null; paidOn: string | null; memberId: string | null; leadId: string | null; familyId: string | null; bookedAt: string }[];
  weeks: { locationId: string; sessionRef: string; name: string; date: string; time: string }[];
  refFor: (locationId: string, personId: string, name: string, date: string, time: string) => string;
}): { sessionRef: string; locationId: string; personId: string; ref: string; memberId: string | null; leadId: string | null; familyId: string | null; bookedAt: string; importedPaymentId: string | null; paidOn: string | null }[] {
  if (input.mode !== 'per-week') return [];
  const out = [];
  for (const holder of input.holderRefs) {
    if (!/camp pass/i.test(holder.sessionName)) continue;
    for (const week of input.weeks) {
      if (week.locationId !== holder.locationId) continue;
      if (/pass/i.test(week.name)) continue;
      out.push({
        sessionRef: week.sessionRef,
        locationId: week.locationId,
        personId: holder.personId,
        ref: input.refFor(week.locationId, holder.personId, week.name, week.date, week.time),
        memberId: holder.memberId,
        leadId: holder.leadId,
        familyId: holder.familyId,
        bookedAt: holder.bookedAt,
        importedPaymentId: holder.importedPaymentId,
        paidOn: holder.paidOn,
      });
    }
  }
  return out;
}

export type MovementRosterRow = {
  personId: string;
  locationId: string;
  plan: string;
  status: string;
  name: string;
  termStart: string;
  termEnd: string;
};

/** Preview catalog sample rates. A dollar amount in the plan name wins over these. */
const MOVEMENT_PLAN_PRICES: { pattern: RegExp; cents: number }[] = [
  { pattern: /ages?\s*5\s*[-–to]+\s*7\b/i, cents: 13900 },
  { pattern: /ages?\s*8\s*[-–to]+\s*12\b/i, cents: 15900 },
];

export function movementStatusIncluded(status: string): boolean {
  const value = status.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  return value === 'active' || value === 'website signup';
}

export function parseTermWindow(term: string): { start: string; end: string } | null {
  const dates = [...String(term || '').matchAll(/(\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})/g)];
  if (dates.length < 2) return null;
  const start = parseExportDate(dates[0][1]);
  const end = parseExportDate(dates[1][1]);
  if (!start || !end || end < start) return null;
  return { start, end };
}

export function kidsPlan(plan: string): boolean {
  const text = plan.toLowerCase();
  const ages = text.match(/ages?\s*(\d+)\s*[-–to]+\s*(\d+)/);
  if (ages) return Number(ages[1]) < 18 && Number(ages[2]) < 18;
  return /\bkids?\b|\bchildren\b|\byouth\b|\bjunior\b/.test(text) && !/\badult/.test(text);
}

/** A kids plan plus the word "adult" on the member name. This export has no age column. */
export function adultOnKidsPlan(plan: string, name: string): boolean {
  if (!kidsPlan(plan)) return false;
  return /\badults?\b/i.test(name);
}

export function movementPlanPrice(plan: string): number | null {
  const dollars = plan.match(/\$\s*(\d{1,5}(?:\.\d{1,2})?)/);
  if (dollars) {
    const cents = parseMoneyCents(dollars[1]);
    if (cents != null && cents >= 0) return cents;
  }
  for (const row of MOVEMENT_PLAN_PRICES) {
    if (row.pattern.test(plan)) return row.cents;
  }
  return null;
}

export type MovementPayment = {
  personId: string;
  paidOn: string;
  amountCents: number;
  description: string;
  status: string;
  ref: string;
};

export function movementRosterEnrollments(input: {
  rows: MovementRosterRow[];
  defaultStart: string;
  defaultEnd: string;
  members: { personId: string; familyId: string | null }[];
  payments?: MovementPayment[];
}): {
  plans: { key: string; locationId: string; name: string; amountCents: number; signature: string }[];
  memberships: {
    key: string; planKey: string; personId: string; familyId: string; locationId: string;
    startedOn: string; endsOn: string; amountCents: number; label: string; signature: string;
    paymentRef: string | null;
  }[];
  skipped: { reason: string }[];
} {
  const members = new Map(input.members.map(row => [row.personId, row]));
  const plans = new Map<string, { key: string; locationId: string; name: string; amountCents: number; signature: string }>();
  const memberships: {
    key: string; planKey: string; personId: string; familyId: string; locationId: string;
    startedOn: string; endsOn: string; amountCents: number; label: string; signature: string;
    paymentRef: string | null;
  }[] = [];
  const skipped: { reason: string }[] = [];
  for (const row of input.rows) {
    if (!movementStatusIncluded(row.status)) {
      skipped.push({ reason: 'ma_status_excluded' });
      continue;
    }
    if (adultOnKidsPlan(row.plan, row.name)) {
      skipped.push({ reason: 'adult_on_kids_plan' });
      continue;
    }
    const start = row.termStart || input.defaultStart;
    const end = row.termEnd || input.defaultEnd;
    if (!start || !end) {
      skipped.push({ reason: 'missing_term' });
      continue;
    }
    const member = members.get(row.personId);
    if (!member) {
      skipped.push({ reason: 'person_not_found' });
      continue;
    }
    if (!member.familyId) {
      skipped.push({ reason: 'member_without_family' });
      continue;
    }
    const label = row.plan.trim().replace(/\s+/g, ' ');
    const payment = matchMovementPayment(row.personId, label, start, end, input.payments || []);
    const amount = payment ? payment.amountCents : movementPlanPrice(label);
    if (amount == null) {
      skipped.push({ reason: 'unpriced_plan' });
      continue;
    }
    const planKey = createHash('sha256').update(['maplan', row.locationId, label, String(amount)].join('\n')).digest('hex');
    if (!plans.has(planKey)) {
      plans.set(planKey, {
        key: planKey,
        locationId: row.locationId,
        name: label,
        amountCents: amount,
        signature: JSON.stringify([row.locationId, label, amount]),
      });
    }
    const key = createHash('sha256').update(['materm', row.locationId, row.personId, label, start].join('\n')).digest('hex');
    memberships.push({
      key,
      planKey,
      personId: row.personId,
      familyId: member.familyId,
      locationId: row.locationId,
      startedOn: start,
      endsOn: end,
      amountCents: amount,
      label,
      paymentRef: payment?.ref || null,
      signature: JSON.stringify([start, end, label, amount, member.familyId, payment?.ref || '']),
    });
  }
  return { plans: [...plans.values()], memberships, skipped };
}

function matchMovementPayment(personId: string, plan: string, start: string, end: string, payments: MovementPayment[]): MovementPayment | null {
  const label = plan.toLowerCase();
  const hits = payments.filter(pay => {
    if (pay.personId !== personId || pay.status !== 'paid') return false;
    if (pay.paidOn < start || pay.paidOn > end) return false;
    const description = pay.description.toLowerCase();
    if (label && description.includes(label)) return true;
    return label.includes('movement') && description.includes('movement academy');
  });
  hits.sort((a, b) => b.paidOn.localeCompare(a.paidOn));
  return hits[0] || null;
}
