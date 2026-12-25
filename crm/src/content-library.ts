/**
 * Rank-gated member-app content library. A curated library of videos / documents / links,
 * each tagged with a belt SYSTEM and a MINIMUM rank index, so a member unlocks an item as
 * their rank reaches it (Spark's "content unlocks as students rank up").
 *
 *   GET    /v1/content?system=&rankIndex=   — list (members see only their unlocked items;
 *                                             staff see all, each flagged locked/unlocked)
 *   POST   /v1/content                      — create / update an item; GATED
 *   DELETE /v1/content/:id                  — remove an item; GATED
 *
 * Writes are gated by CONTENT_LIBRARY_ENABLED (default '0') — off ⇒ { disabled },
 * nothing persists. Reading is open to signed-in members. Nothing here charges. Response
 * is charged:false. (Resolving the member's rank server-side is a later hardening; for
 * now the member app supplies its system + rank index from the shared belt catalog.)
 */
import { vimeoPlayerUrl } from './curriculum.ts';
import { CrmError } from './errors.ts';
import { rethrowDb, assertUuid, type Sql } from './query.ts';
import { assertStaff, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';
import { platformRoleOf } from './scope.ts';

export type ContentLibraryEnv = { CONTENT_LIBRARY_ENABLED?: string };

export function contentLibraryEnabled(env: ContentLibraryEnv | undefined): boolean {
  return env?.CONTENT_LIBRARY_ENABLED === '1';
}

const SYSTEMS = new Set(['taekwondo', 'tigers', 'mini_tigers', 'shared']);
const KINDS = new Set(['video', 'document', 'link']);

export type ContentItem = {
  id: string; title: string; kind: string;   url: string | null; vimeoId: string | null;
  vimeoHash?: string | null;
  system: string; minRankIndex: number; active: boolean; sortOrder: number;
};

export function isContentPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'content') return false;
  if (parts.length === 2) return method === 'GET' || method === 'POST';
  if (parts.length === 3) return method === 'DELETE';
  return false;
}

/** The items a member on `system` with rank `rankIndex` can see (shared + their system, at
 *  or below their rank), sorted. Pure — no DB. */
export function visibleContent(items: ContentItem[], system: string, rankIndex: number): ContentItem[] {
  const idx = Number.isFinite(rankIndex) ? rankIndex : 0;
  return items
    .filter(i => i.active && (i.system === 'shared' || i.system === system) && i.minRankIndex <= idx)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
}

function row(r: Record<string, unknown>): ContentItem {
  return {
    id: String(r.id), title: String(r.title), kind: String(r.kind),
    url: r.url == null ? null : String(r.url), vimeoId: r.vimeo_id == null ? null : String(r.vimeo_id),
    vimeoHash: r.vimeo_hash == null ? null : String(r.vimeo_hash),
    system: String(r.system), minRankIndex: Number(r.min_rank_index) || 0,
    active: r.active !== false, sortOrder: Number(r.sort_order) || 0,
  };
}

function clean(v: unknown, max: number): string { return String(v == null ? '' : v).trim().slice(0, max); }

/** Families see these videos, so adding, changing, and removing them is for an owner or a manager. */
function assertVideoManager(actor: Actor): void {
  assertStaff(actor);
  const role = platformRoleOf(actor);
  if (role !== 'owner' && role !== 'school_lead' && role !== 'ops') throw new CrmError(403, 'forbidden', 'Only an owner or a manager can change videos.');
}

export async function handleContent(input: {
  method: string; parts: string[]; search?: URLSearchParams;
  actor: Actor | null; body: Record<string, unknown>; pool: Sql; env: ContentLibraryEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const enabled = contentLibraryEnabled(input.env);
  const { method, parts, pool } = input;
  const isStaff = input.actor.role === 'admin' || input.actor.role === 'staff';

  // GET — list
  if (method === 'GET' && parts.length === 2) {
    let items: ContentItem[] = [];
    try {
      items = (await pool.query(
        `select id, title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, active, sort_order
           from content_items ${isStaff ? '' : 'where active'} order by sort_order, title`,
      )).rows.map(row);
    } catch (err) { rethrowDb(err); }

    const playable = (item: ContentItem) => ({
      ...item,
      playerUrl: item.vimeoId ? vimeoPlayerUrl(item.vimeoId, item.vimeoHash) : null,
    });
    if (isStaff) {
      // Staff see everything, with each item's lock state relative to an optional rank.
      const system = clean(input.search?.get('system'), 20) || 'shared';
      const rankIndex = Number(input.search?.get('rankIndex')) || 0;
      const visible = new Set(visibleContent(items.filter(i => i.active), system, rankIndex).map(i => i.id));
      return { status: 200, body: { items: items.map(i => ({ ...playable(i), lockedForRank: i.active ? !visible.has(i.id) : null })), enabled, charged: false as const } };
    }

    // Members see only what their rank unlocks.
    const system = clean(input.search?.get('system'), 20) || 'shared';
    const rankIndex = Number(input.search?.get('rankIndex')) || 0;
    return { status: 200, body: { items: visibleContent(items, system, rankIndex).map(playable), charged: false as const } };
  }

  // POST — create / update (staff, gated)
  if (method === 'POST' && parts.length === 2) {
    if (!isStaff) throw new CrmError(403, 'forbidden', 'Staff only.');
    assertVideoManager(input.actor);
    if (findCardPayload(input.body as unknown)) throw new CrmError(400, 'card_not_allowed', 'Content carries no card data.');
    const title = clean(input.body.title, 160);
    if (!title) throw new CrmError(400, 'no_title', 'Give the item a title.');
    const kind = KINDS.has(clean(input.body.kind, 20)) ? clean(input.body.kind, 20) : 'video';
    const system = SYSTEMS.has(clean(input.body.system, 20)) ? clean(input.body.system, 20) : 'shared';
    const minRankIndex = Math.max(0, Math.min(1000, Math.round(Number(input.body.minRankIndex) || 0)));
    const url = clean(input.body.url, 500) || null;
    const vimeoId = clean(input.body.vimeoId, 64) || null;
    const vimeoHash = input.body.vimeoHash == null || input.body.vimeoHash === '' ? null : clean(input.body.vimeoHash, 64);
    const sortOrder = Math.round(Number(input.body.sortOrder) || 0);
    const idRaw = input.body.id ? assertUuid(String(input.body.id)) : null;

    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };

    let saved: ContentItem | null = null;
    try {
      if (idRaw) {
        saved = row((await pool.query(
          `update content_items set title=$2, kind=$3, url=$4, vimeo_id=$5, system=$6, min_rank_index=$7, sort_order=$8, active = coalesce($9, active), vimeo_hash = coalesce($10, vimeo_hash)
             where id=$1 returning id, title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, active, sort_order`,
          [idRaw, title, kind, url, vimeoId, system, minRankIndex, sortOrder, input.body.active == null ? null : input.body.active === true, vimeoHash],
        )).rows[0]);
      } else {
        saved = row((await pool.query(
          `insert into content_items (title, kind, url, vimeo_id, system, min_rank_index, sort_order, created_by, vimeo_hash)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id, title, kind, url, vimeo_id, vimeo_hash, system, min_rank_index, active, sort_order`,
          [title, kind, url, vimeoId, system, minRankIndex, sortOrder, input.actor.email || null, vimeoHash],
        )).rows[0]);
      }
    } catch (err) { rethrowDb(err); }
    return { status: idRaw ? 200 : 201, body: { item: saved, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  // DELETE — remove (staff, gated)
  if (method === 'DELETE' && parts.length === 3) {
    if (!isStaff) throw new CrmError(403, 'forbidden', 'Staff only.');
    assertVideoManager(input.actor);
    const id = assertUuid(parts[2]);
    if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
    try { await pool.query(`delete from content_items where id = $1`, [id]); } catch (err) { rethrowDb(err); }
    return { status: 200, body: { removed: true as const, enabled: true as const, persisted: true as const, charged: false as const } };
  }

  throw new CrmError(404, 'not_found', 'Unknown content route.');
}
