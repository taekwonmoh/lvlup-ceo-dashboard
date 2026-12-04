/**
 * Member groups (bulk-member-actions backend) — the durable, named GROUPINGS the
 * owner's "select students → save as a group" flow writes, and that the bulk-action
 * dispatcher (bulk-actions.ts) targets.
 *
 * A grouping is one of:
 *   - STATIC — a hand-picked set of members (member_group_members). Built from a
 *     selection: an explicit member-id list OR a saved recipient basket
 *     (email_recipient_baskets, migration 062). Members are stored by id only.
 *   - RULE   — a saved segment. `rule` holds an AudienceFilter (location / programs /
 *     ranks / age window) validated through the shared `readFilter`; the membership is
 *     resolved LIVE at use time via the same `resolveRecipients` the bulk-email picker
 *     uses, so a rule group has NO stored members and never goes stale.
 *
 * REUSE, not reimplementation: the audience filter, its validation, and recipient
 * resolution all come from `audience.ts`; a static group's member-scope check mirrors
 * the basket's. This module adds only the member_groups CRUD.
 *
 * CRUD: create (static from a selection, or rule from a filter), list, get, rename,
 * add/remove members, delete. Created-by scoped (a group is private to the staffer who
 * built it) AND location-scoped (every member added must sit in a school the actor can
 * see, so a static group can never hold students outside the actor's scope).
 *
 * Gated: WRITES are held behind BULK_ACTIONS_ENABLED (default '0'), mirroring the
 * basket's EMAIL_BASKETS_ENABLED and the comms/automation dry-run posture. Reads and the
 * live resolve still work; nothing is persisted until the flag is '1'. A group stores no
 * address and no send, so this flag gates storage, never delivery — nothing here sends a
 * message or charges a card.
 *
 * DB-free testable: every handler takes a minimal `Sql`/`SqlPool`, so an in-memory query
 * mock stands in for Postgres (see test/member-groups.test.ts).
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { isUuid, rethrowDb, withTx } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import {
  assertResolvableFilter,
  brandForLocation,
  readFilter,
  resolveRecipients,
  type AudienceFilter,
} from './audience.ts';

export type DispatchResult = { status: number; body: unknown };

// ---------------------------------------------------------------------------
// Flag — WRITES gated OFF by default. READS and the live resolve need no flag.
// ---------------------------------------------------------------------------

export type MemberGroupsEnv = { BULK_ACTIONS_ENABLED?: string };

/** The bulk-actions flag is on only for the exact string '1'. Any other value is off. */
export function bulkActionsEnabled(env: MemberGroupsEnv | undefined): boolean {
  return env?.BULK_ACTIONS_ENABLED === '1';
}

function assertGroupWrites(env: MemberGroupsEnv | undefined): void {
  if (!bulkActionsEnabled(env)) {
    throw new CrmError(403, 'bulk_actions_disabled', 'Saving groups is off. BULK_ACTIONS_ENABLED=1 is required.');
  }
}

// ---------------------------------------------------------------------------
// Small validators
// ---------------------------------------------------------------------------

const GROUP_ADD_MAX = 1000;

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function assertGroupName(raw: unknown): string {
  const name = String(raw ?? '').trim();
  if (name.length > 120) throw new CrmError(400, 'bad_name', 'Keep the group name under 120 characters.');
  return name || 'Untitled group';
}

function cleanIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

function assertMemberUuids(ids: string[]): void {
  for (const id of ids) {
    if (!isUuid(id)) throw new CrmError(400, 'bad_id', 'memberIds must be member uuids.');
  }
}

/** A named location an actor can see, or an error. Null when none is given. */
function scopeOptionalLocation(actor: Actor, location: unknown): string | null {
  if (location == null || String(location).trim() === '') return null;
  const loc = String(location).trim();
  if (!isLocationId(loc)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (!canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  return loc;
}

function readBrand(raw: unknown): string | null {
  if (raw == null || String(raw).trim() === '') return null;
  const brand = String(raw).trim().toLowerCase();
  if (brand !== 'lvlup' && brand !== 'goninja') {
    throw new CrmError(400, 'bad_brand', 'brand must be lvlup or goninja.');
  }
  return brand;
}

/**
 * Validate member ids and confirm each is a real member in a school this actor can see.
 * Returns the distinct, in-scope member uuids. A nonexistent or out-of-scope id is
 * refused with 404 — a static group can never accumulate students outside scope. Mirrors
 * the basket's `assertVisibleMembers`.
 */
export async function assertVisibleMembers(db: Sql, actor: Actor, ids: string[]): Promise<string[]> {
  const clean = cleanIds(ids);
  assertMemberUuids(clean);
  if (clean.length === 0) return [];
  if (clean.length > GROUP_ADD_MAX) {
    throw new CrmError(400, 'too_many', `Add at most ${GROUP_ADD_MAX} students at a time.`);
  }
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select id, location_id from members where id = any($1::uuid[])`,
      [clean],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  const found = new Map(rows.map(r => [String(r.id), String(r.location_id)]));
  for (const id of clean) {
    const loc = found.get(id);
    if (!loc || !canSeeLocation(actor, loc)) throw new CrmError(404, 'not_found', 'Not found.');
  }
  return clean;
}

// ---------------------------------------------------------------------------
// Row shaping
// ---------------------------------------------------------------------------

function publicGroup(row: Record<string, any>, extra: { memberIds?: string[]; memberCount?: number } = {}) {
  const kind = String(row.kind ?? 'static');
  return {
    id: String(row.id),
    createdBy: row.created_by == null ? null : String(row.created_by),
    locationId: row.location_id == null ? null : String(row.location_id),
    brand: row.brand == null ? null : String(row.brand),
    name: String(row.name),
    kind,
    rule: kind === 'rule' ? (row.rule_json ?? null) : null,
    memberIds: extra.memberIds,
    memberCount: extra.memberCount ?? (extra.memberIds ? extra.memberIds.length : undefined),
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

const GROUP_SELECT =
  `select id, created_by, location_id, brand, name, kind, rule_json, created_at, updated_at from member_groups`;

/** Load a group the actor CREATED (created-by scoped) or a 404. */
async function ownedGroup(db: Sql, actor: Actor, id: string): Promise<Record<string, any>> {
  if (!isUuid(id)) throw new CrmError(400, 'bad_id', 'Use a uuid.');
  let row: Record<string, any> | undefined;
  try {
    row = (await db.query(`${GROUP_SELECT} where id = $1`, [id])).rows[0];
  } catch (err) {
    rethrowDb(err);
  }
  if (!row || String(row.created_by) !== actor.email) throw new CrmError(404, 'not_found', 'Not found.');
  return row;
}

/** The static member ids of a group (empty for a rule group). */
export async function groupMemberIds(db: Sql, id: string): Promise<string[]> {
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select member_id from member_group_members where group_id = $1 order by added_at`,
      [id],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  return rows.map(r => String(r.member_id));
}

// ---------------------------------------------------------------------------
// Resolution for the dispatcher — a group → a member set (static) or a filter (rule)
// ---------------------------------------------------------------------------

export type GroupResolution =
  | { kind: 'static'; memberIds: string[] }
  | { kind: 'rule'; filter: AudienceFilter };

/**
 * Resolve a group the actor owns to either its stored static member ids or its live
 * audience filter. The dispatcher then feeds a static set straight in, and a rule
 * through the same recipient resolution a segment uses. Created-by scoped read.
 */
export async function resolveGroup(pool: Sql, actor: Actor, id: string): Promise<GroupResolution> {
  const row = await ownedGroup(pool, actor, id);
  if (String(row.kind) === 'rule') {
    const filter = readFilter(row.rule_json ?? {});
    assertResolvableFilter(filter);
    return { kind: 'rule', filter };
  }
  return { kind: 'static', memberIds: await groupMemberIds(pool, String(row.id)) };
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/** List the groups this actor created (most recently touched first). */
export async function listGroups(pool: Sql, actor: Actor): Promise<DispatchResult> {
  let rows: Record<string, any>[] = [];
  try {
    rows = (await pool.query(
      `select g.id, g.created_by, g.location_id, g.brand, g.name, g.kind, g.rule_json,
              g.created_at, g.updated_at,
              (select count(*) from member_group_members m where m.group_id = g.id)::int as member_count
         from member_groups g
        where g.created_by = $1
        order by g.updated_at desc
        limit 200`,
      [actor.email],
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  const groups = rows.map(r => publicGroup(r, {
    memberCount: String(r.kind) === 'rule' ? undefined : Number(r.member_count ?? 0),
  }));
  return { status: 200, body: { groups, sent: false } };
}

/**
 * Create a group. Two shapes:
 *   - RULE : `rule` (an audience filter) present → a saved segment, resolved live. No
 *            members are stored. The filter's location is scoped to the actor.
 *   - STATIC: otherwise → a hand-picked set seeded from `memberIds` and/or a saved
 *            `basketId` (both scoped). The composite PK de-dupes across both sources.
 * Gated by BULK_ACTIONS_ENABLED; persists member ids / a filter only — no address, no
 * send, no charge.
 */
export async function createGroup(
  pool: SqlPool,
  actor: Actor | null,
  env: MemberGroupsEnv | undefined,
  input: { name?: unknown; brand?: unknown; location?: unknown; memberIds?: unknown; basketId?: unknown; rule?: unknown },
): Promise<DispatchResult> {
  const staff = requireStaff(actor);
  assertGroupWrites(env);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A group stores no payment data.');
  }
  const name = assertGroupName(input.name);
  const location = scopeOptionalLocation(staff, input.location);
  const brand = readBrand(input.brand) ?? (location ? brandForLocation(location) : null);

  // RULE group — a saved segment. Validate + scope the filter; store no members.
  if (input.rule != null && String(JSON.stringify(input.rule)) !== '{}') {
    const filter = readFilter(input.rule);
    if (!isLocationId(filter.location)) throw new CrmError(400, 'bad_location', 'A rule group needs a location.');
    if (!canSeeLocation(staff, filter.location)) throw new CrmError(404, 'not_found', 'Not found.');
    assertResolvableFilter(filter);
    let row: Record<string, any> | null = null;
    try {
      row = (await pool.query(
        `insert into member_groups (created_by, location_id, brand, name, kind, rule_json)
         values ($1, $2, $3, $4, 'rule', $5::jsonb)
         returning id, created_by, location_id, brand, name, kind, rule_json, created_at, updated_at`,
        [staff.email, location ?? filter.location, brand ?? brandForLocation(filter.location), name, JSON.stringify(filter)],
      )).rows[0];
    } catch (err) {
      rethrowDb(err);
    }
    return { status: 201, body: { group: publicGroup(row!), sent: false } };
  }

  // STATIC group — seed from memberIds and/or a saved basket (both scoped).
  const picked = await assertVisibleMembers(pool, staff, input.memberIds as string[]);
  const fromBasket = input.basketId != null && String(input.basketId).trim() !== ''
    ? await ownedBasketMemberIds(pool, staff, String(input.basketId))
    : [];
  const seed = [...new Set([...picked, ...fromBasket])];

  let created: Record<string, any> | null = null;
  try {
    created = await withTx(pool, async client => {
      const ins = await client.query(
        `insert into member_groups (created_by, location_id, brand, name, kind)
         values ($1, $2, $3, $4, 'static')
         returning id, created_by, location_id, brand, name, kind, rule_json, created_at, updated_at`,
        [staff.email, location, brand, name],
      );
      const group = ins.rows[0];
      if (seed.length) {
        await client.query(
          `insert into member_group_members (group_id, member_id)
           select $1, unnest($2::uuid[]) on conflict do nothing`,
          [group.id, seed],
        );
      }
      return group;
    });
  } catch (err) {
    rethrowDb(err);
  }
  const ids = await groupMemberIds(pool, String(created!.id));
  return { status: 201, body: { group: publicGroup(created!, { memberIds: ids }), sent: false } };
}

/** The member ids of a saved basket this actor owns (created-by scoped). */
async function ownedBasketMemberIds(db: Sql, actor: Actor, basketId: string): Promise<string[]> {
  if (!isUuid(basketId)) throw new CrmError(400, 'bad_id', 'Use a basket uuid.');
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select i.member_id
         from email_recipient_basket_items i
         join email_recipient_baskets b on b.id = i.basket_id
        where b.id = $1 and b.owner = $2
        order by i.added_at`,
      [basketId, actor.email],
    )).rows;
    // An owned-but-empty basket still exists; a missing/foreign basket is a 404.
    if (rows.length === 0) {
      const exists = (await db.query(
        `select 1 from email_recipient_baskets where id = $1 and owner = $2`,
        [basketId, actor.email],
      )).rowCount;
      if (!exists) throw new CrmError(404, 'not_found', 'Not found.');
    }
  } catch (err) {
    rethrowDb(err);
  }
  return rows.map(r => String(r.member_id));
}

/** One group with its member ids (static) or its live filter (rule). Created-by scoped. */
export async function getGroup(pool: Sql, actor: Actor, id: string): Promise<DispatchResult> {
  const row = await ownedGroup(pool, actor, id);
  if (String(row.kind) === 'rule') {
    return { status: 200, body: { group: publicGroup(row), sent: false } };
  }
  const ids = await groupMemberIds(pool, String(row.id));
  return { status: 200, body: { group: publicGroup(row, { memberIds: ids }), sent: false } };
}

/** Rename / re-brand / re-home a group. Created-by scoped, gated. */
export async function updateGroup(
  pool: Sql,
  actor: Actor,
  env: MemberGroupsEnv | undefined,
  id: string,
  input: { name?: unknown; brand?: unknown; location?: unknown },
): Promise<DispatchResult> {
  assertGroupWrites(env);
  const existing = await ownedGroup(pool, actor, id);
  const hasName = input.name != null;
  const hasBrand = input.brand !== undefined;
  const hasLoc = input.location !== undefined;
  const name = hasName ? assertGroupName(input.name) : null;
  const brand = hasBrand ? readBrand(input.brand) : null;
  const location = hasLoc ? scopeOptionalLocation(actor, input.location) : null;
  let row: Record<string, any> | undefined;
  try {
    row = (await pool.query(
      `update member_groups
          set name = case when $3 then $4 else name end,
              brand = case when $5 then $6 else brand end,
              location_id = case when $7 then $8 else location_id end,
              updated_at = now()
        where id = $1 and created_by = $2
      returning id, created_by, location_id, brand, name, kind, rule_json, created_at, updated_at`,
      [existing.id, actor.email, hasName, name, hasBrand, brand, hasLoc, location],
    )).rows[0];
  } catch (err) {
    rethrowDb(err);
  }
  if (!row) throw new CrmError(404, 'not_found', 'Not found.');
  const ids = String(row.kind) === 'rule' ? undefined : await groupMemberIds(pool, String(row.id));
  return { status: 200, body: { group: publicGroup(row, { memberIds: ids }), sent: false } };
}

/**
 * Add hand-picked members to a STATIC group. The composite PK de-dupes, so adding the
 * same student again — including from a different selection in a separate call — is a
 * no-op. Created-by scoped + in-scope members only, gated. A rule group is read-only
 * membership (resolved live) and refuses. Returns the full, current group.
 */
export async function addGroupMembers(
  pool: SqlPool,
  actor: Actor,
  env: MemberGroupsEnv | undefined,
  id: string,
  input: { memberIds?: unknown },
): Promise<DispatchResult> {
  assertGroupWrites(env);
  if (findCardPayload(input as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A group stores no payment data.');
  }
  const group = await ownedGroup(pool, actor, id);
  if (String(group.kind) === 'rule') {
    throw new CrmError(409, 'rule_group', 'A rule group resolves its members live and cannot hold hand-picked members.');
  }
  const memberIds = await assertVisibleMembers(pool, actor, input.memberIds as string[]);
  if (memberIds.length === 0) throw new CrmError(400, 'empty', 'Pick at least one student to add.');
  try {
    await withTx(pool, async client => {
      await client.query(
        `insert into member_group_members (group_id, member_id)
         select $1, unnest($2::uuid[]) on conflict do nothing`,
        [group.id, memberIds],
      );
      await client.query(`update member_groups set updated_at = now() where id = $1`, [group.id]);
    });
  } catch (err) {
    rethrowDb(err);
  }
  const ids = await groupMemberIds(pool, String(group.id));
  return { status: 200, body: { group: publicGroup(group, { memberIds: ids }), sent: false } };
}

/** Remove one member from a STATIC group. Created-by scoped, gated. */
export async function removeGroupMember(
  pool: Sql,
  actor: Actor,
  env: MemberGroupsEnv | undefined,
  id: string,
  memberId: string,
): Promise<DispatchResult> {
  assertGroupWrites(env);
  const group = await ownedGroup(pool, actor, id);
  if (String(group.kind) === 'rule') {
    throw new CrmError(409, 'rule_group', 'A rule group resolves its members live and has no hand-picked members to remove.');
  }
  if (!isUuid(memberId)) throw new CrmError(400, 'bad_id', 'Use a member uuid.');
  try {
    await pool.query(
      `delete from member_group_members where group_id = $1 and member_id = $2`,
      [group.id, memberId],
    );
    await pool.query(`update member_groups set updated_at = now() where id = $1`, [group.id]);
  } catch (err) {
    rethrowDb(err);
  }
  const ids = await groupMemberIds(pool, String(group.id));
  return { status: 200, body: { group: publicGroup(group, { memberIds: ids }), sent: false } };
}

/** Delete a group (and its members, by cascade). Created-by scoped, gated. */
export async function deleteGroup(
  pool: Sql,
  actor: Actor,
  env: MemberGroupsEnv | undefined,
  id: string,
): Promise<DispatchResult> {
  assertGroupWrites(env);
  const group = await ownedGroup(pool, actor, id);
  try {
    await pool.query(`delete from member_groups where id = $1 and created_by = $2`, [group.id, actor.email]);
  } catch (err) {
    rethrowDb(err);
  }
  return { status: 200, body: { deleted: true, id: String(group.id), sent: false } };
}

// ---------------------------------------------------------------------------
// HTTP dispatch — /v1/member-groups
// ---------------------------------------------------------------------------

/**
 *   GET    /v1/member-groups                         — list the actor's groups
 *   POST   /v1/member-groups                         — create (static or rule)
 *   GET    /v1/member-groups/:id                     — one group + members
 *   PATCH  /v1/member-groups/:id                     — rename / re-brand / re-home
 *   DELETE /v1/member-groups/:id                     — delete
 *   POST   /v1/member-groups/:id/members             — add members (static)
 *   DELETE /v1/member-groups/:id/members/:memberId   — remove a member (static)
 * All staff-scoped; writes gated by BULK_ACTIONS_ENABLED.
 */
export function isMemberGroupsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'member-groups') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  if (parts.length === 3) return method === 'GET' || method === 'PATCH' || method === 'DELETE';
  if (parts.length === 4 && parts[3] === 'members') return method === 'POST';
  if (parts.length === 5 && parts[3] === 'members') return method === 'DELETE';
  return false;
}

export async function handleMemberGroups(ctx: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env?: MemberGroupsEnv;
}): Promise<DispatchResult> {
  const actor = requireStaff(ctx.actor);
  const { method, parts, body, pool, env } = ctx;

  if (parts.length === 2) {
    if (method === 'GET') return listGroups(pool, actor);
    return createGroup(pool, actor, env, {
      name: body.name,
      brand: body.brand,
      location: body.location ?? body.locationId,
      memberIds: body.memberIds ?? body.includeIds,
      basketId: body.basketId,
      rule: body.rule ?? body.filter,
    });
  }

  const id = parts[2];

  if (parts.length === 4 && parts[3] === 'members') {
    return addGroupMembers(pool, actor, env, id, { memberIds: body.memberIds ?? body.includeIds });
  }
  if (parts.length === 5 && parts[3] === 'members') {
    return removeGroupMember(pool, actor, env, id, parts[4]);
  }

  if (parts.length === 3) {
    if (method === 'GET') return getGroup(pool, actor, id);
    if (method === 'PATCH') {
      return updateGroup(pool, actor, env, id, { name: body.name, brand: body.brand, location: body.location ?? body.locationId });
    }
    if (method === 'DELETE') return deleteGroup(pool, actor, env, id);
  }

  throw new CrmError(404, 'not_found', 'Not found.');
}
