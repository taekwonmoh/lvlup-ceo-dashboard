/**
 * Frozen members do not check in or book unless a staff override is on the hold
 * or the staff member passes one for this visit. No charge and no message.
 * A hold from a family is about LVLUP, so a student who is also in Go Ninja keeps those classes.
 */
import { CrmError } from './errors.ts';
import { goNinjaVisitSql } from './go-ninja.ts';
import type { Sql } from './query.ts';

export type FreezeGate = { frozen: boolean; checkinOverride: boolean };

/** locationId: where the class or visit is. */
export async function membershipFrozenOn(db: Sql, memberId: string, on: string, locationId?: string | null): Promise<FreezeGate> {
  const found = await db.query(
    `/* hold-window */
     select count(*)::int as n,
            coalesce(bool_or(coalesce(f.checkin_override, false)), false) as checkin_override
       from holds h
       join membership_members mm on mm.membership_id = h.membership_id
       left join membership_freezes f on f.hold_id = h.id
      where mm.member_id = $1
        and h.status in ('active', 'approved')
        and not (h.family_hold_id is not null and ${goNinjaVisitSql('$1::uuid', '$3::text')})
        and h.start_on <= $2::date
        and (h.end_on is null or h.end_on >= $2::date)`,
    [memberId, on, locationId || null],
  );
  const n = Number(found.rows[0]?.n || 0);
  return { frozen: n > 0, checkinOverride: found.rows[0]?.checkin_override === true };
}

export function holdBlocksVisit(gate: FreezeGate, staffOverride: boolean): boolean {
  if (!gate.frozen) return false;
  if (gate.checkinOverride) return false;
  if (staffOverride) return false;
  return true;
}

/** Nobody tests or takes a private lesson while on hold. Asked before a family signs up or pays. Other events are fine. */
export async function refuseEventOnHold(db: Sql, member: { id: string; name: string }, event: { type: unknown; firstDay: unknown; lesson: boolean; locationId?: string | null }): Promise<void> {
  const test = String(event.type || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'belt_test';
  if (!event.firstDay || !(event.lesson || test)) return;
  if (holdBlocksVisit(await membershipFrozenOn(db, member.id, String(event.firstDay), event.locationId), false)) {
    throw new CrmError(409, 'on_hold', `${member.name} is on hold that day and cannot ${event.lesson ? 'take a private lesson' : 'test'}. Nothing was booked.`);
  }
}

export function staffOverrideRequested(body: Record<string, unknown> | null | undefined): boolean {
  if (!body) return false;
  const value = body.checkinOverride ?? body.checkin_override;
  return value === true || value === 'true' || value === 1 || value === '1';
}
