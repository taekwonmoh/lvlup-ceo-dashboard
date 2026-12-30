/**
 * Dated promotions on a membership upgrade. Switch: crm_feature_flags.upgrade_promos (off by default).
 *
 * The owner's rule (Dec 29 2026): "Fee discounts can have start and end dates, or they can be
 * ongoing." A promotion has a name, the programs it is for, money off the upgrade fee (may be 0),
 * how many bills keep the old price (0, 1 or 2), an optional first and last day, and on or off.
 *
 *   GET  /v1/upgrade-promos    every promotion, for an owner or a person who sets up shop discounts
 *   POST /v1/upgrade-promos    add one, or change one by id
 *
 * With the switch off, or before migration 282 is run, GET answers { on: false }, POST answers 409,
 * and the upgrade step (upgrade-flow.ts) never comes here. Staff pick a promotion by its id in the
 * upgrade step. The amounts are read from the table every time, never from the page. A promotion is
 * live by the day in America/Chicago, and the upgrade step reads it again when it saves.
 *
 * Nothing here charges, and nothing here changes an upgrade that is already saved.
 */
import type { Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import type { Sql, SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { UPGRADE_FEE_CENTS } from './upgrade-rules.ts';

type Reader = Pick<Sql, 'query'>;
type Answer = { status: number; body: unknown };

export const PROMO_PROGRAMS = ['adp', 'tiger_leaders', 'legacy'] as const;
export type PromoProgram = (typeof PROMO_PROGRAMS)[number];
export const PROMO_PROGRAM_NAMES: Record<PromoProgram, string> = { adp: 'ADP', tiger_leaders: 'Tiger Leaders', legacy: 'Legacy' };
/**
 * The most a promotion can take off: the biggest upgrade fee. The upgrade step never takes off more than the fee it is used on.
 * A function, so nothing of upgrade-rules.ts is needed while this file loads (the two can reach each other through billing-plan.ts).
 */
export const promoMostCents = () => Math.max(...Object.values(UPGRADE_FEE_CENTS));

export type Promo = {
  id: string; name: string; programs: PromoProgram[]; feeOffCents: number; monthsOff: number;
  startsOn: string | null; endsOn: string | null; active: boolean;
  createdBy: string; updatedBy: string | null; updatedAt: string | null;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const realDay = (text: string) => DATE_RE.test(text) && !Number.isNaN(Date.parse(text + 'T00:00:00Z')) && new Date(text + 'T00:00:00Z').toISOString().slice(0, 10) === text;
const dollars = (cents: number) => '$' + (cents / 100).toFixed(2);
const dayWords = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const stop = (message: string, code = 'bad_promo', status = 400) => new CrmError(status, code, `${message} Nothing was saved.`);

const SELECT = `/* upgrade-promos */ select p.id::text as id, p.name, p.programs, p.fee_off_cents, p.months_off, to_char(p.starts_on, 'YYYY-MM-DD') as starts_on,
         to_char(p.ends_on, 'YYYY-MM-DD') as ends_on, p.active, p.created_by, p.updated_by, p.updated_at
    from upgrade_promos p`;

function fromRow(row: Record<string, any>): Promo {
  return {
    id: String(row.id), name: String(row.name), programs: (Array.isArray(row.programs) ? row.programs.map(String) : []) as PromoProgram[],
    feeOffCents: Number(row.fee_off_cents || 0), monthsOff: Number(row.months_off || 0),
    startsOn: row.starts_on ? String(row.starts_on) : null, endsOn: row.ends_on ? String(row.ends_on) : null, active: row.active === true,
    createdBy: String(row.created_by || ''), updatedBy: row.updated_by ? String(row.updated_by) : null,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at ? String(row.updated_at) : null,
  };
}

/**
 * The switch is on and migration 282 is in the database. The table is asked for by name first, so a
 * database from before 282 never breaks the transaction this may run in.
 */
export async function promosOn(db: Reader): Promise<boolean> {
  if (!(await featureOn(db as Sql, 'upgrade_promos'))) return false;
  return (await db.query(`/* upgrade-promos */ select to_regclass('public.upgrade_promos') is not null as there`)).rows[0]?.there === true;
}

/** Running on this day, by the day in America/Chicago: on, started, and not over. */
export function promoLive(promo: Pick<Promo, 'active' | 'startsOn' | 'endsOn'>, today: string): boolean {
  return promo.active && (!promo.startsOn || promo.startsOn <= today) && (!promo.endsOn || promo.endsOn >= today);
}

/** Where a promotion stands on a day, for the owner's list. */
export function promoState(promo: Pick<Promo, 'active' | 'startsOn' | 'endsOn'>, today: string): 'off' | 'not_started' | 'ended' | 'live' {
  if (!promo.active) return 'off';
  if (promo.endsOn && promo.endsOn < today) return 'ended';
  if (promo.startsOn && promo.startsOn > today) return 'not_started';
  return 'live';
}

/** One sentence that says what a promotion gives and when. The screens show it as it comes. */
export function promoWords(promo: Pick<Promo, 'programs' | 'feeOffCents' | 'monthsOff' | 'startsOn' | 'endsOn'>): string {
  const gives = [
    promo.feeOffCents > 0 ? `${dollars(promo.feeOffCents)} off the upgrade fee` : '',
    promo.monthsOff > 0 ? `the old price for up to ${promo.monthsOff} more ${promo.monthsOff === 1 ? 'bill' : 'bills'}` : '',
  ].filter(Boolean).join(' and ');
  const names = PROMO_PROGRAMS.filter(code => promo.programs.includes(code)).map(code => PROMO_PROGRAM_NAMES[code]);
  const who = names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  const when = promo.startsOn && promo.endsOn ? `From ${dayWords(promo.startsOn)} through ${dayWords(promo.endsOn)}.`
    : promo.startsOn ? `From ${dayWords(promo.startsOn)}, with no end date.`
      : promo.endsOn ? `Through ${dayWords(promo.endsOn)}.` : 'Ongoing, with no end date.';
  return `${gives.charAt(0).toUpperCase()}${gives.slice(1)}, for ${who}. ${when}`;
}

/** The promotions staff can pick today for one kind of upgrade. Empty while the switch is off. */
export async function livePromos(db: Reader, kind: string, today: string): Promise<Promo[]> {
  if (!(PROMO_PROGRAMS as readonly string[]).includes(kind)) return [];
  const rows = (await db.query(
    `${SELECT} where p.active and $1 = any(p.programs) and (p.starts_on is null or p.starts_on <= $2::date) and (p.ends_on is null or p.ends_on >= $2::date)
      order by p.name, p.id`, [kind, today])).rows;
  // Asked again here, so the rule of the day is in one place.
  return rows.map(fromRow).filter(promo => promoLive(promo, today));
}

/** What the upgrade step is told about one promotion it can offer. */
export function promoOffer(promo: Promo, kind: string, listCents: number) {
  const months = kind === 'adp' || kind === 'tiger_leaders' ? promo.monthsOff : 0;
  return {
    id: promo.id, name: promo.name, feeOffCents: Math.min(promo.feeOffCents, listCents), monthsOff: months, endsOn: promo.endsOn,
    words: promoWords({ ...promo, programs: [kind as PromoProgram], feeOffCents: Math.min(promo.feeOffCents, listCents), monthsOff: months }),
  };
}

// ---------------------------------------------------------------------------
// The owner's screen.
// ---------------------------------------------------------------------------

export function isUpgradePromosPath(method: string, parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'upgrade-promos' && parts.length === 2 && (method === 'GET' || method === 'POST');
}

/** An owner, or a person who sets up shop discounts. The same list as Pro Shop discounts (shop-discount-store.ts). */
async function mayManage(db: Reader, actor: Actor): Promise<boolean> {
  if ((actor.role !== 'admin' && actor.role !== 'staff') || actor.viewAs) return false;
  if (platformRoleOf(actor) === 'owner') return true;
  // The list of discount managers came with migration 276. Without it only an owner sets these up.
  if (!(await db.query(`/* upgrade-promos */ select to_regclass('public.shop_discount_admins') is not null as there`)).rows[0]?.there) return false;
  // Loaded here, as adp-orders.ts does: the discount store reaches the register and the upgrade step, and this file is read by both.
  const store = await import('./shop-discount-store.ts');
  return store.isBoss(await store.roleOf(db, actor));
}
const isOwner = (actor: Actor) => platformRoleOf(actor) === 'owner' && !actor.viewAs;

function view(promo: Promo, today: string) {
  return { ...promo, state: promoState(promo, today), words: promoWords(promo) };
}

function readBody(body: Record<string, unknown>) {
  const name = String(body.name ?? '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 80) throw stop('Give the promotion a name of 80 letters or fewer.');
  const asked = Array.isArray(body.programs) ? [...new Set(body.programs.map(String))] : [];
  if (!asked.length || asked.some(code => !(PROMO_PROGRAMS as readonly string[]).includes(code))) throw stop('Pick the programs: ADP, Tiger Leaders or Legacy.');
  const programs = PROMO_PROGRAMS.filter(code => asked.includes(code));
  const feeOffCents = body.feeOffCents == null || body.feeOffCents === '' ? 0 : Number(body.feeOffCents);
  if (!Number.isInteger(feeOffCents) || feeOffCents < 0) throw stop('Enter the money off the fee as dollars and cents.', 'bad_amount');
  const most = Math.max(...programs.map(code => UPGRADE_FEE_CENTS[code]));
  if (feeOffCents > most) throw stop(`The money off cannot be more than the fee, which is ${dollars(most)}.`, 'bad_amount');
  const monthsOff = body.monthsOff == null || body.monthsOff === '' ? 0 : Number(body.monthsOff);
  if (![0, 1, 2].includes(monthsOff)) throw stop('The old price can be kept for 0, 1 or 2 bills.');
  if (monthsOff > 0 && !programs.some(code => code !== 'legacy')) throw stop('The old price for more bills is for ADP and Tiger Leaders. Legacy has no such promotion.');
  if (feeOffCents === 0 && monthsOff === 0) throw stop('A promotion takes money off the fee, keeps the old price for 1 or 2 bills, or both.');
  const day = (raw: unknown, label: string) => {
    const text = raw == null ? '' : String(raw).trim();
    if (!text) return null;
    if (!realDay(text)) throw stop(`The ${label} is not a real day.`, 'bad_date');
    return text;
  };
  const startsOn = day(body.startsOn, 'start date');
  const endsOn = day(body.endsOn, 'end date');
  if (startsOn && endsOn && endsOn < startsOn) throw stop('The end date is before the start date.', 'bad_date');
  if (typeof body.active !== 'boolean') throw stop('Say whether the promotion is on or off.');
  return { name, programs, feeOffCents, monthsOff, startsOn, endsOn, active: body.active };
}

async function readAll(db: Reader): Promise<Promo[]> {
  return (await db.query(`${SELECT} order by p.active desc, p.created_at desc, p.id`)).rows.map(fromRow);
}

export async function handleUpgradePromos(input: { method: string; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool }): Promise<Answer> {
  const { method, pool } = input;
  const actor = input.actor;
  if (!actor || (actor.role !== 'admin' && actor.role !== 'staff')) throw new CrmError(403, 'forbidden', 'Staff only.');
  if (!(await promosOn(pool))) {
    if (method === 'GET') return { status: 200, body: { on: false } };
    throw new CrmError(409, 'promos_off', 'Upgrade promotions are not on yet. Nothing was saved.');
  }
  const today = chicagoToday();
  const manage = await mayManage(pool, actor);
  const owner = isOwner(actor);
  if (method === 'GET') {
    // Everybody else picks from the live ones inside the upgrade step and never needs this list.
    if (!manage) return { status: 200, body: { on: true, mayManage: false } };
    return { status: 200, body: { on: true, mayManage: true, mayLegacy: owner, today, mostCents: promoMostCents(), fees: UPGRADE_FEE_CENTS, promos: (await readAll(pool)).map(promo => view(promo, today)) } };
  }
  if (!manage) throw stop('Only an owner or a person who sets up discounts can change a promotion.', 'forbidden', 403);
  const body = input.body || {};
  const id = body.id == null || body.id === '' ? null : String(body.id).toLowerCase();
  if (id && !UUID.test(id)) throw stop('That promotion was not found.', 'not_found', 404);
  const next = readBody(body);
  const by = String(actor.email || '').trim().toLowerCase() || 'staff';
  const before = id ? (await pool.query(`${SELECT} where p.id = $1`, [id])).rows.map(fromRow)[0] : null;
  if (id && !before) throw stop('That promotion was not found.', 'not_found', 404);
  // Money off the Legacy fee is the owner's alone, so a promotion that is for Legacy is made and changed only by an owner.
  if (!owner && (next.programs.includes('legacy') || before?.programs.includes('legacy'))) {
    throw stop('Only an owner sets up a promotion for Legacy.', 'forbidden', 403);
  }
  const values = [next.name, next.programs, next.feeOffCents, next.monthsOff, next.startsOn, next.endsOn, next.active, by];
  const saved = id
    ? (await pool.query(
      `/* upgrade-promos */ update upgrade_promos set name = $1, programs = $2::text[], fee_off_cents = $3, months_off = $4, starts_on = $5::date, ends_on = $6::date, active = $7,
              updated_by = $8, updated_at = now() where id = $9 returning id::text as id`, [...values, id])).rows[0]
    : (await pool.query(
      `/* upgrade-promos */ insert into upgrade_promos (name, programs, fee_off_cents, months_off, starts_on, ends_on, active, created_by)
       values ($1, $2::text[], $3, $4, $5::date, $6::date, $7, $8) returning id::text as id`, values)).rows[0];
  const after = (await pool.query(`${SELECT} where p.id = $1`, [saved.id])).rows.map(fromRow)[0];
  await pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, detail) values ($1, $2, 'upgrade_promo', $3, $4::jsonb)`,
    [actor.email, id ? 'upgrade_promo_changed' : 'upgrade_promo_added', saved.id, JSON.stringify({ before: before || null, after, charged: false })],
  );
  return { status: 200, body: { saved: true, id: saved.id, on: true, mayManage: true, mayLegacy: owner, today, mostCents: promoMostCents(), fees: UPGRADE_FEE_CENTS, promos: (await readAll(pool)).map(promo => view(promo, today)) } };
}
