/**
 * What the members app reads for its Membership upgrade page.
 *
 *   GET /v1/me/upgrade   { changeBack: string[], offer: { tigerLeaders } | null }
 *
 * A family cannot move a membership down in the app. The owner, December 29, 2026: "Don't publish
 * the option to step down. They will just have to email us to do that." For a student in an
 * upgraded program the page shows one line with the school's email address, and staff make the
 * change with Change membership. Nothing here writes anything.
 *
 * `offer` says which upgrade cards to show, and only while upgrade_public_terms is on.
 *
 * A parent reads this for their own household, an adult member for themselves. A child's own login
 * cannot.
 */
import type { Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { isGoNinja } from './go-ninja.ts';
import { FRESH, isUuid, type SqlPool } from './query.ts';
import { familyContactEmail } from './school-senders.ts';
import { savedSettings } from './school-settings-read.ts';

type Result = { status: number; body: unknown };

export const FAMILY_UPGRADE_WORDS = {
  changeBack: (email: string | null) => (email
    ? `To change back to the standard membership, email us at ${email}.`
    : 'To change back to the standard membership, email us. Ask the front desk for the email address.'),
  guardian: 'Only a parent or guardian, or an adult member, can see this.',
};

export function isFamilyUpgradePath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'me' && parts[2] === 'upgrade';
}

type Reach = { families: string[]; memberId: string | null; schools: string[] | null };

/** A parent reaches their households. An adult member reaches themselves. Nobody else reaches anything. */
async function reachOf(db: SqlPool, actor: Actor, today: string): Promise<Reach> {
  if (actor.viewAs) {
    if (actor.role === 'guardian' && actor.familyIds.length) return { families: actor.familyIds, memberId: null, schools: actor.viewAs.locationIds || null };
  } else if (actor.familyIds.length) {
    const families = (await db.query(
      `/* upgrade-reach */ select distinct gf.family_id::text as id from guardians g join guardian_families gf on gf.guardian_id = g.id
        where (lower(g.email) = lower($1) or lower(g.secondary_email) = lower($1)) and gf.family_id = any($2::uuid[]) ${FRESH}`,
      [actor.email, actor.familyIds],
    )).rows.map(row => String(row.id));
    if (families.length) return { families, memberId: null, schools: null };
  }
  if (!actor.viewAs && actor.role === 'member' && actor.memberId && isUuid(actor.memberId)) {
    const birth = (await db.query(`/* upgrade-reach */ select birth_date::text as birth_date from members where id = $1 ${FRESH}`, [actor.memberId])).rows[0]?.birth_date;
    // Without a birth date nobody can say this is not a child.
    if (birth && eighteenth(String(birth).slice(0, 10)) <= today) return { families: [], memberId: actor.memberId, schools: null };
  }
  throw new CrmError(403, 'guardian_only', FAMILY_UPGRADE_WORDS.guardian);
}

function eighteenth(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y + 18, m - 1, d)).toISOString().slice(0, 10);
}

export async function handleFamilyUpgrade(input: {
  actor: Actor | null; pool: SqlPool; env: object | undefined; /** Tests set the clock. */ now?: Date;
}): Promise<Result> {
  const { pool, actor, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const reach = await reachOf(pool, actor, chicagoToday(input.now || new Date()));
  const here = (ids: string[]) => ids.filter(id => !isGoNinja(id) && (!reach.schools || reach.schools.includes(id)));

  // The schools where one of these students is in the Athlete Development Program, Tiger Leaders or Legacy.
  const upgraded = here((await pool.query(
    `/* upgrade-change-back */ select distinct ms.location_id
       from members m join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id
       join plans p on p.id = ms.plan_id join class_access_plans c on c.name_key = public.class_name_key(p.name)
      where (m.family_id = any($1::uuid[]) or m.id = $2::uuid) and m.status::text not in ('cancelled', 'inactive')
        and ms.status::text not in ('cancelled', 'superseded') and c.plan_group in ('adp', 'tigers', 'legacy') ${FRESH}
      order by ms.location_id`,
    [reach.families, reach.memberId],
  )).rows.map(row => String(row.location_id)));
  const changeBack = new Set<string>();
  for (const locationId of upgraded) {
    // The same address the hold page gives families for that school.
    changeBack.add(FAMILY_UPGRADE_WORDS.changeBack(familyContactEmail(env, locationId, await savedSettings(pool, locationId, 'memberships'))));
  }

  let offer: { tigerLeaders: boolean } | null = null;
  if (await featureOn(pool, 'upgrade_public_terms')) {
    // Tiger Leaders is not offered at DeForest.
    const schools = (await pool.query(
      `/* upgrade-offer */ select distinct m.location_id from members m
        where (m.family_id = any($1::uuid[]) or m.id = $2::uuid) and m.status::text not in ('cancelled', 'inactive') ${FRESH}`,
      [reach.families, reach.memberId],
    )).rows.map(row => String(row.location_id)).filter(id => !isGoNinja(id));
    offer = { tigerLeaders: schools.some(id => id !== 'deforest') };
  }
  return { status: 200, body: { changeBack: [...changeBack], offer } };
}
