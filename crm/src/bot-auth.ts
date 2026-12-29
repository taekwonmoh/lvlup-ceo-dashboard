/**
 * Scoped bot credentials. A bot token is not a staff login.
 * The plaintext is shown once. Only the SHA-256 hash is stored.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { platformRoleOf, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { isUuid, type Sql } from './query.ts';

export const BOT_TOKEN_PREFIX = 'lvlupbot_';

export const BOT_SCOPES = [
  'first_class.read',
  'first_class.attendance',
  'inbox.read',
  'inbox.draft',
  'hold_cancel.read',
  'hold_cancel.request',
  'messages.preview',
  'messages.draft',
  'schedule.prepare',
  'events.prepare',
  'party.concierge',
  // A test copy of a newsletter to the person who made the key. Nobody else gets it.
  'newsletter.test',
  // Ask for a newsletter to go to families. It also needs the switch newsletter_bot_send, which is off, and
  // an owner approves each one in the studio before anything is sent (newsletter-bot-approval.ts).
  'newsletter.send',
] as const;

export type BotScope = (typeof BOT_SCOPES)[number];

export type BotActor = {
  id: string;
  name: string;
  locationIds: string[];
  scopes: BotScope[];
  email: string;
};

const SCOPE_SET = new Set<string>(BOT_SCOPES);

export function hashBotToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function looksLikeBotToken(authorization: string): boolean {
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  return token.startsWith(BOT_TOKEN_PREFIX);
}

export function botTokenFrom(authorization: string): string {
  return authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
}

export function mintBotToken(): { token: string; prefix: string; hash: string } {
  const token = BOT_TOKEN_PREFIX + randomBytes(32).toString('base64url');
  return { token, prefix: token.slice(0, 16), hash: hashBotToken(token) };
}

export function readScopes(value: unknown): BotScope[] {
  const scopes = [...new Set((Array.isArray(value) ? value : []).map(item => String(item ?? '').trim()))];
  if (!scopes.length) throw new CrmError(400, 'bad_scope', 'Give the bot at least one action.');
  if (scopes.some(scope => !SCOPE_SET.has(scope))) throw new CrmError(400, 'bad_scope', 'That action is not on the bot allowlist.');
  return scopes as BotScope[];
}

export function readSchools(value: unknown): string[] {
  const schools = [...new Set((Array.isArray(value) ? value : []).map(item => String(item ?? '').trim()))];
  if (!schools.length) throw new CrmError(400, 'bad_location', 'Pick at least one school.');
  if (schools.some(id => !isLocationId(id))) throw new CrmError(400, 'bad_location', 'Unknown school.');
  return schools;
}

export function assertOwner(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (platformRoleOf(actor) !== 'owner') {
    throw new CrmError(403, 'forbidden', 'Only the platform owner can manage bot credentials.');
  }
  return actor;
}

export function botCan(bot: BotActor, scope: BotScope, locationId?: string | null): void {
  if (!bot.scopes.includes(scope)) throw new CrmError(403, 'bot_scope', 'This bot cannot do that.');
  if (locationId && !bot.locationIds.includes(locationId)) throw new CrmError(404, 'not_found', 'Not found.');
}

/** A staff-shaped actor used only inside an allowlisted bot action. It is never a login. */
export function botAsStaff(bot: BotActor): Actor {
  return {
    role: 'staff',
    email: bot.email,
    locationIds: bot.locationIds.slice(),
    familyIds: [],
    memberId: null,
    canFinance: false,
    platformRole: 'front_desk',
    exp: Math.floor(Date.now() / 1000) + 300,
  };
}

export async function requireBotAccess(db: Sql): Promise<void> {
  if (!(await featureOn(db, 'bot_access'))) {
    throw new CrmError(409, 'bot_access_off', 'Bot access is off.');
  }
}

export async function authenticateBot(db: Sql, authorization: string): Promise<BotActor> {
  await requireBotAccess(db);
  const token = botTokenFrom(authorization);
  if (!token.startsWith(BOT_TOKEN_PREFIX) || token.length < 20) {
    throw new CrmError(401, 'unauthorized', 'Sign in required.');
  }
  const hash = hashBotToken(token);
  const prefix = token.slice(0, 16);
  const rows = (await db.query(
    `select id, name, token_hash, location_ids, scopes, expires_at, revoked_at
       from crm_bot_credentials
      where token_prefix = $1`,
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
  await db.query(`update crm_bot_credentials set last_used_at = now() where id = $1`, [row.id]);
  const name = String(row.name);
  return {
    id: String(row.id),
    name,
    locationIds: (row.location_ids as string[]).map(String),
    scopes: (row.scopes as string[]).filter((scope): scope is BotScope => SCOPE_SET.has(scope)),
    email: 'bot:' + name,
  };
}

export async function auditBot(
  db: Sql,
  bot: BotActor,
  action: string,
  locationId: string | null,
  entityType: string | null,
  entityId: string | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `insert into crm_bot_audit (bot_id, bot_name, action, location_id, entity_type, entity_id, detail)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [bot.id, bot.name, action, locationId, entityType, entityId, JSON.stringify(detail)],
  );
  await db.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
     values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [bot.email, action, entityType || 'bot', entityId && isUuid(entityId) ? entityId : null, locationId, JSON.stringify({ bot: bot.name, ...detail })],
  );
}
