/**
 * Who is in which membership category, for the Memberships page, and moving somebody by hand.
 *
 *   GET  /v1/enroll/memberships?locationId=        the `placement` part of the answer
 *   POST /v1/settings/:locationId/placements       { members: [{ memberId, category, was? }], whole?, suggested? }
 *                                                  { name, category, was? }   everybody with that plan name
 *
 * `was` is the category the page showed, null for nobody placed them. When it is not true any more, a
 * single student answers 409. With `whole` (a whole row, or taking one back) that student is left as
 * they are and counted in `kept`, and one who is gone is counted in `gone`.
 *
 * A category is a label. Reading works out what people pay from their billing lines, and changes
 * none of them. Writing touches member_categories, membership_name_categories, and the audit log,
 * and nothing that bills reads those. The rules for the names are in membership-category.ts.
 */
import { canSeeLocation, canSeeMoney, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { gymdeskTuitionSql } from './billing-gymdesk-check.ts';
import { cadenceOf, dueDateOf, scheduledCents } from './billing-plan.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { isGoNinja } from './go-ninja.ts';
import {
  CATEGORIES, CATEGORY_NAMES, cleanName, guessCategory, highest, isAddOn, isCategory, isNameless, nameKey, ownCategory, personCategory, suggestFromPayments,
  type PaidTuition,
} from './membership-category.ts';
import { joinName } from './names.ts';
import { importedCoversSql, TUITION_KINDS } from './payments-ledger.ts';
import { groupName, payWords } from './plan-offers.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { assertSettingsAccess } from './staff-access.ts';

/** The same people the page always counted: a trial is not a member yet. */
const LIVE = `('active', 'past_due', 'hold', 'pending_cancel')`;

export type SalePlan = { id: string; name: string; interval: string; priceCents: number; offered: boolean; active: boolean };

type Pay = { cents: number; interval: string };
type Line = {
  membershipId: string; locationId: string; name: string; category: string | null;
  /** Null: no billing line, so nothing is billed here. */
  pay: Pay | null;
  plan: { id: string; pay: Pay } | null;
  onHold: boolean; paidThroughOn: string | null; sharedWith: string[];
};
type Placed = {
  id: string; name: string; sortBy: string; gymdeskIds: string[]; category: string | null; byHand: boolean;
  /** What makes the category, base and add-ons together. */
  main: Line[];
  /** Fitboxing next to a membership, a team fee, or a name nobody knows. */
  extra: Line[];
  hasFitboxing: boolean;
  pays: Pay[];
  /** The plan row they are on, when it is the only thing they pay for. */
  planId: string;
};

export type PersonView = {
  id: string; name: string; byHand?: true; notes: string[];
  suggestion?: { category: string; name: string; on: string; from: string; sure: boolean };
};
type PriceView = { pays: Array<Pay & { words: string }>; names: string[]; members: number; people: PersonView[]; planId?: string };
export type CardView = {
  key: string; name: string; members: number;
  sale: Array<{ planId: string; members: number; people?: PersonView[] }>;
  other?: PriceView[];
  /** A login that does not see money gets the names without who pays what. */
  people?: PersonView[];
};
export type Placement = {
  /** False at Go Ninja: it is sold by the session, so there is nothing to sort. */
  sorts: boolean;
  members: number;
  choices: Array<{ key: string; name: string }>;
  cards: CardView[];
  notPlaced: Array<{ key: string; name: string; members: number; people: PersonView[] }>;
  byName: Array<{ name: string; category: string; categoryName: string }>;
};

const money = (cents: number) => '$' + (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const longDate = (day: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
const rhythm = (interval: string) => payWords(interval) || 'with no rhythm set';
const sayPay = (pay: Pay) => `${money(pay.cents)} ${rhythm(pay.interval)}`;
const samePay = (a: Pay, b: Pay) => a.cents === b.cents && a.interval === b.interval;

/** What a plan for sale is a kind of. At Go Ninja every name is its own. */
function saleCategory(locationId: string, name: string): string {
  const group = groupName(cleanName(name));
  if (isGoNinja(locationId)) return ownCategory(group);
  return guessCategory(group) || (isNameless(group) ? 'standard' : ownCategory(group));
}

const nameOfCategory = (category: string, sold: Map<string, string[]>) => {
  const groups = sold.get(category) || [];
  return groups.length === 1 ? groups[0] : isCategory(category) ? CATEGORY_NAMES[category] : groups[0] || category.slice(4).replace(/^./, c => c.toUpperCase());
};

/** Category to the names it is sold under at this school, in the order of the list. */
function soldAt(locationId: string, plans: SalePlan[]): Map<string, string[]> {
  const sold = new Map<string, string[]>();
  for (const plan of plans) {
    if (!plan.offered || !plan.active) continue;
    const key = saleCategory(locationId, plan.name);
    const group = groupName(cleanName(plan.name));
    const names = sold.get(key) || [];
    if (!names.some(name => name.toLowerCase() === group.toLowerCase())) sold.set(key, [...names, group]);
  }
  return sold;
}

/** Everybody with a live membership at this school, with all they are on at any school of the brand. */
async function loadPeople(db: Sql, locationId: string, sold: Map<string, string[]>, today: string): Promise<Placed[]> {
  const goNinja = isGoNinja(locationId);
  const brand = LOCATION_IDS.filter(id => isGoNinja(id) === goNinja);
  const rows = (await db.query(
    `/* membership-categories */
     with here as (
       select distinct mm.member_id
         from memberships ms join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id
        where ms.location_id = $1 and ms.status::text in ${LIVE} and m.status::text not in ('cancelled', 'inactive'))
     select m.id::text as member_id, m.first_name, m.last_name, m.status::text as member_status, c.category as chosen, c.location_id as chosen_at,
            ms.id::text as membership_id, ms.location_id, ms.status::text as membership_status, ms.gymdesk_member_id, ms.paid_through_on::text as paid_through_on,
            p.id::text as plan_id, p.name as plan_row_name, p.offered, p.amount_cents as plan_cents, p.interval::text as plan_interval,
            (select json_agg(json_build_object('from', f.name, 'fromSold', f.offered, 'to', n.name))
               from membership_transfers t join membership_members tm on tm.membership_id = t.membership_id
               join plans n on n.id = t.to_plan_id left join plans f on f.id = t.from_plan_id
              where tm.member_id = m.id and t.applied_at > c.picked_at) as changes_since,
            s.id::text as schedule_id, s.loose, s.plan_name, s.amount_cents, s.discount_bps, s.rate_2027_cents, s.rate_effective_on::text as rate_effective_on, s.billing_cadence, s.source,
            s.crm_next_bill_on::text as crm_next_bill_on, s.gymdesk_next_bill_on::text as gymdesk_next_bill_on,
            (select array_agg(btrim(concat_ws(' ', o.first_name, o.last_name)) order by o.first_name, o.id)
               from membership_members x join members o on o.id = x.member_id
              where x.membership_id = ms.id and o.id <> m.id and o.status::text not in ('cancelled', 'inactive')) as shared_with
       from here
       join members m on m.id = here.member_id
       join membership_members mm on mm.member_id = m.id
       join memberships ms on ms.id = mm.membership_id and ms.status::text in ${LIVE} and ms.location_id = any($2::text[])
       join plans p on p.id = ms.plan_id
       left join lateral (
         select a.*, false as loose from imported_billing_schedules a where a.membership_id = ms.id and a.schedule_status in ('active', 'paused')
         union all
         -- A line GymDesk listed that is not joined to a membership yet.
         select b.*, true as loose from imported_billing_schedules b
          where b.membership_id is null and b.schedule_status in ('active', 'paused')
            and b.location_id = ms.location_id and b.gymdesk_member_id = ms.gymdesk_member_id and b.gymdesk_member_id <> ''
       ) s on true
       left join member_categories c on c.member_id = m.id
      order by m.last_name, m.first_name, m.id, ms.started_on, ms.id, s.id`,
    [locationId, brand],
  )).rows as Array<Record<string, any>>;
  const saved = new Map((await db.query(
    `select location_id, name_key, category from membership_name_categories where location_id = any($1::text[])`, [brand],
  )).rows.map(row => [`${row.location_id}:${row.name_key}`, String(row.category)]));

  /**
   * A category with a name of its own ("own:adults") has that name in its key, so one from another
   * school counts only when this school sells it too. Go Ninja has no other kind.
   */
  const countsHere = (at: string, category: string | null) =>
    (category && !isCategory(category) && at !== locationId && (goNinja || !sold.has(category)) ? null : category);
  /** Staff changed the plan to one of another category. The same kind of plan at another school, or paid another way, is not that. */
  const movedOn = (changes: Array<{ from: string | null; fromSold: boolean | null; to: string }> | null) => (changes || []).some(change =>
    (isNameless(change.from) && !change.fromSold ? null : saleCategory(locationId, String(change.from))) !== saleCategory(locationId, change.to));

  /** `alone`: a bill with no membership of its own, so the plan row next to it says nothing about it. */
  const lineOf = (row: Record<string, any>, alone = false): Line => {
    const billed = row.schedule_id != null;
    // The billing line has the real name. A line GymDesk left without one falls back to the plan row.
    const name = alone || (billed && !isNameless(row.plan_name)) ? String(row.plan_name || '') : String(row.plan_row_name);
    const at = String(row.location_id);
    // "Standard" is a real name only on a membership that was made here.
    const madeHere = !alone && (row.offered === true || row.source === 'crm' || !row.gymdesk_member_id);
    const own = ownCategory(groupName(cleanName(name)));
    const category = countsHere(at, goNinja ? (isNameless(name) && !madeHere ? null : own)
      : saved.get(`${at}:${nameKey(name)}`)
        || guessCategory(name)
        || (isNameless(name) ? (madeHere ? 'standard' : null) : sold.has(own) ? own : null));
    const dueOn = dueDateOf({ crm_next_bill_on: asDay(row.crm_next_bill_on), gymdesk_next_bill_on: asDay(row.gymdesk_next_bill_on) });
    return {
      membershipId: String(row.membership_id), locationId: at, name: isNameless(name) ? '' : cleanName(name), category,
      pay: !billed ? null : {
        // The price on the next bill, the way the profile shows it.
        cents: scheduledCents({
          amountCents: Number(row.amount_cents), discountBps: Number(row.discount_bps || 0),
          rate2027Cents: row.rate_2027_cents == null ? null : Number(row.rate_2027_cents), rateEffectiveOn: asDay(row.rate_effective_on),
        }, dueOn || today).amountCents,
        interval: cadenceOf(row.billing_cadence) || '',
      },
      plan: alone ? null : { id: String(row.plan_id), pay: { cents: Number(row.plan_cents), interval: String(row.plan_interval) } },
      onHold: row.membership_status === 'hold' || row.member_status === 'hold',
      paidThroughOn: asDay(row.paid_through_on),
      sharedWith: Array.isArray(row.shared_with) ? row.shared_with.map(String) : [],
    };
  };

  /** One line for each membership and each bill, so neither hides the name of the other. */
  const linesOf = (mine: Array<Record<string, any>>): Line[] => {
    const lines = mine.filter(row => row.schedule_id && !row.loose).map(row => lineOf(row));
    const billed = new Set(mine.filter(row => row.schedule_id && !row.loose).map(row => row.membership_id));
    const bare = new Map(mine.filter(row => !billed.has(row.membership_id)).map(row => [String(row.membership_id), row]));
    const loose = new Map<string, Array<Record<string, any>>>();
    for (const row of mine) if (row.loose) loose.set(row.schedule_id, [...(loose.get(row.schedule_id) || []), row]);
    const join = (fits: (row: Record<string, any>) => boolean) => {
      for (const [id, rows] of loose) {
        const row = rows.find(one => bare.has(String(one.membership_id)) && fits(one));
        if (!row) continue;
        lines.push(lineOf(row));
        bare.delete(String(row.membership_id));
        loose.delete(id);
      }
    };
    // A bill with no membership belongs to the one with its name, then to one when either has no name.
    join(row => nameKey(row.plan_name) === nameKey(row.plan_row_name));
    join(row => isNameless(row.plan_name) || isNameless(row.plan_row_name));
    for (const rows of loose.values()) lines.push(lineOf(rows[0], true));
    for (const row of bare.values()) lines.push(lineOf({ ...row, schedule_id: null, source: null }));
    return lines;
  };

  const people = new Map<string, Array<Record<string, any>>>();
  for (const row of rows) people.set(String(row.member_id), [...(people.get(String(row.member_id)) || []), row]);
  return [...people].map(([id, mine]) => {
    const row = mine[0];
    const lines = linesOf(mine);
    const gymdeskIds = [...new Set(mine.filter(one => one.gymdesk_member_id).map(one => `${one.location_id}:${one.gymdesk_member_id}`))];
    // The membership itself first, then what was added to it.
    lines.sort((a, b) => Number(isAddOn(a.name)) - Number(isAddOn(b.name)) || a.name.localeCompare(b.name));
    const categories = lines.map(line => line.category);
    const unnamed = lines.some(line => line.category === null && !line.name);
    const says = personCategory(null, categories, unnamed);
    /** Fitboxing, and a membership with no name that staff still have to place. */
    const open = !says && highest(categories) === 'fitboxing';
    // A load or a new guess never undoes a choice by hand. A change to another kind of plan after it does.
    const picked = goNinja || !row.chosen || (says && movedOn(row.changes_since)) ? null : String(row.chosen);
    const chosen = countsHere(String(row.chosen_at), picked);
    // Fitboxing next to a membership is noted, and so is anything whose name says no category. A bill
    // with no name at all is part of what they pay for the membership next to it, but not for Fitboxing.
    const isMain = (line: Line) => {
      if (open) return (line.category === 'fitboxing') === (chosen === 'fitboxing');
      return line.category !== null ? line.category !== 'fitboxing' || says === 'fitboxing' : !line.name && !!line.pay;
    };
    const main = open || says ? lines.filter(isMain) : lines;
    // What another school bills is not a price here. A membership nobody bills and nobody named says nothing.
    const here = main.filter(line => line.locationId === locationId && line.pay);
    const totals = new Map<string, number>();
    for (const line of here) totals.set(line.pay!.interval, (totals.get(line.pay!.interval) || 0) + line.pay!.cents);
    const pays = [...totals].map(([interval, cents]) => ({ interval, cents })).sort((a, b) => b.cents - a.cents || a.interval.localeCompare(b.interval));
    const plan = here.length === 1 ? here[0].plan : null;
    return {
      id, name: joinName(row.first_name, row.last_name) || 'No name', sortBy: `${row.last_name || ''} ${row.first_name || ''}`.toLowerCase(), gymdeskIds,
      category: personCategory(chosen, categories, unnamed), byHand: chosen !== null,
      main, extra: lines.filter(line => !main.includes(line) && (line.name || line.pay)), pays,
      hasFitboxing: lines.some(line => line.category === 'fitboxing'),
      planId: plan && pays.length === 1 && samePay(plan.pay, pays[0]) ? plan.id : '',
    };
  });
}

/** Short lines under a name. Amounts only for a login that sees money, and another school's plan only for a login that has that school. */
function notesOf(person: Placed, locationId: string, actor: Actor, schoolName: (id: string) => string): string[] {
  const seesMoney = canSeeMoney(actor);
  const mayRead = (line: Line) => line.locationId === locationId || canSeeLocation(actor, line.locationId);
  const main = person.main.filter(mayRead);
  const extra = person.extra.filter(mayRead);
  const say = (line: Line) => `${line.name || 'No membership name'}${line.pay ? (seesMoney ? ` ${sayPay(line.pay)}` : '') : ' (no bill here)'}${line.locationId !== locationId ? `, at ${schoolName(line.locationId)}` : ''}`;
  const notes: string[] = [];
  if (main.length > 1 || main.some(line => line.locationId !== locationId)) notes.push(main.map(say).join(' + '));
  for (const line of extra) notes.push(`Also ${say(line)}`);
  if (main.length + extra.length < person.main.length + person.extra.length) notes.push('Also has a membership at another school');
  const shared = [...new Set(main.filter(line => line.pay).flatMap(line => line.sharedWith))];
  if (shared.length) notes.push(`One bill together with ${shared.join(' and ')}`);
  if (main.some(line => line.onHold)) notes.push('On hold');
  const paid = person.pays.length ? null : main.map(line => line.paidThroughOn).filter((day): day is string => !!day && day >= chicagoToday()).sort().at(-1);
  if (paid) notes.push(`Paid through ${longDate(paid)}`);
  return notes;
}

/** SQL: GymDesk's own category says this payment was for a membership. "Other" can be a uniform. */
const NAMES_TUITION = `coalesce(nullif(btrim(ip.payment_class), ''), ip.kind, '') ~* '(recurring|member|tuition|subscription)'`;

/** The tuition these people paid, newest first, from GymDesk's history and from what was taken here. */
async function paidTuition(db: Sql, people: Placed[], locationId: string): Promise<Map<string, PaidTuition[]>> {
  const out = new Map<string, PaidTuition[]>();
  if (!people.length) return out;
  const pairs = people.flatMap(person => person.gymdeskIds.map(key => ({ id: person.id, at: key.slice(0, key.indexOf(':')), gymdesk: key.slice(key.indexOf(':') + 1) })));
  const rows = (await db.query(
    `with who as (select * from unnest($2::uuid[], $3::text[], $4::text[]) as t(member_id, location_id, gymdesk_member_id)),
     paid as (
       select w.member_id, ip.paid_on, ip.description, ip.location_id, ${NAMES_TUITION} as tuition
         from who w join imported_payments ip on ip.gymdesk_member_id = w.gymdesk_member_id and ip.location_id = w.location_id
        where (ip.member_id is null or ip.member_id = w.member_id) and ${importedCoversSql('ip')} and ${gymdeskTuitionSql('ip')}
       union
       select ip.member_id, ip.paid_on, ip.description, ip.location_id, ${NAMES_TUITION} as tuition
         from imported_payments ip
        where ip.member_id = any($1::uuid[]) and ip.location_id = any($5::text[]) and ${importedCoversSql('ip')} and ${gymdeskTuitionSql('ip')}
       union
       select mp.member_id, mp.paid_on, mp.description, mp.location_id, true as tuition
         from manual_payments mp
        where mp.member_id = any($1::uuid[]) and mp.location_id = any($5::text[]) and mp.status = 'paid' and mp.entry_type = 'payment' and mp.kind = any($6::text[]))
     select member_id::text as member_id, paid_on::text as paid_on, description, location_id, tuition from paid where btrim(coalesce(description, '')) <> '' order by paid_on desc`,
    [people.map(person => person.id), pairs.map(row => row.id), pairs.map(row => row.at), pairs.map(row => row.gymdesk),
      LOCATION_IDS.filter(id => isGoNinja(id) === isGoNinja(locationId)), TUITION_KINDS],
  )).rows;
  for (const row of rows) {
    const list = out.get(String(row.member_id)) || [];
    list.push({ on: String(row.paid_on), words: String(row.description), tuition: row.tuition === true, at: String(row.location_id) });
    out.set(String(row.member_id), list);
  }
  return out;
}

/** What somebody's payments say. When they have Fitboxing, what they paid for it says nothing about the plan with no name. */
const suggestionFor = (person: Placed, paid: Map<string, PaidTuition[]>, today: string) =>
  suggestFromPayments((paid.get(person.id) || []).filter(row => !person.hasFitboxing || guessCategory(row.words) !== 'fitboxing'), today);

const choicesAt = (locationId: string, sold: Map<string, string[]>) => isGoNinja(locationId) ? []
  : [...CATEGORIES, ...[...sold.keys()].filter(key => !isCategory(key))].map(key => ({ key, name: nameOfCategory(key, sold) }));

const cheapest = (a: PriceView, b: PriceView) => {
  // Nobody bills these, so they come after every price.
  if (!a.pays.length || !b.pays.length) return Number(!a.pays.length) - Number(!b.pays.length);
  const total = (row: PriceView) => row.pays.reduce((sum, pay) => sum + pay.cents, 0);
  return total(a) - total(b) || a.pays.length - b.pays.length || a.pays[0].interval.localeCompare(b.pays[0].interval);
};

/** The whole page: a card for each category with who pays what, and who still has to be placed. */
export async function placementView(db: Sql, actor: Actor, locationId: string, plans: SalePlan[], canChange: boolean): Promise<Placement> {
  const today = chicagoToday();
  const goNinja = isGoNinja(locationId);
  const seesMoney = canSeeMoney(actor);
  const sold = soldAt(locationId, plans);
  const people = (await loadPeople(db, locationId, sold, today)).sort((a, b) => a.sortBy.localeCompare(b.sortBy) || a.id.localeCompare(b.id));
  const schools = new Map((await db.query(`select id, name from locations`)).rows.map(row => [String(row.id), String(row.name)]));
  const view = (person: Placed): PersonView => ({
    id: person.id, name: person.name, ...(person.byHand ? { byHand: true as const } : {}),
    notes: notesOf(person, locationId, actor, id => schools.get(id) || id),
  });

  /** People who pay the same in the same rhythm are one line, whatever their rows are called. */
  const byPrice = (group: Placed[]): PriceView[] => {
    const lines = new Map<string, PriceView & { rows: Map<string, number> }>();
    for (const person of group) {
      const key = person.pays.map(pay => `${pay.interval}:${pay.cents}`).join('|');
      const line: PriceView & { rows: Map<string, number> } = lines.get(key) || { pays: person.pays.map(pay => ({ ...pay, words: rhythm(pay.interval) })), names: [], members: 0, people: [], rows: new Map() };
      lines.set(key, line);
      line.members += 1;
      line.people.push(view(person));
      // What another school calls its plan does not explain a price here.
      for (const part of person.main) if (part.name && part.locationId === locationId && !line.names.includes(part.name)) line.names.push(part.name);
      if (person.planId) line.rows.set(person.planId, (line.rows.get(person.planId) || 0) + 1);
    }
    return [...lines.values()].map(({ rows, ...line }) => {
      const planId = [...rows].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
      return { ...line, names: line.names.sort((a, b) => a.localeCompare(b)), ...(planId ? { planId } : {}) };
    }).sort(cheapest);
  };

  const cards: CardView[] = [];
  const cardFor = (key: string) => {
    const group = people.filter(person => person.category === key);
    const selling = plans.filter(plan => plan.offered && plan.active && saleCategory(locationId, plan.name) === key);
    if (!group.length && !selling.length) return;
    const exact = new Map<string, Placed[]>(selling.map(plan => [plan.id, []]));
    const rest: Placed[] = [];
    for (const person of group) {
      const same = person.pays.length === 1 ? selling.filter(plan => samePay({ cents: plan.priceCents, interval: plan.interval }, person.pays[0])) : [];
      const plan = same.find(row => row.id === person.planId) || same[0];
      if (plan) exact.get(plan.id)!.push(person); else rest.push(person);
    }
    // Not for sale here: the way the plan name is written.
    const written = sold.has(key) || isCategory(key) ? '' : group.flatMap(person => person.main).find(line => line.category === key && line.locationId === locationId)?.name;
    cards.push({
      key, name: written ? groupName(written) : nameOfCategory(key, sold), members: group.length,
      sale: selling.map(plan => ({ planId: plan.id, members: exact.get(plan.id)!.length, ...(seesMoney ? { people: exact.get(plan.id)!.map(view) } : {}) })),
      ...(seesMoney ? { other: byPrice(rest) } : { people: group.map(view) }),
    });
  };
  // What is for sale comes first, in the order of the price list. Then what people only still pay.
  const named = [...new Set(people.flatMap(person => person.category || []))];
  const keys = new Set([...sold.keys(), ...(goNinja ? [] : CATEGORIES), ...named.sort()]);
  for (const key of keys) cardFor(key);

  const left = people.filter(person => !person.category);
  const paid = canChange && !goNinja ? await paidTuition(db, left, locationId) : new Map<string, PaidTuition[]>();
  const rows = new Map<string, Placement['notPlaced'][number]>();
  for (const person of left) {
    // The row is placed by the name it has at this school, so a name from another school is only a note.
    const at = person.main.find(line => line.name && line.locationId === locationId);
    const key = at ? nameKey(at.name) : '';
    const row = rows.get(key) || { key, name: at?.name || '', members: 0, people: [] };
    rows.set(key, row);
    row.members += 1;
    const says = suggestionFor(person, paid, today);
    const elsewhere = !!says?.at && says.at !== locationId && !canSeeLocation(actor, says.at);
    const shown = view(person);
    // The page has no price line to put them under, so the note says it.
    if (seesMoney) shown.notes.unshift(person.pays.length ? person.pays.map(sayPay).join(' + ') : 'No bill here');
    row.people.push({ ...shown, ...(says ? { suggestion: { category: says.category, name: nameOfCategory(says.category, sold), on: elsewhere ? '' : longDate(says.on), from: elsewhere ? 'a payment at another school' : says.name, sure: says.sure } } : {}) });
  }

  const byName = goNinja ? [] : (await db.query(
    `select name, category from membership_name_categories where location_id = $1 order by lower(name)`, [locationId],
  )).rows.map(row => ({ name: String(row.name), category: String(row.category), categoryName: nameOfCategory(String(row.category), sold) }));
  return {
    sorts: !goNinja, members: people.length, choices: choicesAt(locationId, sold), cards,
    // Nobody named first, because that is the big one.
    notPlaced: [...rows.values()].sort((a, b) => Number(!!a.key) - Number(!!b.key) || b.members - a.members || a.name.localeCompare(b.name)),
    byName,
  };
}

// ---------------------------------------------------------------------------
// Moving somebody.
// ---------------------------------------------------------------------------

const MOST = 1000;
/** One save at a time. Two of them cannot wait on each other, and the second one sees what the first one saved. */
const oneAtATime = (db: Sql) => db.query(`select pg_advisory_xact_lock(hashtext('member_categories'))`);
/** What the page showed. Undefined from a page that does not say. */
const shownAs = (value: unknown) => (value === null || typeof value === 'string' ? value : undefined);
const movedSince = (what: string) => new CrmError(409, 'moved_since', `Somebody else already placed ${what}, so nothing was changed. The list shows it now.`);

/** A category that can be picked at this school, or null for "let the names decide". */
function pickedCategory(value: unknown, choices: Array<{ key: string }>): string | null {
  if (value === null) return null;
  if (!choices.some(choice => choice.key === value)) throw new CrmError(400, 'bad_category', 'Pick one of the memberships in the list.');
  return String(value);
}

export async function savePlacement(pool: SqlPool, actor: Actor | null, locationId: string, loadPlans: () => Promise<SalePlan[]>, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const staff = assertSettingsAccess(actor, locationId, { money: true });
  if (isGoNinja(locationId)) throw new CrmError(409, 'go_ninja', 'Go Ninja is sold by the session, so there is nothing to sort there.');
  const sold = soldAt(locationId, await loadPlans());
  const choices = choicesAt(locationId, sold);

  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? cleanName(body.name).slice(0, 200) : '';
    if (isNameless(name)) throw new CrmError(400, 'no_name', 'GymDesk gave these students no membership name. Pick a membership for each student instead.');
    const category = pickedCategory(body.category, choices);
    const was = shownAs(body.was);
    await withTx(pool, async db => {
      await oneAtATime(db);
      const now = (await db.query(`select category from membership_name_categories where location_id = $1 and name_key = $2`, [locationId, nameKey(name)])).rows[0]?.category ?? null;
      if (was !== undefined && now !== was) throw movedSince('that plan name');
      if (category === null) {
        await db.query(`delete from membership_name_categories where location_id = $1 and name_key = $2`, [locationId, nameKey(name)]);
      } else {
        await db.query(
          `insert into membership_name_categories (location_id, name_key, name, category, picked_by) values ($1, $2, $3, $4, $5)
           on conflict (location_id, name_key) do update set name = excluded.name, category = excluded.category, picked_by = excluded.picked_by, picked_at = now()`,
          [locationId, nameKey(name), name, category, staff.email],
        );
      }
      await db.query(
        `insert into audit_log (actor_email, action, entity_type, location_id, detail) values ($1, 'membership_name_placed', 'location', $2, $3::jsonb)`,
        [staff.email, locationId, JSON.stringify({ name, category })],
      );
    });
    return { status: 200, body: { saved: true, name, category, categoryName: category && nameOfCategory(category, sold) } };
  }

  const asked = Array.isArray(body.members) ? body.members : [];
  if (!asked.length || asked.length > MOST) throw new CrmError(400, 'no_members', 'Pick at least one student.');
  const wanted = new Map<string, { category: string | null; was: string | null | undefined }>();
  for (const row of asked as Array<Record<string, unknown> | null>) wanted.set(assertUuid(String(row?.memberId || '')).toLowerCase(), { category: pickedCategory(row?.category, choices), was: shownAs(row?.was) });

  const done = await withTx(pool, async db => {
    await oneAtATime(db);
    const people = new Map((await loadPeople(db, locationId, sold, chicagoToday())).map(person => [person.id, person]));
    let rows = [...wanted].map(([id, row]) => ({ id, ...row })).sort((a, b) => a.id.localeCompare(b.id));
    const gone = rows.filter(row => !people.has(row.id)).length;
    const moved = (row: (typeof rows)[number]) => people.has(row.id) && (body.suggested === true ? people.get(row.id)!.category !== null : row.was !== undefined && people.get(row.id)!.category !== row.was);
    const kept = rows.filter(moved).length;
    if (body.suggested === true) {
      // Only what is still true: not placed since the page was opened, and the payments still say so.
      const open = rows.flatMap(row => people.get(row.id) || []).filter(person => !person.category);
      const paid = await paidTuition(db, open, locationId);
      const says = new Map(open.map(person => [person.id, suggestionFor(person, paid, chicagoToday())]));
      rows = rows.filter(row => says.get(row.id)?.sure && says.get(row.id)?.category === row.category);
    } else if (body.whole === true) {
      rows = rows.filter(row => people.has(row.id) && !moved(row));
    } else {
      if (gone) throw new CrmError(404, 'not_here', 'That student has no membership at this school now. Load the page again.');
      if (kept) throw movedSince('that student');
    }
    if (!rows.length) return { placed: [], kept, gone };
    const ids = rows.map(row => row.id);
    const to = rows.map(row => row.category);
    await db.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
       select $1, 'membership_category_set', 'member', t.id, $2, jsonb_build_object('from', c.category, 'to', t.category, 'suggested', $5::boolean)
         from unnest($3::uuid[], $4::text[]) as t(id, category) left join member_categories c on c.member_id = t.id`,
      [staff.email, locationId, ids, to, body.suggested === true],
    );
    await db.query(
      `delete from member_categories c using unnest($1::uuid[], $2::text[]) as t(id, category) where c.member_id = t.id and t.category is null`, [ids, to],
    );
    await db.query(
      `insert into member_categories (member_id, category, location_id, picked_by)
       select t.id, t.category, $4, $3 from unnest($1::uuid[], $2::text[]) as t(id, category) where t.category is not null
       on conflict (member_id) do update set category = excluded.category, location_id = excluded.location_id, picked_by = excluded.picked_by, picked_at = now()`,
      [ids, to, staff.email, locationId],
    );
    return { placed: ids, kept, gone };
  });
  return { status: 200, body: { saved: true, placed: done.placed.length, memberIds: done.placed, kept: done.kept, gone: done.gone } };
}
