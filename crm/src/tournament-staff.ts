/**
 * Tournaments for staff: the rules of one event, signing people up, changes, and the roster.
 *
 *   GET  /v1/tournaments                                 is sign-up on, and which events are tournaments
 *   POST /v1/tournaments/switch                          { on }  owners only
 *   GET  /v1/events/:id/tournament                       the rules, the ready-made sets, and last time's
 *   PUT  /v1/events/:id/tournament                       { version, active, rules, partnerEventId }
 *   POST /v1/events/:id/tournament/quote                 { memberId | guest, entry?, plan?, familyPrice? }  writes nothing
 *   POST /v1/events/:id/tournament/sign-up               { memberId | guest, entry, reason?, plan?, familyPrice?, waitlist? }
 *   GET  /v1/events/:id/tournament/roster                who competes in what, and the counts
 *   POST /v1/events/:id/tournament/entries/:signUp       { entry, reason, plan?, familyPrice?, preview? }
 *   POST /v1/events/:id/tournament/entries/:signUp/handled  { owedCents }  the difference on the screen was collected or given back
 *   POST /v1/events/:id/tournament/choose-by             { day }  the last day families may choose their events
 *   POST /v1/events/:id/tournament/paid/check            { list }  "Already paid, package": what every line would do. Writes nothing
 *   POST /v1/events/:id/tournament/paid/save             { list, adding }  owners only
 *   POST /v1/events/:id/tournament/paid/student          { memberId, amount, paidAs, extras, note }  owners only: add one, or change one
 *   POST /v1/events/:id/tournament/paid/:memberId/off    owners only: off the list, the spot stays
 *   POST /v1/events/:id/tournament/notice/check          "Choose your events": the words, the families, the count. Writes nothing
 *   POST /v1/events/:id/tournament/notice/send           { sendId, token, confirm }
 *
 * Nothing here charges or refunds. Only notice/send sends something, and only behind its switch. The price of a change is shown as a difference, and
 * a person takes it at the register or refunds it in Billing.
 *
 * `familyPrice`: the lower price for the third person of a family. Left out, the CRM counts (tournament-family.ts)
 * for a new sign-up, and a change keeps what the person has. Staff can say true or false, with a reason when it is
 * not what the CRM counts: a brother or sister on another family account, or one the old system gave it to.
 *
 * Changing the rules never changes what somebody already agreed to. A change to one sign-up is priced
 * with the rules saved with it, so only what changed makes a difference.
 */
import { assertStaff, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';
import { isLvlupSchool, LVLUP_SCHOOLS } from './class-access.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { eventRegistrationEnabled, handleEventRegistration, type EventRegistrationEnv } from './event-registration-staff.ts';
import { finishOrdersFor, studentsBeingPaid } from './event-orders.ts';
import type { Queryable } from './payment-link.ts';
import { lockEventForStaff } from './event-seats.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';
import {
  agree, beltLabel, beltOf, BELT_CHOICES, ROSTER_BELTS, choiceOf, dueHere, ENTRY_COLUMNS, entryFrom, entryView, lockEntries, personView, saveEntry, seatSecondDate, slimEntry, studentFacts, visitorFacts,
  type AgreedEntry, type Facts, type Partner,
} from './tournament-entries.ts';
import { familyPriceMoved, hasFamilyPrice } from './tournament-family.ts';
import { costOf, differenceAfter, keepPaidFee, loadDifferences, noFeeAfterPaid, noLateFee, NO_REFUND, openNow, packageHeld, rulesForChange, tournamentMoney, type TournamentMoney } from './tournament-money.ts';
import { noticeOn, previewNotice, sendNotice } from './tournament-notice.ts';
import { agreePaid, checkList, guestNames, isActive, LIST_COLUMNS, lastDay, loadPrepaid, oneName, paidAsChoices, paidForOne, paidListOn, paidView, readList, sameName, saveList, saveOne, savePicks, takeOff, type Prepaid } from './tournament-paid.ts';
import type { OutboundDeps, OutboundEnv } from './outbound.ts';
import { loadPortalRanks } from './member-portal-rank.ts';
import {
  BELT_NAMES, cleanRules, familyPriced, familyPriceName, JERSEY_SIZES, LEVEL_NAMES, PRESET_NAMES, PRESETS, presetRules, WHO_NAMES, withFamilyPrice, type TournamentRules, type Who,
} from './tournament-rules.ts';

type Answer = { status: number; body: Record<string, unknown> };
type Input = { method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: EventRegistrationEnv | undefined; deps?: OutboundDeps; now?: Date };
const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);

export function isTournamentPath(parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'tournaments') return parts.length === 2 || (parts.length === 3 && parts[2] === 'switch');
  return parts[1] === 'events' && parts[3] === 'tournament' && parts.length >= 4 && parts.length <= 7;
}

// ---------------------------------------------------------------------------
// The event and its rules.
// ---------------------------------------------------------------------------

type EventRow = { id: string; name: string; locationId: string | null; brand: string; eventType: string; startsOn: string | null; cancelled: boolean; signedUp: number; outside: boolean };
type Saved = { rules: TournamentRules; active: boolean; version: number; partner: Partner | null };

/** `toTurnOff`: a tournament that was moved to a Go Ninja school can still be looked at and turned off. */
async function loadEvent(db: Sql, actor: Actor, value: unknown, toTurnOff = false): Promise<EventRow> {
  const row = (await db.query(
    `select id::text as id, name, location_id, brand, event_type, starts_on::text as starts_on, cancelled_at,
            (select count(*)::int from event_registrations r where r.event_id = events.id and r.status <> 'cancelled') as signed_up
       from events where id = $1`, [assertUuid(String(value || ''))])).rows[0];
  if (!row || (row.location_id && !canSeeLocation(actor, String(row.location_id)))) throw refuse(404, 'event_not_found', 'Event not found.');
  const outside = row.brand === 'goninja' || (row.location_id && !isLvlupSchool(String(row.location_id)));
  if (outside && !toTurnOff) throw refuse(409, 'lvlup_only', 'Tournaments are only for LVLUP events.');
  return {
    id: String(row.id), name: String(row.name || 'Event'), locationId: row.location_id == null ? null : String(row.location_id), brand: String(row.brand || 'lvlup'),
    eventType: String(row.event_type || 'other'), startsOn: row.starts_on == null ? null : String(row.starts_on), cancelled: row.cancelled_at != null, signedUp: Number(row.signed_up), outside: !!outside,
  };
}

const signUpOn = async (db: Sql): Promise<boolean> => (await db.query(`select sign_up_on from tournament_settings limit 1`)).rows[0]?.sign_up_on === true;

async function loadSaved(db: Sql, eventId: string, lock = false): Promise<Saved | null> {
  const row = (await db.query(
    `select t.rules, t.active, t.version, p.id::text as partner_id, p.name as partner_name, p.starts_on::text as partner_on
       from tournament_rules t left join events p on p.id = t.partner_event_id where t.event_id = $1${lock ? ' for update of t' : ''}`, [eventId])).rows[0];
  if (!row) return null;
  return {
    rules: row.rules as TournamentRules, active: row.active === true, version: Number(row.version),
    partner: row.partner_id ? { id: String(row.partner_id), name: String(row.partner_name), startsOn: row.partner_on == null ? null : String(row.partner_on) } : null,
  };
}

async function activeRules(db: Sql, eventId: string): Promise<Saved> {
  const saved = await loadSaved(db, eventId);
  if (!saved?.active) throw refuse(409, 'not_a_tournament', 'This event is not set up as a tournament yet. Open the event and press Tournament events and prices.');
  return saved;
}

/** Prices on the family list are for the logins that can publish an event. */
const canEdit = (actor: Actor) => ['owner', 'school_lead', 'ops'].includes(platformRoleOf(actor));

async function setup(pool: SqlPool, actor: Actor, event: EventRow): Promise<Answer> {
  const saved = await loadSaved(pool, event.id);
  if (event.outside && !saved) throw refuse(409, 'lvlup_only', 'Tournaments are only for LVLUP events.');
  const others = (await pool.query(
    `select e.id::text as id, e.name, e.starts_on::text as starts_on, e.location_id, e.published, t.rules
       from events e left join tournament_rules t on t.event_id = e.id
      where e.id <> $1 and e.brand is distinct from 'goninja' and e.cancelled_at is null and (e.location_id is null or e.location_id = any($2::text[]))
        and (t.event_id is not null or (e.event_type = 'tournament' and coalesce(e.starts_on, e.ends_on) >= $3::date))
      order by e.starts_on desc nulls last, e.name limit 200`, [event.id, [...LVLUP_SCHOOLS], chicagoToday()])).rows
    .filter(row => row.location_id == null || canSeeLocation(actor, String(row.location_id)));
  const named = (row: Record<string, any>) => ({ id: String(row.id), name: String(row.name), startsOn: row.starts_on == null ? null : String(row.starts_on), published: row.published === true });
  return {
    status: 200,
    body: {
      event, on: await signUpOn(pool), can: { edit: canEdit(actor), turnOn: isOwnerActor(actor) },
      saved: saved && { active: saved.active, version: saved.version, rules: saved.rules, partnerEventId: saved.partner?.id ?? null },
      presets: PRESETS.map(key => ({ key, name: PRESET_NAMES[key], rules: presetRules(key) })),
      copyFrom: others.filter(row => row.rules).slice(0, 24).map(row => ({ ...named(row), rules: row.rules })),
      partners: others.filter(row => row.starts_on && String(row.starts_on) >= chicagoToday()).map(row => ({ ...named(row), preset: row.rules?.preset ?? null, isSet: !!row.rules })).reverse(),
      words: { who: WHO_NAMES, levels: LEVEL_NAMES, belts: BELT_NAMES, jerseySizes: JERSEY_SIZES, beltChoices: BELT_CHOICES },
    },
  };
}

async function audit(db: Sql, actor: Actor, action: string, entity: string, id: string | null, locationId: string | null, detail: unknown): Promise<void> {
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [actor.email || null, action, entity, id, locationId, JSON.stringify(detail)]);
}

async function saveSetup(pool: SqlPool, actor: Actor, event: EventRow, body: Record<string, unknown>): Promise<Answer> {
  if (!canEdit(actor)) throw refuse(403, 'forbidden', 'A school lead, operations, or an owner sets tournament prices.');
  if (findCardPayload(body)) throw refuse(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const active = body.active === true;
  await withTx(pool, async client => {
    await client.query(`select 1 from events where id = $1 for update`, [event.id]);
    const saved = await loadSaved(client, event.id, true);
    if (Number(body.version ?? 0) !== (saved?.version ?? 0)) throw refuse(409, 'stale', 'Somebody else changed this tournament while you had it open. Nothing was saved. Close it and open it again.');
    if (event.outside && (active || !saved)) throw refuse(409, 'lvlup_only', 'Tournaments are only for LVLUP events. This one can only be turned off.');
    const rules = cleanRules(body.rules, LVLUP_SCHOOLS);
    const partnerId = body.partnerEventId ? assertUuid(String(body.partnerEventId)) : null;
    if (partnerId) {
      if (partnerId === event.id) throw refuse(409, 'bad_partner', 'Pick another tournament for the package, not this one.');
      const partner = await loadEvent(client, actor, partnerId);
      if (partner.cancelled) throw refuse(409, 'bad_partner', 'That tournament was canceled. Pick another one for the package.');
      // One that was saved before stays, so prices can still be changed after the first date.
      if (partnerId !== saved?.partner?.id) {
        if (partner.eventType !== 'tournament' && !(await loadSaved(client, partnerId))) throw refuse(409, 'bad_partner', `${partner.name} is not a tournament. Pick another one for the package.`);
        if (!partner.startsOn || partner.startsOn < chicagoToday()) throw refuse(409, 'bad_partner', `${partner.name} has no date that is still to come. Pick another one for the package.`);
      }
    }
    if (active && !saved?.active && !(await signUpOn(client)) && !(await paidListOn(client))) throw refuse(409, 'switched_off', 'Tournament sign-up is off for LVLUP. An owner turns it on first. To save the prices now, uncheck “Use these events and prices for this tournament” and save again.');
    if (active && !rules.paidTo) throw refuse(409, 'paid_to', 'Say who gets the money first: LVLUP, or nobody here because families register on the ATA site.');
    await client.query(
      `insert into tournament_rules (event_id, active, rules, partner_event_id, updated_by) values ($1, $2, $3::jsonb, $4, $5)
       on conflict (event_id) do update set active = excluded.active, rules = excluded.rules, partner_event_id = excluded.partner_event_id,
         version = tournament_rules.version + 1, updated_by = excluded.updated_by, updated_at = now()`,
      [event.id, active, JSON.stringify(rules), partnerId, actor.email || null]);
    // The sign-ups stay as they are. Only the kind of event changes.
    if (active && event.eventType !== 'tournament') await client.query(`update events set event_type = 'tournament' where id = $1`, [event.id]);
    await audit(client, actor, 'tournament_rules_saved', 'event', event.id, event.locationId, {
      active, wasActive: saved?.active ?? false, wasType: event.eventType, before: saved?.rules ?? null, after: rules, partnerEventId: partnerId,
    });
  });
  return setup(pool, actor, await loadEvent(pool, actor, event.id, true));
}

// ---------------------------------------------------------------------------
// One person: what they may enter, and the price.
// ---------------------------------------------------------------------------

type Guest = { name: string; email: string | null; age: number | null; rank: string; school: string | null; birthDate: string | null };
type Person = { memberId: string | null; guest: Guest | null; facts: Facts };

function reasonOf(value: unknown): string | null {
  const reason = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!reason) return null;
  if (reason.length < 3 || reason.length > 200 || /\d(?:[ -]?\d){11,}/.test(reason)) throw refuse(400, 'bad_reason', 'Write a reason from 3 to 200 letters, with no card number.');
  return reason;
}

/** The plan the CRM has can be old. Staff can say otherwise, with a reason. */
function withPlan(facts: Facts, plan: unknown, reason: string | null): Facts {
  if (plan == null || plan === '' || plan === facts.who) return facts;
  if (facts.who === 'visiting' || (plan !== 'adp' && plan !== 'member')) throw refuse(400, 'bad_plan', 'Pick a plan from the list.');
  if (!reason) throw refuse(409, 'reason_required', 'That is not the plan the CRM has. Write a short reason to use it anyway.');
  return { ...facts, who: plan as Who, unsure: true };
}

function guestFrom(value: unknown): Guest {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const words = (one: unknown) => String(one ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const born = String(raw.birthDate ?? '');
  if (born && (!/^\d{4}-\d{2}-\d{2}$/.test(born) || Number.isNaN(Date.parse(born)) || born > chicagoToday() || born < '1920')) throw refuse(400, 'bad_birth_date', 'That birth date is not right.');
  const age = born ? ageOn(born, chicagoToday()) : null;
  return { name: words(raw.name), email: words(raw.email) || null, age, rank: words(raw.rank), school: words(raw.school) || null, birthDate: born || null };
}

function ageOn(born: string, day: string): number {
  return Number(day.slice(0, 4)) - Number(born.slice(0, 4)) - (day.slice(5) < born.slice(5) ? 1 : 0);
}

async function personFrom(pool: SqlPool, actor: Actor, rules: TournamentRules, body: Record<string, unknown>, reason: string | null): Promise<Person> {
  if (body.memberId) {
    const memberId = assertUuid(String(body.memberId));
    const facts = (await studentFacts(pool, rules, [memberId])).get(memberId);
    const home = (await pool.query(`select location_id from members where id = $1`, [memberId])).rows[0];
    if (!facts || !home || !canSeeLocation(actor, String(home.location_id))) throw refuse(404, 'member_not_found', 'That member was not found.');
    if (facts.goNinja) throw refuse(409, 'lvlup_only', 'Tournaments are for LVLUP students.');
    return { memberId, guest: null, facts: withPlan(facts, body.plan, reason) };
  }
  const guest = guestFrom(body.guest);
  const facts = visitorFacts(rules, guest.rank);
  if (!facts) throw refuse(400, 'pick_rank', 'Pick the belt of the person who is competing.');
  return { memberId: null, guest, facts };
}

/** What staff said about the family price. Null: they said nothing, so the CRM counts. */
const familyAsked = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
/** For the page: does this tournament have a family price for this person, what the CRM counts, and what is used. */
const familyWords = (rules: TournamentRules, who: Who, counted: boolean, used: boolean) =>
  (rules.family && who !== 'visiting' ? { name: familyPriceName(rules), from: rules.family.from, counted, used } : null);

async function quote(pool: SqlPool, actor: Actor, event: EventRow, body: Record<string, unknown>): Promise<Answer> {
  const saved = await activeRules(pool, event.id);
  const reason = reasonOf(body.reason);
  const person = await personFrom(pool, actor, saved.rules, body, body.plan ? reason || 'Looking at the price' : reason);
  const choice = choiceOf(body.entry);
  const counted = await hasFamilyPrice(pool, saved.rules, event.id, person.memberId, person.facts.who);
  const family = familyAsked(body.familyPrice) ?? counted;
  const entry = choice.events.length ? agree(saved.rules, person.facts, choice, { partner: saved.partner, staff: { reason: reason || 'Looking at the price' }, family }) : null;
  return {
    status: 200,
    body: {
      person: personView({ rules: withFamilyPrice(saved.rules, family && person.facts.who !== 'visiting'), open: true, partner: saved.partner }, person.facts, true),
      price: entry && { lines: entry.lines, totalCents: entry.totalCents, paidTo: entry.paidTo }, family: familyWords(saved.rules, person.facts.who, counted, family), charged: false,
    },
  };
}

async function signUp(input: Input, actor: Actor, event: EventRow): Promise<Answer> {
  const { pool, body } = input;
  const saved = await activeRules(pool, event.id);
  const reason = reasonOf(body.reason);
  const person = await personFrom(pool, actor, saved.rules, body, reason);
  // Counted now for the price, and once more after the event is locked, right before the sign-up is saved.
  const counted = await hasFamilyPrice(pool, saved.rules, event.id, person.memberId, person.facts.who);
  const asked = saved.rules.family && person.facts.who !== 'visiting' ? familyAsked(body.familyPrice) : null;
  if (asked != null && asked !== counted && !reason) {
    throw refuse(409, 'reason_required', `That is not what the CRM counts for this family: ${counted ? 'two others are signed up, so this is the third' : 'there are not two others signed up at the usual price'}. Write a short reason to use it anyway.`);
  }
  const entry = agree(saved.rules, person.facts, choiceOf(body.entry), {
    partner: saved.partner, staff: { reason }, visitingSchool: person.guest?.school, birthDate: person.guest?.birthDate, family: asked ?? counted,
  });
  const second = entry.package ? await loadEvent(pool, actor, saved.partner!.id) : null;
  let room = Infinity;
  let packageSignUp: string | null = null;
  const answer = await handleEventRegistration({
    ...input, method: 'POST', parts: ['v1', 'events', event.id, 'register'],
    body: {
      ...(person.guest ? { guest: { name: person.guest.name, email: person.guest.email, age: person.guest.age } } : { memberId: person.memberId }),
      waitlist: body.waitlist, locationId: body.locationId || (event.locationId ? undefined : saved.rules.visitorSchool), overrideReason: body.overrideReason,
    },
    also: {
      priceCents: dueHere(entry),
      lock: async client => {
        if (!second) return;
        for (const id of [event.id, second.id].sort()) {
          const left = await lockEventForStaff(client, id);
          if (id === second.id) room = left;
        }
      },
      save: async (client, id, status) => {
        // The event is locked here. Somebody else of the family who was added or taken off a moment ago changes the price.
        if (asked == null && await hasFamilyPrice(client, saved.rules, event.id, person.memberId, person.facts.who) !== counted) {
          throw familyPriceMoved('Nobody was added. Close this person, open them again, and look at the new price.');
        }
        if (!second) return saveEntry(client, id, entry, { by: actor.email });
        if (status !== 'registered' || room < 1) {
          throw refuse(409, 'event_full', `The package needs a spot at both tournaments, and ${status !== 'registered' ? event.name : second.name} is full. Nobody was added. You can still sign them up for one.`);
        }
        const there = person.memberId ? (await client.query(
          `select 1 from event_registrations where event_id = $1 and member_id = $2 and status = 'registered'`, [second.id, person.memberId])).rowCount : 0;
        if (there) throw refuse(409, 'already_registered', `They are already signed up for ${second.name}. Nobody was added. Sign them up for this one only.`);
        await seatSecondDate(client, { registrationId: id, eventName: event.name }, second.id, entry, actor.email);
        await client.query('update events set registered = coalesce(registered, 0) + 1 where id = $1', [second.id]);
        packageSignUp = second.name;
      },
    },
  });
  return { status: answer.status, body: { ...answer.body as Record<string, unknown>, entry: entryView(entry), alsoSignedUpFor: packageSignUp, charged: false } };
}

// ---------------------------------------------------------------------------
// A change, with a reason and the difference.
// ---------------------------------------------------------------------------

async function change(input: Input, actor: Actor, event: EventRow): Promise<Answer> {
  const { pool, body, parts } = input;
  if (findCardPayload(body)) throw refuse(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const preview = body.preview === true || !eventRegistrationEnabled(input.env);
  const today = await activeRules(pool, event.id);
  const reason = reasonOf(body.reason) || (preview ? 'Looking at the price' : null);
  if (!reason) throw refuse(409, 'reason_required', 'Write a short reason for the change.');
  const asked = assertUuid(String(parts[5] || ''));
  const old = await prepaidSpot(pool, event.id, asked);
  if (old) return changePaid(pool, actor, event, today.rules, old, body, reason, preview);
  // Read before the change starts, because it asks several things at once.
  const student = (await pool.query(`select member_id::text as id from event_registrations where id = $1 and event_id = $2 and member_id is not null`, [asked, event.id])).rows[0];
  const read = student ? (await studentFacts(pool, today.rules, [String(student.id)])).get(String(student.id)) : undefined;
  return withTx(pool, async client => {
    // A first pick of events counts the family, so it waits for anybody who is signing up right now. The event
    // comes before the sign-up, the order every other writer takes. A tournament with no family price is as before.
    if (today.rules.family) await client.query(`select 1 from events where id = $1 for update`, [event.id]);
    const spot = (await client.query(
      `select r.id::text as id, r.member_id::text as member_id, r.status, r.source, ${MONEY_HOME} as home from event_registrations r left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id where r.id = $1 and r.event_id = $2`, [asked, event.id])).rows[0];
    if (!spot || spot.status === 'cancelled') throw refuse(404, 'not_found', 'That sign-up was not found, or it was canceled.');
    await lockEntries(client, asked);
    const entryRow = async (id: string) => (await client.query(`select ${ENTRY_COLUMNS}, r.event_id::text as event_id from tournament_entries t join event_registrations r on r.id = t.registration_id where t.registration_id = $1 for update of t`, [id])).rows[0];
    let row = await entryRow(asked);
    // Both dates of a package have the same events, and the money is on one of them.
    if (row && row.pays !== true && row.other_date) row = await entryRow(String(row.other_date)) || row;
    const before = row ? entryFrom(row) : null;
    const paying = row ? String(row.registration_id) : asked;
    if (!row) await client.query(`select 1 from event_registrations where id = $1 for update`, [asked]);

    const guest = spot.member_id ? null : guestFrom(body.guest);
    const facts: Facts = before?.who === 'visiting' || !spot.member_id
      ? visitorFacts(today.rules, guest?.rank || before?.belt) ?? (() => { throw refuse(400, 'pick_rank', 'Pick the belt of the person who is competing.'); })()
      : read!;
    // The plan they signed up with stays, unless staff say another one.
    const kept: Facts = before && before.who !== 'visiting' ? { ...facts, who: before.who } : facts;
    const who = withPlan(kept, body.plan, reason);
    const choice = { ...choiceOf(body.entry), package: before?.package ?? false };
    if (choice.package && !choice.jerseySize) choice.jerseySize = before!.jerseySize;
    const more = { partner: today.partner ?? (before?.package ? { id: '', name: '', startsOn: null } : null), staff: { reason }, visitingSchool: guest?.school || before?.visitingSchool, birthDate: guest?.birthDate || before?.birthDate };
    const money = (await tournamentMoney(client, [paying])).get(paying);
    // Money that went back in full counts as not paid.
    const paid = money && (money.leftCents > 0 || !money.paidCents) ? money : null;
    // The first events of a sign-up that was already paid for, or that came from the old system: no fee for each
    // person shows up after it.
    const first = paid || spot.source != null ? noFeeAfterPaid(today.rules) : today.rules;
    // The family price somebody has stays with every later change. Only staff saying so, with the reason of this
    // change, gives it or takes it away. Somebody with no events yet is counted now, as a new sign-up is.
    const counted = before ? familyPriced(before.rules) : await hasFamilyPrice(client, today.rules, event.id, spot.member_id ?? null, who.who);
    const said = familyAsked(body.familyPrice);
    const base = before ? noLateFee(rulesForChange(before.rules, today.rules, choice), today.rules, before) : first;
    let after = agree(base, who, choice, { ...more, ...(before && said == null ? {} : { family: said ?? counted }) });
    const earlier = (await loadDifferences(client, [paying]))(paying);
    const open = openNow(earlier, money, before && costOf(before));
    // The fee they paid. One that came with a change nobody took the money for yet is not in it.
    if (before && paid?.paidCents) after = keepPaidFee(after, earlier.paidFee ?? before.keepCents);
    const difference = paid ? differenceAfter(paid, before && costOf(before), costOf(after), { open, collected: earlier.collected }) : 0;
    // After the first date of a package nothing goes back. A difference nobody collected yet can still get smaller.
    const held = difference < 0 && before?.package === true && await packageHeld(client, paying);
    // What stayed here for that reason pays for a later change that costs more.
    const owedCents = held ? Math.max(difference, 0 - Math.max(0, open)) : difference > 0 ? difference - Math.min(difference, earlier.notBack) : difference;
    const notBackCents = owedCents - difference;
    const answer = {
      before: before && entryView(before), after: entryView(after), differenceCents: paid ? owedCents : before ? dueHere(after) - dueHere(before) : 0, owedCents, paid: !!paid, ...(held && notBackCents > 0 ? { noRefund: NO_REFUND } : {}),
      paidCents: moneyReaches(actor, event.locationId || spot.home) ? paid?.leftCents ?? 0 : null,
      fromGymdesk: spot.source != null, bothDates: before?.package === true, family: familyWords(base, who.who, counted, familyPriced(after.rules)), charged: false,
    };
    if (preview) return { status: 200, body: { ...answer, saved: false } };
    await saveEntry(client, paying, after, { by: actor.email, otherDate: row?.other_date ?? null });
    if (row?.other_date) {
      const name = (await client.query(`select name from events where id = $1`, [row.event_id])).rows[0];
      await saveEntry(client, String(row.other_date), after, { by: actor.email, pays: false, otherDate: paying, paidWith: String(name?.name || 'the other date') });
    }
    await client.query(
      `insert into tournament_entry_changes (registration_id, before, after, reason, owed_cents, changed_by) values ($1, $2::jsonb, $3::jsonb, $4, $5, $6)`,
      [paying, before ? JSON.stringify(slimEntry(before)) : null, JSON.stringify({ ...slimEntry(after), ...(paid ? { money: { leftCents: paid.leftCents, ...(notBackCents ? { notBackCents } : {}) } } : {}) }), reason, owedCents, actor.email || 'unknown']);
    await audit(client, actor, 'tournament_entry_changed', 'event_registration', paying, event.locationId, { eventId: event.id, before: slimEntry(before), after: slimEntry(after), reason, owedCents });
    return { status: 200, body: { ...answer, saved: true } };
  });
}

const prepaidSpot = async (db: Sql, eventId: string, registrationId: string): Promise<Prepaid | null> =>
  [...(await loadPrepaid(db, eventId)).values()].find(one => one.registrationId === registrationId) ?? null;

/** Somebody whose package was paid before the CRM. Staff pick what is covered. An event on top is paid by the family, or added to what the package covers. */
async function changePaid(pool: SqlPool, actor: Actor, event: EventRow, rules: TournamentRules, prepaid: Prepaid, body: Record<string, unknown>, reason: string, preview: boolean): Promise<Answer> {
  const facts = (await studentFacts(pool, rules, [prepaid.memberId])).get(prepaid.memberId)!;
  const plan = withPlan(facts, body.plan, reason);
  const after = agreePaid(rules, plan, prepaid, choiceOf(body.entry).events, { reason });
  const answer = {
    before: prepaid.picked && entryView(prepaid.picked), after: entryView(after), differenceCents: after.totalCents, owedCents: 0, paid: true, paidCents: 0,
    alreadyPaid: true, notCoveredCents: after.totalCents, fromGymdesk: false, bothDates: false, charged: false,
  };
  if (preview) return { status: 200, body: { ...answer, saved: false } };
  if (after.totalCents) {
    throw refuse(409, 'not_covered', 'The package does not cover all of these events. Nothing was saved. The family can add the event on their own page and pay for it there, or an owner can change what the package covers.');
  }
  await withTx(pool, async client => {
    // An extra event the family is paying for right now is saved when the answer is here, over whatever is saved before.
    await lockEventForStaff(client, event.id);
    if ((await studentsBeingPaid(client as unknown as Queryable, event.id, [prepaid.memberId])).size) {
      throw refuse(409, 'payment_being_checked', 'A payment for this student is still being checked. Nothing was saved. Settle it under Billing, Charges to check, first.');
    }
    const now = (await loadPrepaid(client, event.id, [prepaid.memberId], { lock: true })).get(prepaid.memberId);
    if (!now || now.id !== prepaid.id || now.coversExtras + now.boughtExtras !== after.prepaid!.covered) throw refuse(409, 'stale', 'This student changed while you had them open. Nothing was saved. Open them again.');
    await savePicks(client, now, after, actor.email, reason);
    await audit(client, actor, 'tournament_entry_changed', 'event_registration', now.registrationId, event.locationId, { eventId: event.id, before: now.picked && slimEntry(now.picked), after: slimEntry(after), reason, owedCents: 0, alreadyPaid: true });
  });
  return { status: 200, body: { ...answer, saved: true } };
}

/** The list of students who paid before the CRM, and the last day to choose. */
async function paidList(input: Input, actor: Actor, event: EventRow): Promise<Answer> {
  const { pool, body, parts } = input;
  if (parts[4] === 'choose-by') {
    if (!canEdit(actor)) throw refuse(403, 'forbidden', 'A school lead, operations, or an owner sets the last day.');
    const day = body.day == null || body.day === '' ? null : String(body.day);
    if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day + 'T12:00:00Z').toISOString().slice(0, 10) !== day)) throw refuse(400, 'bad_day', 'Pick a day.');
    if (day && event.startsOn && day > event.startsOn) throw refuse(400, 'bad_day', 'Pick a day before the tournament.');
    await activeRules(pool, event.id);
    await withTx(pool, async client => {
      const before = (await client.query(`select choose_by::text as day from tournament_rules where event_id = $1 for update`, [event.id])).rows[0];
      await client.query(`update tournament_rules set choose_by = $2 where event_id = $1`, [event.id, day]);
      await audit(client, actor, 'tournament_choose_by', 'event', event.id, event.locationId, { before: before?.day ?? null, after: day });
    });
    return { status: 200, body: { chooseBy: day, lastDay: lastDay(day, event.startsOn) } };
  }
  if (!isOwnerActor(actor)) throw refuse(403, 'forbidden', 'Only an owner puts students on the already paid list.');
  if (!(await paidListOn(pool))) throw refuse(409, 'switched_off', 'Already paid lists are switched off. Nothing was saved.');
  if (findCardPayload(body)) throw refuse(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const { rules } = await activeRules(pool, event.id);
  if (rules.paidTo === 'ata') throw refuse(409, 'ata_site', 'This tournament is registered on the ATA site, so nobody is already paid here.');
  if (event.cancelled) throw refuse(409, 'cancelled', 'This event was canceled.');
  if (parts[5] === 'check' && parts.length === 6) {
    const rows = await checkList(pool, event.id, rules, readList(body.list));
    return { status: 200, body: { rows: rows.map(({ wanted: _, ...row }) => row), adding: rows.filter(row => row.state === 'add').length, saved: false, charged: false } };
  }
  return withTx(pool, async client => {
    if (parts[5] === 'save' && parts.length === 6) {
      const rows = await saveList(client, event.id, rules, readList(body.list), body.adding, actor.email);
      const added = rows.filter(row => row.state === 'add');
      if (added.length) await audit(client, actor, 'tournament_paid_list', 'event', event.id, event.locationId, { added: added.map(({ memberId, amountPaidCents, groupName, extras, note }) => ({ memberId, amountPaidCents, groupName, extras, note })) });
      return { status: 200, body: { rows, added: added.length, saved: true, charged: false } };
    }
    if (parts[5] === 'student' && parts.length === 6) {
      const memberId = String(body.memberId || '');
      const { added, warning } = await saveOne(client, event.id, rules, memberId, { amount: body.amount, paidAs: body.paidAs, extras: body.extras, note: body.note }, actor.email);
      await audit(client, actor, added ? 'tournament_paid_added' : 'tournament_paid_changed', 'event', event.id, event.locationId, { memberId, amount: body.amount, paidAs: body.paidAs, extras: body.extras, note: body.note ?? null });
      return { status: 200, body: { added, warning, saved: true, charged: false } };
    }
    if (parts[6] === 'off') {
      const memberId = assertUuid(String(parts[5]));
      await takeOff(client, event.id, memberId, actor.email);
      await audit(client, actor, 'tournament_paid_removed', 'event', event.id, event.locationId, { memberId });
      return { status: 200, body: { off: true, saved: true, charged: false } };
    }
    throw refuse(405, 'method_not_allowed', 'That is not something this page does.');
  });
}

async function handled(pool: SqlPool, actor: Actor, event: EventRow, id: string, body: Record<string, unknown>): Promise<Answer> {
  await withTx(pool, async client => {
    const spot = (await client.query(
      `select ${MONEY_ROW}::text as id, ${MONEY_HOME} as home from event_registrations r left join tournament_entries t on t.registration_id = r.id left join event_registrations o on o.id = t.package_registration_id
         left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id where r.id = $1 and r.event_id = $2`, [assertUuid(id), event.id])).rows[0];
    if (!moneyReaches(actor, event.locationId || spot?.home)) throw refuse(403, 'forbidden', 'This login does not take care of money at this school.');
    const open = spot ? (await client.query(
      `select id::text as id from tournament_entry_changes where registration_id = $1 and handled_at is null and owed_cents <> 0 order by changed_at desc for update`, [spot.id])).rows : [];
    const price = spot && (await client.query(`select ${ENTRY_COLUMNS} from tournament_entries t where t.registration_id = $1`, [spot.id])).rows[0];
    const owedCents = open.length ? openNow((await loadDifferences(client, [spot.id]))(spot.id), (await tournamentMoney(client, [spot.id])).get(spot.id), price ? costOf(entryFrom(price)) : null) : 0;
    if (!owedCents) throw refuse(409, 'nothing_open', 'There is no difference open for this person.');
    // Somebody else may have changed the sign-up since this page was opened.
    if (body.owedCents !== owedCents) throw refuse(409, 'stale', 'This difference changed while you had it open. Nothing was marked. Close the person, open them again, and look at the new amount.');
    // The newest one keeps what was really collected or given back, so it is counted once later.
    await client.query(
      `update tournament_entry_changes set handled_by = $2, handled_at = now(),
              after = after || jsonb_build_object('money', coalesce(after->'money', '{}'::jsonb) || jsonb_build_object('handledCents', case when id = $3::uuid then $4::int else 0 end))
        where registration_id = $1 and handled_at is null and owed_cents <> 0`, [spot.id, actor.email || 'unknown', open[0].id, owedCents]);
    await audit(client, actor, 'tournament_difference_handled', 'event_registration', String(spot.id), event.locationId, { eventId: event.id, owedCents });
  });
  return { status: 200, body: { handled: true, charged: false } };
}

// ---------------------------------------------------------------------------
// The roster, for planning rings.
// ---------------------------------------------------------------------------

/** SQL: whose changes and money a row shows. The second date of a package shows the first one's when that one was canceled, so a difference is never out of sight. */
const MONEY_ROW = `(case when t.pays = false and o.status = 'cancelled' then o.id else r.id end)`;
/** SQL: the school whose people may see the money of a sign-up when the event itself has no school. */
const MONEY_HOME = `coalesce(m.location_id, l.location_id)`;

type Paid = 'prepaid' | 'host' | 'paid' | 'gymdesk' | 'promo' | 'free' | 'refunded' | 'returned' | 'disputed' | 'unpaid';
/** Where the money of one sign-up is. Nothing left of it is never "paid", and only an old sign-up is from GymDesk. */
function moneyState(entry: AgreedEntry | null, money: TournamentMoney | undefined, fromGymdesk: boolean): Paid {
  if (entry?.paidTo === 'host') return 'host';
  if (money?.leftCents) return money.gymdesk ? 'gymdesk' : 'paid';
  if (money) return money.back ?? 'promo';
  return fromGymdesk ? 'gymdesk' : entry && dueHere(entry) === 0 ? 'free' : 'unpaid';
}

/** What the roster page needs for the already paid list and the message. Null while both switches are off. */
async function paidListWords(pool: SqlPool, actor: Actor, event: EventRow, saved: Saved) {
  const [on, notice] = [await paidListOn(pool), await noticeOn(pool)];
  if (!on && !notice) return null;
  const chooseBy = (await pool.query(`select choose_by::text as day from tournament_rules where event_id = $1`, [event.id])).rows[0]?.day ?? null;
  return {
    on, notice, can: { add: on && isOwnerActor(actor), day: canEdit(actor), notice: notice && canTell(actor) }, chooseBy, lastDay: lastDay(chooseBy, event.startsOn), columns: LIST_COLUMNS,
    groups: paidAsChoices(saved.rules).map(({ key, name, extras }) => ({ key, name, extras })),
  };
}
/** A message to families of every school is for an owner or operations. */
const canTell = (actor: Actor) => ['owner', 'ops'].includes(platformRoleOf(actor));

async function roster(pool: SqlPool, actor: Actor, event: EventRow): Promise<Answer> {
  const saved = await loadSaved(pool, event.id);
  if (!saved) throw refuse(409, 'not_a_tournament', 'This event is not set up as a tournament yet.');
  await finishOrdersFor(pool, event.id);
  const rows = (await pool.query(
    `select r.id::text as id, r.member_id::text as member_id, r.status, r.source, coalesce(m.location_id, '') as home, m.status as member_status, m.preferred_name, m.birth_date::text as member_born, l.child_age, ${MONEY_HOME} as money_home, ${MONEY_ROW}::text as money_row,
            coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), nullif(btrim(l.child_name), ''), nullif(btrim(l.guardian_name), ''), 'Guest') as name,
            coalesce(m.last_name, '') as last_name, ${ENTRY_COLUMNS},
            (select json_agg(json_build_object('on', to_char(c.changed_at at time zone 'America/Chicago', 'YYYY-MM-DD'), 'by', c.changed_by, 'reason', c.reason, 'before', c.before, 'after', c.after - 'money', 'owedCents', c.owed_cents, 'handledBy', c.handled_by) order by c.changed_at desc)
               from tournament_entry_changes c where c.registration_id = ${MONEY_ROW}) as changes,
            o.status as other_status, o.source as other_source, (select e.name from events e where e.id = o.event_id) as other_name
       from event_registrations r left join tournament_entries t on t.registration_id = r.id left join event_registrations o on o.id = t.package_registration_id
       left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
      where r.event_id = $1 and r.status <> 'cancelled'
      order by (r.status = 'waitlisted'), lower(coalesce(m.last_name, l.child_name, l.guardian_name, '')), name`, [event.id])).rows;
  // The money of a package is on its first date, also when this is the second one.
  const payer = (row: Record<string, any>): string => (row.group_key && row.pays !== true && row.other_date ? String(row.other_date) : String(row.id));
  const payers = [...new Set(rows.filter(row => payer(row) !== String(row.id)).map(payer))];
  const firsts = new Map((await pool.query(`select ${ENTRY_COLUMNS} from tournament_entries t where t.registration_id = any($1::uuid[])`, [payers])).rows.map(row => [String(row.registration_id), entryFrom(row)]));
  const paid = await tournamentMoney(pool, rows.map(payer));
  const ranks = await loadPortalRanks(pool, rows.filter(row => row.member_id).map(row => String(row.member_id)));
  // A tournament for every school has no school of its own, so each student's own school decides who sees the money.
  const seesMoney = (row: Record<string, any>) => moneyReaches(actor, event.locationId || row.money_home);
  const differences = await loadDifferences(pool, rows.map(row => String(row.money_row)));
  const day = event.startsOn || chicagoToday();
  const prepaid = new Map([...(await loadPrepaid(pool, event.id)).values()].map(one => [one.registrationId, one]));
  const facts = prepaid.size ? await studentFacts(pool, saved.rules, [...prepaid.values()].map(one => one.memberId)) : new Map<string, Facts>();
  const told = prepaid.size ? new Map((await pool.query(
    `select m.id::text as id, to_char(max(n.created_at) at time zone 'America/Chicago', 'YYYY-MM-DD') as day from tournament_notices n cross join unnest(n.member_ids) as m(id) where n.event_id = $1 group by m.id`, [event.id])).rows.map(row => [String(row.id), String(row.day)])) : new Map<string, string>();
  const paidPart = (one: Prepaid | undefined, money: boolean) => {
    if (!one) return null;
    const own = facts.get(one.memberId);
    // Their belt can move, and a payment for an extra event can be given back. Then the events they picked are looked at again.
    let owed = 0;
    let check = false;
    // They paid for one event and picked more. The owner decides what happens then.
    let overOne = false;
    if (own) {
      const view = paidView({ rules: saved.rules, open: true, partner: null }, own, one, { chooseBy: null, startsOn: null });
      check = view.suggested !== one.coversGroup;
      const picked = one.picked?.events.length ?? 0;
      overOne = one.oneEvent ? picked > 1 + one.boughtExtras : picked > 1 && paidForOne(saved.rules, own, one);
      const fits = view.groups[0] && one.picked?.events.every(key => [...view.groups[0].included, ...view.groups[0].extras].includes(key));
      if (one.picked && fits && !(one.oneEvent && overOne)) { try { owed = agreePaid(saved.rules, own, one, one.picked.events).totalCents; } catch { check = true; } } else if (one.picked && !fits) check = true;
    }
    return {
      covers: `${one.oneEvent ? oneName(one.coversGroupName) : one.coversGroupName}${one.coversExtras ? ` + ${one.coversExtras} extra ${one.coversExtras === 1 ? 'event' : 'events'}` : ''}`, coversGroup: one.oneEvent ? `${one.coversGroup}:one` : one.coversGroup, coversExtras: one.coversExtras, oneEvent: one.oneEvent,
      boughtExtras: one.boughtExtras, chosen: !!one.picked, checkGroup: check, overOne, told: told.get(one.memberId) ?? null,
      ...(money ? { amountPaidCents: one.amountPaidCents, boughtCents: one.boughtCents, backCents: one.backCents, notPaidCents: owed, note: one.note } : {}),
    };
  };
  // On the list, and a guest with the same name signed up as well. Only the name is the same, so somebody has to look.
  const guests = prepaid.size ? await guestNames(pool, event.id) : new Set<string>();
  const namesOf = (row: Record<string, any>) => [row.name, row.preferred_name ? `${row.preferred_name} ${row.last_name}` : ''].map(name => sameName(String(name))).filter(Boolean);
  const listed = new Set(rows.filter(row => prepaid.has(String(row.id))).flatMap(namesOf));
  const people = rows.map(row => {
    const entry = row.group_key ? entryFrom(row) : null;
    const money = seesMoney(row);
    const first = payer(row) === String(row.id) ? null : firsts.get(payer(row)) ?? null;
    const cash = paid.get(payer(row));
    const cashState = moneyState(first ?? entry, cash, (first ? row.other_source : row.source) != null);
    const already = paidPart(prepaid.get(String(row.id)), money);
    const priced = String(row.money_row) === String(row.id) ? entry : first;
    const state = already ? 'prepaid' : !first || cashState === 'host' ? cashState : ['unpaid', 'refunded', 'returned', 'disputed'].includes(cashState) ? `package_${cashState}` : 'package';
    const born = entry?.birthDate || row.member_born;
    const own = entry?.who === 'visiting' ? entry.belt : beltOf(ranks.get(String(row.member_id))) ?? entry?.belt ?? null;
    const belt = own === 'tigers' && entry?.belt === 'tiger_leaders' ? entry.belt : own;
    return {
      id: String(row.id), memberId: row.member_id ?? null, name: String(row.name), waitlisted: row.status === 'waitlisted',
      school: entry?.visitingSchool || (row.home ? String(row.home) : null), visiting: entry ? entry.who === 'visiting' : !row.member_id,
      age: born ? ageOn(String(born), day) : row.child_age ? Number(row.child_age) : null, belt, beltName: beltLabel(belt),
      entry: entry && { ...entryView(entry), otherDate: row.other_name ?? null, otherDateOff: row.other_status === 'cancelled', pays: row.pays === true },
      state, prepaid: already, owedCents: money ? openNow(differences(String(row.money_row)), paid.get(String(row.money_row)), priced && costOf(priced)) : null,
      ...(row.member_id && !isActive(row.member_status) ? { notActive: true } : {}), ...((already ? namesOf(row).some(name => guests.has(name)) : !row.member_id && namesOf(row).some(name => listed.has(name))) ? { maybeTwice: true } : {}),
      // What was paid can be another number than the price: a promo code, or a change since.
      paidCents: money && !first && cash?.leftCents ? cash.leftCents : null,
      // The whole package, when nobody paid for it on the other date.
      packageDueCents: money && state === 'package_unpaid' ? dueHere(first!) : null, changes: ((row.changes || []) as Array<Record<string, unknown>>).map(one => (money ? one : { ...one, owedCents: null })),
    };
  });
  const here = people.filter(row => !row.waitlisted);
  const count = (keep: (row: (typeof people)[number]) => boolean) => here.filter(keep).length;
  const names = [...new Map([...saved.rules.events, ...here.flatMap(row => (row.entry ? row.entry.events.map((key, index) => ({ key, name: row.entry!.eventNames[index] })) : []))].map(one => [one.key, one.name]))];
  const groups = [...new Map([...saved.rules.groups.map(group => [group.key, group.name] as const), ...here.flatMap(row => (row.entry ? [[row.entry.groupKey, row.entry.groupName] as const] : []))])];
  const sizes = new Map<string, number>();
  // One jersey for the two dates. It is counted on the first one, or here when that one was canceled.
  for (const row of here) if (row.entry?.package && (row.entry.pays || row.entry.otherDateOff)) sizes.set(row.entry.jerseySize || 'Not picked yet', (sizes.get(row.entry.jerseySize || 'Not picked yet') || 0) + 1);
  return {
    status: 200,
    body: {
      event, active: saved.active, on: await signUpOn(pool), people,
      counts: {
        people: here.length, waitlisted: people.length - here.length, noEvents: count(row => !row.entry), checkGroup: count(row => !!row.entry?.checkGroup),
        byEvent: names.map(([key, name]) => ({ key, name, people: count(row => !!row.entry?.events.includes(key)) })),
        byGroup: groups.map(([key, name]) => ({ key, name, people: count(row => row.entry?.groupKey === key) })),
        alreadyPaid: { people: count(row => !!row.prepaid), chosen: count(row => !!row.prepaid?.chosen), notChosen: count(row => !!row.prepaid && !row.prepaid.chosen) },
        jerseys: [...sizes].map(([size, people]) => ({ size, people })),
      },
      paidList: await paidListWords(pool, actor, event, saved), words: { beltChoices: ROSTER_BELTS }, charged: false,
    },
  };
}

// ---------------------------------------------------------------------------

export async function handleTournament(input: Input): Promise<Answer> {
  const { method, parts, actor, body, pool } = input;
  if (!actor) throw refuse(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (parts[1] === 'tournaments') {
    if (method === 'GET' && parts.length === 2) {
      return { status: 200, body: { on: await signUpOn(pool), can: { turnOn: isOwnerActor(actor) }, events: (await pool.query(`select event_id::text as id from tournament_rules where active`)).rows.map(row => String(row.id)) } };
    }
    if (method === 'POST' && parts.length === 3) {
      if (!isOwnerActor(actor)) throw refuse(403, 'forbidden', 'Only an owner turns tournament sign-up on or off.');
      if (typeof body.on !== 'boolean') throw refuse(400, 'bad_switch', 'Say on or off.');
      await withTx(pool, async client => {
        await client.query(
          `insert into tournament_settings (id, sign_up_on, updated_by) values (true, $1, $2)
           on conflict (id) do update set sign_up_on = excluded.sign_up_on, updated_by = excluded.updated_by, updated_at = now()`, [body.on, actor.email || null]);
        await audit(client, actor, body.on ? 'tournaments_turned_on' : 'tournaments_turned_off', 'tournament_settings', null, null, {});
      });
      return { status: 200, body: { on: body.on } };
    }
    throw refuse(405, 'method_not_allowed', 'Use GET or POST.');
  }
  const event = await loadEvent(pool, actor, parts[2], parts.length === 4 || (parts.length === 5 && method === 'GET'));
  if (parts.length === 4) {
    if (method === 'GET') return setup(pool, actor, event);
    if (method === 'PUT') return saveSetup(pool, actor, event, body);
  }
  if (parts.length === 5 && method === 'GET' && parts[4] === 'roster') return roster(pool, actor, event);
  if (method === 'POST' && ((parts.length === 5 && parts[4] === 'choose-by') || (parts.length >= 6 && parts[4] === 'paid'))) return paidList(input, actor, event);
  if (parts.length === 6 && method === 'POST' && parts[4] === 'notice') {
    if (!canTell(actor)) throw refuse(403, 'forbidden', 'An owner or operations sends this message.');
    const env = (input.env ?? {}) as OutboundEnv;
    if (parts[5] === 'check') return previewNotice(pool, actor, event.id, env);
    if (parts[5] === 'send') return sendNotice({ pool, actor, eventId: event.id, body, env, deps: input.deps, now: input.now });
  }
  if (parts.length === 5 && method === 'POST' && parts[4] === 'quote') return quote(pool, actor, event, body);
  if (parts.length === 5 && method === 'POST' && parts[4] === 'sign-up') return signUp(input, actor, event);
  if (parts.length === 6 && method === 'POST' && parts[4] === 'entries') return change(input, actor, event);
  if (parts.length === 7 && method === 'POST' && parts[4] === 'entries' && parts[6] === 'handled') return handled(pool, actor, event, parts[5], body);
  throw refuse(405, 'method_not_allowed', 'That is not something this page does.');
}
