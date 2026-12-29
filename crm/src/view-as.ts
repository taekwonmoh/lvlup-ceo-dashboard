/**
 * "View as family": a staff person opens the members site exactly as one parent sees it.
 *
 *   POST /v1/desk/view-as   { memberId }  → a link that works for 15 minutes
 *   POST /v1/view-as/end                  → stops it early
 *
 * The link carries an opaque `va_…` token. Only its hash is stored. The token never acts
 * as the staff person: the login is built from scratch from the parent's own rows, and it
 * can only read. VIEW_READS below is the whole list of what it may open. Everything else, every
 * write included, is refused before any route runs.
 */
import { createHash, randomBytes } from 'node:crypto';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { canSeeStatements } from './family-scope.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { isSeparate } from './payer-scope.ts';
import { assertUuid, rethrowDb, type Sql } from './query.ts';
import { SCHOOL_LIST } from './school-scope.ts';

const LIFE_MINUTES = 15;
const MEMBERS_SITE = 'https://lvlupma.com/members#viewas=';
const TOKEN_RE = /^va_[A-Za-z0-9_-]{32}$/;
const PLACEHOLDER_EMAIL = '@placeholder.invalid';

const ID = '[A-Za-z0-9-]{1,80}';
/** Every page of the members site that only reads. Add a route here only if its GET writes nothing. */
export const VIEW_READS = [
  '/v1/health', '/v1/shop/catalog', '/v1/pro-shop/items',
  '/v1/me', '/v1/me/billing', '/v1/me/payment-methods', '/v1/me/referral', '/v1/me/referral-link', '/v1/me/holds', '/v1/me/receipts', '/v1/me/messages', '/v1/me/split',
  '/v1/me/photos', '/v1/me/photos/file', '/v1/me/photo-consent',
  `/v1/me/members/${ID}/avatar`, `/v1/me/members/${ID}/journey`,
  '/v1/members', `/v1/members/${ID}`, `/v1/members/${ID}/rank`, `/v1/members/${ID}/resources`, `/v1/members/${ID}/black-belt`,
  `/v1/families/${ID}`,
  '/v1/family/schedule', `/v1/family/schedule/${ID}/roster`, '/v1/family/reservations',
  '/v1/family/events', `/v1/family/events/${ID}/roster`, '/v1/family/shop-custom', '/v1/family/shop-picks', '/v1/family/shop-orders', '/v1/family/private-lessons', '/v1/family/contacts', '/v1/family/links',
  '/v1/referrals/invites', '/v1/events', '/v1/classes', '/v1/rank-progress',
];
const READS = VIEW_READS.map(path => new RegExp(`^${path}$`));

/**
 * Money for the whole family. Left out when the staff person may only see part of it. The
 * other pages leave out their own amounts when `viewAs.hideMoney` is set.
 */
const MONEY = /^\/v1\/me\/(billing|payment-methods|split)$/;

export type ViewAs = {
  /** The parent or student whose view this is. */
  name: string;
  /** False when nobody in the family has an email, so nobody can sign in to this view yet. */
  canSignIn: boolean;
  /** True when a child or the billing is left out because this staff person may not see it. */
  partial: boolean;
  staffEmail: string;
  expiresAt: string;
};

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

export function viewAsToken(authorization: string): string | null {
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  return token.startsWith('va_') ? token : null;
}

const viewOnly = () => new CrmError(403, 'view_only', 'This is a read-only view.');
const ended = () => new CrmError(401, 'view_ended', 'This view has ended. Open it again from the staff page.');

type FamilyRow = { id: string; family_id: string; location_id: string };

async function familyMembers(db: Sql, familyIds: string[]): Promise<FamilyRow[]> {
  return (await db.query(
    `select id::text as id, family_id::text as family_id, location_id from members where family_id = any($1::uuid[])`,
    [familyIds],
  )).rows as FamilyRow[];
}

/** True when this family trains, or has paid, at a school where this login has no payments. */
async function moneyElsewhere(db: Sql, actor: Actor, familyIds: string[]): Promise<boolean> {
  if (!actor.moneySchools) return false;
  return !!(await db.query(
    `with kids as (select id, location_id from members where family_id = any($1::uuid[]))
     select 1 from (
       select location_id from kids
       union select location_id from memberships where family_id = any($1::uuid[])
       union select location_id from manual_payments where family_id = any($1::uuid[]) or member_id in (select id from kids)
       union select location_id from event_orders where family_id = any($1::uuid[])
       union select location_id from imported_payments where member_id in (select id from kids)
     ) at where not (location_id = any($2::text[])) limit 1`,
    [familyIds, actor.moneySchools],
  )).rowCount;
}

const fullName = (row: Record<string, unknown>) => `${row.first_name || ''} ${row.last_name || ''}`.trim();

/** POST /v1/desk/view-as */
export async function startViewAs(pool: Sql, actor: Actor, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  assertStaff(actor);
  const memberId = assertUuid(String(body.memberId || ''));
  const asked = body.guardianId ? assertUuid(String(body.guardianId)) : null;
  try {
    const member = (await pool.query(
      `select id::text as id, family_id::text as family_id, location_id, first_name, last_name, email from members where id = $1`,
      [memberId],
    )).rows[0];
    if (!member || !canSeeLocation(actor, String(member.location_id))) throw new CrmError(404, 'not_found', 'Not found.');

    // The parent who pays, then any other guardian, then the student's own login.
    // Two payers see two different pages, so staff say whose.
    const separate = await isSeparate(pool, String(member.family_id));
    if (separate && !asked) {
      const people = (await pool.query(
        `select g.id::text as id, g.first_name, g.last_name from guardian_families gf join guardians g on g.id = gf.guardian_id
          where gf.family_id = $1 order by (gf.role::text = 'payer') desc, g.created_at, g.id`, [member.family_id])).rows;
      throw new CrmError(409, 'choose_payer', 'This family has two payers. Choose whose page to open.', { choices: people.map(row => ({ guardianId: row.id, name: fullName(row) || 'Parent' })) });
    }
    const guardian = (await pool.query(
      `select g.id::text as id, g.email, g.first_name, g.last_name
         from guardian_families gf join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1 and g.email like '%@%' and g.email not like '%' || $2 and ($3::uuid is null or g.id = $3::uuid)
        order by (gf.role::text = 'payer') desc, g.created_at, g.id
        limit 1`,
      [member.family_id, PLACEHOLDER_EMAIL, asked],
    )).rows[0];
    if (asked && !guardian) throw new CrmError(409, 'no_email', 'That parent has no email on file, so there is no page to open yet.');
    const login = guardian || (String(member.email || '').includes('@') ? member : null);
    const loginEmail = login ? String(login.email).trim().toLowerCase() : '';
    const match = login ? await lookupParentByEmail(pool, loginEmail) : null;
    const familyIds = match?.familyIds.length ? match.familyIds : [String(member.family_id)];
    const name = (login && fullName(login)) || loginEmail || `${fullName(member)}'s family`;

    const seen = SCHOOL_LIST.map(school => String(school.id)).filter(id => canSeeLocation(actor, id));
    const token = 'va_' + randomBytes(24).toString('base64url');
    const row = (await pool.query(
      `insert into view_as_sessions
         (token_hash, staff_email, member_id, login_email, viewing_name, login_role, login_member_id, family_ids, location_ids, hide_billing, expires_at, guardian_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9::text[], $10, now() + make_interval(mins => $11), $12)
       returning id, expires_at`,
      [
        hashOf(token), actor.email, memberId, match ? loginEmail : null, name,
        match?.role ?? 'guardian', match?.memberId ?? null, familyIds,
        seen.length === SCHOOL_LIST.length ? null : seen,
        !canSeeStatements(actor) || await moneyElsewhere(pool, actor, familyIds),
        LIFE_MINUTES,
        guardian?.id ?? null,
      ],
    )).rows[0];
    await pool.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       values ($1, 'view_as_member', 'member', $2, $3, $4::jsonb)`,
      [actor.email, memberId, member.location_id, JSON.stringify({ session: row.id, viewing: name })],
    );
    await pool.query(`delete from view_as_sessions where expires_at < now() - interval '1 day'`);
    return {
      status: 201,
      body: { url: MEMBERS_SITE + token, viewing: name, canSignIn: !!match, expiresAt: new Date(row.expires_at).toISOString() },
    };
  } catch (err) { return rethrowDb(err); }
}

/** Drop every object that names a child or school the staff person may not see. */
function withoutHidden(value: unknown, hidden: Set<string>): unknown {
  if (Array.isArray(value)) return value.map(item => withoutHidden(item, hidden)).filter(item => item !== undefined);
  if (typeof value === 'string') return hidden.has(value) ? undefined : value;
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const entries = Object.entries(value);
  if (entries.some(([, field]) => typeof field === 'string' && hidden.has(field))) return undefined;
  return Object.fromEntries(entries
    .filter(([key]) => !hidden.has(key))
    .map(([key, field]) => [key, withoutHidden(field, hidden)])
    .filter(([, field]) => field !== undefined));
}

/**
 * Every request made with a view-as token. `run` is the normal router, called only for an
 * allowed read, with the parent's login.
 */
export async function dispatchViewAs<R extends { status: number; body: unknown }>(input: {
  token: string;
  method: string;
  url: URL;
  pool: Sql;
}, run: (actor: Actor) => Promise<R>): Promise<R | { status: number; body: unknown }> {
  const { token, method, url, pool } = input;
  if (!TOKEN_RE.test(token)) throw ended();
  const path = url.pathname;
  if (method === 'POST' && path === '/v1/view-as/end') {
    await pool.query(`update view_as_sessions set ended_at = now() where token_hash = $1 and ended_at is null`, [hashOf(token)]);
    return { status: 200, body: { ended: true } };
  }
  const session = (await pool.query(
    `select staff_email, login_email, viewing_name, login_role, login_member_id::text as login_member_id,
            family_ids::text[] as family_ids, location_ids, hide_billing, expires_at, guardian_id::text as guardian_id
       from view_as_sessions
      where token_hash = $1 and ended_at is null and expires_at > now()`,
    [hashOf(token)],
  )).rows[0];
  if (!session) throw ended();
  if (method !== 'GET' || !READS.some(pattern => pattern.test(path))) throw viewOnly();

  const familyIds = session.family_ids as string[];
  const allowed = session.location_ids as string[] | null;
  const members = await familyMembers(pool, familyIds);
  const visible = members.filter(row => !allowed || allowed.includes(row.location_id));
  const visibleFamilies = familyIds.filter(id => visible.some(row => row.family_id === id));
  const out = members.filter(row => !visible.includes(row));
  if (!visibleFamilies.length) throw ended();
  const partial = out.length > 0 || session.hide_billing === true;
  if (MONEY.test(path) && (session.hide_billing === true || (out.length > 0 && path === '/v1/me/billing'))) {
    throw new CrmError(403, 'view_partial', 'Billing is not shown here, because you cannot see all of it.');
  }
  const hidden = new Set<string>();
  for (const row of out) {
    hidden.add(row.id);
    hidden.add(row.location_id);
    if (!visibleFamilies.includes(row.family_id)) hidden.add(row.family_id);
  }
  // A school is hidden only when no visible child goes there.
  for (const row of visible) hidden.delete(row.location_id);
  const asked = [...path.split('/'), ...url.searchParams.values()];
  if (asked.some(part => hidden.has(part))) throw new CrmError(404, 'not_found', 'Not found.');

  const viewAs: ViewAs = {
    name: String(session.viewing_name),
    canSignIn: session.login_email != null,
    partial,
    staffEmail: String(session.staff_email),
    expiresAt: new Date(session.expires_at).toISOString(),
  };
  const memberId = session.login_member_id && !hidden.has(session.login_member_id) ? String(session.login_member_id) : null;
  const result = await run({
    role: session.login_role === 'member' ? 'member' : 'guardian',
    email: String(session.login_email || ''),
    locationIds: [],
    familyIds: visibleFamilies,
    memberId,
    canFinance: false,
    platformRole: 'family',
    viewAs: { ...viewAs, locationIds: allowed, guardianId: session.guardian_id ?? null, ...(session.hide_billing === true ? { hideMoney: true } : {}) },
    exp: Math.floor(new Date(session.expires_at).getTime() / 1000),
  });
  if (path === '/v1/me') {
    const { viewAs: _inner, ...me } = result.body as Actor;
    return { ...result, body: { ...me, viewAs } };
  }
  if (!hidden.size || result.body == null) return result;
  const body = withoutHidden(result.body, hidden);
  if (body === undefined) throw new CrmError(404, 'not_found', 'Not found.');
  return { ...result, body };
}
