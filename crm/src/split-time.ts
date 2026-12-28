/**
 * Time to agree to a split bill. Staff can give both payers a last day to agree. Whoever adds a
 * card or bank account and agrees by then is charged their own share of the first bill the next
 * morning. Until then that share is not late, and nobody has to do anything about it.
 *
 * This file imports nothing, because statements in many files are built from it when they load.
 */

/** The last day this payer can agree to this bill and still be charged for it by itself. Null: no time was given for it, or the split changed or ended since, so there is nothing left to agree to. */
export const agreeByFor = (terms: { chargeBy: string | null; endsOn: string | null }, dueOn: string): string | null => (terms.chargeBy && !terms.endsOn && dueOn <= terms.chargeBy ? terms.chargeBy : null);

/** Only these two are what the time is for. */
export const CAN_STILL_AGREE = new Set<string | null>(['share_no_method', 'share_not_agreed']);

/** SQL: the last day to agree to a share nobody tried yet, or null. x is the share and i its bill. */
export const agreeBySql = `(select ps.charge_by from payment_splits ps where ps.id = x.split_id and ps.ends_on is null and i.bill_date <= ps.charge_by
    and x.status = 'due' and x.attempt_count = 0 and not x.needs_staff and (x.reason is null or x.reason in ('share_no_method', 'share_not_agreed')))`;

/**
 * SQL: that share is not late, and nobody has to do anything. `day` is today. One who agrees on the
 * last day is charged the morning after, so that morning still counts.
 */
export const stillInTimeSql = (day: string) => `coalesce(${day} <= ${agreeBySql} + 1, false)`;
