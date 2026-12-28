/**
 * Who may do what on the Go Ninja side.
 *
 * Every /v1/goninja path asks this first: a staff login, the switch of 220, then the location.
 * A location the login does not have is "not found", with no hint that it exists.
 * Any staff login at the location sees the lists, checks children in and out, and changes how
 * many children fit. That last one is the owner's rule: it must be easy, for all of the staff.
 */
import { assertStaff, canSeeLocation, moneyReaches, moneyRefused, type Actor } from './auth.ts';
import { sidesOf, type Sides } from './brand-side.ts';
import { findCardPayload } from './card-guard.ts';
import { CrmError } from './errors.ts';
import { AFTER_SCHOOL_AT, isGnLocation, tidy, type GnLocation } from './gn-words.ts';
import type { PartyDeps } from './party-orders.ts';
import type { PartyEnv } from './party-times.ts';
import { isUuid, type Sql, type SqlPool } from './query.ts';
import { canDiscount, canEnroll, platformRoleOf } from './scope.ts';
import { isOwnerActor } from './staff-access.ts';

export type Db = Pick<Sql, 'query'>;
export type Answer = { status: number; body: Record<string, unknown> };
export type GnInput = {
  method: string; parts: string[]; search: URLSearchParams; body: Record<string, unknown>;
  env?: Record<string, unknown>; pool: SqlPool; actor: Actor | null; deps?: PartyDeps;
};
/** A request that passed the door. */
export type Ctx = { pool: SqlPool; actor: Actor; sides: Sides; search: URLSearchParams; body: Record<string, unknown>; today: string; now: Date; env: PartyEnv; deps: PartyDeps };

export const refuse = (status: number, code: string, message: string) => new CrmError(status, code, message);
export const notFound = () => refuse(404, 'not_found', 'Not found.');
export const notOn = () => refuse(404, 'not_on', 'This part is not turned on yet.');

/** A refusal that also carries what is there now, read after nothing was saved. */
export class GnRefusal extends CrmError {
  readonly more: (db: Db) => Promise<Record<string, unknown>>;
  constructor(status: number, code: string, message: string, more: (db: Db) => Promise<Record<string, unknown>>) {
    super(status, code, message);
    this.more = more;
  }
}

export const isDesk = (actor: Actor) => canEnroll(platformRoleOf(actor));
export const isManager = (actor: Actor) => canDiscount(platformRoleOf(actor));
export const needDesk = (actor: Actor, what: string) => { if (!isDesk(actor)) throw refuse(403, 'forbidden', `An instructor login cannot ${what}. Nothing was saved.`); };
export const needManager = (actor: Actor, what: string) => { if (!isManager(actor)) throw refuse(403, 'forbidden', `Only an owner or a manager can ${what}. Nothing was saved.`); };
export const needOwner = (actor: Actor, what: string) => { if (!isOwnerActor(actor)) throw refuse(403, 'forbidden', `Only an owner can ${what}. Nothing was saved.`); };

/**
 * How a camp or a night was paid is for the desk, and only at a location where the login has the money side.
 * /v1/goninja is open to every login at the location (money-schools.ts), so the lists ask this themselves.
 */
export const seesPaid = (actor: Actor, locationId: string) => isDesk(actor) && moneyReaches(actor, locationId);
export const needPaid = (actor: Actor, locationId: string) => { if (!moneyReaches(actor, locationId)) throw moneyRefused(locationId); };

export async function door(pool: SqlPool, actor: Actor | null): Promise<{ actor: Actor; sides: Sides }> {
  if (!actor) throw refuse(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const sides = await sidesOf(pool, actor);
  if (!sides) throw notOn();
  return { actor, sides };
}

/** One Go Ninja location of this login. */
export function myLocation(actor: Actor, value: unknown): GnLocation {
  const id = tidy(value);
  if (!id) throw refuse(400, 'bad_location', 'Choose Waunakee or Verona.');
  if (!isGnLocation(id) || !canSeeLocation(actor, id)) throw notFound();
  return id;
}

/** The login has the location, and camps are on there. */
export function needCamps(ctx: Pick<Ctx, 'actor' | 'sides'>, locationId: string): void {
  if (!canSeeLocation(ctx.actor, locationId)) throw notFound();
  if (!ctx.sides.camps.includes(locationId)) throw notOn();
}

export function needAfterSchool(ctx: Pick<Ctx, 'actor' | 'sides'>, locationId: string): void {
  if (locationId !== AFTER_SCHOOL_AT) throw refuse(404, 'no_after_school', 'After School is only in Waunakee.');
  if (!ctx.sides.afterSchool.includes(locationId)) throw notFound();
}

// ---------------------------------------------------------------------------
// Reading what was typed.
// ---------------------------------------------------------------------------

const NO_CARDS = 'Card numbers are not accepted here. Nothing was saved.';

/** Refuses a card number anywhere in the request, also in the middle of a note. */
export function refuseCards(body: unknown): void {
  const inside = (value: unknown): boolean => {
    // An id, or the key of a press (newKey in ui/gn-kid.js), can hold a long run of digits by chance. Nobody types those.
    if (typeof value === 'string' && (isUuid(value) || /^[0-9a-f]{36}$/.test(value))) return false;
    if (typeof value === 'string') return (value.match(/\d(?:[ -]?\d){12,18}/g) || []).some(run => looksLikeCard(run.replace(/\D/g, '')));
    if (value && typeof value === 'object') return Object.values(value).some(inside);
    return false;
  };
  if (findCardPayload(body) || inside(body)) throw refuse(400, 'no_card_numbers', NO_CARDS);
}

/** The check digit every card number has, so two phone numbers in a row are not taken for one. */
function looksLikeCard(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

/** Trimmed text, or null when it is empty. */
export function readText(value: unknown, most: number, label: string): string | null {
  if (value != null && typeof value !== 'string' && typeof value !== 'number') throw refuse(400, 'bad_text', `${label} cannot be read. Nothing was saved.`);
  const text = String(value ?? '').trim();
  if (text.length > most) throw refuse(400, 'too_long', `${label} can be up to ${most} letters. Nothing was saved.`);
  return text || null;
}

/** "(608) 555-0101", or null when it is empty. */
export function readPhone(value: unknown, label = 'The phone number'): string | null {
  if (!tidy(value)) return null;
  const digits = String(value).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (digits.length !== 10) throw refuse(400, 'bad_phone', `${label} needs 10 digits. Nothing was saved.`);
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

/** The key of one press of a button, so a second press does nothing new. */
export function readKey(value: unknown): string {
  const key = String(value ?? '');
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw refuse(400, 'bad_key', 'Refresh the page and start again. Nothing was saved.');
  return key;
}

// ---------------------------------------------------------------------------
// Who changed what.
// ---------------------------------------------------------------------------

/** One line of history, in the same transaction as the change. `text` is what staff read. */
export async function audit(client: Db, input: { by: string; action: string; entity: string; id: string | null; locationId: string; text: string; more?: Record<string, unknown> }): Promise<void> {
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, at, detail) values ($1, $2, $3, $4, $5, clock_timestamp(), $6::jsonb)`,
    [input.by, input.action, input.entity, input.id, input.locationId, JSON.stringify({ text: input.text, ...input.more })]);
}

/** The names of logins, by email. A login without a name keeps its email. */
export async function staffNames(db: Db, emails: unknown[]): Promise<(email: unknown) => string> {
  const wanted = [...new Set(emails.filter(Boolean).map(email => String(email).toLowerCase()))];
  const names = new Map<string, string>();
  if (wanted.length) {
    for (const row of (await db.query(`select lower(email) as email, name from staff_users where lower(email) = any($1::text[])`, [wanted])).rows) {
      if (tidy(row.name)) names.set(String(row.email), tidy(row.name));
    }
  }
  return email => names.get(String(email ?? '').toLowerCase()) || String(email ?? '');
}

/** SQL: the version of a row a save is checked against. */
export const versionSql = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
