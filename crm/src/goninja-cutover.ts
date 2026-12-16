/**
 * Go Ninja party hosts, camp passes, placeholder events, and Movement Academy
 * terms. No charges, no messages, and no billing schedules.
 */
import { createHash } from 'node:crypto';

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
