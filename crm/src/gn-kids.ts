/**
 * A child in a Go Ninja program, for every Go Ninja list.
 *
 *   POST /v1/goninja/kids      what staff write down: allergies, pickup people, grade, days, waiver
 *   GET  /v1/goninja/kids?q=   find a child to add to a camp or a night
 *   POST /v1/goninja/kids/same two lines with one name: the same child, or another one
 *
 * A linked student's name, birth date, and parents come from the student's page. Allergies,
 * pickup people, and emergency contacts are shown from both places, each marked with where it
 * is from, and only Go Ninja's own are written here. A fact nobody has given is empty, and the
 * page says "Nothing on file". It never says "None".
 *
 * A child who came in two ways, from a camp list and as a student, can have two lines. An allergy
 * or a "may not pick up" on one must not be missed on the other, so each shows what the other
 * says until staff say whether it is one child. That holds for lines of every location: an allergy
 * and a "may not pick up" are for safety, so the desk sees them, and nothing else of a line it may
 * not open. Only a login that may open both can put them together.
 */
import { afterSchoolStudents } from './after-school.ts';
import { canSeeLocation, type Actor } from './auth.ts';
import { asDay, chicagoToday } from './dates.ts';
import {
  audit, GnRefusal, isDesk, needDesk, needManager, notFound, notOn, readPhone, readText, refuse, refuseCards, staffNames, versionSql, type Answer, type Ctx, type Db,
} from './gn-access.ts';
import { AFTER_SCHOOL_AT, ageOn, closeTo, isDay, isGnLocation, maybeOneName, nameLettersSql, nameWords, fullNameKind, phoneWords, sameName, saysSomething, tidy, WEEKDAYS, type GnLocation } from './gn-words.ts';
import { MEDICAL_MOST, takenOffAfter, waiversOf } from './gn-answers.ts';
import { loadTold, releaseHeld, waitingNames, type Told } from './gn-told.ts';
import { loadMoneyTaken } from './money-back.ts';
import { escapeLike } from './member-search.ts';
import { joinName } from './names.ts';
import { isUuid, withTx, type Sql } from './query.ts';
import { SCHOOL_LIST } from './school-scope.ts';

type From = 'student' | 'goninja';
export type Person = { name: string; phone: string; relation: string };
export type MayNot = { name: string; note: string };
/**
 * Another line that may be the same child: the same name, a middle name on one of them, or a new
 * name under the old GymDesk number (`renamed`). `canJoin`: this login may put the two together.
 */
export type Twin = { canJoin: boolean; renamed: boolean; kidId: string | null; memberId: string | null; first: string; last: string; age: number | null; parentName: string; /** A parent is on file at a location this login does not have, so the name is not told. */ parentElsewhere: boolean; allergies: string[]; noAllergiesOn: string | null; mayNot: MayNot[]; /** Typed online about this other line, and not answered. */ toldMayNot: Array<MayNot & { buyerName: string }> };
/** `barred`: this name is on the "may not pick up" list, so no page says this person can pick up. */
type Barred = { barred?: true; /** Somebody typed online that this person may NOT pick up. Nobody is asked by calling this person. */ toldNot?: true };
/** Who put this name on file, and when. Only told while anybody may NOT pick up the child. Names from before this was kept have none. `by` is empty for a name from the student's page. */
type Added = { added?: { by: string; at: string } };
/**
 * Only while anybody may NOT pick up the child: somebody on file who needs a photo ID too.
 *   no_name  "Dad" or "Mike" does not say who it is, so it approves nobody
 *   look     it can be a name or not, like Marc Parent or Mike Cousin
 *   new      put on file or given another name today
 */
export type AskId = 'no_name' | 'look' | 'new';
type OnFile = Barred & Added & { askId?: AskId };
export type KidView = {
  kidId: string | null; memberId: string | null; version: string | null; first: string; last: string; age: number | null; birthDate: string | null;
  allergies: Array<{ text: string; from: From }>; noAllergiesOn: string | null;
  /** Dietary restrictions, medications, or other medical notes. Staff only. */
  medicalNotes: string | null;
  parents: Array<{ name: string; phone: string; email?: string } & OnFile>;
  pickup: Array<Person & { from: From } & OnFile>; mayNot: MayNot[]; emergency: Array<Person & { from: From } & Barred>;
  grade: string | null; school: string | null; arrives: string | null; days: string[] | null;
  /** For the location `at`: the one of the list the child is on, and otherwise the one of the child. */
  waiver: { on: string | null; note: string | null; at: string | null };
  /** Every waiver on file, by location. Each location is another company. */
  waivers: Record<string, { on: string | null; note: string | null }>; note: string; visit: unknown; twins: Twin[];
  /** Staff said these are another child. The page can bring the question back. */
  apart: Twin[];
  /** Typed on the website and not confirmed by a parent on file. See gn-told.ts. */
  told: Told[];
};

export type KidRow = Record<string, any>;
/** SQL: a child with its version and its dates as text. */
export const KID = `select k.*, k.birth_date::text as birth_date, k.no_allergies_on::text as no_allergies_on, k.waiver_on::text as waiver_on, ${versionSql('k.updated_at')} as version from gn_kids k`;

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? value as T[] : []);
const words = (value: unknown): string => String(value ?? '').trim();

/** Everybody who may NOT pick up the child, also from another entry that may be the same child. */
export const barredFrom = (kid: KidView): MayNot[] => [...kid.mayNot, ...kid.twins.flatMap(twin => twin.mayNot)];
/** Whether anybody may NOT pick up the child, or was typed online as such and nobody answered yet. */
const isGuarded = (kid: KidView): boolean => barredFrom(kid).length > 0 || waitingNames(kid).length > 0;
/** Whether somebody on file needs a photo ID while anybody is barred. `since` is the day the child came, so a night that ends after midnight is one day. */
export function askIdOf(kid: KidView, person: { name: string } & Added, since: string): AskId | null {
  const kind = fullNameKind(person.name, kid.first, kid.last);
  if (kind === 'no') return 'no_name';
  if (person.added && chicagoToday(new Date(person.added.at)) >= since) return 'new';
  return kind === 'ask' ? 'look' : null;
}

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

/** The child as the list of one location shows it: only a waiver of that location counts there. */
export const atLocation = (kid: KidView, at: string): KidView => ({ ...kid, waiver: { ...(kid.waivers[at] ?? { on: null, note: null }), at } });

export type Kids = { byKid: Map<string, KidView>; byMember: Map<string, KidView> };

/** Every list reads children here, so an allergy looks the same on all of them. */
export async function loadKids(db: Db, actor: Actor, today: string, want: { kidIds?: string[]; memberIds?: string[]; twins?: boolean }): Promise<Kids> {
  const rows = (await db.query(`${KID} where k.id = any($1::uuid[]) or k.member_id = any($2::uuid[])`, [want.kidIds || [], want.memberIds || []])).rows;
  const memberIds = [...new Set([...want.memberIds || [], ...rows.map(row => row.member_id).filter(Boolean).map(String)])];
  const members = memberIds.length ? (await db.query(
    `select m.id::text as id, m.family_id::text as family_id, m.first_name, m.last_name, m.birth_date::text as birth_date, m.medical_notes, m.restrictions
       from members m where m.id = any($1::uuid[])`, [memberIds])).rows : [];
  const families = [...new Set(members.map(row => String(row.family_id)))];
  const guardians = families.length ? (await db.query(
    `select gf.family_id::text as family_id, g.id::text as id, g.first_name, g.last_name, g.phone, g.email,
            (select jsonb_build_object('by', a.actor_email, 'at', a.at) from profile_audit a where a.entity_type = 'guardian' and a.entity_id = g.id and a.field in ('firstName', 'lastName') order by a.at desc limit 1) as named
       from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = any($1::uuid[]) group by gf.family_id, g.id order by bool_or(gf.role = 'payer') desc, g.first_name, g.id`, [families])).rows : [];
  const contacts = families.length ? (await db.query(
    `select c.family_id::text as family_id, c.member_id::text as member_id, c.kind, c.first_name, c.last_name, c.phone, c.relationship, c.updated_at
       from member_contacts c where c.family_id = any($1::uuid[]) and c.kind in ('pickup', 'emergency') order by c.sort_order, c.created_at, c.id`, [families])).rows : [];
  const nameOf = await staffNames(db, [...rows.flatMap(row => [row.parent_by, ...list<Stamp>(row.pickup).map(person => person.by)]), ...guardians.map(g => g.named?.by)]);
  const added = (by: unknown, at: unknown): Added => (at ? { added: { by: by ? nameOf(by) : '', at: new Date(at as string).toISOString() } } : {});

  const view = (row: KidRow | null, member: Record<string, any> | null): KidView => {
    const mine = <T extends { from: From }>(kind: string): T[] => (member ? contacts.filter(c => c.kind === kind && c.family_id === member.family_id && (!c.member_id || c.member_id === member.id)) : [])
      .map(c => ({ name: joinName(c.first_name, c.last_name), phone: phoneWords(c.phone), relation: words(c.relationship), from: 'student' as const, ...(kind === 'pickup' ? added('', c.updated_at) : {}) })) as unknown as T[];
    const allergies = [
      ...(member ? [...new Set([member.medical_notes, member.restrictions].filter(saysSomething).map(words))].map(text => ({ text, from: 'student' as const })) : []),
      ...(row?.allergies ? [{ text: words(row.allergies), from: 'goninja' as const }] : []),
    ];
    const family = member ? guardians.filter(g => g.family_id === member.family_id).map(g => ({ name: joinName(g.first_name, g.last_name), phone: phoneWords(g.phone), email: words(g.email), ...added(g.named?.by, g.named?.at) })) : [];
    const typed = row && (row.parent_name || row.parent_phone || row.parent_email) ? [{ name: words(row.parent_name), phone: words(row.parent_phone), email: words(row.parent_email), ...added(row.parent_by, row.parent_at) }] : [];
    const birthDate = asDay(member ? member.birth_date ?? row?.birth_date : row?.birth_date);
    return {
      kidId: row ? String(row.id) : null, memberId: member ? String(member.id) : null, version: row ? String(row.version) : null,
      first: words(member?.first_name ?? row?.first_name), last: words(member?.last_name ?? row?.last_name),
      age: ageOn(birthDate, today) ?? (row?.age == null ? null : Number(row.age)), birthDate,
      allergies, noAllergiesOn: allergies.length ? null : row?.no_allergies_on ?? null,
      medicalNotes: row?.medical_notes ? words(row.medical_notes) || null : null,
      parents: (family.length ? family : typed).map(({ email, ...person }) => (isDesk(actor) ? { ...person, email } : person)),
      pickup: [...mine<Person & { from: From }>('pickup'), ...list<Person & Stamp>(row?.pickup).map(({ by, at, ...person }) => ({ ...person, from: 'goninja' as const, ...added(by, at) }))],
      mayNot: list<MayNot>(row?.may_not),
      emergency: [...mine<Person & { from: From }>('emergency'), ...(row?.emergency_name || row?.emergency_phone ? [{ name: words(row.emergency_name), phone: words(row.emergency_phone), relation: '', from: 'goninja' as const }] : [])],
      grade: row?.grade ?? null, school: row?.school ?? null, arrives: row?.arrives ?? null, days: row?.days?.length ? WEEKDAYS.filter(day => row.days.includes(day)) : null,
      waiver: { on: row?.waiver_on ?? null, note: row?.waiver_note ?? null, at: row ? String(row.location_id) : null }, waivers: waiversOf(row), note: words(row?.note), visit: null, twins: [], apart: [], told: [],
    };
  };
  const byMemberId = new Map(members.map(row => [String(row.id), row]));
  const byKid = new Map<string, KidView>(), byMember = new Map<string, KidView>();
  for (const row of rows) {
    const made = view(row, row.member_id ? byMemberId.get(String(row.member_id)) ?? null : null);
    byKid.set(String(row.id), made);
    if (made.memberId) byMember.set(made.memberId, made);
  }
  for (const [id, member] of byMemberId) if (!byMember.has(id)) byMember.set(id, view(null, member));
  const all = [...new Set([...byKid.values(), ...byMember.values()])];
  if (want.twins) { await findTwins(db, actor, today, all); await loadTold(db, all, today); }
  for (const kid of all) {
    const listed = barredFrom(kid), waits = waitingNames(kid), some = isGuarded(kid);
    for (const person of [...kid.parents, ...kid.pickup, ...kid.emergency]) {
      if (listed.some(one => closeTo(person.name, one.name) === 'same')) person.barred = true;
      if (waits.some(one => closeTo(person.name, one.name) === 'same')) person.toldNot = true;
    }
    for (const person of [...kid.parents, ...kid.pickup]) {
      const why = some && !person.barred ? askIdOf(kid, person, today) : null;
      if (why) person.askId = why;
      if (!some) delete person.added;
    }
  }
  return { byKid, byMember };
}

type Other = { kid_id: string | null; member_id: string | null; first: string; last: string; not_same: string[]; may_be: string[]; places: string[] };
type Ids = { kidId: string | null; memberId: string | null };
/** Staff said these two are not one child. A line that does not exist yet is known by its student. */
const saidApart = (a: Ids, aNot: string[], b: Ids, bNot: string[]): boolean => aNot.some(id => id === b.kidId || id === b.memberId) || bNot.some(id => id === a.kidId || id === a.memberId);

/** Puts the other lines that may be the same child on each child, from every location. A student who left counts too: the allergy on that page is still true. */
async function findTwins(db: Db, actor: Actor, today: string, kids: KidView[]): Promise<void> {
  if (!kids.length) return;
  const mine = kids.map(kid => kid.kidId).filter(Boolean) as string[];
  const rows = (await db.query(
    `with asked as materialized (select n, gn_runs(n) as runs, string_to_array(n, ' ') as words from (select distinct gn_name(x) as n from unnest($1::text[]) x) q where n <> ''),
          every as materialized (
       select k.id::text as kid_id, k.member_id::text as member_id, coalesce(m.first_name, k.first_name) as first, coalesce(m.last_name, k.last_name) as last, k.not_same::text[] as not_same, k.may_be::text[] as may_be,
              array(select k.location_id union select m.location_id where m.id is not null union select s.location_id from gn_spots p join gn_sessions s on s.id = p.session_id where p.kid_id = k.id and p.status = 'on') as places
         from gn_kids k left join members m on m.id = k.member_id where k.joined_to is null
       union all
       select null, m.id::text, m.first_name, m.last_name, '{}', '{}', array[m.location_id] from members m
        where not exists (select 1 from gn_kids k where k.member_id = m.id))
     select e.* from every e cross join lateral (select gn_name(concat_ws(' ', e.first, e.last)) as n offset 0) f cross join lateral (select gn_runs(f.n) as runs, string_to_array(f.n, ' ') as words offset 0) w
      where e.kid_id = any($2::text[]) or e.may_be && $2::text[] or e.kid_id in (select unnest(may_be)::text from gn_kids where id = any($2::uuid[]))
         or exists (select 1 from asked a where replace(a.n, ' ', '') = replace(f.n, ' ', '') or (cardinality(a.words) > 1 and cardinality(w.words) > 1 and (a.words <@ w.runs or w.words <@ a.runs)))`,
    [[...new Set(kids.map(kid => `${kid.first} ${kid.last}`))], mine])).rows as Other[];
  const self = new Map(rows.filter(row => row.kid_id).map(row => [row.kid_id, row]));
  const pairs = kids.map(kid => {
    const me = kid.kidId ? self.get(kid.kidId) : undefined;
    const renamed = (row: Other) => !!(row.kid_id && kid.kidId && (row.may_be.includes(kid.kidId) || me?.may_be.includes(row.kid_id)));
    return {
      kid, me, renamed,
      others: rows.filter(row => (row.kid_id ? row.kid_id !== kid.kidId : row.member_id !== kid.memberId) && (renamed(row) || maybeOneName(`${row.first} ${row.last}`, `${kid.first} ${kid.last}`))),
    };
  }).filter(pair => pair.others.length);
  if (!pairs.length) return;
  const others = pairs.flatMap(pair => pair.others);
  // Everybody on the After School list is known to the Waunakee desk, also a student of another school.
  const hidden = (row: Other) => !row.places.some(place => canSeeLocation(actor, place));
  const school = canSeeLocation(actor, AFTER_SCHOOL_AT) && others.some(row => row.member_id && hidden(row)) ? (await afterSchoolStudents(db, today)).map(student => student.memberId) : [];
  const { byKid, byMember } = await loadKids(db, actor, today, { kidIds: others.map(row => row.kid_id).filter(Boolean) as string[], memberIds: others.filter(row => !row.kid_id).map(row => row.member_id!) });
  for (const { kid, me, renamed, others: found } of pairs) {
    for (const row of found) {
      const other = (row.kid_id ? byKid.get(row.kid_id) : byMember.get(row.member_id!))!, seen = !hidden(row) || school.includes(String(row.member_id)), students = !!(row.member_id && kid.memberId);
      const twin: Twin = {
        canJoin: seen && !students, renamed: renamed(row), kidId: other.kidId, memberId: other.memberId, first: other.first, last: other.last, age: other.age, parentName: seen ? other.parents[0]?.name || '' : '', parentElsewhere: !seen && other.parents.length > 0,
        allergies: other.allergies.map(item => item.text), noAllergiesOn: seen ? other.noAllergiesOn : null, mayNot: other.mayNot, toldMayNot: [],
      };
      // Two students are two pages and never one line, so they matter only when the other page has a warning.
      if (students && !twin.allergies.length && !twin.mayNot.length) continue;
      (saidApart(kid, me?.not_same || [], other, row.not_same) ? kid.apart : kid.twins).push(twin);
    }
    // The page asks about the first one. One that this login cannot join must not stand before one it can.
    kid.twins.sort((a, b) => Number(b.canJoin) - Number(a.canJoin));
  }
}

export async function loadKid(db: Db, actor: Actor, today: string, kidId: string): Promise<KidView> {
  const kid = (await loadKids(db, actor, today, { kidIds: [kidId], twins: true })).byKid.get(kidId);
  if (!kid) throw notFound();
  return kid;
}

/** Locks the child first and reads after, so what is read has the changes of whoever was ahead. */
export async function lockKid(client: Sql, kidId: string): Promise<KidRow | null> {
  if (!(await client.query(`select id from gn_kids where id = $1 for update`, [kidId])).rowCount) return null;
  return (await client.query(`${KID} where k.id = $1`, [kidId])).rows[0];
}

/** The same, after two lines were put together: then it is the line that stayed. */
export async function lockLiveKid(client: Sql, kidId: string): Promise<KidRow | null> {
  const row = await lockKid(client, kidId);
  return row?.joined_to ? lockKid(client, String(row.joined_to)) : row;
}

const liveKidId = async (db: Db, kidId: string): Promise<string> => (isUuid(kidId) ? (await db.query(`select coalesce(joined_to, id)::text as id from gn_kids where id = $1`, [kidId])).rows[0]?.id : null) ?? kidId;

/** The row of a student, made now when there is none. Two people at once get the same one. */
export async function kidOfStudent(client: Sql, memberId: string, locationId: GnLocation, by: string): Promise<KidRow> {
  return (await lockKid(client, await rowOfStudent(client, memberId, locationId, by)))!;
}

async function rowOfStudent(client: Sql, memberId: string, locationId: string, by: string): Promise<string> {
  await client.query(
    `insert into gn_kids (location_id, member_id, first_name, last_name, created_by, updated_by)
     select $2, m.id, m.first_name, m.last_name, $3, $3 from members m where m.id = $1 on conflict (member_id) do nothing`, [memberId, locationId, by]);
  const row = (await client.query(`select id from gn_kids where member_id = $1`, [memberId])).rows[0];
  if (!row) throw notFound();
  return String(row.id);
}

// ---------------------------------------------------------------------------
// What was typed.
// ---------------------------------------------------------------------------

/** Who put a name on the pickup list, and when. Kept beside the name. */
type Stamp = { by?: string; at?: string };
const oneWay = (name: unknown): string => nameWords(name).join(' ');
/** The names as they are saved: one that was there keeps who added it, and a new or changed one gets this login and the time. */
function stamped(next: Person[], was: Array<Person & Stamp>, actor: Actor): Array<Person & Stamp> {
  return next.map(person => {
    const old = was.find(one => one.name === person.name) ?? was.find(one => oneWay(one.name) === oneWay(person.name));
    return old ? { ...person, ...(old.at ? { by: old.by, at: old.at } : {}) } : { ...person, by: actor.email, at: new Date().toISOString() };
  });
}
const DESK_ADDS = 'Somebody may NOT pick up this child. Only the front desk can add a person or change a name on the pickup list. Nothing was saved.';

/**
 * The names of kind "pickup" on a student's page count at the door too, so the same rule holds where they are saved.
 * It asks nothing of a desk login, and nothing while the tables of the Go Ninja side are not there.
 * A family is not told that somebody is on the list.
 */
export async function guardPagePickup(db: Db, actor: Actor, familyId: string, next: Array<{ name: string; memberId: unknown }>): Promise<void> {
  if (isDesk(actor) || !next.length) return;
  const was = (await db.query(`select member_id::text as member_id, first_name, last_name from member_contacts where family_id = $1 and kind = 'pickup'`, [familyId])).rows;
  const isOld = (one: { name: string; memberId: unknown }) => was.some(old => oneWay(joinName(old.first_name, old.last_name)) === oneWay(one.name) && (!old.member_id || old.member_id === String(one.memberId ?? '')));
  if (next.every(isOld) || !(await db.query(`select to_regclass('public.gn_kids') is not null as there`)).rows[0].there) return;
  const children = (await db.query(`select id::text as id from members where family_id = $1`, [familyId])).rows.map(row => String(row.id));
  const { byMember } = await loadKids(db, actor, chicagoToday(), { memberIds: children, twins: true });
  if (![...byMember.values()].some(isGuarded)) return;
  throw refuse(403, 'forbidden', actor.role === 'staff' ? DESK_ADDS : 'Ask the front desk to change who can pick up. Nothing was saved.');
}

/** Column and new value, only what was sent. */
type Facts = Map<string, unknown>;
const LABELS: Record<string, string> = {
  allergies: 'allergies and medical', no_allergies_on: 'allergies and medical', medical_notes: 'medical notes', pickup: 'who can pick up', may_not: 'who may NOT pick up', grade: 'grade', school: 'school',
  arrives: 'how they get here', days: 'days', emergency_name: 'emergency contact', emergency_phone: 'emergency contact', waiver_on: 'waiver', waiver_note: 'waiver', waivers: 'waiver', note: 'note',
  first_name: 'name', last_name: 'name', birth_date: 'birth date', age: 'age', parent_name: 'parent', parent_phone: 'parent', parent_email: 'parent',
};
const WHO = ['first', 'last', 'birthDate', 'age', 'parentName', 'parentPhone', 'parentEmail'];

function readPeople(value: unknown, label: string): Record<string, unknown>[] {
  if (value === null) return [];
  if (!Array.isArray(value) || value.some(person => !person || typeof person !== 'object')) throw refuse(400, 'bad_people', `${label} cannot be read. Nothing was saved.`);
  if (value.length > 10) throw refuse(400, 'too_long', `${label} can have up to 10 names. Nothing was saved.`);
  return value;
}

function personName(value: unknown): string {
  const name = tidy(readText(value, 80, 'A name'));
  if (nameWords(name).join('').length < 2) throw refuse(400, 'bad_name', 'Type a name for every person on the list. Nothing was saved.');
  return name;
}

/**
 * Looks at each new name on the "may NOT pick up" list. "Dad", or "Avery parent" for the child Avery, would stop nobody,
 * because nobody at the door gives that name. A name like Marc Parent is asked about once: `full` is the yes, and it is not saved.
 */
function checkMayNot(facts: Facts, child: { first: unknown; last: unknown }, onFile: MayNot[]): void {
  if (!facts.has('may_not')) return;
  const people = facts.get('may_not') as Array<MayNot & { full: boolean }>;
  for (const { name, full } of people) {
    if (onFile.some(person => person.name === name)) continue;
    const kind = fullNameKind(name, child.first, child.last);
    if (kind === 'no') throw refuse(400, 'bad_name', `Type the first and last name of who may NOT pick up. “${name}” cannot stop anybody at the door. If you do not know the name yet, write it in “Other note”. Nothing was saved.`);
    if (kind === 'ask' && !full) throw new GnRefusal(409, 'is_full_name', `Is “${name}” the person’s full name? Only a first and a last name can stop somebody at the door. If not, change it below. Nothing was saved.`, async () => ({ ask: name }));
  }
  facts.set('may_not', people.map(({ name, note }) => ({ name, note })));
}

export function readFacts(actor: Actor, body: Record<string, unknown>, today: string): Facts {
  const facts: Facts = new Map();
  const has = (key: string) => body[key] !== undefined;
  const text = (key: string, column: string, most: number, label: string) => { if (has(key)) facts.set(column, readText(body[key], most, label)); };
  if (has('allergies')) {
    const said = readText(body.allergies, 1000, 'Allergies');
    if (said && !saysSomething(said)) throw refuse(400, 'say_no_allergies', 'If a parent said there are no allergies, choose “No allergies” so we know when they told us. Nothing was saved.');
    facts.set('allergies', said);
    facts.set('no_allergies_on', null);
  }
  if (body.noAllergies === true) {
    if (facts.get('allergies')) throw refuse(400, 'bad_allergies', 'Write the allergies or choose “No allergies”, not both. Nothing was saved.');
    facts.set('allergies', null);
    facts.set('no_allergies_on', today);
  }
  if (has('pickup')) facts.set('pickup', readPeople(body.pickup, 'The pickup list').map(person => ({ name: personName(person.name), phone: readPhone(person.phone) || '', relation: readText(person.relation, 40, 'How they know the child') || '' })));
  if (has('mayNot')) facts.set('may_not', readPeople(body.mayNot, 'The “may NOT pick up” list').map(person => ({ name: personName(person.name), note: readText(person.note, 200, 'The note') || '', full: person.full === true })));
  text('grade', 'grade', 20, 'The grade');
  text('school', 'school', 80, 'The school');
  text('arrives', 'arrives', 80, 'How they get here');
  if (has('days')) {
    const days = body.days === null ? [] : body.days;
    if (!Array.isArray(days) || days.some(day => !(WEEKDAYS as readonly unknown[]).includes(day))) throw refuse(400, 'bad_days', 'Choose days from Monday to Friday. Nothing was saved.');
    facts.set('days', days.length ? WEEKDAYS.filter(day => days.includes(day)) : null);
  }
  text('emergencyName', 'emergency_name', 80, 'The emergency contact');
  if (has('emergencyPhone')) facts.set('emergency_phone', readPhone(body.emergencyPhone, 'The emergency phone'));
  if (has('waiverOn')) {
    const on = body.waiverOn === '' ? null : body.waiverOn;
    if (on !== null && (!isDay(on) || on > today)) throw refuse(400, 'bad_date', 'The waiver date has to be today or earlier. Nothing was saved.');
    facts.set('waiver_on', on);
  }
  text('waiverNote', 'waiver_note', 200, 'The waiver note');
  if ((facts.has('waiver_on') || facts.has('waiver_note')) && has('waiverAt') && body.waiverAt !== null) {
    if (!isGnLocation(body.waiverAt)) throw refuse(400, 'bad_location', 'Choose Waunakee or Verona. Nothing was saved.');
    facts.set(WAIVER_AT, body.waiverAt);
  }
  text('note', 'note', 4000, 'The note');
  if (has('medicalNotes')) facts.set('medical_notes', readText(body.medicalNotes, MEDICAL_MOST, 'Medical notes'));
  if (WHO.some(has)) {
    needDesk(actor, 'change a child’s name or parent');
    for (const [key, column, label] of [['first', 'first_name', 'first name'], ['last', 'last_name', 'last name']] as const) {
      if (!has(key)) continue;
      const name = tidy(body[key]);
      if (!name || name.length > 40 || /[@<>]|\d{4}/.test(name)) throw refuse(400, 'bad_child', `Type the child’s ${label}. Nothing was saved.`);
      facts.set(column, name);
    }
    if (has('birthDate')) {
      const born = body.birthDate === '' ? null : body.birthDate;
      if (born !== null && (!isDay(born) || born > today || ageOn(born, today)! > 17)) throw refuse(400, 'bad_age', 'Check the birth date. Children up to 17 can be added. Nothing was saved.');
      facts.set('birth_date', born);
    }
    if (has('age')) {
      const age = body.age === '' || body.age === null ? null : Number(body.age);
      if (age !== null && (!Number.isInteger(age) || age < 0 || age > 17)) throw refuse(400, 'bad_age', 'Type the age in years, 0 to 17. Nothing was saved.');
      facts.set('age', age);
    }
    if (has('parentName')) facts.set('parent_name', readText(body.parentName, 80, 'The parent’s name'));
    if (has('parentPhone')) facts.set('parent_phone', readPhone(body.parentPhone, 'The parent’s phone'));
    if (has('parentEmail')) {
      const email = readText(body.parentEmail, 200, 'The email')?.toLowerCase() ?? null;
      if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw refuse(400, 'bad_email', 'Check the parent’s email. Nothing was saved.');
      facts.set('parent_email', email);
    }
  }
  return facts;
}

const isJson = (column: string) => column === 'pickup' || column === 'may_not' || column === 'waivers';
/** Not a column: the location the waiver was typed for. */
const WAIVER_AT = 'waiver_at';
/** A waiver of the other location is not the one in waiver_on, so it goes in `waivers`. */
function placeWaiver(typed: Facts, row: KidRow): Facts {
  const at = typed.get(WAIVER_AT) as string | undefined, facts: Facts = new Map([...typed].filter(([column]) => column !== WAIVER_AT));
  if (!at || at === String(row.location_id)) return facts;
  const was = waiversOf(row)[at] ?? { on: null, note: null }, next = { on: facts.has('waiver_on') ? facts.get('waiver_on') : was.on, note: facts.has('waiver_note') ? facts.get('waiver_note') : was.note };
  const others = Object.entries((row.waivers ?? {}) as Record<string, unknown>).filter(([place]) => place !== at);
  return new Map([...[...facts].filter(([column]) => column !== 'waiver_on' && column !== 'waiver_note'), ['waivers', Object.fromEntries(next.on || next.note ? [...others, [at, next]] : others)] as [string, unknown]]);
}
/** Key order in saved json is not the order it was sent in. */
const plain = (value: unknown): string => JSON.stringify(value ?? null, (_, inner) => (inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort()) : inner));

/**
 * Saves the facts on a child that is already locked. `version` is what the person saw. A row
 * that only exists because the child was checked in has nothing in it, so it matches null too.
 */
export async function saveFacts(client: Sql, actor: Actor, row: KidRow, version: unknown, typed: Facts, today: string): Promise<boolean> {
  const facts = placeWaiver(typed, row);
  const untouched = row.source === 'crm' && !row.staff_changed_at;
  if ((version ?? null) !== row.version && !((version ?? null) === null && untouched)) {
    throw new GnRefusal(409, 'changed', 'Somebody else changed this child just now. Nothing was saved. Look again.', async db => ({ kid: await loadKid(db, actor, today, String(row.id)) }));
  }
  if (facts.has('may_not')) {
    const next = (facts.get('may_not') as MayNot[]).map(({ name, note }) => plain({ name, note }));
    if (list<MayNot>(row.may_not).some(person => !next.includes(plain(person)))) needManager(actor, 'take a name off this list or change it');
    const child = row.member_id ? (await client.query(`select first_name, last_name from members where id = $1`, [row.member_id])).rows[0] : row;
    checkMayNot(facts, { first: facts.get('first_name') ?? child.first_name, last: facts.get('last_name') ?? child.last_name }, list<MayNot>(row.may_not));
  }
  if (facts.has('pickup')) {
    const was = list<Person & Stamp>(row.pickup), next = stamped(facts.get('pickup') as Person[], was, actor);
    facts.set('pickup', next);
    if (!isDesk(actor) && next.some(person => !was.some(one => oneWay(one.name) === oneWay(person.name)))) {
      const barred = list(row.may_not).length || list(facts.get('may_not')).length || isGuarded(await loadKid(client, actor, today, String(row.id)));
      if (barred) throw refuse(403, 'forbidden', DESK_ADDS);
    }
  }
  const changed = [...facts].filter(([column, value]) => plain(row[column]) !== plain(value));
  if (!changed.length) return false;
  if (row.member_id && changed.some(([column]) => /^(first_name|last_name|birth_date|age|parent_)/.test(column))) throw refuse(400, 'bad_child', 'This child is a student. Change the name or the parent on the student’s page. Nothing was saved.');
  if (facts.get('no_allergies_on') && row.member_id) {
    const page = (await loadKids(client, actor, today, { memberIds: [String(row.member_id)] })).byMember.get(String(row.member_id))!.allergies.filter(item => item.from === 'student');
    if (page.length) throw refuse(409, 'has_allergies', `The student’s page says: ${page.map(item => item.text).join('. ')}. Change it there. Nothing was saved.`);
  }
  const set = changed.map(([column], i) => `${column} = $${i + 3}${isJson(column) ? '::jsonb' : ''}`);
  // Who is not on the two lists any more, so a family that saves its private page does not bring the person back.
  const both = <T>(column: string) => (facts.has(column) ? { before: list<T>(row[column]), after: facts.get(column) as T[] } : undefined);
  const off = takenOffAfter(row, { pickup: both<Person>('pickup'), mayNot: both<MayNot>('may_not') });
  if (off) set.push(`taken_off = $${changed.length + 3}::jsonb`);
  if (facts.has('no_allergies_on')) set.push(`no_allergies_by = ${facts.get('no_allergies_on') ? '$2' : 'null'}`);
  if (facts.has('parent_name') && oneWay(facts.get('parent_name')) !== oneWay(row.parent_name)) set.push('parent_by = $2', 'parent_at = clock_timestamp()');
  await client.query(
    `update gn_kids set ${set.join(', ')}, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`,
    [row.id, actor.email, ...changed.map(([column, value]) => (isJson(column) ? JSON.stringify(value) : value)), ...(off ? [off] : [])]);
  const said = [...new Set(changed.map(([column]) => LABELS[column]))];
  await audit(client, {
    by: actor.email, action: 'gn_kid_changed', entity: 'gn_kid', id: String(row.id), locationId: String(row.location_id), text: `Changed ${said.join(', ')}.`,
    // That medical notes changed is in the words above. What they say stays on the child, and is not copied here.
    more: { changes: Object.fromEntries(changed.filter(([column]) => column !== 'medical_notes').map(([column, value]) => [column, { from: row[column] ?? null, to: value ?? null }])) },
  });
  return true;
}

/** A child who is not a student. The desk types the name, a parent, and an age or a birth date. */
export async function newKid(client: Sql, actor: Actor, locationId: GnLocation, typed: Record<string, unknown>, extra: Record<string, unknown>, today: string): Promise<string> {
  const facts = placeWaiver(readFacts(actor, { ...extra, first: '', last: '', ...typed }, today), { location_id: locationId });
  if (!facts.get('birth_date') && facts.get('age') == null) throw refuse(400, 'bad_age', 'Type the child’s birth date or age. Nothing was saved.');
  if (!facts.get('parent_name') || !facts.get('parent_phone')) throw refuse(400, 'bad_child', 'Type a parent’s name and phone number. Nothing was saved.');
  checkMayNot(facts, { first: facts.get('first_name'), last: facts.get('last_name') }, []);
  if (facts.has('pickup')) facts.set('pickup', stamped(facts.get('pickup') as Person[], [], actor));
  const columns = [...facts.keys()];
  const id = String((await client.query(
    `insert into gn_kids (location_id, created_by, updated_by, staff_changed_at, parent_by, parent_at, no_allergies_by, ${columns.join(', ')})
     values ($1, $2, $2, clock_timestamp(), $2, clock_timestamp(), ${facts.get('no_allergies_on') ? '$2' : 'null'}, ${columns.map((column, i) => `$${i + 3}${isJson(column) ? '::jsonb' : ''}`).join(', ')}) returning id`,
    [locationId, actor.email, ...columns.map(column => (isJson(column) ? JSON.stringify(facts.get(column)) : facts.get(column)))])).rows[0].id);
  await audit(client, { by: actor.email, action: 'gn_kid_added', entity: 'gn_kid', id, locationId, text: 'Added this child.' });
  return id;
}

// ---------------------------------------------------------------------------
// The two paths.
// ---------------------------------------------------------------------------

/**
 * Children belong to the location they were added at and to every location they are signed up at.
 * Everybody on the After School list belongs to Waunakee too, wherever the child was added first.
 */
export async function needKid(db: Db, ctx: Pick<Ctx, 'actor' | 'sides' | 'today'>, kidId: string): Promise<void> {
  const places = isUuid(kidId) ? (await db.query(
    `select k.location_id, k.member_id is not null as student, k.member_id::text as member_id from gn_kids k where k.id = $1
     union all select s.location_id, false, null from gn_spots p join gn_sessions s on s.id = p.session_id where p.kid_id = $1 and p.status = 'on'
     union all select v.location_id, true, null from gn_visits v where v.kid_id = $1 and v.program = 'after_school' and v.on_day = $2 and v.undone_at is null`, [kidId, ctx.today])).rows : [];
  const mine = places.filter(place => canSeeLocation(ctx.actor, String(place.location_id)));
  if (mine.some(place => ctx.sides.camps.includes(String(place.location_id)) || (place.student && place.location_id === AFTER_SCHOOL_AT))) return;
  const memberId = places.find(place => place.member_id)?.member_id;
  if (memberId && canSeeLocation(ctx.actor, AFTER_SCHOOL_AT) && (await afterSchoolStudents(db, ctx.today, String(memberId))).length) return;
  throw mine.length ? notOn() : notFound();
}

export async function changeKid(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  refuseCards(body);
  const facts = readFacts(actor, body, today);
  let kidId = body.kidId == null ? '' : await liveKidId(pool, String(body.kidId));
  const memberId = kidId || body.memberId == null ? '' : String(body.memberId);
  if (!kidId && !isUuid(memberId)) throw notFound();
  if (kidId) await needKid(pool, ctx, kidId);
  else {
    const student = (await pool.query(`select m.location_id, k.id as kid_id from members m left join gn_kids k on k.member_id = m.id where m.id = $1`, [memberId])).rows[0];
    if (student?.kid_id) { kidId = String(student.kid_id); await needKid(pool, ctx, kidId); }
    else if (!student || !canSeeLocation(actor, AFTER_SCHOOL_AT) || (student.location_id !== AFTER_SCHOOL_AT && !(await onAfterSchool(ctx, memberId)))) throw notFound();
  }
  const saved = await withTx(pool, async client => {
    const row = kidId ? await lockLiveKid(client, kidId) : await kidOfStudent(client, memberId, AFTER_SCHOOL_AT, actor.email);
    if (!row) throw notFound();
    await saveFacts(client, actor, row, body.version, facts, today);
    return String(row.id);
  });
  const kid = await loadKid(pool, actor, today, saved);
  return { status: 200, body: { kid: isGnLocation(body.waiverAt) ? atLocation(kid, body.waiverAt) : kid } };
}

/** A child the search can show this login: a Go Ninja child of its locations, or its own student. */
export async function mayUseKid(ctx: Ctx, kidId: string): Promise<void> {
  const kid = isUuid(kidId) ? (await ctx.pool.query(`select m.location_id from gn_kids k join members m on m.id = k.member_id where k.id = $1`, [kidId])).rows[0] : null;
  if (kid && canSeeLocation(ctx.actor, String(kid.location_id))) return;
  await needKid(ctx.pool, ctx, kidId);
}

export async function mayUseStudent(ctx: Ctx, memberId: string): Promise<void> {
  const student = isUuid(memberId) ? (await ctx.pool.query(`select location_id from members where id = $1`, [memberId])).rows[0] : null;
  if (student && canSeeLocation(ctx.actor, String(student.location_id))) return;
  if (!student || !(await onAfterSchool(ctx, memberId))) throw notFound();
}
/** Everybody on the After School list can be used by the Waunakee desk, also a student of another school. */
const onAfterSchool = async (ctx: Pick<Ctx, 'pool' | 'actor' | 'today'>, memberId: string): Promise<boolean> =>
  canSeeLocation(ctx.actor, AFTER_SCHOOL_AT) && (await afterSchoolStudents(ctx.pool, ctx.today, memberId)).length > 0;

/**
 * Two lines that may be one child. `same`: true puts them together and keeps every fact of both,
 * false stops asking, and null takes an earlier "no" back, so the page warns and asks again.
 * `one` is the child on the list. The other may be at a location this login does not have: then
 * it can say no, but only somebody with both locations can put them together.
 */
export async function sameKid(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  needDesk(actor, 'say whether this is one child');
  const { same } = body;
  if (typeof same !== 'boolean' && same !== null) throw refuse(400, 'bad_answer', 'Choose whether it is one child. Nothing was saved.');
  const read = async (one: Record<string, unknown> | undefined): Promise<Which> => { const kidId = one?.kidId ? await liveKidId(pool, String(one.kidId)) : ''; return { kidId, memberId: kidId ? '' : String(one?.memberId ?? '') }; };
  const mayUse = async (which: Which) => { if (which.kidId) await mayUseKid(ctx, which.kidId); else await mayUseStudent(ctx, which.memberId); };
  const one = await read(body.one as Record<string, unknown> | undefined), other = await read(body.other as Record<string, unknown> | undefined);
  await mayUse(one);
  if (same !== null && !(same === false && await isShown(ctx, one, other))) await mayUse(other);
  if (same === null && !(await isShown(ctx, one, other))) throw notFound();
  const kidId = await withTx(pool, async client => {
    const id = await decide(client, actor, one, other, same);
    if (same === false) for (const which of [one.kidId, other.kidId].filter(Boolean)) await releaseHeld(client, which);
    return id;
  });
  return { status: 200, body: { kid: same ? await loadKid(pool, actor, today, kidId) : await viewOf(ctx, one) } };
}

/** The child on the list the answer was given on. */
async function viewOf(ctx: Ctx, one: Which): Promise<KidView | undefined> {
  const { byKid, byMember } = await loadKids(ctx.pool, ctx.actor, ctx.today, one.kidId ? { kidIds: [one.kidId], twins: true } : { memberIds: [one.memberId], twins: true });
  return one.kidId ? byKid.get(one.kidId) : byMember.get(one.memberId);
}

/** Whether the page shows this other line beside the child, so an answer about it is allowed. */
async function isShown(ctx: Ctx, one: Which, other: Which): Promise<boolean> {
  const kid = await viewOf(ctx, one);
  return !!kid && [...kid.twins, ...kid.apart].some(twin => (other.kidId ? twin.kidId === other.kidId : twin.memberId === other.memberId));
}

type Which = { kidId: string; memberId: string };
/** The line that counts after. Reads without holding the children: gn_join_kids holds the dates first, as everywhere. */
export async function decide(client: Sql, actor: Actor, one: Which, other: Which, same: boolean | null): Promise<string> {
  const known = one.kidId || other.kidId;
  if (!known && same) throw refuse(400, 'both_students', 'Both are students. Look at their pages in Members. Nothing was saved.');
  const place = known ? String((await client.query(`select location_id from gn_kids where id = $1`, [known])).rows[0]?.location_id) : AFTER_SCHOOL_AT;
  if (!same) return tellApart(client, actor, one.kidId || !other.kidId ? one : other, one.kidId || !other.kidId ? other : one, place, same === null);
  const ids: string[] = [];
  for (const which of [one, other]) ids.push(which.kidId || await rowOfStudent(client, which.memberId, place, actor.email));
  if (ids[0] === ids[1]) return ids[0];
  const rows = (await client.query(
    `select k.id::text as id, k.member_id, k.may_be::text[] as may_be, coalesce(m.first_name, k.first_name) as first, coalesce(m.last_name, k.last_name) as last
       from gn_kids k left join members m on m.id = k.member_id where k.id = any($1::uuid[]) order by k.member_id is null, k.created_at, k.id`, [ids])).rows;
  const [stays, goes] = rows;
  if (rows.length !== 2 || !(maybeOneName(`${stays.first} ${stays.last}`, `${goes.first} ${goes.last}`) || stays.may_be.includes(goes.id) || goes.may_be.includes(stays.id))) throw refuse(409, 'not_one_name', 'These two do not have the same name. Nothing was saved. Look again.');
  if (goes.member_id) throw refuse(400, 'both_students', 'Both are students. Look at their pages in Members. Nothing was saved.');
  try { await client.query(`select gn_join_kids($1, $2, $3)`, [stays.id, goes.id, actor.email]); } catch (err) {
    if (/cannot be joined/.test(String((err as Error).message))) throw refuse(409, 'changed', 'Somebody else changed this child just now. Nothing was saved. Look again.');
    throw err;
  }
  await assertNoRefundWaits(client, String(stays.id));
  return String(stays.id);
}

/**
 * Two payments for one date became one place and one that is owed back. While a refund of either has
 * no clear answer, nobody knows which one still has its money. gn_join_kids holds the lock of both.
 */
async function assertNoRefundWaits(client: Sql, kidId: string): Promise<void> {
  const refs = (await client.query(
    `select distinct m.payment_ref::text as ref from gn_spots gone join gn_spots p on p.session_id = gone.session_id and p.kid_id = gone.kid_id and (p.id = gone.id or p.status = 'on')
       join manual_payments m on m.ref_id = p.order_item_id::text and m.entry_type = 'payment' where gone.kid_id = $1 and gone.status = 'off' and gone.off_at >= now()`, [kidId])).rows.map(row => String(row.ref));
  const taken = await loadMoneyTaken(client, refs);
  if (refs.some(ref => taken.get(ref)?.waitingCents)) throw refuse(409, 'refund_waiting', 'A refund for this child is being sent or checked. Put the two together when it is done. Nothing was saved.');
}

/** Another child, or that answer taken back. It is written on `one`. A student without a line of ours is known by the student's id. */
async function tellApart(client: Sql, actor: Actor, one: Which, other: Which, place: string, back: boolean): Promise<string> {
  const id = one.kidId || await rowOfStudent(client, one.memberId, place, actor.email);
  if (other.kidId === id) return id;
  const names = (await client.query(
    `select k.location_id, k.may_be::text[] as may_be, coalesce(m.first_name, k.first_name) as first, coalesce(m.last_name, k.last_name) as last from gn_kids k left join members m on m.id = k.member_id where k.id = $1`, [id])).rows[0];
  const them = (await client.query(
    `select coalesce(m.first_name, k.first_name) as first, coalesce(m.last_name, k.last_name) as last, m.id::text as member_id, k.id::text as kid_id, coalesce(k.may_be, '{}')::text[] as may_be from gn_kids k full join members m on m.id = k.member_id where k.id = $1 or m.id = $2 limit 1`, [other.kidId || null, other.memberId || null])).rows[0];
  if (!them || !(maybeOneName(`${names.first} ${names.last}`, `${them.first} ${them.last}`) || names.may_be.includes(them.kid_id) || them.may_be.includes(id))) throw refuse(409, 'not_one_name', 'These two do not have the same name. Nothing was saved. Look again.');
  const theirs = [them.kid_id, them.member_id].filter(Boolean) as string[];
  let hit;
  if (back) {
    const me = (await client.query(`select member_id::text as member_id from gn_kids where id = $1`, [id])).rows[0].member_id;
    hit = await client.query(
      `update gn_kids set not_same = array(select x from unnest(not_same) x where not (x = any (case when id = $1 then $2::uuid[] else $3::uuid[] end)))
        where id = any (array[$1::uuid] || $2::uuid[]) and not_same && (case when id = $1 then $2::uuid[] else $3::uuid[] end)`, [id, theirs, [id, me].filter(Boolean)]);
  } else hit = await client.query(`update gn_kids set not_same = array_append(not_same, $2::uuid) where id = $1 and not (not_same && $3::uuid[])`, [id, theirs[0], theirs]);
  if (hit.rowCount) {
    await audit(client, {
      by: actor.email, action: back ? 'gn_kids_ask_again' : 'gn_kids_not_same', entity: 'gn_kid', id, locationId: String(names.location_id),
      text: back ? 'Took back that another line with this name is another child.' : 'Said that another line with this name is another child.', more: { other: theirs[0] },
    });
  }
  return id;
}

export type Found = { kidId: string | null; memberId: string | null; first: string; last: string; age: number | null; parentName: string; school: string };
/** A child who is on the list already, with what a wrong "two children" would hide. */
export type OnList = Found & { allergies: string[]; noAllergiesOn: string | null; mayNot: { name: string; note: string }[] };
const schoolName = (id: unknown) => SCHOOL_LIST.find(school => school.id === id)?.name || '';

/** SQL: Go Ninja children and students at locations $1, and the students $2, one row for each child. */
const FIND = `select x.*, coalesce(nullif(x.parent_typed, ''), (select btrim(concat_ws(' ', g.first_name, g.last_name)) from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = x.family_id order by (gf.role = 'payer') desc, g.first_name, g.id limit 1), '') as parent_name
  from (select k.id::text as kid_id, null::text as member_id, k.location_id, k.first_name, k.last_name, k.birth_date::text as birth_date, k.age, k.parent_name as parent_typed, k.parent_phone, k.parent_email, null::uuid as family_id, true as live
          from gn_kids k where k.member_id is null and k.joined_to is null and k.location_id = any($1::text[])
        union all
        select k.id::text, m.id::text, m.location_id, m.first_name, m.last_name, m.birth_date::text, null, '', null, null, m.family_id, m.status::text not in ('cancelled', 'inactive')
          from members m left join gn_kids k on k.member_id = m.id where m.location_id = any($1::text[]) or m.id = any($2::uuid[])) x`;
const found = (row: Record<string, any>, today: string): Found => ({
  kidId: row.kid_id ?? null, memberId: row.member_id ?? null, first: words(row.first_name), last: words(row.last_name), age: ageOn(row.birth_date, today) ?? (row.age == null ? null : Number(row.age)),
  parentName: words(row.parent_name), school: schoolName(row.location_id),
});
/** What FIND takes: the locations of this login, and everybody on the After School list when it has Waunakee. */
async function mine(db: Db, actor: Actor, today: string): Promise<[string[], string[]]> {
  const schools = SCHOOL_LIST.map(school => school.id as string).filter(id => canSeeLocation(actor, id));
  return [schools, schools.includes(AFTER_SCHOOL_AT) ? (await afterSchoolStudents(db, today)).map(student => student.memberId) : []];
}

export async function findKids(ctx: Ctx): Promise<Answer> {
  needDesk(ctx.actor, 'add a child');
  const q = tidy(ctx.search.get('q'));
  if (q.replace(/[^\p{L}]/gu, '').length < 2) return { status: 200, body: { kids: [] } };
  const words = nameWords(q);
  if (!words.length) return { status: 200, body: { kids: [] } };
  const rows = (await ctx.pool.query(
    `${FIND} where ' ' || ${nameLettersSql(`concat_ws(' ', x.first_name, x.last_name)`)} like all($3::text[])
      order by x.live desc, (x.location_id = $4) desc, x.first_name, x.last_name, x.kid_id, x.member_id limit 10`, [...await mine(ctx.pool, ctx.actor, ctx.today), words.map(word => '% ' + escapeLike(word) + '%'), ctx.search.get('locationId') || ''])).rows;
  return { status: 200, body: { kids: rows.map(row => found(row, ctx.today)) } };
}

/** Children already in the CRM with this name and this parent, so nobody gets a second allergy line. */
export async function sameChild(db: Db, actor: Actor, today: string, typed: Record<string, unknown>): Promise<Found[]> {
  const rows = (await db.query(`${FIND} where gn_one_name(concat_ws(' ', x.first_name, x.last_name), $3) limit 50`, [...await mine(db, actor, today), tidy(`${typed.first} ${typed.last}`)])).rows;
  const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);
  const phone = digits(typed.parentPhone), email = tidy(typed.parentEmail).toLowerCase();
  const out: Found[] = [];
  for (const row of rows) {
    const parents = row.family_id
      ? (await db.query(`select btrim(concat_ws(' ', g.first_name, g.last_name)) as name, g.phone, g.email from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1`, [row.family_id])).rows
      : [{ name: row.parent_typed, phone: row.parent_phone, email: row.parent_email }];
    if (parents.some(p => sameName(p.name, typed.parentName) || (phone.length === 10 && digits(p.phone) === phone) || (email !== '' && tidy(p.email).toLowerCase() === email))) out.push(found(row, today));
  }
  return out;
}
