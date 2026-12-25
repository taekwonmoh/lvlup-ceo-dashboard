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

/** How far before the start a file has to reach, so it is not one with only the newest days in it. */
export const FILE_GOES_BACK_DAYS = 31;

/**
 * SQL: the files of one school that hold every payment from a month before `startOn` up to the day
 * they were made: the moment each was loaded, and the day it was made when somebody said so. A
 * load command's file and a payment history file are one kind of thing here. A file counts by its
 * own payments: a load without a payment file, or with only the newest days in it, says nothing
 * about the days it left out.
 */
const wholeFilesSql = (school: string, startOn: string) => `(
  select r.finished_at as loaded_at, r.summary->>'exportedOn' as made_on,
         -- Every payment row came in, or somebody looked up the ones that did not. An older load did not count them.
         coalesce((r.summary->>'paymentsSkipped')::int <= coalesce((r.summary->>'paymentRowsChecked')::int, 0), false) as complete
    from import_runs r
   where r.source = 'gymdesk-full-export' and r.status = 'ok' and r.summary->>'school' = ${school}
     and r.summary->>'firstPaymentOn' <= (${startOn} - ${FILE_GOES_BACK_DAYS})::text
  union all
  select h.merged_at, h.exported_on::text,
         h.row_count > 0 and h.not_loaded = '[]'::jsonb
         -- A date filter was left on: the CRM knows of a payment the file should have had.
         and not exists (select 1 from imported_payments xp where xp.location_id = h.location_id and xp.paid_on < h.exported_on and ${gymdeskTriedSql('xp')}
                           and xp.paid_on > (select max(hr.paid_on) from gymdesk_history_rows hr where hr.load_id = h.id))
    from gymdesk_history_loads h
   where h.location_id = ${school} and h.source = 'payments' and h.merged_at is not null and h.first_on <= ${startOn} - ${FILE_GOES_BACK_DAYS})`;

/**
 * SQL: every GymDesk payment from before `startOn` is known here. It takes one file that goes back
 * a month before the start (wholeFilesSql), was loaded without leaving a payment row out, and was
 * made on the start date or later. Two things say when it was made:
 *
 * 1. It brought a payment GymDesk tried on the start date or later. One from the day before does
 *    not do: more could be taken that afternoon. A row has the moment of the file that wrote it.
 * 2. A person said which day it was made (--exported-on), because a small school can go days
 *    without a payment. The day of the load says nothing: the file may be a week older. And no
 *    payment may still be waiting for a day between the newest one and the start: GymDesk had not
 *    come to it when the file was made.
 */
export const gymdeskLoadedSql = (school: string, startOn: string, on: string) => `(exists (
  select 1 from ${wholeFilesSql(school, startOn)} f
   where f.complete
     and (exists (select 1 from imported_payments tp where tp.location_id = ${school} and tp.imported_at = f.loaded_at
                    and tp.paid_on between ${startOn} and ${on} and ${gymdeskTriedSql('tp')})
      or (f.made_on between (${startOn})::text and (${on})::text
          and not exists (select 1 from imported_payments wp where wp.location_id = ${school} and lower(wp.status) in ('scheduled', 'upcoming')
                            and wp.paid_on < ${startOn} and wp.paid_on > coalesce(${newestTriedSql(school, on)}, '-infinity'::date))))))`;
