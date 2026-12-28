/**
 * How much of one family a family sign-in may read, for the older routes that check only the family id.
 *
 *   parent   everything, as always. Also an adult who trains on an account with nobody else on it;
 *   added    somebody who was given a sign-in (family-logins.ts): every student and their classes. The
 *            payments too, unless two parents each pay a part. Never what a parent and the school wrote
 *            to each other, only messages this person started;
 *   student  a student's own sign-in: only that student, and no payments of the family.
 */
import type { Actor } from './auth.ts';
import { CrmError } from './errors.ts';
import { guardianFamilies, parentFamilies } from './member-payment-methods.ts';
import { addedLoginFamilies } from './parent-identity.ts';
import type { SqlPool } from './query.ts';

type Row = Record<string, any>;
export type Reach = { as: 'parent' | 'added' | 'student'; money: boolean; memberIds: string[]; contactId: string | null };

export async function familyReach(pool: SqlPool, actor: Actor, familyId: string): Promise<Reach> {
  const email = String(actor.email || '').trim().toLowerCase();
  const money = (await guardianFamilies(pool, actor).catch((err): string[] => {
    if (err instanceof CrmError && err.code === 'guardian_only') return [];
    throw err;
  })).includes(familyId);
  if ((await parentFamilies(pool, actor)).includes(familyId)) return { as: 'parent', money, memberIds: [], contactId: null };
  if (email && (await addedLoginFamilies(pool, email)).includes(familyId)) {
    const row = (await pool.query(`select contact_id::text as id from family_logins where family_id = $1 and email = $2`, [familyId, email])).rows[0];
    return { as: 'added', money, memberIds: [], contactId: row?.id ? String(row.id) : null };
  }
  const students = (await pool.query(
    `select id::text as id, coalesce(lower(btrim(email)) = $2, false) as own, exists (select 1 from guardian_families where family_id = $1) as parents from members where family_id = $1`, [familyId, email],
  )).rows as Row[];
  const memberIds = students.filter(row => (actor.role === 'member' && actor.memberId ? row.id === actor.memberId : row.own === true)).map(row => String(row.id));
  const alone = memberIds.length > 0 && memberIds.length === students.length && students[0].parents !== true;
  return { as: alone ? 'parent' : 'student', money, memberIds, contactId: null };
}

/** For the routes that show a family what it paid. The same people as /v1/me/payment-methods. */
export async function assertFamilyMoney(pool: SqlPool, actor: Actor, familyId: string): Promise<void> {
  if (!(await guardianFamilies(pool, actor)).includes(familyId)) throw new CrmError(403, 'guardian_only', 'Only a parent or guardian on the account can see payments.');
}

const OWN_HISTORY = ['attendance', 'rank', 'hold'];

/** The rows of a family timeline this sign-in may read. */
export function timelineFor(reach: Reach, events: Row[]): Row[] {
  if (reach.as === 'parent') return reach.money ? events : events.filter(row => row.kind !== 'ledger');
  if (reach.as === 'added') return events.filter(row => OWN_HISTORY.includes(row.kind) || (reach.money && row.kind === 'ledger'));
  return events.filter(row => reach.memberIds.includes(String(row.member_id ?? '')) && (OWN_HISTORY.includes(row.kind) || row.kind === 'message'));
}

/** The message threads this sign-in may read and answer. A parent reads all of them. */
export async function threadsFor(pool: SqlPool, actor: Actor, threads: Row[]): Promise<Row[]> {
  const reach = new Map<string, Reach>();
  for (const id of new Set(threads.map(row => String(row.family_id)))) {
    if (actor.familyIds.includes(id)) reach.set(id, await familyReach(pool, actor, id));
  }
  const mine = [...reach.values()].map(one => one.contactId).filter((id): id is string => !!id);
  const started = new Set(mine.length ? (await pool.query(
    `select t.id::text as id from message_threads t
       join lateral (select sender_type, sender_id from messages m where m.thread_id = t.id order by m.created_at, m.id limit 1) f on true
      where t.id = any($1::uuid[]) and f.sender_type = 'family' and f.sender_id = any($2::uuid[])`,
    [threads.map(row => row.id), mine],
  )).rows.map(row => String(row.id)) : []);
  return threads.filter(row => {
    const one = reach.get(String(row.family_id));
    if (!one) return false;
    return one.as === 'parent' || (one.as === 'added' ? started.has(String(row.id)) : one.memberIds.includes(String(row.member_id ?? '')));
  });
}
