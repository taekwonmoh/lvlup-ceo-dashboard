/**
 * Newsletter studio. Off until crm_feature_flags.newsletter_studio is true.
 *
 * Staff create, preview, test, send, and schedule. A bot with messages.draft
 * may prepare a draft and cannot send or schedule one.
 *
 * A bot may ask for its newsletter to be sent (src/newsletter-bot-approval.ts). Only an owner answers:
 *   GET  /v1/newsletters/:id/bot-send           what the bot asked, and how many people it goes to now
 *   POST /v1/newsletters/:id/bot-send/approve   send that exact newsletter
 *   POST /v1/newsletters/:id/bot-send/decline   say no. Nothing is sent
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { auditBot } from './bot-auth.ts';
import { asInline, savePicture } from './email-pictures.ts';
import { CrmError } from './errors.ts';
import { isValidEmail } from './email-send.ts';
import { botSendCard, decideBotSend, draftsWithOpenAsk } from './newsletter-bot-approval.ts';
import { NEWSLETTER_RICH_FLAG, newsletterStudioOn, newsletterSwitchOn } from './newsletter-flag.ts';
import { isOwner } from './owner-rules.ts';
import { audienceOptions, BUILTIN_AUDIENCES, marketingBlocked, planAudience, readAudience, SCHOOL_NAMES, type NewsletterAudience } from './newsletter-audience.ts';
import {
  brandLogoAttachment,
  cleanPreheader,
  deliveredParts,
  PREHEADER_MAX,
  prepareBody,
  starterTemplate,
  wrapNewsletter,
  type InlineImage,
  type NewsletterBrand,
} from './newsletter-render.ts';
import { imageIdsInHtml, newsletterPlainText } from './newsletter-sanitize.ts';
import { noticeDepsFor } from './member-notices.ts';
import { stillAnAddedAdult } from './message-choices.ts';
import {
  deliverOutbound,
  emailChannelEnabled,
  outboundIdempotencyKey,
  outboundRestricted,
  recipientKey,
  type OutboundDeps,
  type OutboundEnv,
} from './outbound.ts';
import { planDelivery } from './parked-access.ts';
import { isUuid, type Sql, type SqlPool } from './query.ts';
import { newsletterUnsubscribeUrl } from './unsubscribe.ts';

export const NEWSLETTER_BATCH = 40;
const NEWSLETTER_TICK_MS = 25_000;
const NEWSLETTER_SEND_MS = 12_000;

export type StudioInput = {
  method: string;
  parts: string[];
  actor: Actor | null;
  authorization?: string;
  search?: URLSearchParams;
  body: Record<string, unknown>;
  rawBody?: Uint8Array;
  contentType?: string;
  env: OutboundEnv & { CRM_TOKEN_SECRET?: string; AUTHORIZENET_MODE?: string };
  pool: SqlPool;
  deps?: OutboundDeps;
  now?: Date;
};

type Input = StudioInput;

type BotDraftActor = { id: string; name: string; email: string; locationIds: string[]; bot: true };

export function isNewsletterPath(method: string, parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'newsletters';
}

export function isNewsletterImageUpload(method: string, parts: string[]): boolean {
  return method === 'PUT' && parts[0] === 'v1' && parts[1] === 'newsletters' && parts[2] === 'images' && parts.length === 3;
}

function brandOf(value: unknown): NewsletterBrand {
  return value === 'goninja' ? 'goninja' : 'lvlup';
}

function chicagoLocalToDate(local: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(local || '').trim());
  if (!match) throw new CrmError(400, 'bad_schedule', 'Pick a date and time in America/Chicago.');
  const [, ys, ms, ds, hs, mins] = match;
  const want = `${ys}-${ms}-${ds} ${hs}:${mins}`;
  let guess = Date.UTC(Number(ys), Number(ms) - 1, Number(ds), Number(hs), Number(mins));
  for (let i = 0; i < 4; i += 1) {
    const shown = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(guess));
    const bag: Record<string, string> = {};
    for (const part of shown) bag[part.type] = part.value;
    const got = `${bag.year}-${bag.month}-${bag.day} ${bag.hour}:${bag.minute}`;
    if (got === want) return new Date(guess);
    const gotMs = Date.UTC(Number(bag.year), Number(bag.month) - 1, Number(bag.day), Number(bag.hour), Number(bag.minute));
    const wantMs = Date.UTC(Number(ys), Number(ms) - 1, Number(ds), Number(hs), Number(mins));
    guess += wantMs - gotMs;
  }
  throw new CrmError(400, 'bad_schedule', 'That Chicago time could not be read.');
}

async function requireOn(pool: Sql): Promise<void> {
  if (!(await newsletterStudioOn(pool))) {
    throw new CrmError(409, 'newsletter_studio_off', 'The newsletter studio is off.');
  }
}

async function botFromAuth(pool: Sql, authorization: string | undefined): Promise<BotDraftActor | null> {
  const token = String(authorization || '').startsWith('Bearer ') ? String(authorization).slice(7).trim() : '';
  if (!token.startsWith('lvlupbot_') || token.length < 20) return null;
  try {
    const flag = (await pool.query(`select enabled from crm_feature_flags where key = 'bot_access'`)).rows[0];
    if (flag?.enabled !== true) throw new CrmError(409, 'bot_access_off', 'Bot access is off.');
    const hash = createHash('sha256').update(token).digest('hex');
    const prefix = token.slice(0, 16);
    const rows = (await pool.query(
      `select id, name, token_hash, location_ids, scopes, expires_at, revoked_at
         from crm_bot_credentials where token_prefix = $1`,
      [prefix],
    )).rows;
    const row = rows.find(item => {
      const stored = Buffer.from(String(item.token_hash), 'hex');
      const given = Buffer.from(hash, 'hex');
      return stored.length === given.length && timingSafeEqual(stored, given);
    });
    if (!row || row.revoked_at) throw new CrmError(401, 'unauthorized', 'Sign in required.');
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      throw new CrmError(401, 'unauthorized', 'Sign in required.');
    }
    const scopes = (row.scopes as string[]).map(String);
    // The one action an owner can grant that covers a draft. No other name opens the studio.
    if (!scopes.includes('messages.draft')) {
      throw new CrmError(403, 'bot_scope', 'This bot cannot do that.');
    }
    await pool.query(`update crm_bot_credentials set last_used_at = now() where id = $1`, [row.id]);
    return { id: String(row.id), name: String(row.name), email: 'bot:' + String(row.name), locationIds: (row.location_ids as string[]).map(String), bot: true };
  } catch (err) {
    if (err instanceof CrmError) throw err;
    return null;
  }
}

function asActor(actor: Actor | null, bot: BotDraftActor | null): Actor {
  if (bot) {
    return {
      role: 'staff',
      email: bot.email,
      locationIds: bot.locationIds,
      familyIds: [],
      memberId: null,
      canFinance: false,
      platformRole: 'front_desk',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
  }
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function draftOut(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    brand: String(row.brand),
    subject: String(row.subject || ''),
    html: String(row.html || ''),
    preheader: String(row.preheader || ''),
    audience: row.audience || {},
    status: String(row.status),
    scheduledAt: row.scheduled_at,
    scheduledLocal: row.scheduled_local,
    sendId: row.send_id,
    botPrepared: row.bot_prepared === true,
    updatedAt: row.updated_at,
  };
}

async function loadDraft(pool: Sql, actor: Actor, id: string) {
  if (!isUuid(id)) throw new CrmError(404, 'not_found', 'Not found.');
  const row = (await pool.query(`select * from newsletter_studio_drafts where id = $1`, [id])).rows[0];
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  if (String(row.created_by) !== actor.email && actor.role !== 'admin') {
    throw new CrmError(404, 'not_found', 'Not found.');
  }
  return row;
}

export function readHtml(value: unknown): string {
  const raw = String(value ?? '');
  if (raw.length > 120000) throw new CrmError(400, 'bad_message', 'Keep the newsletter under 120000 characters.');
  try {
    return prepareBody(raw);
  } catch (err) {
    if (err instanceof Error && err.message === 'phone_not_accepted') {
      throw new CrmError(400, 'phone_not_accepted', 'Newsletters cannot include phone numbers.');
    }
    throw new CrmError(400, 'bad_message', 'Write the newsletter first.');
  }
}

export function readSubject(value: unknown): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length > 200) throw new CrmError(400, 'bad_subject', 'Write a subject under 200 characters.');
  return text;
}

/** The preview line. No name tag: the subject has none either, and a tag nobody filled in would show in the inbox. */
export function readPreheader(value: unknown): string {
  const text = cleanPreheader(value);
  if (text.length > PREHEADER_MAX) throw new CrmError(400, 'bad_preheader', `Keep the preview line under ${PREHEADER_MAX} characters.`);
  if (/\{\{?\s*[a-z_]+\s*\}?\}/i.test(text)) throw new CrmError(400, 'bad_preheader', 'The preview line cannot use a name tag like {first}. Write it without one.');
  if (/<[a-z/!]/i.test(text)) throw new CrmError(400, 'bad_preheader', 'The preview line is plain words. Take out the HTML.');
  return text;
}

async function loadImages(pool: Sql, ids: string[]): Promise<InlineImage[]> {
  if (!ids.length) return [];
  return (await pool.query(
    `select id, content_type, bytes from newsletter_studio_images where id = any($1::uuid[]) and not in_message`,
    [ids],
  )).rows.map(asInline);
}

function requireUnsubscribe(env: Input['env'], email: string): string {
  const url = newsletterUnsubscribeUrl(env, email);
  if (!url) throw new CrmError(409, 'unsubscribe_required', 'A newsletter cannot be sent without a working unsubscribe link.');
  return url;
}

async function previewImageMap(pool: Sql, ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const rows = (await pool.query(
    `select id, content_type, bytes from newsletter_studio_images where id = any($1::uuid[]) and not in_message`,
    [ids],
  )).rows;
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[String(row.id)] = `data:${String(row.content_type)};base64,${Buffer.from(row.bytes).toString('base64')}`;
  }
  return map;
}

/** The note on a waiting row whose address is only here because a family added that person. */
const ADDED_ADULT = 'added_adult';

async function deliverRecipient(
  input: Input,
  sendRow: Record<string, unknown>,
  recipient: Record<string, unknown>,
  draft: Record<string, unknown>,
): Promise<void> {
  const email = String(recipient.email);
  const person = {
    first: String(recipient.first_name || ''),
    last: String(recipient.last_name || ''),
    familyLast: String(recipient.family_last || ''),
    name: [recipient.first_name, recipient.last_name].filter(Boolean).join(' ') || 'Student',
  };
  // The list was made when somebody pressed Send. Whoever said no since then does not get it.
  if (await marketingBlocked(input.pool, email)) {
    await input.pool.query(`update newsletter_studio_recipients set status = 'held', reason = 'opted_out' where id = $1`, [recipient.id]);
    return;
  }
  // On the list only because a family added them. They may have been removed since.
  if (recipient.reason === ADDED_ADULT && !await stillAnAddedAdult(input.pool, String(recipient.member_id || ''), email)) {
    await input.pool.query(`update newsletter_studio_recipients set status = 'held', reason = 'removed' where id = $1`, [recipient.id]);
    return;
  }
  const unsubscribeUrl = newsletterUnsubscribeUrl(input.env, email);
  const parts = unsubscribeUrl ? deliveredParts({
    brand: brandOf(draft.brand),
    html: String(draft.html || sendRow.html || ''),
    person,
    locationId: String(recipient.location_id),
    unsubscribeUrl,
    preheader: String(draft.preheader || ''),
  }) : null;
  if (!unsubscribeUrl || !parts || !parts.html.includes(unsubscribeUrl)) {
    await input.pool.query(
      `update newsletter_studio_recipients set status = 'failed', reason = $2 where id = $1 and status in ('pending', 'sending')`,
      [recipient.id, unsubscribeUrl ? 'missing_name' : 'unsubscribe_required'],
    );
    return;
  }
  const images = [...await loadImages(input.pool, parts.imageIds), brandLogoAttachment(brandOf(draft.brand))];
  const deps = {
    ...(input.deps || noticeDepsFor(input.pool, input.env)),
  };
  const result = await deliverOutbound(input.env, {
    kind: 'broadcast',
    channel: 'email',
    locationId: String(recipient.location_id),
    to: email,
    idempotencyKey: outboundIdempotencyKey('newsletter', recipientKey(email), String(sendRow.send_id)),
    memberId: recipient.member_id ? String(recipient.member_id) : null,
    fields: {},
    renderedOverride: {
      subject: String(sendRow.subject),
      text: parts.text,
      textBody: parts.text,
      html: parts.html,
      attachments: images,
    },
    marketing: true,
    marketingOptIn: true,
    unsubscribeUrl,
    recordText: true,
    sendOnce: true,
    now: input.now,
  }, deps);
  if (result.sent) {
    await input.pool.query(
      `update newsletter_studio_recipients
          set status = 'sent', provider_message_id = $2, sent_at = now(), reason = null
        where id = $1`,
      [recipient.id, result.providerMessageId],
    );
    return;
  }
  if (result.status === 'duplicate' && result.reason === 'sent') {
    await input.pool.query(
      `update newsletter_studio_recipients set status = 'duplicate', reason = 'already_sent' where id = $1`,
      [recipient.id],
    );
    return;
  }
  const held = result.status === 'suppressed' || result.status === 'dropped';
  const unclear = !held && (result.reason === 'send_error' || result.reason === 'log_unavailable' || result.problem === 'unclear');
  await input.pool.query(
    `update newsletter_studio_recipients set status = $2, reason = $3 where id = $1`,
    [recipient.id, held ? 'held' : unclear ? 'uncertain' : 'failed', result.reason || result.status],
  );
}

/** Nobody on file with this address, so a family added it. The first note is gone after a try that went wrong. */
async function onlyAdded(pool: Sql, email: string): Promise<boolean> {
  return !(await pool.query(
    `select 1 from guardians where $1 in (lower(btrim(email)), lower(btrim(secondary_email)), lower(btrim(email_2)))
     union all select 1 from members where lower(btrim(email)) = $1
     union all select 1 from leads where $1 in (lower(btrim(email)), lower(btrim(secondary_email))) limit 1`, [email.toLowerCase()],
  )).rows[0];
}

async function refreshCounts(pool: Sql, sendRowId: string): Promise<void> {
  await pool.query(
    `update newsletter_studio_sends s set
        sent_count = (select count(*) from newsletter_studio_recipients r where r.send_row_id = s.id and r.status in ('sent', 'duplicate')),
        held_count = (select count(*) from newsletter_studio_recipients r where r.send_row_id = s.id and r.status = 'held'),
        failed_count = (select count(*) from newsletter_studio_recipients r where r.send_row_id = s.id and r.status in ('failed', 'uncertain')),
        status = case
          when exists (select 1 from newsletter_studio_recipients r where r.send_row_id = s.id and r.status in ('pending', 'sending')) then 'sending'
          when exists (select 1 from newsletter_studio_recipients r where r.send_row_id = s.id and r.status = 'uncertain') then 'attention'
          when exists (select 1 from newsletter_studio_recipients r where r.send_row_id = s.id and r.status = 'failed') then 'failed'
          else 'sent' end,
        finished_at = case
          when exists (select 1 from newsletter_studio_recipients r where r.send_row_id = s.id and r.status in ('pending', 'sending')) then null
          else now() end
      where s.id = $1`,
    [sendRowId],
  );
}

export async function deliverNewsletterBatch(input: {
  pool: SqlPool;
  env: Input['env'];
  deps?: OutboundDeps;
  now?: Date;
  sendRowId?: string;
  limit?: number;
}): Promise<{ sent: number }> {
  if (!(await newsletterStudioOn(input.pool))) return { sent: 0 };
  const now = input.now || new Date();
  const started = Date.now();
  const budget = input.sendRowId ? NEWSLETTER_SEND_MS : NEWSLETTER_TICK_MS;
  await input.pool.query(
    `update newsletter_studio_recipients
        set status = 'pending', claimed_at = null
      where status = 'sending'
        and claimed_at is not null
        and claimed_at < $1::timestamptz - interval '2 minutes'`,
    [now.toISOString()],
  );
  const due = (await input.pool.query(
    `select * from newsletter_studio_sends
      where status in ('queued', 'scheduled', 'sending')
        and (scheduled_at is null or scheduled_at <= $1)
        and ($2::uuid is null or id = $2)
      order by created_at
      limit 5`,
    [now.toISOString(), input.sendRowId || null],
  )).rows;
  let sent = 0;
  for (const sendRow of due) {
    await input.pool.query(
      `update newsletter_studio_sends set status = 'sending', started_at = coalesce(started_at, now()) where id = $1 and status in ('queued', 'scheduled', 'sending')`,
      [sendRow.id],
    );
    const draft = (await input.pool.query(`select * from newsletter_studio_drafts where id = $1`, [sendRow.draft_id])).rows[0] || sendRow;
    while (Date.now() - started <= budget) {
      const claimed = (await input.pool.query(
        `update newsletter_studio_recipients
            set status = 'sending', claimed_at = now()
          where id in (
            select id from newsletter_studio_recipients
             where send_row_id = $1 and status = 'pending'
             order by created_at
             limit $2
             for update skip locked
          )
          returning *`,
        [sendRow.id, input.limit || NEWSLETTER_BATCH],
      )).rows;
      if (!claimed.length) break;
      for (const recipient of claimed) {
        await deliverRecipient({
          method: 'POST', parts: [], actor: null, body: {}, env: input.env, pool: input.pool, deps: input.deps, now,
        }, sendRow, recipient, draft);
        sent += 1;
      }
    }
    await refreshCounts(input.pool, String(sendRow.id));
    const left = (await input.pool.query(
      `select 1 from newsletter_studio_recipients where send_row_id = $1 and status in ('pending', 'sending') limit 1`,
      [sendRow.id],
    )).rows[0];
    if (!left) {
      const attention = (await input.pool.query(
        `select 1 from newsletter_studio_recipients where send_row_id = $1 and status = 'uncertain' limit 1`,
        [sendRow.id],
      )).rows[0];
      await input.pool.query(`update newsletter_studio_drafts set status = $2, updated_at = now() where id = $1`, [sendRow.draft_id, attention ? 'attention' : 'sent']);
    }
  }
  return { sent };
}

async function queueSend(
  input: Input,
  actor: Actor,
  draft: Record<string, unknown>,
  audience: NewsletterAudience,
  when: Date | null,
  local: string | null,
): Promise<{ send: Record<string, unknown>; plan: { recipientCount: number } }> {
  if (!emailChannelEnabled(input.env) && !when) {
    throw new CrmError(409, 'delivery_off', 'Email delivery is off. Nothing was sent.');
  }
  const html = readHtml(draft.html);
  const subject = readSubject(draft.subject);
  if (!subject) throw new CrmError(400, 'bad_subject', 'Write a subject under 200 characters.');
  if (!newsletterPlainText(html) && !imageIdsInHtml(html).length) {
    throw new CrmError(400, 'bad_message', 'Write the newsletter first.');
  }
  const plan = await planAudience(input.pool, actor, audience);
  if (!plan.ready.length) throw new CrmError(400, 'empty_audience', 'No one in this audience can receive the newsletter.');
  requireUnsubscribe(input.env, plan.ready[0].email);
  const sendId = String(draft.send_id || crypto.randomUUID());
  const status = when && when.getTime() > (input.now || new Date()).getTime() ? 'scheduled' : 'queued';
  const send = (await input.pool.query(
    `insert into newsletter_studio_sends
       (draft_id, send_id, created_by, subject, html, text_body, audience, status, scheduled_at, recipient_count, held_count)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
     on conflict (send_id) do update set subject = excluded.subject
     returning *`,
    [draft.id, sendId, actor.email, subject, html, newsletterPlainText(html) || 'School newsletter', JSON.stringify(audience), status, when, plan.ready.length, plan.held.length],
  )).rows[0];
  for (const person of plan.ready) {
    await input.pool.query(
      `insert into newsletter_studio_recipients
         (send_row_id, email, member_id, lead_id, location_id, first_name, last_name, family_last, status, reason)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
       on conflict (send_row_id, email) do nothing`,
      [send.id, person.email, person.memberId, person.leadId, person.locationId, person.first, person.last, person.familyLast, person.added ? ADDED_ADULT : null],
    );
  }
  for (const person of plan.held) {
    if (!person.email) continue;
    await input.pool.query(
      `insert into newsletter_studio_recipients
         (send_row_id, email, member_id, lead_id, location_id, first_name, status, reason)
       values ($1, $2, $3, $4, $5, $6, 'held', $7)
       on conflict (send_row_id, email) do nothing`,
      [send.id, person.email, person.memberId, person.leadId, audience.locationIds[0], person.name, person.reason],
    );
  }
  await input.pool.query(
    `update newsletter_studio_drafts
        set status = $2, send_id = $3, scheduled_at = $4, scheduled_local = $5, html = $6, subject = $7, audience = $8::jsonb, updated_at = now()
      where id = $1`,
    [draft.id, status === 'scheduled' ? 'scheduled' : 'sending', sendId, when, local, html, subject, JSON.stringify(audience)],
  );
  if (status !== 'scheduled') {
    await deliverNewsletterBatch({ pool: input.pool, env: input.env, deps: input.deps, now: input.now, sendRowId: String(send.id) });
  }
  const fresh = (await input.pool.query(`select * from newsletter_studio_sends where id = $1`, [send.id])).rows[0];
  return { send: fresh, plan };
}

/** Why a test did not go out, in words for the person who pressed the button. */
function testNotSent(result: { status: string; reason: string | null }): string {
  if (result.status === 'disabled') return 'Email delivery is off. Nothing was sent.';
  if (result.status === 'dropped' && result.reason === 'redirect_missing') return 'Email is in test mode, and the test inbox is not set up. Nothing was sent.';
  if (result.status === 'dropped') return 'Email is in test mode, and your address is not on the test list. Nothing was sent.';
  if (result.status === 'suppressed') return 'Your address is on the unsubscribe list, so the test was not sent.';
  if (result.status === 'duplicate') return 'This test was already sent. Check your inbox.';
  if (result.status === 'failed') return 'The email service did not take the test. Try again in a minute.';
  return 'The test did not send.';
}

/**
 * One test copy of a draft, to one address: the staff member who pressed Send test, or the owner of
 * a bot key (newsletter-bot.ts). It is filled in for a made-up person and never goes to a family.
 */
export async function sendNewsletterTest(input: Pick<Input, 'pool' | 'env' | 'deps' | 'now'>, draft: Record<string, unknown>, to: string, locationId: string) {
  if (!emailChannelEnabled(input.env)) throw new CrmError(409, 'delivery_off', 'Email delivery is off. Nothing was sent.');
  const html = readHtml(draft.html);
  const unsubscribeUrl = requireUnsubscribe(input.env, to);
  const parts = deliveredParts({
    brand: brandOf(draft.brand),
    html,
    person: { first: 'Alex', last: 'Example', familyLast: 'Example', name: 'Alex Example' },
    locationId,
    unsubscribeUrl,
    preheader: String(draft.preheader || ''),
  });
  if (!parts || !parts.html.includes(unsubscribeUrl)) throw new CrmError(400, 'bad_message', 'Write the newsletter first.');
  const images = [...await loadImages(input.pool, parts.imageIds), brandLogoAttachment(brandOf(draft.brand))];
  const result = await deliverOutbound(input.env, {
    kind: 'broadcast',
    channel: 'email',
    locationId,
    to,
    idempotencyKey: outboundIdempotencyKey('newsletter-test', recipientKey(to), String(draft.id) + '-' + String(Date.now())),
    fields: {},
    renderedOverride: { subject: `[Test] ${String(draft.subject || 'Newsletter')}`, text: parts.text, textBody: parts.text, html: parts.html, attachments: images },
    marketing: true,
    marketingOptIn: true,
    unsubscribeUrl,
    sendOnce: true,
    now: input.now,
  }, input.deps || noticeDepsFor(input.pool, input.env));
  // `to` is where the test went, so the page can say where to look: the person's own address,
  // or the one test inbox when this copy sends every email there.
  const route = planDelivery(input.env, 'email', to);
  const moved = result.sent && route.action === 'send' && !!route.originalMasked;
  return {
    sent: result.sent, status: result.status, reason: result.reason,
    to: moved ? route.to : to,
    ...(moved ? { redirected: true } : {}),
    ...(result.sent ? {} : { message: testNotSent(result) }),
  };
}

type StudioAnswer = { status: number; body: unknown; bytes?: Uint8Array; contentType?: string };

/**
 * What a bot may do in the studio, and the name each action is written down under.
 * Anything not named here is refused: a bot prepares a draft and reads nothing about a family.
 */
function botAction(method: string, parts: string[]): string | null {
  const [, , third, fourth] = parts;
  if (parts.length === 2) return method === 'GET' ? 'list' : method === 'POST' ? 'create' : null;
  if (parts.length === 3 && method === 'GET' && third === 'status') return 'status';
  if (parts.length === 3 && method === 'GET' && third === 'templates') return 'templates';
  if (parts.length === 4 && method === 'GET' && third === 'audience' && fourth === 'options') return 'audience_options';
  if (!isUuid(third || '')) return null;
  if (parts.length === 3) return method === 'GET' ? 'read' : method === 'PATCH' ? 'save' : null;
  if (parts.length === 4 && method === 'POST' && fourth === 'preview') return 'preview';
  return null;
}

/**
 * A made-up person for a bot's preview, so no family's name is merged into what it reads. Also for
 * the picture the page asks for on its own, which is drawn before anybody is counted.
 */
const BOT_PREVIEW_PERSON = { first: 'Alex', last: 'Example', familyLast: 'Example', name: 'Alex Example' };

export async function handleNewsletters(input: Input): Promise<StudioAnswer> {
  const bot = await botFromAuth(input.pool, input.authorization);
  if (!bot) return serveNewsletters(input, null);
  const action = botAction(input.method, input.parts);
  if (action !== 'status') await requireOn(input.pool);
  if (!action) {
    const sendish = ['send', 'schedule', 'reschedule', 'continue', 'retry-uncertain', 'test', 'cancel'].includes(input.parts[3] || '') || (input.method !== 'GET' && input.parts[2] === 'images');
    // The owner's yes to a bot's newsletter. A bot key is never the one who gives it.
    if (input.parts[3] === 'bot-send') throw new CrmError(403, 'bot_cannot_approve', 'A bot key cannot approve a send. An owner approves it in the newsletter studio.');
    throw sendish
      ? new CrmError(403, 'bot_cannot_send', 'A bot can prepare a draft. A person sends it.')
      : new CrmError(403, 'bot_scope', 'This bot cannot do that.');
  }
  const answer = await serveNewsletters(input, bot);
  // Every bot action is written down, like the ones under /v1/bot.
  const draftId = isUuid(input.parts[2] || '') ? input.parts[2]
    : String((answer.body as { draft?: { id?: string } } | null)?.draft?.id || '') || null;
  await auditBot(input.pool, { id: bot.id, name: bot.name, email: bot.email, locationIds: bot.locationIds, scopes: ['messages.draft'] }, 'bot_newsletter_' + action, null, 'newsletter_draft', draftId);
  return answer;
}

async function serveNewsletters(input: Input, bot: BotDraftActor | null): Promise<StudioAnswer> {
  if (input.method === 'GET' && input.parts[2] === 'status' && input.parts.length === 3) {
    if (!input.actor && !bot) throw new CrmError(401, 'unauthorized', 'Sign in required.');
    const on = await newsletterStudioOn(input.pool);
    // `rich` is the switch for the new editor tools. The page shows them only while both are on.
    return { status: 200, body: { on, rich: on && await newsletterSwitchOn(input.pool, NEWSLETTER_RICH_FLAG) } };
  }
  await requireOn(input.pool);
  const actor = asActor(input.actor, bot);

  if (input.method === 'GET' && input.parts.length === 2) {
    const rows = (await input.pool.query(
      `select * from newsletter_studio_drafts
        where created_by = $1 or $2::boolean
        order by updated_at desc limit 50`,
      [actor.email, actor.role === 'admin'],
    )).rows;
    // For an owner: which of a bot's newsletters wait for their yes or no.
    const asked = !bot && isOwner(actor)
      ? await draftsWithOpenAsk(input.pool, rows.filter(row => row.bot_prepared === true && String(row.status) === 'draft').map(row => String(row.id)))
      : new Set<string>();
    return { status: 200, body: { drafts: rows.map(row => asked.has(String(row.id)) ? { ...draftOut(row), botAsksToSend: true } : draftOut(row)) } };
  }

  if (input.method === 'POST' && input.parts.length === 2) {
    const brand = brandOf(input.body.brand);
    const starter = starterTemplate(brand);
    const row = (await input.pool.query(
      `insert into newsletter_studio_drafts (created_by, brand, subject, html, audience, bot_prepared)
       values ($1, $2, $3, $4, $5::jsonb, $6) returning *`,
      [actor.email, brand, readSubject(input.body.subject) || starter.subject, input.body.html ? readHtml(input.body.html) : starter.html, JSON.stringify(bot
        // A bot's draft names only the bot's own schools, so a person who sends it is not handed a wider list.
        ? readAudience(input.body.audience || { presets: ['active_taekwondo'], includeMembers: false, includeLeads: false }, actor)
        : input.body.audience || { presets: ['active_taekwondo'], includeMembers: false, includeLeads: false }), !!bot],
    )).rows[0];
    return { status: 200, body: { draft: draftOut(row) } };
  }

  if (input.parts[2] === 'templates') {
    if (input.method === 'GET' && input.parts.length === 3) {
      const saved = (await input.pool.query(
        `select id, name, brand, subject, html, starter, updated_at from newsletter_studio_templates
          where created_by = $1 or starter = true or $2::boolean
          order by starter desc, updated_at desc`,
        [actor.email, actor.role === 'admin'],
      )).rows;
      return {
        status: 200,
        body: {
          starters: [starterTemplate('lvlup'), starterTemplate('goninja')].map((row, i) => ({ ...row, brand: i ? 'goninja' : 'lvlup', starter: true })),
          templates: saved,
        },
      };
    }
    if (input.method === 'POST' && input.parts.length === 3) {
      const name = String(input.body.name || '').trim();
      if (!name || name.length > 80) throw new CrmError(400, 'bad_name', 'Name the template.');
      const row = (await input.pool.query(
        `insert into newsletter_studio_templates (created_by, name, brand, subject, html)
         values ($1, $2, $3, $4, $5) returning *`,
        [actor.email, name, brandOf(input.body.brand), readSubject(input.body.subject), readHtml(input.body.html || '<p></p>')],
      )).rows[0];
      return { status: 200, body: { template: row } };
    }
  }

  if (input.parts[2] === 'audience' && input.parts[3] === 'options' && input.method === 'GET') {
    const schools = String(input.search?.get('locationIds') || input.body.locationIds || '').split(',').filter(Boolean);
    return { status: 200, body: await audienceOptions(input.pool, actor, schools) };
  }

  if (isNewsletterImageUpload(input.method, input.parts)) {
    const row = await savePicture(input.pool, actor.email, input.contentType, input.rawBody, false);
    return { status: 200, body: { id: row.id, url: `/v1/newsletters/images/${row.id}`, width: row.width, height: row.height } };
  }

  if (input.method === 'GET' && input.parts[2] === 'images' && input.parts.length === 4) {
    if (!isUuid(input.parts[3])) throw new CrmError(404, 'not_found', 'Not found.');
    const row = (await input.pool.query(
      `select content_type, bytes from newsletter_studio_images where id = $1 and not in_message`,
      [input.parts[3]],
    )).rows[0];
    if (!row) throw new CrmError(404, 'not_found', 'Not found.');
    return { status: 200, body: null, bytes: new Uint8Array(row.bytes), contentType: String(row.content_type) };
  }

  if (input.parts[2] === 'history' && input.method === 'GET') {
    if (input.parts.length === 3) {
      const rows = (await input.pool.query(
        `select s.*, d.brand from newsletter_studio_sends s
           join newsletter_studio_drafts d on d.id = s.draft_id
          where s.created_by = $1 or $2::boolean
          order by s.created_at desc limit 50`,
        [actor.email, actor.role === 'admin'],
      )).rows;
      return { status: 200, body: { sends: rows } };
    }
    if (input.parts.length === 4 && isUuid(input.parts[3])) {
      const send = (await input.pool.query(`select * from newsletter_studio_sends where id = $1`, [input.parts[3]])).rows[0];
      if (!send || (String(send.created_by) !== actor.email && actor.role !== 'admin')) throw new CrmError(404, 'not_found', 'Not found.');
      const recipients = (await input.pool.query(
        `select email, status, reason, opened_at, clicked_at, sent_at from newsletter_studio_recipients where send_row_id = $1 order by email`,
        [send.id],
      )).rows;
      return { status: 200, body: { send, recipients } };
    }
  }

  const draftId = input.parts[2];
  const draft = await loadDraft(input.pool, actor, draftId);

  // A bot asked for this newsletter to be sent. Only an owner sees the ask and answers it. An approved one
  // goes out by queueSend, the same as when a person presses Send: the audience is planned again, people who
  // said no are held, each school's sender is used, the batch size is the same and the send is in the history.
  if (input.parts[3] === 'bot-send') {
    if (input.method === 'GET' && input.parts.length === 4) {
      return { status: 200, body: { request: bot ? null : await botSendCard(input.pool, actor, draft) } };
    }
    const what = input.parts[4];
    if (input.method === 'POST' && input.parts.length === 5 && (what === 'approve' || what === 'decline')) {
      return await decideBotSend({
        pool: input.pool, actor, byBot: !!bot, draft, what, body: input.body,
        queue: (staff, claimed, audience) => queueSend(input, staff, claimed, audience, null, null),
      });
    }
    throw new CrmError(404, 'not_found', 'Not found.');
  }

  if (input.method === 'GET' && input.parts.length === 3) {
    return { status: 200, body: { draft: draftOut(draft) } };
  }

  if (input.method === 'PATCH' && input.parts.length === 3) {
    if (String(draft.status) !== 'draft') {
      throw new CrmError(409, String(draft.status) === 'scheduled' ? 'scheduled_locked' : 'not_editable', String(draft.status) === 'scheduled' ? 'Cancel the schedule before editing this newsletter.' : 'This newsletter can no longer be edited.');
    }
    const html = input.body.html != null ? readHtml(input.body.html) : String(draft.html);
    const subject = input.body.subject != null ? readSubject(input.body.subject) : String(draft.subject);
    const audience = input.body.audience != null ? readAudience(input.body.audience, actor) : draft.audience;
    const brand = input.body.brand != null ? brandOf(input.body.brand) : brandOf(draft.brand);
    const row = (await input.pool.query(
      `update newsletter_studio_drafts
          set html = $2, subject = $3, audience = $4::jsonb, brand = $5, updated_at = now()
        where id = $1 returning *`,
      [draft.id, html, subject, JSON.stringify(audience), brand],
    )).rows[0];
    // The preview line is one of the new editor tools. With that switch off it is not read, so the save is as before.
    // One a bot wrote can still be changed or taken out by the person who finishes the newsletter.
    if (input.body.preheader != null && (String(draft.preheader || '') !== '' || await newsletterSwitchOn(input.pool, NEWSLETTER_RICH_FLAG))) {
      const lined = (await input.pool.query(
        `update newsletter_studio_drafts set preheader = $2 where id = $1 returning *`,
        [draft.id, readPreheader(input.body.preheader)],
      )).rows[0];
      return { status: 200, body: { draft: draftOut(lined), saved: true } };
    }
    return { status: 200, body: { draft: draftOut(row), saved: true } };
  }

  if (input.method === 'POST' && input.parts[3] === 'duplicate') {
    const row = (await input.pool.query(
      `insert into newsletter_studio_drafts (created_by, brand, subject, html, audience, source_id)
       values ($1, $2, $3, $4, $5::jsonb, $6) returning *`,
      [actor.email, draft.brand, draft.subject, draft.html, JSON.stringify(draft.audience || {}), draft.id],
    )).rows[0];
    if (draft.preheader) {
      const lined = (await input.pool.query(`update newsletter_studio_drafts set preheader = $2 where id = $1 returning *`, [row.id, draft.preheader])).rows[0];
      return { status: 200, body: { draft: draftOut(lined) } };
    }
    return { status: 200, body: { draft: draftOut(row) } };
  }

  if (input.method === 'POST' && input.parts[3] === 'preview') {
    const audience = readAudience(input.body.audience || draft.audience, actor);
    // The page asks twice. `pictureOnly` is the email as it will look, and it never waits for the
    // count: nobody is looked up for it. The other call counts, as before. Sending plans the
    // audience again on its own (queueSend), whatever was asked here.
    const pictureOnly = input.body.pictureOnly === true;
    const plan = pictureOnly ? null : await planAudience(input.pool, actor, audience);
    const sample = plan?.ready[0];
    const html = readHtml(input.body.html || draft.html);
    const subject = readSubject(input.body.subject != null ? input.body.subject : draft.subject);
    const previewImages = await previewImageMap(input.pool, imageIdsInHtml(html));
    // A bot gets counts and its own words back. No family's name, email, or record id: the
    // preview is filled with a made-up person. So is the picture that comes before the count.
    const shown = pictureOnly ? { ...BOT_PREVIEW_PERSON, locationId: audience.locationIds[0] }
      : bot ? (sample ? { ...BOT_PREVIEW_PERSON, locationId: sample.locationId } : null) : sample;
    // Not the family's real link: that one works, and somebody looking at the preview could press it.
    const previewUnsub = '#';
    const preheader = String(draft.preheader || '');
    const previewBody = shown
      ? (deliveredParts({
        brand: brandOf(draft.brand), html, person: shown, locationId: shown.locationId,
        unsubscribeUrl: previewUnsub, preview: true, previewImages, preheader,
      })?.html || wrapNewsletter({ brand: brandOf(draft.brand), bodyHtml: html, preview: true, unsubscribeUrl: previewUnsub, preheader }))
      : wrapNewsletter({ brand: brandOf(draft.brand), bodyHtml: html, preview: true, unsubscribeUrl: previewUnsub, preheader });
    const picture = { html: previewBody, subject, ...(preheader ? { preheader } : {}), deliveryOn: emailChannelEnabled(input.env), testMode: outboundRestricted(input.env) };
    if (!plan) return { status: 200, body: { pictureOnly: true, ...picture } };
    return {
      status: 200,
      body: {
        recipientCount: plan.recipientCount,
        familyCount: plan.familyCount,
        held: bot ? plan.held.map(row => ({ reason: row.reason })) : plan.held,
        summary: {
          schools: audience.locationIds.map(id => SCHOOL_NAMES[id] || id),
          presets: audience.presets.map(id => BUILTIN_AUDIENCES.find(row => row.id === id)?.name || id),
          groups: audience.groupIds.length,
          members: audience.includeMembers,
          leads: audience.includeLeads,
          programs: audience.programs,
          ranks: audience.ranks,
          leadStatuses: audience.includeLeads ? audience.leadStatuses.map(status => ({
            new: 'New', booked: 'Booked', showed: 'Showed', no_show: 'No show', enrolled: 'Enrolled', cold: 'Cold',
          }[status] || status)) : [],
          ready: plan.recipientCount,
          held: plan.held.length,
        },
        sample: bot ? null : sample ? { name: sample.name, email: sample.email } : null,
        ...picture,
      },
    };
  }

  if (input.method === 'POST' && input.parts[3] === 'test') {
    if (!isValidEmail(actor.email) || actor.email.startsWith('bot:')) {
      throw new CrmError(400, 'bad_recipient', 'Sign in with a staff email to send a test.');
    }
    return { status: 200, body: await sendNewsletterTest(input, draft, actor.email, actor.locationIds[0] || 'waunakee') };
  }

  if (input.method === 'POST' && (input.parts[3] === 'send' || input.parts[3] === 'schedule')) {
    if (input.body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the send first.');
    if (bot) throw new CrmError(403, 'bot_cannot_send', 'A bot can prepare a draft. A person sends it.');
    if (String(draft.status) !== 'draft') {
      throw new CrmError(409, 'already_sent', 'This newsletter is already scheduled, queued, or sent. Cancel the schedule to change it.');
    }
    const audience = readAudience(input.body.audience || draft.audience, actor);
    let when: Date | null = null;
    let local: string | null = null;
    if (input.parts[3] === 'schedule') {
      local = String(input.body.scheduledLocal || '');
      when = chicagoLocalToDate(local);
      if (when.getTime() <= (input.now || new Date()).getTime()) {
        throw new CrmError(400, 'bad_schedule', 'Pick a future time in America/Chicago.');
      }
    }
    const queued = await queueSend(input, actor, { ...draft, html: input.body.html || draft.html, subject: input.body.subject || draft.subject }, audience, when, local);
    const remaining = (await input.pool.query(
      `select count(*)::int as n from newsletter_studio_recipients where send_row_id = $1 and status in ('pending', 'sending')`,
      [queued.send.id],
    )).rows[0];
    return { status: 200, body: { queued: true, scheduled: !!when, send: queued.send, recipientCount: queued.plan.recipientCount, remaining: Number(remaining?.n || 0) } };
  }

  if (input.method === 'POST' && input.parts[3] === 'reschedule') {
    if (String(draft.status) !== 'scheduled' || !draft.send_id) throw new CrmError(409, 'not_scheduled', 'Only a scheduled newsletter can be moved.');
    const local = String(input.body.scheduledLocal || '');
    const when = chicagoLocalToDate(local);
    if (when.getTime() <= (input.now || new Date()).getTime()) throw new CrmError(400, 'bad_schedule', 'Pick a future time in America/Chicago.');
    await input.pool.query(
      `update newsletter_studio_sends set scheduled_at = $2 where send_id = $1 and status = 'scheduled'`,
      [draft.send_id, when.toISOString()],
    );
    await input.pool.query(
      `update newsletter_studio_drafts set scheduled_at = $2, scheduled_local = $3, updated_at = now() where id = $1`,
      [draft.id, when.toISOString(), local],
    );
    return { status: 200, body: { rescheduled: true, scheduledLocal: local } };
  }

  if (input.method === 'POST' && input.parts[3] === 'retry-uncertain') {
    if (!draft.send_id) throw new CrmError(409, 'not_sending', 'Nothing is waiting.');
    const send = (await input.pool.query(`select id, send_id from newsletter_studio_sends where send_id = $1`, [draft.send_id])).rows[0];
    if (!send) throw new CrmError(404, 'not_found', 'Not found.');
    const uncertain = (await input.pool.query(
      `select id, email from newsletter_studio_recipients where send_row_id = $1 and status = 'uncertain'`,
      [send.id],
    )).rows;
    let retried = 0;
    let reconciled = 0;
    for (const row of uncertain) {
      const key = outboundIdempotencyKey('newsletter', recipientKey(String(row.email)), String(send.send_id));
      const log = (await input.pool.query(
        `select status, provider_message_id from outbound_message_log where idempotency_key = $1 order by created_at desc limit 1`,
        [key],
      )).rows[0];
      if (log && String(log.status) === 'sent') {
        await input.pool.query(
          `update newsletter_studio_recipients set status = 'duplicate', reason = 'already_sent', provider_message_id = $2 where id = $1`,
          [row.id, log.provider_message_id],
        );
        reconciled += 1;
        continue;
      }
      // Retry only when the log shows the provider never accepted the message.
      if (log && ['failed', 'disabled', 'dropped'].includes(String(log.status)) && !log.provider_message_id) {
        await input.pool.query(`update newsletter_studio_recipients set status = 'pending', reason = $2 where id = $1`, [row.id, await onlyAdded(input.pool, String(row.email)) ? ADDED_ADULT : null]);
        retried += 1;
      }
    }
    if (retried) await deliverNewsletterBatch({ pool: input.pool, env: input.env, deps: input.deps, now: input.now, sendRowId: String(send.id) });
    return { status: 200, body: { retried, reconciled } };
  }

  if (input.method === 'POST' && input.parts[3] === 'continue') {
    if (!draft.send_id) throw new CrmError(409, 'not_sending', 'Nothing is waiting to send.');
    const send = (await input.pool.query(`select id from newsletter_studio_sends where send_id = $1`, [draft.send_id])).rows[0];
    if (!send) throw new CrmError(404, 'not_found', 'Not found.');
    await deliverNewsletterBatch({ pool: input.pool, env: input.env, deps: input.deps, now: input.now, sendRowId: String(send.id) });
    const remaining = (await input.pool.query(
      `select count(*)::int as n from newsletter_studio_recipients where send_row_id = $1 and status in ('pending', 'sending')`,
      [send.id],
    )).rows[0];
    return { status: 200, body: { remaining: Number(remaining?.n || 0) } };
  }

  if (input.method === 'POST' && input.parts[3] === 'cancel') {
    if (String(draft.status) !== 'scheduled') throw new CrmError(409, 'not_scheduled', 'Only a scheduled newsletter can be canceled.');
    await input.pool.query(`update newsletter_studio_drafts set status = 'draft', send_id = null, scheduled_at = null, scheduled_local = null, updated_at = now() where id = $1`, [draft.id]);
    if (draft.send_id) {
      await input.pool.query(`update newsletter_studio_sends set status = 'canceled', finished_at = now() where send_id = $1 and status = 'scheduled'`, [draft.send_id]);
    }
    return { status: 200, body: { canceled: true } };
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}

export async function recordNewsletterProviderEvent(pool: Sql, type: string, data: Record<string, unknown>): Promise<boolean> {
  const id = String(data.email_id || data.id || '');
  if (!id) return false;
  if (type === 'email.opened') {
    const updated = await pool.query(
      `update newsletter_studio_recipients set opened_at = coalesce(opened_at, now()) where provider_message_id = $1`,
      [id],
    );
    return (updated.rowCount || 0) > 0;
  }
  if (type === 'email.clicked') {
    const updated = await pool.query(
      `update newsletter_studio_recipients set clicked_at = coalesce(clicked_at, now()), opened_at = coalesce(opened_at, now()) where provider_message_id = $1`,
      [id],
    );
    return (updated.rowCount || 0) > 0;
  }
  if (type === 'email.complained' || type === 'email.bounced' || type === 'email.suppressed') {
    await pool.query(
      `update newsletter_studio_recipients set status = case when status = 'sent' then status else status end, reason = $2
        where provider_message_id = $1`,
      [id, type.slice('email.'.length)],
    );
    return true;
  }
  return false;
}
