/**
 * "Welcome to the Athlete Development Program": the one email about an upgrade. Built, and OFF.
 *
 * It goes out only when the upgrade_welcome_email switch is on AND upgrade_settings.welcome_from is
 * set. No screen sets that date: the owner reads the wording first. An upgrade whose class access
 * started before that date is never emailed later, so turning it on sends nothing about the past.
 */
import type { FollowUpDeps } from './payment-followup.ts';
import type { SqlPool } from './query.ts';

export type WelcomeWords = { firstName: string; studentName: string; schoolName: string };

export function upgradeWelcomeEmail(words: WelcomeWords): { subject: string; text: string } {
  const student = words.studentName.trim() || 'Your student';
  return {
    subject: 'Welcome to the Athlete Development Program',
    text: [
      words.firstName.trim() ? `Hi ${words.firstName.trim()},` : 'Hi,', '',
      `Welcome to the Athlete Development Program. We are glad ${student} is part of it.`, '',
      `${student} gets two free items with this upgrade.`, '',
      'A free embroidered uniform. It usually takes 2 to 4 weeks to arrive.', '',
      'A free Dragon combat weapon. Ask at the front desk if it is in stock. If it is, you can take it home right away.', '',
      'Questions? Reply to this email or ask at the front desk.', '',
      'See you in class,',
      `LVLUP Martial Arts ${words.schoolName.trim()}`.trim(),
    ].join('\n'),
  };
}

/** The morning job. First commit: the off answer, so the daily job can be wired. */
export async function sendUpgradeWelcomes(pool: SqlPool, followUp: FollowUpDeps | undefined, today: string): Promise<{ welcomeEmails: number; off?: true }> {
  void pool; void followUp; void today;
  return { welcomeEmails: 0, off: true };
}
