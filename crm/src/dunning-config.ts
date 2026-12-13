/**
 * Configurable failed-payment retry schedule.
 *
 * The Worker vars are the config:
 *   BILLING_RETRY_DAYS   comma-separated day offsets from the first decline.
 *                        Suggested default: 3,7 (retry on day 3 and day 7).
 *   BILLING_NOTICE_ON    which declines email the family. Suggested default:
 *                        first,final (the first decline and the last one).
 *
 * Those strings are also the fallback when a var is unset, so a missing var
 * still uses the suggested schedule. The charge run uses this schedule only
 * when PAYMENT_DUNNING_ENABLED is exactly "1". Otherwise it keeps the single
 * retry in BILLING_DECLINE_RETRY_DELAY.
 *
 * Notices are not sent from this module.
 */
import { addDays } from './holds.ts';
import { parseRetryDelay, declineFollowUp, type FollowUp } from './billing-rules.ts';

export const BILLING_RETRY_DAYS_DEFAULT = '3,7';
export const BILLING_NOTICE_ON_DEFAULT = 'first,final';

export type RetrySchedule = {
  /** Day offsets from the first decline, in order. [3, 7] retries on day 3 then day 7. */
  days: number[];
  noticeFirst: boolean;
  noticeFinal: boolean;
};

export type DeclinePlan = {
  action: 'retry_now' | 'retry_later' | 'flag_staff';
  retryOn: string | null;
  reason: string | null;
  /** Which family notice this decline should send. Middle retries are none. */
  notice: 'first' | 'final' | 'none';
  /** Date of the first decline. Later retries stay anchored to it. */
  anchor: string;
  /** Automatic retries already submitted before this failure. Stored as-is. */
  retriesDone: number;
};

export function paymentDunningEnabled(env: { PAYMENT_DUNNING_ENABLED?: string } | undefined): boolean {
  return env?.PAYMENT_DUNNING_ENABLED === '1';
}

/** Parse "3,7" into [3, 7]. Empty, junk, or out-of-range tokens are dropped. */
export function parseRetryDays(raw: string | null | undefined): number[] {
  const text = String(raw == null || String(raw).trim() === '' ? BILLING_RETRY_DAYS_DEFAULT : raw);
  const days: number[] = [];
  for (const part of text.split(',')) {
    const match = part.trim().toLowerCase().match(/^(\d{1,2})d?$/);
    if (!match) continue;
    const n = Number(match[1]);
    if (n < 0 || n > 60) continue;
    if (days.length && n <= days[days.length - 1]) continue;
    days.push(n);
  }
  return days.length ? days : [3, 7];
}

export function parseNoticeOn(raw: string | null | undefined): { noticeFirst: boolean; noticeFinal: boolean } {
  const text = String(raw == null || String(raw).trim() === '' ? BILLING_NOTICE_ON_DEFAULT : raw).toLowerCase();
  const parts = new Set(text.split(',').map(part => part.trim()).filter(Boolean));
  return {
    noticeFirst: parts.has('first') || parts.has('1'),
    noticeFinal: parts.has('final') || parts.has('last'),
  };
}

export function retryScheduleFromEnv(env: {
  BILLING_RETRY_DAYS?: string;
  BILLING_NOTICE_ON?: string;
} | undefined): RetrySchedule {
  const notices = parseNoticeOn(env?.BILLING_NOTICE_ON);
  return {
    days: parseRetryDays(env?.BILLING_RETRY_DAYS),
    noticeFirst: notices.noticeFirst,
    noticeFinal: notices.noticeFinal,
  };
}

/**
 * What to do after a decline.
 *
 * `retriesDone` is how many automatic retries were already submitted before
 * this failure (0 on the first decline). The next offset is schedule.days[retriesDone],
 * measured from the first decline, not from today.
 */
export function scheduleAfterDecline(input: {
  retriesDone: number;
  declinedOn: string;
  firstFailedOn?: string | null;
  schedule: RetrySchedule;
}): DeclinePlan {
  const retriesDone = Math.max(0, Math.floor(Number(input.retriesDone) || 0));
  const anchor = input.firstFailedOn || input.declinedOn;
  const nextOffset = input.schedule.days[retriesDone];
  if (nextOffset == null) {
    return {
      action: 'flag_staff',
      retryOn: null,
      reason: 'retry_exhausted',
      notice: input.schedule.noticeFinal ? 'final' : 'none',
      anchor,
      retriesDone,
    };
  }
  const retryOn = addDays(anchor, nextOffset);
  return {
    action: nextOffset === 0 ? 'retry_now' : 'retry_later',
    retryOn,
    reason: null,
    notice: retriesDone === 0 && input.schedule.noticeFirst ? 'first' : 'none',
    anchor,
    retriesDone,
  };
}

/**
 * One plan for both engines. The dunning flag selects the configurable
 * schedule. Off keeps the single BILLING_DECLINE_RETRY_DELAY retry.
 */
export function declinePlan(input: {
  dunningEnabled: boolean;
  retriesDone: number;
  declinedOn: string;
  firstFailedOn?: string | null;
  legacyDelay: { days: number | null; invalid: boolean };
  schedule: RetrySchedule;
}): DeclinePlan {
  if (!input.dunningEnabled) {
    const follow: FollowUp = declineFollowUp({
      automaticRetries: input.retriesDone,
      delay: input.legacyDelay,
      declinedOn: input.declinedOn,
    });
    if (follow.action === 'flag_staff') {
      return {
        action: 'flag_staff',
        retryOn: null,
        reason: follow.reason,
        notice: 'none',
        anchor: input.declinedOn,
        retriesDone: input.retriesDone,
      };
    }
    return {
      action: follow.action,
      retryOn: follow.retryOn,
      reason: null,
      notice: 'none',
      anchor: input.declinedOn,
      retriesDone: input.retriesDone,
    };
  }
  return scheduleAfterDecline({
    retriesDone: input.retriesDone,
    declinedOn: input.declinedOn,
    firstFailedOn: input.firstFailedOn,
    schedule: input.schedule,
  });
}

export function legacyDelayFromEnv(env: { BILLING_DECLINE_RETRY_DELAY?: string } | undefined) {
  return parseRetryDelay(env?.BILLING_DECLINE_RETRY_DELAY);
}
