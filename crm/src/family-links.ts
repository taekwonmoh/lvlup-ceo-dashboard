/**
 * "Add a family member who already trains here." Switch: crm_feature_flags.family_links, off.
 *
 *   GET  /v1/family/links                     what this sign-in asked, and what it may answer
 *   POST /v1/family/links                     { firstName, lastName, birthday }
 *   POST /v1/family/links/:id/approve|decline
 *   POST /v1/family/links/leave               an adult student goes back to an account of their own
 *   GET  /v1/desk/family-requests             staff list
 *   POST /v1/desk/family-requests/:id/join|decline
 *   POST /v1/desk/members/:id/family-join     { studentId, confirm }   staff start one
 *
 * The parent who asks always gets the same words, whether or not somebody matched. The other
 * account's own adult says yes or no: a parent on it, or the student when they are 18 or older. An
 * adult student always answers for themself. Whoever asked can never be the one who says yes, also not
 * when they are a parent on the other account too: parents who live apart often are.
 *
 * After a yes the two households become one by itself only when no money can change (family-money.ts)
 * and no other parent is on the account that closes. Otherwise staff get it. Until staff finish it,
 * another parent there can still say no. The join is the CRM's own one (foldHousehold). On top of it, the parents of
 * the account that closes are taken off it. Without that, their old sign-in could open the household
 * that stays. A student who has an email of their own keeps signing in with it and sees only
 * themself. That is checked again after the join, and anything else undoes it.
 */
import { createHash } from 'node:crypto';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { SIDE_LOCATIONS } from './brand-side.ts';
import { chicagoToday } from './dates.ts';
import { isMadeUpEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { mailThatDidNotGo, queueFamilyMail } from './family-account-mail.ts';
import { familyParents, familySchool, helperName, isLead, loginsToCheck, placeInFamily } from './family-logins.ts';
import { brandsOf, moneyInTheWay, type InTheWay } from './family-money.ts';
import { sharedBills } from './family-payment-history.ts';
import { featureOn } from './feature-flags.ts';
import { familyHouseholdActor, lookupParentByEmail } from './parent-identity.ts';
import { safetyPeopleFollow } from './family-people.ts';
import type { Queryable } from './payment-link.ts';
import { foldHousehold, moveOneMember } from './profile-household-apply.ts';
import { assertRateLimit } from './public-guard.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';

type Row = Record<string, any>;
type Answer = { status: number; body: unknown };
const DAY = 86400;
/** Tries a day, for one sign-in and for one student. A person who guesses birthdays runs out quickly. */
const TRIES = 5;

const str = (value: unknown) => String(value ?? '').trim();
const lower = (value: unknown) => str(value).toLowerCase();
const nameOf = (row: Row | undefined) => `${str(row?.first_name)} ${str(row?.last_name)}`.trim();
const plain = (value: unknown) => lower(value).normalize('NFD').replace(/[^a-z0-9]/g, '');
const notFound = () => new CrmError(404, 'not_found', 'Not found.');

export const familyLinksOn = (db: Sql) => featureOn(db, 'family_links');

export function isFamilyLinksPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'family' || parts[2] !== 'links') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  if (method !== 'POST') return false;
  return (parts.length === 4 && parts[3] === 'leave') || (parts.length === 5 && (parts[4] === 'approve' || parts[4] === 'decline'));
}

export function isStaffFamilyRequestsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'desk') return false;
  if (parts[2] === 'family-requests') return (parts.length === 3 && method === 'GET') || (parts.length === 5 && method === 'POST' && (parts[4] === 'join' || parts[4] === 'decline'));
  return parts[2] === 'members' && parts.length === 5 && parts[4] === 'family-join' && method === 'POST';
}

const BIRTHDAY = /^\d{4}-\d{2}-\d{2}$/;
const isAdult = (birthDate: unknown, on = chicagoToday()): boolean => {
  const born = str(birthDate);
  return BIRTHDAY.test(born) && Number(on.slice(0, 4)) - Number(born.slice(0, 4)) - (on.slice(5) < born.slice(5) ? 1 : 0) >= 18;
};

const STUDENT = `m.id::text as id, m.family_id::text as family_id, m.location_id, m.first_name, m.last_name, m.preferred_name, m.email, m.birth_date::text as birth_date, m.status::text as status`;

async function studentsOf(db: Sql, familyId: string): Promise<Row[]> {
  return (await db.query(`select ${STUDENT} from members m where m.family_id = $1 order by m.created_at, m.id`, [familyId])).rows;
}

type Parent = Awaited<ReturnType<typeof familyParents>>[number];
type Request = { familyId: string; otherId: string; memberId: string; askedBy: string; saidYes: string[] };

/**
 * Is this the person who asked? By the parent on file and not only by the one address, because a parent
 * can have two addresses, and can be on both accounts, also twice with the same name.
 */
async function whoAsked(db: Sql, request: { familyId: string; otherId: string; askedBy: string }): Promise<{ is: (parent: Parent) => boolean; emails: Set<string> }> {
  const asked = lower(request.askedBy);
  const all = [...await familyParents(db, request.familyId), ...await familyParents(db, request.otherId)];
  const same = all.filter(parent => parent.emails.includes(asked));
  const ids = new Set(same.map(parent => parent.id));
  const names = new Set([...same.map(parent => parent.name), await helperName(db, request.familyId, asked)].map(plain).filter(Boolean));
  const is = (parent: Parent) => ids.has(parent.id) || parent.emails.includes(asked) || names.has(plain(parent.name));
  return { is, emails: new Set([asked, ...all.filter(is).flatMap(parent => parent.emails)]) };
}

const ownEmail = (student: Row) => { const email = lower(student.email); return email && !isMadeUpEmail(email) ? email : ''; };

/**
 * Many adults were saved as their own paying parent. Only when nobody else is on the account can that
 * parent stand for the student: a father and a son can have the same name. Even then staff look at it.
 */
function parentWhoIsTheStudent(student: Row, students: Row[], parents: Parent[]): Parent | null {
  return isAdult(student.birth_date) && !ownEmail(student) && students.length === 1 && parents.length === 1 && plain(parents[0].name) === plain(nameOf(student)) ? parents[0] : null;
}

/** Who answers for this student. An adult is only themself. Nobody when there is no real email to ask. */
async function whoAnswers(db: Sql, student: Row, request: { familyId: string; askedBy: string }): Promise<Array<{ email: string; name: string; self: boolean }>> {
  const otherId = str(student.family_id);
  const parents = await familyParents(db, otherId);
  const asked = await whoAsked(db, { ...request, otherId });
  if (isAdult(student.birth_date)) {
    const own = ownEmail(student) ? [ownEmail(student)] : parentWhoIsTheStudent(student, await studentsOf(db, otherId), parents)?.emails ?? [];
    return own.filter(email => !asked.emails.has(email)).map(email => ({ email, name: str(student.first_name), self: true }));
  }
  return parents.filter(parent => !asked.is(parent)).flatMap(parent => parent.emails.filter(email => !asked.emails.has(email)).map(email => ({ email, name: parent.name, self: false })));
}

/** Everything that keeps these two households from becoming one by itself. */
async function inTheWay(db: Sql, request: Request): Promise<InTheWay[]> {
  const found = await moneyInTheWay(db, request.otherId, null, request.familyId);
  const keep = await moneyInTheWay(db, request.familyId);
  if (keep.some(row => row.code === 'split') && !found.some(row => row.code === 'split')) found.push({ code: 'split', blocks: true, words: 'Two parents each pay a part on the family that asked.' });
  const students = await studentsOf(db, request.otherId);
  const others = students.filter(row => row.id !== request.memberId);
  if ((await brandsOf(db, request.otherId)).goninja) found.push({ code: 'goninja', blocks: true, words: 'Somebody on that account is at Go Ninja.' });
  if (!(await brandsOf(db, request.familyId)).lvlup) found.push({ code: 'goninja_only', blocks: true, words: 'The family that asked has nobody at an LVLUP school.' });
  for (const row of others) {
    if (isAdult(row.birth_date)) found.push({ code: 'adult', blocks: true, words: `${nameOf(row)} is 18 or older and has to say yes too.` });
    else if (!BIRTHDAY.test(str(row.birth_date))) found.push({ code: 'no_birthday', blocks: false, words: `${nameOf(row)} has no birthday on file. Check that they are not an adult.` });
  }
  const parents = await familyParents(db, request.otherId);
  const logins = new Set([...parents.flatMap(parent => parent.emails), ...students.map(ownEmail).filter(Boolean),
    ...(await db.query(`select email from family_logins where family_id = $1 and can_sign_in`, [request.otherId])).rows.map(row => str(row.email))]);
  if (logins.size > 1) found.push({ code: 'logins', blocks: false, words: `${logins.size} people sign in to that account. After the join, only a student with an email of their own still can.` });

  const student = students.find(row => row.id === request.memberId);
  const adult = isAdult(student?.birth_date);
  const asked = await whoAsked(db, request);
  const self = student ? parentWhoIsTheStudent(student, students, parents) : null;
  const saidYes = (emails: string[]) => emails.some(email => request.saidYes.includes(email));
  let toAsk = !request.saidYes.length;
  if (toAsk && adult) {
    toAsk = false;
    found.push({ code: 'ask_first', blocks: false, words: `${nameOf(student)} is 18 or older and has not said yes. Ask them in person first.` });
  }
  for (const parent of parents) {
    const name = parent.name || 'A parent';
    if (asked.is(parent)) found.push({ code: 'asker', blocks: false, words: `${name} asked for this and is also a parent on that account. Their own yes does not count.` });
    else if (saidYes(parent.emails)) {
      if (self?.id === parent.id) found.push({ code: 'same_person', blocks: false, words: `${nameOf(student)} has no email of their own. The parent on that account has the same name. Join only if they are one person.` });
    } else if (toAsk) {
      toAsk = false;
      found.push({ code: 'ask_first', blocks: false, words: `${name} will no longer be able to open that account. Make sure they said yes.` });
    } else if (self?.id !== parent.id) {
      found.push({ code: 'other_parent', blocks: false, words: `${name} is also a parent there and has not said yes.` });
    }
  }
  return found;
}

async function audit(tx: Sql, input: { actor: Actor; kind: 'staff' | 'parent'; action: string; requestId: string; familyId: string; to: string; school: string | null }): Promise<void> {
  await tx.query(
    `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, new_value, changed_by_parent, location_id)
     values ($1, $2, $3, $4, 'family_request', $5, $6, 'familyRequest', $7, $8, $9)`,
    [input.actor.email, input.actor.role, input.kind, input.action, input.requestId, input.familyId, input.to, input.kind === 'parent', input.school],
  );
}

/** Both households, always in the same order, so two answers at once wait for each other. */
async function lockFamilies(tx: Sql, ids: string[]): Promise<Row[]> {
  return (await tx.query(`select id::text as id, archived_at from families where id = any($1::uuid[]) order by id for update`, [ids])).rows;
}

class SeesTooMuch extends Error {}

type TakenOff = { guardianId: string; role: string };

/** Parents an earlier join or leave took off this household. The next change must not forget them, or the GymDesk load brings them back. */
async function takenOffBefore(tx: Sql, familyId: string): Promise<TakenOff[]> {
  return (await tx.query(
    `select distinct p->>'guardianId' as "guardianId", p->>'role' as role from family_link_requests r, jsonb_array_elements(r.detached->'parents') p
      where r.state = 'joined' and coalesce(r.detached->>'familyId', r.family_id::text) = $1`, [familyId],
  )).rows as TakenOff[];
}

const withEarlier = (now: TakenOff[], earlier: TakenOff[], stay: string[]): TakenOff[] =>
  [...now, ...earlier.filter(old => !now.some(one => one.guardianId === old.guardianId))].filter(one => !stay.includes(one.guardianId));

/** The join itself. Everything it touches is in the caller's transaction. */
async function joinNow(tx: Sql, input: { requestId: string; familyId: string; otherId: string; saidYes: string[]; actor: Actor; kind: 'staff' | 'parent' }): Promise<void> {
  const { familyId, otherId, actor, kind } = input;
  const parents = await familyParents(tx, otherId);
  const students = await studentsOf(tx, otherId);
  const staying = await familyParents(tx, familyId);
  const stays = new Set(staying.flatMap(parent => parent.emails));
  const added = (await tx.query(`select contact_id::text as contact_id, email from family_logins where family_id = $1`, [otherId])).rows;

  // An adult who signed in as their own paying parent keeps the same email, now as a student.
  // Only one who said yes from that email, and never a parent who only has the same name.
  for (const student of students) {
    const email = parentWhoIsTheStudent(student, students, parents)?.emails.find(one => input.saidYes.includes(one));
    if (email && !stays.has(email)) await tx.query(`update members set email = $2 where id = $1`, [student.id, email]);
  }
  const detached = (await tx.query(`delete from guardian_families where family_id = $1 returning guardian_id::text as "guardianId", role::text as role`, [otherId])).rows as TakenOff[];
  await tx.query(`delete from family_logins where family_id = $1`, [otherId]);
  // The other home's own contacts stay behind for staff. Only who to call and who may pick up goes along.
  await foldHousehold(tx, { sourceId: otherId, targetId: familyId, actor, kind, people: 'safety' });
  await tx.query(`update family_link_requests set state = 'ended', decided_at = now() where state in ('asked', 'with_school') and id <> $1 and (other_family_id = $2 or family_id = $2)`, [input.requestId, otherId]);
  await tx.query(`update family_link_requests set detached = $2::jsonb where id = $1`, [input.requestId, JSON.stringify({ parents: withEarlier(detached, await takenOffBefore(tx, otherId), staying.map(parent => parent.id)), logins: added })]);

  const emails = new Set([...parents.flatMap(parent => parent.emails), ...added.map(row => str(row.email)), ...students.map(row => lower(row.email)).filter(Boolean)]);
  for (const email of emails) {
    if (stays.has(email)) continue;
    const match = await lookupParentByEmail(tx, email);
    if (match?.familyIds.includes(familyId) && !(match.role === 'member' && match.memberId)) throw new SeesTooMuch();
  }
}

const SHARED_LOGIN: InTheWay = { code: 'shared_login', blocks: true, words: 'One email signs in for more than one person there. Give each student an email of their own, or take it off.' };

async function finishJoin(tx: Sql, input: { request: Row; actor: Actor; kind: 'staff' | 'parent'; school: string }): Promise<boolean> {
  const { request, actor, kind } = input;
  const familyId = str(request.family_id);
  await tx.query('savepoint join_it');
  try {
    await joinNow(tx, { requestId: str(request.id), familyId, otherId: str(request.other_family_id), saidYes: request.said_yes || [], actor, kind });
  } catch (err) {
    if (!(err instanceof SeesTooMuch)) throw err;
    await tx.query('rollback to savepoint join_it');
    return false;
  }
  await tx.query(`update family_link_requests set state = 'joined', decided_by = $2, decided_at = now(), in_the_way = '[]'::jsonb where id = $1`, [request.id, actor.email]);
  await audit(tx, { actor, kind, action: 'family_request.joined', requestId: str(request.id), familyId, to: 'joined', school: input.school });
  const student = (await tx.query(`select first_name from members where id = $1`, [request.member_id])).rows[0];
  const payer = (await familyParents(tx, familyId)).find(parent => parent.payer);
  if (payer?.emails[0]) {
    await queueFamilyMail(tx, { kind: 'link_joined', to: payer.emails[0], familyId, locationId: input.school, requestId: str(request.id), words: { to: payer.name.split(' ')[0], student: str(student?.first_name) } });
  }
  return true;
}

/** Exactly one active student at an LVLUP school with this name and birthday, or nobody. */
async function match(db: Sql, first: string, last: string, birthday: string): Promise<Row | null> {
  const rows = (await db.query(
    `select ${STUDENT} from members m join families f on f.id = m.family_id
      where m.birth_date = $1::date and m.status::text = 'active' and m.location_id = any($2::text[]) and f.archived_at is null`,
    [birthday, [...SIDE_LOCATIONS.lvlup]],
  )).rows.filter(row => plain(row.last_name) === plain(last) && [row.first_name, row.preferred_name].some(name => plain(name) && plain(name) === plain(first)));
  return rows.length === 1 ? rows[0] : null;
}

function readAsk(body: Row): { first: string; last: string; birthday: string } {
  const first = str(body.firstName).replace(/\s+/g, ' ');
  const last = str(body.lastName).replace(/\s+/g, ' ');
  const birthday = str(body.birthday);
  if (!plain(first) || !plain(last) || first.length > 80 || last.length > 80 || /[<>@]|https?:|\d{4}/i.test(first + last)) throw new CrmError(400, 'bad_name', 'Type their first and last name.');
  const day = new Date(`${birthday}T00:00:00Z`);
  if (!BIRTHDAY.test(birthday) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== birthday || birthday > chicagoToday() || birthday < '1900-01-01') {
    throw new CrmError(400, 'bad_birthday', 'Pick their birthday.');
  }
  return { first, last, birthday };
}

const SENT = 'Thank you. If we find them, we will email the adult on their account. They need to say yes before anything changes. If you hear nothing in a few days, ask the school.';

async function ask(pool: SqlPool, actor: Actor, body: Row): Promise<Answer> {
  const { first, last, birthday } = readAsk(body);
  const familyId = isUuid(body.familyId) && actor.familyIds.includes(body.familyId) ? String(body.familyId) : actor.familyIds[0];
  const place = await placeInFamily(pool, familyId, actor.email);
  if (place !== 'payer' && place !== 'parent' && place !== 'manager') throw new CrmError(403, 'not_allowed', 'Ask the parent who pays to add a family member.');
  if (!(await brandsOf(pool, familyId)).lvlup) throw new CrmError(409, 'lvlup_only', 'This is only for families at an LVLUP school.');
  // Both are counted before anybody is looked up, so running out says nothing about a match.
  await assertRateLimit(pool, {}, { ip: lower(actor.email), endpoint: 'family-link', limit: TRIES, windowSec: DAY });
  await assertRateLimit(pool, {}, { ip: createHash('sha256').update([plain(first), plain(last), birthday].join('|')).digest('hex').slice(0, 40), endpoint: 'family-link-student', limit: TRIES, windowSec: DAY });
  await withTx(pool, async tx => {
    await tx.query(`select 1 from families where id = $1 for update`, [familyId]);
    const typed = `${first} ${last}`;
    const student = await match(tx, first, last, birthday);
    if (student && str(student.family_id) === familyId) throw new CrmError(409, 'already_here', `${str(student.first_name)} is already on your account.`);
    // Somebody already asked for this very student: nothing is sent again, and after a no it stays a no
    // for a month. A name or birthday that found nobody never stands in the way of a corrected one.
    const again = student && !!(await tx.query(
      `select 1 from family_link_requests where family_id = $1 and kind = 'join' and member_id = $2 and (state in ('asked', 'with_school') or (state = 'declined' and expires_at > now())) limit 1`, [familyId, student.id],
    )).rows[0];
    const found = student && !again ? student : null;
    const askedBy = lower(actor.email);
    const answers = found ? await whoAnswers(tx, found, { familyId, askedBy }) : [];
    const state = !found ? 'no_match' : answers.length ? 'asked' : 'with_school';
    const way = found && !answers.length ? await inTheWay(tx, { familyId, otherId: str(found.family_id), memberId: str(found.id), askedBy, saidYes: [] }) : [];
    const saved = (await tx.query(
      `insert into family_link_requests (family_id, asked_by, started_by, typed_name, member_id, other_family_id, state, in_the_way) values ($1, $2, 'family', $3, $4, $5, $6, $7::jsonb) returning id::text as id`,
      [familyId, askedBy, typed, found?.id ?? null, found?.family_id ?? null, state, JSON.stringify(way)],
    )).rows[0];
    await audit(tx, { actor, kind: 'parent', action: 'family_request.asked', requestId: str(saved.id), familyId, to: state, school: await familySchool(tx, familyId) });
    if (found) await askTheAdult(tx, { requestId: str(saved.id), familyId, student: found, answers, by: await personName(tx, familyId, askedBy) || 'A parent' });
  });
  return { status: 200, body: { sent: true, message: SENT } };
}

/** The name of a sign-in on this family: a parent, or an adult a parent added. */
async function personName(db: Sql, familyId: string, email: string): Promise<string> {
  return (await familyParents(db, familyId)).find(parent => parent.emails.includes(lower(email)))?.name || await helperName(db, familyId, email);
}

async function askTheAdult(tx: Sql, input: { requestId: string; familyId: string; student: Row; answers: Array<{ email: string; name: string; self: boolean }>; by: string }): Promise<void> {
  for (const one of input.answers.slice(0, 4)) {
    await queueFamilyMail(tx, {
      kind: 'link_approve', to: one.email, familyId: str(input.student.family_id), locationId: str(input.student.location_id), requestId: input.requestId,
      words: { to: one.name.split(' ')[0], by: input.by, student: str(input.student.first_name), self: one.self },
    });
  }
}

/**
 * The open requests this sign-in may answer. One that waits for staff after a yes is still open to the
 * other parents there: they can say no until staff finish it.
 */
async function toAnswer(db: Sql, actor: Actor, id?: string): Promise<Array<{ request: Row; student: Row }>> {
  if (!actor.familyIds.length) return [];
  const rows = (await db.query(
    `select r.*, r.id::text as id, r.family_id::text as family_id, r.other_family_id::text as other_family_id, r.member_id::text as member_id
       from family_link_requests r where r.kind = 'join' and ((r.state = 'asked' and r.expires_at > now()) or (r.state = 'with_school' and cardinality(r.said_yes) > 0)) and not ($3 = any(r.said_yes)) and r.other_family_id = any($1::uuid[]) and ($2::uuid is null or r.id = $2::uuid) order by r.created_at`,
    [actor.familyIds, id ?? null, lower(actor.email)],
  )).rows;
  const mine = [];
  for (const request of rows) {
    const student = (await db.query(`select ${STUDENT} from members m where m.id = $1`, [request.member_id])).rows[0];
    if (!student || str(student.family_id) !== request.other_family_id) continue;
    if ((await whoAnswers(db, student, { familyId: request.family_id, askedBy: str(request.asked_by) })).some(one => one.email === lower(actor.email))) mine.push({ request, student });
  }
  return mine;
}

async function list(pool: SqlPool, actor: Actor): Promise<Answer> {
  const parent = actor.role === 'guardian';
  const place = parent && actor.familyIds[0] ? await placeInFamily(pool, actor.familyIds[0], actor.email) : null;
  const canAsk = (place === 'payer' || place === 'parent' || place === 'manager') && (await brandsOf(pool, actor.familyIds[0])).lvlup;
  // Two payers: each reads only what they asked for themselves.
  const shared = canAsk ? await sharedBills(pool as unknown as Queryable, actor.familyIds) : [];
  const asked = canAsk ? (await pool.query(
    // One line for each name, however often it was typed. More lines would say that one of them was found.
    `select * from (select distinct on (lower(typed_name)) id::text as id, typed_name, state, created_at from family_link_requests where family_id = any($1::uuid[]) and kind = 'join' and started_by = 'family' and created_at > now() - interval '30 days' and state <> 'ended'
        and (family_id <> all($2::uuid[]) or asked_by = $3)
       order by lower(typed_name), (state = 'joined') desc, created_at desc) x order by created_at desc limit 20`,
    [actor.familyIds, shared, lower(actor.email)],
  )).rows : [];
  const answers = [];
  for (const { request, student } of await toAnswer(pool, actor)) {
    const by = await personName(pool, request.family_id, str(request.asked_by)) || ((await sharedBills(pool as unknown as Queryable, [request.family_id])).length ? '' : (await familyParents(pool, request.family_id))[0]?.name);
    answers.push({ id: request.id, by: by || 'A parent', student: str(student.first_name), self: isAdult(student.birth_date), others: (await studentsOf(pool, request.other_family_id)).filter(row => row.id !== student.id).map(row => str(row.first_name)) });
  }
  const leaving = await leaveState(pool, actor);
  return {
    status: 200,
    body: {
      canAsk,
      // Never "no match" and never "they said no". Only a join that happened looks different.
      asked: asked.map(row => ({ id: row.id, name: row.typed_name, on: chicagoToday(new Date(row.created_at)), state: row.state === 'joined' ? 'joined' : 'sent' })),
      toAnswer: answers,
      leave: leaving,
    },
  };
}

async function answerRequest(pool: SqlPool, actor: Actor, id: string, yes: boolean): Promise<Answer> {
  if (!isUuid(id)) throw notFound();
  const state = await withTx(pool, async tx => {
    const open = (await toAnswer(tx, actor, id))[0];
    if (!open) throw notFound();
    const ids = [str(open.request.family_id), str(open.request.other_family_id)];
    const families = await lockFamilies(tx, ids);
    const request = (await toAnswer(tx, actor, id))[0]?.request;
    // Somebody else answered while this one waited.
    if (!request || families.length !== 2 || families.some(row => row.archived_at)) throw new CrmError(409, 'already_answered', 'This was already answered.');
    const school = str(open.student.location_id);
    if (!yes) {
      await tx.query(`update family_link_requests set state = 'declined', decided_by = $2, decided_at = now() where id = $1`, [id, lower(actor.email)]);
      await audit(tx, { actor, kind: 'parent', action: 'family_request.declined', requestId: id, familyId: ids[1], to: 'declined', school });
      return 'declined';
    }
    const saidYes: string[] = (await tx.query(`update family_link_requests set approved_by = coalesce(approved_by, $2), approved_at = coalesce(approved_at, now()), said_yes = array_append(said_yes, $2) where id = $1 returning said_yes`, [id, lower(actor.email)])).rows[0].said_yes;
    await audit(tx, { actor, kind: 'parent', action: 'family_request.approved', requestId: id, familyId: ids[1], to: 'approved', school });
    let way = await inTheWay(tx, { familyId: ids[0], otherId: ids[1], memberId: str(open.student.id), askedBy: str(request.asked_by), saidYes });
    if (!way.length) {
      if (await finishJoin(tx, { request: { ...request, said_yes: saidYes }, actor, kind: 'parent', school })) return 'joined';
      way = [SHARED_LOGIN];
    }
    await tx.query(`update family_link_requests set state = 'with_school', in_the_way = $2::jsonb where id = $1`, [id, JSON.stringify(way)]);
    return 'with_school';
  });
  const words: Record<string, string> = {
    joined: 'Done. The two accounts are now one.',
    with_school: 'Thank you. The school will finish this for you.',
    declined: 'Okay. Nothing changes.',
  };
  return { status: 200, body: { state, message: words[state] } };
}

// ---------------------------------------------------------------------------
// An adult student leaves a family account.
// ---------------------------------------------------------------------------

async function leaver(db: Sql, actor: Actor): Promise<Row | null> {
  if (actor.role !== 'member' || !actor.memberId) return null;
  const student = (await db.query(`select ${STUDENT} from members m where m.id = $1`, [actor.memberId])).rows[0];
  if (!student || !isAdult(student.birth_date) || !actor.familyIds.includes(str(student.family_id))) return null;
  const others = (await db.query(`select 1 where exists (select 1 from members where family_id = $1 and id <> $2) or exists (select 1 from guardian_families where family_id = $1)`, [student.family_id, student.id])).rows[0];
  return others ? student : null;
}

async function leaveState(db: Sql, actor: Actor): Promise<{ can: boolean; waiting: boolean }> {
  const student = await leaver(db, actor);
  if (!student) return { can: false, waiting: false };
  const waiting = !!(await db.query(`select 1 from family_link_requests where kind = 'leave' and member_id = $1 and state = 'with_school'`, [student.id])).rows[0];
  return { can: !waiting, waiting };
}

/** An account of their own, with their own email as the paying parent. Changes no price and takes no card along. */
async function leaveNow(tx: Sql, input: { requestId: string; student: Row; actor: Actor; kind: 'staff' | 'parent' }): Promise<void> {
  const { student, actor, kind } = input;
  const oldId = str(student.family_id);
  const email = lower(student.email);
  const familyId = str((await tx.query(`insert into families (display_name) values ($1) returning id::text as id`, [nameOf(student)])).rows[0].id);
  await moveOneMember(tx, { memberId: str(student.id), sourceId: oldId, targetId: familyId, locationId: str(student.location_id), actor, kind });
  await safetyPeopleFollow(tx, { from: oldId, to: familyId, memberIds: [str(student.id)], wholeHousehold: false });
  const guardian = str((await tx.query(`select id::text as id from guardians where lower(btrim(email)) = $1`, [email])).rows[0]?.id)
    || str((await tx.query(`insert into guardians (email, first_name, last_name) values ($1, $2, $3) returning id::text as id`, [email, student.first_name, student.last_name])).rows[0].id);
  await tx.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [familyId, guardian]);
  // GymDesk still lists the old parents on this student. Written down so its next load skips them here.
  const old = (await tx.query(`select guardian_id::text as "guardianId", role::text as role from guardian_families where family_id = $1`, [oldId])).rows as TakenOff[];
  await tx.query(`update family_link_requests set detached = $2::jsonb where id = $1`, [input.requestId, JSON.stringify({ parents: withEarlier(old, await takenOffBefore(tx, oldId), [guardian]), familyId })]);
}

async function leave(pool: SqlPool, actor: Actor): Promise<Answer> {
  const state = await withTx(pool, async tx => {
    const student = await leaver(tx, actor);
    if (!student) throw new CrmError(403, 'not_allowed', 'Only an adult student can leave a family account from their own sign-in.');
    await lockFamilies(tx, [str(student.family_id)]);
    if ((await leaveState(tx, actor)).waiting) return 'with_school';
    const way = await moneyInTheWay(tx, str(student.family_id), str(student.id));
    const done = !way.length;
    const saved = (await tx.query(
      `insert into family_link_requests (kind, family_id, asked_by, started_by, typed_name, member_id, other_family_id, state, in_the_way, approved_by, approved_at, decided_by, decided_at)
       values ('leave', $1, $2, 'family', $3, $4, $1, $5, $6::jsonb, $2, now(), $7, case when $7::text is not null then now() end) returning id::text as id`,
      [student.family_id, lower(actor.email), nameOf(student), student.id, done ? 'joined' : 'with_school', JSON.stringify(way), done ? lower(actor.email) : null],
    )).rows[0];
    await audit(tx, { actor, kind: 'parent', action: done ? 'family_request.left' : 'family_request.leave_asked', requestId: str(saved.id), familyId: str(student.family_id), to: done ? 'left' : 'with the school', school: str(student.location_id) });
    if (done) await leaveNow(tx, { requestId: str(saved.id), student, actor, kind: 'parent' });
    return done ? 'left' : 'with_school';
  });
  return { status: 200, body: { state, message: state === 'left' ? 'Done. You now have an account of your own.' : 'Thank you. The school will finish this for you.' } };
}

export async function handleFamilyLinks(input: { method: string; parts: string[]; actor: Actor | null; body: Row; pool: SqlPool }): Promise<Answer> {
  const { method, parts, pool, body } = input;
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (!await familyLinksOn(pool)) throw notFound();
  const actor = familyHouseholdActor(input.actor);
  if (!actor) throw new CrmError(403, 'family_only', 'Sign in to your family account.');
  if (parts.length === 3 && method === 'GET') return list(pool, actor);
  if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
  if (parts[3] === 'leave') return leave(pool, actor);
  if (parts.length === 5) return answerRequest(pool, actor, parts[3], parts[4] === 'approve');
  // A student's own sign-in cannot add people to the account.
  if (actor.role !== 'guardian') throw new CrmError(403, 'not_allowed', 'Sign in with the parent account to add a family member.');
  return ask(pool, actor, body);
}

// ---------------------------------------------------------------------------
// Staff.
// ---------------------------------------------------------------------------

const sees = (actor: Actor, students: Row[]) => students.some(row => canSeeLocation(actor, str(row.location_id ?? row.locationId)));
const studentOut = (row: Row) => ({ id: str(row.id), name: nameOf(row), locationId: str(row.location_id), adult: isAdult(row.birth_date) });

async function requestOut(db: Sql, actor: Actor, request: Row): Promise<Row | null> {
  const student = (await db.query(`select ${STUDENT} from members m where m.id = $1`, [request.member_id])).rows[0];
  const keep = await studentsOf(db, request.family_id);
  if (!student || !(sees(actor, [student]) && (request.kind === 'leave' || sees(actor, keep)))) return null;
  // Read again each time: staff may have settled something since it came in.
  const way = request.kind === 'leave'
    ? await moneyInTheWay(db, str(student.family_id), str(student.id))
    : await inTheWay(db, { familyId: request.family_id, otherId: request.other_family_id, memberId: str(student.id), askedBy: str(request.asked_by), saidYes: request.said_yes });
  if ((request.in_the_way as InTheWay[]).some(row => row.code === 'shared_login') && !way.some(row => row.blocks)) way.push({ ...SHARED_LOGIN, blocks: false });
  const parents = await familyParents(db, request.family_id);
  // Who asked and who said yes stand next to each other, with their names, so nobody has to guess who an address is.
  const person = async (familyId: string, email: string) => ({ name: await personName(db, familyId, email) || (email === ownEmail(student) ? nameOf(student) : ''), email });
  const stays = request.kind === 'leave' ? [] : (await db.query(`select first_name, last_name from member_contacts where family_id = $1 and kind = 'other' order by sort_order, created_at limit 20`, [request.other_family_id])).rows.map(nameOf);
  return {
    id: request.id, kind: request.kind, student: studentOut(student),
    family: { name: parents[0]?.name || 'No parent on file', students: keep.filter(row => row.id !== student.id).map(studentOut) },
    alsoMoving: request.kind === 'leave' ? [] : (await studentsOf(db, request.other_family_id)).filter(row => row.id !== student.id).map(studentOut),
    stillThere: str(student.family_id) === (request.kind === 'leave' ? request.family_id : request.other_family_id),
    startedBy: request.started_by, askedOn: chicagoToday(new Date(request.created_at)),
    askedBy: await person(request.family_id, str(request.asked_by)),
    saidYes: request.kind === 'leave' ? [await person(request.family_id, str(request.asked_by))] : await Promise.all((request.said_yes as string[]).map(email => person(request.other_family_id, email))),
    contactsThatStay: stays, inTheWay: way, canJoin: !way.some(row => row.blocks),
  };
}

const REQUEST = `select r.*, r.id::text as id, r.family_id::text as family_id, r.other_family_id::text as other_family_id, r.member_id::text as member_id from family_link_requests r`;

/** The staff list: requests a person has to finish, and new sign-ins whose email somebody else already uses. */
async function staffList(pool: SqlPool, actor: Actor): Promise<Answer> {
  const links = await familyLinksOn(pool);
  const requests = [];
  if (links) {
    for (const row of (await pool.query(`${REQUEST} where r.state = 'with_school' order by r.created_at limit 200`)).rows) {
      const out = await requestOut(pool, actor, row);
      // Staff already moved this student another way.
      if (!out) continue;
      const { stillThere, ...shown } = out;
      if (stillThere) requests.push(shown);
    }
  }
  const emails = (await loginsToCheck(pool)).filter(row => sees(actor, row.students || [])).map(row => ({
    contactId: row.contact_id, memberId: str((row.students || []).find((one: Row) => canSeeLocation(actor, str(one.locationId)))?.id), name: nameOf(row), relationship: str(row.relationship), email: str(row.email),
    askedOn: chicagoToday(new Date(row.created_at)), students: (row.students || []).filter((one: Row) => canSeeLocation(actor, str(one.locationId))),
    // Somebody at a school this login cannot open is counted, not named.
    alsoUsedBy: (row.also || []).filter((one: Row) => canSeeLocation(actor, str(one.locationId))), usedElsewhere: (row.also || []).filter((one: Row) => !canSeeLocation(actor, str(one.locationId))).length,
  }));
  const on = links || await featureOn(pool, 'family_logins');
  const unsent = [];
  for (const { familyId, ...mail } of on ? await mailThatDidNotGo(pool) : []) {
    const mine = (await studentsOf(pool, familyId)).filter(row => canSeeLocation(actor, str(row.location_id)));
    if (canSeeLocation(actor, mail.locationId)) unsent.push({ ...mail, memberId: str(mine[0]?.id), family: mine.map(nameOf).slice(0, 4) });
  }
  return { status: 200, body: { on, canDecide: isLead(actor), requests, emails, unsent } };
}

async function decide(pool: SqlPool, actor: Actor, id: string, yes: boolean): Promise<Answer> {
  if (!isUuid(id)) throw notFound();
  if (!isLead(actor)) throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can join family accounts.');
  const state = await withTx(pool, async tx => {
    const first = (await tx.query(`${REQUEST} where r.id = $1`, [id])).rows[0];
    if (!first) throw notFound();
    await lockFamilies(tx, [first.family_id, first.other_family_id].filter(Boolean));
    const request = (await tx.query(`${REQUEST} where r.id = $1 and r.state = 'with_school' for update`, [id])).rows[0];
    if (!request) throw new CrmError(409, 'already_answered', 'This was already done.');
    const out = await requestOut(tx, actor, request);
    if (!out) throw notFound();
    const student = (await tx.query(`select ${STUDENT} from members m where m.id = $1`, [request.member_id])).rows[0];
    const school = str(student.location_id);
    if (!yes) {
      await tx.query(`update family_link_requests set state = 'declined', decided_by = $2, decided_at = now() where id = $1`, [id, actor.email]);
      await audit(tx, { actor, kind: 'staff', action: 'family_request.declined', requestId: id, familyId: request.family_id, to: 'declined', school });
      return 'declined';
    }
    if (!out.canJoin) throw new CrmError(409, 'in_the_way', `Settle this first. ${(out.inTheWay as InTheWay[]).filter(row => row.blocks).map(row => row.words).join(' ')}`);
    if (request.kind === 'leave') {
      if (!lower(student.email) || str(student.family_id) !== request.family_id) throw new CrmError(409, 'changed', 'This student changed since they asked. Open their profile.');
      await leaveNow(tx, { requestId: id, student, actor, kind: 'staff' });
      await tx.query(`update family_link_requests set state = 'joined', decided_by = $2, decided_at = now() where id = $1`, [id, actor.email]);
      await audit(tx, { actor, kind: 'staff', action: 'family_request.left', requestId: id, familyId: request.family_id, to: 'left', school });
      return 'left';
    }
    if (str(student.family_id) !== request.other_family_id) throw new CrmError(409, 'changed', 'This student is on another account now. Open their profile.');
    if (!await finishJoin(tx, { request, actor, kind: 'staff', school })) throw new CrmError(409, 'in_the_way', SHARED_LOGIN.words);
    return 'joined';
  });
  return { status: 200, body: { state } };
}

/** Staff bring a student onto this member's account. Without `confirm` it only says what would happen. */
async function staffStart(pool: SqlPool, actor: Actor, memberId: string, body: Row): Promise<Answer> {
  if (!isLead(actor)) throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can join family accounts.');
  const studentId = str(body.studentId).toLowerCase();
  if (!isUuid(memberId) || !isUuid(studentId)) throw notFound();
  return withTx(pool, async tx => {
    const load = async (id: string) => (await tx.query(`select ${STUDENT} from members m where m.id = $1`, [id])).rows[0] as Row | undefined;
    const [here, student] = [await load(memberId), await load(studentId)];
    if (!here || !student || !canSeeLocation(actor, str(here.location_id)) || !canSeeLocation(actor, str(student.location_id))) throw notFound();
    const familyId = str(here.family_id);
    const otherId = str(student.family_id);
    if (familyId === otherId) throw new CrmError(409, 'already_here', `${nameOf(student)} is already on this account.`);
    const families = await lockFamilies(tx, [familyId, otherId]);
    if (families.length !== 2 || families.some(row => row.archived_at)) throw new CrmError(409, 'changed', 'One of these accounts was closed. Open the profile again.');
    const askedBy = lower(actor.email);
    const answers = isAdult(student.birth_date) ? await whoAnswers(tx, student, { familyId, askedBy }) : [];
    // An adult with an email is asked first, so what is shown is what is left after their yes.
    const way = await inTheWay(tx, { familyId, otherId, memberId: studentId, askedBy, saidYes: answers.map(one => one.email) });
    const shown = { student: studentOut(student), alsoMoving: (await studentsOf(tx, otherId)).filter(row => row.id !== studentId).map(studentOut), inTheWay: way, canJoin: !way.some(row => row.blocks), asksFirst: answers.length > 0 };
    if (body.confirm !== true) return { status: 200, body: { state: 'check', ...shown } };
    const open = (await tx.query(`${REQUEST} where r.kind = 'join' and r.family_id = $1 and r.member_id = $2 and r.state in ('asked', 'with_school')`, [familyId, studentId])).rows[0];
    if (open) throw new CrmError(409, 'already_asked', open.state === 'asked' ? 'This was already asked. It waits for their yes.' : 'This is already on the Family requests page.');
    const state = answers.length ? 'asked' : 'with_school';
    const saved = (await tx.query(
      `insert into family_link_requests (family_id, asked_by, started_by, typed_name, member_id, other_family_id, state, in_the_way) values ($1, $2, 'staff', $3, $4, $5, $6, $7::jsonb) returning id::text as id`,
      [familyId, askedBy, nameOf(student), studentId, otherId, state, JSON.stringify(state === 'asked' ? [] : way)],
    )).rows[0];
    const request = (await tx.query(`${REQUEST} where r.id = $1`, [saved.id])).rows[0];
    const school = str(student.location_id);
    await audit(tx, { actor, kind: 'staff', action: 'family_request.started', requestId: str(saved.id), familyId, to: state, school });
    if (state === 'asked') {
      await askTheAdult(tx, { requestId: str(saved.id), familyId, student, answers, by: (await familyParents(tx, familyId))[0]?.name || nameOf(here) });
      return { status: 200, body: { state: 'asked', ...shown } };
    }
    if (shown.canJoin && await finishJoin(tx, { request, actor, kind: 'staff', school })) return { status: 200, body: { state: 'joined', ...shown } };
    if (shown.canJoin) await tx.query(`update family_link_requests set in_the_way = $2::jsonb where id = $1`, [saved.id, JSON.stringify([SHARED_LOGIN])]);
    return { status: 200, body: { state: 'with_school', ...shown, canJoin: false, inTheWay: shown.canJoin ? [SHARED_LOGIN] : way } };
  });
}

export async function handleStaffFamilyRequests(input: { method: string; parts: string[]; actor: Actor | null; body: Row; pool: SqlPool }): Promise<Answer> {
  const { parts, actor, pool, body } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (parts[2] === 'family-requests' && parts.length === 3) return staffList(pool, actor);
  if (!await familyLinksOn(pool)) throw notFound();
  return parts[2] === 'members' ? staffStart(pool, actor, parts[3], body) : decide(pool, actor, parts[3], parts[4] === 'join');
}

/** Requests nobody answered within 30 days end by themselves, and ones staff settled another way. The 5-minute timer calls it. */
export async function endOldRequests(pool: Sql): Promise<void> {
  if (!await familyLinksOn(pool)) return;
  // A name nobody here has is not kept.
  await pool.query(`delete from family_link_requests where state = 'no_match' and expires_at <= now()`);
  await pool.query(
    `update family_link_requests r set state = 'ended', decided_at = now()
      where (r.state = 'asked' and r.expires_at <= now())
         or (r.state in ('asked', 'with_school') and exists (select 1 from members m where m.id = r.member_id
               and m.family_id <> case when r.kind = 'leave' then r.family_id else r.other_family_id end))`,
  );
}
