/**
 * LVLUP LifeLinks: a nomination for a student who did something good outside the mat, in place of the paper form.
 * A family nominates one of its own students, or staff enter one at the desk. Staff approve or decline it. An
 * approved nomination means a LifeLink clip for the student's belt, which staff hand over and mark as handed out.
 *
 *   GET  /v1/me/lifelinks                    the family's own LVLUP students and their nominations.
 *   POST /v1/me/lifelinks                    { memberId, category, reason } the family nominates its own student.
 *   GET  /v1/lifelinks?locationId=           the categories, what this login may do, and how many are waiting.
 *   GET  /v1/lifelinks/list?show=waiting|clips|history&locationId=
 *   GET  /v1/lifelinks/students?q=&locationId=   find a student for a nomination entered at the desk.
 *   POST /v1/lifelinks                       { memberId, category, reason } staff enter one at the desk.
 *   POST /v1/lifelinks/:id/approve
 *   POST /v1/lifelinks/:id/decline           { note } the note is for staff only.
 *   POST /v1/lifelinks/:id/handed            the clip was handed to the student.
 *
 * All of it is behind the switch `lifelinks`. While it is off every address answers 404 `lifelinks_off` and the
 * table is not read or written.
 *
 * LVLUP only: the four LVLUP schools, never a Go Ninja student. A family sees and nominates only its own students;
 * a staff person looking as a family (view-as) reads and cannot send. Approving, declining and marking a clip as
 * handed out are for the roles that give a character badge (an instructor, a school lead, an owner), at the
 * student's school. Who did what is on the row and in audit_log.
 *
 * Nothing here charges, discounts, or sends an email or a text to anybody. There is no timer.
 */
import { LVLUP_SCHOOLS, canAward, ownStudents } from './achievements.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { schoolName } from './payment-followup.ts';
import type { Sql, SqlPool } from './query.ts';

type DispatchResult = { status: number; body: unknown };
type Row = Record<string, any>;

/** The four on the paper form, with its colours. */
export const CATEGORIES = [
  { key: 'community', name: 'Community', color: 'gold', about: 'Helping neighbors, a team, or a cause.' },
  { key: 'home', name: 'Home', color: 'green', about: 'Helping and leading at home.' },
  { key: 'school_work', name: 'School/Work', color: 'red', about: 'Effort and character at school or at work.' },
  { key: 'tourney', name: 'Tourney', color: 'purple', about: 'Character at a tournament.' },
] as const;
/** The longest reason, in characters. The table has the same number. */
export const REASON_MAX = 600;
/** The shortest reason: a few words. */
export const REASON_MIN = 10;
/** Nominations one student may have waiting for an answer at the same time. */
export const WAITING_LIMIT = 3;
const NOTE_MAX = 300;
const LIST_MAX = 200;

/** What a family reads for each state. */
export const FAMILY_WORDS: Record<string, { words: string; more: string }> = {
  waiting: { words: 'Waiting for approval', more: '' },
  approved: { words: 'Approved', more: 'Clip waiting at your school' },
  handed_out: { words: 'Clip received', more: '' },
  declined: { words: 'Not this time', more: '' },
};

const OFF = () => new CrmError(404, 'lifelinks_off', 'LifeLinks are not turned on.');
const HIDDEN = () => new CrmError(404, 'not_found', 'Not found.');
const isId = (value: unknown) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value || ''));
/** Line breaks are kept (at most one empty line), everything else is one space. A character the database cannot keep is a space. */
const reasonOf = (value: unknown) => String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const oneLine = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const categoryOf = (key: unknown) => CATEGORIES.find(row => row.key === key) || null;
const dayOf = (stamp: unknown) => (stamp ? chicagoToday(new Date(stamp as string)) : null);
const nameOf = (row: Row) => [row.preferred_name || row.first_name, row.last_name].filter(Boolean).join(' ').trim();
const categoryList = () => CATEGORIES.map(row => ({ ...row }));
const limits = () => ({ reasonMin: REASON_MIN, reasonMax: REASON_MAX, waitingLimit: WAITING_LIMIT });

export const isLifeLinkPath = (parts: string[]) =>
  parts[0] === 'v1' && (parts[1] === 'lifelinks' || (parts[1] === 'me' && parts[2] === 'lifelinks'));

/** The category and the reason somebody sent, or the words that say what is wrong. */
function asked(body: Row): { category: string; reason: string } {
  const category = categoryOf(body.category);
  if (!category) throw new CrmError(400, 'bad_category', 'Pick Community, Home, School/Work or Tourney.');
  const reason = reasonOf(body.reason);
  if (reason.length < REASON_MIN) throw new CrmError(400, 'reason_needed', 'Write a few words about what the student did.');
  if (reason.length > REASON_MAX) throw new CrmError(400, 'reason_long', `Keep the reason to ${REASON_MAX} characters or fewer. This one has ${reason.length}.`);
  return { category: category.key, reason };
}

/**
 * Saves one nomination, unless the student already has WAITING_LIMIT waiting. One statement, so two taps close
 * together are both counted against the same limit in all but the rarest case, and that case adds one row.
 */
async function save(db: Sql, memberId: string, ask: { category: string; reason: string }, source: 'family' | 'desk', by: string, firstName: string): Promise<string> {
  const row = (await db.query(
    `insert into lifelink_nominations (member_id, category, reason, source, nominated_by)
     select $1, $2, $3, $4, $5
      where (select count(*) from lifelink_nominations where member_id = $1 and status = 'waiting') < $6
     returning id::text as id`,
    [memberId, ask.category, ask.reason, source, by, WAITING_LIMIT],
  )).rows[0];
  if (!row) throw new CrmError(409, 'too_many_waiting', `${firstName} already has ${WAITING_LIMIT} nominations waiting for an answer. Send this one after the school has answered.`);
  return String(row.id);
}

// ---------------------------------------------------------------------------
// The family's page
// ---------------------------------------------------------------------------

async function familyPage(pool: SqlPool, actor: Actor, method: string, parts: string[], body: Row): Promise<DispatchResult> {
  if (parts.length !== 3) throw HIDDEN();
  // Only this sign-in's own LVLUP students who train now: a parent's children, or the one student who signed in.
  const students = await ownStudents(pool, actor);
  const ids = students.map(row => String(row.id));
  if (method === 'POST') {
    if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
    const ask = asked(body);
    // A student who is not this family's answers the same as one who does not exist.
    const student = students.find(row => String(row.id) === String(body.memberId || ''));
    if (!student) throw new CrmError(404, 'no_student', 'Pick one of your own LVLUP students.');
    const id = await save(pool, String(student.id), ask, 'family', actor.email, String(student.first_name));
    return { status: 200, body: { ok: true, id, sent: false } };
  }
  if (method !== 'GET') throw HIDDEN();
  const rows = ids.length ? (await pool.query(
    `select id::text as id, member_id::text as member_id, category, reason, source, status, created_at, decided_at, handed_at
       from lifelink_nominations where member_id = any($1::uuid[]) order by created_at desc, id limit $2`, [ids, LIST_MAX],
  )).rows : [];
  const by = new Map(students.map(row => [String(row.id), row]));
  return {
    status: 200,
    body: {
      on: true, canSend: !actor.viewAs, categories: categoryList(), ...limits(),
      students: students.map(row => {
        const waiting = rows.filter(one => one.member_id === String(row.id) && one.status === 'waiting').length;
        return { id: String(row.id), firstName: row.first_name, school: schoolName(row.location_id), waiting, full: waiting >= WAITING_LIMIT };
      }),
      // No staff name, no email and no staff note: the family reads what was sent and where it stands.
      nominations: rows.filter(row => categoryOf(row.category) && FAMILY_WORDS[row.status]).map(row => ({
        id: row.id, studentId: row.member_id, firstName: by.get(row.member_id)!.first_name, category: row.category, reason: row.reason,
        status: row.status === 'handed_out' ? 'received' : row.status, words: FAMILY_WORDS[row.status].words, more: FAMILY_WORDS[row.status].more,
        atDesk: row.source === 'desk', sentOn: dayOf(row.created_at),
        answeredOn: dayOf(row.decided_at), receivedOn: dayOf(row.handed_at),
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

const mySchools = (actor: Actor) => LVLUP_SCHOOLS.filter(id => canSeeLocation(actor, id));
/** The schools of this login, or the one that was asked for when it is one of them. */
function scoped(actor: Actor, search: URLSearchParams): string[] {
  const want = String(search.get('locationId') || '');
  return mySchools(actor).filter(id => !want || want === 'all' || id === want);
}
async function staffStudent(db: Sql, actor: Actor, memberId: unknown): Promise<Row> {
  if (!isId(memberId)) throw new CrmError(400, 'bad_student', 'Pick a student.');
  const row = (await db.query(`select id::text as id, first_name, last_name, preferred_name, location_id, status::text as status from members where id = $1`, [memberId])).rows[0];
  // A student at another school answers the same as one who is not there.
  if (!row || !mySchools(actor).includes(String(row.location_id))) throw new CrmError(404, 'no_student', 'No LVLUP student with that id at your schools.');
  return row;
}
const audit = (db: Sql, actor: Actor, action: string, member: Row, detail: Record<string, unknown>) => db.query(
  `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'member', $3, $4, $5::jsonb)`,
  [actor.email, action, member.id, member.location_id, JSON.stringify(detail)],
);

async function counts(db: Sql, schools: string[]): Promise<{ waiting: number; clips: number }> {
  if (!schools.length) return { waiting: 0, clips: 0 };
  const row = (await db.query(
    `select count(*) filter (where n.status = 'waiting')::int as waiting, count(*) filter (where n.status = 'approved')::int as clips
       from lifelink_nominations n join members m on m.id = n.member_id
      where m.location_id = any($1::text[]) and n.status in ('waiting', 'approved')`, [schools],
  )).rows[0];
  return { waiting: Number(row?.waiting) || 0, clips: Number(row?.clips) || 0 };
}

async function overview(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  return {
    status: 200,
    body: {
      on: true, canDecide: canAward(actor), categories: categoryList(), ...limits(), noteMax: NOTE_MAX,
      schools: mySchools(actor).map(id => ({ id, name: schoolName(id) })),
      counts: await counts(pool, scoped(actor, search)),
    },
  };
}

async function list(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  const show = ['waiting', 'clips', 'history'].includes(String(search.get('show'))) ? String(search.get('show')) : 'waiting';
  const schools = scoped(actor, search);
  const states = show === 'waiting' ? ['waiting'] : show === 'clips' ? ['approved'] : ['handed_out', 'declined'];
  const rows = schools.length ? (await pool.query(
    `select n.id::text as id, n.category, n.reason, n.source, n.nominated_by, n.status, n.created_at, n.decided_by, n.decided_at, n.decline_note,
            n.handed_by, n.handed_at, m.id::text as member_id, m.first_name, m.last_name, m.preferred_name, m.location_id
       from lifelink_nominations n join members m on m.id = n.member_id
      where m.location_id = any($1::text[]) and n.status = any($2::text[])
      order by case when $3 = 'history' then coalesce(n.handed_at, n.decided_at) end desc nulls last,
               case when $3 = 'clips' then n.decided_at else n.created_at end, n.id
      limit $4`, [schools, states, show, LIST_MAX],
  )).rows : [];
  return {
    status: 200,
    body: {
      show, counts: await counts(pool, schools),
      rows: rows.filter(row => categoryOf(row.category)).map(row => ({
        id: row.id, studentId: row.member_id, student: nameOf(row), school: schoolName(row.location_id), category: row.category, reason: row.reason,
        status: row.status, from: row.source === 'desk' ? 'desk' : 'family', by: row.nominated_by || null, sentOn: dayOf(row.created_at),
        decidedBy: row.decided_by || null, decidedOn: dayOf(row.decided_at), declineNote: row.decline_note || null,
        handedBy: row.handed_by || null, handedOn: dayOf(row.handed_at),
      })),
    },
  };
}

async function findStudents(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  const q = oneLine(search.get('q'), 60).toLowerCase();
  const schools = scoped(actor, search);
  if (q.length < 2 || !schools.length) return { status: 200, body: { students: [] } };
  const rows = (await pool.query(
    `select id::text as id, first_name, last_name, preferred_name, location_id from members
      where location_id = any($1::text[]) and status::text in ('active', 'hold')
        and lower(concat_ws(' ', first_name, last_name, preferred_name)) like '%' || $2 || '%'
      order by first_name, last_name, id limit 20`, [schools, q.replace(/[%_\\]/g, ' ')],
  )).rows;
  return { status: 200, body: { students: rows.map(row => ({ id: row.id, name: nameOf(row), school: schoolName(row.location_id) })) } };
}

/** Any staff login at the student's school may write the nomination down. Approving it is another step. */
async function deskEntry(pool: SqlPool, actor: Actor, body: Row): Promise<DispatchResult> {
  const member = await staffStudent(pool, actor, body.memberId);
  if (!['active', 'hold'].includes(String(member.status))) throw new CrmError(409, 'not_training', 'This student is not training now.');
  const ask = asked(body);
  const id = await save(pool, member.id, ask, 'desk', actor.email, nameOf(member));
  await audit(pool, actor, 'lifelink_nominated', member, { nominationId: id, category: ask.category });
  return { status: 200, body: { ok: true, id, sent: false } };
}

/** One nomination with its student, when the student is at one of this login's LVLUP schools. */
async function saved(db: Sql, actor: Actor, id: string): Promise<{ row: Row; member: Row }> {
  const row = (await db.query(`select id::text as id, member_id::text as member_id, category, status from lifelink_nominations where id = $1`, [id])).rows[0];
  if (!row) throw HIDDEN();
  return { row, member: await staffStudent(db, actor, row.member_id) };
}

const STEPS: Record<string, { from: string; to: string; action: string; late: string }> = {
  approve: { from: 'waiting', to: 'approved', action: 'lifelink_approved', late: 'This nomination was already answered.' },
  decline: { from: 'waiting', to: 'declined', action: 'lifelink_declined', late: 'This nomination was already answered.' },
  handed: { from: 'approved', to: 'handed_out', action: 'lifelink_clip_handed_out', late: 'Only an approved nomination has a clip to hand out, and only once.' },
};

async function step(pool: SqlPool, actor: Actor, id: string, what: string, body: Row, now: Date): Promise<DispatchResult> {
  const move = STEPS[what];
  if (!canAward(actor)) throw new CrmError(403, 'forbidden', 'An instructor, a school lead or an owner approves LifeLinks and hands out the clips.');
  const { row, member } = await saved(pool, actor, id);
  const note = what === 'decline' ? oneLine(body.note, NOTE_MAX) : '';
  // Only from the state it has to be in, so two people answering at once cannot both win.
  const done = (await pool.query(
    what === 'handed'
      ? `update lifelink_nominations set status = $2, handed_by = $4, handed_at = $5 where id = $1 and status = $3 returning id`
      : `update lifelink_nominations set status = $2, decided_by = $4, decided_at = $5, decline_note = nullif($6, '') where id = $1 and status = $3 returning id`,
    what === 'handed' ? [id, move.to, move.from, actor.email, now.toISOString()] : [id, move.to, move.from, actor.email, now.toISOString(), note],
  )).rowCount;
  if (!done) throw new CrmError(409, 'wrong_state', move.late);
  await audit(pool, actor, move.action, member, { nominationId: id, category: row.category, ...(note ? { note } : {}) });
  return { status: 200, body: { ok: true, status: move.to, charged: false, sent: false } };
}

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

export async function handleLifeLinks(ctx: { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Row; pool: SqlPool; now?: Date }): Promise<DispatchResult> {
  const { method, parts, search, actor, pool } = ctx;
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  // Before anything else, so that while it is off no other table is read and every address answers the same.
  if (!await featureOn(pool, 'lifelinks')) throw OFF();
  const now = ctx.now || new Date();
  if (parts[1] === 'me') {
    if (actor.role !== 'guardian' && actor.role !== 'member') throw HIDDEN();
    return familyPage(pool, actor, method, parts, body);
  }
  assertStaff(actor);
  const [, , id, action] = parts;
  if (method === 'GET') {
    if (parts.length === 2) return overview(pool, actor, search);
    if (id === 'list' && parts.length === 3) return list(pool, actor, search);
    if (id === 'students' && parts.length === 3) return findStudents(pool, actor, search);
    throw HIDDEN();
  }
  if (method !== 'POST') throw HIDDEN();
  if (parts.length === 2) return deskEntry(pool, actor, body);
  if (isId(id) && parts.length === 4 && Object.hasOwn(STEPS, action)) return step(pool, actor, id, action, body, now);
  throw HIDDEN();
}
