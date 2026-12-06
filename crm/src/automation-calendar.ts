/**
 * Calendar / date-anchored automation triggers — the pure "which members fire a calendar
 * trigger today" evaluator that a daily scan feeds into the existing automation engine.
 *
 * It turns member date facts (birth date, membership start, membership end) into
 * AutomationInput events for the `birthday`, `anniversary`, and `membership_ending`
 * triggers. It is PURE — no DB, no I/O, no delivery. The caller runs each event through
 * the engine's dry-run path, which stays gated by AUTOMATION_DELIVERY_ENABLED, so nothing
 * is ever sent or charged here. (`payment_failed` is event-driven from billing, not a
 * calendar trigger, so it is not produced here.)
 */
export type CalendarSubject = {
  memberId: string;
  familyId?: string | null;
  locationId: string;
  firstName?: string | null;
  birthDate?: string | null;    // yyyy-mm-dd
  startedOn?: string | null;    // membership anchor_on (yyyy-mm-dd)
  endsOn?: string | null;       // membership ends_on (yyyy-mm-dd)
};

export type CalendarInput = {
  trigger: 'birthday' | 'anniversary' | 'membership_ending';
  locationId: string;
  memberId: string;
  familyId: string | null;
  context: { first_name?: string };
  /** For membership_ending: how many days until the membership ends. */
  daysUntil?: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

function parts(iso: string | null | undefined): { y: number; m: number; d: number } | null {
  if (!iso || !ISO.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  return { y, m, d };
}

/** Whole days from `fromIso` (midnight UTC) to `toIso` (midnight UTC). */
export function daysBetween(fromIso: string, toIso: string): number | null {
  const a = parts(fromIso), b = parts(toIso);
  if (!a || !b) return null;
  const ta = Date.UTC(a.y, a.m - 1, a.d), tb = Date.UTC(b.y, b.m - 1, b.d);
  return Math.round((tb - ta) / DAY_MS);
}

export const DEFAULT_ENDING_OFFSETS = [30, 14, 7, 1] as const;

/**
 * The calendar automation events that fire on `todayIso` for these subjects. Birthday and
 * anniversary fire on the matching month+day (anniversary only once at least a year has
 * passed). membership_ending fires when the days remaining is exactly one of the reminder
 * offsets. Each subject can fire more than one trigger on the same day.
 */
export function calendarTriggerInputs(
  todayIso: string,
  subjects: CalendarSubject[],
  endingOffsets: readonly number[] = DEFAULT_ENDING_OFFSETS,
): CalendarInput[] {
  const today = parts(todayIso);
  if (!today) return [];
  const offsets = new Set(endingOffsets);
  const out: CalendarInput[] = [];

  for (const s of subjects) {
    if (!s.locationId || !s.memberId) continue;
    const ctx = { first_name: s.firstName || undefined };
    const base = { locationId: s.locationId, memberId: s.memberId, familyId: s.familyId ?? null, context: ctx };

    const b = parts(s.birthDate);
    if (b && b.m === today.m && b.d === today.d) {
      out.push({ ...base, trigger: 'birthday' });
    }

    const a = parts(s.startedOn);
    if (a && a.m === today.m && a.d === today.d && a.y < today.y) {
      out.push({ ...base, trigger: 'anniversary' });
    }

    if (s.endsOn) {
      const left = daysBetween(todayIso, s.endsOn);
      if (left != null && left >= 0 && offsets.has(left)) {
        out.push({ ...base, trigger: 'membership_ending', daysUntil: left });
      }
    }
  }
  return out;
}
