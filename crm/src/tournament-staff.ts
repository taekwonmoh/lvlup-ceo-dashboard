/**
 * Tournaments for staff: the rules of one event, signing people up, changes, and the roster.
 *
 *   GET  /v1/tournaments                                 is sign-up on, and which events are tournaments
 *   POST /v1/tournaments/switch                          { on }  owners only
 *   GET  /v1/events/:id/tournament                       the rules, the ready-made sets, and last time's
 *   PUT  /v1/events/:id/tournament                       { version, active, rules, partnerEventId }
 *   POST /v1/events/:id/tournament/quote                 { memberId | guest, entry?, plan? }  writes nothing
 *   POST /v1/events/:id/tournament/sign-up               { memberId | guest, entry, reason?, plan?, waitlist? }
 *   GET  /v1/events/:id/tournament/roster                who competes in what, and the counts
 *   POST /v1/events/:id/tournament/entries/:signUp       { entry, reason, plan?, preview? }
 *   POST /v1/events/:id/tournament/entries/:signUp/handled  the difference was collected or given back
 *
 * Nothing here charges, refunds, or sends anything. The price of a change is shown as a difference, and
 * a person takes it at the register or refunds it in Billing.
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
import { finishOrdersFor, rosterPayments } from './event-orders.ts';
import { lockEventForStaff } from './event-seats.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';
import {
  agree, beltLabel, beltOf, BELT_CHOICES, choiceOf, dueHere, entryView, personView, saveEntry, seatSecondDate, studentFacts, visitorFacts,
  type AgreedEntry, type Facts, type Partner,
} from './tournament-entries.ts';
import { loadPortalRanks } from './member-portal-rank.ts';
import {
  BELT_NAMES, cleanRules, eventNames, JERSEY_SIZES, LEVEL_NAMES, PRESET_NAMES, PRESETS, presetRules, WHO_NAMES, type TournamentRules, type Who,
} from './tournament-rules.ts';

type Answer = { status: number; body: Record<string, unknown> };
type Input = { method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: EventRegistrationEnv | undefined };
const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);

export function isTournamentPath(parts: string[]): boolean {
  if (parts[0] !== 'v1') return false;
  if (parts[1] === 'tournaments') return parts.length === 2 || (parts.length === 3 && parts[2] === 'switch');
  return parts[1] === 'events' && parts[3] === 'tournament' && parts.length >= 4 && parts.length <= 7;
}

// ---------------------------------------------------------------------------
// The event and its rules.
// ---------------------------------------------------------------------------

type EventRow = { id: string; name: string; locationId: string | null; brand: string; eventType: string; startsOn: string | null; cancelled: boolean; signedUp: number };
type Saved = { rules: TournamentRules; active: boolean; version: number; partner: Partner | null };

async function loadEvent(db: Sql, actor: Actor, value: unknown): Promise<EventRow> {
  const row = (await db.query(
    `select id::text as id, name, location_id, brand, event_type, starts_on::text as starts_on, cancelled_at,
            (select count(*)::int from event_registrations r where r.event_id = events.id and r.status <> 'cancelled') as signed_up
       from events where id = $1`, [assertUuid(String(value || ''))])).rows[0];
  if (!row || (row.location_id && !canSeeLocation(actor, String(row.location_id)))) throw refuse(404, 'event_not_found', 'Event not found.');
  if (row.brand === 'goninja' || (row.location_id && !isLvlupSchool(String(row.location_id)))) throw refuse(409, 'lvlup_only', 'Tournaments are only for LVLUP events.');
  return {
    id: String(row.id), name: String(row.name || 'Event'), locationId: row.location_id == null ? null : String(row.location_id), brand: String(row.brand || 'lvlup'),
    eventType: String(row.event_type || 'other'), startsOn: row.starts_on == null ? null : String(row.starts_on), cancelled: row.cancelled_at != null, signedUp: Number(row.signed_up),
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
      partners: others.filter(row => row.starts_on && String(row.starts_on) >= chicagoToday()).map(named).reverse(),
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
    const rules = cleanRules(body.rules, LVLUP_SCHOOLS);
    const partnerId = body.partnerEventId ? assertUuid(String(body.partnerEventId)) : null;
    if (partnerId) {
      if (partnerId === event.id) throw refuse(409, 'bad_partner', 'Pick another tournament for the package, not this one.');
      const partner = await loadEvent(client, actor, partnerId);
      if (partner.cancelled) throw refuse(409, 'bad_partner', 'That tournament was canceled. Pick another one for the package.');
    }
    if (active && !saved?.active && !(await signUpOn(client))) throw refuse(409, 'switched_off', 'Tournament sign-up is off for LVLUP. An owner turns it on first. You can save this without turning it on.');
    if (active && !rules.paidTo) throw refuse(409, 'paid_to', 'Say who gets the money first: LVLUP, or the host of the tournament.');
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
  return setup(pool, actor, await loadEvent(pool, actor, event.id));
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

async function quote(pool: SqlPool, actor: Actor, event: EventRow, body: Record<string, unknown>): Promise<Answer> {
  const saved = await activeRules(pool, event.id);
  const reason = reasonOf(body.reason);
  const person = await personFrom(pool, actor, saved.rules, body, body.plan ? reason || 'Looking at the price' : reason);
  const choice = choiceOf(body.entry);
  const entry = choice.events.length ? agree(saved.rules, person.facts, choice, { partner: saved.partner, staff: { reason: reason || 'Looking at the price' } }) : null;
  return {
    status: 200,
    body: { person: personView({ rules: saved.rules, open: true, partner: saved.partner }, person.facts, true), price: entry && { lines: entry.lines, totalCents: entry.totalCents, paidTo: entry.paidTo }, charged: false },
  };
}

async function signUp(input: Input, actor: Actor, event: EventRow): Promise<Answer> {
  const { pool, body } = input;
  const saved = await activeRules(pool, event.id);
  const reason = reasonOf(body.reason);
  const person = await personFrom(pool, actor, saved.rules, body, reason);
  const entry = agree(saved.rules, person.facts, choiceOf(body.entry), {
    partner: saved.partner, staff: { reason }, visitingSchool: person.guest?.school, birthDate: person.guest?.birthDate,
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

function entryFrom(row: Record<string, any>): AgreedEntry {
  const rules = row.rules as TournamentRules;
  return {
    groupKey: String(row.group_key), groupName: String(row.group_name), who: row.who as Who, level: row.level ?? null, belt: row.belt ?? null,
    events: row.events as string[], eventNames: eventNames(rules, row.events as string[]), package: row.package === true, jerseySize: row.jersey_size ?? null,
    visitingSchool: row.visiting_school ?? null, birthDate: row.birth_date ?? null, lines: row.lines, totalCents: Number(row.total_cents), keepCents: Number(row.keep_cents),
    paidTo: row.paid_to === 'host' ? 'host' : 'lvlup', checkGroup: row.check_group === true, reason: row.reason ?? null, rules,
  };
}
const ENTRY_COLUMNS = `t.registration_id::text as registration_id, t.group_key, t.group_name, t.who, t.level, t.belt, t.events, t.package, t.package_registration_id::text as other_date,
  t.pays, t.jersey_size, t.visiting_school, t.birth_date::text as birth_date, t.lines, t.total_cents, t.keep_cents, t.paid_to, t.rules, t.check_group, t.reason`;

/** What was already paid for this sign-up, without the card fee. Null when nothing was. */
async function paidFor(db: Sql, eventId: string, registrationId: string): Promise<{ cents: number } | null> {
  const payment = (await rosterPayments(db, eventId)).paid.get(registrationId);
  if (payment && payment.amountCents > 0 && payment.paymentCents - payment.refundedCents - payment.returnedCents - payment.disputedCents > 0) {
    const fee = (await db.query(
      `select a->>'feeCents' as fee from event_registrations r join event_orders o on o.id = r.order_id, jsonb_array_elements(o.attendees) a
        where r.id = $1 and (a->>'memberId' = r.member_id::text or (r.member_id is null and jsonb_array_length(o.attendees) = 1)) limit 1`, [registrationId])).rows[0];
    return { cents: payment.amountCents - (Number(fee?.fee) || 0) };
  }
  const old = (await db.query(`select amount_paid_cents from event_registrations where id = $1 and order_id is null and payment_status is distinct from 'refunded'`, [registrationId])).rows[0];
  return Number(old?.amount_paid_cents) > 0 ? { cents: Number(old.amount_paid_cents) } : null;
}

async function change(input: Input, actor: Actor, event: EventRow): Promise<Answer> {
  const { pool, body, parts } = input;
  if (findCardPayload(body)) throw refuse(400, 'card_not_allowed', 'Card numbers are not accepted here.');
  const preview = body.preview === true || !eventRegistrationEnabled(input.env);
  const today = await activeRules(pool, event.id);
  const reason = reasonOf(body.reason) || (preview ? 'Looking at the price' : null);
  if (!reason) throw refuse(409, 'reason_required', 'Write a short reason for the change.');
  const asked = assertUuid(String(parts[5] || ''));
  // Read before the change starts, because it asks several things at once.
  const student = (await pool.query(`select member_id::text as id from event_registrations where id = $1 and event_id = $2 and member_id is not null`, [asked, event.id])).rows[0];
  const read = student ? (await studentFacts(pool, today.rules, [String(student.id)])).get(String(student.id)) : undefined;
  return withTx(pool, async client => {
    const spot = (await client.query(
      `select r.id::text as id, r.member_id::text as member_id, r.status, r.source from event_registrations r where r.id = $1 and r.event_id = $2`, [asked, event.id])).rows[0];
    if (!spot || spot.status === 'cancelled') throw refuse(404, 'not_found', 'That sign-up was not found, or it was canceled.');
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
    let after: AgreedEntry;
    try {
      after = agree(before?.rules ?? today.rules, who, choice, more);
    } catch (err) {
      // An event or a group that was added to the rules after they signed up.
      if (!before || !(err instanceof CrmError)) throw err;
      after = agree(today.rules, who, choice, more);
    }
    const paid = await paidFor(client, row ? String(row.event_id) : event.id, paying);
    const difference = dueHere(after) - (before ? dueHere(before) : paid?.cents ?? 0);
    const owedCents = paid ? difference : 0;
    const answer = {
      before: before && entryView(before), after: entryView(after), differenceCents: before || paid ? difference : 0, owedCents, paid: !!paid,
      fromGymdesk: spot.source != null, bothDates: before?.package === true, charged: false,
    };
    if (preview) return { status: 200, body: { ...answer, saved: false } };
    await saveEntry(client, paying, after, { by: actor.email, otherDate: row?.other_date ?? null });
    if (row?.other_date) {
      const name = (await client.query(`select name from events where id = $1`, [row.event_id])).rows[0];
      await saveEntry(client, String(row.other_date), after, { by: actor.email, pays: false, otherDate: paying, paidWith: String(name?.name || 'the other date') });
    }
    const slim = (entry: AgreedEntry | null) => entry && { group: entry.groupName, who: entry.who, events: entry.eventNames, jerseySize: entry.jerseySize, totalCents: entry.totalCents };
    await client.query(
      `insert into tournament_entry_changes (registration_id, before, after, reason, owed_cents, changed_by) values ($1, $2::jsonb, $3::jsonb, $4, $5, $6)`,
      [paying, before ? JSON.stringify(slim(before)) : null, JSON.stringify(slim(after)), reason, owedCents, actor.email || 'unknown']);
    await audit(client, actor, 'tournament_entry_changed', 'event_registration', paying, event.locationId, { eventId: event.id, before: slim(before), after: slim(after), reason, owedCents });
    return { status: 200, body: { ...answer, saved: true } };
  });
}

async function handled(pool: SqlPool, actor: Actor, event: EventRow, id: string): Promise<Answer> {
  if (event.locationId && !moneyReaches(actor, event.locationId)) throw refuse(403, 'forbidden', 'This login does not take care of money at this school.');
  const done = await pool.query(
    `update tournament_entry_changes c set handled_by = $3, handled_at = now() from event_registrations r
      where c.registration_id = r.id and r.event_id = $1 and r.id = $2 and c.handled_at is null and c.owed_cents <> 0`, [event.id, assertUuid(id), actor.email || 'unknown']);
  if (!done.rowCount) throw refuse(409, 'nothing_open', 'There is no difference open for this person.');
  await audit(pool, actor, 'tournament_difference_handled', 'event_registration', id, event.locationId, { eventId: event.id });
  return { status: 200, body: { handled: true, charged: false } };
}

// ---------------------------------------------------------------------------
// The roster, for planning rings.
// ---------------------------------------------------------------------------

async function roster(pool: SqlPool, actor: Actor, event: EventRow): Promise<Answer> {
  const saved = await loadSaved(pool, event.id);
  if (!saved) throw refuse(409, 'not_a_tournament', 'This event is not set up as a tournament yet.');
  await finishOrdersFor(pool, event.id);
  const rows = (await pool.query(
    `select r.id::text as id, r.member_id::text as member_id, r.status, r.source, r.payment_status, r.amount_paid_cents, coalesce(m.location_id, '') as home, m.birth_date::text as member_born, l.child_age,
            coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), nullif(btrim(l.child_name), ''), nullif(btrim(l.guardian_name), ''), 'Guest') as name,
            coalesce(m.last_name, '') as last_name, ${ENTRY_COLUMNS},
            (select coalesce(sum(c.owed_cents), 0)::int from tournament_entry_changes c where c.registration_id = r.id and c.handled_at is null) as owed,
            (select json_agg(json_build_object('on', to_char(c.changed_at at time zone 'America/Chicago', 'YYYY-MM-DD'), 'by', c.changed_by, 'reason', c.reason, 'before', c.before, 'after', c.after, 'owedCents', c.owed_cents, 'handledBy', c.handled_by) order by c.changed_at desc)
               from tournament_entry_changes c where c.registration_id = r.id) as changes,
            (select e.name from event_registrations o join events e on e.id = o.event_id where o.id = t.package_registration_id) as other_name
       from event_registrations r left join tournament_entries t on t.registration_id = r.id
       left join members m on m.id = r.member_id left join leads l on l.id = r.lead_id
      where r.event_id = $1 and r.status <> 'cancelled'
      order by (r.status = 'waitlisted'), lower(coalesce(m.last_name, l.child_name, l.guardian_name, '')), name`, [event.id])).rows;
  const { paid } = await rosterPayments(pool, event.id);
  const ranks = await loadPortalRanks(pool, rows.filter(row => row.member_id).map(row => String(row.member_id)));
  const money = !event.locationId || moneyReaches(actor, event.locationId);
  const day = event.startsOn || chicagoToday();
  const people = rows.map(row => {
    const entry = row.group_key ? entryFrom(row) : null;
    const payment = paid.get(String(row.id));
    const kept = payment ? payment.paymentCents - payment.refundedCents - payment.returnedCents - payment.disputedCents : 0;
    const state = entry && row.pays !== true ? 'package' : entry?.paidTo === 'host' ? 'host' : kept > 0 ? 'paid' : row.source != null || Number(row.amount_paid_cents) > 0 ? 'gymdesk'
      : entry && dueHere(entry) === 0 ? 'free' : 'unpaid';
    const born = entry?.birthDate || row.member_born;
    const belt = entry?.who === 'visiting' ? entry.belt : beltOf(ranks.get(String(row.member_id))) ?? entry?.belt ?? null;
    return {
      id: String(row.id), memberId: row.member_id ?? null, name: String(row.name), waitlisted: row.status === 'waitlisted',
      school: entry?.visitingSchool || (row.home ? String(row.home) : null), visiting: entry ? entry.who === 'visiting' : !row.member_id,
      age: born ? ageOn(String(born), day) : row.child_age ? Number(row.child_age) : null, belt, beltName: beltLabel(belt),
      entry: entry && { ...entryView(entry), otherDate: row.other_name ?? null, pays: row.pays === true },
      state, owedCents: money ? Number(row.owed) : null, changes: row.changes || [],
    };
  });
  const here = people.filter(row => !row.waitlisted);
  const count = (keep: (row: (typeof people)[number]) => boolean) => here.filter(keep).length;
  const names = [...new Map([...saved.rules.events, ...here.flatMap(row => (row.entry ? row.entry.events.map((key, index) => ({ key, name: row.entry!.eventNames[index] })) : []))].map(one => [one.key, one.name]))];
  const groups = [...new Map([...saved.rules.groups.map(group => [group.key, group.name] as const), ...here.flatMap(row => (row.entry ? [[row.entry.groupKey, row.entry.groupName] as const] : []))])];
  const sizes = new Map<string, number>();
  for (const row of here) if (row.entry?.package && row.entry.pays) sizes.set(row.entry.jerseySize || 'Not picked yet', (sizes.get(row.entry.jerseySize || 'Not picked yet') || 0) + 1);
  return {
    status: 200,
    body: {
      event, active: saved.active, on: await signUpOn(pool), people,
      counts: {
        people: here.length, waitlisted: people.length - here.length, noEvents: count(row => !row.entry), checkGroup: count(row => !!row.entry?.checkGroup),
        byEvent: names.map(([key, name]) => ({ key, name, people: count(row => !!row.entry?.events.includes(key)) })),
        byGroup: groups.map(([key, name]) => ({ key, name, people: count(row => row.entry?.groupKey === key) })),
        jerseys: [...sizes].map(([size, people]) => ({ size, people })),
      },
      words: { beltChoices: BELT_CHOICES }, charged: false,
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
  const event = await loadEvent(pool, actor, parts[2]);
  if (parts.length === 4) {
    if (method === 'GET') return setup(pool, actor, event);
    if (method === 'PUT') return saveSetup(pool, actor, event, body);
  }
  if (parts.length === 5 && method === 'GET' && parts[4] === 'roster') return roster(pool, actor, event);
  if (parts.length === 5 && method === 'POST' && parts[4] === 'quote') return quote(pool, actor, event, body);
  if (parts.length === 5 && method === 'POST' && parts[4] === 'sign-up') return signUp(input, actor, event);
  if (parts.length === 6 && method === 'POST' && parts[4] === 'entries') return change(input, actor, event);
  if (parts.length === 7 && method === 'POST' && parts[4] === 'entries' && parts[6] === 'handled') return handled(pool, actor, event, parts[5]);
  throw refuse(405, 'method_not_allowed', 'That is not something this page does.');
}
