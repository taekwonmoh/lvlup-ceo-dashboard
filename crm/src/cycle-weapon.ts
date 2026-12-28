/**
 * The weapon of the cycle, for the front of the family Pro Shop.
 *
 * The owner names it on the cycle: curriculum_cycles.shop_weapon_category holds the exact Pro Shop
 * category, for example 'Weapons - Ssahng Nat (Kama/Sickle)'. Empty means no weapon is named.
 * GET /v1/shop/catalog sends it as cycleWeapon: { category, startsOn } or null, and the family
 * app decides what to show. A category no item has is still sent.
 *
 * Go Ninja does not follow these cycles. The app shows nothing there.
 */
import { chicagoToday } from './dates.ts';
import type { Sql } from './query.ts';

export type CycleWeaponRow = {
  /** YYYY-MM-DD. */
  startOn: string;
  /** Last belt-test day. Only the last cycle on the list needs it. */
  testOn?: string | null;
  /** The Pro Shop category. Empty or null when the owner has not named one. */
  weapon?: string | null;
};

export type CycleWeapon = { category: string; startsOn: string };

/** The next cycle's weapon is shown this many days before that cycle starts. */
export const WEAPON_DAYS_AHEAD = 14;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayNumber = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
};
const named = (row: CycleWeaponRow | undefined): CycleWeapon | null => {
  const category = typeof row?.weapon === 'string' ? row.weapon.trim() : '';
  return row && category ? { category, startsOn: row.startOn } : null;
};

/**
 * The weapon to show on a day (a calendar day in America/Chicago).
 *
 * A cycle runs from its start to the day before the next cycle on the list starts, the same rule
 * as crm/ui/cycles.js. The last cycle on the list has no next start, so it runs to its last test
 * day and no longer. When the next cycle starts in 14 days or fewer and has a weapon, that one is
 * shown. Otherwise the running cycle's weapon is shown. Null when neither has one.
 */
export function cycleWeaponOn(rows: readonly CycleWeaponRow[], today: string): CycleWeapon | null {
  if (!DAY.test(today)) return null;
  const list = rows.filter(row => row && DAY.test(String(row.startOn))).sort((a, b) => a.startOn.localeCompare(b.startOn));
  const next = list.find(row => row.startOn > today);
  if (next && dayNumber(next.startOn) - dayNumber(today) <= WEAPON_DAYS_AHEAD) {
    const early = named(next);
    if (early) return early;
  }
  const running = list.filter(row => row.startOn <= today).pop();
  if (!running) return null;
  // Nothing says when the last cycle on the list ends, other than its test.
  if (!next && !(running.testOn && DAY.test(running.testOn) && today <= running.testOn)) return null;
  return named(running);
}

/**
 * Reads the cycles and answers for today. Never throws: a database that has no such column yet
 * (migration 273 has not run), no such table, or any other trouble answers null.
 * to_jsonb() is how a missing column reads as empty and not as an error.
 */
export async function readCycleWeapon(db: Pick<Sql, 'query'>, today: string = chicagoToday()): Promise<CycleWeapon | null> {
  try {
    const found = await db.query(
      `select c.start_on::text as start_on, c.test_on::text as test_on, to_jsonb(c) ->> 'shop_weapon_category' as weapon
         from curriculum_cycles c order by c.start_on`,
    );
    const rows = (found?.rows || []).map(row => ({
      startOn: String(row.start_on || ''), testOn: row.test_on == null ? null : String(row.test_on), weapon: row.weapon == null ? null : String(row.weapon),
    }));
    return cycleWeaponOn(rows, today);
  } catch {
    return null;
  }
}

/** The answer when it is ready, or null when it is not ready in `ms`. Never throws. */
export function orNullAfter<T>(asked: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), ms);
    asked.then(
      value => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}
