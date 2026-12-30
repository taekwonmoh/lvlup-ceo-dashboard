/**
 * One person's tournament sign-up: who they are here, what they agreed to, and where it is saved.
 *
 * The rules and the price are in tournament-rules.ts. This file reads the facts a price depends on
 * (plan and belt) from the CRM, so a page can never send them, and keeps the agreed price with the sign-up.
 */
import { loadStudents, type Student } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { loadPortalRanks, type PortalRank } from './member-portal-rank.ts';
import { guessCategory } from './membership-category.ts';
import type { Sql } from './query.ts';
import {
  BELT_NAMES, BELTS, eventNames, familyPriced, fromCents, groupsFor, levelFor, LEVEL_NAMES, priceEntry, rulesView, suggestGroup, WHO_NAMES, withFamilyPrice,
  type Belt, type Choice, type Level, type Line, type TournamentRules, type Who,
} from './tournament-rules.ts';

// ---------------------------------------------------------------------------
// The tournament of an event.
// ---------------------------------------------------------------------------

export type Partner = { id: string; name: string; startsOn: string | null };
/** `open`: the owner's switch. With it off, nobody signs up online and nothing falls back to the old price. */
export type Tournament = { rules: TournamentRules; open: boolean; partner: Partner | null };

/** SQL: one column for a query on `events`. Null for every event that is not an active tournament. */
export const TOURNAMENT_SQL = `(select jsonb_build_object('rules', t.rules, 'open', coalesce((select s.sign_up_on from tournament_settings s limit 1), false),
    'partner', (select jsonb_build_object('id', p.id, 'name', p.name, 'startsOn', p.starts_on) from events p
      where p.id = t.partner_event_id and p.published and p.cancelled_at is null and coalesce(p.starts_on, p.ends_on) > (now() at time zone 'America/Chicago')::date))
  from tournament_rules t where t.event_id = events.id and t.active) as tournament_rules`;

export function tournamentOf(row: Record<string, unknown>): Tournament | null {
  const saved = row.tournament_rules as Tournament | null | undefined;
  return saved?.rules ? saved : null;
}

type Priced = { memberPriceCents: number | null; nonMemberPriceCents: number | null; tiers: unknown[]; tournament?: Tournament | null };
/** The event with its lowest tournament price in place of the old one, so every screen and every older path knows that it costs money. */
export function withTournament<T extends Priced>(event: T, tournament: Tournament | null): T {
  if (!tournament) return event;
  const member = fromCents(tournament.rules, ['adp', 'member']);
  const visiting = fromCents(tournament.rules, ['visiting']);
  // Out of our region there is no price here at all, so nothing can be sold.
  const none = tournament.rules.paidTo === 'ata' ? null : 0;
  return { ...event, tournament, tiers: [], memberPriceCents: member ?? visiting ?? none, nonMemberPriceCents: visiting ?? member ?? none };
}

/** Out of our region: LVLUP takes no money and no sign-up for it. */
export const ataSite = () => new CrmError(409, 'ata_site', 'This tournament is out of our region. Register for it on the ATA site. Nothing was booked here.');

/** Said by every older way in, so nobody joins a tournament without picking events. */
export function pickEventsFirst(tournament: Tournament): CrmError {
  if (tournament.rules.paidTo === 'ata') return ataSite();
  return tournament.open
    ? new CrmError(409, 'pick_events', 'Pick the tournament events first. Nothing was booked. Refresh the page if you do not see them.')
    : new CrmError(409, 'call_school', 'Call the school to sign up for this tournament. Nothing was booked.');
}

// ---------------------------------------------------------------------------
// Who somebody is.
// ---------------------------------------------------------------------------

export type Facts = {
  who: Who;
  level: Level | null;
  /** 'tigers', a belt color, or null when the CRM has none. */
  belt: string | null;
  beltName: string | null;
  /** The CRM cannot say for sure, so staff look at it. */
  unsure: boolean;
  goNinja: boolean;
};

export function beltOf(rank: Pick<PortalRank, 'system' | 'rankKey'> | undefined): string | null {
  if (rank?.system === 'tigers' || rank?.system === 'mini_tigers') return 'tigers';
  const key = rank?.system === 'taekwondo' ? String(rank.rankKey || '') : '';
  if (/^bb\d$/.test(key)) return 'black';
  const belt = key === 'red_black' ? key : key.split('_')[0];
  return (BELTS as readonly string[]).includes(belt) ? belt : null;
}
export const beltLabel = (belt: string | null): string | null => (belt === 'tigers' ? 'Tigers' : belt === 'tiger_leaders' ? 'Tiger Leaders' : belt ? BELT_NAMES[belt as Belt] ?? null : null);

/** The groups and names of what a student is paying for today. A plan that ended says nothing here. */
function plansToday(student: Student | undefined, today: string) {
  const running = (student?.memberships || []).filter(row => !row.ended && !row.trial && (!row.endsOn || row.endsOn >= today));
  return {
    plans: running.flatMap(row => (row.nextPlan && row.changeOn && row.changeOn <= today ? [row.nextPlan] : row.plans)),
    unclear: running.some(row => row.unclear),
  };
}

const ADP = ['adp', 'legacy'];

/** Read from the CRM each time: the plan decides `who`, the belt decides the level. */
export async function studentFacts(db: Sql, rules: TournamentRules, memberIds: string[]): Promise<Map<string, Facts>> {
  const today = chicagoToday();
  const ranks = await loadPortalRanks(db, memberIds);
  const students = await loadStudents(db, memberIds, today, today);
  const rows = (await db.query(
    `select m.id::text as id, m.location_id, c.category from members m left join member_categories c on c.member_id = m.id where m.id = any($1::uuid[])`, [memberIds])).rows;
  return new Map(rows.map(row => {
    const id = String(row.id);
    const { plans, unclear } = plansToday(students.get(id), today);
    // What staff picked for the student wins over the plan names, as on the Memberships page.
    const chosen = row.category == null ? null : String(row.category);
    const named = plans.map(plan => plan.group ?? guessCategory(plan.name));
    const adp = chosen ? ADP.includes(chosen) : !unclear && named.some(one => !!one && ADP.includes(one));
    const kinds = [chosen, ...named, ...plans.map(plan => guessCategory(plan.name))];
    const own = beltOf(ranks.get(id)) ?? (kinds.some(one => one === 'mini_tigers' || one === 'tiger_leaders' || one === 'tigers') ? 'tigers' : null);
    // Tiger Leaders is a plan, not a belt. Only they spar among Tigers.
    const belt = own === 'tigers' && kinds.includes('tiger_leaders') ? 'tiger_leaders' : own;
    const goNinja = String(row.location_id).startsWith('goninja');
    return [id, { who: adp ? 'adp' as const : 'member' as const, level: levelFor(rules, belt), belt, beltName: beltLabel(belt), unsure: !belt || (!chosen && unclear), goNinja }];
  }));
}

/** Somebody from another school says their own belt. */
export function visitorFacts(rules: TournamentRules, rank: unknown): Facts | null {
  const belt = String(rank ?? '');
  const level = levelFor(rules, belt);
  // Tiger Leaders is an LVLUP plan. Nobody can say it about themselves.
  return level && level !== 'tiger_leaders' ? { who: 'visiting', level, belt, beltName: beltLabel(belt), unsure: false, goNinja: false } : null;
}

const beltChoices = (keys: readonly string[]) => keys.map(key => ({ key, name: beltLabel(key)! }));
export const BELT_CHOICES = beltChoices(['tigers', ...BELTS]);
/** For the staff roster, where a Tiger Leader is somebody else than a Tiger. */
export const ROSTER_BELTS = beltChoices(['tigers', 'tiger_leaders', ...BELTS]);

/** What a page shows for one person before anything is picked. */
export function personView(tournament: Tournament, facts: Facts, everyGroup = false) {
  const { rules, partner } = tournament;
  const groups = everyGroup ? rules.groups : groupsFor(rules, facts);
  return {
    ...rulesView(rules, groups, facts.who, partner), whoName: WHO_NAMES[facts.who], level: facts.level, levelName: facts.level ? LEVEL_NAMES[facts.level] : null,
    beltName: facts.beltName, suggested: suggestGroup(rules, facts), unsure: facts.unsure,
  };
}

// ---------------------------------------------------------------------------
// What they agreed to.
// ---------------------------------------------------------------------------

export type AgreedEntry = {
  groupKey: string; groupName: string; who: Who; level: Level | null; belt: string | null;
  events: string[]; eventNames: string[]; package: boolean; jerseySize: string | null;
  visitingSchool: string | null; birthDate: string | null;
  lines: Line[]; totalCents: number; keepCents: number; paidTo: 'lvlup' | 'host'; checkGroup: boolean; reason: string | null;
  /** The rules as they were, for a change later. Never sent to a page. */
  rules: TournamentRules;
  /** Set for a student who already paid for a package: what this payment adds to it. See tournament-paid.ts. */
  prepaid?: { id: string; covered: number; extras: number; fee: boolean };
};

export function choiceOf(value: unknown): Choice & { jerseySize: string | null } {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    group: String(raw.group ?? '').slice(0, 40),
    events: (Array.isArray(raw.events) ? raw.events : []).slice(0, 30).map(one => String(one).slice(0, 40)),
    package: raw.package === true,
    jerseySize: raw.jerseySize == null || raw.jerseySize === '' ? null : String(raw.jerseySize).slice(0, 20),
  };
}

/**
 * Price it and freeze it. `staff`: may use another group with a reason, and may leave the jersey size for later.
 * `family`: this person is, or is not, the third of their family (tournament-family.ts counts). It is kept in the
 * rules saved with the sign-up. Left out, the rules are used as they came, which is how a change keeps the price
 * somebody already has.
 */
export function agree(given: TournamentRules, facts: Facts, choice: ReturnType<typeof choiceOf>, more: {
  partner: Partner | null; staff?: { reason: string | null }; visitingSchool?: string | null; birthDate?: string | null; family?: boolean;
}): AgreedEntry {
  const rules = more.family == null ? given : withFamilyPrice(given, more.family && facts.who !== 'visiting');
  if (facts.goNinja) throw new CrmError(409, 'lvlup_only', 'Tournaments are for LVLUP students. Nothing was booked.');
  if (rules.paidTo === 'ata') throw ataSite();
  const outside = !groupsFor(rules, facts).some(group => group.key === choice.group) && rules.groups.some(group => group.key === choice.group);
  if (more.staff && outside && !more.staff.reason) {
    throw new CrmError(409, 'reason_required', 'That is not the group the CRM suggests. Write a short reason to use it anyway.');
  }
  if (choice.package && !more.partner) throw new CrmError(409, 'no_package', 'The package is not for sale right now. Pick one tournament.');
  const price = priceEntry(rules, facts, choice, !!more.staff);
  const jersey = choice.package && !!rules.package?.jersey;
  if (jersey && choice.jerseySize && !rules.package!.sizes.includes(choice.jerseySize)) throw new CrmError(409, 'pick_size', 'Pick a jersey size from the list.');
  if (jersey && !choice.jerseySize && !more.staff) throw new CrmError(409, 'pick_size', 'Pick a jersey size. The jersey is free with the package.');
  const events = rules.events.filter(event => choice.events.includes(event.key)).map(event => event.key);
  return {
    groupKey: choice.group, groupName: rules.groups.find(group => group.key === choice.group)!.name, who: facts.who, level: facts.level, belt: facts.belt,
    events, eventNames: eventNames(rules, events), package: choice.package, jerseySize: jersey ? choice.jerseySize : null,
    visitingSchool: more.visitingSchool ?? null, birthDate: more.birthDate ?? null,
    lines: price.lines, totalCents: price.totalCents, keepCents: price.keepCents, paidTo: rules.paidTo === 'host' ? 'host' : 'lvlup',
    checkGroup: facts.unsure || outside, reason: more.staff?.reason ?? null, rules,
  };
}

/** What this school takes now. Money for a host is only shown. */
export const dueHere = (entry: { totalCents: number; paidTo: string }): number => (entry.paidTo === 'host' ? 0 : entry.totalCents);

/** SQL: the columns entryFrom() reads, from `tournament_entries t`. */
export const ENTRY_COLUMNS = `t.registration_id::text as registration_id, t.group_key, t.group_name, t.who, t.level, t.belt, t.events, t.package, t.package_registration_id::text as other_date,
  t.pays, t.jersey_size, t.visiting_school, t.birth_date::text as birth_date, t.lines, t.total_cents, t.keep_cents, t.paid_to, t.rules, t.check_group, t.reason`;

export function entryFrom(row: Record<string, any>): AgreedEntry {
  const rules = row.rules as TournamentRules;
  return {
    groupKey: String(row.group_key), groupName: String(row.group_name), who: row.who as Who, level: row.level ?? null, belt: row.belt ?? null,
    events: row.events as string[], eventNames: eventNames(rules, row.events as string[]), package: row.package === true, jerseySize: row.jersey_size ?? null,
    visitingSchool: row.visiting_school ?? null, birthDate: row.birth_date ?? null, lines: row.lines, totalCents: Number(row.total_cents), keepCents: Number(row.keep_cents),
    paidTo: row.paid_to === 'host' ? 'host' : 'lvlup', checkGroup: row.check_group === true, reason: row.reason ?? null, rules,
  };
}

/** The part of an entry that is kept with a change, in the words staff see. */
export const slimEntry = (entry: AgreedEntry | null) =>
  entry && { group: entry.groupName, who: entry.who, events: entry.eventNames, jerseySize: entry.jerseySize, totalCents: entry.totalCents, keepCents: entry.keepCents, ...(familyPriced(entry.rules) ? { familyPrice: true } : {}) };

/** For a page or a receipt. The rules stay here. `familyPrice` is only there for somebody who has it. */
export function entryView({ rules, ...entry }: AgreedEntry) {
  return familyPriced(rules) ? { ...entry, familyPrice: true as const } : entry;
}

export async function saveEntry(db: Sql, registrationId: string, entry: AgreedEntry, more: { by: string | null; pays?: boolean; otherDate?: string | null; paidWith?: string }): Promise<void> {
  const pays = more.pays !== false;
  await db.query(
    `insert into tournament_entries (registration_id, group_key, group_name, who, level, belt, events, package, package_registration_id, pays, jersey_size,
                                     visiting_school, birth_date, lines, total_cents, keep_cents, paid_to, rules, check_group, reason, created_by)
     values ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $11, $12, $13::date, $14::jsonb, $15, $16, $17, $18::jsonb, $19, $20, $21)
     on conflict (registration_id) do update set group_key = excluded.group_key, group_name = excluded.group_name, who = excluded.who, level = excluded.level,
       belt = excluded.belt, events = excluded.events, package = excluded.package, package_registration_id = excluded.package_registration_id, pays = excluded.pays,
       jersey_size = excluded.jersey_size, visiting_school = excluded.visiting_school, birth_date = excluded.birth_date, lines = excluded.lines,
       total_cents = excluded.total_cents, keep_cents = excluded.keep_cents, paid_to = excluded.paid_to, rules = excluded.rules,
       check_group = excluded.check_group, reason = excluded.reason, updated_at = now()`,
    [registrationId, entry.groupKey, entry.groupName, entry.who, entry.level, entry.belt, entry.events, entry.package, more.otherDate ?? null, pays, entry.jerseySize,
      entry.visitingSchool, entry.birthDate, JSON.stringify(pays ? entry.lines : [{ label: `Paid with the package for ${more.paidWith}`, cents: 0 }]),
      pays ? entry.totalCents : 0, pays ? entry.keepCents : 0, entry.paidTo, JSON.stringify(entry.rules), entry.checkGroup, entry.reason, more.by]);
}

/**
 * The other date of a package. It holds no money of its own: the whole payment is on the first one, so a
 * refund there can never be given twice. Answers how many seats that date already had for them.
 */
export async function seatSecondDate(db: Sql, first: { registrationId: string; eventName: string }, eventId: string, entry: AgreedEntry, by: string | null): Promise<{ id: string; freed: number }> {
  const who = (await db.query(`select member_id, family_id, lead_id from event_registrations where id = $1`, [first.registrationId])).rows[0];
  const have = who.member_id ? (await db.query(
    `select id, status from event_registrations where event_id = $1 and member_id = $2 and status <> 'cancelled' order by status limit 1`, [eventId, who.member_id])).rows[0] : undefined;
  let id: string;
  if (have) {
    id = String(have.id);
    await db.query(`update event_registrations set status = 'registered', payment_status = coalesce(payment_status, 'free') where id = $1`, [id]);
  } else {
    id = String((await db.query(
      `insert into event_registrations (event_id, member_id, family_id, lead_id, status, amount_paid_cents, payment_status, registered_at)
       values ($1, $2, $3, $4, 'registered', 0, 'free', now()) returning id`, [eventId, who.member_id, who.family_id, who.lead_id])).rows[0].id);
  }
  await saveEntry(db, first.registrationId, entry, { by, otherDate: id });
  await saveEntry(db, id, entry, { by, pays: false, otherDate: first.registrationId, paidWith: first.eventName });
  return { id, freed: have?.status === 'registered' ? 1 : 0 };
}

/** Both dates of a package are held together and in one order, so two changes at the same moment wait for each other. */
export const lockEntries = (db: Sql, registrationId: string) => db.query(
  `select 1 from tournament_entries where registration_id = $1 or package_registration_id = $1 order by registration_id for update`, [registrationId]);

/** What the desk takes for each sign-up of a tournament. Null: nothing to take here. */
export async function entriesDue(db: Sql, eventId: string): Promise<Map<string, { amountCents: number } | null>> {
  const rows = (await db.query(
    `select t.registration_id::text as id, t.total_cents, t.paid_to from tournament_entries t join event_registrations r on r.id = t.registration_id where r.event_id = $1`, [eventId])).rows;
  return new Map(rows.map(row => {
    const cents = dueHere({ totalCents: Number(row.total_cents), paidTo: String(row.paid_to) });
    return [String(row.id), cents > 0 ? { amountCents: cents } : null];
  }));
}
