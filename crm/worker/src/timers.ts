/** What each of the Worker's timers does. The times are in wrangler.jsonc. */
import { runAchievements } from '../../src/achievements.ts';
import { runAutoCheckins } from '../../src/auto-checkin.ts';
import { sendDayBeforeReminders } from '../../src/class-reminder-emails.ts';
import { continueBillingToday } from '../../src/daily-jobs.ts';
import type { DailyRunDeps } from '../../src/daily-recurring-billing.ts';
import { runDailyTimer, type TimerEvent } from '../../src/daily-timer.ts';
import { sendFamilyMail } from '../../src/family-account-mail.ts';
import { endOldRequests } from '../../src/family-links.ts';
import { runFirstClassFollowups } from '../../src/first-class-followups.ts';
import { runMemberAutomations } from '../../src/member-automations.ts';
import { runFirstClassMessages } from '../../src/first-class-messages.ts';
import { runLessonAlerts } from '../../src/lesson-alerts.ts';
import { deliverNewsletterBatch } from '../../src/newsletter-studio.ts';
import type { SqlPool } from '../../src/query.ts';
import type { CrmWorkerEnv } from './app.ts';

/**
 * Every 5 minutes: students with a reservation are checked in once class starts, and then the free
 * class messages whose time has come go out. Then jobs that each read their switch first and do
 * nothing while it is off: first-class follow-ups, newsletters whose time has come, messages to
 * private lesson instructors, emails about family accounts, and the class reminder for tomorrow that a
 * family asked for. Then, only when today's billing paused for time, the rest of those
 * charges continue. The 5-minute timer never starts the day's billing. Last, a few
 * students' badges are counted again (achievements.ts).
 */
export const AUTO_CHECKIN_CRON = '*/5 * * * *';

/** One of them going wrong must not stop the others. */
async function alone(event: string, job: () => Promise<void>): Promise<void> {
  try {
    await job();
  } catch (err) {
    console.error(JSON.stringify({ event, failed: true, error: err instanceof Error ? err.message.slice(0, 300) : 'unknown' }));
  }
}

export async function runTimer(event: TimerEvent, pool: SqlPool, env: CrmWorkerEnv, deps: DailyRunDeps = {}): Promise<void> {
  if (event.cron === AUTO_CHECKIN_CRON) {
    await alone('auto_checkin', async () => {
      const run = await runAutoCheckins(pool, env);
      if (run.checkedIn || run.already || run.refused || run.failed) {
        console[run.failed ? 'error' : 'log'](JSON.stringify({ event: 'auto_checkin', ...run }));
      }
    });
    await alone('first_class_messages', async () => {
      const run = await runFirstClassMessages(pool, env);
      if (run.sent) console.log(JSON.stringify({ event: 'first_class_messages', sent: run.sent }));
    });
    await alone('first_class_followups', async () => {
      const run = await runFirstClassFollowups(pool, env);
      if (run.steps) console.log(JSON.stringify({ event: 'first_class_followups', steps: run.steps }));
    });
    await alone('member_automations', async () => {
      const run = await runMemberAutomations(pool, env);
      if (run.sent) console.log(JSON.stringify({ event: 'member_automations', sent: run.sent }));
    });
    await alone('newsletter_studio', async () => {
      const run = await deliverNewsletterBatch({ pool, env });
      if (run.sent) console.log(JSON.stringify({ event: 'newsletter_studio', sent: run.sent }));
    });
    await alone('lesson_alerts', async () => {
      const run = await runLessonAlerts(pool, env);
      if (run.sent || run.failed) console[run.failed ? 'error' : 'log'](JSON.stringify({ event: 'lesson_alerts', ...run }));
    });
    await alone('family_account_mail', async () => {
      await endOldRequests(pool);
      const run = await sendFamilyMail(pool, env);
      if (run.sent) console.log(JSON.stringify({ event: 'family_account_mail', sent: run.sent }));
    });
    await alone('class_reminders', async () => {
      const run = await sendDayBeforeReminders(pool, env, { now: deps.now });
      if (run.sent) console.log(JSON.stringify({ event: 'class_reminders', sent: run.sent }));
    });
    await alone('billing_continue', async () => {
      const run = await continueBillingToday(pool, env, deps);
      if (run) console[run.status === 'failed' ? 'error' : 'log'](JSON.stringify({ event: 'billing_continue', ...run }));
    });
    // Last, so it never holds up a message. Off: one read of its switch. On: it counts a few students' badges and sends nothing.
    await alone('achievements', async () => {
      const run = await runAchievements(pool, { now: deps.now });
      if (run.added || run.failed) console[run.failed ? 'error' : 'log'](JSON.stringify({ event: 'achievements', ...run }));
    });
    return;
  }
  // Billing is one of the daily jobs, so only a timer that goes off once a day starts them, at 6 AM. Any other timer is only logged.
  await runDailyTimer(event, pool, env, deps);
}
