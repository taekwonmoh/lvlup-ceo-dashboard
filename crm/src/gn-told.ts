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
 *
 * A part that is on file already is not asked about, so a family that books again with the same
 * answers asks nothing of anybody.
 */
import { createHash } from 'node:crypto';
import { afterSchoolStudents } from './after-school.ts';
import { chicagoToday } from './dates.ts';
import { audit, needCamps, needDesk, notFound, refuse, type Answer, type Ctx, type Db } from './gn-access.ts';
import { careOf, keepAnswers, studentAllergies, waiverOf, type Care } from './gn-answers.ts';
import { loadKid, loadKids, lockLiveKid, type KidRow, type KidView, type MayNot, type Person } from './gn-kids.ts';
import { sameName } from './gn-words.ts';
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
};
export const TOLD_PARTS = ['pickup', 'may_not', 'emergency', 'no_allergies', 'payer'] as const;

const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);
const has = (list: Array<{ name: string }>, name: string) => list.some(one => sameName(one.name, name));
const versionOf = (care: Care) => createHash('sha256').update(JSON.stringify([care.pickup.map(p => [p.name, p.phone, p.relation]), care.mayNot.map(p => [p.name, p.note]), care.emergencyName, care.emergencyPhone, care.noAllergies])).digest('hex').slice(0, 12);

/** What of one booking is not on the child yet. Null when there is nothing to ask. */
function toldOf(row: Record<string, any>, kid: KidView): Told | null {
  const care = careOf(row);
  const own = row.made_kid === true && String(row.kid_id) === kid.kidId;
  // The parent on a line that this booking made is only the person who typed it.
  const parents = own ? [] : kid.parents;
  const pickup = care.pickup.filter(person => !has(kid.pickup, person.name) && !has(parents, person.name));
  const mayNot = care.mayNot.filter(person => !has(kid.mayNot, person.name)).map(person => ({ ...person, parent: has(parents, person.name) }));
  const known = [...kid.emergency, ...parents];
  const emergency = care.emergencyPhone && !known.some(person => digits(person.phone) === digits(care.emergencyPhone)) ? { name: care.emergencyName || '', phone: care.emergencyPhone } : null;
  const noAllergies = care.noAllergies && !kid.allergies.length && !kid.noAllergiesOn;
  const payer = own ? kid.twins.length > 0 : !has(parents, row.buyer_name) && !has(kid.pickup, row.buyer_name);
  if (!pickup.length && !mayNot.length && !emergency && !noAllergies && !payer) return null;
  return {
    own, orderKidId: String(row.id), version: versionOf(care), at: new Date(row.created_at).toISOString(), buyerName: String(row.buyer_name), buyerPhone: String(row.buyer_phone),
    pickup: payer ? pickup.filter(person => !sameName(person.name, row.buyer_name)) : pickup, mayNot, emergency, noAllergies,
    payer: payer ? { name: String(row.buyer_name), phone: String(row.buyer_phone), relation: care.pickup.find(person => sameName(person.name, row.buyer_name))?.relation || '' } : null,
  };
}

/**
 * SQL: answers that wait, of children who still come. $1 is the children, $2 is today. When two
 * lines on one date were joined, one of the two places is gone and the child still comes. A night
 * counts one day longer, because a child may be picked up after midnight.
 */
const WAITING = `select c.*, c.id::text as id, c.kid_id::text as kid_id, c.no_allergies_on::text as no_allergies_on, coalesce(k.joined_to, k.id)::text as live_id, o.buyer_name, o.buyer_phone, o.created_at, o.location_id, place.session_id::text as session_id, place.kind
    from gn_order_kids c join gn_kids k on k.id = c.kid_id join gn_orders o on o.id = c.order_id
    join lateral (select s.id as session_id, s.kind from gn_order_items i join gn_spots p on p.order_item_id = i.id join gn_sessions s on s.id = p.session_id
       where i.order_kid_id = c.id and exists (select 1 from gn_session_days d where d.session_id = s.id and d.on_day >= $2::date - 1)
         and (p.status = 'on' or k.joined_to is not null and exists (select 1 from gn_spots q where q.session_id = s.id and q.kid_id = k.joined_to and q.status = 'on')) order by i.n limit 1) place on true
   where c.held and c.told_answer is null`;

/** Puts them on each child. The twins have to be there first. */
export async function loadTold(db: Db, kids: KidView[], today: string): Promise<void> {
  const ids = kids.map(kid => kid.kidId).filter(Boolean);
  if (!ids.length) return;
  const rows = (await db.query(`${WAITING} and coalesce(k.joined_to, k.id) = any($1::uuid[]) order by o.created_at, c.n`, [ids, today])).rows;
  for (const row of rows) for (const kid of kids.filter(one => one.kidId === row.live_id)) {
    const told = toldOf(row, kid);
    if (told) kid.told.push(told);
  }
}

/** For Needs a look: every child of a location with an answer that waits. */
export async function toldRows(ctx: Ctx, locationId: string): Promise<Record<string, unknown>[]> {
  const { pool, actor, today } = ctx;
  const ids = (await pool.query(`${WAITING} and o.location_id = $1 order by o.created_at, c.n limit 200`, [locationId, today])).rows;
  const { byKid } = await loadKids(pool, actor, today, { kidIds: [...new Set(ids.map(row => String(row.live_id)))], twins: true });
  return ids.flatMap(row => {
    const kid = byKid.get(String(row.live_id)), told = kid?.told.find(one => one.orderKidId === row.id);
    if (!kid || !told) return [];
    return [{ ...told, kidId: kid.kidId, memberId: kid.memberId, child: `${kid.first} ${kid.last}`.trim(), first: kid.first, parents: told.own ? [] : kid.parents.map(({ name, phone }) => ({ name, phone })), sessionId: row.session_id, kind: row.kind }];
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
  await keepAnswers(client, kid, {
    answers: { ...NOBODY, allergies: care.allergies, noAllergies: own && care.noAllergies, pickup: fewer ? stays : [] }, before: fewer ? { ...NOBODY, pickup: applied!.pickup } : null,
    by, from: said.buyerName, studentSays, waiver: own || !kid.waiver_on ? said.waiver : null,
  });
  const again = !row.held || !before || parts(before) !== parts(care);
  await client.query(`update gn_order_kids set held = true, told_answer = case when $2 then null else told_answer end, applied = $3::jsonb where id = $1`, [row.id, again, applied ? JSON.stringify({ ...applied, pickup: stays }) : null]);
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

/**
 * The names that may pick up this child, for the page of who paid: parents on file and the pickup
 * list. A line made by a booking that waits says nobody.
 */
export async function payerCanPickUp(db: Db, orderId: string): Promise<Map<string, boolean>> {
  const rows = (await db.query(
    `select c.id::text as id, o.buyer_name, c.held and c.told_answer is null and c.made_kid and c.kid_id = k.id as waits, k.pickup, k.member_id, k.parent_name,
            coalesce((select jsonb_agg(concat_ws(' ', g.first_name, g.last_name)) from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id), '[]') as parents,
            coalesce((select jsonb_agg(concat_ws(' ', x.first_name, x.last_name)) from member_contacts x where x.family_id = m.family_id and x.kind = 'pickup' and (x.member_id is null or x.member_id = m.id)), '[]') as contacts
       from gn_order_kids c join gn_orders o on o.id = c.order_id join gn_kids x on x.id = c.kid_id join gn_kids k on k.id = coalesce(x.joined_to, x.id) left join members m on m.id = k.member_id where c.order_id = $1`, [orderId])).rows;
  return new Map(rows.map(row => {
    const names = [...(row.parents.length ? row.parents : [row.parent_name]), ...row.contacts, ...row.pickup.map((person: Person) => person.name)];
    return [String(row.id), !row.waits && names.some((name: unknown) => sameName(name, row.buyer_name))];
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
    const care: Care = {
      ...NOBODY, pickup: people, mayNot: used('may_not') ? told.mayNot.map(({ name, note }) => ({ name, note })) : [], noAllergies: used('no_allergies') && told.noAllergies,
      emergencyName: used('emergency') ? told.emergency?.name || null : null, emergencyPhone: used('emergency') ? told.emergency?.phone ?? null : null,
    };
    const both = care.pickup.find(person => has([...care.mayNot, ...view.mayNot], person.name));
    if (both) throw refuse(409, 'bad_people', `${both.name} would be on both lists. Choose one. Nothing was saved.`);
    if (use.length) await keepAnswers(client, kid, { answers: care, before: null, by: actor.email, from: told.buyerName, studentSays: await studentAllergies(client, kid.member_id), waiver: null });
    const before = row.applied as Care | null;
    await client.query(
      `update gn_order_kids set told_answer = $2, told_at = clock_timestamp(), told_by = $3, applied = $4::jsonb where id = $1`,
      [id, use.length ? 'used' : 'not_used', actor.email, use.length || before ? JSON.stringify({ ...NOBODY, pickup: [...(before?.pickup ?? []), ...care.pickup] }) : null]);
    // The same person said the same with another booking: one answer is enough.
    const twins = (await client.query(`${WAITING} and coalesce(k.joined_to, k.id) = $1 and c.id <> $3`, [kid.id, today, id])).rows.filter(one => sameName(one.buyer_name, row.buyer_name) && digits(one.buyer_phone) === digits(row.buyer_phone) && versionOf(careOf(one)) === told.version);
    for (const one of twins) await client.query(`update gn_order_kids set told_answer = $2, told_at = clock_timestamp(), told_by = $3 where id = $1`, [one.id, use.length ? 'used' : 'not_used', actor.email]);
    await audit(client, {
      by: actor.email, action: use.length ? 'gn_told_used' : 'gn_told_not_used', entity: 'gn_kid', id: String(kid.id), locationId: String(kid.location_id),
      text: use.length ? `Asked a parent on file about what ${told.buyerName} typed on the website, and used it.` : `Did not use what ${told.buyerName} typed on the website.`, more: { orderKidId: id, use, told },
    });
    return String(kid.id);
  });
  return { status: 200, body: { kid: await loadKid(pool, actor, today, kidId) } };
}
