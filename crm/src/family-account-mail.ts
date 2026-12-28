/**
 * The emails about family accounts: an invite, "was added", "was removed", and a family request.
 *
 * A page never sends one itself. It leaves a row, and the 5-minute timer sends it. An answer that
 * waited for an email would come back slower when an address or a student is known, and that would
 * tell a stranger that somebody matched.
 *
 * Each email needs its own switch at the moment it is sent, not only when it was written. One that
 * could not go out is tried again later and later, for almost two days, and then dropped: a late invite
 * is worse than none. Staff see the ones that never went out on the Family requests page.
 *
 * Somebody who gets an invite did not ask for it. So one address gets one at most in a day, and after a
 * no to newsletters none that asks again.
 * The wording is in docs/crm/FAMILY-ACCOUNTS.md for the owner to approve.
 */
import { SIDE_LOCATIONS } from './brand-side.ts';
import { featureMap, type FeatureKey } from './feature-flags.ts';
import { noticeChannelOn, noticeDepsFor, sendMemberNotice, type NoticeEnv } from './member-notices.ts';
import type { OutboundDeps } from './outbound.ts';
import { photoSecret, safeEqual, signParts } from './photo-sign.ts';
import { isUuid, type Sql } from './query.ts';

export type FamilyMailKind = 'login_invite' | 'newsletter_invite' | 'login_added' | 'login_removed' | 'link_approve' | 'link_joined';
export type FamilyMailEnv = NoticeEnv & { CRM_TOKEN_SECRET?: string; CRM_PUBLIC_BASE_URL?: string };
export type FamilyMail = {
  kind: FamilyMailKind;
  to: string;
  familyId: string;
  locationId: string;
  contactId?: string | null;
  requestId?: string | null;
  words: Record<string, string | boolean>;
};

const SWITCH: Record<FamilyMailKind, FeatureKey> = {
  login_invite: 'family_logins', newsletter_invite: 'family_logins', login_added: 'family_logins', login_removed: 'family_logins',
  link_approve: 'family_links', link_joined: 'family_links',
};
const BATCH = 20;
/** Minutes to wait after each try that failed. The last try is about 41 hours after the first. */
const WAITS = [5, 15, 60, 240, 720, 1440];
export const MAX_TRIES = WAITS.length + 1;
/** The parent who pays and the adult who is asked must hear of these. An "unsubscribe" is about newsletters. */
const ALWAYS: FamilyMailKind[] = ['login_added', 'login_removed', 'link_approve'];
const APP = 'https://lvlupma.com/members';

/** Where the website passes a request on to this API. The Worker has no address of its own that families know. */
export function websiteBase(env: { CRM_PUBLIC_BASE_URL?: string } | undefined): string {
  const base = String(env?.CRM_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  return /^https:\/\//.test(base) ? base : 'https://lvlupma.com';
}

/** The link in an invite. It names the contact and the address, so it dies with the contact or a changed email. */
export function familyEmailToken(env: { CRM_TOKEN_SECRET?: string } | undefined, contactId: string, email: string): string {
  return `${contactId}.${signParts(photoSecret(env || {}), ['family-email', contactId, email])}`;
}

export function readFamilyEmailToken(token: unknown): { contactId: string; signature: string } | null {
  const [contactId, signature, ...rest] = String(token ?? '').split('.');
  return rest.length === 0 && isUuid(contactId) && /^[a-f0-9]{32,128}$/i.test(signature || '') ? { contactId, signature } : null;
}

export function familyEmailTokenFits(env: { CRM_TOKEN_SECRET?: string } | undefined, token: { contactId: string; signature: string }, email: string): boolean {
  return safeEqual(token.signature, signParts(photoSecret(env || {}), ['family-email', token.contactId, email]));
}

const word = (value: unknown) => String(value ?? '').trim();
const signed = (goninja: boolean) => ['Questions? Just reply to this email.', '', goninja ? 'Team Go Ninja' : 'Team LVLUP'];

/** The whole wording. Pure, so the tests and the wording file show exactly what a family gets. */
export function familyMailWords(kind: FamilyMailKind, words: Record<string, unknown>, link = '', goninja = false): { subject: string; text: string } {
  const hi = `Hi ${word(words.to) || 'there'},`;
  const who = word(words.who) || 'Somebody';
  const by = word(words.by) || 'A parent';
  const body = (...lines: string[]) => [hi, '', ...lines, '', ...signed(goninja)].join('\n');
  const school = goninja ? 'Go Ninja' : 'LVLUP';
  const confirm = kind === 'login_invite'
    ? [`${by} also asked us to send you our newsletters. They start when you sign in, or say yes here:`, link, 'You can stop them at any time.']
    : [`${by} asked us to send you our newsletters. We only do that if you say yes:`, link];
  if (kind === 'login_invite') {
    return {
      subject: `${by} added you to their ${school} family account`,
      text: body(
        `${by} added you to their family account. You can now see the students${words.pay === false ? ' and book classes' : ', book classes, and pay with the cards saved on the account'}.${words.pay === false ? '' : ' Only a parent can add, change, or remove a card.'}`, '',
        `To start, sign in with this email address: ${APP}`,
        ...(words.newsletters === true ? ['', ...confirm] : []), '',
        'Not expecting this? You can ignore this email, or reply and we will remove you.',
      ),
    };
  }
  if (kind === 'newsletter_invite') {
    return { subject: `Would you like ${school} newsletters?`, text: body(...confirm, '', 'If you do nothing, we will not send them.') };
  }
  if (kind === 'login_added') {
    return {
      subject: words.signIn === true ? `${who} was added to your family account` : `${who} was added for school emails`,
      text: body(
        words.signIn === true
          ? `${by} added ${who} to your family account. ${who} can sign in, see every student${words.pay === false ? ' and book classes' : ', book classes, and pay with your saved cards'}.${words.pay === false ? '' : ` ${who} cannot add, change, or remove a card.`}`
          : `${by} asked us to send school emails to ${who}. ${who} cannot sign in to your account.`, '',
        `To change this, open your profile: ${APP}`,
      ),
    };
  }
  if (kind === 'login_removed') {
    return {
      subject: `${who} was removed from your family account`,
      text: body(`${by} removed ${who}. ${who} can no longer sign in to your family account.`, '', `To see who can sign in, open your profile: ${APP}`),
    };
  }
  if (kind === 'link_approve') {
    const student = word(words.student) || 'a student';
    const self = words.self === true;
    return {
      subject: self ? `${by} would like you on their family account` : `${by} would like ${student} on their family account`,
      text: body(
        self ? `${by} asked to add you to their ${school} family account.` : `${by} asked to add ${student} to their ${school} family account.`, '',
        self
          ? `If you say yes, ${by} can see your classes and past payments, and book for you. You keep signing in with your own email and see only yourself.`
          : `If you say yes, ${by} can see ${student}'s classes and past payments, and book for them. Your own account closes, and ${by} can add you to theirs.`, '',
        `To answer, sign in here: ${APP}`, '',
        'If you do nothing, nothing changes.',
      ),
    };
  }
  return {
    subject: `${word(words.student) || 'Your family member'} is now on your family account`,
    text: body(`${word(words.student) || 'Your family member'} is now on your family account. You can see their classes and book for them.`, '', `Open your account: ${APP}`),
  };
}

/** Leaves an email for the timer. Runs in the same transaction as the change it is about. `at` is for one that has to wait its turn. */
export async function queueFamilyMail(tx: Sql, mail: FamilyMail, at: string | null = null): Promise<void> {
  const to = mail.to.trim().toLowerCase();
  if (!to.includes('@') || to.endsWith('@placeholder.invalid')) return;
  await tx.query(
    `insert into family_account_mail (kind, to_email, family_id, location_id, contact_id, request_id, words, created_at, next_try_at)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, coalesce($8::timestamptz, now()), coalesce($8::timestamptz, now()))`,
    [mail.kind, to, mail.familyId, mail.locationId, mail.contactId ?? null, mail.requestId ?? null, JSON.stringify(mail.words), at],
  );
}

/**
 * An invite, with the limit for the address that gets it. The same question is not asked twice in a day,
 * whoever asks. A new one takes the place of one that still waits, or waits a day itself.
 */
export async function queueFamilyInvite(tx: Sql, mail: FamilyMail & { kind: 'login_invite' | 'newsletter_invite'; contactId: string }): Promise<void> {
  const to = mail.to.trim().toLowerCase();
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('family-invite:' || $1, 0))`, [to]);
  const saidNo = (await tx.query(`select 1 from message_choices where email = $1 and newsletters = false`, [to])).rows[0];
  if (saidNo && mail.kind === 'newsletter_invite') return;
  const asks = mail.kind === 'newsletter_invite' || (mail.words.newsletters === true && !saidNo);
  const words = mail.kind === 'login_invite' ? { ...mail.words, newsletters: asks } : mail.words;
  // One whose contact is gone would not be sent any more, so it does not count.
  await tx.query(
    `update family_account_mail m set done_at = now(), outcome = 'replaced' where m.to_email = $1 and m.kind in ('login_invite', 'newsletter_invite') and m.done_at is null
        and (m.contact_id = $2::uuid or not exists (select 1 from family_logins fl where fl.contact_id = m.contact_id))
        and not (m.contact_id = $2::uuid and (m.kind = $3 or m.kind = 'login_invite') and (not $4::boolean or m.kind = 'newsletter_invite' or coalesce(m.words->>'newsletters', '') = 'true'))`,
    [to, mail.contactId, mail.kind, asks],
  );
  const last = (await tx.query(
    `select max(case when m.done_at is null then m.next_try_at else m.done_at end) + interval '1 day' as after,
            coalesce(bool_or(m.contact_id = $2::uuid and (m.kind = $3 or m.kind = 'login_invite') and (not $4::boolean or m.kind = 'newsletter_invite' or coalesce(m.words->>'newsletters', '') = 'true')), false) as asked
       from family_account_mail m where m.to_email = $1 and m.kind in ('login_invite', 'newsletter_invite') and (m.done_at is null or (m.outcome = 'sent' and m.done_at > now() - interval '1 day'))`,
    [to, mail.contactId, mail.kind, asks],
  )).rows[0];
  if (last?.asked === true) return;
  await queueFamilyMail(tx, { ...mail, words }, last?.after ? new Date(last.after).toISOString() : null);
}

/** Still true? An invite for somebody who was removed again, or a request that ended, is not sent. */
async function stillWanted(db: Sql, row: Record<string, any>): Promise<boolean> {
  if (row.kind === 'login_invite' || row.kind === 'newsletter_invite') {
    const wants = row.kind === 'login_invite' ? 'can_sign_in' : `wants_newsletters and newsletters_confirmed_at is null and not exists (select 1 from message_choices c where c.email = $2 and c.newsletters = false)`;
    return !!(await db.query(`select 1 from family_logins where contact_id = $1 and email = $2 and ${wants} and not needs_staff`, [row.contact_id, row.to_email])).rows[0];
  }
  if (row.kind === 'link_approve') {
    // Another parent there hears of it also when the first one already said yes: they can still say no.
    return !!(await db.query(`select 1 from family_link_requests where id = $1 and ((state = 'asked' and expires_at > now()) or (state = 'with_school' and cardinality(said_yes) > 0))`, [row.request_id])).rows[0];
  }
  return true;
}

/**
 * Sends what is waiting. The 5-minute timer calls it. It reads the switches first and does nothing
 * while all of them, or email itself, are off.
 */
export async function sendFamilyMail(pool: Sql, env: FamilyMailEnv | undefined, deps?: OutboundDeps): Promise<{ sent: number }> {
  const on = await featureMap(pool);
  const kinds = (Object.keys(SWITCH) as FamilyMailKind[]).filter(kind => on[SWITCH[kind]]);
  if (!kinds.length || !noticeChannelOn(env, 'email')) return { sent: 0 };
  await pool.query(`update family_account_mail set done_at = now(), outcome = 'too_late' where done_at is null and created_at < now() - interval '2 days'`);
  const rows = (await pool.query(
    `select id::text as id, kind, to_email, location_id, contact_id::text as contact_id, request_id::text as request_id, words, tries
       from family_account_mail where done_at is null and kind = any($1::text[]) and next_try_at <= now() order by next_try_at, id limit ${BATCH}`,
    [kinds],
  )).rows;
  const send = deps ?? noticeDepsFor(pool, env);
  const mustHear: OutboundDeps = { ...send, checkSuppressed: async (_channel, address) => hasBounced(pool, address) };
  let sent = 0;
  for (const row of rows) {
    // Counted before the send, so one address that always fails cannot hold up the rest for ever.
    // The count is also the claim: of two runs at the same moment, only one gets the row.
    if (!(await pool.query(`update family_account_mail set tries = tries + 1, next_try_at = now() + make_interval(mins => $3::int) where id = $1 and tries = $2 and done_at is null`, [row.id, row.tries, WAITS[Number(row.tries)] ?? 1440])).rowCount) continue;
    if (!await stillWanted(pool, row)) {
      await pool.query(`update family_account_mail set done_at = now(), outcome = 'not_wanted' where id = $1`, [row.id]);
      continue;
    }
    const link = row.contact_id ? `${websiteBase(env)}/api/family-email?t=${familyEmailToken(env, String(row.contact_id), String(row.to_email))}` : '';
    // They may have answered since this was written.
    const asks = row.words.newsletters === true && !!(await pool.query(`select 1 from family_logins fl where fl.contact_id = $1 and fl.wants_newsletters and fl.newsletters_confirmed_at is null and not exists (select 1 from message_choices c where c.email = fl.email and c.newsletters = false)`, [row.contact_id])).rows[0];
    const text = familyMailWords(row.kind as FamilyMailKind, { ...row.words, newsletters: asks }, link, SIDE_LOCATIONS.goninja.includes(String(row.location_id)));
    const notice = await sendMemberNotice(env, {
      template: 'automation', channel: 'email', locationId: String(row.location_id), to: String(row.to_email),
      entityId: String(row.id), occurrence: `family-${row.kind}`, fields: {},
      renderedOverride: { subject: text.subject, text: text.text, textBody: text.text },
      // The invite carries a private link, so the log keeps a note and not the message.
      previewNote: `Family account email: ${row.kind}`,
      sendOnce: true,
    }, ALWAYS.includes(row.kind) ? mustHear : send);
    if (notice.sent) sent += 1;
    // Only a provider that did not answer is tried again.
    if (notice.status !== 'failed' && notice.status !== 'dry_run') {
      await pool.query(`update family_account_mail set done_at = now(), outcome = $2 where id = $1`, [row.id, notice.status]);
    } else if (Number(row.tries) + 1 >= MAX_TRIES) {
      await pool.query(`update family_account_mail set done_at = now(), outcome = 'gave_up' where id = $1`, [row.id]);
    }
  }
  return { sent };
}

async function hasBounced(db: Sql, address: string): Promise<boolean> {
  return !!(await db.query(`select 1 from message_suppressions where channel = 'email' and address = $1 and reason = 'bounced'`, [address.trim().toLowerCase()])).rows[0];
}

/** Emails of the last two weeks that never went out, for staff to follow up in person. */
export async function mailThatDidNotGo(db: Sql): Promise<Array<{ id: string; kind: FamilyMailKind; to: string; familyId: string; locationId: string; on: string; why: 'gave_up' | 'stopped' }>> {
  const rows = (await db.query(
    `select id::text as id, kind, to_email, family_id::text as family_id, location_id, to_char(done_at at time zone 'America/Chicago', 'YYYY-MM-DD') as on_day, outcome
       from family_account_mail where done_at > now() - interval '14 days' and outcome not in ('sent', 'duplicate', 'not_wanted', 'replaced') order by done_at desc limit 50`,
  )).rows;
  return rows.map(row => ({
    id: String(row.id), kind: row.kind as FamilyMailKind, to: String(row.to_email), familyId: String(row.family_id ?? ''), locationId: String(row.location_id), on: String(row.on_day),
    why: row.outcome === 'gave_up' || row.outcome === 'too_late' ? 'gave_up' : 'stopped',
  }));
}
