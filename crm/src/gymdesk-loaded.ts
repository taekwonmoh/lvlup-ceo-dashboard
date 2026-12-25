/**
 * What proves that a school's GymDesk payments are loaded here, for the guard that keeps the CRM
 * from charging a bill GymDesk already collected.
 *
 * GymDesk lists payments it has not tried yet, years ahead, and ones it will never try. Neither
 * says anything about the day a file was made, so neither counts. When it is not certain, the
 * answer is no: a family that waits a day is better off than one that pays twice.
 */

/**
 * SQL: GymDesk really tried this payment, on that day. Not one that is scheduled or canceled, and
 * not a word nobody knows. "Pending" and "overdue" are also what GymDesk calls a payment that never
 * left, so those need the card network's number. A row dated after the day it was loaded had not
 * happened yet (paid early for a later month, for example), and does not start to count when its day comes.
 */
export const gymdeskTriedSql = (a: string) => `(${a}.paid_on <= (${a}.imported_at at time zone 'America/Chicago')::date
  and (lower(${a}.status) in ('paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged', 'refunded', 'partially refunded', 'declined', 'failed', 'void')
       or (lower(${a}.status) in ('pending', 'overdue') and btrim(coalesce(${a}.gateway_txn_ref, '')) <> '')))`;

/** SQL: the newest day GymDesk really tried a payment, of the ones loaded here. Null when there is none. */
export const newestTriedSql = (school: string, on: string) =>
  `(select max(np.paid_on) from imported_payments np where np.location_id = ${school} and np.paid_on <= ${on} and ${gymdeskTriedSql('np')})`;

const historyGoesBackSql = (h: string, startOn: string) => `(${h}.source = 'payments' and ${h}.merged_at is not null
  and ${h}.exported_on >= ${startOn} and ${h}.first_on <= ${startOn} - 31)`;

/**
 * SQL: every GymDesk payment from before `startOn` is known here. Either of these proves it:
 *
 * 1. A payment GymDesk tried on the start date or later. The file it came from was made then, so
 *    the days before are whole. One from the day before does not do: more could be taken that afternoon.
 *    A payment history file can be cut off at the front, so a payment that one wrote needs a file made
 *    since the start that goes back a month before it. The same for the history file in 2.
 * 2. A whole file made on the start date or later, because a small school can go days without a
 *    payment. Only when a person said which day it was made (--exported-on, or the payment history):
 *    the day of the load says nothing, the file may be a week older. And no payment may still be
 *    waiting for a day between the newest one and the start: GymDesk had not come to it when the
 *    file was made.
 */
export const gymdeskLoadedSql = (school: string, startOn: string, on: string) => `(
  exists (select 1 from imported_payments tp where tp.location_id = ${school} and tp.paid_on between ${startOn} and ${on} and ${gymdeskTriedSql('tp')}
            -- A row a history file wrote has the moment that file was merged.
            and (not exists (select 1 from gymdesk_history_loads tl where tl.location_id = ${school} and tl.merged_at = tp.imported_at)
                 or exists (select 1 from gymdesk_history_loads tb where tb.location_id = ${school} and ${historyGoesBackSql('tb', startOn)})))
  or exists (
    select 1 from (
        select r.summary->>'exportedOn' as made_on
          from import_runs r
         where r.source = 'gymdesk-full-export' and r.status = 'ok' and r.summary->>'school' = ${school}
        union all
        select h.exported_on::text from gymdesk_history_loads h
         where h.location_id = ${school} and ${historyGoesBackSql('h', startOn)} and h.row_count > 0 and h.not_loaded = '[]'::jsonb
           -- A date filter was left on: the CRM knows of a payment the file should have had.
           and not exists (select 1 from imported_payments xp where xp.location_id = h.location_id and xp.paid_on < h.exported_on and ${gymdeskTriedSql('xp')}
                             and xp.paid_on > (select max(hr.paid_on) from gymdesk_history_rows hr where hr.load_id = h.id))
      ) f
     where f.made_on >= (${startOn})::text and f.made_on <= (${on})::text
       and not exists (select 1 from imported_payments wp where wp.location_id = ${school} and lower(wp.status) in ('scheduled', 'upcoming')
                         and wp.paid_on < ${startOn} and wp.paid_on > coalesce(${newestTriedSql(school, on)}, '-infinity'::date))))`;
