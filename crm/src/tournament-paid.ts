/**
 * Students who already paid for a tournament before the CRM: "Already paid, package".
 *
 * They bought the 2-tournament package in the old system. There is no order and no payment for it here, so
 * nothing of it is ever counted as income. An owner puts them on the list of the tournament, with what they
 * paid and what it covers: the group, and how many extra events. The family then picks the events. What is
 * covered costs $0. An extra event that is not covered is paid for in the ordinary event checkout, and only that.
 *
 * Behind tournament_paid_list. While it is off nobody is put on a list and families see nothing.
 */
import { LVLUP_SCHOOLS } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { deskEventPayments } from './desk-due.ts';
import { CrmError } from './errors.ts';
import { studentsBeingPaid } from './event-orders.ts';
import { lockEventForStaff } from './event-seats.ts';
import { featureOn } from './feature-flags.ts';
import { memberCanSeeEvent, type EventVisibilityRow } from './home-school.ts';
import { loadMoneyTaken, type MoneyTaken } from './money-back.ts';
import { schoolName } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { isUuid, type Sql } from './query.ts';
import {
  ENTRY_COLUMNS, entryFrom, personView, saveEntry, slimEntry, type AgreedEntry, type Facts, type Tournament,
} from './tournament-entries.ts';
import { eventNames, extraLines, feeCents, groupsFor, priceEntry, suggestGroup, usd, type TournamentGroup, type TournamentRules } from './tournament-rules.ts';

const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);

export const paidListOn = (db: Sql): Promise<boolean> => featureOn(db, 'tournament_paid_list');

export type Prepaid = {
  id: string;
  eventId: string;
  memberId: string;
  /** Their spot. Null when it was canceled. */
  registrationId: string | null;
  amountPaidCents: number;
  coversGroup: string;
  coversGroupName: string;
  /** Extra events the package covers, and the ones they paid for here since. */
  coversExtras: number;
  boughtExtras: number;
  /** What the school still has of what they paid here, and what went back of it. */
  boughtCents: number;
  backCents: number;
  feePaid: boolean;
  /** They paid the lower price for one event, whichever event it is. */
  oneEvent: boolean;
  note: string | null;
  /** The events they picked. Null: not yet. */
  picked: AgreedEntry | null;
};

type ExtraOrder = { attendees: Array<{ memberId: string | null; totalCents: number; feeCents: number; fixedCents?: number; entry?: { lines?: Array<{ cents: number }> } }>; total_cents: unknown; member_id: string; extras: unknown; fee: unknown };

/**
 * What one payment for extra events still pays for. A refund comes off the line of one person, so a sibling
 * on the same payment changes nothing here. An extra event counts only while the money for all of it is here.
 */
function stillPaid(order: ExtraOrder, back: MoneyTaken | undefined): { extras: number; fee: boolean; leftCents: number; backCents: number } {
  const mine = order.attendees.find(person => person.memberId === order.member_id);
  if (!mine) return { extras: 0, fee: false, leftCents: 0, backCents: 0 };
  // One payment line for each person who cost something, in the order they were signed up.
  const lineNo = order.attendees.filter(person => person.totalCents > 0).indexOf(mine) + 1;
  const paid = mine.totalCents - mine.feeCents;
  const own = (back?.lines ?? []).filter(line => line.lineNo === lineNo).reduce((sum, line) => sum + line.amountCents + line.taxCents, 0);
  const leftCents = Math.max(0, Math.min(paid - own, Number(order.total_cents) - (back?.cents ?? 0)));
  if (leftCents >= paid) return { extras: Number(order.extras), fee: order.fee === true, leftCents: paid, backCents: 0 };
  const priced = (mine.entry?.lines ?? []).filter(line => line.cents > 0);
  // The fee is the last line. A promo code made every other line smaller by the same part, and left the fee
  // alone. An order from before that rule has no fixedCents: there the fee got smaller with the rest.
  const fee = order.fee === true ? priced.pop() : undefined;
  const fixed = fee ? Math.min(Number(mine.fixedCents) || 0, fee.cents, paid) : 0;
  const share = (paid - fixed) / Math.max(1, priced.reduce((sum, line) => sum + line.cents, 0) + (fee && !fixed ? fee.cents : 0));
  let rest = leftCents;
  const fits = (cents: number, part = share) => { const cost = Math.round(cents * part); if (!cost || rest < cost) return false; rest -= cost; return true; };
  return { extras: priced.filter(line => fits(line.cents)).length, fee: !!fee && fits(fee.cents, fixed ? 1 : share), leftCents, backCents: paid - leftCents };
}

/** The students on the list of an event who still have their spot, or all of them with `gone`. */
export async function loadPrepaid(db: Sql, eventId: string, memberIds: string[] | null = null, more: { lock?: boolean; gone?: boolean } = {}): Promise<Map<string, Prepaid>> {
  const rows = (await db.query(
    `select p.id::text as prepaid_id, p.event_id::text as event_id, p.member_id::text as member_id, p.amount_paid_cents, p.covers_group, p.covers_group_name, p.covers_extras, p.one_event, p.note,
            r.id::text as spot, r.status as spot_status, ${ENTRY_COLUMNS}
       from tournament_prepaid p left join event_registrations r on r.id = p.registration_id left join tournament_entries t on t.registration_id = r.id
      where p.event_id = $1 and p.removed_at is null and ($2::uuid[] is null or p.member_id = any($2::uuid[])) order by p.created_at, p.id${more.lock ? ' for update of p' : ''}`, [eventId, memberIds])).rows
    .filter(row => more.gone || (row.spot && row.spot_status !== 'cancelled'));
  const orders = rows.length ? (await db.query(
    `select x.prepaid_id::text as id, x.extras, x.fee, p.member_id::text as member_id, o.attendees, o.total_cents,
            (select l.payment_ref::text from manual_payments l where l.claim_key = o.claim_key and l.entry_type = 'payment' limit 1) as payment_ref
       from tournament_prepaid_extras x join tournament_prepaid p on p.id = x.prepaid_id join event_orders o on o.id = x.order_id
      where x.prepaid_id = any($1::uuid[]) and o.status = 'paid'`, [rows.map(row => row.prepaid_id)])).rows : [];
  const taken = await loadMoneyTaken(db as unknown as Queryable, [...new Set(orders.map(row => row.payment_ref).filter(Boolean).map(String))]);
  const bought = orders.map(row => ({ id: String(row.id), ...stillPaid(row as unknown as ExtraOrder, taken.get(String(row.payment_ref))) }));
  return new Map(rows.map(row => {
    const own = bought.filter(one => one.id === row.prepaid_id);
    const here = row.spot && row.spot_status !== 'cancelled';
    return [String(row.member_id), {
      id: String(row.prepaid_id), eventId: String(row.event_id), memberId: String(row.member_id), registrationId: here ? String(row.spot) : null,
      amountPaidCents: Number(row.amount_paid_cents), coversGroup: String(row.covers_group), coversGroupName: String(row.covers_group_name), coversExtras: Number(row.covers_extras),
      boughtExtras: own.reduce((sum, one) => sum + one.extras, 0), boughtCents: own.reduce((sum, one) => sum + one.leftCents, 0), backCents: own.reduce((sum, one) => sum + one.backCents, 0), feePaid: own.some(one => one.fee),
      oneEvent: row.one_event === true,
      note: row.note == null ? null : String(row.note), picked: here && row.group_key ? entryFrom(row) : null,
    }];
  }));
}

/** Families may choose and change until this day, that day included. */
export function lastDay(chooseBy: string | null, startsOn: string | null): string | null {
  if (chooseBy) return chooseBy;
  if (!startsOn) return null;
  return new Date(Date.parse(startsOn + 'T12:00:00Z') - 86_400_000).toISOString().slice(0, 10);
}
export const picksOpen = (chooseBy: string | null, startsOn: string | null, today = chicagoToday()): boolean => {
  const last = lastDay(chooseBy, startsOn);
  return !last || today <= last;
};
export async function chooseBy(db: Sql, eventId: string): Promise<{ chooseBy: string | null; startsOn: string | null }> {
  const row = (await db.query(
    `select t.choose_by::text as choose_by, e.starts_on::text as starts_on from events e left join tournament_rules t on t.event_id = e.id where e.id = $1`, [eventId])).rows[0];
  return { chooseBy: row?.choose_by ?? null, startsOn: row?.starts_on ?? null };
}

// ---------------------------------------------------------------------------
// What is covered, and what is not.
// ---------------------------------------------------------------------------

/**
 * The group they compete in. It follows the belt they have now. Moved up a level since they paid: the package
 * still covers the new group, and the roster says to look.
 */
export function groupOf(rules: TournamentRules, facts: Facts, prepaid: Prepaid): TournamentGroup | undefined {
  const fits = groupsFor(rules, facts);
  const paid = rules.groups.find(group => group.key === prepaid.coversGroup);
  if (paid && fits.includes(paid)) return paid;
  return rules.groups.find(group => group.key === suggestGroup(rules, facts)) ?? paid ?? fits[0];
}

/** Their picks at the price that is left: $0 for what is covered, today's price for the rest. */
export function agreePaid(rules: TournamentRules, facts: Facts, prepaid: Prepaid, picks: string[], by: { reason?: string | null } = {}): AgreedEntry {
  const group = groupOf(rules, facts, prepaid);
  if (!group) throw refuse(409, 'no_group', 'There is no group for this student in this tournament. Nothing was saved.');
  // The same checks as for everybody: at least one event, and only events of the group.
  priceEntry(rules, facts, { group: group.key, events: picks, package: false }, true);
  const events = rules.events.filter(event => picks.includes(event.key)).map(event => event.key);
  if (prepaid.oneEvent) return agreeOne(rules, facts, prepaid, group, events, by.reason ?? null);
  const extras = extraLines(rules, group, facts.who, events).sort((a, b) => b.cents - a.cents);
  const covered = prepaid.coversExtras + prepaid.boughtExtras;
  const owed = extras.slice(covered).filter(line => line.cents > 0);
  // A fee next to extra events is once for each sign-up. With an extra event in the package it was in the package.
  // A fee that comes with the first event belongs to the sign-up they made before the CRM, so it is never added here.
  const fee = owed.length && rules.fee?.when === 'extras' && !prepaid.coversExtras && !prepaid.feePaid
    ? feeCents(rules, facts.who, owed.filter(line => !line.label.startsWith('Add-on')).length, events.length) : 0;
  const lines = [
    { label: `${group.name}, already paid with your package`, cents: 0 },
    ...extras.slice(0, covered).map(line => ({ label: `${line.label}, already paid`, cents: 0 })),
    ...owed.map(line => ({ label: line.label, cents: line.cents })),
    ...(fee ? [{ label: rules.fee!.name, cents: fee }] : []),
  ];
  return {
    groupKey: group.key, groupName: group.name, who: facts.who, level: facts.level, belt: facts.belt, events, eventNames: eventNames(rules, events),
    package: false, jerseySize: null, visitingSchool: null, birthDate: null, lines, totalCents: lines.reduce((sum, line) => sum + line.cents, 0),
    keepCents: 0, paidTo: 'lvlup', checkGroup: facts.unsure || group.key !== prepaid.coversGroup, reason: by.reason ?? null, rules,
    prepaid: { id: prepaid.id, covered, extras: owed.length, fee: fee > 0 },
  };
}

/** They paid the price of one event. Any one event is covered, also one that costs extra for others. A second one is refused. */
function agreeOne(rules: TournamentRules, facts: Facts, prepaid: Prepaid, group: TournamentGroup, events: string[], reason: string | null): AgreedEntry {
  const covered = 1 + prepaid.boughtExtras;
  if (events.length > covered) {
    throw refuse(409, 'one_event', `Only ${covered === 1 ? 'one event is' : `${covered} events are`} paid for this student. Nothing was saved. Pick ${covered === 1 ? 'one event' : `${covered} events`}, or send the school a message to add more.`);
  }
  return {
    groupKey: group.key, groupName: group.name, who: facts.who, level: facts.level, belt: facts.belt, events, eventNames: eventNames(rules, events),
    package: false, jerseySize: null, visitingSchool: null, birthDate: null, lines: [{ label: `${group.name}, one event, already paid with your package`, cents: 0 }], totalCents: 0,
    keepCents: 0, paidTo: 'lvlup', checkGroup: facts.unsure || group.key !== prepaid.coversGroup, reason, rules,
    prepaid: { id: prepaid.id, covered: prepaid.coversExtras + prepaid.boughtExtras, extras: 0, fee: false },
  };
}

/** They paid no more than the price for one event, and the list does not say so. With a second event somebody has to look. */
export function paidForOne(rules: TournamentRules, facts: Facts, prepaid: Prepaid): boolean {
  const group = groupOf(rules, facts, prepaid);
  const one = group?.oneEvent?.who.includes(facts.who) ? group.oneEvent : null;
  if (!one || prepaid.oneEvent || prepaid.coversExtras) return false;
  // The third person of a family paid less for the whole group, not the price of one event.
  if (rules.family && group!.family && [group!.family.oneCents, group!.family.packageCents].includes(prepaid.amountPaidCents)) return false;
  const full = one.packageCents != null && group!.packageCents != null ? group!.packageCents : group!.oneCents;
  return prepaid.amountPaidCents <= (one.packageCents ?? one.oneCents) && prepaid.amountPaidCents < full;
}

/** What the page of the family gets for one student who already paid. */
export function paidView(tournament: Tournament, facts: Facts, prepaid: Prepaid, days: { chooseBy: string | null; startsOn: string | null }) {
  const { rules } = tournament;
  const view = personView({ ...tournament, partner: null }, facts, true);
  const group = groupOf(rules, facts, prepaid);
  // Only a fee next to extra events can still be owed by somebody who paid for a package before the CRM.
  const feeDone = prepaid.coversExtras > 0 || prepaid.feePaid || rules.fee?.when !== 'extras';
  return {
    ...view, groups: view.groups.filter(one => one.key === group?.key).map(one => ({ ...one, oneEvent: null, packageCents: null })), suggested: group?.key ?? null, package: null, fee: feeDone ? null : view.fee,
    prepaid: {
      covers: prepaid.coversExtras + prepaid.boughtExtras, ...(prepaid.oneEvent ? { oneEvent: true as const } : {}), chosen: !!prepaid.picked, events: prepaid.picked?.events ?? [], eventNames: prepaid.picked?.eventNames ?? [],
      chooseBy: lastDay(days.chooseBy, days.startsOn), open: picksOpen(days.chooseBy, days.startsOn),
    },
  };
}

export const picksClosed = (day: string | null) => refuse(409, 'picks_closed',
  `The last day to choose events was ${day ? dayWords(day) : 'before the tournament'}. Nothing was changed. Send the school a message and ask.`);
export const dayWords = (day: string): string => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });

// ---------------------------------------------------------------------------
// Saving what they picked.
// ---------------------------------------------------------------------------

/** The events are saved with the spot at $0: the package paid for them, and an extra payment is kept with its order. */
export async function savePicks(client: Sql, prepaid: Prepaid, entry: AgreedEntry, by: string | null, reason = 'The family chose again'): Promise<void> {
  if (!prepaid.registrationId) throw refuse(409, 'not_on_roster', 'This spot was canceled. Nothing was saved. Send the school a message.');
  const { prepaid: _, ...kept } = entry;
  const before = prepaid.picked;
  const same = before && before.groupKey === entry.groupKey && before.events.join() === entry.events.join();
  await saveEntry(client, prepaid.registrationId, {
    ...kept, totalCents: 0, keepCents: 0,
    lines: entry.lines.filter(line => !line.cents || line.label !== entry.rules.fee?.name).map(line => ({ label: line.cents ? `${line.label}, already paid` : line.label, cents: 0 })),
  }, { by });
  if (before && !same) {
    await client.query(
      `insert into tournament_entry_changes (registration_id, before, after, reason, owed_cents, changed_by) values ($1, $2::jsonb, $3::jsonb, $4, 0, $5)`,
      [prepaid.registrationId, JSON.stringify(slimEntry(before)), JSON.stringify(slimEntry({ ...entry, totalCents: 0 })), reason, by || 'unknown']);
  }
}

// ---------------------------------------------------------------------------
// The list an owner puts in.
// ---------------------------------------------------------------------------

export const LIST_COLUMNS = ['Student', 'School', 'Amount paid', 'Paid as', 'Extra events', 'Note'] as const;
const MAX_ROWS = 300;

export type ListRow = { row: number; name: string; school: string; amount: string; paidAs: string; extras: string; note: string };
export type Wanted = { amountPaidCents: number; group: TournamentGroup; oneEvent: boolean; extras: number; note: string | null };
export type ListState = 'add' | 'on_list' | 'other_numbers' | 'canceled' | 'no_match' | 'more_than_one' | 'twice' | 'checking' | 'paid_here' | 'signed_up_here' | 'fix';
export type ListResult = {
  row: number; name: string; state: ListState; message: string;
  memberId: string | null; student: string | null; school: string | null;
  amountPaidCents: number | null; groupName: string | null; extras: number | null; note: string | null;
};

/** One line of a spreadsheet: commas or tabs, with quotes when a cell has a comma in it. */
function cells(line: string, by: string): string[] {
  const out: string[] = [];
  let text = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { text += '"'; i += 1; } else if (ch === '"') quoted = false; else text += ch;
    } else if (ch === '"' && !text.trim()) { quoted = true; text = ''; } else if (ch === by) { out.push(text.trim()); text = ''; } else text += ch;
  }
  out.push(text.trim());
  return out;
}
const plain = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim();
const letters = (value: string) => plain(value).replace(/\band\b/g, '').replace(/[^a-z0-9]/g, '');

/** The words an owner pasted. The first line has to name the columns, so a wrong column is never read as money. */
export function readList(value: unknown): ListRow[] {
  const text = String(value ?? '').replace(/^\ufeff/, '');
  if (text.length > 60_000) throw refuse(400, 'too_long', 'That list is too long. Send it in parts.');
  if (/\d(?:[ -]?\d){12,}/.test(text)) throw refuse(400, 'card_not_allowed', 'Card numbers are not accepted here. Take the long numbers out.');
  const lines = text.split(/\r\n|\r|\n/).map((line, index) => ({ line, row: index + 1 })).filter(one => one.line.replace(/[,\t\s"]/g, ''));
  if (!lines.length) throw refuse(400, 'empty_list', 'Paste the list first.');
  const by = lines[0].line.includes('\t') ? '\t' : ',';
  const head = cells(lines[0].line, by).map(letters);
  const at = (...names: string[]) => head.findIndex(name => names.includes(name));
  const where = { name: at('student', 'name', 'studentname'), school: at('school', 'location'), amount: at('amountpaid', 'amount', 'paid'), paidAs: at('paidas', 'group'), extras: at('extraevents', 'extras'), note: at('note', 'notes') };
  if (where.name < 0 || where.amount < 0 || where.paidAs < 0 || where.extras < 0) {
    throw refuse(400, 'bad_columns', `The first line has to name the columns: ${LIST_COLUMNS.join(', ')}. School and Note may be left out.`);
  }
  const rows = lines.slice(1);
  if (!rows.length) throw refuse(400, 'empty_list', 'There is no student under the first line.');
  if (rows.length > MAX_ROWS) throw refuse(400, 'too_long', `Send ${MAX_ROWS} students or fewer at a time.`);
  return rows.map(({ line, row }) => {
    const all = cells(line, by);
    const cell = (index: number) => (index < 0 ? '' : all[index] ?? '').replace(/\s+/g, ' ').trim();
    return { row, name: cell(where.name), school: cell(where.school), amount: cell(where.amount), paidAs: cell(where.paidAs), extras: cell(where.extras), note: cell(where.note) };
  });
}

/** What somebody can have paid as: each group, and a group with a lower price for one event a second time. */
export function paidAsChoices(rules: TournamentRules): Array<{ key: string; name: string; group: TournamentGroup; oneEvent: boolean; extras: number }> {
  return rules.groups.flatMap(group => [
    { key: group.key, name: group.name, group, oneEvent: false, extras: group.extras.length },
    ...(group.oneEvent ? [{ key: `${group.key}:one`, name: oneName(group.name), group, oneEvent: true, extras: 0 }] : []),
  ]);
}
/** With no comma in it, so it can be typed in a list with commas. */
export const oneName = (group: string): string => `${group} (one event)`;

/** The numbers of one student, checked. The answer is a sentence when something is wrong. */
export function wantedFrom(rules: TournamentRules, input: { amount: unknown; paidAs: unknown; extras: unknown; note: unknown }): Wanted | string {
  const amount = String(input.amount ?? '').replace(/[$,\s]/g, '');
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(amount)) return 'Write the amount paid, like 80.00.';
  const amountPaidCents = Math.round(Number(amount) * 100);
  if (amountPaidCents > 100_000) return 'The amount paid is more than $1,000. Check it.';
  const said = letters(String(input.paidAs ?? ''));
  const choices = paidAsChoices(rules);
  const paidAs = choices.find(one => one.key === input.paidAs) ?? choices.find(one => letters(one.name) === said);
  if (!paidAs) return `“Paid as” has to be one of: ${choices.map(one => one.name).join(', ')}.`;
  const { group, oneEvent } = paidAs;
  const count = String(input.extras ?? '').trim() || '0';
  if (!/^\d{1,2}$/.test(count)) return 'Write how many extra events are paid, like 0 or 2.';
  const extras = Number(count);
  if (oneEvent && extras) return `${paidAs.name} is one event and no more. Write 0 extra events, or write ${group.name}.`;
  if (extras > group.extras.length) return `${group.name} has ${group.extras.length || 'no'} extra events, so ${extras} cannot be right.`;
  const note = String(input.note ?? '').replace(/\s+/g, ' ').trim();
  if (note.length > 300 || /\d(?:[ -]?\d){11,}/.test(note)) return 'Keep the note under 300 letters, with no card number.';
  return { amountPaidCents, group, oneEvent, extras, note: note || null };
}

function schoolId(value: string): string | null {
  const said = letters(value);
  return LVLUP_SCHOOLS.find(id => said === id || said === letters(schoolName(id))) ?? (said === 'eastmadison' ? 'eastmad' : null);
}

const ACTIVE = ['active', 'trial', 'on_hold', 'hold', 'frozen', 'paused'];
/** Somebody who left can still have a spot that is paid. The roster and the message say it next to the name. */
export const isActive = (status: unknown): boolean => ACTIVE.includes(String(status));
type Found = { id: string; name: string; school: string; active: boolean };

async function findStudents(db: Sql, names: string[]): Promise<Map<string, Found[]>> {
  const out = new Map<string, Found[]>();
  if (!names.length) return out;
  const rows = (await db.query(
    `select id::text as id, first_name, last_name, preferred_name, location_id, status from members where location_id = any($1::text[])`, [[...LVLUP_SCHOOLS]])).rows;
  const wanted = new Set(names.map(plain));
  for (const row of rows) {
    const last = String(row.last_name ?? '');
    const full = `${row.first_name ?? ''} ${last}`.trim();
    const keys = new Set([plain(full), row.preferred_name ? plain(`${row.preferred_name} ${last}`) : '']);
    for (const key of keys) if (key && wanted.has(key)) out.set(key, [...(out.get(key) ?? []), { id: String(row.id), name: full, school: String(row.location_id), active: isActive(row.status) }]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The same student twice: on the list, and signed up as a guest on the public link.
// ---------------------------------------------------------------------------

export const sameName = plain;

/** The guests signed up for an event, by name. Only a name, so it is a reason to look and never proof. */
export async function guestNames(db: Sql, eventId: string): Promise<Set<string>> {
  const rows = (await db.query(
    `select coalesce(nullif(btrim(l.child_name), ''), l.guardian_name) as name from event_registrations r join leads l on l.id = r.lead_id
      where r.event_id = $1 and r.member_id is null and r.status <> 'cancelled'`, [eventId])).rows;
  return new Set(rows.map(row => plain(String(row.name ?? ''))).filter(Boolean));
}
const GUEST_TOO = 'A guest with this name signed up on the public link already. Check that it is not the same person.';

/** On the public link: the name and the email are both those of a student who already paid for one of these dates. */
export async function alreadyPaidGuest(db: Sql, eventIds: string[], email: string | null, names: string[]): Promise<string | null> {
  if (!email || !(await paidListOn(db))) return null;
  const rows = (await db.query(
    `select m.first_name, m.last_name, m.preferred_name from tournament_prepaid p join event_registrations r on r.id = p.registration_id and r.status <> 'cancelled' join members m on m.id = p.member_id
      where p.event_id = any($1::uuid[]) and p.removed_at is null and (
        exists (select 1 from members own where (own.id = m.id or own.family_id = m.family_id) and lower(btrim(own.email)) = lower($2))
        or exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id and lower($2) in (lower(btrim(g.email)), lower(btrim(g.secondary_email)), lower(btrim(g.email_2)))))`,
    [eventIds, email])).rows;
  const known = new Set(rows.flatMap(row => [row.first_name, row.preferred_name].filter(Boolean).map(first => plain(`${first} ${row.last_name ?? ''}`))));
  return names.find(name => known.has(plain(name))) ?? null;
}

/** Whether a student can go on the list now, and why not. */
async function standing(db: Sql, eventId: string, memberIds: string[]) {
  const list = await loadPrepaid(db, eventId, memberIds, { gone: true });
  const rows = memberIds.length ? (await db.query(
    `select r.id::text as id, r.member_id::text as member_id, r.status, r.source, r.order_id, r.amount_paid_cents, t.registration_id is not null as picked, coalesce(t.package, false) as package, coalesce(t.total_cents, 0) as total_cents
       from event_registrations r left join tournament_entries t on t.registration_id = r.id
      where r.event_id = $1 and r.member_id = any($2::uuid[]) and r.status <> 'cancelled' order by r.status`, [eventId, memberIds])).rows : [];
  const desk = await deskEventPayments(db as unknown as Queryable, rows.map(row => String(row.id)));
  const paying = await studentsBeingPaid(db as unknown as Queryable, eventId, memberIds);
  return (memberId: string): { prepaid: Prepaid | undefined; spot: { id: string; status: string } | null; stop: { state: ListState; message: string } | null } => {
    const prepaid = list.get(memberId);
    const row = rows.find(one => String(one.member_id) === memberId);
    const spot = row ? { id: String(row.id), status: String(row.status) } : null;
    // On the list with a spot: this is that spot. An old line whose spot was canceled says nothing about a new sign-up.
    if (!prepaid?.registrationId && paying.has(memberId)) return { prepaid, spot, stop: { state: 'checking', message: 'A payment is still being checked. Not added.' } };
    if (prepaid?.registrationId || !row) return { prepaid, spot, stop: null };
    const kept = desk.get(String(row.id))?.keptCents ?? 0;
    if (row.order_id || kept > 0) {
      const cents = kept || Number(row.amount_paid_cents) || 0;
      return { prepaid, spot, stop: { state: 'paid_here', message: `${prepaid ? 'Was on the list, and signed up again. ' : ''}Paid ${cents ? `${usd(cents)} ` : ''}for this tournament here in the CRM already. Not added.` } };
    }
    if (row.package) return { prepaid, spot, stop: { state: 'signed_up_here', message: 'Has a package from the CRM already. Not added.' } };
    if (row.picked && Number(row.total_cents) > 0) return { prepaid, spot, stop: { state: 'signed_up_here', message: 'Signed up here and not paid yet. Cancel that sign-up first, then add them.' } };
    return { prepaid, spot, stop: null };
  };
}

const sameNumbers = (have: Prepaid, want: Wanted) => have.amountPaidCents === want.amountPaidCents && have.coversGroup === want.group.key && have.oneEvent === want.oneEvent && have.coversExtras === want.extras && (have.note ?? '') === (want.note ?? '');
const inWords = (cents: number, group: string, extras: number) => `${usd(cents)}, ${group}, ${extras === 0 ? 'no extra events' : extras === 1 ? '1 extra event' : `${extras} extra events`}`;

/** The amount is what one event costs in this group, and the line does not say so. */
const looksLikeOne = ({ group, oneEvent, extras, amountPaidCents }: Wanted): boolean =>
  !!group.oneEvent && !oneEvent && !extras && amountPaidCents === (group.oneEvent.packageCents ?? group.oneEvent.oneCents);

/** Which families an event is for. */
export const eventHost = async (db: Sql, eventId: string): Promise<EventVisibilityRow | undefined> =>
  (await db.query(`select location_id, all_schools, brand, show_in_lvlup_member_portal from events where id = $1`, [eventId])).rows[0] as EventVisibilityRow | undefined;
const CANNOT_SEE = 'Their family cannot see this tournament: it is for one school only. Press Edit on the event and pick All LVLUP schools under Visibility.';

/** Looks at every line and writes nothing. */
export async function checkList(db: Sql, eventId: string, rules: TournamentRules, rows: ListRow[]): Promise<Array<ListResult & { wanted?: Wanted }>> {
  const found = await findStudents(db, rows.map(row => row.name));
  const one = (row: ListRow): { student: Found | null; stop: { state: ListState; message: string } | null } => {
    if (!row.name) return { student: null, stop: { state: 'fix', message: 'Write the name of the student.' } };
    const school = row.school ? schoolId(row.school) : null;
    if (row.school && !school) return { student: null, stop: { state: 'fix', message: `“${row.school}” is not an LVLUP school. Write Waunakee, East Madison, Verona, or DeForest.` } };
    const all = found.get(plain(row.name)) ?? [];
    const here = all.filter(student => !school || student.school === school);
    const active = here.filter(student => student.active);
    const pick = active.length ? active : here;
    if (pick.length === 1) return { student: pick[0], stop: null };
    if (!pick.length) return { student: null, stop: { state: 'no_match', message: all.length ? `Not at ${schoolName(school!)}. There is one at ${[...new Set(all.map(student => schoolName(student.school)))].join(' and ')}. Check the school.` : 'Nobody has this name. Check how it is written, or add the student by hand below.' } };
    return { student: null, stop: { state: 'more_than_one', message: `${pick.length} students have this name${school ? '' : ' (' + [...new Set(pick.map(student => schoolName(student.school)))].join(', ') + ')'}. ${school || pick.every(student => student.school === pick[0].school) ? 'Add the right one by hand below.' : 'Write the school.'}` } };
  };
  const matched = rows.map(row => ({ row, ...one(row) }));
  const look = await standing(db, eventId, [...new Set(matched.flatMap(item => (item.student ? [item.student.id] : [])))]);
  const host = await eventHost(db, eventId);
  const guests = await guestNames(db, eventId);
  const seen = new Set<string>();
  return matched.map(({ row, student, stop }) => {
    const wanted = wantedFrom(rules, row);
    const base = {
      row: row.row, name: row.name, memberId: student?.id ?? null, student: student?.name ?? null, school: student ? schoolName(student.school) : null,
      amountPaidCents: typeof wanted === 'string' ? null : wanted.amountPaidCents, groupName: typeof wanted === 'string' ? null : wanted.oneEvent ? oneName(wanted.group.name) : wanted.group.name, extras: typeof wanted === 'string' ? null : wanted.extras,
      note: typeof wanted === 'string' ? null : wanted.note,
    };
    if (stop) return { ...base, ...stop };
    if (seen.has(student!.id)) return { ...base, state: 'twice' as const, message: 'This student is in the list twice. Only the first line counts.' };
    seen.add(student!.id);
    if (typeof wanted === 'string') return { ...base, state: 'fix' as const, message: wanted };
    const now = look(student!.id);
    if (now.stop) return { ...base, ...now.stop };
    if (now.prepaid) {
      const have = now.prepaid;
      if (!have.registrationId) return { ...base, state: 'canceled' as const, message: 'Was on the list, and the spot was canceled. Not added again. Add them by hand if they come after all.' };
      if (sameNumbers(have, wanted)) return { ...base, state: 'on_list' as const, message: 'Already on the list. Nothing changes.' };
      return { ...base, state: 'other_numbers' as const, message: `Already on the list with ${inWords(have.amountPaidCents, have.oneEvent ? oneName(have.coversGroupName) : have.coversGroupName, have.coversExtras)}. Not changed. Change it on the roster.` };
    }
    return {
      ...base, state: 'add' as const, wanted,
      message: [now.spot ? 'On the roster already. Will be marked as already paid.' : `Will be added to the roster.${student!.active ? '' : ' Not an active student now.'}`,
        host && !memberCanSeeEvent({ locationId: student!.school }, host) ? CANNOT_SEE : '', guests.has(plain(row.name)) || guests.has(plain(student!.name)) ? GUEST_TOO : '', looksLikeOne(wanted) ? `${usd(wanted.amountPaidCents)} is the price for one event. If they paid for one event, write ${oneName(wanted.group.name)}.` : ''].filter(Boolean).join(' '),
    };
  });
}

/** Put one student on the list and on the roster. The event has to be locked by the caller. Never an order, a charge, or income. */
async function put(client: Sql, eventId: string, memberId: string, want: Wanted, by: string | null): Promise<void> {
  const spot = (await client.query(
    `select id::text as id, status, source, payment_status from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled' order by status limit 1 for update`, [eventId, memberId])).rows[0];
  let id = spot ? String(spot.id) : '';
  if (!spot) {
    const made = (await client.query(
      `insert into event_registrations (event_id, member_id, family_id, status, amount_paid_cents, payment_status, registered_at)
       select $1, m.id, m.family_id, 'registered', 0, 'free', now() from members m where m.id = $2 returning id::text as id`, [eventId, memberId])).rows[0];
    if (!made) throw refuse(404, 'member_not_found', 'That student was not found.');
    id = String(made.id);
  } else {
    // An old sign-up keeps what was copied from the old system.
    await client.query(`update event_registrations set status = 'registered', payment_status = case when source is null then coalesce(payment_status, 'free') else payment_status end where id = $1`, [id]);
  }
  if (spot?.status !== 'registered') await client.query(`update events set registered = coalesce(registered, 0) + 1 where id = $1`, [eventId]);
  await client.query(
    `insert into tournament_prepaid (event_id, member_id, registration_id, amount_paid_cents, covers_group, covers_group_name, covers_extras, note, added_by, one_event)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (event_id, member_id) where removed_at is null do update set registration_id = excluded.registration_id, amount_paid_cents = excluded.amount_paid_cents,
       covers_group = excluded.covers_group, covers_group_name = excluded.covers_group_name, covers_extras = excluded.covers_extras, one_event = excluded.one_event, note = excluded.note, updated_at = now()`,
    [eventId, memberId, id, want.amountPaidCents, want.group.key, want.group.name, want.extras, want.note, by, want.oneEvent]);
}

/** Save the lines that say "Will be added". `expected` is that number on the screen, so a list that changed is shown again first. */
export async function saveList(client: Sql, eventId: string, rules: TournamentRules, rows: ListRow[], expected: unknown, by: string | null): Promise<ListResult[]> {
  await lockEventForStaff(client, eventId);
  const checked = await checkList(client, eventId, rules, rows);
  const add = checked.filter(row => row.state === 'add');
  if (Number(expected) !== add.length || expected == null) throw refuse(409, 'list_changed', 'The roster changed since you looked at this list. Nothing was saved. Check the list again.');
  for (const row of add) await put(client, eventId, row.memberId!, row.wanted!, by);
  return checked.map(({ wanted: _, ...row }) => row);
}

/** One student, from the page. Also changes the numbers of somebody who is on the list. */
export async function saveOne(client: Sql, eventId: string, rules: TournamentRules, memberId: string, input: { amount: unknown; paidAs: unknown; extras: unknown; note: unknown }, by: string | null): Promise<{ added: boolean; warning: string | null }> {
  if (!isUuid(memberId)) throw refuse(400, 'pick_student', 'Pick a student first.');
  const want = wantedFrom(rules, input);
  if (typeof want === 'string') throw refuse(400, 'bad_numbers', want);
  const student = (await client.query(`select first_name, last_name, preferred_name, location_id from members where id = $1`, [memberId])).rows[0];
  if (!student || !(LVLUP_SCHOOLS as readonly string[]).includes(String(student.location_id))) throw refuse(404, 'member_not_found', 'That student was not found at an LVLUP school.');
  await lockEventForStaff(client, eventId);
  const now = (await standing(client, eventId, [memberId]))(memberId);
  if (now.stop) throw refuse(409, now.stop.state, now.stop.message);
  await put(client, eventId, memberId, want, by);
  const host = await eventHost(client, eventId);
  const added = !now.prepaid?.registrationId;
  const guests = added ? await guestNames(client, eventId) : new Set<string>();
  const twice = [student.first_name, student.preferred_name].filter(Boolean).some(first => guests.has(plain(`${first} ${student.last_name ?? ''}`)));
  return { added, warning: [host && !memberCanSeeEvent({ locationId: String(student.location_id) }, host) ? CANNOT_SEE : '', twice ? GUEST_TOO : ''].filter(Boolean).join(' ') || null };
}

/** Off the list. The spot on the roster stays and is not paid any more, so staff cancel it or take the payment. */
export async function takeOff(client: Sql, eventId: string, memberId: string, by: string | null): Promise<void> {
  await lockEventForStaff(client, eventId);
  const prepaid = (await loadPrepaid(client, eventId, [memberId], { lock: true, gone: true })).get(memberId);
  if (!prepaid) throw refuse(404, 'not_on_list', 'This student is not on the list.');
  if (prepaid.boughtCents) throw refuse(409, 'paid_here', prepaid.backCents ? `${usd(prepaid.boughtCents)} of what they paid here for extra events is still here. Refund that in Billing first.`
    : `They paid ${usd(prepaid.boughtCents)} here for ${prepaid.boughtExtras === 1 ? 'an extra event' : 'extra events'}. Refund that in Billing first.`);
  await client.query(`update tournament_prepaid set removed_at = now(), removed_by = $2 where id = $1`, [prepaid.id, by]);
  if (!prepaid.registrationId) return;
  await client.query(`delete from tournament_entries where registration_id = $1`, [prepaid.registrationId]);
  await client.query(`update event_registrations set payment_status = null where id = $1 and source is null and order_id is null and payment_status = 'free'`, [prepaid.registrationId]);
}

/** guardianOnly: this login may not choose for that student, so the page says who can. */
export type FamilyPaid = { memberId: string; name: string; chosen: boolean; eventNames: string[]; chooseBy: string | null; open: boolean; guardianOnly?: true };
/** For a family's own list of events: which of their students already paid, by event. */
export async function familyPrepaid(db: Sql, eventIds: string[], memberIds: string[]): Promise<Map<string, FamilyPaid[]>> {
  const out = new Map<string, FamilyPaid[]>();
  if (!eventIds.length || !memberIds.length || !(await paidListOn(db))) return out;
  const rows = (await db.query(
    `select p.event_id::text as event_id, p.member_id::text as member_id, btrim(concat_ws(' ', coalesce(nullif(m.preferred_name, ''), m.first_name), m.last_name)) as name,
            t.events, t.rules, r2.choose_by::text as choose_by, e.starts_on::text as starts_on
       from tournament_prepaid p join event_registrations r on r.id = p.registration_id and r.status <> 'cancelled' join members m on m.id = p.member_id join events e on e.id = p.event_id
       join tournament_rules r2 on r2.event_id = p.event_id and r2.active left join tournament_entries t on t.registration_id = r.id
      where p.removed_at is null and p.event_id = any($1::uuid[]) and p.member_id = any($2::uuid[]) order by name`, [eventIds, memberIds])).rows;
  for (const row of rows) {
    out.set(String(row.event_id), [...(out.get(String(row.event_id)) ?? []), {
      memberId: String(row.member_id), name: String(row.name), chosen: !!row.events, eventNames: row.events ? eventNames(row.rules as TournamentRules, row.events as string[]) : [],
      chooseBy: lastDay(row.choose_by ?? null, row.starts_on ?? null), open: picksOpen(row.choose_by ?? null, row.starts_on ?? null),
    }]);
  }
  return out;
}
