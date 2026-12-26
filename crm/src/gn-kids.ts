/**
 * A child in a Go Ninja program, for every Go Ninja list.
 *
 *   POST /v1/goninja/kids      what staff write down: allergies, pickup people, grade, days, waiver
 *   GET  /v1/goninja/kids?q=   find a child to add to a camp or a night
 *
 * A linked student's name, birth date, and parents come from the student's page. Allergies,
 * pickup people, and emergency contacts are shown from both places, each marked with where it
 * is from, and only Go Ninja's own are written here. A fact nobody has given is empty, and the
 * page says "Nothing on file". It never says "None".
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { asDay } from './dates.ts';
import {
  audit, GnRefusal, isDesk, needDesk, needManager, notFound, notOn, readPhone, readText, refuse, refuseCards, versionSql, type Answer, type Ctx, type Db,
} from './gn-access.ts';
import { AFTER_SCHOOL_AT, ageOn, isDay, nameWords, phoneWords, sameName, saysSomething, tidy, WEEKDAYS, type GnLocation } from './gn-words.ts';
import { joinName } from './names.ts';
import { isUuid, withTx, type Sql } from './query.ts';
import { SCHOOL_LIST } from './school-scope.ts';

type From = 'student' | 'goninja';
export type Person = { name: string; phone: string; relation: string };
export type MayNot = { name: string; note: string };
export type KidView = {
  kidId: string | null; memberId: string | null; version: string | null; first: string; last: string; age: number | null; birthDate: string | null;
  allergies: Array<{ text: string; from: From }>; noAllergiesOn: string | null;
  parents: Array<{ name: string; phone: string; email?: string }>;
  pickup: Array<Person & { from: From }>; mayNot: MayNot[]; emergency: Array<Person & { from: From }>;
  grade: string | null; school: string | null; arrives: string | null; days: string[] | null;
  waiver: { on: string | null; note: string | null }; note: string; visit: unknown;
};

export type KidRow = Record<string, any>;
/** SQL: a child with its version and its dates as text. */
export const KID = `select k.*, k.birth_date::text as birth_date, k.no_allergies_on::text as no_allergies_on, k.waiver_on::text as waiver_on, ${versionSql('k.updated_at')} as version from gn_kids k`;

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? value as T[] : []);
const words = (value: unknown): string => String(value ?? '').trim();

// ---------------------------------------------------------------------------
// Reading.
// ---------------------------------------------------------------------------

export type Kids = { byKid: Map<string, KidView>; byMember: Map<string, KidView> };

/** Every list reads children here, so an allergy looks the same on all of them. */
export async function loadKids(db: Db, actor: Actor, today: string, want: { kidIds?: string[]; memberIds?: string[] }): Promise<Kids> {
  const rows = (await db.query(`${KID} where k.id = any($1::uuid[]) or k.member_id = any($2::uuid[])`, [want.kidIds || [], want.memberIds || []])).rows;
  const memberIds = [...new Set([...want.memberIds || [], ...rows.map(row => row.member_id).filter(Boolean).map(String)])];
  const members = memberIds.length ? (await db.query(
    `select m.id::text as id, m.family_id::text as family_id, m.first_name, m.last_name, m.birth_date::text as birth_date, m.medical_notes, m.restrictions
       from members m where m.id = any($1::uuid[])`, [memberIds])).rows : [];
  const families = [...new Set(members.map(row => String(row.family_id)))];
  const guardians = families.length ? (await db.query(
    `select gf.family_id::text as family_id, g.id::text as id, g.first_name, g.last_name, g.phone, g.email
       from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = any($1::uuid[]) group by gf.family_id, g.id order by bool_or(gf.role = 'payer') desc, g.first_name, g.id`, [families])).rows : [];
  const contacts = families.length ? (await db.query(
    `select c.family_id::text as family_id, c.member_id::text as member_id, c.kind, c.first_name, c.last_name, c.phone, c.relationship
       from member_contacts c where c.family_id = any($1::uuid[]) and c.kind in ('pickup', 'emergency') order by c.sort_order, c.created_at, c.id`, [families])).rows : [];

  const view = (row: KidRow | null, member: Record<string, any> | null): KidView => {
    const mine = <T extends { from: From }>(kind: string): T[] => (member ? contacts.filter(c => c.kind === kind && c.family_id === member.family_id && (!c.member_id || c.member_id === member.id)) : [])
      .map(c => ({ name: joinName(c.first_name, c.last_name), phone: phoneWords(c.phone), relation: words(c.relationship), from: 'student' as const })) as unknown as T[];
    const allergies = [
      ...(member ? [...new Set([member.medical_notes, member.restrictions].filter(saysSomething).map(words))].map(text => ({ text, from: 'student' as const })) : []),
      ...(row?.allergies ? [{ text: words(row.allergies), from: 'goninja' as const }] : []),
    ];
    const family = member ? guardians.filter(g => g.family_id === member.family_id).map(g => ({ name: joinName(g.first_name, g.last_name), phone: phoneWords(g.phone), email: words(g.email) })) : [];
    const typed = row && (row.parent_name || row.parent_phone || row.parent_email) ? [{ name: words(row.parent_name), phone: words(row.parent_phone), email: words(row.parent_email) }] : [];
    const birthDate = asDay(member ? member.birth_date ?? row?.birth_date : row?.birth_date);
    return {
      kidId: row ? String(row.id) : null, memberId: member ? String(member.id) : null, version: row ? String(row.version) : null,
      first: words(member?.first_name ?? row?.first_name), last: words(member?.last_name ?? row?.last_name),
      age: ageOn(birthDate, today) ?? (row?.age == null ? null : Number(row.age)), birthDate,
      allergies, noAllergiesOn: allergies.length ? null : row?.no_allergies_on ?? null,
      parents: (family.length ? family : typed).map(({ email, ...person }) => (isDesk(actor) ? { ...person, email } : person)),
      pickup: [...mine<Person & { from: From }>('pickup'), ...list<Person>(row?.pickup).map(person => ({ ...person, from: 'goninja' as const }))],
      mayNot: list<MayNot>(row?.may_not),
      emergency: [...mine<Person & { from: From }>('emergency'), ...(row?.emergency_name || row?.emergency_phone ? [{ name: words(row.emergency_name), phone: words(row.emergency_phone), relation: '', from: 'goninja' as const }] : [])],
      grade: row?.grade ?? null, school: row?.school ?? null, arrives: row?.arrives ?? null, days: row?.days?.length ? WEEKDAYS.filter(day => row.days.includes(day)) : null,
      waiver: { on: row?.waiver_on ?? null, note: row?.waiver_note ?? null }, note: words(row?.note), visit: null,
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
  return { byKid, byMember };
}

export async function loadKid(db: Db, actor: Actor, today: string, kidId: string): Promise<KidView> {
  const kid = (await loadKids(db, actor, today, { kidIds: [kidId] })).byKid.get(kidId);
  if (!kid) throw notFound();
  return kid;
}

/** Locks the child first and reads after, so what is read has the changes of whoever was ahead. */
export async function lockKid(client: Sql, kidId: string): Promise<KidRow | null> {
  if (!(await client.query(`select id from gn_kids where id = $1 for update`, [kidId])).rowCount) return null;
  return (await client.query(`${KID} where k.id = $1`, [kidId])).rows[0];
}

/** The row of a student, made now when there is none. Two people at once get the same one. */
export async function kidOfStudent(client: Sql, memberId: string, locationId: GnLocation, by: string): Promise<KidRow> {
  await client.query(
    `insert into gn_kids (location_id, member_id, first_name, last_name, created_by, updated_by)
     select $2, m.id, m.first_name, m.last_name, $3, $3 from members m where m.id = $1 on conflict (member_id) do nothing`, [memberId, locationId, by]);
  const row = (await client.query(`select id from gn_kids where member_id = $1`, [memberId])).rows[0];
  if (!row) throw notFound();
  return (await lockKid(client, String(row.id)))!;
}

// ---------------------------------------------------------------------------
// What was typed.
// ---------------------------------------------------------------------------

/** Column and new value, only what was sent. */
type Facts = Map<string, unknown>;
const LABELS: Record<string, string> = {
  allergies: 'allergies and medical', no_allergies_on: 'allergies and medical', pickup: 'who can pick up', may_not: 'who may NOT pick up', grade: 'grade', school: 'school',
  arrives: 'how they get here', days: 'days', emergency_name: 'emergency contact', emergency_phone: 'emergency contact', waiver_on: 'waiver', waiver_note: 'waiver', note: 'note',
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
  if (has('mayNot')) facts.set('may_not', readPeople(body.mayNot, 'The “may NOT pick up” list').map(person => ({ name: personName(person.name), note: readText(person.note, 200, 'The note') || '' })));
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
  text('note', 'note', 500, 'The note');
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

const isJson = (column: string) => column === 'pickup' || column === 'may_not';
/** Key order in saved json is not the order it was sent in. */
const plain = (value: unknown): string => JSON.stringify(value ?? null, (_, inner) => (inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort()) : inner));

/**
 * Saves the facts on a child that is already locked. `version` is what the person saw. A row
 * that only exists because the child was checked in has nothing in it, so it matches null too.
 */
export async function saveFacts(client: Sql, actor: Actor, row: KidRow, version: unknown, facts: Facts, today: string): Promise<boolean> {
  const untouched = row.source === 'crm' && !row.staff_changed_at;
  if ((version ?? null) !== row.version && !((version ?? null) === null && untouched)) {
    throw new GnRefusal(409, 'changed', 'Somebody else changed this child just now. Nothing was saved. Look again.', async db => ({ kid: await loadKid(db, actor, today, String(row.id)) }));
  }
  const changed = [...facts].filter(([column, value]) => plain(row[column]) !== plain(value));
  if (!changed.length) return false;
  if (row.member_id && changed.some(([column]) => /^(first_name|last_name|birth_date|age|parent_)/.test(column))) throw refuse(400, 'bad_child', 'This child is a student. Change the name or the parent on the student’s page. Nothing was saved.');
  if (facts.get('no_allergies_on') && row.member_id) {
    const page = (await loadKids(client, actor, today, { memberIds: [String(row.member_id)] })).byMember.get(String(row.member_id))!.allergies.filter(item => item.from === 'student');
    if (page.length) throw refuse(409, 'has_allergies', `The student’s page says: ${page.map(item => item.text).join('. ')}. Change it there. Nothing was saved.`);
  }
  if (facts.has('may_not')) {
    const next = (facts.get('may_not') as MayNot[]).map(plain);
    if (list<MayNot>(row.may_not).some(person => !next.includes(plain(person)))) needManager(actor, 'take a name off this list or change it');
  }
  const set = changed.map(([column], i) => `${column} = $${i + 3}${isJson(column) ? '::jsonb' : ''}`);
  if (facts.has('no_allergies_on')) set.push(`no_allergies_by = ${facts.get('no_allergies_on') ? '$2' : 'null'}`);
  await client.query(
    `update gn_kids set ${set.join(', ')}, staff_changed_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp() where id = $1`,
    [row.id, actor.email, ...changed.map(([column, value]) => (isJson(column) ? JSON.stringify(value) : value))]);
  const said = [...new Set(changed.map(([column]) => LABELS[column]))];
  await audit(client, {
    by: actor.email, action: 'gn_kid_changed', entity: 'gn_kid', id: String(row.id), locationId: String(row.location_id), text: `Changed ${said.join(', ')}.`,
    more: { changes: Object.fromEntries(changed.map(([column, value]) => [column, { from: row[column] ?? null, to: value ?? null }])) },
  });
  return true;
}

/** A child who is not a student. The desk types the name, a parent, and an age or a birth date. */
export async function newKid(client: Sql, actor: Actor, locationId: GnLocation, typed: Record<string, unknown>, extra: Record<string, unknown>, today: string): Promise<string> {
  const facts = readFacts(actor, { ...extra, first: '', last: '', ...typed }, today);
  if (!facts.get('birth_date') && facts.get('age') == null) throw refuse(400, 'bad_age', 'Type the child’s birth date or age. Nothing was saved.');
  if (!facts.get('parent_name') || !facts.get('parent_phone')) throw refuse(400, 'bad_child', 'Type a parent’s name and phone number. Nothing was saved.');
  const columns = [...facts.keys()];
  const id = String((await client.query(
    `insert into gn_kids (location_id, created_by, updated_by, staff_changed_at, no_allergies_by, ${columns.join(', ')})
     values ($1, $2, $2, clock_timestamp(), ${facts.get('no_allergies_on') ? '$2' : 'null'}, ${columns.map((column, i) => `$${i + 3}${isJson(column) ? '::jsonb' : ''}`).join(', ')}) returning id`,
    [locationId, actor.email, ...columns.map(column => (isJson(column) ? JSON.stringify(facts.get(column)) : facts.get(column)))])).rows[0].id);
  await audit(client, { by: actor.email, action: 'gn_kid_added', entity: 'gn_kid', id, locationId, text: 'Added this child.' });
  return id;
}

// ---------------------------------------------------------------------------
// The two paths.
// ---------------------------------------------------------------------------

/** Children belong to the location they were added at and to every location they are signed up at. */
export async function needKid(db: Db, ctx: Pick<Ctx, 'actor' | 'sides'>, kidId: string): Promise<void> {
  const places = isUuid(kidId) ? (await db.query(
    `select k.location_id, k.member_id is not null as student from gn_kids k where k.id = $1
     union select s.location_id, false from gn_spots p join gn_sessions s on s.id = p.session_id where p.kid_id = $1 and p.status = 'on'`, [kidId])).rows : [];
  const mine = places.filter(place => canSeeLocation(ctx.actor, String(place.location_id)));
  if (!mine.length) throw notFound();
  if (!mine.some(place => ctx.sides.camps.includes(String(place.location_id)) || (place.student && place.location_id === AFTER_SCHOOL_AT))) throw notOn();
}

export async function changeKid(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  refuseCards(body);
  const facts = readFacts(actor, body, today);
  let kidId = body.kidId == null ? '' : String(body.kidId);
  const memberId = kidId || body.memberId == null ? '' : String(body.memberId);
  if (!kidId && !isUuid(memberId)) throw notFound();
  if (kidId) await needKid(pool, ctx, kidId);
  else {
    const student = (await pool.query(`select m.location_id, k.id as kid_id from members m left join gn_kids k on k.member_id = m.id where m.id = $1`, [memberId])).rows[0];
    if (student?.kid_id) { kidId = String(student.kid_id); await needKid(pool, ctx, kidId); }
    else if (!student || student.location_id !== AFTER_SCHOOL_AT || !canSeeLocation(actor, AFTER_SCHOOL_AT)) throw notFound();
  }
  const saved = await withTx(pool, async client => {
    const row = kidId ? await lockKid(client, kidId) : await kidOfStudent(client, memberId, AFTER_SCHOOL_AT, actor.email);
    if (!row) throw notFound();
    await saveFacts(client, actor, row, body.version, facts, today);
    return String(row.id);
  });
  return { status: 200, body: { kid: await loadKid(pool, actor, today, saved) } };
}

export type Found = { kidId: string | null; memberId: string | null; first: string; last: string; age: number | null; parentName: string; school: string };
const schoolName = (id: unknown) => SCHOOL_LIST.find(school => school.id === id)?.name || '';

/** SQL: Go Ninja children and students at locations $1, one row for each child. */
const FIND = `select x.*, coalesce(nullif(x.parent_typed, ''), (select btrim(concat_ws(' ', g.first_name, g.last_name)) from guardian_families gf join guardians g on g.id = gf.guardian_id
      where gf.family_id = x.family_id order by (gf.role = 'payer') desc, g.first_name, g.id limit 1), '') as parent_name
  from (select k.id::text as kid_id, null::text as member_id, k.location_id, k.first_name, k.last_name, k.birth_date::text as birth_date, k.age, k.parent_name as parent_typed, k.parent_phone, k.parent_email, null::uuid as family_id, true as live
          from gn_kids k where k.member_id is null and k.location_id = any($1::text[])
        union all
        select k.id::text, m.id::text, m.location_id, m.first_name, m.last_name, m.birth_date::text, null, '', null, null, m.family_id, m.status::text not in ('cancelled', 'inactive')
          from members m left join gn_kids k on k.member_id = m.id where m.location_id = any($1::text[])) x`;
const found = (row: Record<string, any>, today: string): Found => ({
  kidId: row.kid_id ?? null, memberId: row.member_id ?? null, first: words(row.first_name), last: words(row.last_name), age: ageOn(row.birth_date, today) ?? (row.age == null ? null : Number(row.age)),
  parentName: words(row.parent_name), school: schoolName(row.location_id),
});
const mySchools = (actor: Actor) => SCHOOL_LIST.map(school => school.id as string).filter(id => canSeeLocation(actor, id));

export async function findKids(ctx: Ctx): Promise<Answer> {
  needDesk(ctx.actor, 'add a child');
  const q = tidy(ctx.search.get('q'));
  if (q.replace(/[^\p{L}]/gu, '').length < 2) return { status: 200, body: { kids: [] } };
  const like = q.replace(/[\\%_]/g, '\\$&') + '%';
  const rows = (await ctx.pool.query(
    `${FIND} where x.first_name ilike $2 or x.last_name ilike $2 or btrim(concat_ws(' ', x.first_name, x.last_name)) ilike $2
      order by x.live desc, (x.location_id = $3) desc, x.first_name, x.last_name, x.kid_id, x.member_id limit 10`, [mySchools(ctx.actor), like, ctx.search.get('locationId') || ''])).rows;
  return { status: 200, body: { kids: rows.map(row => found(row, ctx.today)) } };
}

/** Children already in the CRM with this name and this parent, so nobody gets a second allergy line. */
export async function sameChild(db: Db, actor: Actor, today: string, typed: Record<string, unknown>): Promise<Found[]> {
  const rows = (await db.query(`${FIND} where lower(btrim(x.last_name)) = lower($2) and lower(btrim(x.first_name)) = lower($3) limit 50`, [mySchools(actor), tidy(typed.last), tidy(typed.first)])).rows;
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
