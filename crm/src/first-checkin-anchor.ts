/**
 * First-check-in billing anchor (ops-firstcheckin).
 *
 * The billing-starts-on-first-check-in anchor reads memberships.first_checkin_at
 * (billing-wave2.ts loadMembership -> billingStart; the same column in
 * platform-api.ts). Until this step, that column was set ONLY by
 * schedule-booking.ts noteFirstCheckin on the shipped staff attendance/booking
 * path. A member whose real first attendance is a LIVE door punch (checkins,
 * migration 040) or MIGRATED GymDesk history (imported_first_checkins,
 * migration 039) had a blank anchor, so the enabled logic treated them as still
 * "waiting" instead of anchoring billing to their actual first attendance.
 *
 * This module wires the ANCHOR DATA SOURCE and nothing else. It never charges,
 * never calls the network, and never changes WHEN or WHETHER anyone is billed:
 *   - It copies the member's real earliest attendance (the MIN across both
 *     sources, exposed by the member_real_first_checkin view, migration 041)
 *     onto memberships.first_checkin_at.
 *   - It writes ONLY into a blank anchor (first_checkin_at is null). An anchor
 *     that is already set is never moved earlier or later -- first means first,
 *     and a second, later check-in can never shift it. This matches the exact
 *     guards the shipped noteFirstCheckin already uses.
 *   - It respects the same enablement and start-date guards as noteFirstCheckin:
 *     only memberships with billing_starts_on_first_checkin (or the plan's
 *     start_on_first_checkin), and only when started_on <= the first check-in.
 *
 * Gated OFF behind CHECKIN_ENABLED (default '0'), the same posture as the live
 * check-in capture it reads: with the flag off the promotion is inert and does
 * no database work. No live flag is flipped and nothing is deployed here.
 */
import { assertUuid, type Sql, type SqlPool } from './query.ts';

export type FirstCheckinAnchorEnv = { CHECKIN_ENABLED?: string };

/** The flag is on only for the exact string '1'. Any other value stays off. */
export function firstCheckinAnchorEnabled(env: FirstCheckinAnchorEnv | undefined): boolean {
  return env?.CHECKIN_ENABLED === '1';
}

const ISO_DATE_RE = /^(\d{4}-\d{2}-\d{2})/;

function toIsoDate(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const match = String(value).match(ISO_DATE_RE);
  return match ? match[1] : null;
}

/**
 * Pure derivation: the member's real first attendance is the EARLIEST valid
 * calendar date among every candidate (live check-ins + migrated history).
 * Null/undefined/unparseable candidates are ignored; with none left the member
 * has no attendance on record and the result is null (no anchor). This mirrors
 * the member_real_first_checkin view's MIN, so a test can prove the rule without
 * a database, and a later check-in that is not the earliest never wins.
 */
export function earliestRealCheckin(candidates: Array<string | Date | null | undefined>): string | null {
  let earliest: string | null = null;
  for (const candidate of candidates) {
    const iso = toIsoDate(candidate);
    if (iso == null) continue;
    if (earliest == null || iso < earliest) earliest = iso;
  }
  return earliest;
}

export type PromoteResult = {
  promoted: boolean;
  memberId: string | null;
  anchor: string | null;
  reason?: 'disabled' | 'no_checkins' | 'already_anchored_or_not_enabled';
};

// One atomic, idempotent promotion statement. It derives the member's real first
// attendance from member_real_first_checkin (MIN across live + migrated) and sets
// it on every first-check-in-enabled membership whose anchor is still blank and
// whose start is on or before that date. Doing the read and the write in one
// statement avoids a race between two concurrent punches both seeing a null
// anchor. The `first_checkin_at is null` guard makes a re-run a no-op and means
// an already-set anchor is never moved. `v.first_checkin_on` being absent (the
// member has no check-in in either source) produces no matched row -> no write.
const PROMOTE_ONE_SQL = `
  update memberships ms
     set first_checkin_at = (v.first_checkin_on::date::timestamp at time zone 'America/Chicago')
    from membership_members mm, plans p, member_real_first_checkin v
   where mm.membership_id = ms.id
     and p.id = ms.plan_id
     and mm.member_id = $1
     and v.member_id = $1
     and ms.first_checkin_at is null
     and (ms.billing_starts_on_first_checkin or p.start_on_first_checkin)
     and ms.started_on <= v.first_checkin_on
  returning ms.id as membership_id, v.first_checkin_on as anchor_on`;

/**
 * Promote one member's real first attendance onto their blank billing anchor(s).
 * Gated: with CHECKIN_ENABLED off this returns before any database work. Safe to
 * call after every live punch -- it is idempotent and only ever fills a blank.
 */
export async function promoteFirstCheckinAnchor(
  pool: SqlPool,
  memberId: string,
  env: FirstCheckinAnchorEnv,
): Promise<PromoteResult> {
  if (!firstCheckinAnchorEnabled(env)) {
    return { promoted: false, memberId: null, anchor: null, reason: 'disabled' };
  }
  const id = assertUuid(memberId);
  const res = await pool.query(PROMOTE_ONE_SQL, [id]);
  if (res.rowCount && res.rows[0]) {
    return { promoted: true, memberId: id, anchor: toIsoDate(res.rows[0].anchor_on) };
  }
  return { promoted: false, memberId: id, anchor: null, reason: 'already_anchored_or_not_enabled' };
}

// The batch form of the same guarded statement, for the cutover sweep that
// anchors MIGRATED-only members (who never produce a live punch to trigger the
// per-member path). Same guards, so it is equally idempotent and never moves an
// existing anchor. Optionally scoped to one school. A bound caps the sweep.
const PROMOTE_BATCH_SQL = `
  with eligible as (
    select ms.id
      from memberships ms
      join plans p on p.id = ms.plan_id
      join member_real_first_checkin v
        on exists (
          select 1 from membership_members mm
           where mm.membership_id = ms.id and mm.member_id = v.member_id
        )
     where ms.first_checkin_at is null
       and (ms.billing_starts_on_first_checkin or p.start_on_first_checkin)
       and ms.started_on <= v.first_checkin_on
       and ($1::text is null or ms.location_id = $1)
     limit $2
  )
  update memberships ms
     set first_checkin_at = (v.first_checkin_on::date::timestamp at time zone 'America/Chicago')
    from membership_members mm, member_real_first_checkin v, eligible e
   where ms.id = e.id
     and mm.membership_id = ms.id
     and mm.member_id = v.member_id
     and ms.first_checkin_at is null
  returning ms.id as membership_id`;

export type BatchResult = { promoted: number; reason?: 'disabled' };

/**
 * Sweep every eligible membership (blank anchor, first-check-in enabled, a real
 * check-in on record, start on or before it) and anchor it to the member's real
 * first attendance. Gated off; inert with CHECKIN_ENABLED off. This is the
 * one-shot cutover pass that anchors migrated-only members; it changes no one's
 * cadence, only the DATE the already-enabled anchor reads.
 */
export async function promoteFirstCheckinAnchorBatch(
  pool: SqlPool,
  env: FirstCheckinAnchorEnv,
  opts: { locationId?: string | null; limit?: number } = {},
): Promise<BatchResult> {
  if (!firstCheckinAnchorEnabled(env)) return { promoted: 0, reason: 'disabled' };
  const locationId = opts.locationId ?? null;
  const limit = Number.isInteger(opts.limit) && (opts.limit as number) > 0 ? (opts.limit as number) : 500;
  const res = await pool.query(PROMOTE_BATCH_SQL, [locationId, limit]);
  return { promoted: res.rowCount ?? 0 };
}

/**
 * A visit on `day` was taken back. If that visit had started a membership's billing, the start
 * moves to the next real visit, or goes blank when there is none. Nothing moves when someone on
 * the membership was still in that day, or once anything has been billed on the membership.
 * Call it after the visit is gone, in the same transaction.
 */
export async function moveAnchorOffVisit(client: Sql, memberId: string, day: string): Promise<void> {
  await client.query(
    `with mine as (
       select ms.id, ms.started_on from memberships ms join membership_members mm on mm.membership_id = ms.id
        where mm.member_id = $1 and ms.first_checkin_at = ($2::date::timestamp at time zone 'America/Chicago')
          and not exists (select 1 from recurring_billing_items i where i.membership_id = ms.id)
     ), visits as (
       select mine.id, v.on_day from mine join membership_members mm on mm.membership_id = mine.id
         join (select member_id, checkin_on as on_day from checkins
               union all select member_id, first_checkin_on from imported_first_checkins
               union all select member_id, attended_on from attendance where status in ('present', 'late')) v on v.member_id = mm.member_id
        where v.on_day >= mine.started_on
     )
     update memberships ms
        set first_checkin_at = ((select min(on_day) from visits where visits.id = ms.id)::timestamp at time zone 'America/Chicago')
       from mine
      where ms.id = mine.id and not exists (select 1 from visits where visits.id = ms.id and visits.on_day = $2::date)`,
    [memberId, day],
  );
}
