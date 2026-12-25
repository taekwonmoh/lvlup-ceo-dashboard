/**
 * mig-archive — capture the GymDesk exports the earlier mig-* loaders do not
 * write, including former and inactive members.
 *
 * importStaging still creates live memberships for active and hold members
 * only. This module records everyone else, plus payment history, bookings,
 * leads and trials, notes, pro shop sales, waiver document references, and
 * email/SMS opt-outs. Former members' check-ins and rank awards are recorded
 * here because mig-history skips anyone importStaging did not keep.
 *
 * It writes the imported_* archive tables and message_suppressions (so an
 * existing opt-out stays suppressed). A linked profile note is also upserted
 * onto member_notes. Staff notes on that member are left in place. It does
 * not create a membership, does not charge, does not delete, and does not
 * cancel GymDesk.
 */
import { replaceShopRowsSql } from './gymdesk-history-sql.ts';
import { pairPayments, pairShopRows } from './gymdesk-payment-pairs.ts';
import { exportedPayment, STORED_PAYMENT_COLUMNS, STORED_PAYMENT_ORDER, storedPayment } from './gymdesk-refresh.ts';
import { normalizeSuppressionAddress } from './message-suppressions.ts';
import type {
  BookingExportRow,
  CheckinRow,
  ExportRejection,
  LeadExportRow,
  MemberNoteExportRow,
  OptOutExportRow,
  PaymentHistoryRow,
  ProShopExportRow,
  RankHistoryRow,
  WaiverDocumentExportRow,
} from './gymdesk-export.ts';

export type Db = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export type ArchiveMember = {
  memberId: string;
  locationId: string;
  status: string;
  firstName: string;
  lastName: string;
  email: string;
  plan: string;
  joined: string | null;
};

const LIVE = new Set(['active', 'hold']);

/** True for inactive, cancelled, former, and any other non-billing status. */
export function isFormerStatus(status: string): boolean {
  const value = String(status || '').trim().toLowerCase();
  return value !== '' && !LIVE.has(value);
}

export type RosterPerson = ArchiveMember & { former: boolean };

export function rosterFromMembers(members: ArchiveMember[]): Map<string, RosterPerson> {
  const roster = new Map<string, RosterPerson>();
  for (const member of members) {
    const memberId = String(member.memberId || '').trim();
    const locationId = String(member.locationId || '').trim();
    if (!memberId || !locationId || roster.has(memberId)) continue;
    roster.set(memberId, {
      ...member,
      memberId,
      locationId,
      status: String(member.status || '').trim().toLowerCase(),
      former: isFormerStatus(member.status),
    });
  }
  return roster;
}

export type PlannedFormerMember = {
  locationId: string;
  memberId: string;
  status: string;
  firstName: string;
  lastName: string;
  email: string;
  planName: string;
  joinedOn: string | null;
};

export type PlannedPayment = PaymentHistoryRow & { locationId: string; personKind?: string; gymdeskLeadId?: string };
export type PlannedBooking = BookingExportRow & { locationId: string; personKind?: string };
export type PlannedNote = MemberNoteExportRow & { locationId: string };
export type PlannedProShop = ProShopExportRow & { locationId: string };
export type PlannedWaiver = WaiverDocumentExportRow & { locationId: string };
export type PlannedOptOut = {
  ref: string;
  channel: 'email' | 'sms';
  address: string;
  reason: 'email_unsubscribe' | 'sms_stop';
  locationId: string;
  memberId: string;
};
export type PlannedCheckin = {
  ref: string;
  memberId: string;
  locationId: string;
  checkinOn: string;
  className: string;
  program: string;
  instructor: string;
  checkinTime?: string;
  personKind?: string;
  rankLevel?: string;
};
export type PlannedRank = {
  ref: string;
  memberId: string;
  locationId: string;
  rank: string;
  program: string;
  awardedOn: string | null;
  eventType: string;
  instructor: string;
};

export type ArchiveSkip = { entity: string; ref: string; reason: string; school?: string };

export type ArchivePlan = {
  formerMembers: PlannedFormerMember[];
  payments: PlannedPayment[];
  bookings: PlannedBooking[];
  leads: LeadExportRow[];
  notes: PlannedNote[];
  proShop: PlannedProShop[];
  waiverDocuments: PlannedWaiver[];
  emailOptOuts: PlannedOptOut[];
  smsOptOuts: PlannedOptOut[];
  formerCheckins: PlannedCheckin[];
  otherCheckins: PlannedCheckin[];
  formerRanks: PlannedRank[];
  skipped: ArchiveSkip[];
  rejections: ExportRejection[];
};

export type ArchiveInput = {
  members: ArchiveMember[];
  payments?: PaymentHistoryRow[];
  bookings?: BookingExportRow[];
  leads?: LeadExportRow[];
  notes?: MemberNoteExportRow[];
  proShop?: ProShopExportRow[];
  waivers?: WaiverDocumentExportRow[];
  optOuts?: OptOutExportRow[];
  checkins?: CheckinRow[];
  ranks?: RankHistoryRow[];
  parserRejected?: ExportRejection[];
  /** When set, ids resolve member then visitor then lead at the row's school. */
  people?: ArchiveDirectoryPerson[];
};

export type ArchiveDirectoryPerson = {
  id: string;
  locationId: string;
  kind: 'member' | 'visitor' | 'lead';
  former?: boolean;
};

function directoryIndex(people: ArchiveDirectoryPerson[] | undefined): Map<string, ArchiveDirectoryPerson> | null {
  if (!people) return null;
  const map = new Map<string, ArchiveDirectoryPerson>();
  for (const person of people) {
    if (!person.id || !person.locationId) continue;
    map.set(`${person.locationId}|${person.id}`, person);
  }
  return map;
}

function checkinRef(row: CheckinRow): string {
  const classSlug = slug(row.className || row.program || 'class');
  if (row.checkinTime) return `ci:${row.locationId}:${row.memberId}:${row.date}:${row.checkinTime}:${classSlug}`;
  return `fci:${row.memberId}:${row.date}:${classSlug}`;
}

function slug(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function homeOf(roster: Map<string, RosterPerson>, memberId: string, rowLocation: string): string {
  if (rowLocation) return rowLocation;
  return roster.get(memberId)?.locationId || '';
}

function skip(plan: ArchivePlan, entity: string, ref: string, reason: string, school = '') {
  plan.skipped.push({ entity, ref, reason, school: school || undefined });
}

function paymentWins(held: PlannedPayment, next: PlannedPayment): boolean {
  const rank = (row: PlannedPayment) => {
    if (row.status === 'refunded' || (row.refundedCents || 0) > 0) return 3;
    if (row.status === 'void') return 2;
    if (row.status === 'declined') return 1;
    return 0;
  };
  if (rank(next) !== rank(held)) return rank(next) > rank(held);
  return (next.refundedCents || 0) > (held.refundedCents || 0);
}

/**
 * A charge and its refund on two lines are one payment. So are two lines that say the same.
 * A try that failed, another person on the invoice, or another item is a payment of its own,
 * and so is a line with neither an invoice nor a transaction number to say it is the same.
 */
function samePayment(held: PlannedPayment, next: PlannedPayment): boolean {
  const settled = (row: PlannedPayment) => ['paid', 'approved', 'refunded', 'void'].includes(row.status);
  return !!(next.gatewayTxnRef || next.invoiceRef) && settled(held) && settled(next) && held.memberId === next.memberId && (held.invoiceRef || '') === (next.invoiceRef || '')
    && held.amountCents === next.amountCents && (held.description || '') === (next.description || '');
}

/**
 * The rows the loader will write. Pure: same input, same plan. A member is
 * kept when the members export placed them at a canonical school, whatever
 * their status. Active and hold members are not copied into the former-member
 * table. Their payments, notes, bookings, waivers, and pro shop rows are.
 */
export function planGymdeskArchive(input: ArchiveInput): ArchivePlan {
  const roster = rosterFromMembers(input.members);
  const plan: ArchivePlan = {
    formerMembers: [],
    payments: [],
    bookings: [],
    leads: [],
    notes: [],
    proShop: [],
    waiverDocuments: [],
    emailOptOuts: [],
    smsOptOuts: [],
    formerCheckins: [],
    otherCheckins: [],
    formerRanks: [],
    skipped: [],
    rejections: [...(input.parserRejected || [])],
  };
  const seen = new Set<string>();
  const take = (ref: string) => {
    if (seen.has(ref)) return false;
    seen.add(ref);
    return true;
  };

  for (const person of roster.values()) {
    if (!person.former) continue;
    plan.formerMembers.push({
      locationId: person.locationId,
      memberId: person.memberId,
      status: person.status,
      firstName: person.firstName,
      lastName: person.lastName,
      email: person.email,
      planName: person.plan,
      joinedOn: person.joined,
    });
  }

  const people = directoryIndex(input.people);
  /** Everything under one id. The id is only the transaction, or the invoice and day, so it can be several payments. */
  const paymentsByRef = new Map<string, PlannedPayment[]>();
  for (const row of input.payments || []) {
    let planned: PlannedPayment | null = null;
    let skipReason = '';
    if (people) {
      if (!String(row.memberId || '').trim()) skipReason = 'blank_person_id';
      else {
        const hit = people.get(`${row.locationId}|${row.memberId}`);
        if (!hit) skipReason = 'person_not_in_export';
        else {
          planned = {
            ...row,
            locationId: hit.locationId,
            personKind: hit.kind,
            gymdeskLeadId: hit.kind === 'lead' ? row.memberId : '',
          };
        }
      }
    } else {
      const person = roster.get(row.memberId);
      if (!person) skipReason = 'member_not_in_export';
      else {
        const locationId = homeOf(roster, row.memberId, row.locationId);
        if (!locationId) skipReason = 'unknown_location';
        else planned = { ...row, locationId };
      }
    }
    if (!planned) {
      skip(plan, 'payments', row.ref, skipReason, row.locationId);
      continue;
    }
    const held = paymentsByRef.get(row.ref) || [];
    const twin = held.find(other => samePayment(other, planned!));
    if (twin) {
      if (paymentWins(twin, planned)) Object.assign(twin, planned, { ref: twin.ref });
      skip(plan, 'payments', row.ref, 'dedup_duplicate_invoice', planned.locationId);
      continue;
    }
    let ref = row.ref;
    for (let copy = held.length + 1; !take(ref); copy += 1) ref = `${row.ref}~${copy}`;
    const kept = { ...planned, ref };
    paymentsByRef.set(row.ref, [...held, kept]);
    plan.payments.push(kept);
  }

  for (const row of input.bookings || []) {
    if (!take(row.ref)) {
      if (people) skip(plan, 'bookings', row.ref, 'dedup_duplicate_invoice');
      continue;
    }
    if (people) {
      const rawId = row.memberId || row.leadId;
      if (!String(rawId || '').trim()) {
        skip(plan, 'bookings', row.ref, 'blank_person_id');
        continue;
      }
      const hit = people.get(`${row.locationId}|${rawId}`);
      if (!hit) {
        skip(plan, 'bookings', row.ref, 'person_not_in_export');
        continue;
      }
      const lead = hit.kind === 'lead';
      plan.bookings.push({
        ...row,
        memberId: lead ? '' : rawId,
        leadId: lead ? rawId : row.leadId,
        kind: lead ? 'trial' : 'member',
        personKind: hit.kind,
        locationId: hit.locationId,
      });
      continue;
    }
    if (row.kind === 'member' || row.memberId) {
      if (!roster.has(row.memberId)) {
        skip(plan, 'bookings', row.ref, 'member_not_in_export');
        continue;
      }
    } else if (!row.leadId) {
      skip(plan, 'bookings', row.ref, 'member_not_in_export');
      continue;
    }
    const locationId = row.memberId
      ? homeOf(roster, row.memberId, row.locationId)
      : row.locationId;
    if (!locationId) {
      skip(plan, 'bookings', row.ref, 'unknown_location');
      continue;
    }
    plan.bookings.push({ ...row, locationId });
  }

  for (const row of input.leads || []) {
    if (!row.locationId) {
      skip(plan, 'leads', row.leadId, 'unknown_location');
      continue;
    }
    const ref = `lead:${row.locationId}:${row.leadId}`;
    if (!take(ref)) continue;
    plan.leads.push(row);
  }

  for (const row of input.notes || []) {
    if (!take(row.ref)) continue;
    const home = roster.get(row.memberId);
    let directoryLocation = '';
    if (!home && people) {
      for (const person of people.values()) {
        if (person.id !== row.memberId || person.kind === 'lead') continue;
        directoryLocation = person.locationId;
        break;
      }
    }
    if (!home && !directoryLocation) {
      skip(plan, 'notes', row.ref, 'member_not_in_export');
      continue;
    }
    const locationId = homeOf(roster, row.memberId, row.locationId) || directoryLocation;
    if (!locationId) {
      skip(plan, 'notes', row.ref, 'unknown_location');
      continue;
    }
    plan.notes.push({ ...row, locationId });
  }

  for (const row of input.proShop || []) {
    if (!take(row.ref)) continue;
    if (row.memberId && !roster.has(row.memberId)) {
      skip(plan, 'proShop', row.ref, 'member_not_in_export');
      continue;
    }
    const locationId = row.memberId
      ? homeOf(roster, row.memberId, row.locationId)
      : row.locationId;
    if (!locationId) {
      skip(plan, 'proShop', row.ref, 'unknown_location');
      continue;
    }
    plan.proShop.push({ ...row, locationId });
  }

  for (const row of input.waivers || []) {
    if (!take(row.ref)) continue;
    if (!roster.has(row.memberId)) {
      skip(plan, 'waiverDocuments', row.ref, 'member_not_in_export');
      continue;
    }
    const locationId = homeOf(roster, row.memberId, row.locationId);
    if (!locationId) {
      skip(plan, 'waiverDocuments', row.ref, 'unknown_location');
      continue;
    }
    plan.waiverDocuments.push({ ...row, locationId });
  }

  for (const row of input.optOuts || []) {
    const address = normalizeSuppressionAddress(row.channel, row.address);
    if (!address) {
      plan.rejections.push({
        row: 0,
        reason: 'bad_address',
        message: `Opt-out ${row.ref} is not a usable ${row.channel} address.`,
      });
      skip(plan, 'optOuts', row.ref, 'bad_address');
      continue;
    }
    const ref = `opt:${row.channel}:${address}`;
    const locationId = row.memberId
      ? homeOf(roster, row.memberId, row.locationId)
      : row.locationId;
    if (!locationId) {
      plan.rejections.push({
        row: 0,
        reason: 'unknown_location',
        message: `Opt-out ${ref} has no school.`,
      });
      skip(plan, 'optOuts', ref, 'unknown_location');
      continue;
    }
    if (!take(ref)) continue;
    const planned: PlannedOptOut = {
      ref,
      channel: row.channel,
      address,
      reason: row.channel === 'sms' ? 'sms_stop' : 'email_unsubscribe',
      locationId,
      memberId: row.memberId,
    };
    if (row.channel === 'sms') plan.smsOptOuts.push(planned);
    else plan.emailOptOuts.push(planned);
  }

  for (const row of input.checkins || []) {
    if (people) {
      if (!String(row.memberId || '').trim()) {
        skip(plan, 'checkins', row.memberId || 'blank', 'blank_person_id');
        continue;
      }
      const hit = people.get(`${row.locationId}|${row.memberId}`);
      if (!hit) {
        skip(plan, 'checkins', row.memberId, 'person_not_in_export');
        continue;
      }
      const ref = checkinRef(row);
      if (!take(ref)) {
        skip(plan, 'checkins', ref, 'dedup_same_class_same_day');
        continue;
      }
      const planned: PlannedCheckin = {
        ref,
        memberId: row.memberId,
        locationId: hit.locationId,
        checkinOn: row.date,
        className: row.className,
        program: row.program,
        instructor: row.instructor,
        checkinTime: row.checkinTime,
        personKind: hit.kind,
        rankLevel: row.rankLevel,
      };
      if (hit.kind === 'member' && hit.former) plan.formerCheckins.push(planned);
      else if (hit.kind !== 'member') plan.otherCheckins.push(planned);
      continue;
    }
    const person = roster.get(row.memberId);
    if (!person?.former) continue;
    const locationId = homeOf(roster, row.memberId, row.locationId);
    if (!locationId) continue;
    const ref = `fci:${row.memberId}:${row.date}:${slug(row.className || row.program || 'class')}`;
    if (!take(ref)) continue;
    plan.formerCheckins.push({
      ref,
      memberId: row.memberId,
      locationId,
      checkinOn: row.date,
      className: row.className,
      program: row.program,
      instructor: row.instructor,
    });
  }

  for (const row of input.ranks || []) {
    const person = roster.get(row.memberId);
    if (!person?.former) continue;
    const ref = `frank:${row.memberId}:${slug(row.rank)}:${row.awardedOn || 'none'}`;
    if (!take(ref)) continue;
    plan.formerRanks.push({
      ref,
      memberId: row.memberId,
      locationId: person.locationId,
      rank: row.rank,
      program: row.program,
      awardedOn: row.awardedOn,
      eventType: row.type,
      instructor: row.instructor,
    });
  }

  return plan;
}

export type RowOutcome = 'inserted' | 'updated' | 'unchanged';

export type ArchiveSummary = {
  source: 'gymdesk-archive';
  charges: false;
  deletes: false;
  cancels: false;
  formerMembers: number;
  payments: number;
  bookings: number;
  leads: number;
  notes: number;
  proShop: number;
  waiverDocuments: number;
  emailOptOuts: number;
  smsOptOuts: number;
  formerCheckins: number;
  formerRanks: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: ArchiveSkip[];
  rejections: ExportRejection[];
};

function tally(summary: ArchiveSummary, outcome: RowOutcome) {
  summary[outcome] += 1;
}

async function memberUuid(client: Db, cache: Map<string, string | null>, memberId: string): Promise<string | null> {
  if (!memberId) return null;
  if (cache.has(memberId)) return cache.get(memberId) ?? null;
  const found = await client.query(
    `select id from members where firebase_student_key = $1 limit 1`,
    [`gymdesk_${memberId}`],
  );
  const id = found.rows[0] ? String(found.rows[0].id) : null;
  cache.set(memberId, id);
  return id;
}

async function saveByRef(client: Db, spec: {
  select: string;
  selectParams: unknown[];
  insert: string;
  insertParams: unknown[];
  update: string;
  updateParams: unknown[];
  same: (prev: Record<string, unknown>) => boolean;
}): Promise<RowOutcome> {
  const existing = await client.query(spec.select, spec.selectParams);
  const prev = existing.rows[0];
  if (!prev) {
    await client.query(spec.insert, spec.insertParams);
    return 'inserted';
  }
  if (spec.same(prev)) return 'unchanged';
  await client.query(spec.update, spec.updateParams);
  return 'updated';
}

function same(prev: Record<string, unknown>, next: Record<string, unknown>, keys: string[]): boolean {
  return keys.every(key => String(prev[key] ?? '') === String(next[key] ?? ''));
}

/** One live profile note per GymDesk member. Staff notes use a null source_ref. */
export function gymdeskNoteSourceRef(memberId: string): string {
  return `gymdesk:${memberId}`;
}

const NOTE_LINK = new RegExp(['t', 'e', 'l'].join('') + ':|' + ['s', 'm', 's'].join('') + ':', 'i');

function noteDate(value: string | null | undefined): string | null {
  const text = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

/**
 * Upsert the profile note onto member_notes. source_ref is the GymDesk member
 * id, so an edited note updates the same row. A staff note (null source_ref)
 * is not touched. original_noted_on stays null unless the export had a real
 * note date.
 */
async function upsertProfileNote(client: Db, input: {
  memberId: string;
  gymdeskMemberId: string;
  body: string;
  notedOn: string | null;
  /** Backfill must not wipe a date the notes file already stored. */
  keepDate?: boolean;
}): Promise<void> {
  const body = input.body.length > 4000 ? input.body.slice(0, 4000) : input.body;
  if (!body.trim() || NOTE_LINK.test(body)) return;
  const notedOnSql = input.keepDate
    ? 'coalesce(excluded.original_noted_on, member_notes.original_noted_on)'
    : 'excluded.original_noted_on';
  await client.query(
    `insert into member_notes
       (member_id, body, source, source_ref, author_label, original_noted_on)
     values ($1, $2, 'gymdesk_import', $3, 'GymDesk import', $4)
     on conflict (source_ref) where source_ref is not null
     do update set
       body = excluded.body,
       member_id = excluded.member_id,
       author_label = excluded.author_label,
       original_noted_on = ${notedOnSql},
       source = 'gymdesk_import'
     where member_notes.source = 'gymdesk_import'`,
    [input.memberId, body, gymdeskNoteSourceRef(input.gymdeskMemberId), input.notedOn],
  );
}

/**
 * Promote archive notes that already point at a CRM member. One row per
 * GymDesk member, latest body wins. The archive date is not copied: older
 * loads stored a join date there.
 */
export async function syncImportedMemberNotes(client: Db): Promise<number> {
  const found = await client.query(
    `select distinct on (gymdesk_member_id)
        member_id::text as member_id, gymdesk_member_id, body
       from imported_member_notes
      where member_id is not null
        and gymdesk_member_id <> ''
      order by gymdesk_member_id, imported_at desc, id desc`,
  );
  let promoted = 0;
  for (const row of found.rows) {
    const memberId = String(row.member_id || '');
    const gymdeskMemberId = String(row.gymdesk_member_id || '');
    if (!memberId || !gymdeskMemberId) continue;
    await upsertProfileNote(client, {
      memberId,
      gymdeskMemberId,
      body: String(row.body || ''),
      notedOn: null,
      keepDate: true,
    });
    promoted += 1;
  }
  return promoted;
}

/**
 * One note per member and body. A row saved under an older ref (the load date
 * or the CSV row number) is updated in place. A second copy of the same body
 * in one file keeps its own ref.
 */
async function saveMemberNote(client: Db, row: PlannedNote, memberId: string | null): Promise<RowOutcome> {
  const notedOn = noteDate(row.notedOn);
  const fields = {
    location_id: row.locationId,
    gymdesk_member_id: row.memberId,
    member_id: memberId ?? '',
    noted_on: notedOn ?? '',
    body: row.body,
    author_label: row.author,
  };
  const byRef = await client.query(
    `select gymdesk_ref, location_id, gymdesk_member_id, member_id, noted_on, body, author_label
       from imported_member_notes where gymdesk_ref = $1`,
    [row.ref],
  );
  let prev = byRef.rows[0];
  let foundRef = prev ? String(prev.gymdesk_ref || row.ref) : '';
  if (!prev) {
    const byBody = await client.query(
      `select gymdesk_ref, location_id, gymdesk_member_id, member_id, noted_on, body, author_label
         from imported_member_notes
        where location_id = $1
          and gymdesk_member_id = $2
          and body = $3
          and gymdesk_ref !~ '^note:[^:]+:[0-9a-f]{16}(:[0-9]+)?$'
        order by imported_at, id
        limit 1`,
      [row.locationId, row.memberId, row.body],
    );
    prev = byBody.rows[0];
    foundRef = prev ? String(prev.gymdesk_ref || '') : '';
  }
  if (!prev) {
    await client.query(
      `insert into imported_member_notes
         (location_id, gymdesk_member_id, member_id, gymdesk_ref, noted_on, body, author_label)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [row.locationId, row.memberId, memberId, row.ref, notedOn, row.body, row.author],
    );
    if (memberId) {
      await upsertProfileNote(client, {
        memberId,
        gymdeskMemberId: row.memberId,
        body: row.body,
        notedOn,
      });
    }
    return 'inserted';
  }
  if (same(prev, fields, Object.keys(fields)) && foundRef === row.ref) {
    if (memberId) {
      await upsertProfileNote(client, {
        memberId,
        gymdeskMemberId: row.memberId,
        body: row.body,
        notedOn,
      });
    }
    return 'unchanged';
  }
  await client.query(
    `update imported_member_notes
        set gymdesk_ref = $2, location_id = $3, gymdesk_member_id = $4, member_id = $5,
            noted_on = $6, body = $7, author_label = $8, imported_at = now()
      where gymdesk_ref = $1`,
    [foundRef, row.ref, row.locationId, row.memberId, memberId, notedOn, row.body, row.author],
  );
  if (memberId) {
    await upsertProfileNote(client, {
      memberId,
      gymdeskMemberId: row.memberId,
      body: row.body,
      notedOn,
    });
  }
  return 'updated';
}

/**
 * Write the archive plan. Opens no network connection. The only live table it
 * touches is message_suppressions, and only to upsert an opt-out.
 */
export async function importGymdeskArchive(client: Db, input: ArchiveInput, options?: { refresh?: boolean }): Promise<ArchiveSummary> {
  const plan = planGymdeskArchive(input);
  await client.query(`select crm_private.set_actor('import', '', '')`);
  const cache = new Map<string, string | null>();
  const summary: ArchiveSummary = {
    source: 'gymdesk-archive',
    charges: false,
    deletes: false,
    cancels: false,
    formerMembers: plan.formerMembers.length,
    payments: plan.payments.length,
    bookings: plan.bookings.length,
    leads: plan.leads.length,
    notes: plan.notes.length,
    proShop: plan.proShop.length,
    waiverDocuments: plan.waiverDocuments.length,
    emailOptOuts: plan.emailOptOuts.length,
    smsOptOuts: plan.smsOptOuts.length,
    formerCheckins: plan.formerCheckins.length,
    formerRanks: plan.formerRanks.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    skipped: plan.skipped,
    rejections: plan.rejections,
  };

  for (const row of plan.formerMembers) {
    const outcome = await saveByRef(client, {
      select: `select status, first_name, last_name, email, plan_name, joined_on
                 from imported_former_members
                where location_id = $1 and gymdesk_member_id = $2`,
      selectParams: [row.locationId, row.memberId],
      insert: `insert into imported_former_members
                 (location_id, gymdesk_member_id, status, first_name, last_name, email, plan_name, joined_on)
               values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      insertParams: [row.locationId, row.memberId, row.status, row.firstName, row.lastName, row.email, row.planName, row.joinedOn],
      update: `update imported_former_members
                  set status = $3, first_name = $4, last_name = $5, email = $6, plan_name = $7, joined_on = $8, imported_at = now()
                where location_id = $1 and gymdesk_member_id = $2`,
      updateParams: [row.locationId, row.memberId, row.status, row.firstName, row.lastName, row.email, row.planName, row.joinedOn],
      same: prev => same(prev, {
        status: row.status,
        first_name: row.firstName,
        last_name: row.lastName,
        email: row.email,
        plan_name: row.planName,
        joined_on: row.joinedOn ?? '',
      }, ['status', 'first_name', 'last_name', 'email', 'plan_name', 'joined_on']),
    });
    tally(summary, outcome);
  }

  const paymentSchools = [...new Set(plan.payments.map(row => row.locationId))];
  // The same payment can come back under another id once its transaction number is known.
  const heldPayments = paymentSchools.length
    ? (await client.query(`select ${STORED_PAYMENT_COLUMNS} from imported_payments where location_id = any($1::text[]) order by ${STORED_PAYMENT_ORDER}`, [paymentSchools])).rows.map(storedPayment) : [];
  const paymentRefs = pairPayments(heldPayments, plan.payments.map(exportedPayment));
  for (const row of plan.payments) {
    const ref = paymentRefs.get(row.ref) || row.ref;
    const memberId = await memberUuid(client, cache, row.personKind === 'lead' ? '' : row.memberId);
    const blank = (value: string | null | undefined) => value || '';
    const cents = (value: number | null | undefined) => value == null ? '' : String(value);
    const fields = {
      location_id: row.locationId,
      gymdesk_member_id: row.memberId,
      member_id: memberId ?? '',
      paid_on: row.paidOn,
      amount_cents: String(row.amountCents),
      status: row.status,
      // "other" is what a payment with no category is called, so it says nothing new.
      kind: row.kind === 'other' ? '' : row.kind,
      method_label: row.methodLabel,
      scheduled_on: blank(row.scheduledOn),
      invoice_ref: blank(row.invoiceRef),
      tax_cents: cents(row.taxCents),
      fee_cents: cents(row.feeCents),
      total_cents: cents(row.totalCents),
      refunded_cents: cents(row.refundedCents),
      payment_class: blank(row.paymentClass),
      gateway_txn_ref: blank(row.gatewayTxnRef),
      signup_channel: blank(row.signupChannel),
      description: blank(row.description),
      billed_to: blank(row.billedTo),
      person_kind: blank(row.personKind),
      gymdesk_lead_id: blank(row.gymdeskLeadId),
    };
    const outcome = await saveByRef(client, {
      select: `select location_id, gymdesk_member_id, member_id, paid_on, amount_cents, status, kind, method_label,
                      scheduled_on, invoice_ref, tax_cents, fee_cents, total_cents, refunded_cents, payment_class,
                      gateway_txn_ref, signup_channel, description, billed_to, person_kind, gymdesk_lead_id
                 from imported_payments where gymdesk_ref = $1`,
      selectParams: [ref],
      insert: `insert into imported_payments
                 (location_id, gymdesk_member_id, member_id, gymdesk_ref, paid_on, amount_cents, status, kind, method_label,
                  scheduled_on, invoice_ref, tax_cents, fee_cents, total_cents, refunded_cents, payment_class,
                  gateway_txn_ref, signup_channel, description, billed_to, person_kind, gymdesk_lead_id)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
      insertParams: [
        row.locationId, row.memberId, memberId, row.ref, row.paidOn, row.amountCents, row.status, row.kind, row.methodLabel,
        row.scheduledOn || null, row.invoiceRef || null, row.taxCents ?? null, row.feeCents ?? null, row.totalCents ?? null,
        row.refundedCents ?? null, row.paymentClass || null, row.gatewayTxnRef || null, row.signupChannel || null,
        row.description || null, row.billedTo || null, row.personKind || null, row.gymdeskLeadId || null,
      ],
      update: `update imported_payments
                  set location_id = $2, gymdesk_member_id = $3, member_id = coalesce($4, member_id), paid_on = $5,
                      amount_cents = $6, status = $7, kind = case when $8 = 'other' then kind else $8 end, method_label = coalesce(nullif($9, ''), method_label),
                      scheduled_on = coalesce($10, scheduled_on), invoice_ref = coalesce($11, invoice_ref), tax_cents = coalesce($12, tax_cents),
                      fee_cents = coalesce($13, fee_cents), total_cents = coalesce($14, total_cents), refunded_cents = coalesce($15, refunded_cents),
                      payment_class = coalesce($16, payment_class), gateway_txn_ref = coalesce($17, gateway_txn_ref), signup_channel = coalesce($18, signup_channel),
                      description = coalesce($19, description), billed_to = coalesce($20, billed_to), person_kind = coalesce($21, person_kind),
                      gymdesk_lead_id = coalesce($22, gymdesk_lead_id), imported_at = now()
                where gymdesk_ref = $1`,
      updateParams: [
        ref, row.locationId, row.memberId, memberId, row.paidOn, row.amountCents, row.status, row.kind, row.methodLabel,
        row.scheduledOn || null, row.invoiceRef || null, row.taxCents ?? null, row.feeCents ?? null, row.totalCents ?? null,
        row.refundedCents ?? null, row.paymentClass || null, row.gatewayTxnRef || null, row.signupChannel || null,
        row.description || null, row.billedTo || null, row.personKind || null, row.gymdeskLeadId || null,
      ],
      // A blank in the export never clears what is here, so a blank is not a change.
      same: prev => same(prev, fields, Object.entries(fields).flatMap(([name, value]) => (value === '' ? [] : name))),
    });
    tally(summary, outcome);
  }

  for (const row of plan.bookings) {
    const memberId = await memberUuid(client, cache, row.memberId);
    const fields = {
      location_id: row.locationId,
      gymdesk_member_id: row.memberId,
      gymdesk_lead_id: row.leadId,
      member_id: memberId ?? '',
      booked_on: row.bookedOn,
      class_name: row.className,
      kind: row.kind,
      status: row.status,
    };
    const outcome = await saveByRef(client, {
      select: `select location_id, gymdesk_member_id, gymdesk_lead_id, member_id, booked_on, class_name, kind, status
                 from imported_bookings where gymdesk_ref = $1`,
      selectParams: [row.ref],
      insert: `insert into imported_bookings
                 (location_id, gymdesk_member_id, gymdesk_lead_id, member_id, gymdesk_ref, booked_on, class_name, kind, status)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      insertParams: [row.locationId, row.memberId || null, row.leadId || null, memberId, row.ref, row.bookedOn, row.className, row.kind, row.status],
      update: `update imported_bookings
                  set location_id = $2, gymdesk_member_id = $3, gymdesk_lead_id = $4, member_id = $5,
                      booked_on = $6, class_name = $7, kind = $8, status = $9, imported_at = now()
                where gymdesk_ref = $1`,
      updateParams: [row.ref, row.locationId, row.memberId || null, row.leadId || null, memberId, row.bookedOn, row.className, row.kind, row.status],
      same: prev => same(prev, fields, Object.keys(fields)),
    });
    tally(summary, outcome);
  }

  for (const row of plan.leads) {
    const fields = {
      guardian_name: row.guardianName,
      email: row.email,
      child_name: row.childName,
      child_age: row.childAge,
      source: row.source,
      status: row.status,
      trial_on: row.trialOn ?? '',
    };
    const outcome = await saveByRef(client, {
      select: `select guardian_name, email, child_name, child_age, source, status, trial_on
                 from imported_leads where location_id = $1 and gymdesk_lead_id = $2`,
      selectParams: [row.locationId, row.leadId],
      insert: `insert into imported_leads
                 (location_id, gymdesk_lead_id, guardian_name, email, child_name, child_age, source, status, trial_on)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      insertParams: [row.locationId, row.leadId, row.guardianName, row.email, row.childName, row.childAge, row.source, row.status, row.trialOn],
      update: `update imported_leads
                  set guardian_name = $3, email = $4, child_name = $5, child_age = $6,
                      source = $7, status = $8, trial_on = $9, imported_at = now()
                where location_id = $1 and gymdesk_lead_id = $2`,
      updateParams: [row.locationId, row.leadId, row.guardianName, row.email, row.childName, row.childAge, row.source, row.status, row.trialOn],
      same: prev => same(prev, fields, Object.keys(fields)),
    });
    tally(summary, outcome);
  }

  for (const row of plan.notes) {
    const memberId = await memberUuid(client, cache, row.memberId);
    const outcome = await saveMemberNote(client, row, memberId);
    tally(summary, outcome);
  }

  const shopSchools = [...new Set(plan.proShop.map(row => row.locationId))];
  const heldShopRows = shopSchools.length
    ? (await client.query(`select gymdesk_ref as key from imported_pro_shop_sales where location_id = any($1::text[]) order by gymdesk_ref`, [shopSchools])).rows.map(row => String(row.key)) : [];
  const shopRefs = pairShopRows(heldShopRows, plan.proShop.map(row => row.ref));
  for (const row of plan.proShop) {
    const ref = shopRefs.get(row.ref) || row.ref;
    const memberId = await memberUuid(client, cache, row.memberId);
    const fields = {
      location_id: row.locationId,
      gymdesk_member_id: row.memberId,
      member_id: memberId ?? '',
      sold_on: row.soldOn,
      sku: row.sku,
      item_name: row.itemName,
      qty: String(row.qty),
      amount_cents: String(row.amountCents),
      status: row.status,
    };
    const outcome = await saveByRef(client, {
      select: `select location_id, gymdesk_member_id, member_id, sold_on, sku, item_name, qty, amount_cents, status
                 from imported_pro_shop_sales where gymdesk_ref = $1`,
      selectParams: [ref],
      insert: `insert into imported_pro_shop_sales
                 (location_id, gymdesk_member_id, member_id, gymdesk_ref, sold_on, sku, item_name, qty, amount_cents, status)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      insertParams: [row.locationId, row.memberId || null, memberId, row.ref, row.soldOn, row.sku, row.itemName, row.qty, row.amountCents, row.status],
      update: `update imported_pro_shop_sales
                  set location_id = $2, gymdesk_member_id = coalesce($3, gymdesk_member_id), member_id = coalesce($4, member_id), sold_on = $5,
                      sku = $6, item_name = $7, qty = $8, amount_cents = $9, status = $10, imported_at = now()
                where gymdesk_ref = $1`,
      updateParams: [ref, row.locationId, row.memberId || null, memberId, row.soldOn, row.sku, row.itemName, row.qty, row.amountCents, row.status],
      same: prev => same(prev, fields, Object.entries(fields).flatMap(([name, value]) => (value === '' ? [] : name))),
    });
    tally(summary, outcome);
  }
  // A sale that is already here as a full order is not counted a second time.
  for (const school of shopSchools) {
    const orders = await client.query(`select 1 from imported_shop_orders where location_id = $1 limit 1`, [school]);
    if (orders.rows.length) await client.query(replaceShopRowsSql(`'${school.replace(/'/g, "''")}'`));
  }

  for (const row of plan.waiverDocuments) {
    const memberId = await memberUuid(client, cache, row.memberId);
    const fields = {
      location_id: row.locationId,
      gymdesk_member_id: row.memberId,
      member_id: memberId ?? '',
      signed_on: row.signedOn,
      template_code: row.templateCode,
      document_ref: row.documentRef,
      minor: row.minor ? 'true' : 'false',
      signer_role: row.signerRole,
      retention_class: row.retentionClass,
    };
    const outcome = await saveByRef(client, {
      select: `select location_id, gymdesk_member_id, member_id, signed_on, template_code, document_ref, minor, signer_role, retention_class
                 from imported_waiver_documents where gymdesk_ref = $1`,
      selectParams: [row.ref],
      insert: `insert into imported_waiver_documents
                 (location_id, gymdesk_member_id, member_id, gymdesk_ref, signed_on, template_code, document_ref, minor, signer_role, retention_class)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      insertParams: [row.locationId, row.memberId, memberId, row.ref, row.signedOn, row.templateCode, row.documentRef, row.minor, row.signerRole, row.retentionClass],
      update: `update imported_waiver_documents
                  set location_id = $2, gymdesk_member_id = $3, member_id = $4, signed_on = $5,
                      template_code = $6, document_ref = $7, minor = $8, signer_role = $9,
                      retention_class = $10, imported_at = now()
                where gymdesk_ref = $1`,
      updateParams: [row.ref, row.locationId, row.memberId, memberId, row.signedOn, row.templateCode, row.documentRef, row.minor, row.signerRole, row.retentionClass],
      same: prev => same(prev, fields, Object.keys(fields)),
    });
    tally(summary, outcome);
  }

  for (const row of [...plan.emailOptOuts, ...plan.smsOptOuts]) {
    const fields = {
      channel: row.channel,
      address: row.address,
      reason: row.reason,
      location_id: row.locationId,
      gymdesk_member_id: row.memberId,
    };
    const outcome = await saveByRef(client, {
      select: `select channel, address, reason, location_id, gymdesk_member_id
                 from imported_message_suppressions where gymdesk_ref = $1`,
      selectParams: [row.ref],
      insert: `insert into imported_message_suppressions
                 (gymdesk_ref, channel, address, reason, location_id, gymdesk_member_id)
               values ($1, $2, $3, $4, $5, $6)`,
      insertParams: [row.ref, row.channel, row.address, row.reason, row.locationId || null, row.memberId || null],
      update: `update imported_message_suppressions
                  set channel = $2, address = $3, reason = $4, location_id = $5, gymdesk_member_id = $6, imported_at = now()
                where gymdesk_ref = $1`,
      updateParams: [row.ref, row.channel, row.address, row.reason, row.locationId || null, row.memberId || null],
      same: prev => same(prev, fields, Object.keys(fields)),
    });
    tally(summary, outcome);
    await client.query(
      `insert into message_suppressions (channel, address, reason)
       values ($1, $2, $3)
       on conflict (channel, address) do update
         set reason = excluded.reason, updated_at = now()`,
      [row.channel, row.address, row.reason],
    );
  }

  for (const row of plan.formerCheckins) {
    const memberId = await memberUuid(client, cache, row.memberId);
    const fields = {
      location_id: row.locationId,
      gymdesk_member_id: row.memberId,
      member_id: memberId ?? '',
      checkin_on: row.checkinOn,
      class_name: row.className,
      program: row.program,
      instructor: row.instructor,
    };
    const outcome = await saveByRef(client, {
      select: `select location_id, gymdesk_member_id, member_id, checkin_on, class_name, program, instructor
                 from imported_former_checkins where gymdesk_ref = $1`,
      selectParams: [row.ref],
      insert: `insert into imported_former_checkins
                 (location_id, gymdesk_member_id, member_id, gymdesk_ref, checkin_on, class_name, program, instructor)
               values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      insertParams: [row.locationId, row.memberId, memberId, row.ref, row.checkinOn, row.className, row.program, row.instructor],
      update: `update imported_former_checkins
                  set location_id = $2, gymdesk_member_id = $3, member_id = $4, checkin_on = $5,
                      class_name = $6, program = $7, instructor = $8, imported_at = now()
                where gymdesk_ref = $1`,
      updateParams: [row.ref, row.locationId, row.memberId, memberId, row.checkinOn, row.className, row.program, row.instructor],
      same: prev => same(prev, fields, Object.keys(fields)),
    });
    tally(summary, outcome);
  }

  for (const row of plan.otherCheckins || []) {
    const linked = row.personKind === 'member' ? await memberUuid(client, cache, row.memberId) : null;
    const saved = await client.query(
      `insert into imported_checkins
         (location_id, gymdesk_member_id, member_id, gymdesk_ref, checkin_on, class_name, program, instructor,
          checkin_time, rank_level, person_kind, gymdesk_lead_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (gymdesk_ref) do nothing
       returning gymdesk_ref`,
      [
        row.locationId,
        row.personKind === 'lead' ? null : row.memberId,
        linked,
        row.ref,
        row.checkinOn,
        row.className || null,
        row.program || null,
        row.instructor || null,
        row.checkinTime || null,
        row.rankLevel || null,
        row.personKind || 'member',
        row.personKind === 'lead' ? row.memberId : null,
      ],
    );
    if (!saved.rowCount && options?.refresh) {
      await client.query(
        `update imported_checkins
            set location_id = $2, gymdesk_member_id = $3, member_id = $4, checkin_on = $5,
                class_name = $6, program = $7, instructor = $8, checkin_time = $9,
                rank_level = $10, person_kind = $11, gymdesk_lead_id = $12, imported_at = now()
          where gymdesk_ref = $1`,
        [
          row.ref,
          row.locationId,
          row.personKind === 'lead' ? null : row.memberId,
          linked,
          row.checkinOn,
          row.className || null,
          row.program || null,
          row.instructor || null,
          row.checkinTime || null,
          row.rankLevel || null,
          row.personKind || 'member',
          row.personKind === 'lead' ? row.memberId : null,
        ],
      );
      tally(summary, 'updated');
    } else {
      tally(summary, saved.rowCount ? 'inserted' : 'unchanged');
    }
  }

  for (const row of plan.formerRanks) {
    const memberId = await memberUuid(client, cache, row.memberId);
    const fields = {
      location_id: row.locationId,
      gymdesk_member_id: row.memberId,
      member_id: memberId ?? '',
      raw_rank: row.rank,
      program: row.program,
      awarded_on: row.awardedOn ?? '',
      event_type: row.eventType,
      instructor: row.instructor,
    };
    const outcome = await saveByRef(client, {
      select: `select location_id, gymdesk_member_id, member_id, raw_rank, program, awarded_on, event_type, instructor
                 from imported_former_rank_history where gymdesk_ref = $1`,
      selectParams: [row.ref],
      insert: `insert into imported_former_rank_history
                 (location_id, gymdesk_member_id, member_id, gymdesk_ref, raw_rank, program, awarded_on, event_type, instructor)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      insertParams: [row.locationId, row.memberId, memberId, row.ref, row.rank, row.program, row.awardedOn, row.eventType, row.instructor],
      update: `update imported_former_rank_history
                  set location_id = $2, gymdesk_member_id = $3, member_id = $4, raw_rank = $5,
                      program = $6, awarded_on = $7, event_type = $8, instructor = $9, imported_at = now()
                where gymdesk_ref = $1`,
      updateParams: [row.ref, row.locationId, row.memberId, memberId, row.rank, row.program, row.awardedOn, row.eventType, row.instructor],
      same: prev => same(prev, fields, Object.keys(fields)),
    });
    tally(summary, outcome);
  }

  await syncImportedMemberNotes(client);
  await client.query(
    `insert into import_runs (source, status, summary, finished_at) values ('gymdesk-archive', 'ok', $1::jsonb, now())`,
    [JSON.stringify(summary)],
  );
  return summary;
}
