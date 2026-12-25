/**
 * The holds and cancellations whose day has come. The owner looks at this list before turning on
 * the morning job that ends them, because the first run catches up on everything still waiting.
 */
import { HOLD_EXPLAINS } from './membership-lifecycle.ts';
import type { SqlPool } from './query.ts';

/** Holds (alias `h`) that are over on day $1. One that waits for staff to resume it is not here. */
export const FINISHED_HOLDS_SQL = `
       from holds h left join membership_freezes f on f.hold_id = h.id and f.status = 'active'
      where h.status::text in ('approved', 'active') and h.end_on < $1::date and coalesce(f.auto_resume, true)`;

export type DueChange = {
  id: string; kind: 'cancel' | 'hold'; locationId: string; on: string; names: string;
  /** Students this hold does not explain. They stay on hold until staff look. */
  staying: string;
};

export async function dueMembershipChanges(pool: SqlPool, today: string): Promise<DueChange[]> {
  const rows = (await pool.query(
    `select 'cancel' as kind, sc.id::text as id, sc.location_id, sc.effective_on::text as due_on, null::uuid as hold_id, sc.membership_id
       from scheduled_cancellations sc where sc.status = 'scheduled' and sc.effective_on <= $1::date
     union all
     select 'hold', h.id::text, (select location_id from memberships where id = h.membership_id), h.end_on::text, h.id, h.membership_id ${FINISHED_HOLDS_SQL}
     order by 4, 2`,
    [today],
  )).rows;
  const people = (await pool.query(
    `select x.id, concat_ws(' ', m.first_name, m.last_name) as name,
            x.hold_id is not null and m.status = 'hold' and not coalesce(${HOLD_EXPLAINS}, false) as stays
       from unnest($1::text[], $3::uuid[], $4::uuid[]) as x(id, hold_id, membership_id)
       join membership_members mm on mm.membership_id = x.membership_id
       join members m on m.id = mm.member_id
       left join holds h on h.id = x.hold_id
      order by m.first_name, m.last_name`,
    [rows.map(row => row.id), today, rows.map(row => row.hold_id), rows.map(row => row.membership_id)],
  )).rows;
  const names = (id: unknown, stays?: boolean) => people.filter(row => row.id === id && (stays === undefined || row.stays === stays)).map(row => String(row.name)).join(', ');
  return rows.map(row => ({
    id: String(row.id), kind: row.kind as DueChange['kind'], locationId: String(row.location_id), on: String(row.due_on), names: names(row.id), staying: names(row.id, true),
  }));
}
