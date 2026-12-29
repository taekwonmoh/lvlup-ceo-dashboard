/**
 * Bot API. Default deny. A bot token never opens a staff route.
 *
 * GET  /v1/bot/first-classes?locationId=
 * POST /v1/bot/first-classes/:id/here|absent|undo
 * GET  /v1/bot/inbox?locationId=
 * GET  /v1/bot/inbox/:id
 * POST /v1/bot/inbox/:id/draft
 * GET  /v1/bot/hold-cancel?locationId=
 * POST /v1/bot/hold-cancel
 * POST /v1/bot/messages/preview
 * POST /v1/bot/messages/draft
 * POST /v1/bot/schedule/draft
 * POST /v1/bot/events/draft
 * POST /v1/bot/participants/preview
 */
import { CrmError } from './errors.ts';
import { firstClassDesk, markFirstClass, type Mark } from './first-class-desk.ts';
import { handleConversations } from './conversations.ts';
import { listHoldCancelQueue, submitHoldCancelRequest, type HoldCancelEnv } from './scheduled-cancel.ts';
import { handleStaffMessages } from './staff-messages.ts';
import { handleParticipants } from './participant-mail.ts';
import type { OutboundEnv } from './outbound.ts';
import { noticeDepsFor } from './member-notices.ts';
import { chicagoToday } from './dates.ts';
import type { SqlPool } from './query.ts';
import { auditBot, botAsStaff, botCan, type BotActor, type BotScope } from './bot-auth.ts';

type Answer = { status: number; body: unknown };

export function isBotPath(parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'bot';
}

function stripContact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripContact);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'phone' || key === 'email' || key === 'typed' || key === 'texts') continue;
    out[key] = stripContact(item);
  }
  return out;
}

async function saveDraft(pool: SqlPool, bot: BotActor, kind: string, locationId: string, payload: Record<string, unknown>) {
  botCan(bot, kind === 'inbox_reply' ? 'inbox.draft' : kind === 'schedule' ? 'schedule.prepare' : kind === 'event' ? 'events.prepare' : 'messages.draft', locationId);
  const row = (await pool.query(
    `insert into crm_bot_drafts (bot_id, created_by, kind, location_id, payload)
     values ($1, $2, $3, $4, $5::jsonb) returning id, kind, location_id, status, created_at`,
    [bot.id, bot.email, kind, locationId, JSON.stringify(payload)],
  )).rows[0];
  await auditBot(pool, bot, 'bot_draft', locationId, 'bot_draft', String(row.id), { kind });
  return { status: 200, body: { draft: row, sent: false } };
}

export async function handleBotRoutes(input: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  bot: BotActor;
  body: Record<string, unknown>;
  pool: SqlPool;
  env: OutboundEnv & HoldCancelEnv;
  now?: Date;
}): Promise<Answer> {
  const { method, parts, bot, body, pool } = input;
  const now = input.now || new Date();
  const staff = botAsStaff(bot);
  const area = parts[2] || '';

  if (method === 'GET' && area === 'first-classes' && parts.length === 3) {
    botCan(bot, 'first_class.read');
    const locationId = input.search.get('locationId') || '';
    if (locationId) botCan(bot, 'first_class.read', locationId);
    const desk = await firstClassDesk(pool, staff, locationId, now);
    await auditBot(pool, bot, 'bot_first_class_read', locationId || null, 'first_class', null);
    return { status: 200, body: stripContact(desk) };
  }
  if (method === 'POST' && area === 'first-classes' && parts.length === 5) {
    botCan(bot, 'first_class.attendance');
    const mark = parts[4];
    if (mark !== 'here' && mark !== 'absent' && mark !== 'undo') throw new CrmError(404, 'not_found', 'Not found.');
    const result = await markFirstClass(pool, staff, parts[3], mark as Mark, body, now, input.env, 'bot', noticeDepsFor(pool, input.env));
    await auditBot(pool, bot, 'bot_first_class_' + mark, null, 'booking', parts[3]);
    return { status: 200, body: result };
  }
  if (area === 'inbox') {
    if (method === 'GET' && parts.length === 3) {
      botCan(bot, 'inbox.read');
      const locationId = input.search.get('locationId') || '';
      if (locationId) botCan(bot, 'inbox.read', locationId);
      const listed = await handleConversations({
        method, parts: ['v1', 'messages', 'conversations'], search: input.search, actor: staff, body: {}, env: input.env, pool,
      });
      await auditBot(pool, bot, 'bot_inbox_read', locationId || null, 'inbox', null);
      return listed;
    }
    if (method === 'GET' && parts.length === 4) {
      botCan(bot, 'inbox.read');
      const one = await handleConversations({
        method, parts: ['v1', 'messages', 'conversations', parts[3]], search: input.search, actor: staff, body: {}, env: input.env, pool,
      });
      await auditBot(pool, bot, 'bot_inbox_read', null, 'inbox', parts[3]);
      return one;
    }
    if (method === 'POST' && parts.length === 5 && parts[4] === 'draft') {
      const locationId = String(body.locationId || input.search.get('locationId') || '');
      return saveDraft(pool, bot, 'inbox_reply', locationId, { conversationId: parts[3], body: String(body.body || ''), channel: body.channel || 'email' });
    }
  }
  if (area === 'hold-cancel') {
    if (method === 'GET' && parts.length === 3) {
      botCan(bot, 'hold_cancel.read');
      const listed = await listHoldCancelQueue(pool, staff);
      const locationId = input.search.get('locationId') || '';
      const requests = ((listed.body as { requests: { locationId?: string; location_id?: string }[] }).requests || [])
        .filter(row => bot.locationIds.includes(String(row.locationId || row.location_id || '')))
        .filter(row => !locationId || String(row.locationId || row.location_id) === locationId);
      await auditBot(pool, bot, 'bot_hold_cancel_read', locationId || null, 'hold_cancel', null);
      return { status: 200, body: { requests, charged: false } };
    }
    if (method === 'POST' && parts.length === 3) {
      const locationId = String(body.locationId || '');
      botCan(bot, 'hold_cancel.request', locationId);
      const saved = await submitHoldCancelRequest(pool, input.env, { ...body, today: chicagoToday(now) });
      await auditBot(pool, bot, 'bot_hold_cancel_request', locationId, 'hold_cancel', null);
      return saved;
    }
  }
  if (method === 'POST' && area === 'messages' && parts[3] === 'preview') {
    botCan(bot, 'messages.preview');
    const preview = await handleStaffMessages({
      method: 'POST', parts: ['v1', 'messages', 'send'], actor: staff,
      // A bot writes to people on file only, never to a number or address somebody typed.
      body: { ...body, typed: undefined, confirm: false }, env: input.env, pool, now,
    });
    await auditBot(pool, bot, 'bot_message_preview', null, 'message', null);
    return preview;
  }
  if (method === 'POST' && area === 'messages' && parts[3] === 'draft') {
    const locationId = String(body.locationId || '');
    return saveDraft(pool, bot, 'message', locationId, body);
  }
  if (method === 'POST' && area === 'schedule' && parts[3] === 'draft') {
    const locationId = String(body.locationId || '');
    return saveDraft(pool, bot, 'schedule', locationId, body);
  }
  if (method === 'POST' && area === 'events' && parts[3] === 'draft') {
    const locationId = String(body.locationId || '');
    return saveDraft(pool, bot, 'event', locationId, body);
  }
  if (method === 'POST' && area === 'participants' && parts[3] === 'preview') {
    botCan(bot, 'messages.preview');
    const kind = body.eventId ? 'events' : 'schedule';
    const partsFor = kind === 'events'
      ? ['v1', 'events', String(body.eventId), 'participants', 'email']
      : ['v1', 'schedule', 'sessions', String(body.sessionId), 'participants', 'email'];
    const preview = await handleParticipants({
      method: 'POST', parts: partsFor, search: input.search, actor: staff,
      body: { ...body, confirm: false }, env: input.env, pool, now,
    });
    await auditBot(pool, bot, 'bot_participant_preview', String(body.locationId || '') || null, 'participants', String(body.sessionId || body.eventId || '') || null);
    return preview;
  }

  const denied: BotScope[] = [];
  void denied;
  throw new CrmError(403, 'bot_scope', 'This bot cannot do that.');
}

export function refuseBotOnStaffRoute(): never {
  throw new CrmError(403, 'bot_scope', 'A bot credential cannot use a staff login.');
}
