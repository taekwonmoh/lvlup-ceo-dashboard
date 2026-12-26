/**
 * The list of one class, with what staff should know about each child before class starts.
 *
 *   GET /v1/desk/class-list/:sessionId            staff of that school
 *   GET /v1/desk/class-list/:sessionId?cards=1    the same, and whose card needs a new one, for a login that sees payments
 *
 * One query reads the class and one reads every seat, however many children there are. Medical notes go
 * to every login of the school, instructors too: they teach the child. A parent's phone goes only to
 * the desk. Read only. Nothing here is on a family page, and nothing charges, sends, or saves.
 */
import { ATTENDANCE_VISITS, ORDINARY_CLASS } from './attendance-days.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { canMarkCame } from './auto-checkin.ts';
import { cardProblems } from './card-problems.ts';
import { classAccessFor } from './class-access.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { firstClassFacts, ROSTER_COLUMNS, ROSTER_FROM, ROSTER_WHERE, rosterRow } from './desk-live.ts';
import { checkinEnabled, type DoorCheckinEnv } from './door-checkin.ts';
import { CrmError } from './errors.ts';
import { familyHoldsNowSql } from './family-hold-now.ts';
import { canSeeStatements } from './family-scope.ts';
import { rankFactsSql, rankOf } from './member-portal-rank.ts';
import { birthdayText, daysBetween, medicalNote, NOT_SEEN_DAYS } from './profile-alerts.ts';
import { assertUuid, type SqlPool } from './query.ts';
import { canEnroll, platformRoleOf } from './scope.ts';
import { ageYears } from './testing-sheet.ts';

export type ClassListEnv = RecurringBillingEnv & DoorCheckinEnv;

export function isClassListPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'desk' && parts[2] === 'class-list' && parts.length === 4;
}

const text = (value: unknown) => String(value ?? '').trim();

/** From the last class before this one to the day of this one, or to today when it is still to come. Go Ninja goes by session, so a gap there says nothing. */
function awayDays(row: Record<string, unknown>, until: string): number {
  if (row.member_status !== 'active' || row.on_hold === true || !row.last_on || text(row.home).startsWith('goninja')) return 0;
  const days = daysBetween(text(row.last_on), until);
  return days >= NOT_SEEN_DAYS ? days : 0;
}

export async function classList(pool: SqlPool, actor: Actor | null, sessionId: string, search: URLSearchParams, env: ClassListEnv, now = new Date()): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const found = await pool.query(
    `select s.id, s.location_id, s.title, s.starts_at, s.ends_at, s.status, s.capacity, (s.starts_at at time zone 'America/Chicago')::date::text as on_day,
            coalesce(nullif(btrim(s.substitute_instructor), ''), nullif(btrim(t.instructor), ''), nullif(t.instructors[1], ''), '') as instructor,
            s.starts_at <= $2::timestamptz and s.status = 'scheduled' and ${ORDINARY_CLASS} as can_mark,
            l.auto_checkin_on and (s.starts_at at time zone 'America/Chicago')::date >= l.auto_checkin_from and ${ORDINARY_CLASS} as auto_checkin
       from class_sessions s join locations l on l.id = s.location_id left join class_templates t on t.id = s.template_id
      where s.id = $1`,
    [assertUuid(sessionId), now],
  );
  const cls = found.rows[0];
  // Another school's class is not there for this login.
  if (!cls || !canSeeLocation(actor, String(cls.location_id))) throw new CrmError(404, 'not_found', 'Not found.');
  const school = String(cls.location_id);
  const day = String(cls.on_day);
  const today = chicagoToday(now);
  const rows = (await pool.query(
    `select ${ROSTER_COLUMNS},
            m.birth_date::text as birth_date, m.program_label, m.status::text as member_status, m.location_id as home, m.family_id::text as family_id,
            m.medical_notes, m.restrictions, case when m.id is not null then ${rankFactsSql('m')} end as rank_facts,
            -- On the day of this class. The Members list only knows about now, so it says nothing about a class that is over.
            coalesce((m.status::text = 'hold' and ($2::date = $3::date or ($2::date > $3::date and coalesce(m.hold_resume_on > $2::date, true)))) or away.member_id is not null, false) as on_hold,
            seen.last_on::text as last_on,
            (select n.body from member_notes n where n.member_id = m.id and n.pinned and n.deleted_at is null and n.visibility = 'staff' order by n.pinned_at desc nulls last, n.created_at desc limit 1) as pinned_note,
            l.id::text as lead_id, l.child_age, coalesce(nullif(btrim(l.guardian_name), ''), nullif(btrim(concat_ws(' ', l.guardian_first_name, l.guardian_last_name)), ''), '') as lead_parent,
            l.phone as lead_phone, l.pipeline_status as lead_status, l.location_id as lead_school,
            (select a.status::text from attendance a where a.lead_id = b.lead_id and a.session_id = b.session_id limit 1) as lead_attendance,
            exists (select 1 from attendance a where a.lead_id = b.lead_id and a.attended_on < $2::date and a.status in ('present', 'late')) as lead_came_before
       ${ROSTER_FROM}
       left join ${familyHoldsNowSql('$2::date')} away on away.member_id = m.id
       left join lateral (select max(v.on_day) as last_on from ${ATTENDANCE_VISITS} v where v.member_id = b.member_id and v.on_day < $2::date) seen on true
      where ${ROSTER_WHERE}
      order by first_name, last_name, b.id`,
    [sessionId, day, today],
  )).rows as Record<string, unknown>[];
  const access = await classAccessFor(pool, sessionId, rows.filter(row => row.member_id).map(row => String(row.member_id)));
  const cards = search.get('cards') === '1' && canSeeStatements(actor)
    ? await cardProblems(pool, env, [...new Set(rows.filter(row => row.home).map(row => String(row.home)))].filter(id => canSeeLocation(actor, id) && canSeeStatements(actor, id)), now)
    : null;
  const seesPhones = canEnroll(platformRoleOf(actor));
  return {
    status: 200,
    body: {
      sessionId, locationId: school, title: text(cls.title), instructor: text(cls.instructor), date: day,
      startsAt: new Date(cls.starts_at).toISOString(), endsAt: new Date(cls.ends_at).toISOString(),
      status: String(cls.status), capacity: Number(cls.capacity) || 0,
      canMark: cls.can_mark === true && canMarkCame(actor, day),
      /** The system checks this class in when it starts, so nobody has to do it for the whole class. */
      autoCheckin: cls.auto_checkin === true && checkinEnabled(env),
      canSeeLeads: seesPhones,
      roster: rows.map(row => {
        if (!row.member_id) {
          const came = ['present', 'late'].includes(text(row.lead_attendance));
          return {
            ...rosterRow(row, null), kind: 'lead', leadId: text(row.lead_id), age: text(row.child_age), belt: '', program: '',
            inThisClass: came, attendance: text(row.lead_attendance), marks: { firstClass: row.lead_came_before !== true },
            ...firstClassFacts({ ...row, attendance: text(row.lead_attendance) }, actor, { locationId: school, startsAt: cls.starts_at, status: cls.status }),
            parent: text(row.lead_parent), leadStatus: text(row.lead_status), school: text(row.lead_school) || school,
            ...(seesPhones ? { phone: text(row.lead_phone) } : {}),
          };
        }
        const rank = rankOf((row.rank_facts || {}) as Parameters<typeof rankOf>[0]);
        // The words are about today: "Turns 9 on Friday." After the class nobody has to know.
        const birthday = day < today ? '' : birthdayText(text(row.birth_date), today);
        const age = ageYears(text(row.birth_date) || null, day);
        return {
          ...rosterRow(row, access), age: age == null ? '' : String(age), belt: rank.beltRank || rank.legacyLevel || '', program: text(row.program_label), school: text(row.home),
          marks: {
            medical: medicalNote(row), birthday, birthdayToday: day === today && / today\.$/.test(birthday), firstClass: !row.last_on, awayDays: awayDays(row, day < today ? day : today),
            onHold: row.on_hold === true && !text(row.home).startsWith('goninja'), note: text(row.pinned_note).slice(0, 400),
          },
          ...(cards && canSeeStatements(actor, text(row.home)) ? { cardProblem: cards.get(text(row.family_id)) || '' } : {}),
        };
      }),
      charges: false,
    },
  };
}
