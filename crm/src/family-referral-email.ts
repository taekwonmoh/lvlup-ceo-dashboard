/**
 * "You earned a free tuition payment": the one email about family referral links. Built, and OFF.
 *
 * It goes out only when the referral switch is on AND family_referral_settings.email_from is set. No
 * screen sets it: the owner reads the wording first. A reward earned before that moment is never
 * emailed later, so turning it on sends nothing about the past. Each reward is emailed once at most,
 * to the parent who pays, and only while its free payment is on a bill. It names no friend.
 */
import { daysText, referralSetting } from './family-referrals.ts';
import { loadPayer } from './family-payer.ts';
import { accountEmailDeps, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import type { SqlPool } from './query.ts';
import { schoolSender } from './school-senders.ts';
import { formatMoney, sendReferralReward } from './transactional.ts';

export type EarnedWords = { firstName: string; school: string; days: string[]; /** Set when a bill for many months is only partly free. */ offCents: number | null };

export function earnedEmail(words: EarnedWords): { subject: string; text: string } {
  const many = words.days.length > 1;
  const what = words.offCents ? `${formatMoney(words.offCents)} comes off your tuition on ${daysText(words.days)}.` : many ? `Your tuition payments on ${daysText(words.days)} are free.` : `Your tuition on ${daysText(words.days)} is free.`;
  return {
    subject: words.offCents ? 'You earned a free month of tuition' : many ? `You earned ${words.days.length} free tuition payments` : 'You earned a free tuition payment',
    text: [
      words.firstName ? `Hi ${words.firstName},` : 'Hi,', '',
      'A new student you sent us joined LVLUP, and their first tuition payment went through. Thank you for telling a friend about us.', '',
      what, '', 'There is nothing you need to do. You can see it on your account page: https://lvlupma.com/members', '', words.school,
    ].join('\n'),
  };
}

const LATE_MS = 60_000;

/** The morning job. Does nothing, and asks for nothing more than one row, while it is off. */
export async function sendEarnedEmails(pool: SqlPool, followUp: FollowUpDeps | undefined): Promise<{ earnedEmails: number }> {
  const from = (await pool.query(`select email_from from family_referral_settings where id = 1`)).rows[0]?.email_from;
  if (!from || followUp?.env?.EMAIL_DELIVERY_ENABLED !== '1' || !(await referralSetting(pool)).on) return { earnedEmails: 0 };
  const rows = (await pool.query(
    `select a.id::text as id, a.referrer_family_id::text as family, array_agg(p.due_on::text order by p.due_on) as days, min(s.location_id) as school, sum(p.cents)::int as cents, bool_or(p.cents < s.amount_cents) as part,
            (select g.first_name from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = a.referrer_family_id order by (gf.role = 'payer') desc, g.created_at, g.id limit 1) as first_name
       from family_referral_awards a join family_referral_payments p on p.award_id = a.id and p.state = 'placed' join imported_billing_schedules s on s.id = p.schedule_id
      where a.status = 'placed' and a.earned_at >= $1::timestamptz and not exists (select 1 from transactional_messages t where t.kind = 'referral_reward' and t.idempotency_key = 'referral-reward:' || a.id and t.status = 'sent')
      group by a.id order by a.earned_at, a.id limit 200`, [from],
  )).rows;
  const until = Date.now() + LATE_MS;
  let earnedEmails = 0;
  for (const row of rows) {
    if (Date.now() > until) break;
    const db = pool as unknown as Queryable;
    const { email } = await loadPayer(db, String(row.family));
    if (!email) continue;
    const words = earnedEmail({ firstName: String(row.first_name || '').trim(), school: schoolSender(String(row.school))?.name || 'LVLUP Martial Arts', days: row.days as string[], offCents: row.part ? Number(row.cents) : null });
    const { status } = await sendReferralReward(accountEmailDeps(followUp, db), { email, locationId: String(row.school), idempotencyKey: `referral-reward:${row.id}`, ...words });
    if (status === 'sent') earnedEmails += 1;
  }
  return { earnedEmails };
}
