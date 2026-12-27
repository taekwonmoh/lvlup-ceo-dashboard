/**
 * Owner-only bot credential management.
 * GET/POST /v1/owner/bots
 * POST /v1/owner/bots/:id/revoke
 * GET /v1/crm-flags
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { featureMap, featureOn } from './feature-flags.ts';
import { assertUuid, type Sql } from './query.ts';
import { assertOwner, mintBotToken, readSchools, readScopes } from './bot-auth.ts';

type Answer = { status: number; body: unknown };

export function isOwnerBotPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'owner' || parts[2] !== 'bots') return false;
  if (parts.length === 3) return method === 'GET' || method === 'POST';
  return parts.length === 5 && method === 'POST' && parts[4] === 'revoke';
}

export function isCrmFlagsPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'crm-flags' && parts.length === 2;
}

function view(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    name: String(row.name),
    prefix: String(row.token_prefix),
    schools: row.location_ids,
    scopes: row.scopes,
    expiresAt: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
    revokedAt: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
    createdBy: String(row.created_by),
    createdAt: new Date(String(row.created_at)).toISOString(),
    lastUsedAt: row.last_used_at ? new Date(String(row.last_used_at)).toISOString() : null,
  };
}

export async function handleCrmFlags(db: Sql, actor: Actor | null): Promise<Answer> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  return { status: 200, body: { flags: await featureMap(db) } };
}

export async function handleOwnerBots(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
}): Promise<Answer> {
  const owner = assertOwner(input.actor);
  if (!(await featureOn(input.pool, 'bot_access'))) {
    throw new CrmError(409, 'bot_access_off', 'Bot access is off.');
  }
  if (input.method === 'GET') {
    const rows = (await input.pool.query(
      `select id, name, token_prefix, location_ids, scopes, expires_at, revoked_at, created_by, created_at, last_used_at
         from crm_bot_credentials order by created_at desc`,
    )).rows;
    return { status: 200, body: { bots: rows.map(view), scopes: undefined } };
  }
  if (input.parts.length === 5) {
    const id = assertUuid(input.parts[3]);
    const updated = await input.pool.query(
      `update crm_bot_credentials set revoked_at = coalesce(revoked_at, now()) where id = $1 returning id, name, token_prefix, location_ids, scopes, expires_at, revoked_at, created_by, created_at, last_used_at`,
      [id],
    );
    if (!updated.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
    await input.pool.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id) values ($1, 'bot_revoke', 'bot', $2)`,
      [owner.email, id],
    );
    return { status: 200, body: { bot: view(updated.rows[0]) } };
  }
  const name = String(input.body.name ?? '').trim();
  if (!name || name.length > 80) throw new CrmError(400, 'bad_name', 'Name the bot, under 80 characters.');
  const schools = readSchools(input.body.schools ?? input.body.locationIds);
  const scopes = readScopes(input.body.scopes);
  let expiresAt: string | null = null;
  if (input.body.expiresAt) {
    const when = new Date(String(input.body.expiresAt));
    if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now()) {
      throw new CrmError(400, 'bad_expiry', 'Expiry must be a future time.');
    }
    expiresAt = when.toISOString();
  }
  const minted = mintBotToken();
  const row = (await input.pool.query(
    `insert into crm_bot_credentials (name, token_prefix, token_hash, location_ids, scopes, expires_at, created_by)
     values ($1, $2, $3, $4::text[], $5::text[], $6, $7)
     returning id, name, token_prefix, location_ids, scopes, expires_at, revoked_at, created_by, created_at, last_used_at`,
    [name, minted.prefix, minted.hash, schools, scopes, expiresAt, owner.email],
  )).rows[0];
  await input.pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id) values ($1, 'bot_create', 'bot', $2)`,
    [owner.email, row.id],
  );
  return { status: 200, body: { bot: view(row), token: minted.token, shownOnce: true } };
}
