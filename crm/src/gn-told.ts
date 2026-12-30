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
 * Medical notes are not like that: "give two tablets at lunch" is something staff would do. So the
 * medical notes of somebody who is not confirmed wait too, shown as not confirmed, and are added to
 * what is on file only after the call. They never take the place of what is there.
 * The signature of somebody who is not a parent on file waits too, and the waiver is missing until then.
 *
 * All of it is about a day the child comes, except a "may NOT pick up" name: that one waits for an
 * answer whatever happens to the date or the spot. When it names a parent on file, the parent is not
 * barred by it, and no press alone releases the child: staff write what they checked and with whom.
 *
 * A part that is on file already is not asked about, so a family that books again with the same
 * answers asks nothing of anybody. What waits is saved (`waits`), and a family that saves its private
 * page again adds only what it changed. So an answer staff gave stays an answer. Somebody staff took
 * off the pickup list stays off, also on a child of this very booking, until the family types the
 * person as new: then that name waits for a call like any other.
 *
 * Two tables have such answers: the children of a camp payment (gn_order_kids), and an After School
 * sign-up from the website that staff finished (gn_after_school_requests). Both have the same columns
 * for what waits and what was answered, so everything below reads and writes either one.
 */
import { createHash } from 'node:crypto';
import { afterSchoolStudents } from './after-school.ts';
import { chicagoToday } from './dates.ts';
import { audit, needAfterSchool, needCamps, needDesk, notFound, readText, refuse, type Answer, type Ctx, type Db } from './gn-access.ts';
import { careOf, hasAnswer, keepAnswers, signaturesOf, studentAllergies, takenOffOf, waiversOf, wasTakenOff, type Care, type Signature } from './gn-answers.ts';
import { loadKid, loadKids, lockLiveKid, type KidRow, type KidView, type MayNot, type Person } from './gn-kids.ts';
import { AFTER_SCHOOL_AT, sameName, tidy } from './gn-words.ts';
import { PARTY_TEXT, partyPlace } from './party-words.ts';
import { isUuid, withTx, type Sql } from './query.ts';

export type Told = {
  /** This booking made the line, and another child has the same name. The parent on it is only who typed it. */
  own: boolean;
  /** `after_school`: from an After School sign-up, and nobody paid yet. Otherwise from a camp payment. */
  source: 'camp' | 'after_school';
  orderKidId: string; version: string; at: string; buyerName: string; buyerPhone: string;
  pickup: Person[];
  /** `parent`: this is a parent on file. The website never bars one. */
  mayNot: Array<MayNot & { parent: boolean }>;
  emergency: { name: string; phone: string } | null;
  /** The family said "no allergies", and nothing is on file. */
  noAllergies: boolean;
  /** Medical notes that are not on the child yet. They are added to what is there, and take nothing off. */
  medical: string | null;
  /** Who paid, when that is not a parent on file. Then this name is not in `pickup` again. */
  payer: { name: string; phone: string; relation: string } | null;
  /** Of `pickup`: staff took this person off the list earlier. */
  tookOff: string[];
  /** Signed online by somebody who is not a parent on file, and no waiver is on file for that location. `where` is "Verona", or both. */
  waiver: { signer: string; on: string; where: string } | null;
  /** The date is over, or the child was taken off. Then only the "may NOT pick up" names wait. */
  over: boolean;
};
export const TOLD_PARTS = ['pickup', 'may_not', 'emergency', 'no_allergies', 'medical', 'payer', 'waiver'] as const;

const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);
const has = (list: Array<{ name: string }>, name: string) => list.some(one => sameName(one.name, name));
/** What of one booking waits for a parent on file, before looking at what is on the child. */
type Waits = { pickup?: string[]; mayNot?: string[]; emergency?: boolean; noAllergies?: boolean; medical?: boolean; payer?: boolean; waiver?: boolean };
const waitsOf = (row: Record<string, any>): Waits => row.waits ?? {};
/** Only what is there, and null when nothing is. */
const saveWaits = (waits: Waits): string | null => {
  const kept = Object.entries(waits).filter(([, value]) => (Array.isArray(value) ? value.length > 0 : value === true));
  return kept.length ? JSON.stringify(Object.fromEntries(kept)) : null;
};
const named = (names: string[] | undefined, name: string) => (names ?? []).some(one => sameName(one, name));
const saidOf = (care: Care, signer: unknown) => createHash('sha256').update(JSON.stringify([care.pickup.map(p => [p.name, p.phone, p.relation]), care.mayNot.map(p => [p.name, p.note]), care.emergencyName, care.emergencyPhone, care.noAllergies, signer ?? null, ...(care.medicalNotes ? [care.medicalNotes] : [])])).digest('hex').slice(0, 12);
/** Who signed for which location. */
const signersOf = (row: Record<string, any>): unknown => { const signed = signaturesOf(row, String(row.location_id)); return signed.length ? signed.map(one => [one.at, one.signer]) : null; };
const versionOf = (row: Record<string, any>) => createHash('sha256').update(saidOf(careOf(row), signersOf(row)) + saveWaits(waitsOf(row))).digest('hex').slice(0, 12);
/** The signatures of a booking for a location that has none on file for the child. */
const newSignatures = (row: Record<string, any>, kid: Pick<KidView, 'waivers'>): Signature[] => signaturesOf(row, String(row.location_id)).filter(one => !kid.waivers[one.at]?.on);

/** What of one booking is not on the child yet. Null when there is nothing to ask. */
function toldOf(row: Record<string, any>, kid: KidView): Told | null {
  const care = careOf(row), over = row.live !== true, waits = waitsOf(row);
  const own = row.held === true && row.made_kid === true && String(row.kid_id) === kid.kidId;
  // The parent on a line that this booking made is only the person who typed it.
  const parents = own ? [] : kid.parents;
  const pickup = over ? [] : care.pickup.filter(person => named(waits.pickup, person.name) && !has(kid.pickup, person.name) && !has(parents, person.name));
  const mayNot = care.mayNot.filter(person => named(waits.mayNot, person.name) && !has(kid.mayNot, person.name)).map(person => ({ ...person, parent: has(parents, person.name) }));
  const known = [...kid.emergency, ...parents];
  const emergency = !over && waits.emergency && care.emergencyPhone && !known.some(person => digits(person.phone) === digits(care.emergencyPhone)) ? { name: care.emergencyName || '', phone: care.emergencyPhone } : null;
  const noAllergies = !over && waits.noAllergies === true && care.noAllergies && !kid.allergies.length && !kid.noAllergiesOn;
  const medical = !over && waits.medical === true && care.medicalNotes && !hasAnswer(kid.medicalNotes, care.medicalNotes) ? care.medicalNotes : null;
  const payer = !over && waits.payer === true && (own ? kid.twins.length > 0 : !has(parents, row.buyer_name) && !has(kid.pickup, row.buyer_name));
  const signed = over || !waits.waiver ? [] : newSignatures(row, kid);
  if (!pickup.length && !mayNot.length && !emergency && !noAllergies && !medical && !payer && !signed.length) return null;
  return {
    own, source: row.source === 'after_school' ? 'after_school' : 'camp', orderKidId: String(row.id), version: versionOf(row), at: new Date(row.created_at).toISOString(), buyerName: String(row.buyer_name), buyerPhone: String(row.buyer_phone),
    pickup: payer ? pickup.filter(person => !sameName(person.name, row.buyer_name)) : pickup, mayNot, emergency, noAllergies, medical,
    payer: payer ? { name: String(row.buyer_name), phone: String(row.buyer_phone), relation: care.pickup.find(person => sameName(person.name, row.buyer_name))?.relation || '' } : null,
    tookOff: pickup.filter(person => wasTakenOff(row.taken_off?.pickup ?? [], person.name)).map(person => person.name),
    waiver: signed.length ? { signer: [...new Set(signed.map(one => one.signer))].join(' and '), on: chicagoToday(signed[0].on), where: signed.map(one => partyPlace(one.at).school).join(' and ') } : null, over,
  };
}

/**
 * SQL: answers that wait. $1 is the children, $2 is today. `live`: the child still comes. When two
 * lines on one date were joined, one of the two places is gone and the child still comes. A night
 * counts one day longer, because a child may be picked up after midnight. Without a date that is
 * live, only an answer with a "may NOT pick up" name waits, and the date it was typed for is shown. A
 * date the child comes to with the free credit of that payment is live too, also at the other location.
 */
const CAMP_WAITING = `select 'camp' as source, c.*, c.id::text as id, c.kid_id::text as kid_id, c.no_allergies_on::text as no_allergies_on, coalesce(k.joined_to, k.id)::text as live_id, live_kid.taken_off, o.buyer_name, o.buyer_phone, o.created_at, o.location_id, place.live, place.session_id::text as session_id, place.kind, place.location_id as place_at
    from gn_order_kids c join gn_kids k on k.id = c.kid_id join gn_kids live_kid on live_kid.id = coalesce(k.joined_to, k.id) join gn_orders o on o.id = c.order_id
    join lateral (select * from (select coalesce(p.session_id, i.session_id) as session_id, s.kind, s.location_id, i.n,
           exists (select 1 from gn_session_days d where d.session_id = s.id and d.on_day >= $2::date - 1)
             and coalesce(p.status = 'on' or k.joined_to is not null and exists (select 1 from gn_spots q where q.session_id = s.id and q.kid_id = k.joined_to and q.status = 'on'), false) as live
         from gn_order_items i
         left join lateral (select x.session_id, x.status from gn_spots x where x.order_item_id = i.id or x.status = 'on' and x.credit_id in (select g.id from gn_credits g where g.order_item_id = i.id) order by (x.status = 'on') desc, x.off_at desc nulls last limit 1) p on true
         join gn_sessions s on s.id = coalesce(p.session_id, i.session_id) where i.order_kid_id = c.id) every order by live desc, n limit 1) place on true
   where c.waits is not null and (place.live or c.waits ? 'mayNot')`;
/** The same for an After School sign-up. `live`: the membership staff made with it is not over. */
const AFTER_SCHOOL_WAITING = `select c.*, c.kid_id::text as kid_id, coalesce(k.joined_to, k.id)::text as live_id, live_kid.taken_off, place.live, null as session_id, 'after_school' as kind, c.location_id as place_at
    from (${afterSchoolAnswers('r.waits is not null')}) c join gn_kids k on k.id = c.kid_id join gn_kids live_kid on live_kid.id = coalesce(k.joined_to, k.id)
    join lateral (select exists (select 1 from memberships ms where ms.id = c.membership_id and ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') and (ms.ends_on is null or ms.ends_on >= $2::date)) as live) place on true
   where (place.live or c.waits ? 'mayNot')`;

/** SQL: After School sign-ups, with the names of the columns of gn_order_kids and gn_orders. */
function afterSchoolAnswers(where: string): string {
  return `select 'after_school' as source, r.id::text as id, r.kid_id, r.membership_id, r.location_id, r.parent_name as buyer_name, coalesce(r.phone, '') as buyer_phone, coalesce(r.agreed_at, r.created_at) as created_at, r.held, r.made_kid, r.waits, r.applied, r.told_answer,
       r.care->>'allergies' as allergies, case when (r.care->>'noAllergies')::boolean then coalesce(r.agreed_at, r.created_at)::date::text end as no_allergies_on, r.care->>'emergencyName' as emergency_name, r.care->>'emergencyPhone' as emergency_phone,
       coalesce(r.care->'pickup', '[]') as pickup, coalesce(r.care->'mayNot', '[]') as may_not, r.waiver_at as waiver_signed_at, r.waiver_signer, r.waiver_version, null::jsonb as waivers from gn_after_school_requests r where ${where}`;
}
const tableOf = (row: Record<string, any>): string => (row.source === 'after_school' ? 'gn_after_school_requests' : 'gn_order_kids');
/** The table is there after migration 257. */
const hasAfterSchool = async (db: Db): Promise<boolean> => (await db.query(`select to_regclass('public.gn_after_school_requests') is not null as there`)).rows[0]?.there === true;

/** Every answer that waits, of both tables, the oldest first. `$1` of `where` is `value`, and $2 is today. */
async function waiting(db: Db, where: string, value: unknown, today: string): Promise<Record<string, any>[]> {
  const camp = (await db.query(`${CAMP_WAITING} and ${where} order by o.created_at, c.n limit 400`, [value, today])).rows;
  if (!(await hasAfterSchool(db))) return camp;
  const school = (await db.query(`${AFTER_SCHOOL_WAITING} and ${where.replaceAll('o.location_id', 'c.location_id').replaceAll('place.location_id', 'c.location_id')} order by c.created_at, c.id limit 400`, [value, today])).rows;
  return school.length ? [...camp, ...school].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()) : camp;
}
const OF_KIDS = `coalesce(k.joined_to, k.id) = any($1::uuid[])`;

/** Puts them on each child. The twins have to be there first. */
export async function loadTold(db: Db, kids: KidView[], today: string): Promise<void> {
  const ids = kids.map(kid => kid.kidId).filter(Boolean);
  const rows = !ids.length ? [] : await waiting(db, OF_KIDS, ids, today);
  for (const row of rows) for (const kid of kids.filter(one => one.kidId === row.live_id)) {
    const told = toldOf(row, kid);
    if (told) kid.told.push(told);
  }
  // Typed about another line that may be this child: the name is a warning here too, until staff say who is who.
  const twins = kids.flatMap(kid => kid.twins).filter(twin => twin.kidId);
  const others = twins.length ? await waiting(db, `${OF_KIDS} and c.waits ? 'mayNot'`, [...new Set(twins.map(twin => twin.kidId))], today) : [];
  for (const row of others) for (const twin of twins.filter(one => one.kidId === row.live_id)) {
    twin.toldMayNot.push(...careOf(row).mayNot.filter(person => named(waitsOf(row).mayNot, person.name) && !has(twin.mayNot, person.name)).map(person => ({ ...person, buyerName: String(row.buyer_name) })));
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

/** Where an answer is asked about: at the location the child comes to, and otherwise where it was paid. */
const ASKED_AT = `(case when place.live then place.location_id else o.location_id end)`;
/** For Needs a look: every child of a location with an answer that waits. */
export async function toldRows(ctx: Ctx, locationId: string): Promise<Record<string, unknown>[]> {
  const { pool, actor, today } = ctx;
  const ids = await waiting(pool, `${ASKED_AT} = $1`, locationId, today);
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
const NOBODY: Care = { allergies: null, noAllergies: false, emergencyName: null, emergencyPhone: null, pickup: [], mayNot: [], medicalNotes: null };
const contactOf = (care: Care) => `${tidy(care.emergencyName).toLowerCase()}|${digits(care.emergencyPhone)}`;
/** Allergies other bookings of this child say. A page that takes its own answer back does not take theirs. */
const alsoSaid = async (client: Sql, kid: KidRow, orderKidId: unknown): Promise<string[]> => (await client.query(
  `select c.allergies from gn_order_kids c join gn_kids k on k.id = c.kid_id where coalesce(k.joined_to, k.id) = $1 and c.id <> $2 and c.allergies is not null`, [kid.id, orderKidId])).rows.map(row => String(row.allergies));

/** The same for medical notes. */
const alsoSaidMedical = async (client: Sql, kid: KidRow, orderKidId: unknown): Promise<string[]> => (await client.query(
  `select c.medical_notes from gn_order_kids c join gn_kids k on k.id = c.kid_id where coalesce(k.joined_to, k.id) = $1 and c.id <> $2 and c.medical_notes is not null`, [kid.id, orderKidId])).rows.map(row => String(row.medical_notes));

/**
 * Saves the answers of one booked child on the child of the lists, who is locked, or holds them.
 * `row` is the row of gn_order_kids, or of gn_after_school_requests with `source` in it, before the change, `before` what it said earlier. `desk`: staff
 * typed it with the caller on the phone, so it counts.
 */
export async function keepOrHold(client: Sql, kid: KidRow, row: Row, said: { care: Care; before: Care | null; by: string; buyerName: string; desk?: boolean; waivers: Signature[] }): Promise<void> {
  const { care, before, by } = said, own = row.made_kid === true && String(row.kid_id) === String(kid.id);
  if (said.desk || (own && !(await hasTwin(client, String(kid.id))))) {
    await letCount(client, kid, row, said, own);
    return;
  }
  // Somebody staff confirmed earlier, and the same family takes off again, goes.
  const applied = row.applied as Care | null, stays = (applied?.pickup ?? []).filter(person => has(care.pickup, person.name));
  const fewer = !!applied && stays.length < applied.pickup.length;
  // A signature counts by itself only from a parent on file. On a line this booking made, the parent is only who typed it.
  const filed = waiversOf(kid), unsigned = said.waivers.filter(one => !filed[one.at]?.on), parents = unsigned.length && !own ? await parentNames(client, kid) : [];
  const signs = unsigned.filter(one => parents.some(name => sameName(name, one.signer)));
  await keepAnswers(client, kid, {
    answers: { ...NOBODY, allergies: care.allergies, noAllergies: own && care.noAllergies, pickup: fewer ? stays : [] }, before: before || fewer ? { ...NOBODY, pickup: fewer ? applied!.pickup : [], mayNot: before?.mayNot ?? [] } : null, aboutNot: care.mayNot,
    by, from: said.buyerName, studentSays: await studentAllergies(client, kid.member_id), waivers: signs,
  });
  // Only what is new is asked about, and what waited already. The rest was answered, or it counted.
  const now = waitsOf(row), fresh = {
    pickup: care.pickup.filter(person => !before || !has(before.pickup, person.name)).map(person => person.name), mayNot: care.mayNot.filter(person => !before || !has(before.mayNot, person.name)).map(person => person.name),
    emergency: !!care.emergencyPhone && (!before || contactOf(before) !== contactOf(care)), noAllergies: care.noAllergies && !before?.noAllergies, payer: !row.held, waiver: unsigned.length > signs.length,
    // Medical notes of somebody who is not confirmed never go on the child by themselves. Words that are on file already ask nothing.
    medical: !!care.medicalNotes && care.medicalNotes !== (before?.medicalNotes ?? null) && !hasAnswer(tidy(kid.medical_notes) || null, care.medicalNotes),
  };
  const waits: Waits = {
    pickup: [...care.pickup.filter(person => named(now.pickup, person.name)).map(person => person.name), ...fresh.pickup], mayNot: [...(now.mayNot ?? []), ...fresh.mayNot],
    emergency: now.emergency || fresh.emergency, noAllergies: (now.noAllergies || fresh.noAllergies) && care.noAllergies, medical: (now.medical || fresh.medical) && !!care.medicalNotes, payer: now.payer || fresh.payer, waiver: now.waiver || fresh.waiver,
  };
  await client.query(
    `update ${tableOf(row)} set held = true, told_answer = case when $2 then null else told_answer end, applied = $3::jsonb, waits = $4::jsonb where id = $1`,
    [row.id, saveWaits(fresh) !== null, applied ? JSON.stringify({ ...applied, pickup: stays }) : null, saveWaits(waits)]);
}

/**
 * The answers of a family about its own child count at once. All but two: a person staff took off the
 * pickup list, and the family types as new, waits until somebody called. While anybody may NOT pick up
 * the child, so does every name that is added later: the page is only as safe as its link. Staff on the
 * phone with the caller are that somebody.
 */
async function letCount(client: Sql, kid: KidRow, row: Row, said: { care: Care; before: Care | null; by: string; buyerName: string; desk?: boolean; waivers: Signature[] }, own: boolean): Promise<void> {
  const { care, before } = said, off = takenOffOf(kid).pickup, now = waitsOf(row), guarded = !!before && (before.mayNot.length > 0 || (Array.isArray(kid.may_not) && kid.may_not.length > 0));
  const isNew = (name: string) => !before || !has(before.pickup, name) || named(now.pickup, name), listed = (Array.isArray(kid.pickup) ? kid.pickup : []) as Person[];
  const ask = said.desk ? [] : care.pickup.filter(({ name }) => isNew(name) && !has(listed, name) && (guarded || wasTakenOff(off, name))).map(person => person.name);
  await keepAnswers(client, kid, {
    answers: { ...care, pickup: care.pickup.filter(person => !named(ask, person.name)) }, before, by: said.by, from: own ? null : said.buyerName,
    studentSays: await studentAllergies(client, kid.member_id), waivers: said.waivers, alsoSaid: before?.allergies ? await alsoSaid(client, kid, row.id) : [],
    alsoSaidMedical: before?.medicalNotes ? await alsoSaidMedical(client, kid, row.id) : [],
  });
  const waits = saveWaits({ ...now, pickup: ask, emergency: now.emergency && !!before && contactOf(before) === contactOf(care), medical: false });
  await client.query(`update ${tableOf(row)} set waits = $2::jsonb, told_answer = case when $3 then null else told_answer end where id = $1`, [row.id, waits, ask.some(name => !named(now.pickup, name))]);
}

/** The parents on file of a child: the family of the student, or the one written on the line. */
async function parentNames(db: Db, kid: KidRow): Promise<string[]> {
  const rows = kid.member_id ? (await db.query(`select concat_ws(' ', g.first_name, g.last_name) as name from members m join guardian_families gf on gf.family_id = m.family_id join guardians g on g.id = gf.guardian_id where m.id = $1`, [kid.member_id])).rows : [];
  return rows.length ? rows.map(row => String(row.name)) : [kid.parent_name].filter(Boolean).map(String);
}

/** Staff said a line that a booking made is another child. Then its own answers are the only ones, and go on it. */
export async function releaseHeld(client: Sql, kidId: string): Promise<void> {
  const camp = (await client.query(
    `select c.*, c.id::text as id, c.no_allergies_on::text as no_allergies_on, o.buyer_name, o.location_id from gn_order_kids c join gn_orders o on o.id = c.order_id where c.kid_id = $1 and c.made_kid and c.held`, [kidId])).rows;
  const rows = [...camp, ...(await hasAfterSchool(client) ? (await client.query(afterSchoolAnswers('r.kid_id = $1 and r.made_kid and r.held'), [kidId])).rows : [])] as Row[];
  if (!rows.length || await hasTwin(client, kidId)) return;
  for (const row of rows) {
    const kid = await lockLiveKid(client, kidId);
    if (!kid || String(kid.id) !== kidId) return;
    // Staff may have written down another emergency contact on the line meanwhile. That one stays, and they ask about the one that was typed.
    const care = careOf(row), other = kid.emergency_phone && care.emergencyPhone && digits(kid.emergency_phone) !== digits(care.emergencyPhone);
    await letCount(client, kid, { ...row, waits: other ? { emergency: true } : null }, { care: other ? { ...care, emergencyName: null, emergencyPhone: null } : care, before: null, by: 'Online', buyerName: String(row.buyer_name), waivers: signaturesOf(row, String(row.location_id)) }, true);
    await client.query(`update ${tableOf(row)} set held = false${other ? `, waits = coalesce(waits, '{}') || '{"emergency": true}'` : ''} where id = $1`, [row.id]);
    if (row.source === 'after_school') await forgetCare(client, row.id);
  }
}

/** What a family typed for After School is not kept once nothing of it waits. */
export const forgetCare = (client: Sql, id: unknown) => client.query(`update gn_after_school_requests set care = null where id = $1 and status = 'enrolled' and waits is null`, [id]);

export type Counted = { name: string; counts: boolean; words: string | null };
/** What of one booked child counts now, for the page of who paid. */
export type WhoCounts = { payer: boolean; pickup: Counted[]; mayNot: Counted[]; emergency: { counts: boolean; words: string | null } | null };

/**
 * Who may pick up a child, and who may not, by the names this family typed: whether each one counts
 * at the door already, and what happens next when it does not. A line made by a booking that waits
 * says that nobody does. Somebody who is not a parent on file does not hear which of the names are on
 * file already: a stranger could type names here until one of them counts. A parent also hears when
 * staff took a person off, or wrote down another emergency contact.
 */
export async function whoCounts(db: Db, orderId: string): Promise<Map<string, WhoCounts>> {
  const rows = (await db.query(
    `select c.id::text as id, c.pickup as said_pickup, c.may_not as said_may_not, c.emergency_phone as said_phone, c.told_answer, c.applied, c.waits, o.buyer_name, c.held and c.made_kid and c.kid_id = k.id as nobody, k.pickup, k.may_not, k.taken_off, k.member_id, k.parent_name, k.emergency_phone,
            coalesce((select jsonb_agg(jsonb_build_object('name', concat_ws(' ', g.first_name, g.last_name), 'phone', g.phone)) from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id), '[]') as parents,
            coalesce((select jsonb_agg(jsonb_build_object('name', concat_ws(' ', x.first_name, x.last_name), 'phone', x.phone, 'kind', x.kind)) from member_contacts x where x.family_id = m.family_id and x.kind in ('pickup', 'emergency') and (x.member_id is null or x.member_id = m.id)), '[]') as contacts
       from gn_order_kids c join gn_orders o on o.id = c.order_id left join gn_kids x on x.id = c.kid_id left join gn_kids k on k.id = coalesce(x.joined_to, x.id) left join members m on m.id = k.member_id where c.order_id = $1`, [orderId])).rows;
  return new Map(rows.map(row => {
    const parents = row.parents as Array<{ name: string; phone: string }>, contacts = row.contacts as Array<{ name: string; phone: string; kind: string }>, waits = waitsOf(row), off = takenOffOf(row);
    const names: unknown[] = row.nobody ? [] : [...(parents.length ? parents.map(one => one.name) : [row.parent_name]), ...contacts.filter(one => one.kind === 'pickup').map(one => one.name), ...(row.pickup ?? []).map((person: Person) => person.name)];
    const barred = (row.may_not ?? []) as MayNot[], can = (name: unknown) => names.some(one => sameName(one, name)) && !has(barred, String(name)), payer = can(row.buyer_name);
    const hears = payer || row.told_answer === 'used', knows = (name: string) => hears || has(row.applied?.pickup ?? [], name), open = row.told_answer == null;
    const phones = [row.emergency_phone, ...parents.map(one => one.phone), ...contacts.filter(one => one.kind === 'emergency').map(one => one.phone)].map(digits);
    const known = hears && !row.nobody && phones.includes(digits(row.said_phone));
    return [String(row.id), {
      payer,
      pickup: ((row.said_pickup ?? []) as Person[]).map(({ name }) => {
        const counts = knows(name) && can(name);
        return { name, counts, words: counts ? null
          : payer && !named(waits.pickup, name) && wasTakenOff(off.pickup, name) ? `Our staff took ${name} off the list. Text us at ${PARTY_TEXT} to change that.`
          : named(waits.pickup, name) || (!hears && open) ? (payer ? `We will call you before ${name} can pick up.` : `We will call the parent we have on file before ${name} can pick up.`)
          : `${name} is not on the pickup list. Text us at ${PARTY_TEXT}.` };
      }),
      mayNot: ((row.said_may_not ?? []) as MayNot[]).map(({ name }) => {
        const counts = hears && has(barred, name);
        return { name, counts, words: counts ? null
          : named(waits.mayNot, name) || (!hears && open) ? `We will call you before this counts. If it is urgent, text ${PARTY_TEXT} now.`
          : payer && wasTakenOff(off.mayNot, name) ? `Our staff took ${name} off this list. Text us at ${PARTY_TEXT} to change that.`
          : `This does not count. Text us at ${PARTY_TEXT}.` };
      }),
      emergency: !row.said_phone ? null : { counts: known, words: known ? null
        : waits.emergency || (!hears && open) ? (payer ? 'We will call you before we use this contact.' : 'We will call the parent we have on file before we use this contact.')
        : payer ? `Our staff wrote down another emergency contact. Text us at ${PARTY_TEXT} to change that.` : `This contact does not count. Text us at ${PARTY_TEXT}.` },
    }];
  }));
}

/** Staff talked to a parent on file. `use` names the parts that are right. Nothing chosen: none of it is used. */
export async function answerTold(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const school = isUuid(id) && await hasAfterSchool(pool) ? (await pool.query(`select kid_id::text as kid_id from gn_after_school_requests where id = $1`, [id])).rows[0] : null;
  const seen = school ?? (isUuid(id) ? (await pool.query(
    `select c.kid_id::text as kid_id, o.location_id, array(select s.location_id from gn_order_items i join gn_credits g on g.order_item_id = i.id join gn_spots p on p.id = g.used_spot_id join gn_sessions s on s.id = p.session_id where i.order_kid_id = c.id and p.status = 'on') as also
       from gn_order_kids c join gn_orders o on o.id = c.order_id where c.id = $1`, [id])).rows[0] : null);
  if (!seen?.kid_id) throw notFound();
  // Paid at one location, and the child comes to the other one with a free credit: that desk answers it too.
  if (school) needAfterSchool(ctx, AFTER_SCHOOL_AT);
  else needCamps(ctx, (seen.also as string[]).find(at => ctx.sides.camps.includes(at)) ?? String(seen.location_id));
  needDesk(actor, 'answer this');
  const use = Array.isArray(body.use) ? body.use.map(String) : [];
  if (!use.every(part => (TOLD_PARTS as readonly string[]).includes(part))) throw refuse(400, 'bad_answer', 'Choose what is right. Nothing was saved.');
  if (use.length && body.asked !== true) throw refuse(400, 'ask_first', 'Call a parent on file first, and check the box. Nothing was saved.');
  const kidId = await withTx(pool, async client => {
    const kid = (await lockLiveKid(client, seen.kid_id))!;
    await client.query(`select id from ${school ? 'gn_after_school_requests' : 'gn_order_kids'} where id = $1 for update`, [id]);
    const row = (await waiting(client, 'c.id::text = $1::text', id, today))[0];
    const view = await loadKid(client, actor, today, String(kid.id)), told = row ? toldOf(row, view) : null;
    if (!told || told.version !== body.version) throw refuse(409, 'changed', 'This was answered or changed just now. Nothing was saved. Look again.');
    if (told.own) throw refuse(409, 'same_child_first', `Another child has this name. Say first whether it is the same child. Nothing was saved.`);
    const used = (part: string) => use.includes(part);
    const people = [...(used('pickup') ? told.pickup : []), ...(used('payer') && told.payer ? [{ ...told.payer, relation: told.payer.relation || (school ? 'Signed up online' : 'Paid online') }] : [])];
    // A name that is set aside opens the door again, so it is written down what staff checked, and with whom.
    const aside = used('may_not') ? [] : told.mayNot.map(person => person.name), checked = readChecked(body.checked, told.mayNot.map(person => person.name));
    if (aside.length && !checked) throw refuse(400, 'say_what', `Write what you checked about ${aside.join(' and ')}, and with whom. Nothing was saved.`);
    const care: Care = {
      ...NOBODY, pickup: people, mayNot: used('may_not') ? told.mayNot.map(({ name, note }) => ({ name, note })) : [], noAllergies: used('no_allergies') && told.noAllergies,
      emergencyName: used('emergency') ? told.emergency?.name || null : null, emergencyPhone: used('emergency') ? told.emergency?.phone ?? null : null,
      medicalNotes: used('medical') ? told.medical : null,
    };
    const both = care.pickup.find(person => has([...care.mayNot, ...view.mayNot], person.name));
    if (both) throw refuse(409, 'bad_people', `${both.name} would be on both lists. Choose one. Nothing was saved.`);
    if (use.length) await keepAnswers(client, kid, { answers: care, before: null, by: actor.email, from: told.buyerName, studentSays: await studentAllergies(client, kid.member_id), waivers: used('waiver') && told.waiver ? newSignatures(row, view) : [] });
    const before = row.applied as Care | null;
    await client.query(
      `update ${tableOf(row)} set told_answer = $2, told_at = clock_timestamp(), told_by = $3, applied = $4::jsonb, told_checked = $5::jsonb, waits = null where id = $1`,
      [id, use.length ? 'used' : 'not_used', actor.email, use.length || before ? JSON.stringify({ ...NOBODY, pickup: [...(before?.pickup ?? []), ...care.pickup] }) : null, checked ? JSON.stringify(checked) : null]);
    // The same person said the same with another booking: one answer is enough.
    const twins = (await waiting(client, OF_KIDS, [kid.id], today)).filter(one => String(one.id) !== id && sameName(one.buyer_name, row.buyer_name) && digits(one.buyer_phone) === digits(row.buyer_phone) && saidOf(careOf(one), signersOf(one)) === saidOf(careOf(row), signersOf(row)));
    for (const one of twins) await client.query(`update ${tableOf(one)} set told_answer = $2, told_at = clock_timestamp(), told_by = $3, told_checked = $4::jsonb, waits = null where id = $1`, [one.id, use.length ? 'used' : 'not_used', actor.email, checked ? JSON.stringify(checked) : null]);
    for (const one of [row, ...twins]) if (one.source === 'after_school') await forgetCare(client, one.id);
    await audit(client, {
      by: actor.email, action: use.length ? 'gn_told_used' : 'gn_told_not_used', entity: 'gn_kid', id: String(kid.id), locationId: String(kid.location_id),
      text: use.length ? `Asked a parent on file about what ${told.buyerName} typed on the website, and used it.` : `Did not use what ${told.buyerName} typed on the website.${checked ? ` Checked: ${checked.what}, with ${checked.with}.` : ''}`, more: { orderKidId: id, use, told: { ...told, medical: told.medical ? true : null }, checked },
    });
    return String(kid.id);
  });
  return { status: 200, body: { kid: await loadKid(pool, actor, today, kidId) } };
}
