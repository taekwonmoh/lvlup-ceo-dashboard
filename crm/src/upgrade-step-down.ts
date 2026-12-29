/**
 * Step down: a family moves a student from the Athlete Development Program or Tiger Leaders back
 * to the standard membership, in the members app. Switch: crm_feature_flags.upgrade_step_down.
 *
 *   GET  /v1/me/upgrade                              what the family can do, and what they asked for
 *   POST /v1/me/upgrade/step-down                    ask for it
 *   POST /v1/me/upgrade/step-down/:id/withdraw       undo it, until the day before it starts
 *   POST /v1/upgrades/step-downs/:id/finish          staff: set the plan and the price
 *   POST /v1/upgrades/step-downs/:id/cancel          staff: close it without a change
 *
 * It starts with the next bill. No money is returned, and the upgrade fee is not returned.
 * Nothing here charges, refunds or voids. A step down is a waiting change, and the morning job
 * makes it on its day as it makes any waiting change.
 *
 * The new price is only known when this membership's own upgrade records say what was added.
 * Otherwise the school is asked, and nothing changes for the family until a manager sets the
 * plan and the price. Legacy is never stepped down here.
 *
 * An upgrade fee that is not paid (owner, December 29, 2026: "Ask me each time"): the family's ask is
 * never saved by itself. The school is asked, the list of step downs to finish names the fee, and
 * only an owner finishes it. The owner's answer goes with the save. See unpaidFeeStop in upgrade-flow.ts.
 *
 * A parent does this for their own household, an adult member for themselves. A child's own
 * login and a staff "View as family" cannot.
 */
import { assertStaff, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { isGoNinja } from './go-ninja.ts';
import { addDays } from './hold-proration.ts';
import { assertFamilyRate } from './member-payment-methods.ts';
import { maySetPrice, saveFamilyStepDown, transferMembership, type MembershipLifecycleEnv } from './membership-lifecycle.ts';
import { assertUuid, FRESH, isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { billFacts, firstBillFrom, groupsOf, isPrepaid, isSplit, linePays, unpaidFeeOf, UNPAID_FEE_WORDS, type FlowLine, type UnpaidFee } from './upgrade-flow.ts';
import { platformRoleOf } from './scope.ts';
import { payWords } from './plan-offers.ts';

type Result = { status: number; body: unknown };
type Reader = Pick<Sql, 'query'>;

const CHANGES_PER_HOUR = 20;

export const STEP_DOWN_WORDS = {
  legacy: 'Legacy changes are made by the school. Please talk to the front desk.',
  talk: 'We cannot do this here. Please talk to the front desk.',
  tooLate: 'It is too late to undo this here. Please talk to the front desk.',
  changed: 'The day or the price changed since you looked. Please check it again. Nothing was saved.',
  agree: 'Please say yes to the step down first.',
  asked: 'A step down is already asked for this student.',
  guardian: 'Only a parent or guardian, or an adult member, can step a membership down.',
  viewOnly: 'This is a read-only view.',
  closed: 'This step down is already closed.',
  manager: 'A manager sets the plan and the price of a step down.',
  standardPlan: 'Pick a standard membership for the step down.',
  price: 'Enter the price as dollars and cents.',
  note: 'Add a short note.',
  reason: 'The family asked to step down in the members app.',
};

export function isFamilyUpgradePath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'me' || parts[2] !== 'upgrade') return false;
  if (parts.length === 3) return method === 'GET';
  if (parts[3] !== 'step-down' || method !== 'POST') return false;
  return parts.length === 4 || (parts.length === 6 && parts[5] === 'withdraw');
}

export function isStaffStepDownPath(method: string, parts: string[]): boolean {
  const [version, head, list] = parts;
  // The first word is the one upgrade payments use. See UPGRADES_HEAD in upgrade-dues.ts.
  return method === 'POST' && parts.length === 5 && version === 'v1' && head === 'upgrades' && list === 'step-downs' && (parts[4] === 'finish' || parts[4] === 'cancel');
}

const notFound = () => new CrmError(404, 'not_found', 'Not found.');
const dayOf = (value: unknown): string | null => (value == null || value === '' ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const paysWords = (cadence: unknown) => payWords(String(cadence || '')).split(',')[0];
const PROGRAMS: Record<string, string> = { adp: 'Athlete Development Program', tigers: 'Tiger Leaders', legacy: 'Legacy' };

// ---------------------------------------------------------------------------
// Who is asking.
// ---------------------------------------------------------------------------

type Reach = { families: string[]; memberId: string | null; schools: string[] | null };

/** A parent reaches their households. An adult member reaches themselves. Nobody else reaches anything. */
async function reachOf(db: Reader, actor: Actor, today: string): Promise<Reach> {
  if (actor.viewAs) {
    if (actor.role === 'guardian' && actor.familyIds.length) return { families: actor.familyIds, memberId: null, schools: actor.viewAs.locationIds || null };
  } else if (actor.familyIds.length) {
    const families = (await db.query(
      `/* step-down-reach */ select distinct gf.family_id::text as id from guardians g join guardian_families gf on gf.guardian_id = g.id
        where (lower(g.email) = lower($1) or lower(g.secondary_email) = lower($1)) and gf.family_id = any($2::uuid[]) ${FRESH}`,
      [actor.email, actor.familyIds],
    )).rows.map(row => String(row.id));
    if (families.length) return { families, memberId: null, schools: null };
  }
  if (!actor.viewAs && actor.role === 'member' && actor.memberId && isUuid(actor.memberId)) {
    const birth = dayOf((await db.query(`/* step-down-reach */ select birth_date::text as birth_date from members where id = $1 ${FRESH}`, [actor.memberId])).rows[0]?.birth_date);
    // Without a birth date nobody can say this is not a child.
    if (birth && addYearsTo(birth, 18) <= today) return { families: [], memberId: actor.memberId, schools: null };
  }
  throw new CrmError(403, 'guardian_only', STEP_DOWN_WORDS.guardian);
}

function addYearsTo(iso: string, years: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y + years, m - 1, d)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// One student's upgraded membership, as the family sees it.
// ---------------------------------------------------------------------------

type Asked = { id: string; state: 'asked' | 'saved'; onDate: string; afterCents: number | null; undoUntil: string };
export type StepDownStudent = {
  memberId: string; name: string; membershipId: string; planName: string; programName: string; can: boolean; why: '' | 'legacy' | 'talk';
  onDate: string | null; nowCents: number | null; pays: string; afterCents: number | null; asked: Asked | null;
};
type Worked = StepDownStudent & { familyId: string; locationId: string; toPlanId: string | null };

async function studentsOf(db: Reader, reach: Reach, today: string, onlyMembership?: string): Promise<Worked[]> {
  const rows = (await db.query(
    `/* step-down-students */ select m.id::text as member_id, m.first_name, m.last_name, m.family_id::text as family_id, ms.id::text as membership_id, ms.location_id, ms.status::text as status,
            p.name as plan_name, c.plan_group,
            (select count(*)::int from membership_members x join members o on o.id = x.member_id
              where x.membership_id = ms.id and o.status::text not in ('cancelled', 'inactive')) as students
       from members m join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id
       join plans p on p.id = ms.plan_id join class_access_plans c on c.name_key = public.class_name_key(p.name)
      where (m.family_id = any($1::uuid[]) or m.id = $2::uuid) and m.status::text not in ('cancelled', 'inactive')
        and ms.status::text not in ('cancelled', 'superseded') and c.plan_group in ('adp', 'tigers', 'legacy')
        and ($3::uuid is null or ms.id = $3::uuid) ${FRESH}
      order by m.first_name, m.id, ms.id`,
    [reach.families, reach.memberId, onlyMembership || null],
  )).rows.filter(row => !reach.schools || reach.schools.includes(String(row.location_id)));
  const out: Worked[] = [];
  for (const row of rows) out.push(await workOut(db, row, today));
  return out;
}

async function workOut(db: Reader, row: Record<string, any>, today: string): Promise<Worked> {
  const membershipId = String(row.membership_id);
  const group = String(row.plan_group);
  const base: Worked = {
    memberId: String(row.member_id), name: String(row.first_name || '').trim() || `${row.first_name || ''} ${row.last_name || ''}`.trim(), membershipId,
    planName: String(row.plan_name || ''), programName: PROGRAMS[group] || '', can: false, why: 'talk', onDate: null, nowCents: null, pays: '', afterCents: null, asked: null,
    familyId: String(row.family_id), locationId: String(row.location_id), toPlanId: null,
  };
  const open = (await db.query(
    `/* step-down-open */ select id::text as id, state, on_date::text as on_date, to_cents from membership_step_downs where membership_id = $1 and state in ('asked', 'saved') ${FRESH} limit 1`, [membershipId])).rows[0];
  if (open) {
    const on = dayOf(open.on_date)!;
    base.asked = { id: String(open.id), state: open.state, onDate: on, afterCents: open.to_cents == null ? null : Number(open.to_cents), undoUntil: addDays(on, -1) };
  }
  const lines = (await db.query(
    `/* step-down-bill */ select s.id::text as id, s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.billing_cadence, s.schedule_status,
            coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due, s.plan_name
       from imported_billing_schedules s where s.membership_id = $1 and s.schedule_status in ('active', 'paused') ${FRESH} order by s.id`, [membershipId])).rows as FlowLine[];
  const facts = await billFacts(db, membershipId);
  const line = lines.length === 1 && lines[0].schedule_status === 'active' ? lines[0] : null;
  const cadence = line?.billing_cadence ? String(line.billing_cadence) : null;
  const onDate = line ? firstBillFrom(dayOf(line.due), cadence, facts.anchorDay, addDays(today, 1)) : null;
  if (line && onDate) {
    base.onDate = onDate;
    base.nowCents = linePays(line, onDate);
    base.pays = paysWords(cadence);
  }
  if (group === 'legacy') return { ...base, why: 'legacy' };
  // A step down that is already asked shows what was asked. It cannot be asked twice.
  if (base.asked) return { ...base, why: '' };
  if (!line || !onDate || isGoNinja(String(row.location_id)) || Number(row.students) !== 1 || String(row.status) !== 'active') return base;
  const waiting = (await db.query(`/* step-down-waiting */ select 1 from membership_transfers where membership_id = $1 and applied_at is null ${FRESH} limit 1`, [membershipId])).rowCount;
  const hold = (await db.query(
    `/* step-down-hold */ select 1 from holds where membership_id = $1 and status::text in ('requested', 'approved', 'active') and end_on >= $2::date ${FRESH} limit 1`, [membershipId, today])).rowCount;
  const once = (await db.query(
    `/* step-down-once */ select 1 from scheduled_payment_overrides where membership_id = $1 and undone_at is null and (due_on >= $2::date or new_due_on >= $2::date) ${FRESH} limit 1`, [membershipId, today])).rowCount;
  if (waiting || hold || once || isPrepaid(facts, onDate) || await isSplit(db, membershipId, today)) return base;

  // The price is known only when the last change made to this membership is its own upgrade, and the bill is
  // still exactly what that upgrade set. Then the price before it is the upgrade's own standard price. A price
  // staff changed since, a move back and up again, or a typed price: the school is asked, and no price is shown.
  const made = (await db.query(
    `/* step-down-changes */ select to_jsonb(t)->>'upgrade_id' as upgrade_id from membership_transfers t
      where t.membership_id = $1 and t.applied_at is not null ${FRESH} order by t.applied_at desc, t.created_at desc, t.id desc limit 2`, [membershipId])).rows;
  const ups = (await db.query(
    `/* step-down-upgrades */ select u.id::text as id, u.kind, u.agreed, u.standard_cents, u.new_cents, u.from_plan_id::text as from_plan_id from membership_upgrades u
      where u.membership_id = $1 and u.state = 'active' and u.kind in ('adp', 'tiger_leaders', 'tl_to_adp') ${FRESH}`, [membershipId])).rows;
  const upgradeOf = (at: number) => (made[at]?.upgrade_id ? ups.find(up => up.id === String(made[at].upgrade_id)) : undefined);
  const laterPrice = line.rate_2027_cents != null && !!dayOf(line.rate_effective_on) && dayOf(line.rate_effective_on)! > onDate;
  let afterCents: number | null = null;
  let toPlanId: string | null = null;
  const top = upgradeOf(0);
  // The upgrade fee is not paid: an owner decides what happens to it, so the school is asked and no price is shown.
  // Only while the upgrade step is on, as the stop on the staff side is: with it off a step down is as it was.
  const feeOpen = await featureOn(db as Sql, 'upgrade_flow') && !!(await unpaidFeeOf(db, membershipId));
  if (!feeOpen && top && top.agreed === false && !laterPrice && Number(top.new_cents) === base.nowCents && Number(line.amount_cents) === Number(top.new_cents)) {
    // A Tiger Leader who moved to ADP: the change before it must be the Tiger Leaders upgrade, and the two must fit.
    const under = top.kind === 'tl_to_adp' ? upgradeOf(1) : null;
    const first = top.kind !== 'tl_to_adp' ? top
      : under && under.kind === 'tiger_leaders' && under.agreed === false && Number(under.new_cents) === Number(top.standard_cents) ? under : null;
    const after = first?.standard_cents == null ? null : Number(first.standard_cents);
    if (first?.from_plan_id && after != null && Number.isInteger(after) && after > 0 && after < base.nowCents!) {
      const plan = (await db.query(`/* step-down-plan */ select id::text as id, name from plans where id = $1 and location_id = $2 and active = true ${FRESH}`, [first.from_plan_id, String(row.location_id)])).rows[0];
      const standard = plan && (await groupsOf(db, [String(plan.name)])).get(String(plan.name)) === 'standard';
      if (standard) { afterCents = after; toPlanId = String(plan.id); }
    }
  }
  return { ...base, can: true, why: '', afterCents, toPlanId };
}

const forFamily = (one: Worked): StepDownStudent => ({
  memberId: one.memberId, name: one.name, membershipId: one.membershipId, planName: one.planName, programName: one.programName, can: one.can, why: one.why,
  onDate: one.onDate, nowCents: one.nowCents, pays: one.pays, afterCents: one.asked ? one.asked.afterCents : one.afterCents, asked: one.asked,
});

// ---------------------------------------------------------------------------
// Family routes.
// ---------------------------------------------------------------------------

export async function handleFamilyUpgrade(input: {
  method: string; parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; /** Tests set the clock. */ now?: Date;
}): Promise<Result> {
  const { method, parts, pool } = input;
  const stepDownOn = await featureOn(pool, 'upgrade_step_down');
  const termsOn = await featureOn(pool, 'upgrade_public_terms');
  // A switch that is off: the route is not there.
  if (method === 'GET' ? !stepDownOn && !termsOn : !stepDownOn) throw notFound();
  const actor = input.actor;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const today = chicagoToday(input.now || new Date());
  const reach = await reachOf(pool, actor, today);

  if (method === 'GET') {
    let offer: { tigerLeaders: boolean } | null = null;
    if (termsOn) {
      // Tiger Leaders is not offered at DeForest.
      const schools = (await pool.query(
        `/* step-down-offer */ select distinct m.location_id from members m
          where (m.family_id = any($1::uuid[]) or m.id = $2::uuid) and m.status::text not in ('cancelled', 'inactive') ${FRESH}`,
        [reach.families, reach.memberId],
      )).rows.map(row => String(row.location_id)).filter(id => !isGoNinja(id));
      offer = { tigerLeaders: schools.some(id => id !== 'deforest') };
    }
    return { status: 200, body: { stepDown: stepDownOn ? { students: (await studentsOf(pool, reach, today)).map(forFamily) } : null, offer } };
  }

  // Also refused centrally, before any route runs.
  if (actor.viewAs) throw new CrmError(403, 'view_only', STEP_DOWN_WORDS.viewOnly);
  const by = `family: ${String(actor.email || '').trim().toLowerCase()}`;

  if (parts.length === 6) {
    const id = assertUuid(parts[4]);
    const row = (await pool.query(`/* step-down */ select membership_id::text as membership_id from membership_step_downs where id = $1 ${FRESH}`, [id])).rows[0];
    const mine = row ? (await studentsOf(pool, reach, today, String(row.membership_id)))[0] : null;
    if (!mine) throw notFound();
    await assertFamilyRate(pool, mine.familyId, 'hold', CHANGES_PER_HOUR);
    const stop = await withTx(pool, async client => {
      await client.query(`/* change-lock */ select 1 from memberships where id = $1 for update`, [mine.membershipId]);
      const ask = (await client.query(`/* step-down */ select * from membership_step_downs where id = $1 for update`, [id])).rows[0];
      if (!ask || !['asked', 'saved'].includes(String(ask.state))) return new CrmError(409, 'too_late', STEP_DOWN_WORDS.tooLate);
      if (today >= dayOf(ask.on_date)!) return new CrmError(409, 'too_late', STEP_DOWN_WORDS.tooLate);
      if (ask.transfer_id) {
        const gone = await client.query(`/* step-down */ delete from membership_transfers where id = $1 and membership_id = $2 and applied_at is null returning id`, [ask.transfer_id, mine.membershipId]);
        // The change was already made, or staff changed it. It is not the family's to undo any more.
        if (!gone.rowCount) return new CrmError(409, 'too_late', STEP_DOWN_WORDS.tooLate);
        await client.query(
          `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'membership_change_cancelled', 'membership', $2, $3, $4::jsonb)`,
          [by, mine.membershipId, mine.locationId, JSON.stringify({ transferId: String(ask.transfer_id), effectiveOn: dayOf(ask.on_date), amountCents: ask.to_cents, stepDownId: id, reason: 'The family took the step down back.', charged: false })]);
      }
      await client.query(`/* step-down */ update membership_step_downs set state = 'withdrawn', finished_by = $2, finished_at = now() where id = $1`, [id, by]);
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'membership_step_down_withdrawn', 'membership', $2, $3, $4::jsonb)`,
        [by, mine.membershipId, mine.locationId, JSON.stringify({ stepDownId: id, onDate: dayOf(ask.on_date), charged: false })]);
      return null;
    });
    if (stop) throw stop;
    return { status: 200, body: { withdrawn: true, charged: false } };
  }

  const membershipId = assertUuid(String(input.body.membershipId || ''));
  const seen = (await studentsOf(pool, reach, today, membershipId))[0];
  if (!seen) throw notFound();
  if (input.body.agree !== true) throw new CrmError(400, 'agree_required', STEP_DOWN_WORDS.agree);
  await assertFamilyRate(pool, seen.familyId, 'hold', CHANGES_PER_HOUR);
  const expectedAfter = input.body.expectedAfterCents == null || input.body.expectedAfterCents === '' ? null : Number(input.body.expectedAfterCents);
  const out = await withTx(pool, async client => {
    await client.query(`/* change-lock */ select 1 from memberships where id = $1 for update`, [membershipId]);
    const now = (await studentsOf(client, reach, today, membershipId))[0];
    if (!now) return notFound();
    if (now.asked) return new CrmError(409, 'already_asked', STEP_DOWN_WORDS.asked);
    if (!now.can || !now.onDate) return new CrmError(409, 'not_here', now.why === 'legacy' ? STEP_DOWN_WORDS.legacy : STEP_DOWN_WORDS.talk);
    if (String(input.body.expectedOn || '') !== now.onDate || expectedAfter !== now.afterCents) return new CrmError(409, 'changed', STEP_DOWN_WORDS.changed);
    let transferId: string | null = null;
    if (now.afterCents != null && now.toPlanId) {
      transferId = await saveFamilyStepDown(client, { membershipId, toPlanId: now.toPlanId, effectiveOn: now.onDate, amountCents: now.afterCents, by, reason: STEP_DOWN_WORDS.reason });
    }
    const id = String((await client.query(
      `/* step-down */ insert into membership_step_downs (membership_id, member_id, location_id, asked_by, on_date, from_plan_name, from_cents, to_plan_id, to_cents, state, transfer_id)
       values ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11) returning id::text as id`,
      [membershipId, now.memberId, now.locationId, by, now.onDate, now.planName, now.nowCents, transferId ? now.toPlanId : null, transferId ? now.afterCents : null, transferId ? 'saved' : 'asked', transferId],
    )).rows[0].id);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'membership_step_down_asked', 'membership', $2, $3, $4::jsonb)`,
      [by, membershipId, now.locationId, JSON.stringify({
        stepDownId: id, memberId: now.memberId, onDate: now.onDate, fromPlanName: now.planName, fromCents: now.nowCents, toPlanId: transferId ? now.toPlanId : null,
        toCents: transferId ? now.afterCents : null, state: transferId ? 'saved' : 'asked', transferId, charged: false,
      })]);
    return null;
  });
  if (out) throw out;
  return { status: 200, body: { saved: true, student: forFamily((await studentsOf(pool, reach, today, membershipId))[0]), charged: false } };
}

// ---------------------------------------------------------------------------
// Staff.
// ---------------------------------------------------------------------------

export type StepDownAsk = {
  id: string; membershipId: string; memberId: string; memberName: string; locationId: string; planName: string; onDate: string; late: boolean; askedAt: string | null; nowCents: number | null; pays: string;
  /** This login may set the plan and the price. The front desk only sees the ask. With a fee that is not paid, only an owner. */
  canFinish: boolean;
  /** The upgrade fee that is not paid, with the sentence for the card. Null: there is none. */
  unpaidFee: (UnpaidFee & { message: string; tick: string }) | null;
};

/** Step downs a family asked for that still need a plan and a price from a manager. */
export async function openStepDownAsks(db: Reader, actor: Actor, schools: string[], today: string): Promise<StepDownAsk[]> {
  if (!schools.length) return [];
  const flowOn = await featureOn(db as Sql, 'upgrade_flow');
  const rows = (await db.query(
    `/* step-down-asks */ select d.id::text as id, d.membership_id::text as membership_id, d.member_id::text as member_id, d.location_id, d.on_date::text as on_date, d.asked_at,
            btrim(concat_ws(' ', m.first_name, m.last_name)) as member_name, p.name as plan_name, l.amount_cents, l.discount_bps, l.rate_2027_cents, l.rate_effective_on::text as rate_effective_on, l.billing_cadence
       from membership_step_downs d join memberships ms on ms.id = d.membership_id left join plans p on p.id = ms.plan_id left join members m on m.id = d.member_id
       left join lateral (select s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on, s.billing_cadence from imported_billing_schedules s
                           where s.membership_id = ms.id and s.schedule_status = 'active' order by s.id limit 1) l on true
      where d.state = 'asked' and d.location_id = any($1::text[]) ${FRESH} order by d.on_date, d.asked_at limit 200`,
    [schools],
  )).rows;
  const owner = platformRoleOf(actor) === 'owner';
  const out: StepDownAsk[] = [];
  for (const row of rows.filter(one => canSeeLocation(actor, String(one.location_id)) && moneyReaches(actor, String(one.location_id)))) {
    // Only read while the upgrade step is on, as the stop itself is.
    const unpaid: UnpaidFee | null = flowOn ? await unpaidFeeOf(db, String(row.membership_id)) : null;
    out.push({
      id: String(row.id), membershipId: String(row.membership_id), memberId: String(row.member_id), memberName: String(row.member_name || ''), locationId: String(row.location_id),
      planName: String(row.plan_name || ''), onDate: dayOf(row.on_date)!, late: dayOf(row.on_date)! <= today,
      askedAt: row.asked_at instanceof Date ? row.asked_at.toISOString() : row.asked_at ? String(row.asked_at) : null,
      nowCents: row.amount_cents == null ? null : linePays(row as any, today), pays: row.billing_cadence ? paysWords(row.billing_cadence) : '',
      canFinish: maySetPrice(actor, String(row.location_id)) && (!unpaid || owner),
      unpaidFee: unpaid ? { ...unpaid, message: `${UNPAID_FEE_WORDS.what(unpaid)} ${owner ? UNPAID_FEE_WORDS.ownerPicks : UNPAID_FEE_WORDS.askOwnerFinish}`, tick: UNPAID_FEE_WORDS.tick } : null,
    });
  }
  return out;
}

export async function handleStaffStepDown(input: {
  parts: string[]; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: MembershipLifecycleEnv; now?: Date;
}): Promise<Result> {
  const { parts, pool, body } = input;
  if (!(await featureOn(pool, 'upgrade_step_down'))) throw notFound();
  const actor = input.actor;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const today = chicagoToday(input.now || new Date());
  const id = assertUuid(parts[3]);
  const ask = (await pool.query(`/* step-down */ select * from membership_step_downs where id = $1 ${FRESH}`, [id])).rows[0];
  if (!ask || !canSeeLocation(actor, String(ask.location_id)) || !moneyReaches(actor, String(ask.location_id))) throw notFound();
  if (!maySetPrice(actor, String(ask.location_id))) throw new CrmError(403, 'forbidden', STEP_DOWN_WORDS.manager);
  const by = String(actor.email || '').trim().toLowerCase() || null;
  const membershipId = String(ask.membership_id);

  if (parts[4] === 'cancel') {
    const note = String(body.note ?? '').trim().slice(0, 300);
    if (!note) throw new CrmError(400, 'note_required', STEP_DOWN_WORDS.note);
    const stop = await withTx(pool, async client => {
      await client.query(`/* change-lock */ select 1 from memberships where id = $1 for update`, [membershipId]);
      const now = (await client.query(`/* step-down */ select state, transfer_id, on_date::text as on_date, to_cents from membership_step_downs where id = $1 for update`, [id])).rows[0];
      if (!now || !['asked', 'saved'].includes(String(now.state))) return new CrmError(409, 'already_closed', STEP_DOWN_WORDS.closed);
      if (now.transfer_id) {
        const gone = await client.query(`/* step-down */ delete from membership_transfers where id = $1 and membership_id = $2 and applied_at is null returning id`, [now.transfer_id, membershipId]);
        if (!gone.rowCount) return new CrmError(409, 'already_closed', STEP_DOWN_WORDS.closed);
        await client.query(
          `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'membership_change_cancelled', 'membership', $2, $3, $4::jsonb)`,
          [by, membershipId, String(ask.location_id), JSON.stringify({ transferId: String(now.transfer_id), effectiveOn: dayOf(now.on_date), amountCents: now.to_cents, stepDownId: id, reason: note, charged: false })]);
      }
      await client.query(`/* step-down */ update membership_step_downs set state = 'cancelled', finished_by = $2, finished_at = now() where id = $1`, [id, by]);
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'membership_step_down_cancelled', 'membership', $2, $3, $4::jsonb)`,
        [by, membershipId, String(ask.location_id), JSON.stringify({ stepDownId: id, note, charged: false })]);
      return null;
    });
    if (stop) throw stop;
    return { status: 200, body: { cancelled: true, charged: false } };
  }

  // finish: a manager picks the standard plan and types the price. The change is saved the way any change is.
  if (ask.state !== 'asked') throw new CrmError(409, 'already_closed', STEP_DOWN_WORDS.closed);
  const toPlanId = assertUuid(String(body.toPlanId || ''));
  const amountCents = Number(body.amountCents);
  if (body.amountCents == null || body.amountCents === '' || !Number.isInteger(amountCents) || amountCents <= 0) throw new CrmError(400, 'bad_amount', STEP_DOWN_WORDS.price);
  const plan = (await pool.query(`/* step-down */ select name from plans where id = $1 and location_id = $2 and active = true ${FRESH}`, [toPlanId, String(ask.location_id)])).rows[0];
  if (!plan || (await groupsOf(pool, [String(plan.name)])).get(String(plan.name)) !== 'standard') throw new CrmError(409, 'bad_plan', STEP_DOWN_WORDS.standardPlan);
  const line = (await pool.query(
    `/* step-down */ select coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on)::text as due, s.billing_cadence from imported_billing_schedules s
      where s.membership_id = $1 and s.schedule_status = 'active' ${FRESH} order by s.id limit 1`, [membershipId])).rows[0];
  const facts = await billFacts(pool, membershipId);
  const next = line ? firstBillFrom(dayOf(line.due), line.billing_cadence, facts.anchorDay, addDays(today, 1)) : null;
  const asked = dayOf(ask.on_date)!;
  const effectiveOn = [asked, next || addDays(today, 1)].sort()[1];
  // A fee that is not paid stops here for anybody but an owner, and for an owner until the answer is sent with it.
  const saved = await transferMembership(pool, input.env, { actor, membershipId, toPlanId, amountCents, effectiveOn, reason: STEP_DOWN_WORDS.reason, unpaidFee: body.unpaidFee } as Parameters<typeof transferMembership>[2]);
  const made = (saved.body as Record<string, any>)?.transfer;
  if (saved.status !== 200 || !made?.transferId) return saved;
  await withTx(pool, async client => {
    // A step down keeps the family's rhythm, whatever the two plans say.
    await client.query(`/* step-down */ update membership_transfers set keep_rhythm = true where id = $1 and applied_at is null`, [made.transferId]);
    await client.query(
      `/* step-down */ update membership_step_downs set state = 'saved', transfer_id = $2, to_plan_id = $3, to_cents = $4, on_date = $5::date, finished_by = $6, finished_at = now() where id = $1 and state = 'asked'`,
      [id, made.transferId, toPlanId, amountCents, effectiveOn, by]);
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'membership_step_down_finished', 'membership', $2, $3, $4::jsonb)`,
      [by, membershipId, String(ask.location_id), JSON.stringify({ stepDownId: id, transferId: String(made.transferId), toPlanId, toCents: amountCents, onDate: effectiveOn, charged: false })]);
  });
  return { status: 200, body: { saved: true, stepDownId: id, onDate: effectiveOn, amountCents, transfer: made, charged: false } };
}

