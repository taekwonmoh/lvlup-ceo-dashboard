/**
 * "You earned a free tuition payment": the one email about family referral links. Built, and OFF.
 *
 * It goes out only when the referral switch is on AND family_referral_settings.email_from is set. No
 * screen sets it: the owner reads the wording first. A reward earned before that moment is never
 * emailed later, so turning it on sends nothing about the past. Each reward is emailed once at most,
 * to the parent who pays, and only while its free payment is on a bill. It names no friend.
 *
 * Where two parents each pay a part, each one who pays something of that bill gets an email of their own.
 * It names no amount and not the other parent.
 */
import { daysText, referralSetting } from './family-referrals.ts';
import { loadPayer } from './family-payer.ts';
import { paysSome, separatePayers } from './payer-scope.ts';
import { accountEmailDeps, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import type { SqlPool } from './query.ts';
import { schoolSender } from './school-senders.ts';
import { formatMoney, sendReferralReward } from './transactional.ts';

export type EarnedWords = { firstName: string; school: string; days: string[]; /** Set when a bill for many months is only partly free. */ offCents: number | null; /** The same, for one of two parents who each pay a part: the amount is the whole bill's, so it is not told. */ part?: boolean };

export function earnedEmail(words: EarnedWords): { subject: string; text: string } {
  const many = words.days.length > 1;
  const what = words.part ? `Part of your tuition on ${daysText(words.days)} is free.` : words.offCents ? `${formatMoney(words.offCents)} comes off your tuition on ${daysText(words.days)}.` : many ? `Your tuition payments on ${daysText(words.days)} are free.` : `Your tuition on ${daysText(words.days)} is free.`;
  return {
    subject: words.offCents || words.part ? 'You earned a free month of tuition' : many ? `You earned ${words.days.length} free tuition payments` : 'You earned a free tuition payment',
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
            json_agg(json_build_object('dueOn', p.due_on, 'cents', p.cents, 'part', p.cents < s.amount_cents, 'memberIds', array(select mm.member_id::text from membership_members mm where mm.membership_id = s.membership_id order by 1)) order by p.due_on) as bills,
            exists (select 1 from payment_splits x where x.family_id = a.referrer_family_id) as split,
            exists (select 1 from transactional_messages t where t.kind = 'referral_reward' and starts_with(t.idempotency_key, 'referral-reward:' || a.id || ':') and t.status = 'sent') as told,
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
    const school = schoolSender(String(row.school))?.name || 'LVLUP Martial Arts';
    const send = async (email: string | null, key: string, words: EarnedWords) => {
      if (email && (await sendReferralReward(accountEmailDeps(followUp, db), { email, locationId: String(row.school), idempotencyKey: `referral-reward:${key}`, ...earnedEmail(words) })).status === 'sent') earnedEmails += 1;
    };
    const payers = await separatePayers(db, String(row.family));
    for (const scope of payers) {
      const bills = (row.bills as Array<{ dueOn: string; cents: number; part: boolean; memberIds: string[] }>).filter(bill => paysSome(scope, bill.memberIds, bill.cents, bill.dueOn));
      if (!bills.length) continue;
      const who = (await pool.query(`select first_name from guardians where id = $1`, [scope.guardianId])).rows[0];
      await send((await loadPayer(db, String(row.family), { payerGuardianId: scope.guardianId })).email, `${row.id}:${scope.guardianId}`,
        { firstName: String(who?.first_name || '').trim(), school, days: bills.map(bill => bill.dueOn), offCents: null, part: bills.some(bill => bill.part) });
    }
    // Two parents who shared the bills when it was earned were told then.
    if (payers.length || row.told) continue;
    await send((await loadPayer(db, String(row.family))).email, String(row.id), {
      firstName: String(row.first_name || '').trim(), school, days: row.days as string[], offCents: row.part && !row.split ? Number(row.cents) : null, part: row.part === true && row.split === true,
    });
  }
  return { earnedEmails };
}
