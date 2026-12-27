/**
 * Attendance-roster alerts — a READ-ONLY per-member flag set for the floor-desk roster
 * and self-check-in kiosk, so an instructor sees at a glance who needs attention.
 *
 *   GET /v1/roster/alerts?school=
 *
 * For each member in scope it flags: a past-due payment, an expired / cancelled
 * membership, a birthday today, and a pinned "need to see" note. Staff/admin, school-
 * scoped. There is NOTHING to gate — it writes nothing, charges nothing, and reads only
 * data the staffer can already see. Response is charged:false. (A rank-eligible flag is a
 * later addition — it needs the promotion-requirements engine.)
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, statusShown, type Actor } from './auth.ts';

export function isRosterAlertsPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'roster' && parts[2] === 'alerts' && parts.length === 3;
}

export type AlertInput = {
  membershipStatus?: string | null;  // most-severe active membership status
  memberStatus?: string | null;      // members.status
  birthDate?: string | null;         // yyyy-mm-dd
  endsOn?: string | null;            // soonest membership end (yyyy-mm-dd)
  pinnedNotes?: number;              // count of pinned member notes
};
export type Alert = { kind: 'past_due' | 'expired' | 'birthday' | 'needs_note'; label: string };

function ymd(d: Date): string { return d.toISOString().slice(0, 10); }

/** The alert flags for one member on a given day. Pure — no DB. */
export function rosterAlerts(m: AlertInput, todayIso?: string): Alert[] {
  const out: Alert[] = [];
  const today = todayIso && /^\d{4}-\d{2}-\d{2}$/.test(todayIso) ? todayIso : ymd(new Date());

  if (m.membershipStatus === 'past_due') out.push({ kind: 'past_due', label: 'Past due' });

  const expiredByStatus = m.membershipStatus === 'cancelled' || m.memberStatus === 'cancelled' || m.memberStatus === 'inactive';
  const expiredByDate = !!m.endsOn && /^\d{4}-\d{2}-\d{2}$/.test(m.endsOn) && m.endsOn < today;
  if (expiredByStatus || expiredByDate) out.push({ kind: 'expired', label: 'Membership expired' });

  if (m.birthDate && /^\d{4}-\d{2}-\d{2}$/.test(m.birthDate) && m.birthDate.slice(5) === today.slice(5)) {
    out.push({ kind: 'birthday', label: 'Birthday today' });
  }

  if ((m.pinnedNotes || 0) > 0) out.push({ kind: 'needs_note', label: 'See notes' });

  return out;
}

export async function handleRosterAlerts(input: {
  actor: Actor | null;
  search: URLSearchParams;
  pool: Sql;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const { pool, actor } = input;

  const isAdmin = input.actor.role === 'admin';
  const scope = isAdmin ? null : input.actor.locationIds.slice();
  if (!isAdmin && (!scope || scope.length === 0)) {
    return { status: 200, body: { members: [], charged: false as const } };
  }
  const school = String(input.search.get('school') || '').trim();
  if (school && !canSeeLocation(input.actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
  const dateRaw = String(input.search.get('date') || '').trim();
  if (dateRaw && !/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) throw new CrmError(400, 'bad_date', 'date must be yyyy-mm-dd.');
  const today = dateRaw || undefined;

  const where: string[] = [];
  const params: unknown[] = [];
  if (scope) { params.push(scope); where.push(`m.location_id = any($${params.length})`); }
  if (school) { params.push(school); where.push(`m.location_id = $${params.length}`); }
  const whereSql = where.length ? 'where ' + where.join(' and ') : '';

  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = (await pool.query(
      `select m.id, m.first_name, m.last_name, m.location_id, m.birth_date, m.status as member_status,
              (select count(*) from member_notes n where n.member_id = m.id and n.pinned) as pinned_notes,
              (select ms.status from membership_members mm join memberships ms on ms.id = mm.membership_id
                 where mm.member_id = m.id
                 order by case ms.status when 'past_due' then 0 when 'cancelled' then 1 when 'hold' then 2 when 'active' then 3 else 4 end
                 limit 1) as membership_status,
              (select min(ms.ends_on) from membership_members mm join memberships ms on ms.id = mm.membership_id
                 where mm.member_id = m.id and ms.ends_on is not null) as ends_on
         from members m ${whereSql}`,
      params,
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }

  const members = rows.map(r => {
    const alerts = rosterAlerts({
      membershipStatus: r.membership_status == null ? null : statusShown(actor, String(r.location_id), String(r.membership_status)),
      memberStatus: r.member_status == null ? null : String(r.member_status),
      birthDate: r.birth_date == null ? null : String(r.birth_date).slice(0, 10),
      endsOn: r.ends_on == null ? null : String(r.ends_on).slice(0, 10),
      pinnedNotes: Number(r.pinned_notes) || 0,
    }, today);
    return {
      memberId: String(r.id),
      firstName: r.first_name == null ? '' : String(r.first_name),
      locationId: String(r.location_id),
      alerts,
    };
  }).filter(m => m.alerts.length > 0); // only members who need attention

  return { status: 200, body: { members, charged: false as const } };
}
