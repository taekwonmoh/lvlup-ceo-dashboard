/**
 * What the rest of the CRM reads from the Settings area.
 *
 * A section with no saved row returns null, and the caller keeps doing what it
 * did before Settings existed.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';

export type SavedSection = 'booking' | 'memberships';

export async function savedSettings(db: Sql, locationId: string, section: SavedSection): Promise<Record<string, unknown> | null> {
  const found = await db.query(
    `select saved from school_settings where location_id = $1 and section = $2`,
    [locationId, section],
  );
  const saved = found.rows[0]?.saved;
  return saved && typeof saved === 'object' ? saved as Record<string, unknown> : null;
}

/** Days of written notice before a cancellation, or the fallback when the school never saved one. */
export async function cancelNoticeDays(db: Sql, locationId: string, fallback: number): Promise<number> {
  const days = (await savedSettings(db, locationId, 'memberships'))?.cancelNoticeDays;
  return typeof days === 'number' ? days : fallback;
}

/** Holds families place themselves. Off until the school turns it on. */
export const FAMILY_HOLD_DEFAULTS = {
  familyHolds: false,
  familyHoldMinMonths: 1,
  familyHoldMaxDays: 70,
  familyHoldNoticeDays: 7,
  familyHoldsPerYear: 1,
  /** Where families write about holds and cancelling. Null: the school's own reply address, when one is set up. */
  familyEmail: null as string | null,
};

const dayNumber = (iso: string) => Math.round(Date.parse(iso + 'T00:00:00Z') / 86_400_000);

/**
 * Refuse a hold that is longer than the school allows, or one more than it allows
 * in twelve months. A school that never saved a limit has none. A hold that was
 * voided, or ended before its first day, never happened and is not counted. Rows
 * that overlap are one hold: the members pipeline used to add a row on every edit.
 */
export async function assertHoldLimits(db: Sql, input: {
  membershipId: string;
  locationId: string;
  startOn: string;
  endOn: string | null;
  /** The hold being edited, so it is not counted against itself. */
  exceptHoldId?: string | null;
}): Promise<void> {
  const saved = await savedSettings(db, input.locationId, 'memberships');
  const maxDays = saved?.holdMaxDays;
  if (typeof maxDays === 'number') {
    const days = input.endOn ? dayNumber(input.endOn) - dayNumber(input.startOn) + 1 : Infinity;
    if (days > maxDays) {
      throw new CrmError(409, 'hold_too_long', `This school allows a hold of up to ${maxDays} days. Pick ${input.endOn ? 'an earlier' : 'an'} end date.`);
    }
  }
  const maxCount = saved?.holdsPerYear;
  if (typeof maxCount === 'number') {
    const found = await db.query(
      `with taken as (
         select h.id, h.start_on, h.end_on from holds h
          where h.membership_id = $1 and h.status in ('approved', 'active', 'ended')
            and h.start_on > $2::date - interval '1 year' and h.start_on < $2::date + interval '1 year'
            and ($3::uuid is null or h.id <> $3::uuid)
            and not exists (
              select 1 from membership_freezes f
               where f.hold_id = h.id
                 and (f.status = 'cancelled'
                   or (f.status = 'ended' and (f.updated_at at time zone 'America/Chicago')::date < h.start_on)))
       )
       select count(*)::int as n from taken t
        where not exists (
          select 1 from taken e
           where (e.start_on, e.id) < (t.start_on, t.id)
             and (e.start_on = t.start_on or e.end_on is null or e.end_on > t.start_on))`,
      [input.membershipId, input.startOn, input.exceptHoldId || null],
    );
    if (Number(found.rows[0]?.n || 0) >= maxCount) {
      throw new CrmError(409, 'hold_limit', maxCount === 1
        ? 'This school allows one hold in twelve months, and this membership already had one.'
        : `This school allows ${maxCount} holds in twelve months, and this membership already had ${maxCount}.`);
    }
  }
}

export type SettingsChange = { key: string; from: unknown; to: unknown };

/** The keys whose value differs. A key missing on one side reads as null. */
export function settingsDiff(before: Record<string, unknown>, after: Record<string, unknown>): SettingsChange[] {
  return Object.keys({ ...before, ...after })
    .map(key => ({ key, from: before[key] ?? null, to: after[key] ?? null }))
    .filter(row => JSON.stringify(row.from) !== JSON.stringify(row.to));
}

/** Append one history row. Nothing is written when nothing changed. */
export async function recordSettingsChange(client: Sql, input: {
  locationId: string | null;
  section: string;
  subject?: string | null;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  by: string | null;
}): Promise<SettingsChange[]> {
  const changes = settingsDiff(input.before, input.after);
  if (changes.length) {
    await client.query(
      `insert into school_settings_history (location_id, section, subject, changes, changed_by) values ($1, $2, $3, $4::jsonb, $5)`,
      [input.locationId, input.section, input.subject || null, JSON.stringify(changes), input.by],
    );
  }
  return changes;
}
