/**
 * What somebody typed on the website about a child we already have.
 *
 *   POST /v1/goninja/told/:id   staff asked a parent on file: use it, or do not
 *
 * Anybody can type a child's name and a parent's phone number. So who can pick up, who may NOT, the
 * emergency contact, and the person who paid do not go on such a child by themselves. They are shown
 * as "told us online, not confirmed" on the child, at the door, and under Needs a look. A new allergy
 * goes on the child at once, because it can only make somebody more careful. The same holds for a new
 * line with the name of another child: until staff say it is somebody else, it could be that child.
 * The signature of somebody who is not a parent on file waits too, and the waiver is missing until then.
 *
 * All of it is about a day the child comes, except a "may NOT pick up" name: that one waits for an
 * answer whatever happens to the date or the spot. When it names a parent on file, the parent is not
 * barred by it, and no press alone releases the child: staff write what they checked and with whom.
 *
 * A part that is on file already is not asked about, so a family that books again with the same
 * answers asks nothing of anybody.
 */
import { createHash } from 'node:crypto';
import { afterSchoolStudents } from './after-school.ts';
import { chicagoToday } from './dates.ts';
import { audit, needCamps, needDesk, notFound, readText, refuse, type Answer, type Ctx, type Db } from './gn-access.ts';
import { careOf, keepAnswers, studentAllergies, waiverOf, type Care } from './gn-answers.ts';
import { loadKid, loadKids, lockLiveKid, type KidRow, type KidView, type MayNot, type Person } from './gn-kids.ts';
import { sameName, tidy } from './gn-words.ts';
import { PARTY_PHONE } from './party-words.ts';
import { isUuid, withTx, type Sql } from './query.ts';

export type Told = {
  /** This booking made the line, and another child has the same name. The parent on it is only who typed it. */
  own: boolean;
  orderKidId: string; version: string; at: string; buyerName: string; buyerPhone: string;
  pickup: Person[];
  /** `parent`: this is a parent on file. The website never bars one. */
  mayNot: Array<MayNot & { parent: boolean }>;
  emergency: { name: string; phone: string } | null;
  /** The family said "no allergies", and nothing is on file. */
  noAllergies: boolean;
  /** Who paid, when that is not a parent on file. Then this name is not in `pickup` again. */
  payer: { name: string; phone: string; relation: string } | null;
  /** Signed online by somebody who is not a parent on file, and no waiver is on file. */
  waiver: { signer: string; on: string } | null;
  /** The date is over, or the child was taken off. Then only the "may NOT pick up" names wait. */
  over: boolean;
};
export const TOLD_PARTS = ['pickup', 'may_not', 'emergency', 'no_allergies', 'payer', 'waiver'] as const;

const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);
const has = (list: Array<{ name: string }>, name: string) => list.some(one => sameName(one.name, name));
const versionOf = (care: Care, signer: unknown) => createHash('sha256').update(JSON.stringify([care.pickup.map(p => [p.name, p.phone, p.relation]), care.mayNot.map(p => [p.name, p.note]), care.emergencyName, care.emergencyPhone, care.noAllergies, signer ?? null])).digest('hex').slice(0, 12);

/** What of one booking is not on the child yet. Null when there is nothing to ask. */
function toldOf(row: Record<string, any>, kid: KidView): Told | null {
  const care = careOf(row), over = row.live !== true;
  const own = row.made_kid === true && String(row.kid_id) === kid.kidId;
  // The parent on a line that this booking made is only the person who typed it.
  const parents = own ? [] : kid.parents;
  const pickup = over ? [] : care.pickup.filter(person => !has(kid.pickup, person.name) && !has(parents, person.name));
  const mayNot = care.mayNot.filter(person => !has(kid.mayNot, person.name)).map(person => ({ ...person, parent: has(parents, person.name) }));
  const known = [...kid.emergency, ...parents];
  const emergency = !over && care.emergencyPhone && !known.some(person => digits(person.phone) === digits(care.emergencyPhone)) ? { name: care.emergencyName || '', phone: care.emergencyPhone } : null;
  const noAllergies = !over && care.noAllergies && !kid.allergies.length && !kid.noAllergiesOn;
  const payer = !over && (own ? kid.twins.length > 0 : !has(parents, row.buyer_name) && !has(kid.pickup, row.buyer_name));
  const signed = over || kid.waiver.on ? null : waiverOf(row);
  if (!pickup.length && !mayNot.length && !emergency && !noAllergies && !payer && !signed) return null;
  return {
    own, orderKidId: String(row.id), version: versionOf(care, row.waiver_signer), at: new Date(row.created_at).toISOString(), buyerName: String(row.buyer_name), buyerPhone: String(row.buyer_phone),
    pickup: payer ? pickup.filter(person => !sameName(person.name, row.buyer_name)) : pickup, mayNot, emergency, noAllergies,
    payer: payer ? { name: String(row.buyer_name), phone: String(row.buyer_phone), relation: care.pickup.find(person => sameName(person.name, row.buyer_name))?.relation || '' } : null,
    waiver: signed ? { signer: signed.signer, on: chicagoToday(signed.on) } : null, over,
  };
}

/**
 * SQL: answers that wait. $1 is the children, $2 is today. `live`: the child still comes. When two
 * lines on one date were joined, one of the two places is gone and the child still comes. A night
 * counts one day longer, because a child may be picked up after midnight. Without a date that is
 * live, only an answer with a "may NOT pick up" name waits, and the date it was typed for is shown.
 */
const WAITING = `select c.*, c.id::text as id, c.kid_id::text as kid_id, c.no_allergies_on::text as no_allergies_on, coalesce(k.joined_to, k.id)::text as live_id, o.buyer_name, o.buyer_phone, o.created_at, o.location_id, place.live, place.session_id::text as session_id, place.kind
    from gn_order_kids c join gn_kids k on k.id = c.kid_id join gn_orders o on o.id = c.order_id
    join lateral (select * from (select coalesce(p.session_id, i.session_id) as session_id, s.kind, i.n,
           exists (select 1 from gn_session_days d where d.session_id = s.id and d.on_day >= $2::date - 1)
             and coalesce(p.status = 'on' or k.joined_to is not null and exists (select 1 from gn_spots q where q.session_id = s.id and q.kid_id = k.joined_to and q.status = 'on'), false) as live
         from gn_order_items i
         left join lateral (select x.session_id, x.status from gn_spots x where x.order_item_id = i.id order by (x.status = 'on') desc, x.off_at desc nulls last limit 1) p on true
         join gn_sessions s on s.id = coalesce(p.session_id, i.session_id) where i.order_kid_id = c.id) every order by live desc, n limit 1) place on true
   where c.held and c.told_answer is null and (place.live or jsonb_array_length(c.may_not) > 0)`;

/** Puts them on each child. The twins have to be there first. */
export async function loadTold(db: Db, kids: KidView[], today: string): Promise<void> {
  const ids = kids.map(kid => kid.kidId).filter(Boolean);
  const rows = !ids.length ? [] : (await db.query(`${WAITING} and coalesce(k.joined_to, k.id) = any($1::uuid[]) order by o.created_at, c.n`, [ids, today])).rows;
  for (const row of rows) for (const kid of kids.filter(one => one.kidId === row.live_id)) {
    const told = toldOf(row, kid);
    if (told) kid.told.push(told);
  }
  // Typed about another line that may be this child: the name is a warning here too, until staff say who is who.
  const twins = kids.flatMap(kid => kid.twins).filter(twin => twin.kidId);
  const others = twins.length ? (await db.query(`${WAITING} and coalesce(k.joined_to, k.id) = any($1::uuid[]) and jsonb_array_length(c.may_not) > 0 order by o.created_at, c.n`, [[...new Set(twins.map(twin => twin.kidId))], today])).rows : [];
  for (const row of others) for (const twin of twins.filter(one => one.kidId === row.live_id)) {
    twin.toldMayNot.push(...careOf(row).mayNot.filter(person => !has(twin.mayNot, person.name)).map(person => ({ ...person, buyerName: String(row.buyer_name) })));
  }
}

/** Every "may NOT pick up" name typed online that nobody answered yet, about this child or a line that may be this child. */
export const waitingNames = (kid: KidView): Array<MayNot & { buyerName: string }> => [
  ...kid.told.flatMap(one => one.mayNot.map(({ name, note }) => ({ name, note, buyerName: one.buyerName }))), ...kid.twins.flatMap(twin => twin.toldMayNot),
];

/** What staff checked before a name typed online was set aside, and with whom. Null when one of the two is missing. */
export type Checked = { names: string[]; what: string; with: string };
export function readChecked(value: unknown, names: string[]): Checked | null {
  const said = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const what = tidy(readText(said.what, 200, 'What you checked')), who = tidy(readText(said.with, 80, 'Who you checked it with'));
  return what.length >= 3 && who.length >= 2 ? { names: [...new Set(names)], what, with: who } : null;
}

/** For Needs a look: every child of a location with an answer that waits. */
export async function toldRows(ctx: Ctx, locationId: string): Promise<Record<string, unknown>[]> {
  const { pool, actor, today } = ctx;
  const ids = (await pool.query(`${WAITING} and o.location_id = $1 order by o.created_at, c.n limit 200`, [locationId, today])).rows;
  const { byKid } = await loadKids(pool, actor, today, { kidIds: [...new Set(ids.map(row => String(row.live_id)))], twins: true });
  return ids.flatMap(row => {
    const kid = byKid.get(String(row.live_id)), told = kid?.told.find(one => one.orderKidId === row.id);
    if (!kid || !told) return [];
    return [{ ...told, kidId: kid.kidId, memberId: kid.memberId, child: `${kid.first} ${kid.last}`.trim(), first: kid.first, parents: told.own ? [] : kid.parents.filter(person => !person.barred && !person.toldNot).map(({ name, phone }) => ({ name, phone })), sessionId: row.session_id, kind: row.kind, ...(told.own && kid.twins.length ? { pair: { one: kid, other: kid.twins[0] } } : {}) }];
  });
}

/**
 * Whether another child of Go Ninja has this name, and nobody said yet that it is another one. A
 * student who is only at an LVLUP school is on no list here, so that name holds nothing.
 */
async function hasTwin(client: Sql, kidId: string): Promise<boolean> {
  const students = (await afterSchoolStudents(client, chicagoToday())).map(student => student.memberId);
  return !!(await client.query(
    `with me as (select k.id, k.member_id, k.not_same, concat_ws(' ', coalesce(m.first_name, k.first_name), coalesce(m.last_name, k.last_name)) as name from gn_kids k left join members m on m.id = k.member_id where k.id = $1),
          every as (
       select k.id as kid_id, k.member_id, k.not_same, concat_ws(' ', coalesce(m.first_name, k.first_name), coalesce(m.last_name, k.last_name)) as name from gn_kids k left join members m on m.id = k.member_id where k.joined_to is null
       union all
       select null, m.id, '{}', concat_ws(' ', m.first_name, m.last_name) from members m where m.status::text not in ('cancelled', 'inactive') and (m.location_id in ('goninjaW', 'goninjaV') or m.id = any($2::uuid[])) and not exists (select 1 from gn_kids k where k.member_id = m.id))
     select 1 from every e, me where e.kid_id is distinct from me.id and gn_one_name(e.name, me.name)
        and not (me.not_same && array_remove(array[e.kid_id, e.member_id], null)) and not (e.not_same && array_remove(array[me.id, me.member_id], null)) limit 1`, [kidId, students])).rowCount;
}

type Row = Record<string, any>;
const parts = (care: Care) => JSON.stringify([care.pickup, care.mayNot, care.emergencyName, care.emergencyPhone, care.noAllergies]);
const NOBODY: Care = { allergies: null, noAllergies: false, emergencyName: null, emergencyPhone: null, pickup: [], mayNot: [] };

/**
 * Saves the answers of one booked child on the child of the lists, who is locked, or holds them.
 * `row` is the gn_order_kids row before the change, `before` what it said earlier. `desk`: staff
 * typed it with the caller on the phone, so it counts.
 */
export async function keepOrHold(client: Sql, kid: KidRow, row: Row, said: { care: Care; before: Care | null; by: string; buyerName: string; desk?: boolean; waiver: ReturnType<typeof waiverOf> }): Promise<void> {
  const { care, before, by } = said, own = row.made_kid === true && String(row.kid_id) === String(kid.id);
  const studentSays = await studentAllergies(client, kid.member_id);
  if (said.desk || (own && !(await hasTwin(client, String(kid.id))))) {
    await keepAnswers(client, kid, { answers: care, before, by, from: own ? null : said.buyerName, studentSays, waiver: said.waiver });
    return;
  }
  // Somebody staff confirmed earlier, and the same family takes off again, goes.
  const applied = row.applied as Care | null, stays = (applied?.pickup ?? []).filter(person => has(care.pickup, person.name));
  const fewer = !!applied && stays.length < applied.pickup.length;
  // A signature counts by itself only from a parent on file. On a line this booking made, the parent is only who typed it.
  const signs = !!said.waiver && !kid.waiver_on && !own && (await parentNames(client, kid)).some(name => sameName(name, said.waiver!.signer));
  await keepAnswers(client, kid, {
    answers: { ...NOBODY, allergies: care.allergies, noAllergies: own && care.noAllergies, pickup: fewer ? stays : [] }, before: fewer ? { ...NOBODY, pickup: applied!.pickup } : null,
    by, from: said.buyerName, studentSays, waiver: signs ? said.waiver : null,
  });
  const again = !row.held || !before || parts(before) !== parts(care) || (!!said.waiver && !signs && !kid.waiver_on);
  await client.query(`update gn_order_kids set held = true, told_answer = case when $2 then null else told_answer end, applied = $3::jsonb where id = $1`, [row.id, again, applied ? JSON.stringify({ ...applied, pickup: stays }) : null]);
}

/** The parents on file of a child: the family of the student, or the one written on the line. */
async function parentNames(db: Db, kid: KidRow): Promise<string[]> {
  const rows = kid.member_id ? (await db.query(`select concat_ws(' ', g.first_name, g.last_name) as name from members m join guardian_families gf on gf.family_id = m.family_id join guardians g on g.id = gf.guardian_id where m.id = $1`, [kid.member_id])).rows : [];
  return rows.length ? rows.map(row => String(row.name)) : [kid.parent_name].filter(Boolean).map(String);
}

/** Staff said a line that a booking made is another child. Then its own answers are the only ones, and go on it. */
export async function releaseHeld(client: Sql, kidId: string): Promise<void> {
  const rows = (await client.query(
    `select c.*, c.id::text as id, c.no_allergies_on::text as no_allergies_on, o.buyer_name from gn_order_kids c join gn_orders o on o.id = c.order_id where c.kid_id = $1 and c.made_kid and c.held and c.told_answer is null`, [kidId])).rows;
  if (!rows.length || await hasTwin(client, kidId)) return;
  for (const row of rows) {
    const kid = await lockLiveKid(client, kidId);
    if (!kid || String(kid.id) !== kidId) return;
    await keepAnswers(client, kid, { answers: careOf(row), before: null, by: 'Online', from: null, studentSays: null, waiver: waiverOf(row) });
    await client.query(`update gn_order_kids set held = false where id = $1`, [row.id]);
  }
}

export type Counted = { name: string; counts: boolean; words: string | null };
/** What of one booked child counts now, for the page of who paid. */
export type WhoCounts = { payer: boolean; pickup: Counted[]; mayNot: Counted[] };

/**
 * Who may pick up a child, and who may not, by the names this family typed: whether each one counts
 * at the door already, and what happens next when it does not. A line made by a booking that waits
 * says that nobody does. Somebody who is not a parent on file does not hear which of the names are on
 * file already: a stranger could type names here until one of them counts.
 */
export async function whoCounts(db: Db, orderId: string): Promise<Map<string, WhoCounts>> {
  const rows = (await db.query(
    `select c.id::text as id, c.pickup as said_pickup, c.may_not as said_may_not, c.told_answer, o.buyer_name, c.held and c.told_answer is null and c.made_kid and c.kid_id = k.id as waits, k.pickup, k.may_not, k.member_id, k.parent_name,
            coalesce((select jsonb_agg(concat_ws(' ', g.first_name, g.last_name)) from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id), '[]') as parents,
            coalesce((select jsonb_agg(concat_ws(' ', x.first_name, x.last_name)) from member_contacts x where x.family_id = m.family_id and x.kind = 'pickup' and (x.member_id is null or x.member_id = m.id)), '[]') as contacts
       from gn_order_kids c join gn_orders o on o.id = c.order_id left join gn_kids x on x.id = c.kid_id left join gn_kids k on k.id = coalesce(x.joined_to, x.id) left join members m on m.id = k.member_id where c.order_id = $1`, [orderId])).rows;
  return new Map(rows.map(row => {
    const names: unknown[] = row.waits ? [] : [...(row.parents.length ? row.parents : [row.parent_name]), ...row.contacts, ...(row.pickup ?? []).map((person: Person) => person.name)];
    const barred = (row.may_not ?? []) as MayNot[], can = (name: unknown) => names.some(one => sameName(one, name)) && !has(barred, String(name)), payer = can(row.buyer_name), answered = row.told_answer != null, hears = payer || row.told_answer === 'used';
    return [String(row.id), {
      payer,
      pickup: ((row.said_pickup ?? []) as Person[]).map(({ name }) => {
        const counts = hears && can(name);
        return { name, counts, words: counts ? null : answered ? `${name} is not on the pickup list. Call us at ${PARTY_PHONE}.` : payer ? `We will call you before ${name} can pick up.` : `We will call the parent we have on file before ${name} can pick up.` };
      }),
      mayNot: ((row.said_may_not ?? []) as MayNot[]).map(({ name }) => {
        const counts = hears && has(barred, name);
        return { name, counts, words: counts ? null : answered ? `This does not count. Call us at ${PARTY_PHONE}.` : `We will call you before this counts. If it is urgent, call ${PARTY_PHONE} now.` };
      }),
    }];
  }));
}

/** Staff talked to a parent on file. `use` names the parts that are right. Nothing chosen: none of it is used. */
export async function answerTold(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const seen = isUuid(id) ? (await pool.query(`select c.kid_id::text as kid_id, o.location_id from gn_order_kids c join gn_orders o on o.id = c.order_id where c.id = $1`, [id])).rows[0] : null;
  if (!seen?.kid_id) throw notFound();
  needCamps(ctx, String(seen.location_id));
  needDesk(actor, 'answer this');
  const use = Array.isArray(body.use) ? body.use.map(String) : [];
  if (!use.every(part => (TOLD_PARTS as readonly string[]).includes(part))) throw refuse(400, 'bad_answer', 'Choose what is right. Nothing was saved.');
  if (use.length && body.asked !== true) throw refuse(400, 'ask_first', 'Call a parent on file first, and check the box. Nothing was saved.');
  const kidId = await withTx(pool, async client => {
    const kid = (await lockLiveKid(client, seen.kid_id))!;
    await client.query(`select id from gn_order_kids where id = $1 for update`, [id]);
    const row = (await client.query(`${WAITING} and c.id = $1`, [id, today])).rows[0];
    const view = await loadKid(client, actor, today, String(kid.id)), told = row ? toldOf(row, view) : null;
    if (!told || told.version !== body.version) throw refuse(409, 'changed', 'This was answered or changed just now. Nothing was saved. Look again.');
    if (row.made_kid && row.kid_id === String(kid.id)) throw refuse(409, 'same_child_first', `Another child has this name. Say first whether it is the same child. Nothing was saved.`);
    const used = (part: string) => use.includes(part);
    const people = [...(used('pickup') ? told.pickup : []), ...(used('payer') && told.payer ? [{ ...told.payer, relation: told.payer.relation || 'Paid online' }] : [])];
    // A name that is set aside opens the door again, so it is written down what staff checked, and with whom.
    const aside = used('may_not') ? [] : told.mayNot.map(person => person.name), checked = readChecked(body.checked, told.mayNot.map(person => person.name));
    if (aside.length && !checked) throw refuse(400, 'say_what', `Write what you checked about ${aside.join(' and ')}, and with whom. Nothing was saved.`);
    const care: Care = {
      ...NOBODY, pickup: people, mayNot: used('may_not') ? told.mayNot.map(({ name, note }) => ({ name, note })) : [], noAllergies: used('no_allergies') && told.noAllergies,
      emergencyName: used('emergency') ? told.emergency?.name || null : null, emergencyPhone: used('emergency') ? told.emergency?.phone ?? null : null,
    };
    const both = care.pickup.find(person => has([...care.mayNot, ...view.mayNot], person.name));
    if (both) throw refuse(409, 'bad_people', `${both.name} would be on both lists. Choose one. Nothing was saved.`);
    if (use.length) await keepAnswers(client, kid, { answers: care, before: null, by: actor.email, from: told.buyerName, studentSays: await studentAllergies(client, kid.member_id), waiver: used('waiver') && told.waiver ? waiverOf(row) : null });
    const before = row.applied as Care | null;
    await client.query(
      `update gn_order_kids set told_answer = $2, told_at = clock_timestamp(), told_by = $3, applied = $4::jsonb, told_checked = $5::jsonb where id = $1`,
      [id, use.length ? 'used' : 'not_used', actor.email, use.length || before ? JSON.stringify({ ...NOBODY, pickup: [...(before?.pickup ?? []), ...care.pickup] }) : null, checked ? JSON.stringify(checked) : null]);
    // The same person said the same with another booking: one answer is enough.
    const twins = (await client.query(`${WAITING} and coalesce(k.joined_to, k.id) = $1 and c.id <> $3`, [kid.id, today, id])).rows.filter(one => sameName(one.buyer_name, row.buyer_name) && digits(one.buyer_phone) === digits(row.buyer_phone) && versionOf(careOf(one), one.waiver_signer) === told.version);
    for (const one of twins) await client.query(`update gn_order_kids set told_answer = $2, told_at = clock_timestamp(), told_by = $3, told_checked = $4::jsonb where id = $1`, [one.id, use.length ? 'used' : 'not_used', actor.email, checked ? JSON.stringify(checked) : null]);
    await audit(client, {
      by: actor.email, action: use.length ? 'gn_told_used' : 'gn_told_not_used', entity: 'gn_kid', id: String(kid.id), locationId: String(kid.location_id),
      text: use.length ? `Asked a parent on file about what ${told.buyerName} typed on the website, and used it.` : `Did not use what ${told.buyerName} typed on the website.${checked ? ` Checked: ${checked.what}, with ${checked.with}.` : ''}`, more: { orderKidId: id, use, told, checked },
    });
    return String(kid.id);
  });
  return { status: 200, body: { kid: await loadKid(pool, actor, today, kidId) } };
}
