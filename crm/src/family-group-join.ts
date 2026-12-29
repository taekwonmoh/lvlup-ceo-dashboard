/**
 * Families to group, the staff page. Switch: crm_feature_flags.family_groups, off.
 *
 *   GET  /v1/desk/family-groups              the suggestions, "Not a family" answers, and what can be undone. ?quick=1: only the switch
 *   POST /v1/desk/family-groups/check        { familyIds }                     before and after, and what is in the way. Saves nothing
 *   POST /v1/desk/family-groups/join         { familyIds, print, asked, sureOnly }
 *   POST /v1/desk/family-groups/not-family   { familyIds }                     remembered until somebody takes it back
 *   POST /v1/desk/family-groups/look-again   { markId }
 *   POST /v1/desk/family-groups/undo         { joinId }                        for 30 days, while nothing depends on it
 *
 * Nothing joins by itself. The check does the whole join inside a transaction, looks at what came
 * out, and takes it back. The join does the same and keeps it. So what staff are shown is what
 * happens, and `print` makes sure nothing changed in between.
 *
 * Payment emails, bookings, and messages are looked at the same way: a join that would send receipts to
 * nobody or keep a student from booking is refused, and every sign-in that would show more is named.
 *
 * No price, bill date, discount, credit, or charged card may change. That is not assumed: the plan of
 * the morning run (billing-plan.ts) is made before and after, and a join with any difference is
 * refused. One household pays each school with one card, so two different cards are refused too.
 *
 * Two homes are family-links.ts, where the other parent is asked and taken off the old account. Here
 * it is one home with two accounts, so every parent stays. The join itself is the CRM's own one
 * (foldHousehold). On top of it the parents, saved cards, sign-ups, and contacts come along.
 */
import { createHash } from 'node:crypto';
import { assertStaff, canSeeLocation, moneyReaches, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { merchantAccountId, methodsNow, planBillingRun, type PlanMethod } from './billing-plan.ts';
import { chicagoToday } from './dates.ts';
import { isMadeUpEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { isAdultStudent, namesDiffer, pairKey, scanFamilies, studentName, type Group, type Home, type Scan } from './family-groups.ts';
import { sharedBills } from './family-payment-history.ts';
import { featureOn } from './feature-flags.ts';
import { loadPayer } from './family-payer.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { clearFamilyDefault, type Queryable } from './payment-link.ts';
import { savedMethodLabel } from './pos-method.ts';
import { foldHousehold } from './profile-household-apply.ts';
import { isUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { classBookingRules, eligibilityShown, getRegistrationEligibility, type RegistrationBillingEnv, type RegistrationEligibility } from './registration-eligibility.ts';
import { platformRoleOf } from './scope.ts';
import { schoolSender } from './school-senders.ts';

type Row = Record<string, any>;
type Answer = { status: number; body: unknown };
type Stop = { code: string; words: string; of?: string[] };
export const UNDO_DAYS = 30;
/** Accounts in one group. */
const MOST = 6;

const str = (value: unknown) => String(value ?? '').trim();
const lower = (value: unknown) => str(value).toLowerCase();
const uniq = <T>(list: T[]) => [...new Set(list)];
const notFound = () => new CrmError(404, 'not_found', 'Not found.');
const schoolName = (id: string) => schoolSender(id)?.name.replace(/^LVLUP /, '') || id;
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const list = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

export function isFamilyGroupsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'desk' || parts[2] !== 'family-groups') return false;
  return (parts.length === 3 && method === 'GET') || (parts.length === 4 && method === 'POST' && ['check', 'join', 'not-family', 'look-again', 'undo'].includes(parts[3]));
}

const isLead = (actor: Actor) => actor.role === 'admin' || ['owner', 'school_lead'].includes(String(platformRoleOf(actor)));

/** An account is open to a login that has one of its students. The others on it are counted by school, not named. */
const sees = (actor: Actor, home: Home) => home.students.some(row => canSeeLocation(actor, row.locationId));
const seesMoney = (actor: Actor, locationId: string) => canSeeLocation(actor, locationId) && moneyReaches(actor, locationId) && actor.access?.billing !== false;
const shownName = (actor: Actor, row: { first: string; last: string; locationId: string }) => (canSeeLocation(actor, row.locationId) ? studentName(row) : `A student at ${schoolName(row.locationId)}`);
type Students = Map<string, Home['students'][number]>;
const studentsIn = (scan: Scan): Students => new Map([...scan.homes.values()].flatMap(home => home.students.map(row => [row.id, row] as const)));
const plainName = (value: string) => value.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');

/**
 * A reason or a question as this login may read it: the names in it follow the same rule as the account
 * boxes. A student who is on two accounts counts as hidden when either of them is.
 */
function sayNames(actor: Actor, homes: Home[], students: Students, words: string): string {
  return words.replace(/\{(s|last|email):([^{}]*)\}/g, (_, kind: string, value: string, at: number) => {
    const open = (row?: { locationId: string }) => !!row && canSeeLocation(actor, row.locationId);
    if (kind === 'last') return homes.every(home => home.students.some(row => open(row) && plainName(row.last) === plainName(value))) ? `The same last name: ${value}.` : 'They have the same last name.';
    if (kind === 'email') return homes.every(home => home.parents.some(parent => parent.emails.includes(value)) || home.students.some(row => open(row) && row.email === value)) ? `The same email is on both: ${value}.` : 'The same email is on both.';
    const names = value.split('+').map(one => {
      const rows = one.split('|').map(id => students.get(id)).filter(row => !!row);
      return rows.length ? shownName(actor, rows.find(row => !open(row)) ?? rows[0]) : 'A student';
    });
    const said = list(uniq(names));
    return at > 0 ? said.replace(/\bA student\b/g, 'a student') : said.replace(/(?<=.)\bA student\b/g, 'a student');
  });
}
/** Card digits are for a login with the money side of one of these schools. */
const reasonOut = (actor: Actor, homes: Home[], students: Students, words: string) => (/ending \d/.test(words) && !homes.every(home => home.students.some(row => seesMoney(actor, row.locationId))) ? 'They pay with the same card or bank account.' : sayNames(actor, homes, students, words));
const homeOut = (actor: Actor, home: Home) => ({
  id: home.id, parents: home.parents.map(parent => parent.name).filter(Boolean),
  students: home.students.map(row => ({ id: canSeeLocation(actor, row.locationId) ? row.id : '', name: shownName(actor, row), locationId: row.locationId, adult: isAdultStudent(row), current: row.current })),
});

// ---------------------------------------------------------------------------
// What moves.
// ---------------------------------------------------------------------------

/**
 * Tables that keep whose household a row is, and that a family or the desk opens by it. Payments,
 * receipts, and messages that were sent stay with the household they were made under: every reader of
 * those follows families.merged_into. A table that is not in this database is left out.
 */
const COME_ALONG: Array<{ table: string; key?: string; unless?: string; set?: string }> = [
  { table: 'payment_profiles' },
  // A card this family shares with the account that stays is that account's own already.
  { table: 'payment_profile_links', unless: `exists (select 1 from payment_profiles p where p.id = x.profile_id and p.family_id = $2)
      or exists (select 1 from payment_profile_links o where o.profile_id = x.profile_id and o.location_id = x.location_id and o.family_id = $2)
      or not exists (select 1 from memberships ms where ms.family_id = $2 and ms.location_id = x.location_id)` },
  { table: 'payment_method_removals', unless: `exists (select 1 from payment_method_removals o where o.family_id = $2 and (o.merchant_location_id, o.customer_profile_id, o.payment_profile_id) = (x.merchant_location_id, x.customer_profile_id, x.payment_profile_id))` },
  // Which card saved at LVLUP somebody chose to pay for Go Ninja. The account that stays keeps its own answer.
  { table: 'goninja_card_choices', key: 'profile_id', unless: `exists (select 1 from goninja_card_choices o where o.family_id = $2 and o.location_id = x.location_id)` },
  { table: 'imported_cim_links' }, { table: 'imported_account_balances' }, { table: 'tuition_credits' },
  { table: 'member_contacts' }, { table: 'family_logins', key: 'contact_id', unless: `exists (select 1 from family_logins o where o.family_id = $2 and o.email = x.email)` },
  { table: 'member_photos', set: `, featured = x.featured and (select f.photo_consent from families f where f.id = $2)` },
  { table: 'member_photo_blobs', key: 'storage_path' }, { table: 'photo_upload_grants' }, { table: 'journey_milestones' },
  { table: 'event_registrations' }, { table: 'event_orders' }, { table: 'event_checkouts' }, { table: 'party_bookings' }, { table: 'family_holds' },
  { table: 'waivers' }, { table: 'member_documents' },
  // A note about one student is found by the student. A family can pin three notes, and the database refuses a fourth.
  { table: 'member_notes', unless: 'x.member_id is not null', set: `, pinned = x.pinned and (select count(*) from member_notes n where n.family_id in ($1, $2) and n.pinned and n.deleted_at is null) <= 3` },
  { table: 'message_threads' }, { table: 'registration_block_overrides' },
  { table: 'lesson_packages' }, { table: 'private_lessons' }, { table: 'pro_shop_orders' }, { table: 'shop_custom_orders' },
  // An order paid in the members app. The family that stays sees it and can look its payment up.
  { table: 'shop_app_orders', key: 'sale_key' },
  { table: 'entity_tags', unless: `exists (select 1 from entity_tags o where o.family_id = $2 and o.tag_id = x.tag_id)` },
];
type Known = Array<{ table: string; key: string; unless?: string; set?: string; member: boolean }>;

/** Which of them this database has, and which also name the student. */
async function known(tx: Sql): Promise<Known> {
  const rows = (await tx.query(
    `select table_name, bool_or(column_name = 'member_id') as member from information_schema.columns
      where table_schema = 'public' and table_name = any($1::text[]) group by table_name having bool_or(column_name = 'family_id')`, [COME_ALONG.map(row => row.table)],
  )).rows;
  const has = new Map(rows.map(row => [String(row.table_name), row.member === true]));
  return COME_ALONG.filter(row => has.has(row.table)).map(row => ({ ...row, key: row.key ?? 'id', member: has.get(row.table)! }));
}

type Rows = Record<string, string[]>;
/** The rows of one household in every table that moves, students and memberships too. */
async function rowsOf(tx: Sql, tables: Known, familyId: string): Promise<Rows> {
  const all = [{ table: 'members', key: 'id' }, { table: 'memberships', key: 'id' }, ...tables];
  const found = (await tx.query(all.map(row => `select '${row.table}' as t, array_agg(${row.key}::text) as ids from ${row.table} where family_id = $1`).join(' union all '), [familyId])).rows;
  return Object.fromEntries(found.filter(row => row.ids).map(row => [String(row.t), row.ids as string[]]));
}

type Defaults = { profiles: Record<string, boolean>; links: Record<string, boolean> };
/** People on the contact list whose record changed when they came along, so that an undo can put it back. */
type People = {
  /** Contacts a parent added. The school's rules count for them after a join. */
  typed: string[];
  /** Sign-ins that ended, because the same email has one here already or is a parent here. */
  ended: Row[];
  /** Sign-ins of the account that stays that got more from one that ended. */
  raised: Array<{ contactId: string; canSignIn: boolean; newsletters: boolean }>;
};
type MovedHome = { people: People; id: string; rows: Rows; guardians: Array<{ guardianId: string; role: string }>; billingMember: string | null; pinned: string[] };
type Parent = { guardianId: string; role: string };
/** Everything an undo needs. */
type Moved = { stays: { photoConsent: boolean; consentAt: string | null; consentBy: string | null; phoneCheckIn: boolean; featured: string[]; pinned: string[] }; homes: MovedHome[]; added: string[]; before: Defaults; after: Defaults;
  /** Parents of the account that stays whose part changed, as it was, and every parent right after the join. */
  parentsWere: Parent[]; parentsNow: Parent[] };

/** Which saved method is marked as the default, on these households. */
async function defaultsOf(tx: Sql, familyIds: string[]): Promise<Defaults> {
  const profiles = (await tx.query(`select id::text as id, is_default from payment_profiles where family_id = any($1::uuid[]) and link_status = 'confirmed' order by id`, [familyIds])).rows;
  const links = (await tx.query(`select l.id::text as id, l.is_default from payment_profile_links l join payment_profiles p on p.id = l.profile_id and p.link_status = 'confirmed' where l.family_id = any($1::uuid[]) order by l.id`, [familyIds])).rows;
  return { profiles: Object.fromEntries(profiles.map(row => [row.id, row.is_default === true])), links: Object.fromEntries(links.map(row => [row.id, row.is_default === true])) };
}

/** Two saved methods that are the same card. Of a bank account only four digits are known, so there it has to be the very same one. */
const cardKey = (method: PlanMethod | null): string => (!method ? '' : method.type === 'card' && method.last4 && method.expires ? `${lower(method.brand)}|${method.last4}|${method.expires}` : method.profileId);

type Bill = Awaited<ReturnType<typeof methodsNow>>[number];

/** What the morning run would do with every coming and every open bill, as text that can be compared. */
async function billing(tx: Sql, familyIds: string[], today: string): Promise<{ bills: Bill[]; lines: Map<string, string>; next: Map<string, { on: string; cents: number }> }> {
  const db = tx as unknown as Queryable;
  const bills = await methodsNow(db, familyIds, today);
  const lines = new Map<string, string>();
  const next = new Map<string, { on: string; cents: number }>();
  if (!bills.length) return { bills, lines, next };
  const on = [today, ...bills.flatMap(bill => bill.dueOn || [])].sort().at(-1)!;
  const plan = await planBillingRun(db, { on, since: today, promise: true, locationIds: [...LOCATION_IDS], scheduleIds: bills.map(bill => bill.scheduleId) });
  const atDesk = new Set(bills.filter(bill => bill.inPerson).map(bill => bill.scheduleId));
  for (const line of plan.lines) {
    // Somebody who pays at the desk is not charged on a card, so the card on file says nothing about that bill.
    if (atDesk.has(line.scheduleId)) Object.assign(line, { method: null, feeCents: 0, totalCents: line.tuitionCents });
    lines.set(`${line.scheduleId}:${line.kind}:${line.dueOn}`, JSON.stringify([line.billOn, line.nextOn, line.moveTo, line.priceCents, line.creditCents, line.tuitionCents, line.feeCents, line.totalCents, line.action, line.reason, line.until, cardKey(line.method)]));
    if (line.kind === 'due' && !next.has(line.scheduleId)) next.set(line.scheduleId, { on: line.until && line.until > line.billOn ? line.until : line.billOn, cents: line.totalCents });
  }
  return { bills, lines, next };
}

/** Where payment emails for this student go: the parent who pays, or an adult with no parent on file. */
async function paymentEmail(tx: Sql, memberId: string): Promise<string> {
  const row = (await tx.query(
    `select m.family_id::text as family_id, m.email, exists (select 1 from guardian_families gf where gf.family_id = m.family_id) as has_parent from members m where m.id = $1`, [memberId],
  )).rows[0];
  if (row?.has_parent) return str((await loadPayer(tx as unknown as Queryable, str(row.family_id))).email);
  return isMadeUpEmail(row?.email) ? '' : str(row?.email);
}

/** Whether each current student may book a class at their own school, by the same rules as booking one. */
async function canBook(tx: Sql, homes: Home[], today: string, env?: RegistrationBillingEnv): Promise<Map<string, RegistrationEligibility>> {
  const rules = new Map<string, Awaited<ReturnType<typeof classBookingRules>>>();
  const out = new Map<string, RegistrationEligibility>();
  for (const row of homes.flatMap(home => home.students).filter(one => one.current)) {
    if (!rules.has(row.locationId)) rules.set(row.locationId, await classBookingRules(tx, env, row.locationId));
    out.set(row.id, await getRegistrationEligibility(tx, row.id, { locationId: row.locationId, asOf: today, ...rules.get(row.locationId)! }));
  }
  return out;
}

/** Which students each sign-in opens. The same lookup every request makes. */
async function signIns(tx: Sql, emails: string[]): Promise<Map<string, { role: string; families: string[]; members: string[] }>> {
  const out = new Map();
  for (const email of emails) {
    const match = await lookupParentByEmail(tx, email);
    const members = !match ? [] : match.role === 'member' && match.memberId ? [match.memberId]
      : (await tx.query(`select id::text as id from members where family_id = any($1::uuid[]) order by created_at, id`, [match.familyIds])).rows.map(row => String(row.id));
    out.set(email, { role: match?.role ?? '', families: match?.familyIds ?? [], members });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The join.
// ---------------------------------------------------------------------------

type Picture = {
  stays: string; stops: Stop[]; notes: string[]; payer: string; payerEmail: string; parents: string[];
  cards: Array<{ label: string; locationId: string; paysFor: string[] }>;
  bills: Array<{ who: string; plan: string; locationId: string; on: string | null; cents: number; method: string; inPerson: boolean }>;
  /** `added`: somebody a parent gave a sign-in to. They see what a parent sees, but not what the school and the parents wrote. */
  logins: Array<{ name: string; email: string; parent: boolean; added: boolean; before: string[]; gains: string[]; cards: boolean }>;
};

type Kept = { typed: string[]; logins: Row[] };
/** The contacts parents added and the sign-ins given out on these accounts. Empty before SQL 253. */
async function peopleOf(tx: Sql, ids: string[], tables: Known): Promise<Kept> {
  if (!tables.some(row => row.table === 'family_logins')) return { typed: [], logins: [] };
  return {
    typed: (await tx.query(`select id::text as id from member_contacts where family_id = any($1::uuid[]) and added_by = 'family' order by id`, [ids])).rows.map(row => String(row.id)),
    logins: (await tx.query(`select to_jsonb(l) as row from family_logins l where l.family_id = any($1::uuid[]) order by l.contact_id`, [ids])).rows.map(row => row.row as Row),
  };
}

/** What the join did to them, from a look before and one after. */
function peopleChanged(was: Kept, now: Kept, from: string, stays: string): People {
  const after = new Map(now.logins.map(row => [String(row.contact_id), row]));
  const typed = new Set(now.typed);
  return {
    typed: was.typed.filter(id => !typed.has(id)),
    ended: was.logins.filter(row => row.family_id === from && !after.has(String(row.contact_id))),
    raised: was.logins.filter(row => { const one = after.get(String(row.contact_id)); return row.family_id === stays && !!one && (one.can_sign_in !== row.can_sign_in || one.wants_newsletters !== row.wants_newsletters); })
      .map(row => ({ contactId: String(row.contact_id), canSignIn: row.can_sign_in === true, newsletters: row.wants_newsletters === true })),
  };
}

/**
 * The contact list of an account that opens again. A sign-in that ended with the join comes back only as
 * far as the one that took its place still goes: nobody who was taken off since then gets back in.
 */
async function peopleComeBack(tx: Sql, home: MovedHome, stays: string): Promise<void> {
  const { typed, ended, raised } = home.people;
  await tx.query(`update member_contacts set added_by = 'family' where id = any($1::uuid[]) and family_id = $2 and added_by = 'staff'`, [typed, home.id]);
  // A sign-in given since the join goes with its contact.
  await tx.query(`update family_logins l set family_id = c.family_id from member_contacts c where c.id = l.contact_id and c.family_id = $1 and l.family_id = $2
      and not exists (select 1 from family_logins o where o.family_id = $1 and o.email = l.email)`, [home.id, stays]);
  for (const row of ended) {
    const now = (await tx.query(
      `select exists (select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = any($1::uuid[]) and $2 in (lower(btrim(g.email)), lower(btrim(g.secondary_email)))) as parent,
              coalesce((select bool_or(can_sign_in) from family_logins where family_id = any($1::uuid[]) and email = $2), false) as opens`, [[stays, home.id], row.email],
    )).rows[0];
    await tx.query(
      `insert into family_logins select (jsonb_populate_record(null::family_logins, $1::jsonb)).* where exists (select 1 from member_contacts where id = $2 and family_id = $3) on conflict do nothing`,
      [JSON.stringify({ ...row, ...(now.parent || now.opens ? {} : { can_sign_in: false, can_manage: false }) }), row.contact_id, home.id],
    );
  }
  for (const row of raised) await tx.query(
    `update family_logins set can_sign_in = can_sign_in and ($2 or can_manage), wants_newsletters = wants_newsletters and $3, updated_at = now() where contact_id = $1 and family_id = $4`, [row.contactId, row.canSignIn, row.newsletters, stays]);
}

/** Money that is still open on these households, or being taken right now. Each has to be settled first. */
async function moneyStops(tx: Sql, ids: string[], bills: Bill[], today: string, whose: (familyId: string) => string): Promise<Stop[]> {
  const stops: Stop[] = [];
  const split = await sharedBills(tx as unknown as Queryable, ids);
  if (split.length) stops.push({ code: 'split', words: `Two parents each pay a part for ${list(split.map(whose))}. Accounts like that stay on their own.` });
  const ask = async (code: string, words: (who: string) => string, sql: string) => {
    const found = uniq((await tx.query(sql, [ids])).rows.map(row => str(row.family_id)).filter(id => ids.includes(id)));
    if (found.length) stops.push({ code, words: words(list(found.map(whose))), of: found });
  };
  await ask('busy', who => `A payment for ${who} is being taken right now. Try again in a few minutes.`,
    `select ms.family_id from billing_charge_ledger l join memberships ms on ms.id = l.membership_id where ms.family_id = any($1::uuid[]) and l.status = 'pending'
     union all select o.family_id from event_orders o where o.family_id = any($1::uuid[]) and o.status = 'checking'`);
  await ask('late', who => `A payment for ${who} did not go through and is still open. Settle it first.`,
    `select ms.family_id from recurring_billing_items i join memberships ms on ms.id = i.membership_id where ms.family_id = any($1::uuid[]) and i.live_claim and (i.status in ('declined', 'error', 'unconfirmed') or (i.needs_staff and i.resolved_at is null))
     union all select d.family_id from declined_card_rescues d where d.family_id = any($1::uuid[]) and d.status = 'open'`);
  // Also the free tuition payments of family-referrals.ts: a reward follows the household by itself, and an undo could not bring it back.
  const links = (await tx.query(`select to_regclass('family_referral_awards') is not null as known`)).rows[0]?.known === true;
  await ask('reward', who => `A referral reward for ${who} is still waiting. It has to be used or closed first.`,
    `select r.referrer_family_id as family_id from referral_rewards r where r.referrer_family_id = any($1::uuid[]) and r.status = 'pending'${links ? `
     union all select v.id from family_referral_awards a cross join lateral (values (a.referrer_family_id), (a.new_family_id)) as v(id) where v.id = any($1::uuid[]) and a.status in ('waiting', 'check', 'earned', 'placed')` : ''}`);
  // An adult who left a family pays for themself. A plain join would make them a parent on the account they come to.
  if ((await tx.query(`select to_regclass('family_link_requests') is not null as known`)).rows[0]?.known === true) {
    await ask('own_account', who => `${who} left a family account to have one of their own. Put them on the other account from their profile instead, so that they are a student there and not a parent.`,
      `select m.family_id from family_link_requests r join members m on m.id = r.member_id where r.kind = 'leave' and r.state = 'joined' and m.family_id = any($1::uuid[]) and r.detached->>'familyId' = m.family_id::text`);
  }
  // A credit for the whole family pays any bill of that family. After the join it could pay the other one's.
  const credits = (await tx.query(
    `select distinct family_id::text as id from tuition_credits where family_id = any($1::uuid[]) and member_id is null and schedule_id is null and not voided and remaining_cents > 0 and (expires_on is null or expires_on >= $2::date)`, [ids, today],
  )).rows.map(row => String(row.id));
  const risky = credits.filter(id => bills.some(bill => bill.familyId !== id));
  if (risky.length) stops.push({ code: 'credit', words: `${list(risky.map(whose))} has a credit for the whole family. It would also pay the other bills. Use it first, or make it for one student.` });
  return stops;
}

/** The account that stays: the one with bills, then with a saved card, then with most students, then the oldest. */
function whoStays(homes: Home[], bills: Bill[]): string {
  const rank = (home: Home) => [bills.filter(bill => bill.familyId === home.id && !bill.inPerson).length, bills.filter(bill => bill.familyId === home.id).length, home.cards.filter(card => card.profileId).length ? 1 : 0, home.parents.some(parent => parent.payer && parent.emails.length) ? 1 : 0, home.students.filter(row => row.current).length];
  return [...homes].sort((a, b) => { const [x, y] = [rank(a), rank(b)]; const at = x.findIndex((value, i) => value !== y[i]); return at >= 0 ? y[at] - x[at] : a.createdOn < b.createdOn ? -1 : a.createdOn > b.createdOn ? 1 : a.id < b.id ? -1 : 1; })[0].id;
}

/** Parents of the household that closes, on the one that stays. One parent pays, and that does not change. */
async function parentsFollow(tx: Sql, from: string, to: string): Promise<{ guardians: MovedHome['guardians']; added: string[] }> {
  const guardians = (await tx.query(`delete from guardian_families where family_id = $1 returning guardian_id::text as "guardianId", role::text as role`, [from])).rows as MovedHome['guardians'];
  const added: string[] = [];
  for (const id of uniq([...guardians].sort((a, b) => (a.role === 'payer' ? -1 : 1) - (b.role === 'payer' ? -1 : 1)).map(row => row.guardianId))) {
    const role = guardians.some(row => row.guardianId === id && row.role === 'payer') ? 'payer' : 'contact';
    const put = await tx.query(
      `insert into guardian_families (family_id, guardian_id, role)
       select $1, $2, (case when $3 = 'payer' and not exists (select 1 from guardian_families where family_id = $1 and role = 'payer') then 'payer' else 'contact' end)::guardian_role
        where not exists (select 1 from guardian_families where family_id = $1 and guardian_id = $2)`, [to, id, role],
    );
    if (put.rowCount) added.push(id);
  }
  return { guardians, added };
}

/**
 * GymDesk accounts often carry the parent without an email. When that one pays on the account that
 * stays, and a parent who came along has an email, the one with the email pays: otherwise receipts and
 * payment emails of both would reach nobody. Returns the parents whose part changed, as they were.
 */
async function payerWithEmail(tx: Sql, stays: string, homes: MovedHome[]): Promise<Parent[]> {
  if ((await loadPayer(tx as unknown as Queryable, stays)).email) return [];
  const here = (await tx.query(
    `select gf.guardian_id::text as id, gf.role::text as role, g.email, btrim(concat_ws(' ', g.first_name, g.last_name)) as name from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1 order by g.id`, [stays],
  )).rows;
  const paid = homes.flatMap(home => home.guardians.filter(row => row.role === 'payer').map(row => row.guardianId));
  const came = new Set(homes.flatMap(home => home.guardians.map(row => row.guardianId)));
  const payers = here.filter(row => row.role === 'payer');
  const rank = (row: Row) => (payers.some(one => !namesDiffer(str(one.name), str(row.name))) ? 0 : 2) + (paid.includes(str(row.id)) ? 0 : 1);
  const next = here.filter(row => came.has(str(row.id)) && str(row.email) && !isMadeUpEmail(row.email)).sort((a, b) => rank(a) - rank(b))[0];
  if (!next) return [];
  const changed = here.filter(row => row.id === next.id || row.role === 'payer').map(row => ({ guardianId: str(row.id), role: str(row.role) }));
  await tx.query(`delete from guardian_families where family_id = $1 and guardian_id = any($2::uuid[])`, [stays, changed.map(row => row.guardianId)]);
  await tx.query(`insert into guardian_families (family_id, guardian_id, role) select distinct $1::uuid, id, (case when id = $3::uuid then 'payer' else 'contact' end)::guardian_role from unnest($2::uuid[]) as v(id)`, [stays, changed.map(row => row.guardianId), next.id]);
  return changed;
}

const parentsOf = async (tx: Sql, familyId: string): Promise<Parent[]> =>
  (await tx.query(`select guardian_id::text as "guardianId", role::text as role from guardian_families where family_id = $1 order by 1, 2`, [familyId])).rows as Parent[];

/** After the cards came along, each school charges the card its bills were charged to before. `want` names it. */
async function keepTheCard(tx: Sql, familyId: string, want: Map<string, string>): Promise<void> {
  for (const [merchant, profileId] of want) {
    const here = (await tx.query(
      `select p.id::text as id, p.family_id = $1 as own from payment_profiles p where p.link_status = 'confirmed' and p.location_id = $2
          and (p.family_id = $1 or exists (select 1 from payment_profile_links l where l.profile_id = p.id and l.family_id = $1 and l.merchant_location_id = $2))`, [familyId, merchant],
    )).rows;
    const one = here.find(row => row.id === profileId);
    if (here.length < 2 || !one) continue;
    await clearFamilyDefault(tx as unknown as Queryable, familyId, merchant);
    if (one.own) await tx.query(`update payment_profiles set is_default = true where id = $1`, [profileId]);
    else await tx.query(`update payment_profile_links set is_default = true where profile_id = $1 and family_id = $2 and merchant_location_id = $3`, [profileId, familyId, merchant]);
  }
}

/** The one saved method a household would be charged with at each school, when it has no bill there. */
async function idleCards(tx: Sql, familyId: string): Promise<Array<{ merchant: string; profileId: string; card: string }>> {
  return (await tx.query(
    `select p.location_id as merchant, p.id::text as "profileId", concat_ws('|', lower(p.brand), p.last4, p.exp_month, p.exp_year) as card from payment_profiles p
      join (select coalesce((array_agg(id) filter (where is_default))[1], (array_agg(id))[1]) as id from payment_profiles
             where family_id = $1 and link_status = 'confirmed' group by location_id having count(*) = 1 or count(*) filter (where is_default) = 1) one on one.id = p.id`, [familyId],
  )).rows as Array<{ merchant: string; profileId: string; card: string }>;
}

/** Does the whole join in the caller's transaction and says what came out. The caller keeps it or takes it back. */
async function joinInside(tx: Sql, input: { homes: Home[]; actor: Actor; today: string; env?: RegistrationBillingEnv }): Promise<{ picture: Picture; moved: Moved }> {
  const { homes, actor, today } = input;
  const ids = homes.map(home => home.id);
  const students = new Map(homes.flatMap(home => home.students.map(row => [row.id, row])));
  const nameOf = (id: string) => { const row = students.get(id); return row ? shownName(actor, row) : 'A student on another account'; };
  const whose = (familyId: string) => list(homes.find(home => home.id === familyId)!.students.map(row => (canSeeLocation(actor, row.locationId) ? row.first : `a student at ${schoolName(row.locationId)}`)));

  const was = await billing(tx, ids, today);
  const stays = whoStays(homes, was.bills);
  const leaving = ids.filter(id => id !== stays);
  const stops = await moneyStops(tx, ids, was.bills, today, whose);
  const people = (await tx.query(
    `select gf.family_id::text as family_id, g.id::text as guardian_id, gf.role::text as role, btrim(concat_ws(' ', g.first_name, g.last_name)) as name, lower(btrim(g.email)) as email, lower(btrim(g.secondary_email)) as second
       from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = any($1::uuid[]) order by gf.role = 'payer' desc, g.id`, [ids],
  )).rows;
  const emails = uniq([...people.flatMap(row => [row.email, row.second]), ...(await tx.query(`select lower(btrim(email)) as email from members where family_id = any($1::uuid[]) order by id`, [ids])).rows.map(row => row.email),
    ...((await known(tx)).some(row => row.table === 'family_logins') ? (await tx.query(`select email from family_logins where family_id = any($1::uuid[]) and can_sign_in and not needs_staff order by email`, [ids])).rows.map(row => row.email) : [])]
    .map(str).filter(email => email.includes('@') && !isMadeUpEmail(email)));
  const couldSee = await signIns(tx, emails);
  const couldBook = await canBook(tx, homes, today, input.env);
  const reached = new Map<string, string>();
  for (const id of students.keys()) reached.set(id, await paymentEmail(tx, id));

  // The card each school charges now. The household that stays comes first, so its own record of a card both have is kept.
  const want = new Map<string, string>();
  /** Every card that is the one to use at a school today, by account. */
  const inUse = new Map<string, Set<string>>();
  const order = [stays, ...leaving];
  for (const bill of [...was.bills].sort((a, b) => order.indexOf(a.familyId) - order.indexOf(b.familyId))) if (bill.method && !want.has(bill.merchantLocationId)) want.set(bill.merchantLocationId, bill.method.profileId);
  for (const id of order) for (const row of await idleCards(tx, id)) {
    inUse.set(row.merchant, (inUse.get(row.merchant) ?? new Set()).add(row.card));
    if (!want.has(row.merchant)) want.set(row.merchant, row.profileId);
  }

  const tables = await known(tx);
  const consent = new Map((await tx.query(`select id::text as id, photo_consent, photo_consent_at::text as photo_consent_at, photo_consent_by::text as photo_consent_by, geofence_checkin_opt_in, billing_member_id::text as billing_member_id from families where id = any($1::uuid[])`, [ids])).rows.map(row => [String(row.id), row]));
  const photos = [...consent.values()].every(row => row.photo_consent === true);
  const phone = [...consent.values()].every(row => row.geofence_checkin_opt_in === true);
  const mine = consent.get(stays)!;
  const moved: Moved = {
    stays: { photoConsent: mine.photo_consent === true, consentAt: mine.photo_consent_at ?? null, consentBy: mine.photo_consent_by ?? null, phoneCheckIn: mine.geofence_checkin_opt_in === true, featured: [], pinned: [] },
    homes: [], added: [], before: await defaultsOf(tx, ids), after: { profiles: {}, links: {} }, parentsWere: [], parentsNow: [],
  };
  moved.stays.featured = (await tx.query(`select id::text as id from member_photos where family_id = any($1::uuid[]) and featured order by id`, [ids])).rows.map(row => String(row.id));
  // A no from one of them stays a no.
  if (!photos && mine.photo_consent) await tx.query(`update member_photos set featured = false where family_id = $1 and featured`, [stays]);
  if (!photos && mine.photo_consent) await tx.query(`update families set photo_consent = false, photo_consent_at = null, photo_consent_by = null where id = $1`, [stays]);
  if (!phone && mine.geofence_checkin_opt_in) await tx.query(`update families set geofence_checkin_opt_in = false where id = $1`, [stays]);

  // A contact for the whole account of one student stays that student's: they may pick up only that one.
  const pin = async (id: string): Promise<string[]> => (homes.find(home => home.id === id)!.students.length !== 1 ? [] : (await tx.query(
    `update member_contacts c set member_id = m.id from members m where m.family_id = $1 and c.family_id = $1 and c.member_id is null and (select count(*) from members x where x.family_id = $1) = 1 returning c.id::text as id`, [id],
  )).rows.map(row => String(row.id)));
  moved.stays.pinned = await pin(stays);
  for (const from of leaving) {
    const rows = await rowsOf(tx, tables, from);
    const row = consent.get(from)!;
    const { guardians, added } = await parentsFollow(tx, from, stays);
    const pinned = await pin(from);
    const people = await peopleOf(tx, [from, stays], tables);
    await foldHousehold(tx, { sourceId: from, targetId: stays, actor });
    for (const { table, unless, set } of tables) await tx.query(`update ${table} x set family_id = $2${set ?? ''} where x.family_id = $1${unless ? ` and not (${unless})` : ''}`, [from, stays]);
    // Only what really went along can come back.
    const here = await rowsOf(tx, tables, stays);
    moved.homes.push({
      people: peopleChanged(people, await peopleOf(tx, [from, stays], tables), from, stays), id: from, guardians, pinned, billingMember: row.billing_member_id ?? null,
      rows: Object.fromEntries(Object.entries(rows).map(([table, list]) => { const now = new Set(here[table]); return [table, list.filter(id => now.has(id))]; })),
    });
    moved.added.push(...added);
  }
  await keepTheCard(tx, stays, want);
  moved.after = await defaultsOf(tx, [stays]);
  // Somebody who came along is taken off again by an undo anyway.
  moved.parentsWere = (await payerWithEmail(tx, stays, moved.homes)).filter(row => !moved.added.includes(row.guardianId));
  moved.parentsNow = await parentsOf(tx, stays);

  // Is every bill still the same bill, on the same card?
  const now = await billing(tx, [stays], today);
  const whoOf = (bill: Bill) => list(uniq(bill.memberIds.map(id => nameOf(id)))) || 'a student';
  const otherCard = was.bills.some(bill => {
    const after = now.bills.find(row => row.scheduleId === bill.scheduleId);
    return !after || cardKey(bill.method) !== cardKey(after.method) || bill.inPerson !== after.inPerson;
  });
  if (otherCard) stops.push({ code: 'card', words: `These accounts do not pay with the same card, and one account can use only one card at each school. ${uniq(was.bills.filter(bill => !bill.inPerson).map(bill => `${whoOf(bill)} ${!bill.method ? 'has no saved card that works' : `pays with ${seesMoney(actor, bill.locationId) ? bill.method.label : 'a card'}`} at ${schoolName(bill.locationId)}.`)).join(' ')} First give them the same default card.` });
  else {
    const changed = [...was.lines.keys(), ...now.lines.keys()].filter(key => was.lines.get(key) !== now.lines.get(key)).map(key => was.bills.find(bill => bill.scheduleId === key.split(':')[0])).filter((bill): bill is Bill => !!bill);
    if (changed.length && !stops.length) stops.push({ code: 'bill', words: `The next payment for ${list(uniq(changed.map(whoOf)))} would change. Nothing was joined. Look at their billing first.` });
  }

  // Payment emails that reached somebody still have to.
  const lost: string[] = [];
  for (const [id, email] of reached) if (email && !await paymentEmail(tx, id)) lost.push(nameOf(id));
  if (lost.length) stops.push({ code: 'payer_email', words: `Payment emails for ${list(uniq(lost))} would reach nobody, because the parent who pays has no email on file. Add one first.` });

  // Money one account owes, or a missing card, would keep the students of the other one from booking.
  const canStillBook = await canBook(tx, homes, today, input.env);
  const late = new Set(stops.filter(row => row.code === 'late').flatMap(row => row.of ?? []));
  const owes = new Map<string, { homes: Home[]; cents: number | null; blocked: string[] }>();
  const noCard: string[] = [];
  for (const home of homes) for (const row of home.students) {
    const [before, after] = [couldBook.get(row.id), canStillBook.get(row.id)];
    if (!before || !after) continue;
    if (after.reasons.includes('no_payment_method') && !before.reasons.includes('no_payment_method')) noCard.push(nameOf(row.id));
    if (!after.reasons.includes('past_due') || before.reasons.includes('past_due')) continue;
    // Not an account that was looked at and owes nothing. A visitor or a trial student is never looked at.
    const from = homes.filter(one => one.id !== home.id && !one.students.some(kid => couldBook.has(kid.id) && !couldBook.get(kid.id)!.exempt && !couldBook.get(kid.id)!.amountDue));
    if (!from.length || from.every(one => late.has(one.id))) continue;
    const key = from.map(one => one.id).join();
    owes.set(key, { homes: from, cents: eligibilityShown(actor, after).amountDue, blocked: [...(owes.get(key)?.blocked ?? []), nameOf(row.id)] });
  }
  for (const row of owes.values()) {
    const who = list(row.homes.map(home => whose(home.id)));
    stops.push({ code: 'owes', words: `${row.cents ? `The account of ${who} still owes ${dollars(row.cents)}` : `The account of ${who} has something open`}. After this, ${list(uniq(row.blocked))} could not book classes. Settle it first.` });
  }

  const canSee = await signIns(tx, emails);
  const addedNames = new Map(!tables.some(row => row.table === 'family_logins') ? [] : (await tx.query(
    `select l.email, btrim(concat_ws(' ', c.first_name, c.last_name)) as name from family_logins l join member_contacts c on c.id = l.contact_id where l.family_id = $1 order by l.email`, [stays])).rows.map(row => [str(row.email), str(row.name)] as const));
  const logins = emails.map(email => {
    const [before, after] = [couldSee.get(email)!, canSee.get(email)!];
    const person = people.find(row => row.email === email || row.second === email);
    const student = homes.flatMap(home => home.students).find(row => row.email && lower(row.email) === email);
    return {
      email, parent: after.role === 'guardian', added: after.role === 'guardian' && !person && !student && addedNames.has(email), name: str(person?.name) || (student ? shownName(actor, student) : addedNames.get(email) || email),
      before: before.members.filter(id => students.has(id)).map(nameOf), gains: after.members.filter(id => !before.members.includes(id)).map(nameOf),
      // A saved card on an account this sign-in could not open before.
      cards: after.role === 'guardian' && homes.some(home => home.cards.some(card => card.profileId) && !before.families.includes(home.id)),
    };
  }).filter(row => row.parent || row.gains.length)
    .map(row => { const student = homes.flatMap(home => home.students).find(one => lower(one.email) === row.email); return row.parent || !student || canSeeLocation(actor, student.locationId) ? row : { ...row, email: '' }; });
  const paying = people.filter(row => row.role === 'payer');
  const payerId = moved.parentsNow.find(row => row.role === 'payer')?.guardianId;
  const payer = str(people.find(row => row.guardian_id === payerId)?.name);
  const payerEmail = str((await loadPayer(tx as unknown as Queryable, stays)).email);
  const notes: string[] = [];
  if (noCard.length) notes.push(`${list(uniq(noCard))} will need a saved card at their school before the next booking.`);
  // Family accounts tells the parent who pays (family-people.ts), so staff know that an email goes out.
  if (payerEmail && moved.homes.some(home => home.rows.family_logins?.length) && await featureOn(tx, 'family_logins')) notes.push(`${payer || 'The parent who pays'} gets an email about each added sign-in that comes along.`);
  const others = uniq(paying.map(row => str(row.name))).filter(name => name && name !== payer);
  if (payer && others.length) notes.push(others.length === 1 ? `${others[0]} stays a parent on the account.` : `${list(others)} stay parents on the account.`);
  const forAll = (await tx.query(`select distinct btrim(concat_ws(' ', first_name, last_name)) as name from member_contacts where family_id = $1 and member_id is null order by 1`, [stays])).rows.map(row => str(row.name)).filter(Boolean);
  if (forAll.length) notes.push(`${list(forAll)} ${forAll.length === 1 ? 'is a contact' : 'are contacts'} for every student on the account now.`);
  if (!photos && [...consent.values()].some(row => row.photo_consent === true)) notes.push('One account said no to showing photos. That now counts for all of them.');
  if (!phone && [...consent.values()].some(row => row.geofence_checkin_opt_in === true)) notes.push('One account has phone check-in off. It is off for all of them until a parent turns it on.');
  const labelOf = (row: Row) => savedMethodLabel(row.brand, row.last4, row.method_type === 'bank' ? 'bank' : 'card');
  const saved = (await tx.query(`select id::text as id, location_id, brand, last4, method_type from payment_profiles where family_id = $1 and link_status = 'confirmed' order by location_id, is_default desc, id`, [stays])).rows;
  for (const [merchant, cardsThere] of inUse) if (cardsThere.size > 1 && !otherCard) {
    const card = saved.find(row => row.id === want.get(merchant));
    const school = homes.flatMap(home => home.students).find(row => merchantAccountId(row.locationId, null) === merchant && seesMoney(actor, row.locationId))?.locationId;
    if (card && school) notes.push(`One account uses one card at each school. New charges at ${schoolName(school)} go to ${labelOf(card)}.`);
  }
  return {
    moved,
    picture: {
      stays, stops: stops.map(({ code, words }) => ({ code, words })), notes, payer, payerEmail, parents: uniq(people.map(row => str(row.name)).filter(Boolean)), logins,
      cards: saved.filter(row => homes.some(home => home.students.some(one => merchantAccountId(one.locationId, null) === row.location_id && seesMoney(actor, one.locationId)))).map(row => ({
        label: labelOf(row), locationId: str(row.location_id),
        paysFor: uniq(now.bills.filter(bill => bill.method?.profileId === row.id).flatMap(bill => bill.memberIds.map(nameOf))),
      })),
      bills: was.bills.filter(bill => seesMoney(actor, bill.locationId)).map(bill => ({
        who: whoOf(bill), plan: bill.planName, locationId: bill.locationId, on: was.next.get(bill.scheduleId)?.on ?? bill.dueOn, cents: was.next.get(bill.scheduleId)?.cents ?? 0,
        method: bill.inPerson ? '' : bill.method?.label ?? '', inPerson: bill.inPerson,
      })),
    },
  };
}

/** Two accounts are always locked in the same order, so two people at once wait for each other. */
async function lock(tx: Sql, ids: string[]): Promise<Row[]> {
  return (await tx.query(`select id::text as id, archived_at, merged_into::text as merged_into from families where id = any($1::uuid[]) order by id for update`, [ids])).rows;
}

const printOf = (group: Group, homes: Home[], picture: Picture) => createHash('sha256').update(JSON.stringify([group.level, homes, picture])).digest('hex');

type Checked = { group: Group; homes: Home[]; picture: Picture; moved: Moved; print: string };
class TakeBack extends Error { checked: Checked; constructor(checked: Checked) { super('take back'); this.checked = checked; } }

function readIds(body: Row): string[] {
  const ids = uniq((Array.isArray(body.familyIds) ? body.familyIds : []).map(lower)).sort();
  if (ids.length < 2 || ids.length > MOST || !ids.every(isUuid)) throw notFound();
  return ids;
}

/** The suggestion for exactly these accounts, as it is now. Accounts nobody suggested cannot be grouped here. */
function pick(scan: Scan, actor: Actor, ids: string[]): { group: Group; homes: Home[] } {
  const group = scan.groups.find(row => [...row.familyIds].sort().join() === ids.join());
  const homes = ids.map(id => scan.homes.get(id)!);
  if (!group) throw new CrmError(409, 'changed', 'This is not on the list any more. Somebody may have done it already.');
  if (!homes.every(home => sees(actor, home))) throw notFound();
  return { group, homes };
}

async function doIt(tx: Sql, actor: Actor, ids: string[], scan: Scan, env?: RegistrationBillingEnv): Promise<Checked> {
  const { group, homes } = pick(scan, actor, ids);
  const rows = await lock(tx, ids);
  if (rows.length !== ids.length || rows.some(row => row.archived_at)) throw new CrmError(409, 'changed', 'One of these accounts was closed. Look at the list again.');
  const { picture, moved } = await joinInside(tx, { homes, actor, today: chicagoToday(), env });
  return { group, homes, picture, moved, print: printOf(group, homes, picture) };
}

const groupOut = (actor: Actor, group: Group, homes: Home[], students: Students) => ({
  key: group.key, level: group.level, familyIds: group.familyIds, isNew: group.isNew, hard: group.hard,
  // A reason can name somebody. It is only shown to a login that can open every account in the group.
  reasons: group.reasons.map(words => reasonOut(actor, homes, students, words)), questions: group.questions.map(words => sayNames(actor, homes, students, words)), families: homes.map(home => homeOut(actor, home)),
});

async function check(pool: SqlPool, actor: Actor, body: Row, env?: RegistrationBillingEnv): Promise<Answer> {
  const ids = readIds(body);
  const scan = await scanFamilies(pool);
  try {
    await withTx(pool, async tx => { throw new TakeBack(await doIt(tx, actor, ids, scan, env)); });
  } catch (err) {
    if (err instanceof TakeBack) {
      const { group, homes, picture, print } = err.checked;
      return { status: 200, body: { ...groupOut(actor, group, homes, studentsIn(scan)), ...picture, print, canJoin: !picture.stops.length } };
    }
    throw err;
  }
  throw notFound();
}

async function join(pool: SqlPool, actor: Actor, body: Row, env?: RegistrationBillingEnv): Promise<Answer> {
  const ids = readIds(body);
  const scan = await scanFamilies(pool);
  return withTx(pool, async tx => {
    const { group, homes, picture, moved, print } = await doIt(tx, actor, ids, scan, env);
    if (str(body.print) !== print) throw new CrmError(409, 'changed', 'Something changed since you looked. Nothing was joined. Look again.');
    if (picture.stops.length) throw new CrmError(409, 'in_the_way', picture.stops.map(row => row.words).join(' '));
    if (group.level === 'question' && body.asked !== true) throw new CrmError(409, 'ask_first', 'Ask the parents first, then tick the box.');
    if (body.sureOnly === true && (group.level !== 'sure' || picture.logins.some(row => row.gains.length))) throw new CrmError(409, 'not_sure', 'This one needs a look of its own.');
    const saved = (await tx.query(
      `insert into family_group_joins (family_id, joined_family_ids, level, reasons, asked, moved, joined_by) values ($1, $2::uuid[], $3, $4::jsonb, $5, $6::jsonb, $7) returning id::text as id`,
      [picture.stays, ids.filter(id => id !== picture.stays), group.level, JSON.stringify(groupOut(actor, group, homes, studentsIn(scan)).reasons), body.asked === true, JSON.stringify(moved), actor.email],
    )).rows[0];
    return { status: 200, body: { state: 'joined', joinId: str(saved.id), familyId: picture.stays } };
  });
}

// ---------------------------------------------------------------------------
// "Not a family", and undo.
// ---------------------------------------------------------------------------

async function notFamily(pool: SqlPool, actor: Actor, body: Row): Promise<Answer> {
  const ids = readIds(body);
  const { homes } = pick(await scanFamilies(pool), actor, ids);
  await withTx(pool, async tx => {
    for (const [i, a] of homes.entries()) for (const b of homes.slice(i + 1)) {
      const [one, two] = pairKey(a.id, b.id).split(':');
      await tx.query(`insert into family_group_marks (family_a, family_b, made_by) values ($1, $2, $3) on conflict (family_a, family_b) where removed_at is null do nothing`, [one, two, actor.email]);
    }
  });
  return { status: 200, body: { state: 'not_family' } };
}

const MARKS = `with recursive went as (select f.id as was, f.id, f.merged_into from families f where f.id in (select family_a from family_group_marks where removed_at is null union select family_b from family_group_marks where removed_at is null)
    union all select w.was, f.id, f.merged_into from went w join families f on f.id = w.merged_into)
  select k.id::text as id, a.id::text as a, b.id::text as b, k.made_by, k.made_at from family_group_marks k join went a on a.was = k.family_a and a.merged_into is null join went b on b.was = k.family_b and b.merged_into is null
   where k.removed_at is null and a.id <> b.id order by k.made_at desc`;

async function lookAgain(pool: SqlPool, actor: Actor, body: Row): Promise<Answer> {
  const markId = lower(body.markId);
  if (!isUuid(markId)) throw notFound();
  const scan = await scanFamilies(pool);
  const mark = (await pool.query(MARKS)).rows.find(row => row.id === markId);
  const homes = [mark?.a, mark?.b].map(id => scan.homes.get(str(id)));
  if (!mark || homes.some(home => home && !sees(actor, home))) throw notFound();
  await pool.query(`update family_group_marks set removed_by = $2, removed_at = now() where id = $1 and removed_at is null`, [markId, actor.email]);
  return { status: 200, body: { state: 'back' } };
}

const TOO_LATE = (words: string) => new CrmError(409, 'cannot_undo', `${words} Nothing was changed. Open the students’ profiles instead.`);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (map: Record<string, boolean>) => Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1));

async function undo(pool: SqlPool, actor: Actor, body: Row): Promise<Answer> {
  const joinId = lower(body.joinId);
  if (!isUuid(joinId)) throw notFound();
  return withTx(pool, async tx => {
    const row = (await tx.query(`select *, id::text as id, family_id::text as family_id, joined_at > now() - interval '${UNDO_DAYS} days' as recent from family_group_joins where id = $1 for update`, [joinId])).rows[0];
    if (!row) throw notFound();
    const stays = str(row.family_id);
    const moved = row.moved as Moved;
    const ids = moved.homes.map(home => home.id);
    const students = (await tx.query(`select id::text as id, family_id::text as family_id, location_id from members where family_id = $1 or id = any($2::uuid[])`, [stays, moved.homes.flatMap(home => home.rows.members ?? [])])).rows;
    if (!moved.homes.every(home => students.some(one => home.rows.members?.includes(one.id) && canSeeLocation(actor, str(one.location_id))))) throw notFound();
    if (row.undone_at) throw new CrmError(409, 'already_undone', 'This was already undone.');
    if (!row.recent) throw TOO_LATE(`This is more than ${UNDO_DAYS} days ago.`);
    const families = await lock(tx, [stays, ...ids]);
    if (families.some(one => (one.id === stays ? one.archived_at : one.merged_into !== stays))) throw TOO_LATE('This account was joined with another one since then.');
    const came = moved.homes.flatMap(home => home.rows.members ?? []);
    if (students.some(one => came.includes(one.id) && one.family_id !== stays)) throw TOO_LATE('A student was moved to another account since then.');
    // A parent who was taken off since then must not get back in, and who pays is not guessed.
    const parents = await parentsOf(tx, stays);
    const gone = uniq(moved.homes.flatMap(home => home.guardians.map(one => one.guardianId))).filter(id => !parents.some(one => one.guardianId === id));
    if (gone.length) {
      const names = (await tx.query(`select btrim(concat_ws(' ', first_name, last_name)) as name from guardians where id = any($1::uuid[]) order by id`, [gone])).rows.map(one => str(one.name)).filter(Boolean);
      throw TOO_LATE(`${list(names) || 'A parent'} ${names.length > 1 ? 'were' : 'was'} taken off this account since then, and an undo would let ${names.length > 1 ? 'them' : 'that parent'} back in.`);
    }
    const payers = (rows: Parent[]) => rows.filter(one => one.role === 'payer').map(one => one.guardianId).sort();
    if (!same(payers(parents), payers(moved.parentsNow))) throw TOO_LATE('Somebody else is the parent who pays since then.');
    if ((await sharedBills(tx as unknown as Queryable, [stays])).length) throw TOO_LATE('Two parents each pay a part on this account now.');
    if (!same([sorted((await defaultsOf(tx, [stays])).profiles), sorted((await defaultsOf(tx, [stays])).links)], [sorted(moved.after.profiles), sorted(moved.after.links)])) throw TOO_LATE('A saved card was added, removed, or changed since then.');
    for (const home of moved.homes) {
      const shared = (await tx.query(
        `select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id where ms.status::text not in ('cancelled', 'superseded') and mm.member_id = any($1::uuid[])
            and exists (select 1 from membership_members o where o.membership_id = mm.membership_id and o.member_id <> all($1::uuid[])) limit 1`, [home.rows.members ?? []],
      )).rows[0];
      if (shared) throw TOO_LATE('Students of both accounts are on one membership now.');
    }
    const today = chicagoToday();
    const was = await billing(tx, [stays], today);
    const tables = await known(tx);
    const since = await paidSince(tx, { moved, stays, from: row.joined_at });
    for (const home of moved.homes) await comeBack(tx, { home, stays, tables, moved, actor });
    for (const [id, rows] of since) await giveBack(tx, { homeId: id, stays, kids: moved.homes.find(home => home.id === id)!.rows.members ?? [], rows, from: row.joined_at });
    // Who pays on the account that stayed, as before. A parent who left it since then stays off.
    const were = moved.parentsWere.filter(one => parents.some(now => now.guardianId === one.guardianId));
    await tx.query(`delete from guardian_families where family_id = $1 and guardian_id = any($2::uuid[])`, [stays, were.map(one => one.guardianId)]);
    await tx.query(`insert into guardian_families (family_id, guardian_id, role) select $1, v.id, v.role::guardian_role from unnest($2::uuid[], $3::text[]) as v(id, role)`, [stays, were.map(one => one.guardianId), were.map(one => one.role)]);
    await tx.query(`update families set geofence_checkin_opt_in = true where id = $1 and $2`, [stays, moved.stays.phoneCheckIn]);
    if (moved.stays.photoConsent) await tx.query(`update families set photo_consent = true, photo_consent_at = $2::timestamptz, photo_consent_by = $3 where id = $1 and not photo_consent`, [stays, moved.stays.consentAt, moved.stays.consentBy]);
    // Every photo is saved again, because the database works out from the family's answer who may see it.
    await tx.query(`update member_photos p set featured = p.featured or (p.id = any($1::uuid[]) and p.deleted_at is null and p.moderation_status = 'approved') from families f where f.id = p.family_id and f.photo_consent and f.id = any($2::uuid[])`, [moved.stays.featured, [stays, ...ids]]);
    for (const [table, marks] of [['payment_profiles', moved.before.profiles], ['payment_profile_links', moved.before.links]] as const) {
      await tx.query(`update ${table} x set is_default = v.on from unnest($1::uuid[], $2::boolean[]) as v(id, "on") where x.id = v.id and x.is_default <> v.on`, [Object.keys(marks), Object.values(marks)]);
    }
    const now = await billing(tx, [stays, ...ids], today);
    for (const bill of was.bills) if (cardKey(bill.method) !== cardKey(now.bills.find(one => one.scheduleId === bill.scheduleId)?.method ?? null)) throw TOO_LATE('A bill would go to another card.');
    if ([...was.lines.keys(), ...now.lines.keys()].some(key => was.lines.get(key) !== now.lines.get(key))) throw TOO_LATE('A payment was made since then, and a bill would change.');
    await tx.query(`update family_group_joins set undone_at = now(), undone_by = $2 where id = $1`, [joinId, actor.email]);
    return { status: 200, body: { state: 'undone' } };
  });
}

type Since = { payments: string[]; adjustments: string[]; receipts: string[] };

/**
 * What was paid, given back, or noted since the join, by the account it goes to. It goes with the
 * student, so that whoever paid keeps the record and the other home does not read it. When that cannot
 * be told, the undo is refused.
 */
async function paidSince(tx: Sql, input: { moved: Moved; stays: string; from: unknown }): Promise<Map<string, Since>> {
  const { moved, stays, from } = input;
  const out = new Map<string, Since>(moved.homes.map(home => [home.id, { payments: [], adjustments: [], receipts: [] }]));
  const homeOfStudent = (id: string) => moved.homes.find(home => home.rows.members?.includes(id))?.id ?? stays;
  const saved = (await tx.query(`select id::text as id, payment_profile_id, customer_profile_id, concat_ws('|', lower(brand), last4, exp_month, exp_year) as card from payment_profiles where family_id = $1`, [stays])).rows;
  const homeOfCard = (id: string) => moved.homes.find(home => home.rows.payment_profiles?.includes(id))?.id ?? stays;
  const rows = (await tx.query(
    `select p.payment_ref::text as ref, 'payments' as what, max(p.payment_profile_id) as profile, max(p.customer_profile_id) as customer,
            array_remove(array_agg(distinct x.id), null) as students
       from manual_payments p left join lateral (
         select p.member_id::text as id
         union select mm.member_id::text from membership_members mm where p.member_id is null and mm.membership_id = p.membership_id
         -- One order can be for students of both accounts, and the payment names only one of them.
         union select r.member_id::text from event_orders o join event_registrations r on r.order_id = o.id where p.claim_key is not null and o.claim_key = p.claim_key
       ) x on true
      where p.family_id = $1 and p.recorded_at >= $2 group by p.payment_ref
     union all select a.id::text, 'adjustments', null, null, array_remove(array[a.member_id::text], null) from account_adjustments a where a.family_id = $1 and a.created_at >= $2
     union all select r.id::text, 'receipts', null, null, array_remove(array[r.member_id::text], null) from receipts r where r.family_id = $1 and r.created_at >= $2`, [stays, from],
  )).rows;
  for (const row of rows) {
    const homes = uniq((row.students as string[]).map(homeOfStudent));
    if (homes.length > 1) throw TOO_LATE('One payment since then was for students of both accounts.');
    if (!homes.length) throw TOO_LATE('There is a payment since then that does not say which student it was for.');
    const card = saved.find(one => one.payment_profile_id === row.profile && one.customer_profile_id === row.customer);
    if (card && homeOfCard(card.id) !== homes[0] && !saved.some(one => homeOfCard(one.id) === homes[0] && one.card === card.card)) throw TOO_LATE('One payment since then was made with a card of the other account.');
    out.get(homes[0])?.[row.what as keyof Since].push(str(row.ref));
  }
  return out;
}

async function giveBack(tx: Sql, input: { homeId: string; stays: string; kids: string[]; rows: Since; from: unknown }): Promise<void> {
  const { homeId, stays, kids, rows, from } = input;
  await tx.query(`update manual_payments set family_id = $1 where payment_ref = any($2::uuid[]) and family_id = $3`, [homeId, rows.payments, stays]);
  await tx.query(`update account_adjustments set family_id = $1 where id = any($2::uuid[]) and family_id = $3`, [homeId, rows.adjustments, stays]);
  await tx.query(`update receipts set family_id = $1 where id = any($2::uuid[]) and family_id = $3`, [homeId, rows.receipts, stays]);
  // The credit is back on its own account by now. What was done with it since follows.
  await tx.query(`update tuition_credit_events e set family_id = $1 from tuition_credits c where c.id = e.credit_id and c.family_id = $1 and e.family_id = $2 and e.created_at >= $3`, [homeId, stays, from]);
  await tx.query(`update event_orders o set family_id = $1 where o.family_id = $2 and o.created_at >= $3 and exists (select 1 from event_registrations r where r.order_id = o.id and r.member_id = any($4::uuid[]))`, [homeId, stays, from, kids]);
}

/** One account opens again, with the rows that came from it and what its students got since. */
async function comeBack(tx: Sql, input: { home: MovedHome; stays: string; tables: Known; moved: Moved; actor: Actor }): Promise<void> {
  const { home, stays, tables, moved, actor } = input;
  const kids = home.rows.members ?? [];
  await tx.query(`update families set archived_at = null, merged_into = null where id = $1`, [home.id]);
  await tx.query(`update members set family_id = $1 where id = any($2::uuid[]) and family_id = $3`, [home.id, kids, stays]);
  await tx.query(
    `update memberships ms set family_id = $1 where ms.family_id = $3 and (ms.id = any($2::uuid[]) or exists (select 1 from membership_members mm where mm.membership_id = ms.id and mm.member_id = any($4::uuid[])))`,
    [home.id, home.rows.memberships ?? [], stays, kids],
  );
  await tx.query(`update member_contacts set member_id = null where id = any($1::uuid[]) and family_id = $2`, [[...home.pinned, ...moved.stays.pinned], stays]);
  for (const { table, key, member } of tables) {
    await tx.query(`update ${table} x set family_id = $1 where x.family_id = $3 and (x.${key}::text = any($2::text[])${member ? ' or x.member_id = any($4::uuid[])' : ''})`, [home.id, home.rows[table] ?? [], stays, ...(member ? [kids] : [])]);
  }
  if (tables.some(row => row.table === 'family_logins')) await peopleComeBack(tx, home, stays);
  await tx.query(`update families set billing_member_id = (select id from members where id = $2 and family_id = $1) where id = $1`, [home.id, home.billingMember]);
  // The parents who only came along leave again, except one who was on both.
  await tx.query(`delete from guardian_families where family_id = $1 and guardian_id = any($2::uuid[])`, [stays, moved.added.filter(id => home.guardians.some(row => row.guardianId === id))]);
  await tx.query(`insert into guardian_families (family_id, guardian_id, role) select $1, v.id, v.role::guardian_role from unnest($2::uuid[], $3::text[]) as v(id, role) on conflict do nothing`, [home.id, home.guardians.map(row => row.guardianId), home.guardians.map(row => row.role)]);
  await tx.query(
    `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent) values ($1, $2, 'staff', 'household.unmerge', 'family', $3::uuid, $3::uuid, 'householdId', $4, $3::uuid::text, false)`,
    [actor.email, actor.role, home.id, stays],
  );
}

// ---------------------------------------------------------------------------
// The page.
// ---------------------------------------------------------------------------

async function page(pool: SqlPool, actor: Actor): Promise<Answer> {
  const scan = await scanFamilies(pool);
  const students = studentsIn(scan);
  const homesOf = (ids: string[]) => ids.map(id => scan.homes.get(id)).filter((home): home is Home => !!home);
  const groups = scan.groups.map(group => ({ group, homes: homesOf(group.familyIds) })).filter(row => row.homes.every(home => sees(actor, home)));
  const marks = (await pool.query(MARKS)).rows.map(row => ({ row, homes: homesOf([row.a, row.b]) })).filter(one => one.homes.length === 2 && one.homes.every(home => sees(actor, home)));
  const joins = [];
  for (const row of (await pool.query(
    `select j.id::text as id, j.family_id::text as family_id, j.joined_by, j.joined_at, (j.joined_at + interval '${UNDO_DAYS} days') as until from family_group_joins j join families f on f.id = j.family_id
      where j.undone_at is null and j.joined_at > now() - interval '${UNDO_DAYS} days' and f.archived_at is null order by j.joined_at desc limit 100`,
  )).rows) {
    const [home] = homesOf([row.family_id]);
    if (home && sees(actor, home)) joins.push({ id: row.id, by: str(row.joined_by), on: chicagoToday(new Date(row.joined_at)), until: chicagoToday(new Date(row.until)), family: homeOut(actor, home) });
  }
  return {
    status: 200,
    body: {
      on: true, groups: groups.map(row => groupOut(actor, row.group, row.homes, students)), joins,
      notFamily: marks.map(({ row, homes }) => ({ id: row.id, by: str(row.made_by), on: chicagoToday(new Date(row.made_at)), families: homes.map(home => homeOut(actor, home)) })),
    },
  };
}

export async function handleFamilyGroups(input: { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Row; pool: SqlPool; env?: RegistrationBillingEnv }): Promise<Answer> {
  const { parts, actor, pool, body, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  const on = await featureOn(pool, 'family_groups');
  // The page is for the people who may decide. Everybody else has no menu line for it.
  if (parts.length === 3 && !isLead(actor)) return { status: 200, body: { on: false } };
  if (parts.length === 3) return !on || input.search.get('quick') === '1' ? { status: 200, body: { on } } : page(pool, actor);
  if (!on) throw notFound();
  if (!isLead(actor)) throw new CrmError(403, 'forbidden', 'Only an owner or a school lead can group families.');
  if (parts[3] === 'check') return check(pool, actor, body, env);
  if (parts[3] === 'join') return join(pool, actor, body, env);
  if (parts[3] === 'not-family') return notFamily(pool, actor, body);
  if (parts[3] === 'look-again') return lookAgain(pool, actor, body);
  return undo(pool, actor, body);
}
