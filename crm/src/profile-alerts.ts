/**
 * What staff should see first on a student's page: a declined payment, a card that will not work
 * next time, a hold, a last day, a medical note, a birthday, and a student who stopped coming.
 *
 * Read only. Nothing here charges, sends, or saves. A payment fact is worked out only for a login
 * that may see payments, by the same code as the Failed payments page and the morning billing run,
 * so two pages never disagree. If one part cannot be read, that part says so and the page still opens.
 */
import { canSeeLocation, forMoney, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { prettyDay } from './billing-next-run.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { familyFailures } from './failed-payments.ts';
import type { SqlPool } from './query.ts';
import { nextPaymentOf } from './tuition-credit-routes.ts';

export type ProfileAlert = {
  kind: 'declined' | 'card_expired' | 'card_expires' | 'money_unchecked' | 'hold' | 'last_day' | 'medical' | 'birthday' | 'not_seen' | 'family_change';
  /** bad: act on it now. warn: know it before class. info: nice to know. */
  tone: 'bad' | 'warn' | 'info';
  title: string;
  text: string;
};
export type ProfileTop = { alerts: ProfileAlert[]; nextPayment: Awaited<ReturnType<typeof nextPaymentOf>> };

export const NOT_SEEN_DAYS = 14;
const dollars = (cents: number) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000);
const text = (value: unknown) => String(value ?? '').trim();

/** The birthday in the next six days, or today. Feb 29 is Mar 1 in a year without one. */
export function birthdayText(birthDate: string, today: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return '';
  for (const year of [Number(today.slice(0, 4)), Number(today.slice(0, 4)) + 1]) {
    const on = new Date(`${year}-${birthDate.slice(5)}T12:00:00Z`);
    if (isNaN(on.getTime())) continue;
    const day = on.toISOString().slice(0, 10);
    const left = daysBetween(today, day);
    const age = year - Number(birthDate.slice(0, 4));
    if (left < 0 || left > 6 || age < 1 || age > 120) continue;
    return left === 0 ? `Turns ${age} today.` : left === 1 ? `Turns ${age} tomorrow.` : `Turns ${age} on ${on.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long' })}, ${prettyDay(day)}.`;
  }
  return '';
}

/** What an instructor has to know before class. "None" and the like is no note. */
export const medicalNote = (person: Record<string, unknown>): string =>
  [text(person.medical_notes), text(person.restrictions)].filter(note => note && !/^(none|no|n\/?a|nka|nkda|-)\.?$/i.test(note)).join(' ');

/** What needs no payment rights. */
export function studentAlerts(input: { person: Record<string, unknown>; lastClassOn: string; lastDay: string; today: string }): ProfileAlert[] {
  const { person, today } = input;
  const out: ProfileAlert[] = [];
  const status = text(person.status);
  const gone = status === 'cancelled' || status === 'inactive';
  const back = text(person.hold_resume_on);
  if (status === 'hold') out.push({ kind: 'hold', tone: 'warn', title: 'On hold', text: back ? `Back ${prettyDay(back)}.` : 'No return date is set.' });
  if (input.lastDay && !gone) {
    out.push({ kind: 'last_day', tone: 'warn', title: input.lastDay < today ? 'Last day passed' : `Last day ${prettyDay(input.lastDay)}`, text: input.lastDay < today ? `It was ${prettyDay(input.lastDay)}.` : 'The membership ends then.' });
  }
  const medical = medicalNote(person);
  if (medical) out.push({ kind: 'medical', tone: 'warn', title: 'Medical note', text: medical });
  const birthday = gone ? '' : birthdayText(text(person.birth_date), today);
  if (birthday) out.push({ kind: 'birthday', tone: 'info', title: 'Birthday this week', text: birthday });
  // Go Ninja goes by session, so a gap between sessions says nothing.
  const away = status === 'active' && input.lastClassOn && !text(person.location_id).startsWith('goninja') ? daysBetween(input.lastClassOn, today) : 0;
  if (away >= NOT_SEEN_DAYS) out.push({ kind: 'not_seen', tone: 'warn', title: `Not seen for ${away} days`, text: `Last class ${prettyDay(input.lastClassOn)}.` });
  return out;
}

async function moneyAlerts(pool: SqlPool, actor: Actor, env: RecurringBillingEnv, input: { memberId: string; familyId: string; now: Date }): Promise<ProfileTop> {
  const nextPayment = await nextPaymentOf(pool, actor, input.memberId, chicagoToday(input.now));
  const byCard = nextPayment && nextPayment.how !== 'desk' ? nextPayment : null;
  const found = await familyFailures(pool, env, { familyId: input.familyId, locationIds: LOCATION_IDS.filter(id => canSeeLocation(actor, id)), now: input.now, nextOn: byCard?.on ?? null });
  const alerts: ProfileAlert[] = found.declined.map(row => ({
    kind: 'declined', tone: row.note && row.kind === 'old' ? 'warn' : 'bad',
    title: 'Payment declined' + (row.dueOn ? ' ' + prettyDay(row.dueOn) : ''),
    text: [
      row.amountCents == null ? '' : dollars(row.amountCents) + (row.memberId && row.memberId !== input.memberId && row.memberName ? ` for ${row.memberName}` : '') + '.',
      row.reason, row.note && row.kind === 'old' ? row.note : row.nextText && !/not be tried again/.test(row.reason) ? row.nextText.replace(/\.?$/, '.') : '',
    ].filter(Boolean).join(' '),
  }));
  if (found.cardExpired) alerts.push({ kind: 'card_expired', tone: 'bad', title: 'Card expired', text: 'Ask the family for a new card before the next payment.' });
  else if (found.cardExpiresBeforeNext && byCard) alerts.push({ kind: 'card_expires', tone: 'warn', title: 'Card expires soon', text: `It will not work for the ${prettyDay(byCard.on)} payment. Ask the family for a new card.` });
  return { alerts, nextPayment };
}

export async function profileTop(pool: SqlPool, actor: Actor, env: RecurringBillingEnv, input: {
  person: Record<string, unknown>; lastClassOn: string; money: boolean; now?: Date;
}): Promise<ProfileTop> {
  const now = input.now || new Date();
  const memberId = text(input.person.id);
  const familyId = text(input.person.family_id);
  // The day itself is no payment fact, so an instructor sees it too.
  const lastDay = await pool.query(
    `select max(sc.effective_on)::text as last_day from scheduled_cancellations sc join membership_members mm on mm.membership_id = sc.membership_id
      where mm.member_id = $1 and sc.status = 'scheduled'`, [memberId]).then(res => text(res.rows[0]?.last_day), () => '');
  const about = studentAlerts({ person: input.person, lastClassOn: input.lastClassOn, lastDay, today: chicagoToday(now) });
  if (!input.money || !familyId) return { alerts: about, nextPayment: null };
  const money = await moneyAlerts(pool, forMoney(actor), env, { memberId, familyId, now }).catch((): ProfileTop => ({
    alerts: [{ kind: 'money_unchecked', tone: 'warn', title: 'Payments could not be checked', text: 'Close this page and open it again to see if a payment needs you.' }], nextPayment: null,
  }));
  return { alerts: [...money.alerts, ...about], nextPayment: money.nextPayment };
}
