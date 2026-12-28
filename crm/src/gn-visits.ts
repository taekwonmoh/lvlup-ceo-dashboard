/**
 * Children checked in and picked up, for After School, camps, and Parent Night Out.
 *
 *   POST /v1/goninja/visits             Here
 *   POST /v1/goninja/visits/:id/left    Picked up, by whom
 *   POST /v1/goninja/visits/:id/undo    a mistake, the same day only
 *
 * The day is always today, by the server. Parent Night Out can end after midnight, so a child who
 * came last evening can still be picked up, and that can be undone, for LATE_HOURS. Each line says which login pressed it. An undo closes
 * the line and, for a pick up, writes a new one with the same arrival, so both stay.
 * A child who was picked up and comes back the same day gets a second line. The page shows the
 * newest one, with the earlier ones under it, and asks before it starts another.
 * The "may not pick up" list is read while the child is locked. There is no way past a name on it.
 * While anybody is on it, or somebody typed such a name online, everybody who is not a parent on file or
 * on the pickup list needs a photo ID, and staff type the name on it. So does somebody on file as "Dad" or
 * "Mike", because that does not say who it is, and somebody put on file today. For the others only a close
 * name asks for an ID. When the list itself has only a word like "Dad", it can be a parent on file: then
 * nobody leaves with the child before staff looked.
 * What somebody typed on the website about a child we already had opens nothing and bars no parent on
 * file. Somebody it says may NOT pick up, a parent too, is released only after staff wrote what they
 * checked and with whom. That is saved on the line.
 */
import { afterSchoolStudents } from './after-school.ts';
import { GnRefusal, needAfterSchool, needCamps, notFound, refuse, staffNames, type Answer, type Ctx, type Db } from './gn-access.ts';
import { askIdOf, barredFrom, kidOfStudent, loadKid, lockLiveKid, type KidView } from './gn-kids.ts';
import { readChecked, waitingNames, type Checked } from './gn-told.ts';
import { AFTER_SCHOOL_AT, clockWords, closeTo, isFullName, isNoIdName, nameWords, plusDays, sameName, tidy } from './gn-words.ts';
import { isUuid, withTx, type Sql } from './query.ts';

export type Visit = { id: string; arrivedAt: string; arrivedBy: string; leftAt: string | null; pickedUpBy: string | null; how: string | null; releasedBy: string | null; idChecked: string[]; /** The name staff read on a photo ID. */ idName: string | null; /** Typed online that this person may NOT pick up: what staff checked, and with whom. */ checked: Checked | null; /** Here and picked up before this one, the same day. */ earlier: Visit[] };
type VisitRow = Record<string, any>;

const VISIT = `select v.*, v.id::text as id, v.kid_id::text as kid_id, v.on_day::text as on_day from gn_visits v`;
const iso = (value: unknown): string | null => (value == null ? null : new Date(value as string).toISOString());

async function views(db: Db, rows: VisitRow[]): Promise<Visit[]> {
  const name = await staffNames(db, rows.flatMap(row => [row.arrived_by, row.released_by]));
  return rows.map(row => ({
    id: row.id, arrivedAt: iso(row.arrived_at)!, arrivedBy: name(row.arrived_by), leftAt: iso(row.left_at), pickedUpBy: row.picked_up_by ?? null,
    how: row.picked_up_how ?? null, releasedBy: row.released_by ? name(row.released_by) : null, idChecked: row.id_checked ?? [], idName: row.id_name ?? null, checked: row.told_checked ?? null, earlier: [],
  }));
}

/** One child's lines of one day, newest first, as the newest with the others under it. */
const newest = ([last, ...earlier]: Visit[]): Visit => ({ ...last, earlier });
const NEWEST_FIRST = 'order by v.left_at is null desc, v.arrived_at desc, v.id';

/** The lines that count on one day, by child. `sessionId` null is After School. */
export async function loadVisits(db: Db, input: { on: string; sessionId: string | null }): Promise<Map<string, Visit>> {
  const rows = (await db.query(
    `${VISIT} where v.on_day = $1 and v.undone_at is null and v.session_id is not distinct from $2::uuid and v.program = $3 ${NEWEST_FIRST}`, [input.on, input.sessionId, input.sessionId ? 'session' : 'after_school'])).rows;
  const made = await views(db, rows);
  const byKid = new Map<string, Visit[]>();
  rows.forEach((row, i) => byKid.set(String(row.kid_id), [...(byKid.get(String(row.kid_id)) || []), made[i]]));
  return new Map([...byKid].map(([kidId, lines]) => [kidId, newest(lines)]));
}

/** Whether the lines of `on` can still be finished: today, or last evening while somebody who came then is not long here. */
export const canFinish = (visits: Iterable<Visit>, on: string, when: Pick<Ctx, 'today' | 'now'>): boolean =>
  on === when.today || [...visits].some(visit => isOpen({ on_day: on, arrived_at: visit.arrivedAt }, when));

/** What counts now for the same child, day, and program. */
async function current(db: Db, row: VisitRow): Promise<Visit | null> {
  const lines = await views(db, (await db.query(
    `${VISIT} where v.kid_id = $1 and v.on_day = $2 and v.program = $3 and v.session_id is not distinct from $4 and v.undone_at is null ${NEWEST_FIRST}`, [row.kid_id, row.on_day, row.program, row.session_id])).rows);
  return lines.length ? newest(lines) : null;
}
const currentOf = async (db: Db, id: string): Promise<Visit | null> => current(db, (await db.query(`${VISIT} where v.id = $1`, [id])).rows[0]);

const LATE_HOURS = 12;
/** SQL: a child who came yesterday, not long ago, and was not picked up. $today and $now are the parameters. */
export const stillHereSql = (today: string, now: string) => `v.undone_at is null and v.left_at is null and v.on_day = ${today}::date - 1 and v.arrived_at > ${now}::timestamptz - interval '${LATE_HOURS} hours'`;
/** Whether a line can still be finished or undone: today's, and last evening's until some hours after midnight. */
const isOpen = (row: VisitRow, { today, now }: Pick<Ctx, 'today' | 'now'>): boolean =>
  row.on_day === today || (row.on_day === plusDays(today, -1) && +now - +new Date(row.arrived_at) < LATE_HOURS * 3_600_000);

const changed = (row: VisitRow) => new GnRefusal(409, 'changed', 'Somebody else changed this just now. Look again.', async db => ({ visit: await current(db, row) }));

// ---------------------------------------------------------------------------
// Here.
// ---------------------------------------------------------------------------

export async function checkIn(ctx: Ctx): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const program = body.program;
  if (program !== 'after_school' && program !== 'session') throw refuse(400, 'bad_program', 'Choose a child from the list.');
  const memberId = String(body.memberId ?? ''), spotId = String(body.spotId ?? '');
  let sessionId: string | null = null, locationId: string = AFTER_SCHOOL_AT;
  if (program === 'after_school') {
    needAfterSchool(ctx, AFTER_SCHOOL_AT);
    const [student] = isUuid(memberId) ? await afterSchoolStudents(pool, today, memberId) : [];
    if (!student || (student.startsOn && student.startsOn > today)) throw notFound();
  } else {
    const spot = isUuid(spotId) ? (await pool.query(`select p.session_id::text as session_id, s.location_id from gn_spots p join gn_sessions s on s.id = p.session_id where p.id = $1`, [spotId])).rows[0] : null;
    if (!spot) throw notFound();
    needCamps(ctx, String(spot.location_id));
    [sessionId, locationId] = [String(spot.session_id), String(spot.location_id)];
  }
  const made = await withTx(pool, async client => {
    const kidId = sessionId ? await kidOnDate(client, sessionId, spotId, today) : String((await kidOfStudent(client, memberId, AFTER_SCHOOL_AT, actor.email)).id);
    const there = (await client.query(
      `${VISIT} where v.kid_id = $1 and v.on_day = $2 and v.program = $3 and v.session_id is not distinct from $4 and v.undone_at is null ${NEWEST_FIRST} limit 1`, [kidId, today, program, sessionId])).rows[0];
    // Picked up already: only a press on "Came back" starts a second line, and it names the line it saw.
    if (there && !(there.left_at && body.again === there.id)) return { id: String(there.id), kidId, status: 200 };
    const added = (await client.query(
      `insert into gn_visits (kid_id, location_id, on_day, program, session_id, arrived_at, arrived_by) values ($1, $2, $3, $4, $5, clock_timestamp(), $6) returning id::text as id`,
      [kidId, locationId, today, program, sessionId, actor.email])).rows[0];
    return { id: String(added.id), kidId, status: 201 };
  });
  return { status: made.status, body: { visit: await currentOf(pool, made.id), kidId: made.kidId } };
}

/** The child of a spot, with the date and the spot held so neither is taken away while this is saved. */
async function kidOnDate(client: Sql, sessionId: string, spotId: string, today: string): Promise<string> {
  const session = (await client.query(`select status, exists (select 1 from gn_session_days d where d.session_id = s.id and d.on_day = $2) as today from gn_sessions s where s.id = $1 for share of s`, [sessionId, today])).rows[0];
  if (session.status === 'canceled') throw refuse(409, 'canceled', 'This date was canceled.');
  if (!session.today) throw refuse(409, 'not_today', 'This camp is not today.');
  const kidId = String((await lockLiveKid(client, String((await client.query(`select kid_id::text as id from gn_spots where id = $1`, [spotId])).rows[0].id)))!.id);
  const spot = (await client.query(`select status from gn_spots where id = $1 for share`, [spotId])).rows[0];
  if (spot.status !== 'on') throw refuse(409, 'changed', 'This child was taken off the list just now. Look again.');
  return kidId;
}

// ---------------------------------------------------------------------------
// Picked up, and undo.
// ---------------------------------------------------------------------------

/** A line of this login's locations. */
async function myVisit(ctx: Ctx, id: string): Promise<VisitRow> {
  const row = isUuid(id) ? (await ctx.pool.query(`${VISIT} where v.id = $1`, [id])).rows[0] : null;
  if (!row) throw notFound();
  if (row.program === 'after_school') needAfterSchool(ctx, String(row.location_id));
  else needCamps(ctx, String(row.location_id));
  return row;
}

/** Child first, then the line, as everywhere. */
async function lockVisit(client: Sql, visit: VisitRow): Promise<VisitRow> {
  await lockLiveKid(client, visit.kid_id);
  await client.query(`select id from gn_visits where id = $1 for update`, [visit.id]);
  return (await client.query(`${VISIT} where v.id = $1`, [visit.id])).rows[0];
}

type Release = { name: string; how: 'parent' | 'pickup' | 'parent_said_yes'; idChecked: string[]; idName: string | null; checked: Checked | null };
type AtTheDoor = { name?: unknown; idName?: unknown; parentSaidYes?: unknown; isNot?: unknown; /** What staff checked, and with whom, about a name that somebody typed online. */ checked?: unknown };

/**
 * How this person may take the child, or the refusal in words. `idName` is the name staff read on a
 * photo ID. `isNot` is the names on the "may not" list that staff compared with an ID. Neither opens
 * anything for a name that is the same as one on that list. `since` is the day the child came.
 */
export function whoIsHere(kid: KidView, { name: typed, idName: read, parentSaidYes, isNot, checked: said }: AtTheDoor, since: string): Release {
  const name = tidy(typed), idName = tidy(read) || null, first = kid.first;
  if ([name, idName ?? ''].some(one => one.length > 80 || /[<>@]|\d{4}/.test(one))) throw refuse(400, 'bad_name', 'Type the first and last name of the person who is here.');
  const looked = Array.isArray(isNot) ? isNot.map(tidy) : [];
  const listed = barredFrom(kid).map(person => ({ name: person.name, near: closeTo(name, person.name) ?? (isFullName(person.name, kid.first, kid.last) ? null : 'unknown' as const) }));
  const same = listed.find(person => person.near === 'same' || closeTo(idName, person.name) === 'same');
  if (same) throw refuse(409, 'may_not_pick_up', `${same.name} may NOT pick up ${first}. Do not let ${first} leave. Call the parent.`);
  if (idName && !sameName(name, idName)) throw refuse(400, 'bad_name', 'Type the name that is on the photo ID.');
  const near = listed.filter(person => person.near), open = near.filter(person => !looked.includes(tidy(person.name)));
  if (open.length) {
    const names = [...new Set(open.map(person => person.name))], who = names.join(' and ');
    const isClose = open.some(person => person.near === 'close'), lastOf = (one: string) => nameWords(one).pop(), oneLast = names.every(one => lastOf(one) === lastOf(name));
    if (!isClose && open.some(person => person.near === 'unknown')) {
      throw new GnRefusal(409, 'check_id', `“${who}” may NOT pick up ${first}, and nobody wrote the full name. Look at a photo ID and call the parent. Is ${name} somebody else?`, async () => ({ near: names }));
    }
    throw new GnRefusal(409, isClose ? 'may_not_pick_up' : 'check_id', isClose
      ? `“${name}” is close to ${who}, who may NOT pick up ${first}. Do not let ${first} leave. Call the parent. If a photo ID shows it is somebody else, say so below.`
      : `${who} may NOT pick up ${first} and has ${oneLast ? 'the same last name' : 'a name that is partly the same'}. Look at a photo ID. Is ${name} somebody else?`, async () => ({ near: names }));
  }
  const idChecked = [...new Set(near.map(person => person.name))];
  const told = kid.told, paid = told.find(one => one.payer && sameName(one.payer.name, name));
  // Before anything that opens: a parent on file, the pickup list, and the yes of a parent do not answer this.
  const waits = waitingNames(kid).filter(person => ['same', 'close'].includes(closeTo(name, person.name) ?? '') || closeTo(idName, person.name) === 'same');
  const checked = waits.length ? readChecked(said, waits.map(person => person.name)) : null;
  if (waits.length && !checked) {
    const names = [...new Set(waits.map(person => person.name))].join(' and '), notes = [...new Set(waits.map(person => person.note).filter(Boolean))].map(note => `“${note}”`).join(', ');
    throw new GnRefusal(409, 'told_may_not', `Somebody typed online that ${names} may NOT pick up ${first}.${notes ? ` They wrote: ${notes}.` : ''} Ask a manager first.`, async () => ({ told: waits }));
  }
  const by = { name, idChecked, idName, checked }, guarded = listed.length > 0 || waitingNames(kid).length > 0;
  // A line of the website with the name of another child: its "parent" is only who typed it.
  const onlyPaid = paid?.own === true;
  const onFile = ([['parent', onlyPaid ? [] : kid.parents], ['pickup', kid.pickup]] as const).flatMap(([how, people]) => people.filter(person => sameName(person.name, name)).map(person => ({ how, askId: guarded ? askIdOf(kid, person, since) : null })));
  // "Dad" approves nobody while somebody is barred: that can be the very person.
  const known = onFile.find(person => !person.askId) ?? (idName ? onFile.find(person => person.askId !== 'no_name') : undefined);
  if (known) return { ...by, how: known.how };
  if (guarded && idName && (nameWords(idName).length < 2 || isNoIdName(idName))) throw refuse(400, 'bad_name', 'Type the first and last name that is on the photo ID.');
  if (nameWords(name).length < 2 && !onFile.length) throw refuse(400, 'bad_name', 'Type the first and last name of the person who is here.');
  // Somebody who only typed on the website: the parent on file says yes first, and then the photo ID is looked at.
  if (parentSaidYes !== true) {
    if (onlyPaid) throw refuse(409, 'not_on_list', `${name} paid for ${first} on the website. Another child with this name is on file, and nobody said yet whether it is the same child. Call the parent of that child first.`);
    if (paid || told.some(one => one.pickup.some(person => sameName(person.name, name)))) throw refuse(409, 'not_on_list', `${name} ${paid ? 'paid' : 'was added'} on the website, and nobody confirmed that this person can pick up ${first}. Call the parent on file first.`);
  }
  // No comparing of names finds every way to write one, so a yes from the parent is not enough here.
  if (guarded && !idName) {
    const noName = onFile.some(person => person.askId === 'no_name'), isNew = !noName && onFile.some(person => person.askId === 'new');
    throw new GnRefusal(409, 'check_id', `${listed.length ? 'Somebody' : 'Somebody typed online that a person'} may NOT pick up ${first}${noName ? `, and “${name}” does not say who this is` : isNew ? `, and ${name} was put on file today` : ''}. Look at this person’s photo ID first.`, async () => ({ needId: true, ...(noName ? { noName: true } : {}) }));
  }
  if (parentSaidYes === true) return { ...by, how: 'parent_said_yes' };
  throw refuse(409, 'not_on_list', `${name} is not on ${first}’s pickup list. Call the parent first.`);
}

export async function pickedUp(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today, now } = ctx;
  const visit = await myVisit(ctx, id);
  await withTx(pool, async client => {
    const row = await lockVisit(client, visit);
    const kid = await loadKid(client, actor, today, row.kid_id);
    if (row.undone_at) throw changed(row);
    if (row.left_at) {
      const [was] = await views(client, [row]);
      throw new GnRefusal(409, 'already_picked_up', `${kid.first} was already picked up at ${clockWords(new Date(was.leftAt!), now)} by ${was.pickedUpBy}. ${was.releasedBy} saved it.`, async () => ({ visit: was }));
    }
    if (!isOpen(row, ctx)) throw refuse(409, 'day_over', 'This was another day. It cannot be changed here.');
    const { name, how, idChecked, idName, checked } = whoIsHere(kid, body, row.on_day);
    await client.query(`update gn_visits set left_at = clock_timestamp(), picked_up_by = $2, picked_up_how = $3, released_by = $4, id_checked = $5, id_name = $6, told_checked = $7::jsonb where id = $1`, [id, name, how, actor.email, idChecked.length ? idChecked : null, idName, checked ? JSON.stringify(checked) : null]);
  });
  return { status: 200, body: { visit: await currentOf(pool, id) } };
}

/** Whether the child of a camp or a night is still on its list. Taking a child off holds the child too, so this stays true until the save is done. */
const onList = async (client: Sql, row: VisitRow): Promise<boolean> =>
  !!(await client.query(`select 1 from gn_spots where session_id = $1 and kid_id = $2 and status = 'on'`, [row.session_id, row.kid_id])).rowCount;

/** A child who was taken off the list cannot be made "here" again: no list would show it, and nobody could press Picked up. */
export async function undoVisit(ctx: Ctx, id: string): Promise<Answer> {
  const { pool, actor, body, today } = ctx;
  const what = body.what;
  if (what !== 'left' && what !== 'here') throw refuse(400, 'bad_undo', 'Choose what to undo.');
  const visit = await myVisit(ctx, id);
  await withTx(pool, async client => {
    // The date before the child, as in Check in and Take off. The new line below holds the date too.
    if (visit.session_id) await client.query(`select id from gn_sessions where id = $1 for share`, [visit.session_id]);
    const row = await lockVisit(client, visit);
    if (row.undone_at) throw changed(row);
    if (!isOpen(row, ctx)) throw refuse(409, 'day_over', 'This was another day. It cannot be undone here.');
    if (what === 'left' && !row.left_at) throw changed(row);
    if (what === 'here' && row.left_at) throw refuse(409, 'undo_left_first', `${(await loadKid(client, actor, today, row.kid_id)).first} was picked up. Undo that first.`);
    if (what === 'left' && (await current(client, row))?.id !== row.id) throw refuse(409, 'came_back', `${(await loadKid(client, actor, today, row.kid_id)).first} came back after this and was checked in again. Undo that first.`);
    if (what === 'left' && row.session_id && !(await onList(client, row))) {
      const { first } = await loadKid(client, actor, today, row.kid_id);
      throw refuse(409, 'off_list', `${first} was taken off the list. ${row.on_day === today ? `Add ${first} to the list again first, then press Undo.` : 'This cannot be undone now.'}`);
    }
    await client.query(`update gn_visits set undone_at = clock_timestamp(), undone_by = $2, undone_what = $3 where id = $1`, [id, actor.email, what]);
    if (what === 'here') return;
    await client.query(
      `insert into gn_visits (kid_id, location_id, on_day, program, session_id, arrived_at, arrived_by, copied_from)
       select kid_id, location_id, on_day, program, session_id, arrived_at, arrived_by, id from gn_visits where id = $1`, [id]);
  });
  return { status: 200, body: { visit: await current(pool, visit) } };
}

