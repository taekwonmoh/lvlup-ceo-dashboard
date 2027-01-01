/**
 * LVLUP achievements: what families and staff can open, and how a student's badges are kept.
 *
 *   GET  /v1/me/achievements                 the family's own students: badges earned, and what is next.
 *   POST /v1/me/achievements/seen            the family has seen its new badges.
 *   GET  /v1/achievements                    the badge list, each badge's reward, and what this login may do.
 *   GET  /v1/achievements/students?q=        find a student by name, in this login's LVLUP schools.
 *   GET  /v1/achievements/member/:id         one student's badges.
 *   POST /v1/achievements/award              { memberId, badgeKey, note } an instructor gives a character badge.
 *   POST /v1/achievements/:id/remove         { reason } takes a character badge back.
 *   GET  /v1/achievements/rewards?show=owed|given&locationId=    rewards to hand out, or handed out.
 *   POST /v1/achievements/:id/reward         { state: 'given' | 'skipped' | 'owed' }
 *   POST /v1/achievements/settings           { badgeKey, reward, on, fromDay } owners only.
 *
 * All of it is behind the switch `achievements`. While it is off every address answers 404
 * `achievements_off`, the timer does nothing, and no table is read or written.
 *
 * Counting a student's whole history is not done on every page. The numbers are kept in
 * member_achievement_stats. A page counts again only for a student whose numbers are older than
 * FRESH_MINUTES, and the 5-minute timer counts a few students each time so that everybody is
 * counted about once a day even when nobody opens a page (the reward list needs that).
 *
 * LVLUP only: a student at a Go Ninja location has no badges, and only classes and events at the four
 * LVLUP schools count. A family sees only its own students. There is no list across families for
 * families, nothing is sent to anybody, and a reward is words for the desk: never a discount or a charge.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { BADGES, GROUPS, badgeOf, decide, isAwarded, nextUp, type Facts, type Stats } from './achievement-badges.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { familyReach } from './family-reach.ts';
import { featureOn } from './feature-flags.ts';
import { schoolName } from './payment-followup.ts';
import type { Sql, SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';

type DispatchResult = { status: number; body: unknown };
type Row = Record<string, any>;

export const LVLUP_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
/** A page counts a student again when the numbers on file are older than this. */
export const FRESH_MINUTES = 30;
/** The timer counts a student again after this long. */
export const TIMER_HOURS = 20;
/** Students the timer counts each time it runs (every 5 minutes: about 2,300 a day). */
export const TIMER_BATCH = 8;
/** A family page counts at most this many students in one request. */
const PAGE_BATCH = 6;
const BELT_PROGRAMS = ['songahm', 'tiger', 'mini_tiger', 'mpk'];

const OFF = () => new CrmError(404, 'achievements_off', 'Badges are not turned on.');
const HIDDEN = () => new CrmError(404, 'not_found', 'Not found.');
const isId = (value: unknown) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value || ''));
const text = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export const isAchievementPath = (parts: string[]) =>
  parts[0] === 'v1' && (parts[1] === 'achievements' || (parts[1] === 'me' && parts[2] === 'achievements'));

// ---------------------------------------------------------------------------
// Counting one student
// ---------------------------------------------------------------------------

/**
 * The day of each new belt: one for each belt colour, on the first day that colour is on file. The rows of
 * one colour (a stripe step, Recommended and Decided, a Tigers animal, black belt degrees) are one belt, and
 * so is the same colour in two programs. The colour a program starts with is not a new belt. A row with no
 * colour on file, or in a program whose first colour is not on file, is left out: never more than is sure.
 */
export function newBeltDays(rows: { colour?: unknown; first_colour?: unknown; day?: unknown }[]): string[] {
  const first = new Map<string, string>();
  for (const row of rows || []) {
    const colour = String(row.colour || '');
    const start = String(row.first_colour || '');
    const on = String(row.day || '');
    if (!colour || !start || colour === start || !on) continue;
    if (!first.has(colour) || on < first.get(colour)!) first.set(colour, on);
  }
  return [...first.values()].sort();
}

/** Everything on file for one student, in five reads. Each one uses an index on the student. */
export async function factsOf(db: Sql, member: { id: string; familyId: string | null; startedOn: string | null }, today: string): Promise<Facts> {
  const classes = (await db.query(
    `select a.attended_on::text as day, a.session_id::text as session_id
       from attendance a
      where a.member_id = $1 and a.status in ('present', 'late') and a.location_id = any($2::text[])
     union all
     select c.checkin_on::text, c.class_session_id::text
       from checkins c
      where c.member_id = $1 and c.location_id = any($2::text[])
     union all
     select ((s.starts_at at time zone 'America/Chicago')::date)::text, b.session_id::text
       from bookings b join class_sessions s on s.id = b.session_id
      where b.member_id = $1 and b.status in ('booked', 'checked_in') and s.status = 'scheduled' and s.starts_at <= now()
        and coalesce(b.counts_toward_rank, true) = true and b.auto_checkin_note is null and s.location_id = any($2::text[])
     union all
     select ic.checkin_on::text, null::text
       from imported_checkins ic
      where ic.member_id = $1 and ic.location_id = any($2::text[])`,
    [member.id, LVLUP_SCHOOLS],
  )).rows;
  // Every rank row on file, with its belt colour and the colour its program starts with. A stripe is not a belt.
  const belts = (await db.query(
    `select r.canonical_id, lower(btrim(r.belt_color)) as colour, min(x.day)::text as day,
            (select lower(btrim(f.belt_color)) from ranks f where f.program_code = r.program_code order by f.sort_order, f.id limit 1) as first_colour
       from (select e.rank_id, e.awarded_on as day from member_rank_events e where e.member_id = $1 and e.stripe_name is null
             union all
             select h.rank_id, h.awarded_on from imported_rank_history h where h.member_id = $1 and h.rank_id is not null) x
       join ranks r on r.id = x.rank_id
      where r.program_code = any($2::text[]) and x.day is not null
      group by r.id, r.program_code, r.canonical_id, r.belt_color`,
    [member.id, BELT_PROGRAMS],
  )).rows;
  // A sign-up that was not cancelled, for an event that is over. Belt tests are not events here.
  const events = (await db.query(
    `select distinct on (e.id) e.id, e.starts_on::text as day,
            case when e.tournament is true or e.event_type = 'tournament' then 'tournament'
                 when e.event_type in ('camp', 'summer_camp') then 'camp' else 'event' end as kind
       from event_registrations r join events e on e.id = r.event_id
      where r.member_id = $1 and r.status = 'registered' and e.cancelled_at is null
        and coalesce(e.ends_on, e.starts_on) < $2::date and e.location_id = any($3::text[])
        and e.event_type <> 'belt_test' and coalesce(e.rank_advancement, false) = false`,
    [member.id, today, LVLUP_SCHOOLS],
  )).rows;
  const referrals = member.familyId ? (await db.query(
    `select coalesce(earned_at::date, first_paid_on, created_at::date)::text as day
       from family_referral_awards where referrer_family_id = $1 and status in ('earned', 'placed', 'used')`,
    [member.familyId],
  )).rows : [];
  const black = belts.filter(row => /\.bb\d+$/.test(String(row.canonical_id || ''))).map(row => String(row.day)).sort()[0] || null;
  return {
    classes: classes.map(row => ({ on: row.day, sessionId: row.session_id })),
    promotions: newBeltDays(belts),
    blackBeltOn: black,
    tournaments: events.filter(row => row.kind === 'tournament').map(row => row.day),
    events: events.filter(row => row.kind === 'event').map(row => row.day),
    camps: events.filter(row => row.kind === 'camp').map(row => row.day),
    referrals: referrals.map(row => row.day),
    startedOn: member.startedOn,
  };
}

/**
 * Count one student again and save any badge that is new. A badge that was earned stays earned:
 * nothing here takes one away. Does nothing for a student who is not at a LVLUP school.
 */
export async function countStudent(db: Sql, memberId: string, now = new Date()): Promise<{ counted: boolean; added: number }> {
  const member = (await db.query(
    `select id::text as id, family_id::text as family_id, location_id, started_on::text as started_on from members where id = $1`, [memberId],
  )).rows[0];
  if (!member || !LVLUP_SCHOOLS.includes(String(member.location_id))) return { counted: false, added: 0 };
  const today = chicagoToday(now);
  const { stats, earned } = decide(await factsOf(db, { id: member.id, familyId: member.family_id, startedOn: asDay(member.started_on) }, today), today);
  let added = 0;
  if (earned.length) {
    added = (await db.query(
      `insert into member_achievements (member_id, badge_key, earned_on, source)
       select $1, x.key, x.day::date, 'computed' from unnest($2::text[], $3::text[]) as x(key, day)
       on conflict (member_id, badge_key) where removed_at is null do nothing`,
      [member.id, earned.map(one => one.key), earned.map(one => one.earnedOn)],
    )).rowCount || 0;
  }
  await db.query(
    `insert into member_achievement_stats (member_id, stats, computed_at) values ($1, $2::jsonb, $3)
     on conflict (member_id) do update set stats = excluded.stats, computed_at = excluded.computed_at`,
    [member.id, JSON.stringify(stats), now.toISOString()],
  );
  return { counted: true, added };
}

/** Count these students again if what is on file is older than FRESH_MINUTES. At most `limit` of them. */
async function freshen(pool: Sql, memberIds: string[], now: Date, limit = PAGE_BATCH): Promise<void> {
  if (!memberIds.length) return;
  const stale = (await pool.query(
    `select m.id::text as id from members m left join member_achievement_stats s on s.member_id = m.id
      where m.id = any($1::uuid[]) and (s.member_id is null or s.computed_at < $2::timestamptz - make_interval(mins => $3))
      order by s.computed_at nulls first limit $4`,
    [memberIds, now.toISOString(), FRESH_MINUTES, limit],
  )).rows;
  for (const row of stale) {
    // A student who cannot be counted now keeps the badges on file. The page still opens.
    try { await countStudent(pool, String(row.id), now); } catch { /* next time */ }
  }
}

/**
 * The 5-minute timer. Off: one read of the switch and nothing else. On: the few students whose numbers
 * are oldest. It writes only the two achievement tables, sends nothing, and touches no bill.
 */
export async function runAchievements(pool: Sql, deps: { now?: Date; limit?: number } = {}): Promise<{ off?: true; counted: number; added: number; failed: number }> {
  if (!await featureOn(pool, 'achievements')) return { off: true, counted: 0, added: 0, failed: 0 };
  const now = deps.now || new Date();
  const due = (await pool.query(
    `select m.id::text as id from members m left join member_achievement_stats s on s.member_id = m.id
      where m.location_id = any($1::text[]) and m.status::text in ('active', 'hold')
        and (s.member_id is null or s.computed_at < $2::timestamptz - make_interval(hours => $3))
      order by s.computed_at nulls first, m.id limit $4`,
    [LVLUP_SCHOOLS, now.toISOString(), TIMER_HOURS, Math.max(1, Math.min(50, deps.limit || TIMER_BATCH))],
  )).rows;
  const out = { counted: 0, added: 0, failed: 0 };
  for (const row of due) {
    try {
      const one = await countStudent(pool, String(row.id), now);
      out.counted += 1;
      out.added += one.added;
    } catch {
      out.failed += 1;
      // Marked as looked at, so one student that cannot be counted does not hold up the others every 5 minutes.
      await pool.query(
        `insert into member_achievement_stats (member_id, stats, computed_at) values ($1, '{}'::jsonb, $2)
         on conflict (member_id) do update set computed_at = excluded.computed_at`, [row.id, now.toISOString()],
      ).catch(() => {});
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type Reward = { reward: string; on: boolean; fromDay: string | null };

async function rewardsOf(db: Sql): Promise<Map<string, Reward>> {
  const rows = (await db.query(`select badge_key, reward, is_on, from_day::text as from_day from achievement_rewards`)).rows;
  return new Map(rows.map(row => [String(row.badge_key), { reward: String(row.reward || ''), on: row.is_on === true, fromDay: asDay(row.from_day) }]));
}
/** The reward that goes with a badge earned on this day, or null. */
const rewardFor = (reward: Reward | undefined, earnedOn: string | null): string | null =>
  reward && reward.on && reward.reward && (!earnedOn || !reward.fromDay || earnedOn >= reward.fromDay) ? reward.reward : null;

const badgeList = () => BADGES.map(badge => ({ key: badge.key, group: badge.group, name: badge.name, how: badge.how, need: badge.need || null, given: isAwarded(badge) }));

/** The badges and numbers of these students, as they are on file. */
async function cards(db: Sql, memberIds: string[], rewards: Map<string, Reward>, forStaff: boolean) {
  const out = new Map<string, { earned: Row[]; next: Row[]; numbers: Row | null }>();
  if (!memberIds.length) return out;
  const have = (await db.query(
    `select id::text as id, member_id::text as member_id, badge_key, earned_on::text as earned_on, source, note, awarded_by, seen_at, reward_state
       from member_achievements where member_id = any($1::uuid[]) and removed_at is null order by earned_on desc, created_at desc`, [memberIds],
  )).rows;
  const stats = new Map((await db.query(`select member_id::text as id, stats from member_achievement_stats where member_id = any($1::uuid[])`, [memberIds])).rows.map(row => [String(row.id), row.stats as Partial<Stats>]));
  for (const id of memberIds) {
    const mine = have.filter(row => row.member_id === id && badgeOf(row.badge_key));
    const numbers = stats.get(id) || null;
    out.set(id, {
      earned: mine.map(row => {
        const reward = row.reward_state === 'skipped' ? null : rewardFor(rewards.get(row.badge_key), row.earned_on);
        return {
          id: row.id, key: row.badge_key, earnedOn: row.earned_on, fresh: row.seen_at == null, note: row.note || null, given: row.source === 'awarded',
          ...(forStaff && row.source === 'awarded' ? { by: row.awarded_by || null } : {}),
          reward: reward || row.reward_state === 'given' ? { words: reward || '', handedOut: row.reward_state === 'given' } : null,
        };
      }),
      next: nextUp(numbers, new Set(mine.map(row => String(row.badge_key)))).map(one => ({ ...one, reward: rewardFor(rewards.get(one.key), null) })),
      numbers: numbers ? { classes: numbers.classes || 0, streak: numbers.streak || 0, bestStreak: numbers.bestStreak || 0, years: numbers.years || 0 } : null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The family's page
// ---------------------------------------------------------------------------

/** The LVLUP students this sign-in may see: a parent's children, or only the student who signed in. */
async function ownStudents(pool: SqlPool, actor: Actor): Promise<Row[]> {
  if (actor.role !== 'guardian' && actor.role !== 'member') throw HIDDEN();
  const out: Row[] = [];
  const schools = LVLUP_SCHOOLS.filter(id => !actor.viewAs?.locationIds || actor.viewAs.locationIds.includes(id));
  for (const familyId of actor.familyIds || []) {
    if (!isId(familyId)) continue;
    const reach = await familyReach(pool, actor, familyId);
    const rows = (await pool.query(
      `select id::text as id, coalesce(nullif(btrim(preferred_name), ''), first_name) as first_name, location_id
         from members where family_id = $1 and status::text in ('active', 'hold') and location_id = any($2::text[])
        order by birth_date nulls last, first_name, id`, [familyId, schools],
    )).rows;
    out.push(...rows.filter(row => reach.as !== 'student' || reach.memberIds.includes(String(row.id))));
  }
  return out;
}

async function familyPage(pool: SqlPool, actor: Actor, method: string, parts: string[], now: Date): Promise<DispatchResult> {
  const students = await ownStudents(pool, actor);
  const ids = students.map(row => String(row.id));
  if (parts[3] === 'seen' && parts.length === 4 && method === 'POST') {
    if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
    if (ids.length) await pool.query(`update member_achievements set seen_at = $2 where member_id = any($1::uuid[]) and seen_at is null`, [ids, now.toISOString()]);
    return { status: 200, body: { ok: true } };
  }
  if (method !== 'GET' || parts.length !== 3) throw HIDDEN();
  await freshen(pool, ids, now);
  const all = await cards(pool, ids, await rewardsOf(pool), false);
  return {
    status: 200,
    body: {
      on: true, groups: GROUPS, badges: badgeList(), canMarkSeen: !actor.viewAs,
      students: students.map(row => ({ id: row.id, firstName: row.first_name, ...all.get(String(row.id))! })),
    },
  };
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

const mySchools = (actor: Actor) => LVLUP_SCHOOLS.filter(id => canSeeLocation(actor, id));
/** Instructors, school leads and owners give character badges. A login nobody gave a role does not. */
export const canAward = (actor: Actor) => !actor.roleAssumed && ['owner', 'school_lead', 'coach'].includes(platformRoleOf(actor));

async function staffStudent(db: Sql, actor: Actor, memberId: unknown): Promise<Row> {
  if (!isId(memberId)) throw new CrmError(400, 'bad_student', 'Pick a student.');
  const row = (await db.query(`select id::text as id, first_name, last_name, preferred_name, location_id, status::text as status from members where id = $1`, [memberId])).rows[0];
  // A student at another school answers the same as one who is not there.
  if (!row || !mySchools(actor).includes(String(row.location_id))) throw new CrmError(404, 'no_student', 'No LVLUP student with that id at your schools.');
  return row;
}
const nameOf = (row: Row) => [row.preferred_name || row.first_name, row.last_name].filter(Boolean).join(' ').trim();
const audit = (db: Sql, actor: Actor, action: string, member: Row, detail: Record<string, unknown>) => db.query(
  `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'member', $3, $4, $5::jsonb)`,
  [actor.email, action, member.id, member.location_id, JSON.stringify(detail)],
);

async function overview(pool: SqlPool, actor: Actor): Promise<DispatchResult> {
  const rewards = await rewardsOf(pool);
  return {
    status: 200,
    body: {
      on: true, groups: GROUPS, canAward: canAward(actor), canSetRewards: isOwnerActor(actor),
      schools: mySchools(actor).map(id => ({ id, name: schoolName(id) })),
      badges: badgeList().map(badge => ({ ...badge, reward: rewards.get(badge.key) || { reward: '', on: false, fromDay: null } })),
    },
  };
}

async function findStudents(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  const q = text(search.get('q'), 60).toLowerCase();
  const asked = String(search.get('locationId') || '');
  const schools = mySchools(actor).filter(id => !asked || asked === 'all' || id === asked);
  if (q.length < 2 || !schools.length) return { status: 200, body: { students: [] } };
  const rows = (await pool.query(
    `select id::text as id, first_name, last_name, preferred_name, location_id from members
      where location_id = any($1::text[]) and status::text in ('active', 'hold')
        and lower(concat_ws(' ', first_name, last_name, preferred_name)) like '%' || $2 || '%'
      order by first_name, last_name, id limit 20`, [schools, q.replace(/[%_\\]/g, ' ')],
  )).rows;
  return { status: 200, body: { students: rows.map(row => ({ id: row.id, name: nameOf(row), school: schoolName(row.location_id) })) } };
}

async function oneStudent(pool: SqlPool, actor: Actor, memberId: string, now: Date): Promise<DispatchResult> {
  const member = await staffStudent(pool, actor, memberId);
  await freshen(pool, [member.id], now, 1);
  const card = (await cards(pool, [member.id], await rewardsOf(pool), true)).get(member.id)!;
  return { status: 200, body: { student: { id: member.id, name: nameOf(member), school: schoolName(member.location_id), status: member.status, ...card }, canAward: canAward(actor) } };
}

async function award(pool: SqlPool, actor: Actor, body: Row, now: Date): Promise<DispatchResult> {
  if (!canAward(actor)) throw new CrmError(403, 'forbidden', 'An instructor, a school lead or an owner gives character badges.');
  const badge = badgeOf(body.badgeKey);
  if (!badge || !isAwarded(badge)) throw new CrmError(400, 'bad_badge', 'Pick Respect, Leadership, Perseverance or Helping Hand. The other badges are earned by themselves.');
  const member = await staffStudent(pool, actor, body.memberId);
  if (!['active', 'hold'].includes(String(member.status))) throw new CrmError(409, 'not_training', 'This student is not training now.');
  const note = text(body.note, 300);
  const saved = (await pool.query(
    `insert into member_achievements (member_id, badge_key, earned_on, source, note, awarded_by)
     values ($1, $2, $3::date, 'awarded', nullif($4, ''), $5)
     on conflict (member_id, badge_key) where removed_at is null do nothing returning id::text as id`,
    [member.id, badge.key, chicagoToday(now), note, actor.email],
  )).rows[0];
  if (!saved) throw new CrmError(409, 'has_badge', `${nameOf(member)} already has ${badge.name}.`);
  await audit(pool, actor, 'achievement_awarded', member, { badge: badge.key, achievementId: saved.id, note: note || null });
  return { status: 200, body: { ok: true, id: saved.id, sent: false } };
}

/** One saved badge, with its student, when the student is at one of this login's schools. */
async function savedBadge(db: Sql, actor: Actor, id: string): Promise<{ row: Row; member: Row }> {
  const row = (await db.query(`select id::text as id, member_id::text as member_id, badge_key, earned_on::text as earned_on, source, removed_at, reward_state from member_achievements where id = $1`, [id])).rows[0];
  if (!row) throw HIDDEN();
  return { row, member: await staffStudent(db, actor, row.member_id) };
}

async function remove(pool: SqlPool, actor: Actor, id: string, body: Row, now: Date): Promise<DispatchResult> {
  if (!canAward(actor)) throw new CrmError(403, 'forbidden', 'An instructor, a school lead or an owner takes a character badge back.');
  const { row, member } = await savedBadge(pool, actor, id);
  if (row.source !== 'awarded') throw new CrmError(409, 'earned_badge', 'This badge was earned from classes, belts or events on file. It cannot be taken back here.');
  const reason = text(body.reason, 300);
  if (reason.length < 3) throw new CrmError(400, 'reason_needed', 'Say why in a few words. It is kept with the record.');
  const done = (await pool.query(
    `update member_achievements set removed_at = $2, removed_by = $3, remove_reason = $4 where id = $1 and removed_at is null returning id`,
    [id, now.toISOString(), actor.email, reason],
  )).rowCount;
  if (done) await audit(pool, actor, 'achievement_removed', member, { badge: row.badge_key, achievementId: id, reason });
  return { status: 200, body: { ok: true, removed: !!done } };
}

async function rewardList(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  const given = search.get('show') === 'given';
  const asked = String(search.get('locationId') || '');
  const schools = mySchools(actor).filter(id => !asked || asked === 'all' || id === asked);
  const rows = schools.length ? (await pool.query(
    `select a.id::text as id, a.badge_key, a.earned_on::text as earned_on, a.reward_text, a.reward_by, a.reward_at,
            m.id::text as member_id, m.first_name, m.last_name, m.preferred_name, m.location_id, r.reward
       from member_achievements a
       join members m on m.id = a.member_id
       left join achievement_rewards r on r.badge_key = a.badge_key
      where a.removed_at is null and m.location_id = any($1::text[])
        and case when $2::boolean then a.reward_state = 'given'
                 else a.reward_state is null and r.is_on and btrim(r.reward) <> '' and (r.from_day is null or a.earned_on >= r.from_day)
                      and m.status::text in ('active', 'hold') end
      order by case when $2::boolean then a.reward_at end desc nulls last, a.earned_on, m.first_name, a.id
      limit 300`, [schools, given],
  )).rows : [];
  return {
    status: 200,
    body: {
      show: given ? 'given' : 'owed',
      rows: rows.filter(row => badgeOf(row.badge_key)).map(row => ({
        id: row.id, studentId: row.member_id, student: nameOf(row), school: schoolName(row.location_id),
        badgeKey: row.badge_key, badge: badgeOf(row.badge_key)!.name, earnedOn: row.earned_on,
        reward: given ? row.reward_text || row.reward || '' : row.reward,
        ...(given ? { by: row.reward_by || null, on: row.reward_at ? chicagoToday(new Date(row.reward_at)) : null } : {}),
      })),
    },
  };
}

async function setReward(pool: SqlPool, actor: Actor, id: string, body: Row, now: Date): Promise<DispatchResult> {
  const state = String(body.state || '');
  if (!['given', 'skipped', 'owed'].includes(state)) throw new CrmError(400, 'bad_state', 'Choose given, not needed, or put it back on the list.');
  const { row, member } = await savedBadge(pool, actor, id);
  if (row.removed_at) throw new CrmError(409, 'removed', 'This badge was taken back.');
  const reward = rewardFor((await rewardsOf(pool)).get(row.badge_key), row.earned_on);
  if (state === 'given' && !reward) throw new CrmError(409, 'no_reward', 'This badge has no reward now. Nothing was saved.');
  await pool.query(
    `update member_achievements set reward_state = $2, reward_text = $3, reward_by = $4, reward_at = $5 where id = $1`,
    state === 'owed' ? [id, null, null, null, null] : [id, state, state === 'given' ? reward : null, actor.email, now.toISOString()],
  );
  await audit(pool, actor, 'achievement_reward_' + state, member, { badge: row.badge_key, achievementId: id, reward: reward || null });
  return { status: 200, body: { ok: true, state, charged: false, sent: false } };
}

async function saveSetting(pool: SqlPool, actor: Actor, body: Row): Promise<DispatchResult> {
  if (!isOwnerActor(actor)) throw new CrmError(403, 'forbidden', 'Only an owner sets what a badge comes with.');
  const badge = badgeOf(body.badgeKey);
  if (!badge) throw new CrmError(400, 'bad_badge', 'No such badge.');
  const reward = text(body.reward, 200);
  const on = body.on === true;
  if (on && !reward) throw new CrmError(400, 'reward_needed', 'Write what the student gets before turning it on.');
  const fromDay = body.fromDay == null || body.fromDay === '' ? null : asDay(body.fromDay);
  if (body.fromDay && !fromDay) throw new CrmError(400, 'bad_day', 'Pick a day, or leave it empty for every student who ever earned the badge.');
  await pool.query(
    `insert into achievement_rewards (badge_key, reward, is_on, from_day, updated_by) values ($1, $2, $3, $4::date, $5)
     on conflict (badge_key) do update set reward = excluded.reward, is_on = excluded.is_on, from_day = excluded.from_day, updated_by = excluded.updated_by, updated_at = now()`,
    [badge.key, reward, on, fromDay, actor.email],
  );
  await pool.query(
    `insert into audit_log (actor_email, action, entity_type, detail) values ($1, 'achievement_reward_setting', 'achievement', $2::jsonb)`,
    [actor.email, JSON.stringify({ badge: badge.key, reward, on, fromDay })],
  );
  return overview(pool, actor);
}

// ---------------------------------------------------------------------------
// The door
// ---------------------------------------------------------------------------

export async function handleAchievements(ctx: { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Row; pool: SqlPool; now?: Date }): Promise<DispatchResult> {
  const { method, parts, search, actor, body, pool } = ctx;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  // Before anything else, so that while it is off no other table is read and every address answers the same.
  if (!await featureOn(pool, 'achievements')) throw OFF();
  const now = ctx.now || new Date();
  if (parts[1] === 'me') return familyPage(pool, actor, method, parts, now);
  assertStaff(actor);
  const [, , id, action] = parts;
  if (method === 'GET') {
    if (parts.length === 2) return overview(pool, actor);
    if (id === 'students' && parts.length === 3) return findStudents(pool, actor, search);
    if (id === 'rewards' && parts.length === 3) return rewardList(pool, actor, search);
    if (id === 'member' && parts.length === 4) return oneStudent(pool, actor, action, now);
    throw HIDDEN();
  }
  if (method !== 'POST') throw HIDDEN();
  if (id === 'award' && parts.length === 3) return award(pool, actor, body, now);
  if (id === 'settings' && parts.length === 3) return saveSetting(pool, actor, body);
  if (isId(id) && action === 'remove' && parts.length === 4) return remove(pool, actor, id, body, now);
  if (isId(id) && action === 'reward' && parts.length === 4) return setReward(pool, actor, id, body, now);
  throw HIDDEN();
}
