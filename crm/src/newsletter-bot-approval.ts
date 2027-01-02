/**
 * A newsletter a bot wants sent to families, and the owner's yes.
 *
 * The owner's answer of Dec 29, 2026: a bot may send a newsletter "with my approval tap". So a bot
 * key never sends one to families by itself. With the switch newsletter_bot_send on, the bot's send
 * call only writes down that it asks. Nothing goes out. An owner opens the newsletter in the studio,
 * reads it, and approves it there. Only that tap sends it.
 *
 * What is approved is one exact newsletter: the mark (previewHash) of its side, subject, preview
 * line, words, pictures and audience, as they were when the bot asked. If any of that is changed
 * afterwards, by the bot or by a person, the ask no longer fits and cannot be approved. The bot has
 * to ask again, or a person sends the newsletter from the studio the usual way.
 *
 * A bot key can never approve. The approval is a staff route, a bot key is refused on it, and the
 * one who approves must be an owner of every school.
 *
 * Nothing new is stored for this. The ask is a row in crm_bot_audit, where every bot action is
 * written down already (the preview's mark is read from there too). The owner's yes or no is a row
 * in audit_log that names the ask.
 */
import { createHash } from 'node:crypto';
import type { Actor } from './auth.ts';
import { auditBot, botAsStaff, BOT_SCOPES, type BotActor, type BotScope } from './bot-auth.ts';
import { SIDE_LOCATIONS, type Side } from './brand-side.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { planAudience, readAudience, SCHOOL_NAMES, type NewsletterAudience } from './newsletter-audience.ts';
import type { Problem } from './newsletter-doc.ts';
import { NEWSLETTER_BOT_FLAG, NEWSLETTER_BOT_SEND_FLAG, newsletterSwitchOn } from './newsletter-flag.ts';
import { isOwner } from './owner-rules.ts';
import { isUuid, withTx, type SqlPool } from './query.ts';

type Row = Record<string, any>;

/** In crm_bot_audit: the bot asked for this newsletter to be sent. */
export const BOT_SEND_ASKED = 'bot_newsletter_send_asked';
/** In crm_bot_audit: a newsletter of this key went to families, after an owner approved it. The day limit counts these. */
export const BOT_SEND_DONE = 'bot_newsletter_send';
/** In audit_log, by the owner: yes, and no. */
export const BOT_SEND_APPROVED = 'newsletter_bot_send_approved';
export const BOT_SEND_DECLINED = 'newsletter_bot_send_declined';

/** The most newsletters of one key that go to families in 24 hours, and the most times it may ask. */
export const BOT_SENDS_A_DAY = 2;
export const BOT_ASKS_A_DAY = 6;

export function sidesOfBot(bot: BotActor): Side[] {
  return (['lvlup', 'goninja'] as Side[]).filter(side => SIDE_LOCATIONS[side].some(id => bot.locationIds.includes(id)));
}

export function sideName(side: string): string {
  return side === 'goninja' ? 'Go Ninja' : 'LVLUP';
}

/** The stored audience checked again before anything is counted or sent: a person may have changed it. */
export function storedAudience(draft: Row, bot: BotActor): { audience: NewsletterAudience } | { problems: Problem[] } {
  const brand = draft.brand === 'goninja' ? 'goninja' : 'lvlup';
  const stored = (draft.audience || {}) as Record<string, unknown>;
  const problems: Problem[] = [];
  if (!sidesOfBot(bot).includes(brand)) problems.push({ at: 'brand', problem: `This key has no ${sideName(brand)} school, so it cannot preview or send a ${sideName(brand)} newsletter.` });
  const schools = (Array.isArray(stored.locationIds) ? stored.locationIds.map(String) : []);
  for (const id of schools) {
    if (!bot.locationIds.includes(id) || !SIDE_LOCATIONS[brand].includes(id)) {
      problems.push({ at: 'audience.locationIds', problem: `The audience names ${SCHOOL_NAMES[id] || id.slice(0, 40)}, which is not a ${sideName(brand)} school of this key. Send "audience" again with this key's schools.` });
    }
  }
  if (problems.length) return { problems };
  const mine = SIDE_LOCATIONS[brand].filter(id => bot.locationIds.includes(id));
  try {
    return { audience: readAudience({ ...stored, locationIds: schools.length ? schools : mine }, botAsStaff(bot)) };
  } catch (err) {
    return { problems: [{ at: 'audience', problem: err instanceof CrmError ? err.message : 'The audience could not be read.' }] };
  }
}

/** A mark of exactly what was previewed: the words, the look and who it is for. An ask and an approval both name it. */
export function previewHash(draft: Row, audience: NewsletterAudience): string {
  return createHash('sha256')
    .update(JSON.stringify([String(draft.brand), String(draft.subject || ''), String(draft.preheader || ''), String(draft.html || ''), audience]))
    .digest('hex').slice(0, 32);
}

export type BotSendAsk = {
  id: string; botId: string; botName: string; at: Date; hash: string; recipientCount: number;
  /** What the owner said, when they did. */
  answer: 'approved' | 'declined' | null;
};

/** The newest ask for this newsletter, with the owner's answer to it when there is one. */
export async function latestBotSendAsk(pool: SqlPool, draftId: string): Promise<BotSendAsk | null> {
  const row = (await pool.query(
    `select id, bot_id, bot_name, at, detail from crm_bot_audit
      where action = $1 and entity_id = $2 order by at desc, id desc limit 1`,
    [BOT_SEND_ASKED, draftId],
  )).rows[0];
  if (!row) return null;
  const said = (await pool.query(
    `select action from audit_log
      where entity_type = 'newsletter_draft' and entity_id = $1 and action in ($2, $3) and detail->>'requestId' = $4
      order by at desc limit 1`,
    [draftId, BOT_SEND_APPROVED, BOT_SEND_DECLINED, String(row.id)],
  )).rows[0];
  return {
    id: String(row.id), botId: String(row.bot_id), botName: String(row.bot_name), at: new Date(row.at),
    hash: String(row.detail?.hash || ''), recipientCount: Number(row.detail?.recipientCount || 0),
    answer: !said ? null : said.action === BOT_SEND_APPROVED ? 'approved' : 'declined',
  };
}

async function countInDay(pool: SqlPool, botId: string, action: string): Promise<number> {
  return Number((await pool.query(
    `select count(*)::int as n from crm_bot_audit where bot_id = $1 and action = $2 and at > now() - interval '24 hours'`,
    [botId, action],
  )).rows[0]?.n || 0);
}

/**
 * The bot asks. Nothing is sent. The same ask made twice, by a retry, is one ask: while the newest
 * one is still waiting and is for this exact newsletter, it is given back and nothing is written.
 */
export async function askBotSend(pool: SqlPool, bot: BotActor, draft: Row, hash: string, counts: { recipientCount: number; familyCount: number }, locationId: string | null): Promise<BotSendAsk> {
  const before = await latestBotSendAsk(pool, String(draft.id));
  if (before && !before.answer && before.hash === hash && before.botId === bot.id) return before;
  const sends = await countInDay(pool, bot.id, BOT_SEND_DONE);
  if (sends >= BOT_SENDS_A_DAY) {
    throw new CrmError(429, 'bot_day_limit', `This key sent ${sends} newsletters to families in the last 24 hours, and ${BOT_SENDS_A_DAY} is the most. A person can send this one from the studio.`);
  }
  const asks = await countInDay(pool, bot.id, BOT_SEND_ASKED);
  if (asks >= BOT_ASKS_A_DAY) {
    throw new CrmError(429, 'bot_day_limit', `This key asked an owner to send a newsletter ${asks} times in the last 24 hours, and ${BOT_ASKS_A_DAY} is the most. Wait for the owner's answer.`);
  }
  await auditBot(pool, bot, BOT_SEND_ASKED, locationId, 'newsletter_draft', String(draft.id), { hash, recipientCount: counts.recipientCount, familyCount: counts.familyCount });
  const made = await latestBotSendAsk(pool, String(draft.id));
  if (!made) throw new CrmError(500, 'not_saved', 'The ask was not saved. Nothing was sent. Try again.');
  return made;
}

/** Where an ask stands, as the bot reads it. */
export function botSendState(draft: Row, bot: BotActor, ask: BotSendAsk | null): { state: string; askedAt: Date; recipientCount: number; message: string } | null {
  if (!ask) return null;
  const base = { askedAt: ask.at, recipientCount: ask.recipientCount };
  if (ask.answer === 'approved') return { ...base, state: 'approved', message: 'An owner approved it. It was sent the studio\'s usual way.' };
  if (ask.answer === 'declined') return { ...base, state: 'declined', message: 'An owner said no. Nothing was sent. Do not ask again for the same newsletter unless a person tells you to.' };
  if (String(draft.status) !== 'draft') return { ...base, state: 'closed', message: 'A person scheduled or sent this newsletter from the studio. The ask is no longer needed.' };
  const stored = storedAudience(draft, bot);
  if ('problems' in stored || previewHash(draft, stored.audience) !== ask.hash) {
    return { ...base, state: 'changed', message: 'The newsletter was changed after the ask, so the ask no longer fits it. Nothing was sent. Preview it again and ask again.' };
  }
  return { ...base, state: 'waiting', message: 'Waiting for an owner to approve it in the newsletter studio. Nothing was sent.' };
}

/** The key that asked, as it is now. Null when it was turned off, ran out, or may no longer send. */
async function botOfAsk(pool: SqlPool, ask: BotSendAsk): Promise<BotActor | null> {
  if (!isUuid(ask.botId)) return null;
  const row = (await pool.query(
    `select id, name, location_ids, scopes, expires_at, revoked_at from crm_bot_credentials where id = $1`,
    [ask.botId],
  )).rows[0];
  if (!row || row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return null;
  const known = new Set<string>(BOT_SCOPES);
  const scopes = (row.scopes as string[]).map(String).filter((scope): scope is BotScope => known.has(scope));
  if (!scopes.includes('messages.draft') || !scopes.includes('newsletter.send')) return null;
  return { id: String(row.id), name: String(row.name), locationIds: (row.location_ids as string[]).map(String), scopes, email: 'bot:' + String(row.name) };
}

/** Is a bot allowed to have its newsletters sent at all, right now? All three switches, as on the bot's own route. */
async function botSendOn(pool: SqlPool): Promise<boolean> {
  return await featureOn(pool, 'bot_access').catch(() => false)
    && await newsletterSwitchOn(pool, NEWSLETTER_BOT_FLAG)
    && await newsletterSwitchOn(pool, NEWSLETTER_BOT_SEND_FLAG);
}

/** The drafts in this list that a bot asked to send and nobody has answered. For the list in the studio. */
export async function draftsWithOpenAsk(pool: SqlPool, draftIds: string[]): Promise<Set<string>> {
  const ids = draftIds.filter(isUuid);
  if (!ids.length) return new Set();
  const asks = (await pool.query(
    `select distinct on (entity_id) entity_id, id from crm_bot_audit
      where action = $1 and entity_id = any($2::text[]) order by entity_id, at desc, id desc`,
    [BOT_SEND_ASKED, ids],
  )).rows;
  if (!asks.length) return new Set();
  const answered = new Set((await pool.query(
    `select detail->>'requestId' as id from audit_log
      where entity_type = 'newsletter_draft' and entity_id = any($1::uuid[]) and action in ($2, $3)`,
    [asks.map(row => String(row.entity_id)), BOT_SEND_APPROVED, BOT_SEND_DECLINED],
  )).rows.map(row => String(row.id)));
  return new Set(asks.filter(row => !answered.has(String(row.id))).map(row => String(row.entity_id)));
}

const CHICAGO = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

type Looked = {
  ask: BotSendAsk;
  /** Why it cannot be approved as it stands. Empty when it can. */
  state: 'waiting' | 'changed' | 'key_off' | 'switch_off';
  words: string;
  bot: BotActor | null;
  audience: NewsletterAudience | null;
  hash: string;
};

/** The ask for this newsletter that still waits, and whether it can be approved as the newsletter is now. */
async function look(pool: SqlPool, draft: Row): Promise<Looked | null> {
  if (String(draft.status) !== 'draft') return null;
  const ask = await latestBotSendAsk(pool, String(draft.id));
  if (!ask || ask.answer) return null;
  const none = { ask, bot: null, audience: null, hash: '' };
  if (!(await botSendOn(pool))) {
    return { ...none, state: 'switch_off', words: 'Sending for a bot is turned off, so this cannot be approved. You can still send the newsletter yourself with Send.' };
  }
  const bot = await botOfAsk(pool, ask);
  if (!bot) {
    return { ...none, state: 'key_off', words: 'The key that asked was turned off or may no longer send, so this cannot be approved. You can still send the newsletter yourself with Send.' };
  }
  const stored = storedAudience(draft, bot);
  const hash = 'problems' in stored ? '' : previewHash(draft, stored.audience);
  if ('problems' in stored || hash !== ask.hash) {
    return { ...none, bot, state: 'changed', words: 'This newsletter was changed after the bot asked. An approval is for the exact newsletter the bot asked about, so this one cannot be approved. Send it yourself with Send, or have the bot ask again.' };
  }
  return { ask, bot, audience: stored.audience, hash, state: 'waiting', words: '' };
}

/** What the owner sees on a newsletter a bot asked to send. Null for everybody else and when nothing waits. */
export async function botSendCard(pool: SqlPool, actor: Actor, draft: Row): Promise<Row | null> {
  if (!isOwner(actor)) return null;
  const found = await look(pool, draft);
  if (!found) return null;
  const card: Row = {
    id: found.ask.id, bot: found.ask.botName, askedAt: found.ask.at, asked: CHICAGO.format(found.ask.at), askedCount: found.ask.recipientCount,
    state: found.state, words: found.words,
  };
  if (found.state !== 'waiting' || !found.bot || !found.audience) return card;
  // Counted the way the send will count: with the key's own schools.
  const plan = await planAudience(pool, botAsStaff(found.bot), found.audience);
  return {
    ...card, hash: found.hash, recipientCount: plan.recipientCount, familyCount: plan.familyCount, heldCount: plan.held.length,
    schools: found.audience.locationIds.map(id => SCHOOL_NAMES[id] || id),
  };
}

export type BotSendDecision = {
  pool: SqlPool;
  actor: Actor;
  /** True when the call came with a bot key. A bot key never decides. */
  byBot: boolean;
  draft: Row;
  what: 'approve' | 'decline';
  body: Record<string, unknown>;
  /** The studio's own send path, given by the studio. */
  queue: (staff: Actor, claimed: Row, audience: NewsletterAudience) => Promise<{ send: Row; plan: { recipientCount: number } }>;
};

/**
 * The owner's tap. "approve" sends the exact newsletter the bot asked about, to the number of people
 * the owner was shown, through the studio's own send path. "decline" says no and sends nothing.
 */
export async function decideBotSend(input: BotSendDecision): Promise<{ status: number; body: Row }> {
  const { pool, actor, draft, body } = input;
  if (input.byBot || String(actor.email || '').startsWith('bot:')) {
    throw new CrmError(403, 'bot_cannot_approve', 'A bot key cannot approve a send. An owner approves it in the newsletter studio.');
  }
  if (!isOwner(actor)) {
    throw new CrmError(403, 'owner_only', 'Only an owner can approve a newsletter that a bot asks to send.');
  }
  if (String(draft.status) !== 'draft') {
    throw new CrmError(409, 'already_sent', 'This newsletter is already scheduled, queued, or sent.');
  }
  const found = await look(pool, draft);
  if (!found || found.ask.id !== String(body.requestId || '')) {
    throw new CrmError(409, 'no_request', 'No bot is waiting for an answer about this newsletter. Open it again to see how it stands.');
  }
  const location = found.audience?.locationIds[0] || null;
  if (input.what === 'decline') {
    await pool.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'newsletter_draft', $3, $4, $5::jsonb)`,
      [actor.email, BOT_SEND_DECLINED, draft.id, location, JSON.stringify({ requestId: found.ask.id, bot: found.ask.botName, hash: found.ask.hash })],
    );
    return { status: 200, body: { declined: true, sent: false } };
  }
  if (found.state !== 'waiting' || !found.bot || !found.audience) {
    throw new CrmError(409, found.state === 'changed' ? 'changed_since_request' : 'cannot_approve', found.words);
  }
  // The owner approves the newsletter they were shown. Its mark comes back with the tap.
  if (String(body.hash || '') !== found.hash) {
    throw new CrmError(409, 'changed_since_request', 'This newsletter is not the one you were shown. Open it again, read it, and approve it again.');
  }
  if (body.confirm !== true) throw new CrmError(400, 'confirm_required', 'Confirm the send first.');
  const staff = botAsStaff(found.bot);
  const plan = await planAudience(pool, staff, found.audience);
  if (Number(body.recipientCount) !== plan.recipientCount) {
    throw new CrmError(409, 'audience_changed', `This newsletter goes to ${plan.recipientCount} addresses now, not the number you were shown. Open it again and approve it again.`);
  }
  const sends = await countInDay(pool, found.bot.id, BOT_SEND_DONE);
  if (sends >= BOT_SENDS_A_DAY) {
    throw new CrmError(429, 'bot_day_limit', `Newsletters from this key went to families ${sends} times in the last 24 hours, and ${BOT_SENDS_A_DAY} is the most. You can send this one yourself with Send.`);
  }
  // Two taps at once must be one send. Both get the same send id here, and the send path gives each
  // address only one copy for one send id.
  const claimed = (await pool.query(
    `update newsletter_studio_drafts set send_id = coalesce(send_id, gen_random_uuid()) where id = $1 and status = 'draft' returning *`,
    [draft.id],
  )).rows[0];
  if (!claimed) throw new CrmError(409, 'already_sent', 'This newsletter is already scheduled, queued, or sent.');
  // The words did not change between the look and the claim: the row that is sent is the row that was approved.
  if (previewHash(claimed, found.audience) !== found.hash) {
    throw new CrmError(409, 'changed_since_request', 'This newsletter was changed a moment ago. Nothing was sent. Open it again.');
  }
  const queued = await input.queue(staff, claimed, found.audience);
  const bot = found.bot;
  const detail = { requestId: found.ask.id, bot: bot.name, hash: found.hash, recipientCount: queued.plan.recipientCount, sendId: String(queued.send.send_id) };
  // Written once for one ask, also when two taps got this far together. The lock makes the
  // second tap wait, so it sees the first tap's row and does not count a second send.
  await withTx(pool, async client => {
    await client.query(`select id from newsletter_studio_drafts where id = $1 for update`, [draft.id]);
    const noted = await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       select $1, $2, 'newsletter_draft', $3::uuid, $4, $5::jsonb
        where not exists (select 1 from audit_log where entity_type = 'newsletter_draft' and entity_id = $3::uuid and action = $2 and detail->>'requestId' = $6)`,
      [actor.email, BOT_SEND_APPROVED, draft.id, location, JSON.stringify(detail), found.ask.id],
    );
    if (noted.rowCount) await auditBot(client, bot, BOT_SEND_DONE, location, 'newsletter_draft', String(draft.id), { ...detail, approvedBy: actor.email });
  });
  const remaining = (await pool.query(
    `select count(*)::int as n from newsletter_studio_recipients where send_row_id = $1 and status in ('pending', 'sending')`,
    [queued.send.id],
  )).rows[0];
  return { status: 200, body: { approved: true, queued: true, send: queued.send, recipientCount: queued.plan.recipientCount, remaining: Number(remaining?.n || 0) } };
}
