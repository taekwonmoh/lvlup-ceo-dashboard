/**
 * GymDesk history importer (v2) — the rest of the roster the core importer leaves out.
 * After families + members are mapped (POST /v1/import/gymdesk), this brings over the
 * historical records that hang off a member: belt/rank history, attendance, notes, and the
 * pro-shop product catalogue.
 *
 *   POST /v1/import/gymdesk/history   — admin only.
 *     { dryRun: true } → PREVIEW (reads, writes nothing).
 *     (gated import)   → with GYMDESK_IMPORT_ENABLED on, upserts each section.
 *
 * Idempotent, like the core importer:
 *   - rank events / attendance / notes carry a GymDesk id mapped in external_ids
 *     (entity_type 'rank_event' | 'attendance' | 'note'); a re-run UPDATES, never duplicates.
 *   - products key on their natural `sku` (pro_shop_items.sku is unique).
 * A member/rank that isn't resolvable is skipped and counted, never invented. Nothing here
 * charges, sends, books, or promotes anyone — it migrates records only. Response is
 * charged:false. Run the core roster import first so members exist to attach to.
 */
import { CrmError } from './errors.ts';
import { rethrowDb, type SqlPool } from './query.ts';
import { type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { gymdeskImportEnabled, type GymdeskImportEnv } from './gymdesk-import.ts';

export function isGymdeskHistoryImportPath(method: string, parts: string[]): boolean {
  return method === 'POST' && parts[0] === 'v1' && parts[1] === 'import' && parts[2] === 'gymdesk' && parts[3] === 'history' && parts.length === 4;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SKU_RE = /^[a-z0-9-]{3,40}$/;
const ATT_STATUS = new Set(['present', 'absent', 'late']);
const BRANDS = new Set(['lvlup', 'goninja', 'shared']);
const FULFILL = new Set(['studio_pickup', 'ship_to_home']);
const RANK_PROGRAMS = new Set(['songahm', 'tiger', 'mini_tiger', 'goninja']);
// Contact-scheme links are rejected by the member_notes + pro_shop_items CHECKs; mirror
// that here so a bad row fails validation with a clear message, not a raw DB constraint.
const CONTACT_RE = /(?:tel|sms):/i;

function str(v: unknown, max: number): string {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}
function cleanId(v: unknown, label: string): string {
  const s = str(v, 64);
  if (!ID_RE.test(s)) throw new CrmError(400, 'bad_id', `${label} is not a valid GymDesk id.`);
  return s;
}
function cleanDate(v: unknown, label: string): string {
  const s = str(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(s + 'T00:00:00Z').getTime())) {
    throw new CrmError(400, 'bad_date', `${label} must be yyyy-mm-dd.`);
  }
  return s;
}
function cleanCents(v: unknown, label: string): number {
  const n = Math.round(Number(v));
  if (!Number.isInteger(n) || n < 0 || n > 100_000_000) throw new CrmError(400, 'bad_price', `${label} is invalid.`);
  return n;
}

export type NormRankEvent = { gymdeskId: string; memberGymdeskId: string; program: string; rank: string; stripe: string | null; awardedOn: string };
export type NormAttendance = { gymdeskId: string; memberGymdeskId: string; locationId: string; attendedOn: string; status: string };
export type NormNote = { gymdeskId: string; memberGymdeskId: string; body: string; pinned: boolean };
export type NormProduct = { sku: string; name: string; brand: string; category: string; description: string; priceCents: number; fulfillmentModes: string[]; active: boolean };
export type NormalizedHistory = { ranks: NormRankEvent[]; attendance: NormAttendance[]; notes: NormNote[]; products: NormProduct[] };

/** Validate + normalize a GymDesk history export. Pure — no DB. */
export function normalizeGymdeskHistory(payload: unknown): NormalizedHistory {
  if (findCardPayload(payload)) throw new CrmError(400, 'card_not_allowed', 'A history import carries no card data.');
  const p = (payload && typeof payload === 'object') ? payload as Record<string, unknown> : {};
  const arr = (k: string): Record<string, unknown>[] => {
    const list = Array.isArray(p[k]) ? p[k] as unknown[] : [];
    if (list.length > 50000) throw new CrmError(400, 'too_large', `Too many ${k}; split the import.`);
    return list.map((raw) => (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {});
  };
  const seen = (label: string) => { const s = new Set<string>(); return (id: string) => { if (s.has(id)) throw new CrmError(400, 'dup', `Duplicate ${label} id ${id}.`); s.add(id); }; };

  const seenR = seen('rank event');
  const ranks: NormRankEvent[] = arr('ranks').map((r) => {
    const gymdeskId = cleanId(r.gymdeskId ?? r.id, 'A rank-event id');
    seenR(gymdeskId);
    const program = str(r.program ?? r.programCode, 20).toLowerCase() || 'songahm';
    if (!RANK_PROGRAMS.has(program)) throw new CrmError(400, 'bad_program', `Rank event ${gymdeskId} has an unknown program.`);
    const rank = str(r.rank ?? r.rankName ?? r.belt, 60);
    if (!rank) throw new CrmError(400, 'no_rank', `Rank event ${gymdeskId} has no rank name.`);
    return { gymdeskId, memberGymdeskId: cleanId(r.memberGymdeskId ?? r.memberId ?? r.member_id, 'A rank-event member id'), program, rank, stripe: str(r.stripe ?? r.stripeName, 40) || null, awardedOn: cleanDate(r.awardedOn ?? r.awarded_on ?? r.date, 'An award date') };
  });

  const seenA = seen('attendance');
  const attendance: NormAttendance[] = arr('attendance').map((r) => {
    const gymdeskId = cleanId(r.gymdeskId ?? r.id, 'An attendance id');
    seenA(gymdeskId);
    const locationId = str(r.locationId ?? r.location ?? r.school, 40);
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', `Attendance ${gymdeskId} has an unknown school.`);
    const statusRaw = str(r.status, 20).toLowerCase();
    return { gymdeskId, memberGymdeskId: cleanId(r.memberGymdeskId ?? r.memberId ?? r.member_id, 'An attendance member id'), locationId, attendedOn: cleanDate(r.attendedOn ?? r.attended_on ?? r.date, 'An attendance date'), status: ATT_STATUS.has(statusRaw) ? statusRaw : 'present' };
  });

  const seenN = seen('note');
  const notes: NormNote[] = arr('notes').map((r) => {
    const gymdeskId = cleanId(r.gymdeskId ?? r.id, 'A note id');
    seenN(gymdeskId);
    const body = str(r.body ?? r.text ?? r.note, 4000);
    if (!body) throw new CrmError(400, 'no_body', `Note ${gymdeskId} has no body.`);
    if (CONTACT_RE.test(body)) throw new CrmError(400, 'bad_note', `Note ${gymdeskId} may not contain a contact-scheme link.`);
    return { gymdeskId, memberGymdeskId: cleanId(r.memberGymdeskId ?? r.memberId ?? r.member_id, 'A note member id'), body, pinned: r.pinned === true || r.pinned === 'true' };
  });

  const seenP = seen('product');
  const products: NormProduct[] = arr('products').map((r) => {
    const sku = str(r.sku, 40).toLowerCase();
    if (!SKU_RE.test(sku)) throw new CrmError(400, 'bad_sku', `A product has an invalid sku ${sku || '(empty)'}.`);
    seenP(sku);
    const name = str(r.name ?? r.title, 80);
    if (!name) throw new CrmError(400, 'no_name', `Product ${sku} has no name.`);
    const brand = str(r.brand, 20).toLowerCase();
    if (!BRANDS.has(brand)) throw new CrmError(400, 'bad_brand', `Product ${sku} has an unknown brand.`);
    const category = str(r.category, 40) || 'merch';
    const description = str(r.description ?? r.desc, 400) || name;
    if (CONTACT_RE.test(name) || CONTACT_RE.test(category) || CONTACT_RE.test(description)) throw new CrmError(400, 'bad_product', `Product ${sku} may not contain a contact-scheme link.`);
    let modes = Array.isArray(r.fulfillmentModes) ? r.fulfillmentModes.map((m) => str(m, 20)).filter((m) => FULFILL.has(m)) : [];
    if (modes.length === 0) modes = ['studio_pickup'];
    return { sku, name, brand, category, description, priceCents: cleanCents(r.priceCents ?? r.price_cents ?? r.price, `Product ${sku} price`), fulfillmentModes: [...new Set(modes)], active: r.active !== false };
  });

  return { ranks, attendance, notes, products };
}

async function mappedId(pool: SqlPool, entityType: string, gymdeskId: string): Promise<string | null> {
  const row = (await pool.query(`select entity_id from external_ids where system = 'gymdesk' and entity_type = $1 and value = $2`, [entityType, gymdeskId])).rows[0];
  return row ? String(row.entity_id) : null;
}

export async function handleGymdeskHistoryImport(input: {
  actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: GymdeskImportEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (input.actor.role !== 'admin') throw new CrmError(403, 'forbidden', 'Admin only.');
  const enabled = gymdeskImportEnabled(input.env);
  const dryRun = input.body.dryRun === true || input.body.dryRun === 'true';
  const h = normalizeGymdeskHistory(input.body);

  const preview = {
    ranks: { total: h.ranks.length }, attendance: { total: h.attendance.length },
    notes: { total: h.notes.length }, products: { total: h.products.length },
  };
  if (dryRun) return { status: 200, body: { dryRun: true as const, preview, enabled, persisted: false as const, charged: false as const } };
  if (!enabled) return { status: 200, body: { enabled: false as const, persisted: false as const, disabled: true as const, preview, charged: false as const } };

  const client = await input.pool.connect();
  const db = client as unknown as SqlPool;
  const result = {
    ranks: { created: 0, updated: 0, skippedUnknownMember: 0, skippedUnknownRank: 0 },
    attendance: { created: 0, updated: 0, skippedUnknownMember: 0 },
    notes: { created: 0, updated: 0, skippedUnknownMember: 0 },
    products: { created: 0, updated: 0, kept: 0 },
  };
  try {
    await client.query('begin');

    // Resolve a rank (program_code + name, case-insensitive) → ranks.id. Cached per run.
    const rankCache = new Map<string, string | null>();
    const resolveRank = async (program: string, name: string): Promise<string | null> => {
      const key = program + '|' + name.toLowerCase();
      if (rankCache.has(key)) return rankCache.get(key)!;
      const row = (await client.query(`select id from ranks where program_code = $1 and lower(name) = lower($2) limit 1`, [program, name])).rows[0];
      const id = row ? String(row.id) : null;
      rankCache.set(key, id);
      return id;
    };
    const memberCache = new Map<string, string | null>();
    const resolveMember = async (gymdeskId: string): Promise<string | null> => {
      if (memberCache.has(gymdeskId)) return memberCache.get(gymdeskId)!;
      const id = await mappedId(db, 'member', gymdeskId);
      memberCache.set(gymdeskId, id);
      return id;
    };

    for (const r of h.ranks) {
      const memberId = await resolveMember(r.memberGymdeskId);
      if (!memberId) { result.ranks.skippedUnknownMember += 1; continue; }
      const rankId = await resolveRank(r.program, r.rank);
      if (!rankId) { result.ranks.skippedUnknownRank += 1; continue; }
      const existing = await mappedId(db, 'rank_event', r.gymdeskId);
      if (existing) {
        await client.query(`update member_rank_events set member_id=$2, rank_id=$3, stripe_name=$4, awarded_on=$5 where id=$1`, [existing, memberId, rankId, r.stripe, r.awardedOn]);
        result.ranks.updated += 1;
      } else {
        const id = String((await client.query(`insert into member_rank_events (member_id, rank_id, stripe_name, awarded_on, source) values ($1,$2,$3,$4,'gymdesk_import') returning id`, [memberId, rankId, r.stripe, r.awardedOn])).rows[0].id);
        await client.query(`insert into external_ids (entity_type, entity_id, system, value) values ('rank_event', $1, 'gymdesk', $2)`, [id, r.gymdeskId]);
        result.ranks.created += 1;
      }
    }

    for (const a of h.attendance) {
      const memberId = await resolveMember(a.memberGymdeskId);
      if (!memberId) { result.attendance.skippedUnknownMember += 1; continue; }
      const existing = await mappedId(db, 'attendance', a.gymdeskId);
      if (existing) {
        await client.query(`update attendance set member_id=$2, location_id=$3, attended_on=$4, status=$5::attendance_status where id=$1`, [existing, memberId, a.locationId, a.attendedOn, a.status]);
        result.attendance.updated += 1;
      } else {
        const id = String((await client.query(`insert into attendance (member_id, location_id, attended_on, status, source) values ($1,$2,$3,$4::attendance_status,'import') returning id`, [memberId, a.locationId, a.attendedOn, a.status])).rows[0].id);
        await client.query(`insert into external_ids (entity_type, entity_id, system, value) values ('attendance', $1, 'gymdesk', $2)`, [id, a.gymdeskId]);
        result.attendance.created += 1;
      }
    }

    for (const n of h.notes) {
      const memberId = await resolveMember(n.memberGymdeskId);
      if (!memberId) { result.notes.skippedUnknownMember += 1; continue; }
      const existing = await mappedId(db, 'note', n.gymdeskId);
      if (existing) {
        await client.query(`update member_notes set member_id=$2, body=$3, pinned=$4 where id=$1`, [existing, memberId, n.body, n.pinned]);
        result.notes.updated += 1;
      } else {
        const id = String((await client.query(`insert into member_notes (member_id, body, pinned) values ($1,$2,$3) returning id`, [memberId, n.body, n.pinned])).rows[0].id);
        await client.query(`insert into external_ids (entity_type, entity_id, system, value) values ('note', $1, 'gymdesk', $2)`, [id, n.gymdeskId]);
        result.notes.created += 1;
      }
    }

    for (const pr of h.products) {
      const existing = (await client.query(`select id from pro_shop_items where sku = $1`, [pr.sku])).rows[0];
      if (existing && input.body.overwriteProducts !== true) {
        // Staff may have changed the price, name, or hidden it since. Keep theirs.
        result.products.kept += 1;
      } else if (existing) {
        await client.query(`update pro_shop_items set name=$2, brand=$3, category=$4, description=$5, price_cents=$6, fulfillment_modes=$7, active=$8 where sku=$1`, [pr.sku, pr.name, pr.brand, pr.category, pr.description, pr.priceCents, pr.fulfillmentModes, pr.active]);
        result.products.updated += 1;
      } else {
        await client.query(`insert into pro_shop_items (sku, name, brand, category, description, price_cents, fulfillment_modes, active) values ($1,$2,$3,$4,$5,$6,$7,$8)`, [pr.sku, pr.name, pr.brand, pr.category, pr.description, pr.priceCents, pr.fulfillmentModes, pr.active]);
        result.products.created += 1;
      }
    }

    await client.query('commit');
  } catch (err) {
    try { await client.query('rollback'); } catch { /* keep original */ }
    rethrowDb(err);
  } finally {
    client.release?.();
  }

  return { status: 201, body: { enabled: true as const, persisted: true as const, ...result, charged: false as const } };
}
