/**
 * Members as one table: everything the desk asks about a student, for a whole school at once.
 *
 *   GET /v1/desk/members-list?school=&view=          students who train, try, or are on hold
 *   GET /v1/desk/members-list?school=&view=canceled  the ones who left
 *   GET /v1/desk/members-list?school=&cards=1        only whose card needs a new one, and everybody's next payment, for a login that sees payments
 *
 * "Active" is who trains today, by the rule Today's headcount uses (students-now.ts): `training` says it for
 * each LVLUP student. A student whose file says active and who is on no membership that trains today is
 * listed as "Not training now" instead, so the two pages show one number and the difference has names.
 *
 * One query reads the table, however many students there are. Visits are counted the way the profile
 * counts them: once a day for each person, from every place a visit can be written. The price is what
 * the next bill costs after the discount, so a student who trains for free shows $0.00. The next payment is
 * the one the student's own page shows: none while on hold or on trial, and none after the last day. A bill at a
 * second school is only there for a login that has that school too, and it is never added to the price. A login that
 * may not see payments gets no money field at all. Read only: nothing charges, sends, or saves.
 */
import { ATTENDANCE_VISITS } from './attendance-days.ts';
import { assertStaff, canSeeLocation, forMoney, moneyPart, moneyReaches, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { cadenceOf, dueDateOf, scheduledCents } from './billing-plan.ts';
import { cardProblems } from './card-problems.ts';
import { LVLUP_SQL, PLAN_NAMES_SQL } from './class-access.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { familyHoldsNowSql } from './family-hold-now.ts';
import { canSeeStatements } from './family-scope.ts';
import { rankFactsSql, rankOf } from './member-portal-rank.ts';
import { STATUS_TODAY } from './members-pipeline.ts';
import { joinedSql } from './owner-numbers.ts';
import { daysBetween, NOT_SEEN_DAYS } from './profile-alerts.ts';
import type { SqlPool } from './query.ts';
import { studentTrainsNowSql } from './students-now.ts';
import { platformRoleOf } from './scope.ts';
import { ageYears } from './testing-sheet.ts';
import { nextPaymentDays } from './tuition-credit-routes.ts';

export function isMembersListPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'desk' && parts[2] === 'members-list' && parts.length === 3;
}

const text = (value: unknown) => String(value ?? '').trim();
/** A login sees its own schools. Another school is not there for it. */
function schoolsOf(actor: Actor, asked: string): string[] {
  const mine = LOCATION_IDS.filter(id => canSeeLocation(actor, id));
  if (!asked || asked === 'all') return mine;
  const one = mine.filter(id => id === asked);
  if (!one.length) throw new CrmError(404, 'not_found', 'Not found.');
  return one;
}

const SYSTEMS = ['mini_tigers', 'tigers', 'taekwondo'];
export const FITBOXING = 'Fitboxing';
const GONE = ['cancelled', 'inactive'];
const HERE = ['active', 'trial', 'hold'];

/** What one bill costs on the day it is next due. */
type Bill = { cents: number; bps: number; r27: number | null; from: string | null; crm: string | null; gymdesk: string | null; cadence: string; school: string };

/**
 * $4 is every school of this login, also when it asks for one of them. Where two parents pay, each
 * card is one parent's own. The one that expires first is shown.
 */
const MONEY_COLUMNS = `,
         (select json_agg(json_build_object('cents', s.amount_cents, 'bps', coalesce(s.discount_bps, 0), 'r27', s.rate_2027_cents, 'from', s.rate_effective_on::text,
                                            'crm', s.crm_next_bill_on::text, 'gymdesk', s.gymdesk_next_bill_on::text, 'cadence', s.billing_cadence, 'school', s.location_id) order by coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on), s.id)
            from imported_billing_schedules s
           where s.schedule_status = 'active' and s.location_id = any($4::text[]) and s.membership_id in (
                 select ms.id from membership_members mm join memberships ms on ms.id = mm.membership_id where mm.member_id = w.id and ms.status::text not in ('cancelled', 'superseded'))) as bills,
         (select json_build_object('type', pp.method_type, 'month', pp.exp_month, 'year', pp.exp_year)
            from (select id as profile_id, is_default, false as own from payment_profiles where family_id = w.family_id
                  union all select profile_id, is_default, false from payment_profile_links where family_id = w.family_id
                  union all select payment_profile_id, is_default, true from payer_payment_methods where family_id = w.family_id) f
            join payment_profiles pp on pp.id = f.profile_id and pp.link_status = 'confirmed'
           order by f.own desc, f.is_default desc, case when f.own then coalesce(pp.exp_year, 9999) * 100 + coalesce(pp.exp_month, 0) end, pp.created_at desc limit 1) as card`;

/**
 * SQL: the group of a plan name, as class limits sort it (class_access_plans). A name nobody has sorted
 * yet gets the guess that list was started with: "Fitboxing" in the name is Fitboxing.
 */
const groupSql = (name: string) => `coalesce((select c.plan_group from class_access_plans c where c.name_key = public.class_name_key(${name})),
           case when public.class_name_key(${name}) ~ '\\mfit[ -]?box' then 'fitboxing' end)`;

/**
 * Fitboxing has no belts, and the program on a student comes from the belt, so it is empty for them.
 * The membership says it instead: a student whose memberships are all Fitboxing is "Fitboxing". An add-on
 * and a fee say nothing about the program. A name of another group, or one nobody has sorted, is another
 * program, so a student with Taekwondo and Fitboxing stays a Taekwondo student. Which plan names are
 * whose is decided as class limits decide it (PLAN_NAMES_SQL), so a parent who does Fitboxing on the same
 * membership as a child in Taekwondo is told apart from the child. Only the students who have a
 * Fitboxing line at all are looked at this closely. LVLUP only.
 */
const fitboxingSql = (left: boolean) => `fitlines as (
    select s.membership_id, s.gymdesk_member_id, s.location_id from imported_billing_schedules s
     where s.location_id in ${LVLUP_SQL} and ${groupSql('s.plan_name')} = 'fitboxing'
  ), fitms as (
    select ms.id from memberships ms
     where ms.location_id in ${LVLUP_SQL} and ms.id in (select x.membership_id from membership_members x where x.member_id in (select id from who))
       and (exists (select 1 from plans p where p.id = ms.plan_id and ${groupSql('p.name')} = 'fitboxing')
         or ms.id in (select membership_id from fitlines where membership_id is not null)
         or (ms.gymdesk_member_id, ms.location_id) in (select gymdesk_member_id, location_id from fitlines where membership_id is null))
  ), fit as (
    select mm.member_id, bool_or(g.plan_group = 'fitboxing') as fitboxing, bool_or(coalesce(g.plan_group, '') not in ('fitboxing', 'competition', 'fee')) as other
      from membership_members mm
      join memberships ms on ms.id = mm.membership_id
      cross join lateral ${PLAN_NAMES_SQL} has
      cross join lateral unnest(has.names) as n(name)
      cross join lateral (select ${groupSql('n.name')} as plan_group) g
     where mm.member_id in (select x.member_id from membership_members x where x.membership_id in (select id from fitms) and x.member_id in (select id from who))
       and ms.location_id in ${LVLUP_SQL}
       and ${left ? `ms.status::text <> 'superseded'` : `ms.status::text in ('trial', 'active', 'past_due', 'hold', 'pending_cancel')`}
     group by 1
  )`;

const listSql = (money: boolean, left = false) => `
  with who as materialized (
    select m.id, m.family_id, m.location_id, m.first_name, m.last_name, m.birth_date, m.program_label, m.started_on, m.canceled_on, (m.created_at at time zone 'America/Chicago')::date::text as created_on,
           ${STATUS_TODAY} as state, coalesce(away.back_on, m.hold_resume_on::text) as back_on, ${rankFactsSql('m')} as rank_facts
      from members m left join ${familyHoldsNowSql('$2::date')} away on away.member_id = m.id
     where m.location_id = any($1::text[]) and ${STATUS_TODAY} = any($3::text[])
  ), days as (
    select distinct v.member_id, v.on_day from ${ATTENDANCE_VISITS} v where v.member_id in (select id from who)
  ), belts as (
    select e.member_id, max(e.awarded_on) as on_day from member_rank_events e where e.member_id in (select id from who) group by 1
  ), came as (
    select d.member_id, max(d.on_day)::text as last_on, count(*) filter (where d.on_day > $2::date - 30)::int as last_30, count(*) filter (where d.on_day > b.on_day)::int as since_belt
      from days d left join belts b on b.member_id = d.member_id group by 1
  ), ${fitboxingSql(left)}
  select w.id::text as id, w.location_id, w.first_name, w.last_name, w.birth_date::text as birth_date, w.program_label, w.state, w.back_on, w.canceled_on::text as canceled_on, w.rank_facts,
         c.last_on, coalesce(c.last_30, 0) as last_30, case when b.on_day is not null then coalesce(c.since_belt, 0) end as since_belt,
         p.plan, p.cancels_on, coalesce(w.started_on::text, p.first_on) as since, w.created_on,
         exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id
                  where mm.member_id = w.id and ms.started_on between date_trunc('month', $2::date)::date and $2::date and ${joinedSql('ms', 'mm')}) as joined,
         coalesce(f.fitboxing and not f.other, false) as fitboxing_only,
         ${studentTrainsNowSql('w.id', '$2::date')} as trains,
         g.parent, g.phone, g.email${money ? MONEY_COLUMNS : ''}
    from who w
    left join came c on c.member_id = w.id
    left join fit f on f.member_id = w.id
    left join belts b on b.member_id = w.id
    left join lateral (
      select (array_agg(pl.name order by case when ms.status::text in ('active', 'past_due') then 0 else 1 end, ms.location_id is distinct from w.location_id, ms.started_on desc nulls last))[1] as plan,
             min(ms.started_on)::text as first_on,
             case when bool_and(sc.id is not null) filter (where ms.status::text in ('trial', 'active', 'hold', 'past_due', 'pending_cancel')) then max(sc.effective_on)::text end as cancels_on
        from membership_members mm join memberships ms on ms.id = mm.membership_id left join plans pl on pl.id = ms.plan_id
        left join scheduled_cancellations sc on sc.membership_id = ms.id and sc.status = 'scheduled'
       where mm.member_id = w.id
    ) p on true
    left join lateral (
      select btrim(concat_ws(' ', gu.first_name, gu.last_name)) as parent, gu.phone, gu.email
        from guardian_families gf join guardians gu on gu.id = gf.guardian_id where gf.family_id = w.family_id
       order by case gf.role when 'payer' then 0 else 1 end, gu.created_at limit 1
    ) g on true
   order by w.first_name, w.last_name, w.id`;

/** How often a year each kind of bill comes, to tell the tuition from a yearly fee. */
const A_YEAR: Record<string, number> = { weekly: 52, every_2_weeks: 26, every_4_weeks: 13, monthly: 12, every_6_months: 2, yearly: 1 };

/**
 * What one student pays: each active schedule at the price of its own next bill. Bills at one school that come
 * equally often are one price. The ones that come at another pace, like a yearly fee, and the ones of a second
 * school are told apart in `alsoPays`. A school is named only where it is not the student's own.
 */
function priceOf(bills: Bill[], today: string, home: string) {
  const paces = new Map<string, { cents: number; aYear: number; cadence: string; school: string }>();
  for (const bill of bills) {
    const due = dueDateOf({ crm_next_bill_on: bill.crm, gymdesk_next_bill_on: bill.gymdesk }) || today;
    const cadence = cadenceOf(bill.cadence) || text(bill.cadence);
    const key = bill.school + ' ' + cadence;
    const pace = paces.get(key) || { cents: 0, aYear: 0, cadence, school: bill.school };
    pace.cents += scheduledCents({ amountCents: Number(bill.cents), discountBps: Number(bill.bps || 0), rate2027Cents: bill.r27 == null ? null : Number(bill.r27), rateEffectiveOn: bill.from }, due).amountCents;
    // Before the discount: a student who trains for free still has a tuition, and it is $0.
    pace.aYear += Number(bill.cents) * (A_YEAR[cadence] || 12);
    paces.set(key, pace);
  }
  const [main, ...rest] = [...paces.values()].sort((a, b) => Number(b.school === home) - Number(a.school === home) || b.aYear - a.aYear);
  if (!main) return { priceCents: null, cadence: '', alsoPays: [] };
  return {
    priceCents: main.cents, cadence: main.cadence, ...(main.school === home ? {} : { priceSchool: main.school }),
    alsoPays: rest.filter(pace => pace.cents > 0).map(pace => ({ cents: pace.cents, cadence: pace.cadence, ...(pace.school === home ? {} : { school: pace.school }) })),
  };
}

export async function membersList(pool: SqlPool, actor: Actor | null, search: URLSearchParams, env: RecurringBillingEnv, now = new Date()): Promise<{ status: number; body: unknown }> {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const schools = schoolsOf(actor, text(search.get('school')));
  // Payments can be on at fewer schools than the students are (owner-rules).
  const moneySchools = canSeeStatements(actor) ? moneyPart(actor, schools)! : [];
  const money = moneySchools.length > 0;
  const today = chicagoToday(now);
  if (search.get('cards') === '1') {
    if (!money) return { status: 200, body: { charges: false } };
    const [problems, next] = await Promise.all([
      cardProblems(pool, env, moneySchools, now),
      // The cards are still worth knowing when the plan cannot be made. The page then says the day did not load.
      nextPaymentDays(pool, forMoney(actor), moneySchools, today).catch(err => { console.error('members_list: next payments', err instanceof Error ? err.message : 'unknown'); return null; }),
    ]);
    const rows = problems.size ? (await pool.query(`select id::text as id, family_id::text as family_id from members where family_id = any($1::uuid[]) and location_id = any($2::text[])`, [[...problems.keys()], moneySchools])).rows : [];
    return { status: 200, body: { cardProblems: Object.fromEntries(rows.map(row => [String(row.id), problems.get(String(row.family_id))])), ...(next ? { nextPayments: Object.fromEntries(next) } : {}), charges: false } };
  }
  const left = search.get('view') === 'canceled';
  const rows = (await pool.query(listSql(money, left), [schools, today, left ? GONE : HERE, ...(money ? [moneyPart(actor, schoolsOf(actor, ''))] : [])])).rows as Record<string, any>[];
  const canceled = left ? rows.length
    : Number((await pool.query(`select count(*)::int as n from members where location_id = any($1::text[]) and status::text = any($2::text[])`, [schools, GONE])).rows[0].n);
  const month = today.slice(5, 7);
  return {
    status: 200,
    body: {
      today, view: left ? 'canceled' : '', canceled, seesMoney: money,
      /** The list as a file has every family's phone and email in it, so it is the owners' to take away. */
      canDownload: platformRoleOf(actor) === 'owner',
      members: rows.map(row => {
        const ninja = text(row.location_id).startsWith('goninja');
        const rank = rankOf(row.rank_facts || {});
        const age = ageYears(text(row.birth_date) || null, today);
        // Go Ninja goes by session, so a gap there says nothing.
        const trains = row.state === 'active' && !ninja;
        const away = trains && row.last_on ? daysBetween(text(row.last_on), today) : 0;
        return {
          id: text(row.id), school: text(row.location_id), firstName: text(row.first_name), lastName: text(row.last_name),
          age, belt: rank.beltRank || rank.legacyLevel || '', /** From the first belt of the youngest to the last of the oldest. */ beltOrder: rank.catalog ? SYSTEMS.indexOf(rank.catalog.system) * 100 + rank.catalog.index : null,
          /** Fitboxing has no belt to take the program from, so the membership says it. */
          program: row.fitboxing_only === true ? FITBOXING : text(row.program_label), ...(row.fitboxing_only === true ? { fitboxingOnly: true } : {}), plan: text(row.plan),
          status: text(row.state),
          /** Who Today counts as active: on a membership that trains today (students-now.ts). Go Ninja is by the session, so there the file says it. */
          ...(!left && !ninja && row.state !== 'hold' ? { training: row.trains === true } : {}),
          backOn: row.state === 'hold' ? text(row.back_on) : '', leavingOn: left || row.state === 'trial' ? '' : text(row.cancels_on), canceledOn: text(row.canceled_on),
          parent: text(row.parent), phone: text(row.phone), email: text(row.email),
          since: text(row.since), isNew: row.joined === true && !left, birthdayOn: !left && text(row.birth_date).slice(5, 7) === month ? text(row.birth_date).slice(5) : '',
          lastClassOn: text(row.last_on), awayDays: away >= NOT_SEEN_DAYS ? away : 0, noClass: trains && !row.last_on && daysBetween(text(row.since || row.created_on), today) >= NOT_SEEN_DAYS, classes30: Number(row.last_30), sinceBelt: row.since_belt == null ? null : Number(row.since_belt),
          ...(money && moneyReaches(actor, text(row.location_id)) ? { ...priceOf(row.bills || [], today, text(row.location_id)), cardType: text(row.card?.type), cardExpires: row.card?.year && row.card?.month ? `${row.card.year}-${String(row.card.month).padStart(2, '0')}` : '' } : {}),
        };
      }),
      charges: false,
    },
  };
}
