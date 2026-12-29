/**
 * "Welcome to the Athlete Development Program": the one email about an upgrade. Built, and OFF.
 *
 * It goes out only when the upgrade_welcome_email switch is on AND upgrade_settings.welcome_from is
 * set AND the Worker's email switch is on. No screen sets that date: the owner reads the wording
 * first. An upgrade whose class access started before that date is never emailed later, so turning
 * it on sends nothing about the past.
 *
 * One email per upgrade to each parent of the student, on the first morning on or after the day
 * class access starts. Only for a student who is new to the Athlete Development Program or to Tiger
 * Leaders. Never for a Tiger Leader who moves to ADP, for Legacy, for two bills put on one, or for a
 * year paid in full. It names no price and no amount, and it charges nothing.
 *
 * welcome_sent_at is set by the statement that picks the upgrade, so two runs at once pick different
 * ones. It means "handled", also when the family has no address to write to. When the mail service
 * did not take the email, the mark is taken off again and the next morning tries once more. Each
 * parent's email has its own key in transactional_messages, so one that went out is never sent twice.
 */
import { isMadeUpEmail } from './email-send.ts';
import { featureOn } from './feature-flags.ts';
import { accountEmailDeps, type FollowUpDeps } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import type { SqlPool } from './query.ts';
import { SCHOOL_SENDERS, schoolSender } from './school-senders.ts';
import { sendUpgradeWelcome } from './transactional.ts';
import { IN_FORCE_SQL } from './upgrade-rules.ts';

export type WelcomeWords = { firstName: string; studentName: string; schoolName: string; kind?: string };

export function upgradeWelcomeEmail(words: WelcomeWords): { subject: string; text: string } {
  const student = words.studentName.trim() || 'Your student';
  const program = words.kind === 'tiger_leaders' ? 'Tiger Leaders' : 'the Athlete Development Program';
  return {
    subject: `Welcome to ${program}`,
    text: [
      words.firstName.trim() ? `Hi ${words.firstName.trim()},` : 'Hi,', '',
      `Welcome to ${program}. We are glad ${student} is part of it.`, '',
      `${student} gets two free items with this upgrade.`, '',
      'A free embroidered uniform. It usually takes 2 to 4 weeks to arrive.', '',
      'A free Dragon combat weapon. Ask at the front desk if it is in stock. If it is, you can take it home right away.', '',
      'Questions? Reply to this email or ask at the front desk.', '',
      'See you in class,',
      `LVLUP Martial Arts ${words.schoolName.trim()}`.trim(),
    ].join('\n'),
  };
}

/** "LVLUP Waunakee" signs as "LVLUP Martial Arts Waunakee". */
export const welcomeSchoolName = (locationId: string): string => (schoolSender(locationId)?.name || '').replace(/^LVLUP\s+/, '');

const LVLUP_SCHOOLS = SCHOOL_SENDERS.filter(school => school.brand === 'lvlup').map(school => school.id as string);
const LATE_MS = 60_000;
const MOST = 200;
const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);

type Parent = { key: string; firstName: string; emails: string[] };

/** Each parent of the student with an address somebody reads. An adult with no parent on file gets it themselves. No address is used twice. */
async function parentsOf(pool: SqlPool, memberId: string): Promise<{ student: string; parents: Parent[] }> {
  const row = (await pool.query(
    `select m.first_name, to_jsonb(m)->>'email' as email,
            exists (select 1 from guardian_families gf where gf.family_id = m.family_id) as has_parents,
            coalesce((select json_agg(json_build_object('id', g.id, 'first', g.first_name, 'email', g.email, 'second', g.secondary_email)
                                      order by (gf.role = 'payer') desc, g.created_at, g.id)
                        from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id), '[]'::json) as guardians
       from members m where m.id = $1`, [memberId],
  )).rows[0];
  if (!row) return { student: '', parents: [] };
  const student = String(row.first_name || '').trim();
  const seen = new Set<string>();
  const real = (list: unknown[]): string[] => {
    const out: string[] = [];
    for (const value of list) {
      const email = String(value ?? '').trim();
      if (!email || isMadeUpEmail(email) || seen.has(email.toLowerCase())) continue;
      seen.add(email.toLowerCase());
      out.push(email);
    }
    return out;
  };
  const parents: Parent[] = [];
  for (const g of row.guardians as Array<{ id: string; first: string | null; email: string | null; second: string | null }>) {
    const emails = real([g.email, g.second]);
    if (emails.length) parents.push({ key: String(g.id), firstName: String(g.first || '').trim(), emails });
  }
  if (!row.has_parents) {
    const emails = real([row.email]);
    if (emails.length) parents.push({ key: 'self', firstName: student, emails });
  }
  return { student, parents };
}

/** The upgrade is still in force, for the row named x. The same test the upgrade payments use. */
const STILL_IN = IN_FORCE_SQL.replace(/\bu\./g, 'x.');

/**
 * The morning job. `today` is the school day, as YYYY-MM-DD. While it is off it asks for one row at
 * most and changes nothing. It never throws for one family: an email that fails is tried again the
 * next morning, and the rest still go out.
 */
export async function sendUpgradeWelcomes(pool: SqlPool, followUp: FollowUpDeps | undefined, today: string): Promise<{ welcomeEmails: number; off?: true }> {
  const off = { welcomeEmails: 0, off: true as const };
  if (!isDay(today) || followUp?.env?.EMAIL_DELIVERY_ENABLED !== '1') return off;
  if (!(await featureOn(pool, 'upgrade_welcome_email'))) return off;
  let from: unknown;
  try {
    // A database from before 281 or before 279 has nothing to send.
    const row = (await pool.query(
      `select to_regclass('public.membership_upgrades') is not null as upgrades,
              case when to_regclass('public.upgrade_settings') is not null then (select to_jsonb(s)->>'welcome_from' from upgrade_settings s where s.id) end as welcome_from`,
    )).rows[0];
    if (!row?.upgrades) return off;
    from = row.welcome_from;
  } catch {
    return off;
  }
  if (!isDay(from)) return off;

  const db = pool as unknown as Queryable;
  const until = Date.now() + LATE_MS;
  const tried: string[] = [];
  let welcomeEmails = 0;
  while (tried.length < MOST && Date.now() <= until) {
    // Picking the upgrade and marking it is one statement. A second run skips a row this one holds.
    const row = (await pool.query(
      `update membership_upgrades u set welcome_sent_at = now()
        where u.id = (select x.id from membership_upgrades x
                       where x.kind in ('adp', 'tiger_leaders') and x.state in ('waiting', 'active') and x.welcome_sent_at is null
                         and x.access_on <= $1::date and x.access_on >= $2::date
                         -- Never to a family whose membership ended, whose change was taken back, or whose student is back on another plan.
                         and ${STILL_IN}
                         and x.location_id = any($3::text[]) and not (x.id::text = any($4::text[]))
                       order by x.access_on, x.created_at, x.id limit 1 for update skip locked)
          and u.welcome_sent_at is null
        returning u.id::text as id, u.member_id::text as member_id, u.location_id, u.kind`,
      [today, from, LVLUP_SCHOOLS, tried],
    )).rows[0];
    if (!row) break;
    tried.push(String(row.id));
    let again = false;
    try {
      const { student, parents } = await parentsOf(pool, String(row.member_id));
      for (const parent of parents) {
        const out = await sendUpgradeWelcome(accountEmailDeps(followUp, db), {
          emails: parent.emails, locationId: String(row.location_id), idempotencyKey: `upgrade-welcome:${row.id}:${parent.key}`,
          ...upgradeWelcomeEmail({ firstName: parent.firstName, studentName: student, schoolName: welcomeSchoolName(String(row.location_id)), kind: String(row.kind) }),
        });
        if (out.status === 'sent') welcomeEmails += 1;
        // The mail service did not take it. Nothing went out for this parent, so tomorrow tries again.
        else if (out.status === 'failed' || out.status === 'disabled') again = true;
      }
    } catch {
      // The family could not be read. Nothing was sent, so tomorrow tries again.
      again = true;
    }
    if (again) await pool.query(`update membership_upgrades set welcome_sent_at = null where id = $1`, [row.id]).catch(() => undefined);
  }
  return { welcomeEmails };
}
