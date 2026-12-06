/**
 * Self-service "update your card" links. A staff member issues a per-member tokenized
 * link; the member opens it and replaces the card on file at the PROCESSOR's hosted form.
 * This module manages the link's lifecycle ONLY. It never sees, stores, or transmits a
 * card number — card entry happens at the processor; a completed link records only an
 * opaque processor reference. Every response is charged:false.
 *
 *   Staff (authed, school-scoped):
 *   - POST /v1/card-update-links                 → issue a link for a member; GATED
 *   - GET  /v1/card-update-links?memberId=uuid   → list that member's links (read)
 *
 *   Member-facing (public, token-verified, no auth — same posture as unsubscribe):
 *   - GET  /v1/public/card-update/:token             → resolve: is this link usable, and
 *                                                       for whom (first name + school only)
 *   - POST /v1/public/card-update/:token/complete    → mark the link used + record the
 *                                                       opaque processor_ref; GATED
 *
 * While CARD_UPDATE_LINKS_ENABLED is off (the shipped state) every write returns
 * { disabled: true, persisted: false } and no processor is called. Reads work ungated so
 * the staff list and the resolve page render. Nothing here charges, authorizes, or sends.
 */
import { randomBytes } from 'node:crypto';
import { CrmError } from './errors.ts';
import { assertUuid, rethrowDb, type Sql } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';

export type CardUpdateLinksEnv = { CARD_UPDATE_LINKS_ENABLED?: string };

export function cardUpdateLinksEnabled(env: CardUpdateLinksEnv | undefined): boolean {
  return env?.CARD_UPDATE_LINKS_ENABLED === '1';
}

const DEFAULT_TTL_DAYS = 14;
const MAX_TTL_DAYS = 60;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,64}$/;

function newToken(): string {
  // 24 random bytes -> 32 url-safe chars. Matches the column's charset + length check.
  return randomBytes(24).toString('base64url');
}

function cleanTtlDays(raw: unknown): number {
  if (raw == null || raw === '') return DEFAULT_TTL_DAYS;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) throw new CrmError(400, 'bad_ttl', 'expiresInDays must be a positive number.');
  return Math.min(n, MAX_TTL_DAYS);
}

type MemberRow = { id: string; first_name: string | null; last_name: string | null; location_id: string };

async function loadMember(pool: Sql, memberId: string): Promise<MemberRow | null> {
  try {
    return ((await pool.query(
      `select id, first_name, last_name, location_id from members where id = $1`,
      [memberId],
    )).rows[0] as MemberRow) || null;
  } catch (err) {
    rethrowDb(err);
    return null;
  }
}

type LinkRow = {
  token: string; member_id: string; status: string; created_by: string | null;
  created_at: string | Date; expires_at: string | Date; used_at: string | Date | null;
  processor_ref: string | null;
};

/** Expired is derived, not stored: a pending link past its expiry reads as expired. */
function effectiveStatus(row: LinkRow): string {
  if (row.status === 'pending' && new Date(row.expires_at).getTime() < Date.now()) return 'expired';
  return row.status;
}

function publicLink(row: LinkRow) {
  return {
    token: row.token,
    memberId: String(row.member_id),
    status: effectiveStatus(row),
    path: '/pay/card?t=' + row.token,
    createdBy: row.created_by || null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
  };
}

export function isCardUpdateLinksPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'card-update-links') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  // Bulk-issue a link for many members (cutover "collect cards" campaign), and read the
  // campaign-wide status across a school.
  if (parts.length === 3 && parts[2] === 'bulk') return method === 'POST';
  if (parts.length === 3 && parts[2] === 'campaign') return method === 'GET';
  return false;
}

export function isPublicCardUpdatePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'public' || parts[2] !== 'card-update') return false;
  if (parts.length === 4) return method === 'GET';
  if (parts.length === 5 && parts[4] === 'complete') return method === 'POST';
  return false;
}

async function loadLink(pool: Sql, token: string): Promise<LinkRow | null> {
  try {
    return ((await pool.query(
      `select token, member_id, status, created_by, created_at, expires_at, used_at, processor_ref
         from card_update_links where token = $1`,
      [token],
    )).rows[0] as LinkRow) || null;
  } catch (err) {
    rethrowDb(err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Staff (authed, school-scoped)
// ---------------------------------------------------------------------------

export async function handleCardUpdateLinks(input: {
  method: string;
  parts: string[];
  search?: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
  env: CardUpdateLinksEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = cardUpdateLinksEnabled(input.env);
  const { method, parts, pool } = input;

  // GET /v1/card-update-links?memberId= — list a member's links (read, ungated)
  if (method === 'GET' && parts.length === 2) {
    const memberId = assertUuid(String(input.search?.get('memberId') || '').trim());
    const member = await loadMember(pool, memberId);
    if (!member) throw new CrmError(404, 'not_found', 'No such member.');
    if (!canSeeLocation(input.actor, member.location_id)) throw new CrmError(404, 'not_found', 'Not found.');
    let rows: LinkRow[] = [];
    try {
      rows = (await pool.query(
        `select token, member_id, status, created_by, created_at, expires_at, used_at, processor_ref
           from card_update_links where member_id = $1 order by created_at desc limit 50`,
        [memberId],
      )).rows as LinkRow[];
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { links: rows.map(publicLink), enabled, charged: false as const } };
  }

  // POST /v1/card-update-links — issue a link for a member (write, gated)
  if (method === 'POST' && parts.length === 2) {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'A link carries no card data; the member enters their card at the processor.');
    const memberId = assertUuid(String(input.body.memberId || '').trim());
    const ttlDays = cleanTtlDays(input.body.expiresInDays);
    const member = await loadMember(pool, memberId);
    if (!member) throw new CrmError(404, 'not_found', 'No such member.');
    if (!canSeeLocation(input.actor, member.location_id)) throw new CrmError(404, 'not_found', 'Not found.');

    if (!enabled) {
      return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    }

    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
    let token = newToken();
    for (let i = 0; i < 5 && (await loadLink(pool, token)); i++) token = newToken();
    let row: LinkRow | null = null;
    try {
      row = (await pool.query(
        `insert into card_update_links (token, member_id, status, created_by, expires_at)
         values ($1, $2, 'pending', $3, $4)
         returning token, member_id, status, created_by, created_at, expires_at, used_at, processor_ref`,
        [token, memberId, input.actor.email || null, expiresAt],
      )).rows[0] as LinkRow;
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 201, body: { link: row ? publicLink(row) : null, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // POST /v1/card-update-links/bulk — issue a link for many members at once (the cutover
  // "collect cards" campaign). Takes an explicit memberIds list, or a school to issue for
  // every member in it. Gated the same as a single issue. Nothing charges.
  if (method === 'POST' && parts.length === 3 && parts[2] === 'bulk') {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'A link carries no card data.');
    const ttlDays = cleanTtlDays(input.body.expiresInDays);
    const members = await resolveBulkMembers(pool, input.actor, input.body);
    if (!members.length) throw new CrmError(400, 'no_members', 'No members in scope to collect cards from.');

    if (!enabled) {
      return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, requested: members.length, issued: 0, charged: false as const } };
    }

    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
    let issued = 0;
    const links: Array<{ memberId: string; token: string; path: string }> = [];
    for (const m of members) {
      let token = newToken();
      for (let i = 0; i < 5 && (await loadLink(pool, token)); i++) token = newToken();
      try {
        const row = (await pool.query(
          `insert into card_update_links (token, member_id, status, created_by, expires_at)
           values ($1, $2, 'pending', $3, $4)
           returning token, member_id`,
          [token, m.id, input.actor.email || null, expiresAt],
        )).rows[0] as { token: string; member_id: string };
        issued += 1;
        links.push({ memberId: String(row.member_id), token: row.token, path: '/pay/card?t=' + row.token });
      } catch (err) {
        rethrowDb(err);
      }
    }
    return { status: 201, body: { requested: members.length, issued, links, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // GET /v1/card-update-links/campaign?school= — campaign-wide status: how many members
  // have a pending / used / expired link, for a school in scope (read, ungated).
  if (method === 'GET' && parts.length === 3 && parts[2] === 'campaign') {
    const school = String(input.search?.get('school') || '').trim();
    const locations = school ? [school] : (input.actor.role === 'admin' ? null : input.actor.locationIds.slice());
    if (school && !canSeeLocation(input.actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
    const where: string[] = [];
    const params: unknown[] = [];
    if (locations) { params.push(locations); where.push(`m.location_id = any($${params.length})`); }
    const whereSql = where.length ? 'where ' + where.join(' and ') : '';
    let counts = { pending: 0, used: 0, expired: 0, membersWithLink: 0 };
    try {
      // Per member, their most recent link's effective status.
      const rows = (await pool.query(
        `select l.status, l.expires_at
           from card_update_links l
           join members m on m.id = l.member_id
           join (select member_id, max(created_at) as latest from card_update_links group by member_id) latest
             on latest.member_id = l.member_id and latest.latest = l.created_at
           ${whereSql}`,
        params,
      )).rows as Array<{ status: string; expires_at: string | Date }>;
      for (const r of rows) {
        counts.membersWithLink += 1;
        const st = r.status === 'pending' && new Date(r.expires_at).getTime() < Date.now() ? 'expired' : r.status;
        if (st === 'pending') counts.pending += 1;
        else if (st === 'used') counts.used += 1;
        else if (st === 'expired') counts.expired += 1;
      }
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 200, body: { ...counts, enabled, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown card-update-links route.');
}

/**
 * Resolve the members a bulk card-collection targets: an explicit `memberIds` list (each
 * validated + scope-checked), or every member in a `school` the actor can see.
 */
async function resolveBulkMembers(pool: Sql, actor: Actor, body: Record<string, unknown>): Promise<Array<{ id: string; location_id: string }>> {
  if (Array.isArray(body.memberIds) && body.memberIds.length) {
    if (body.memberIds.length > 2000) throw new CrmError(400, 'too_many', 'Too many members in one batch.');
    const ids = body.memberIds.map(v => assertUuid(String(v)));
    let rows: Array<{ id: string; location_id: string }> = [];
    try {
      rows = (await pool.query(`select id, location_id from members where id = any($1::uuid[])`, [ids])).rows as typeof rows;
    } catch (err) { rethrowDb(err); }
    for (const r of rows) {
      if (!canSeeLocation(actor, r.location_id)) throw new CrmError(404, 'not_found', 'A member is outside your access.');
    }
    return rows;
  }
  const school = String(body.school || '').trim();
  if (!school) throw new CrmError(400, 'no_scope', 'Pass memberIds or a school.');
  if (!canSeeLocation(actor, school)) throw new CrmError(404, 'not_found', 'Not found.');
  let rows: Array<{ id: string; location_id: string }> = [];
  try {
    rows = (await pool.query(`select id, location_id from members where location_id = $1 limit 2000`, [school])).rows as typeof rows;
  } catch (err) { rethrowDb(err); }
  return rows;
}

// ---------------------------------------------------------------------------
// Member-facing (public, token-verified)
// ---------------------------------------------------------------------------

export async function handlePublicCardUpdate(input: {
  method: string;
  parts: string[];
  body: Record<string, unknown>;
  pool: Sql;
  env: CardUpdateLinksEnv;
}): Promise<{ status: number; body: unknown }> {
  const enabled = cardUpdateLinksEnabled(input.env);
  const { method, parts, pool } = input;
  const rawToken = String(parts[3] || '').trim();
  if (!TOKEN_RE.test(rawToken)) throw new CrmError(404, 'not_found', 'This link is not valid.');

  const link = await loadLink(pool, rawToken);
  // Do not reveal whether a token ever existed: an unknown or non-pending token both read
  // as an unusable link with no member details.
  const usable = !!link && effectiveStatus(link) === 'pending';

  // GET resolve — minimal, non-identifying confirmation for the member page (read).
  if (method === 'GET' && parts.length === 4) {
    if (!usable || !link) return { status: 200, body: { valid: false as const, enabled, charged: false as const } };
    const member = await loadMember(pool, link.member_id);
    if (!member) return { status: 200, body: { valid: false as const, enabled, charged: false as const } };
    return {
      status: 200,
      body: {
        valid: true as const,
        firstName: member.first_name || '',
        school: member.location_id,
        status: effectiveStatus(link),
        expiresAt: link.expires_at,
        enabled, // tells the page whether the processor form is live yet
        charged: false as const,
      },
    };
  }

  // POST complete — record the opaque processor reference, mark used (write, gated).
  if (method === 'POST' && parts.length === 5 && parts[4] === 'complete') {
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'Card details go to the processor, never to this endpoint.');
    if (!usable || !link) throw new CrmError(409, 'link_unusable', 'This link has expired or was already used.');
    const processorRef = String(input.body.processorRef == null ? '' : input.body.processorRef).trim().slice(0, 128);
    if (!processorRef) throw new CrmError(400, 'no_ref', 'A processor reference is required to complete.');

    if (!enabled) {
      return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    }

    let updated = 0;
    try {
      // Compare-and-set on status so a double submit cannot re-use the link.
      const upd = await pool.query(
        `update card_update_links set status = 'used', used_at = now(), processor_ref = $2
           where token = $1 and status = 'pending'`,
        [rawToken, processorRef],
      );
      updated = upd.rowCount || 0;
    } catch (err) {
      rethrowDb(err);
    }
    if (!updated) throw new CrmError(409, 'link_unusable', 'This link has expired or was already used.');
    return { status: 200, body: { completed: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown card-update route.');
}
