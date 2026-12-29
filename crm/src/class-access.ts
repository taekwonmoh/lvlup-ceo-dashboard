/**
 * How many classes a week a membership gives, and which classes it opens. LVLUP schools only.
 *
 * One rule for every way to book or attend. A caller asks classAccessFor() and gets null when the
 * school's switch is off, so nothing changes for anybody until an owner turns it on.
 *
 * What a plan gives and what kind a class is are saved lists (migration 199), never guessed here.
 * A plan or a class that is not on them limits nobody.
 *
 *   A week       Monday to Sunday in Chicago, at all four LVLUP schools together.
 *   One class    A booking and its check-in are one. See USED for the bookings that count.
 *   Nothing      A canceled booking, a class the school called off, a belt test, a first class,
 *                a private lesson, a waitlist spot, a Competition Team class (its add-on pays for it),
 *                and a check-in that does not say which class.
 *   Fitboxing    Its own count. ADP and Legacy members who are 18 on the day of class go free.
 *   More plans   The best one wins, so an ADP add-on opens every regular and ADP class.
 *   An end       After the last day of a membership its rule stays, until there is a new one.
 *
 * LEGACY, Competition Team, and Tiger Leaders classes are only for students who have that plan. A
 * student with no plan has no weekly limit, and still cannot go to those three.
 *
 * Two bookings for one student wait for each other, so two presses at once cannot give a third class.
 * At the door nobody is turned away here: staff get a note.
 */
import type { Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { lineFindings } from './sensitive-scan.ts';

export const LVLUP_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'] as const;
export const isLvlupSchool = (locationId: string) => (LVLUP_SCHOOLS as readonly string[]).includes(locationId);
export const LVLUP_SQL = `('waunakee', 'eastmad', 'verona', 'deforest')`;

/**
 * The bookings that use up a class. A missed class stays used, because the seat was kept for the
 * student. When staff cancel that booking, it stops counting.
 */
export const USED = ['booked', 'no_show', 'released'] as const;

/** SQL: these memberships give something now. A trial has no limit, and Go Ninja is by the session. */
export const LIVE_MEMBERSHIP_SQL = `ms.status::text in ('active', 'past_due', 'hold', 'pending_cancel') and ms.location_id in ${LVLUP_SQL}`;

/**
 * SQL: what student `mm` has on membership `ms`, as one row. `names` are the plan names. The billing
 * lines name the real plan, base and add-ons, also a line that is not joined to a membership yet.
 * Without one, the name on the plan itself. An ended membership has only stopped lines, so there the
 * ones that were still billing at the end count: main plans within a month of the main plan that was
 * due last, and an add-on, a fee, or Fitboxing within a month of that or of the last day. A yearly
 * add-on is due long after the main plan, and must not hide it.
 *
 * Two students on one membership: a student with a billing line of their own has those lines, and the
 * lines that belong to nobody. A student without one has them all, and then `unclear` is true when
 * the lines are for different plans, because nobody can tell from them whose add-on it is.
 */
export const PLAN_NAMES_SQL = `(
  with lines as (
    select s.plan_name, s.schedule_status in ('active', 'paused') as going, coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on, '-infinity'::date) as due,
           not exists (select 1 from class_access_plans c where c.name_key = public.class_name_key(s.plan_name) and c.plan_group in ('competition', 'fee', 'fitboxing')) as main,
           (select x.member_id from membership_members x join members n on n.id = x.member_id
             where x.membership_id = ms.id and (select count(*) from membership_members y where y.membership_id = ms.id) > 1
               and (n.firebase_student_key = 'gymdesk_' || s.gymdesk_member_id
                 or exists (select 1 from external_ids e where e.system = 'gymdesk' and e.entity_type = 'member' and e.entity_id = n.id and e.value = s.gymdesk_member_id))
             limit 1) as owner
      from imported_billing_schedules s
     where s.schedule_status in ('active', 'paused', 'cancelled')
       and (s.membership_id = ms.id
         or (s.membership_id is null and s.gymdesk_member_id = ms.gymdesk_member_id and s.location_id = ms.location_id))
  ), last as (
    select coalesce(max(due) filter (where main), max(due)) as due from lines
  ), kept as (
    select plan_name, owner from lines
     where going or (ms.status::text = 'cancelled' and not exists (select 1 from lines where going)
       and due >= (select case when lines.main then last.due else least(last.due, ms.ends_on) end - 31 from last))
  ), mine as (
    select plan_name, owner from kept
     where owner is null or owner = mm.member_id or not exists (select 1 from kept o where o.owner = mm.member_id)
  )
  select coalesce((select array_agg(distinct plan_name) from mine), (select array[p.name] from plans p where p.id = ms.plan_id), '{}'::text[]) as names,
         (select count(*) from membership_members y where y.membership_id = ms.id) > 1 and (select count(distinct plan_name) from mine) > 1
           and exists (select 1 from mine where owner is distinct from mm.member_id) as unclear)`;

export const PLAN_GROUPS = ['standard', 'adp', 'legacy', 'tigers', 'competition', 'fitboxing', 'other', 'fee'] as const;
export type PlanGroup = (typeof PLAN_GROUPS)[number];
export const CLASS_KINDS = ['regular', 'adp', 'legacy', 'competition', 'tigers', 'fitboxing', 'everybody'] as const;
export type ClassKind = (typeof CLASS_KINDS)[number];

/** group null: the plan is not on the list yet. perWeek null: no limit. */
export type Plan = { name: string; group: PlanGroup | null; perWeek: number | null };
type Pool = 'classes' | 'fitboxing';

/** An add-on or a fee beside the membership. It never says how many classes a week. */
export const isExtra = (group: PlanGroup | null) => group === 'competition' || group === 'fee';

export type ClassFacts = {
  id: string;
  title: string;
  locationId: string;
  at: number;
  day: string;
  /** Null: not on the list yet, a belt test, or a private lesson. Open to everybody, counts for nothing. */
  kind: ClassKind | null;
  counts: boolean;
};

export type Visit = {
  /** Null for a check-in copied from GymDesk that is not joined to a class here. */
  sessionId: string | null;
  at: number;
  day: string;
  pool: Pool;
  /** Staff let this one happen on top of the limit. */
  allowed: string;
};

export type Student = {
  id: string;
  firstName: string;
  name: string;
  /** The 18th birthday, or null when there is no birth date. */
  adultOn: string | null;
  memberships: {
    /** The last day. */
    endsOn: string | null;
    plans: Plan[]; changeOn: string | null; nextPlan: Plan | null;
    /** It was ended, whatever its last day says. */
    ended?: boolean;
    trial?: boolean;
    /** Two students share it, and nobody can tell from the billing lines which plan is whose. */
    unclear?: boolean;
  }[];
  visits: Visit[];
};

export type Rule = '' | 'week_limit' | 'adp_class' | 'legacy_class' | 'competition_class' | 'tigers_class' | 'fitboxing_class' | 'fitboxing_adult' | 'birth_date' | 'fitboxing_plan';
export type Verdict = {
  /** '' when the student may go. */
  rule: Rule;
  pool: Pool | null;
  /** Classes a week for this kind of class. Null: no limit. */
  limit: number | null;
  /** Classes already used in that week, without this one. */
  used: number;
};

// ---------------------------------------------------------------------------
// The rule. Facts in, answer out.
// ---------------------------------------------------------------------------

export function addDays(day: string, days: number): string {
  const at = new Date(`${day}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** The Monday of a day's week. */
export function mondayOf(day: string): string {
  return addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
}

type Member = Student['memberships'][number];
const plansOf = (row: Member, day: string): Plan[] => row.nextPlan && row.changeOn && row.changeOn <= day ? [row.nextPlan] : row.plans;

/**
 * Every plan on that day, add-ons too. When no membership runs that day, the ones that ended last
 * still say what the student has. A trial starts fresh.
 */
function allPlansOn(student: Student, day: string): Plan[] {
  const runs = (row: Member) => !row.ended && (!row.endsOn || row.endsOn >= day);
  const now = student.memberships.filter(runs);
  const plans = now.filter(row => !row.trial).flatMap(row => plansOf(row, day));
  if (plans.some(plan => !isExtra(plan.group)) || now.some(row => row.trial)) return plans;
  const over = student.memberships.filter(row => !row.trial && !runs(row));
  const had = (row: Member) => plansOf(row, row.endsOn || day);
  const last = over.filter(row => had(row).some(plan => !isExtra(plan.group))).map(row => row.endsOn || '').sort().pop();
  return last === undefined ? plans : [...plans, ...over.filter(row => (row.endsOn || '') >= last).flatMap(had)];
}

/** The memberships on that day without the add-ons, or null when nothing limits the student: no plan, or one nobody has set yet. */
export function plansOn(student: Student, day: string): Plan[] | null {
  const plans = allPlansOn(student, day);
  const main = plans.filter(plan => !isExtra(plan.group));
  return main.length && main.every(plan => plan.group) ? main : null;
}

/** The most classes a week any of these plans gives. Null: no limit. */
const best = (plans: Plan[]): number | null =>
  plans.some(plan => plan.perWeek === null) ? null : Math.max(...plans.map(plan => plan.perWeek as number));

export const poolOf = (kind: ClassKind | null, counts: boolean): Pool | null =>
  !kind || !counts || kind === 'competition' ? null : kind === 'fitboxing' ? 'fitboxing' : 'classes';

const inWeek = (student: Student, day: string, pool: Pool): Visit[] => {
  const monday = mondayOf(day);
  const next = addDays(monday, 7);
  return student.visits.filter(visit => visit.pool === pool && visit.day >= monday && visit.day < next);
};

/** May this student go to this class? The class itself is never counted against them. */
export function decide(student: Student, cls: ClassFacts): Verdict {
  const open: Verdict = { rule: '', pool: null, limit: null, used: 0 };
  const all = allPlansOn(student, cls.day);
  if (!cls.kind || all.some(plan => !plan.group)) return open;
  const has = (group: PlanGroup) => all.some(plan => plan.group === group);
  const shut = (rule: Rule): Verdict => ({ ...open, rule });
  if (cls.kind === 'competition') return has('competition') ? open : shut('competition_class');
  if (cls.kind === 'legacy' && !has('legacy')) return shut('legacy_class');
  if (cls.kind === 'tigers' && !has('tigers')) return shut('tigers_class');
  const plans = plansOn(student, cls.day);
  if (!plans) return open;
  const full = has('adp') || has('legacy');
  const fitboxing = plans.filter(plan => plan.group === 'fitboxing');
  const general = plans.filter(plan => plan.group !== 'fitboxing');
  const within = (pool: Pool, limit: number | null): Verdict => {
    if (!cls.counts) return open;
    const used = inWeek(student, cls.day, pool)
      .filter(visit => visit.sessionId ? visit.sessionId !== cls.id : visit.day !== cls.day).length;
    return { rule: limit !== null && used >= limit ? 'week_limit' : '', pool, limit, used };
  };

  if (cls.kind === 'adp' && !full) return shut('adp_class');
  if (cls.kind === 'fitboxing') {
    if (full && student.adultOn && student.adultOn <= cls.day) return { ...open, pool: 'fitboxing' };
    if (fitboxing.length) return within('fitboxing', best(fitboxing));
    if (!full) return shut('fitboxing_class');
    return shut(student.adultOn ? 'fitboxing_adult' : 'birth_date');
  }
  if (!general.length) return cls.kind === 'everybody' ? open : shut('fitboxing_plan');
  return within('classes', best(general));
}

/**
 * A class already booked or attended: which class of the week it is, by the clock, and whether
 * that is past the plan. The ones staff allowed do not push the others over.
 */
export function placeInWeek(student: Student, cls: ClassFacts): Verdict & { nth: number } {
  const verdict = decide(student, cls);
  if (verdict.pool === null || verdict.limit === null) return { ...verdict, nth: 0 };
  const before = inWeek(student, cls.day, verdict.pool)
    .filter(visit => visit.sessionId !== cls.id && !visit.allowed && (visit.at < cls.at || (visit.at === cls.at && String(visit.sessionId) < cls.id)));
  const nth = before.length + 1;
  return { ...verdict, rule: nth > verdict.limit ? 'week_limit' : '', nth };
}

export type StudentWeek = { memberId: string; from: string; to: string; limit: number | null; used: number; left: number | null };

/** One student's week, for the family. limit and left are null when there is no limit. */
export function studentWeek(student: Student, monday: string, today: string): StudentWeek {
  const sunday = addDays(monday, 6);
  const plans = plansOn(student, today > monday && today <= sunday ? today : monday);
  const general = plans?.filter(plan => plan.group !== 'fitboxing') || [];
  const counted = general.length ? general : plans || [];
  const limit = plans ? best(counted) : null;
  const used = inWeek(student, monday, plans && !general.length ? 'fitboxing' : 'classes').length;
  return { memberId: student.id, from: monday, to: sunday, limit, used, left: limit === null ? null : Math.max(0, limit - used) };
}

// ---------------------------------------------------------------------------
// The words.
// ---------------------------------------------------------------------------

/** "Monday, January 11" */
export function longDay(day: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
}

/** The class a student can take in place of a closed one: "book a regular class", and from when if the week is full. */
function insteadOf(student: Student, cls: ClassFacts): string {
  const plans = plansOn(student, cls.day) || [];
  const general = plans.filter(plan => plan.group !== 'fitboxing');
  if (plans.length && !general.length) return 'book a Fitboxing class';
  if (general.some(plan => plan.group === 'adp' || plan.group === 'legacy')) return 'book any regular or ADP class';
  const limit = general.length ? best(general) : null;
  return limit !== null && inWeek(student, cls.day, 'classes').length >= limit
    ? `book a regular class again from ${longDay(addDays(mondayOf(cls.day), 7))}` : 'book a regular class';
}

/** What a family reads: why not, and what they can still do. `you` when the student is the one signed in. */
export function familyWords(student: Student, cls: ClassFacts, verdict: Verdict, you: boolean, now = new Date()): string {
  const name = student.firstName || 'This student';
  const who = you ? 'You' : name;
  const has = you ? 'have' : 'has';
  const whose = you ? 'your' : `${name}’s`;
  if (verdict.rule === 'week_limit') {
    const limit = verdict.limit as number;
    const what = verdict.pool === 'fitboxing' ? 'Fitboxing class' : 'class';
    const all = limit === 1 ? `the one ${what}` : limit === 2 ? `both ${what}es` : `all ${limit} ${what}es`;
    const monday = mondayOf(cls.day);
    const again = `You can book again from ${longDay(addDays(monday, 7))}.`;
    const swap = inWeek(student, cls.day, verdict.pool as Pool).some(visit => visit.sessionId && visit.at > now.getTime())
      ? ' Or cancel a class that week first, and then book this one.' : '';
    return monday === mondayOf(chicagoToday(now))
      ? `${who} ${has} used ${all} this week. ${again}${swap}`
      : `${who} ${has} already booked ${all} for the week of ${longDay(monday)}. ${again}${swap}`;
  }
  const other = `${who} can book any other class that is open to ${you ? 'you' : name}.`;
  const instead = `${who} can ${insteadOf(student, cls)}.`;
  if (verdict.rule === 'adp_class') return `This class is for ADP and Legacy members. ${instead} Ask the front desk about joining ADP.`;
  if (verdict.rule === 'legacy_class') return `This class is for Legacy members. ${instead} Ask the front desk about joining Legacy.`;
  if (verdict.rule === 'competition_class') return `This class is for the Competition Team. ${instead} Ask the front desk about joining the team.`;
  if (verdict.rule === 'tigers_class') return `This class is for Tiger Leaders. ${instead} Ask the front desk about joining Tiger Leaders.`;
  if (verdict.rule === 'fitboxing_class') return `This class is for Fitboxing members, and for ADP and Legacy members who are 18 or older. ${instead} Ask the front desk about adding Fitboxing.`;
  if (verdict.rule === 'fitboxing_adult') return `Fitboxing is free for ADP and Legacy members from age 18. ${other}`;
  if (verdict.rule === 'birth_date') return `Fitboxing is for members who are 18 or older, and we do not have ${whose} birth date. Ask the front desk to add it, and then you can book.`;
  if (verdict.rule === 'fitboxing_plan') return `${you ? 'Your' : `${name}’s`} membership is for Fitboxing classes. Ask the front desk about adding other classes.`;
  return '';
}

/** What staff read. `nth` is which class of the week this would be. */
export function staffWords(verdict: Verdict, nth = verdict.used + 1): string {
  if (verdict.rule === 'week_limit') return `Class ${nth} this week. The membership gives ${verdict.limit}.`;
  if (verdict.rule === 'adp_class') return 'This class is for ADP and Legacy members only.';
  if (verdict.rule === 'legacy_class') return 'This class is for Legacy members only.';
  if (verdict.rule === 'competition_class') return 'This class is only for students with the Competition Team add-on.';
  if (verdict.rule === 'tigers_class') return 'This class is for Tiger Leaders only.';
  if (verdict.rule === 'fitboxing_class') return 'This membership does not include Fitboxing.';
  if (verdict.rule === 'fitboxing_adult') return 'Under 18. Fitboxing is free only for ADP and Legacy adults.';
  if (verdict.rule === 'birth_date') return 'No birth date on file. Fitboxing is free only for ADP and Legacy adults, so add the birth date.';
  if (verdict.rule === 'fitboxing_plan') return 'This membership is for Fitboxing classes only.';
  return '';
}

/** Why staff allowed it, or null when it is too short, too long, or holds a card number. */
export function cleanAccessReason(value: unknown): string | null {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  return text.length >= 3 && text.length <= 200 && !lineFindings(text).length ? text : null;
}

// ---------------------------------------------------------------------------
// The facts.
// ---------------------------------------------------------------------------

/** These classes, only at schools where the switch is on. `anySchool` is for the check before it is turned on. */
export async function loadClasses(db: Sql, sessionIds: string[], anySchool = false): Promise<Map<string, ClassFacts>> {
  if (!sessionIds.length) return new Map();
  const found = await db.query(
    `/* class-access */
     select s.id::text as id, s.title, s.location_id, s.starts_at, (s.starts_at at time zone 'America/Chicago')::date::text as day,
            case when coalesce(s.session_kind, w.session_kind) in ('belt_test', 'private') then null else t.kind end as kind, coalesce(t.counts, false) as counts
       from class_sessions s
       left join class_templates w on w.id = s.template_id
       join locations l on l.id = s.location_id
       left join class_access_titles t on t.title_key = public.class_name_key(s.title)
      where s.id = any($1::uuid[]) and l.id in ${LVLUP_SQL} and (l.class_limits_on or $2::boolean)`,
    [sessionIds, anySchool],
  );
  return new Map(found.rows.map(row => [String(row.id), {
    id: String(row.id), title: String(row.title || ''), locationId: String(row.location_id), at: new Date(row.starts_at).getTime(),
    day: String(row.day), kind: (row.kind || null) as ClassKind | null, counts: row.counts === true,
  }]));
}

const planFrom = (row: { name: string; group: string | null; per_week: number | null }): Plan =>
  ({ name: String(row.name), group: (row.group || null) as PlanGroup | null, perWeek: row.per_week == null ? null : Number(row.per_week) });

/** Each student's plans, and the classes they used in every week that touches these days. */
export async function loadStudents(db: Sql, memberIds: string[], fromDay: string, toDay: string): Promise<Map<string, Student>> {
  const students = new Map<string, Student>();
  if (!memberIds.length) return students;
  const planJson = (name: string) => `json_build_object('name', ${name}, 'group', c.plan_group, 'per_week', c.per_week)`;
  const people = await db.query(
    `/* class-access */
     select m.id::text as id, m.first_name, m.last_name, (m.birth_date + interval '18 years')::date::text as adult_on,
            coalesce((
              select json_agg(json_build_object(
                'ends_on', case when ms.status::text = 'cancelled' then coalesce(ms.ends_on, m.canceled_on, ms.started_on) else ms.ends_on end::text,
                'status', ms.status::text,
                'unclear', has.unclear,
                'plans', (select coalesce(json_agg(${planJson('n.name')}), '[]'::json)
                            from unnest(has.names) as n(name)
                            left join class_access_plans c on c.name_key = public.class_name_key(n.name)),
                'change_on', tr.effective_on::text,
                'next_plan', tr.plan))
                from membership_members mm
                join memberships ms on ms.id = mm.membership_id
                cross join lateral ${PLAN_NAMES_SQL} has
                left join lateral (
                  -- The class access day of an upgrade, when staff picked one (migration 279). Else the day of the change.
                  select coalesce((to_jsonb(t)->>'access_on')::date, t.effective_on) as effective_on, ${planJson('p.name')} as plan
                    from membership_transfers t join plans p on p.id = t.to_plan_id
                    left join class_access_plans c on c.name_key = public.class_name_key(p.name)
                   where t.membership_id = ms.id and t.applied_at is null
                   order by t.effective_on limit 1) tr on true
               where mm.member_id = m.id and ms.status::text <> 'superseded' and ms.location_id in ${LVLUP_SQL}
            ), '[]'::json) as memberships
       from members m where m.id = any($1::uuid[])`,
    [memberIds],
  );
  for (const row of people.rows) {
    const memberships = (typeof row.memberships === 'string' ? JSON.parse(row.memberships) : row.memberships || []) as any[];
    students.set(String(row.id), {
      id: String(row.id),
      firstName: String(row.first_name || '').trim(),
      name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
      adultOn: row.adult_on ? String(row.adult_on) : null,
      memberships: memberships.map(ms => ({
        endsOn: ms.ends_on || null,
        plans: (ms.plans || []).map(planFrom),
        changeOn: ms.change_on || null,
        nextPlan: ms.next_plan ? planFrom(ms.next_plan) : null,
        ended: ms.status === 'cancelled',
        trial: ms.status === 'trial',
        unclear: ms.unclear === true,
      })),
      visits: [],
    });
  }
  // A booking and its check-in are the same class, so the union keeps one of them. A check-in copied
  // from GymDesk is used only on a day with no known class, and at most once that day.
  const visits = await db.query(
    `/* class-access */
     with went as (
       select b.member_id, b.session_id from bookings b where b.member_id = any($1::uuid[]) and b.status = any($4::text[])
       union
       select a.member_id, a.session_id from attendance a
        where a.member_id = any($1::uuid[]) and a.session_id is not null and a.status::text in ('present', 'late')
       union
       select c.member_id, c.class_session_id from checkins c where c.member_id = any($1::uuid[]) and c.class_session_id is not null
     ), known as (
       select w.member_id, s.id as session_id, s.starts_at, (s.starts_at at time zone 'America/Chicago')::date as day,
              case when coalesce(s.session_kind, e.session_kind) in ('belt_test', 'private') then null else t.kind end as kind, t.counts,
              (select o.actor_email || ': ' || o.staff_reason from class_access_overrides o
                where o.session_id = s.id and o.member_id = w.member_id order by o.created_at desc limit 1) as allowed
         from went w
         join class_sessions s on s.id = w.session_id
         left join class_templates e on e.id = s.template_id
         left join class_access_titles t on t.title_key = public.class_name_key(s.title)
        where s.status = 'scheduled' and s.location_id in ${LVLUP_SQL}
          and s.starts_at >= ($2::date::timestamp at time zone 'America/Chicago')
          and s.starts_at < ($3::date::timestamp at time zone 'America/Chicago')
     )
     select member_id::text as member_id, session_id::text as session_id, starts_at, day::text as day, kind, counts, allowed from known
     union all
     select * from (
       select distinct on (i.member_id, i.checkin_on) i.member_id::text, null, (i.checkin_on + coalesce(i.checkin_time, time '00:00')) at time zone 'America/Chicago',
              i.checkin_on::text, t.kind, t.counts, null
         from imported_checkins i
         join class_access_titles t on t.title_key = public.class_name_key(i.class_name)
        where i.member_id = any($1::uuid[]) and i.checkin_on >= $2::date and i.checkin_on < $3::date and i.location_id in ${LVLUP_SQL}
          and not exists (select 1 from known k where k.member_id = i.member_id and k.day = i.checkin_on)
        order by i.member_id, i.checkin_on, t.counts desc, i.checkin_time) copied`,
    [memberIds, mondayOf(fromDay), addDays(mondayOf(toDay), 7), USED],
  );
  for (const row of visits.rows) {
    const pool = poolOf(row.kind || null, row.counts === true);
    if (!pool) continue;
    students.get(String(row.member_id))?.visits.push({
      sessionId: row.session_id ? String(row.session_id) : null, at: new Date(row.starts_at).getTime(), day: String(row.day), pool, allowed: String(row.allowed || ''),
    });
  }
  return students;
}

/** One at a time for each student until this transaction ends. Always in the same order, so two bookings cannot block each other. */
export async function lockStudents(db: Sql, memberIds: string[]): Promise<void> {
  if (!memberIds.length) return;
  await db.query(
    `/* class-access */ select pg_advisory_xact_lock(hashtext(k.key)) from (select 'class-access:' || id as key from unnest($1::text[]) with ordinality u(id, n) order by n) k`,
    [[...new Set(memberIds)].sort()],
  );
}

export type ClassAccess = { cls: ClassFacts; students: Map<string, Student> };

/**
 * The facts for one class, or null when its school does not limit classes. `lock` inside every
 * booking, after the class row is locked: see the lock order in class-seats.ts.
 */
export async function classAccessFor(db: Sql, sessionId: string, memberIds: string[], lock = false): Promise<ClassAccess | null> {
  if (!memberIds.length) return null;
  const cls = (await loadClasses(db, [sessionId])).get(sessionId);
  if (!cls) return null;
  if (lock) await lockStudents(db, memberIds);
  return { cls, students: await loadStudents(db, memberIds, cls.day, cls.day) };
}

/** Staff already said yes to this student in this class. */
export async function allowedByStaff(db: Sql, sessionId: string, memberIds: string[]): Promise<Set<string>> {
  if (!memberIds.length) return new Set();
  const found = await db.query(`/* class-access */ select distinct member_id::text as id from class_access_overrides where session_id = $1 and member_id = any($2::uuid[])`, [sessionId, memberIds]);
  return new Set(found.rows.map(row => String(row.id)));
}

/**
 * Before a seat or a waitlist spot is written. A family is refused with the reason. Staff are asked
 * for a short reason, and with one the seat is theirs to give, for this student and this class only.
 */
export async function assertClassAccess(db: Sql, access: ClassAccess | null, actor: Actor, memberId: string, reason: unknown, now = new Date()): Promise<void> {
  const student = access?.students.get(memberId);
  if (!access || !student) return;
  const verdict = decide(student, access.cls);
  if (!verdict.rule) return;
  if (platformRoleOf(actor) === 'family') {
    throw new CrmError(409, 'class_access', familyWords(student, access.cls, verdict, actor.role === 'member' && actor.memberId === memberId, now));
  }
  const why = cleanAccessReason(reason);
  if (!why) {
    const asked = String(reason ?? '').trim();
    throw new CrmError(409, 'class_access_reason', `${student.name || 'This student'}: ${staffWords(verdict)} ${asked ? 'Write a reason from 3 to 200 letters, with no card number.' : 'Write a short reason to book anyway.'}`);
  }
  await db.query(
    `insert into class_access_overrides (member_id, session_id, location_id, rule, staff_reason, actor_email, actor_role) values ($1, $2, $3, $4, $5, $6, $7)`,
    [memberId, access.cls.id, access.cls.locationId, verdict.rule, why, actor.email || 'unknown', platformRoleOf(actor)],
  );
}

/** The note staff see beside a student in a class, or ''. */
export function classNote(access: ClassAccess | null, memberId: string, waiting = false, allowed = ''): string {
  const student = access?.students.get(memberId);
  if (!access || !student) return '';
  const why = allowed || student.visits.find(visit => visit.sessionId === access.cls.id)?.allowed || '';
  if (why) return `Allowed by ${why}`;
  if (waiting) return staffWords(decide(student, access.cls));
  const place = placeInWeek(student, access.cls);
  return staffWords(place, place.nth);
}

/** This class uses up one of a limited number of classes a week. */
export function usesUpClass(access: ClassAccess, memberId: string): boolean {
  const student = access.students.get(memberId);
  const verdict = student && decide(student, access.cls);
  return Boolean(verdict && verdict.pool && verdict.limit !== null);
}

/** The door. Never refuses anyone. With no class picked, it only says when the week is already full. */
export async function doorNote(db: Sql, locationId: string, memberId: string, sessionId: string | null, day: string): Promise<string> {
  if (!isLvlupSchool(locationId)) return '';
  if (sessionId) return classNote(await classAccessFor(db, sessionId, [memberId]), memberId);
  if (!(await db.query(`/* class-access */ select 1 from locations where id = $1 and class_limits_on`, [locationId])).rowCount) return '';
  const student = (await loadStudents(db, [memberId], day, day)).get(memberId);
  if (!student || student.visits.some(visit => visit.day === day)) return '';
  const week = studentWeek(student, mondayOf(day), day);
  return week.left === 0 ? `Already has ${week.used} ${week.used === 1 ? 'class' : 'classes'} this week. The membership gives ${week.limit}.` : '';
}
