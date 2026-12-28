/**
 * Family referral links: what staff, owners, and families can open.
 *
 *   GET  /v1/public/referral-link            is it on? Never takes a code.
 *   GET  /v1/me/referral-link                the family's own card. Never makes a code.
 *   POST /v1/me/referral-link                "Get my link".
 *   GET  /v1/family-referrals                the staff list, by tab.
 *   GET  /v1/family-referrals/settings       the switch, and what turning it off would undo.
 *   POST /v1/family-referrals/settings       { on } Owners only.
 *   GET  /v1/family-referrals/search?q=      families that can be picked as the sender.
 *   GET  /v1/family-referrals/suggest?leadId=&requestId=&email=&phone=   who sent this new family, before it is enrolled.
 *   GET  /v1/family-referrals/family?familyId= | memberId=   one family: who sent them, their link, and whom they sent.
 *   GET  /v1/family-referrals/students?id=   the sending family's students whose tuition can be the free one.
 *   POST /v1/family-referrals/link           { familyId } makes the family's link, for a printed QR code.
 *   POST /v1/family-referrals/sent-by        { familyId | leadId, referrerFamilyId | null, reason }
 *   POST /v1/family-referrals/:id/confirm | decline | student | seen     confirm: { question } the one that was on screen.
 *
 * While the switch is off the public and family addresses answer 404, the staff pages say only that
 * it is off, and no button does anything. A family is named only to staff who can see one of its schools.
 */
import { canSeeLocation, canSeeMoney, assertStaff, type Actor } from './auth.ts';
import { cadenceOf } from './billing-plan.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { familyReach } from './family-reach.ts';
import {
  assertOwner, contactsOf, daysText, familyOfCode, isReferralSchool, joinedOn, lockAward, manyMonths, moveAward, note, openReferrals, openRewards, placeFor, referralSetting, refusal,
  REFERRAL_SCHOOLS, reviewAward, rewardForFamily, saveAward, staffSaid, takeBack, trainsHere, turnReferrals, type AwardRow, type AwardStatus,
} from './family-referrals.ts';
import { payerOf, paysSome, type PayerScope } from './payer-scope.ts';
import { schoolName } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { assertUuid, withTx, type Sql, type SqlPool } from './query.ts';
import { mintReferralCode } from './referral-bonus.ts';
import { isOwnerActor } from './staff-access.ts';
import { canEnroll, platformRoleOf } from './scope.ts';
import { formatMoney } from './transactional.ts';

type DispatchResult = { status: number; body: unknown };

const BASE = 'family-referrals';
const ACTIONS = ['confirm', 'decline', 'student', 'seen'];
const HIDDEN = () => new CrmError(404, 'not_found', 'Not found.');
const isId = (value: unknown) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value || ''));

export const isPublicReferralLinkPath = (parts: string[]) => parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'referral-link' && parts.length === 3;
export const isFamilyReferralPath = (parts: string[]) => parts[0] === 'v1' && ((parts[1] === 'me' && parts[2] === 'referral-link' && parts.length === 3) || parts[1] === BASE);

export async function publicReferralLink(pool: SqlPool, method: string): Promise<DispatchResult> {
  if (method !== 'GET' || !(await referralSetting(pool)).on) throw HIDDEN();
  return { status: 200, body: { on: true } };
}

export async function handleFamilyReferrals(ctx: { method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; now?: Date }): Promise<DispatchResult> {
  const { method, parts, search, actor, body, pool } = ctx;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (parts[1] === 'me') return familyCard(pool, actor, method);
  assertStaff(actor);
  if (!canEnroll(platformRoleOf(actor))) throw new CrmError(403, 'forbidden', 'The front desk or a school lead can open referrals.');
  const [, , id, action] = parts;
  if (id === 'settings' && parts.length === 3) {
    if (method === 'POST') {
      assertOwner(actor);
      if (typeof body.on !== 'boolean') throw new CrmError(400, 'bad_switch', 'Choose on or off.');
      await turnReferrals(pool, actor, body.on, ctx.now);
    } else if (method !== 'GET') throw HIDDEN();
    const setting = await referralSetting(pool);
    const open = setting.on && isOwnerActor(actor) ? await openRewards(pool) : null;
    return { status: 200, body: { on: setting.on, startsOn: setting.startsOn, contestUntil: setting.contestUntil, canChange: isOwnerActor(actor), open, charged: false, sent: false } };
  }
  const setting = await referralSetting(pool);
  if (method === 'GET') {
    if (!setting.on) return { status: 200, body: { on: false } };
    if (parts.length === 2) return list(pool, actor, search);
    if (id === 'search' && parts.length === 3) return findFamilies(pool, actor, String(search.get('q') || ''));
    if (id === 'suggest' && parts.length === 3) return suggest(pool, actor, search);
    if (id === 'students' && parts.length === 3) return students(pool, actor, String(search.get('id') || ''));
    if (id === 'family' && parts.length === 3) return oneFamily(pool, actor, await familyAsked(pool, search));
    throw HIDDEN();
  }
  if (method !== 'POST') throw HIDDEN();
  if (!setting.on) throw off();
  if (id === 'link' && parts.length === 3) return staffLink(pool, actor, body);
  if (id === 'sent-by' && parts.length === 3) return sentBy(pool, actor, body, ctx.now);
  if (isId(id) && ACTIONS.includes(action) && parts.length === 4) return decide(pool, actor, id, action, body, ctx.now);
  throw HIDDEN();
}

const off = () => new CrmError(409, 'off', 'Family referral links are off. Nothing was changed.');

// ---------------------------------------------------------------------------
// The family's own card.
// ---------------------------------------------------------------------------

const COUNT = ['no', 'one', 'two', 'three', 'four'];
const nextPayments = (n: number) => (n === 1 ? 'your next tuition payment is free' : `your next ${COUNT[n]} tuition payments are free`);

/** `oneMonth`: they pay for 6 months or a year at once, so the next payment is not free, only one month of it. */
export const cardWords = (payments: number, oneMonth: boolean) => ({
  title: 'Give a friend a free class',
  text: `When a new student joins LVLUP with your link and their first tuition payment goes through, ${oneMonth ? 'one month of your tuition is free. It comes off your next tuition payment' : nextPayments(payments)}.`,
});

/**
 * One of the actor's families that has LVLUP lessons now. The card says when tuition is due, so like
 * the billing pages it is for parents. A student who signs in as themselves sees it when nobody else is
 * the parent: no parent on the account can sign in, or the parent on it is that same person. Somebody a
 * parent gave a sign-in to (family-logins.ts) does not get it. They are told so with a code of its own:
 * the website then shows no card at all, where a plain "not found" keeps the one from before.
 */
async function lvlupFamily(pool: SqlPool, actor: Actor): Promise<string> {
  if (actor.role !== 'guardian' && actor.role !== 'member') throw HIDDEN();
  let parents = false;
  for (const id of actor.familyIds || []) if (await trainsHere(pool, id)) {
    if (actor.role === 'guardian' ? (await familyReach(pool, actor, id)).as === 'parent' : await ownAccount(pool, actor, id)) return id;
    parents = true;
  }
  throw parents ? new CrmError(404, 'parents_only', 'Only a parent on the account gets a link.') : HIDDEN();
}
async function ownAccount(pool: SqlPool, actor: Actor, familyId: string): Promise<boolean> {
  return (await pool.query(
    `select exists (select 1 from members m where m.family_id = $1 and lower(btrim(m.email)) = $2 and not exists (
       select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id
        where gf.family_id = $1 and g.email like '%@%' and g.email not like '%@placeholder.invalid'
          and (lower(btrim(g.first_name)), lower(btrim(g.last_name))) is distinct from (lower(btrim(m.first_name)), lower(btrim(m.last_name))))) as own`,
    [familyId, String(actor.email || '').trim().toLowerCase()],
  )).rows[0].own === true;
}

async function familyCard(pool: SqlPool, actor: Actor, method: string): Promise<DispatchResult> {
  if (method !== 'GET' && method !== 'POST') throw HIDDEN();
  if (!(await referralSetting(pool)).on) throw HIDDEN();
  const familyId = await lvlupFamily(pool, actor);
  if (method === 'POST') {
    if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
    await makeLink(pool, familyId, String(actor.email || 'family'));
  }
  const { payments, oneMonth } = await rewardForFamily(pool, familyId);
  return { status: 200, body: { on: true, ...cardWords(payments, oneMonth), payments, canMake: !actor.viewAs, link: await linkOf(pool, familyId), friends: await friendsOf(pool, familyId, await payerOf(pool as unknown as Queryable, actor, familyId)) } };
}

const linkFor = (code: string) => ({ code, url: `https://lvlupma.com/r/${code}`, show: `lvlupma.com/r/${code}`, qr: `HTTPS://LVLUPMA.COM/R/${code}` });

async function linkOf(conn: Pick<Sql, 'query'>, familyId: string) {
  const row = (await conn.query(`select code from referral_codes where family_id = $1 and active order by (member_id is null) desc, created_at, id limit 1`, [familyId])).rows[0];
  return row ? linkFor(String(row.code)) : null;
}

async function makeLink(pool: SqlPool, familyId: string, by: string) {
  const had = await linkOf(pool, familyId);
  if (had) return had;
  return withTx(pool, async client => {
    const at = (await client.query(`select location_id from memberships where family_id = $1 and location_id = any($2::text[]) order by (status = 'active') desc, started_on desc, id limit 1`, [familyId, REFERRAL_SCHOOLS])).rows[0];
    if (!at) throw HIDDEN();
    const { code, made } = await mintReferralCode(client as never, { familyId, memberId: null, locationId: String(at.location_id) });
    if (made) await note(client, { familyId, action: 'link_made', by, locationId: String(at.location_id) });
    return linkFor(String(code.code));
  });
}

type FreeRow = { memberIds?: string[]; slot: number; dueOn: string; usedOn: string | null; cents: number; state: string; scheduleId: string; cadence: string | null };
/** SQL: the free payments of award `a`, each with how often its bill comes. */
const FREE = `coalesce((select json_agg(json_build_object('slot', p.slot, 'dueOn', p.due_on, 'usedOn', p.used_on, 'cents', p.cents, 'state', p.state, 'scheduleId', p.schedule_id, 'cadence', s.billing_cadence,
    'memberIds', array(select mm.member_id::text from membership_members mm where mm.membership_id = s.membership_id order by 1)) order by p.slot)
  from family_referral_payments p join imported_billing_schedules s on s.id = p.schedule_id where p.award_id = a.id and p.state <> 'canceled'), '[]'::json)`;
/** Only one month of a bill for 6 months or a year. */
const partOfBill = (row: FreeRow) => manyMonths(cadenceOf(row.cadence));
const dollars = (cents: number) => formatMoney(cents).replace(/\.00$/, '');

/**
 * Nothing here names the friend, their school, their program, or their payment. Where two parents each
 * pay a part, or did, no amount is told, because it would be the whole bill's. A parent who pays nothing
 * of the free one only learns that there is one: its day is the other parent's.
 */
export function friendStep(status: AwardStatus, worth: { payments: number; oneMonth: boolean }, free: FreeRow[], scope?: PayerScope): { step: string; text: string; on: string | null } {
  if (scope?.separate && free.length && !free.some(row => paysSome(scope, row.memberIds || [], row.cents, row.dueOn))) return { step: 'earned', text: 'Your family earned a free payment', on: null };
  if (scope?.separate) free = free.filter(row => paysSome(scope, row.memberIds || [], row.cents, row.dueOn));
  const placed = free.filter(row => row.state === 'placed').sort((a, b) => a.dueOn.localeCompare(b.dueOn));
  const used = free.filter(row => row.state === 'used').map(row => row.usedOn || row.dueOn).sort();
  if (status === 'waiting' || status === 'check') return { step: 'joined', text: 'A friend joined', on: null };
  if (status === 'earned' && !used.length) return { step: 'earned', text: worth.payments > 1 ? `Your ${worth.payments} free payments are on the way` : worth.oneMonth ? 'Your free month is on the way' : 'Your free payment is on the way', on: null };
  if (placed.length) {
    const whole = placed.filter(row => !partOfBill(row)).map(row => row.dueOn);
    const text = [...placed.filter(partOfBill).map(row => (scope?.split ? `Part of your tuition on ${daysText([row.dueOn])} is free` : `${dollars(row.cents)} comes off your tuition on ${daysText([row.dueOn])}`)), ...(whole.length ? [`Your tuition on ${daysText(whole)} is free`] : [])].join('. ');
    return { step: 'placed', text, on: placed[0].dueOn };
  }
  if (used.length) return { step: 'used', text: `Used on ${daysText(used)}`, on: used.at(-1)! };
  return { step: 'none', text: 'No reward for this one. Questions? Ask your school.', on: null };
}

async function friendsOf(pool: SqlPool, familyId: string, scope: PayerScope) {
  const setting = await referralSetting(pool);
  const awards = (await pool.query(
    `select a.id::text as id, a.status, a.payments_count, (a.created_at at time zone 'America/Chicago')::date::text as joined_on, a.created_at,
            ${FREE} as free
       from family_referral_awards a where a.referrer_family_id = $1 order by a.created_at desc, a.id limit 50`, [familyId],
  )).rows;
  const worth = await rewardForFamily(pool, familyId);
  const joined = awards.map(row => {
    const step = friendStep(row.status as AwardStatus, { ...worth, payments: Number(row.payments_count) || worth.payments }, row.free as FreeRow[], scope);
    return { at: new Date(row.created_at as string).toISOString(), id: String(row.id), ...step, on: step.on || String(row.joined_on) };
  });
  // Booked, and nothing is known to have come of it. Two children of one friend are one line. It stays like this for
  // somebody who was a member already, so a family cannot find out who is by typing an email with its own link.
  const booked = (await pool.query(
    `select (array_agg(r.id::text order by r.created_at))[1] as id, min(r.created_at) as at, (min(r.created_at) at time zone 'America/Chicago')::date::text as day
       from referrals r left join leads l on l.id = r.referred_lead_id
      where r.referrer_family_id = $1 and r.created_at >= $2::timestamptz and r.status not in ('rejected', 'expired', 'voided') and r.location_id = any($3::text[])
        and not exists (select 1 from family_referral_awards a left join guardian_families gf on gf.family_id = a.new_family_id left join guardians g on g.id = gf.guardian_id
                         where a.referral_id = r.id or (a.referrer_family_id = $1 and (a.new_family_id = (select family_id from members where id = l.converted_member_id)
                            or (lower(btrim(g.email)) in (lower(btrim(l.email)), lower(btrim(r.referred_email))) and g.email like '%@%'))))
      group by coalesce(lower(btrim(l.email)), lower(btrim(r.referred_email)), r.id::text) order by 2 desc limit 50`, [familyId, setting.startsAt, REFERRAL_SCHOOLS],
  )).rows.map(row => ({ at: new Date(row.at as string).toISOString(), id: String(row.id), step: 'booked', text: 'A friend booked a free class', on: String(row.day) }));
  return [...joined, ...booked].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50).map(({ id, step, text, on }) => ({ id, step, text, on }));
}

// ---------------------------------------------------------------------------
// Staff: who is who, and what they may see.
// ---------------------------------------------------------------------------

type FamilyInfo = { id: string; name: string; students: string; schools: string[]; memberId: string | null };

async function familiesInfo(conn: Pick<Sql, 'query'>, ids: Array<string | null>): Promise<Map<string, FamilyInfo>> {
  const rows = (await conn.query(
    `select f.id::text as id,
            coalesce((select btrim(concat_ws(' ', g.first_name, g.last_name)) from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = f.id order by (gf.role = 'payer') desc, g.created_at, g.id limit 1), '') as guardian,
            coalesce(f.display_name, '') as family,
            coalesce((select json_agg(json_build_object('id', m.id, 'first', m.first_name, 'school', m.location_id,
                'live', exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id where mm.member_id = m.id and ms.status::text in ('active', 'hold', 'pending_cancel', 'past_due'))) order by m.created_at, m.id)
              from members m where m.family_id = f.id), '[]'::json) as students
       from families f where f.id = any($1::uuid[])`, [[...new Set(ids.filter(Boolean))]],
  )).rows;
  return new Map(rows.map(row => {
    const all = row.students as Array<{ id: string; first: string; school: string; live: boolean }>;
    const live = all.filter(one => one.live);
    const students = (live.length ? live : all).filter(one => isReferralSchool(one.school));
    return [String(row.id), {
      id: String(row.id), name: String(row.guardian || row.family || 'A family'), students: students.map(one => one.first).filter(Boolean).join(', '),
      schools: [...new Set(students.map(one => one.school))], memberId: students[0]?.id || null,
    }];
  }));
}

const sees = (actor: Actor, info: FamilyInfo | undefined) => !!info && info.schools.some(school => canSeeLocation(actor, school));

/** A family at a school this login does not cover is "A family at Verona". */
function shown(actor: Actor, info: FamilyInfo | undefined) {
  if (!info) return null;
  const schools = info.schools.map(id => schoolName(id));
  if (!sees(actor, info)) return { familyId: null, memberId: null, name: `A family at ${schools[0] || 'another school'}`, students: '', school: schools.join(', ') };
  return { familyId: info.id, memberId: info.memberId, name: info.name, students: info.students, school: schools.join(', ') };
}

const TABS: Record<string, (row: Row) => boolean> = {
  check: row => row.status === 'check' || !!row.look,
  waiting: row => row.status === 'waiting',
  coming: row => row.status === 'earned' || row.status === 'placed',
  used: row => row.status === 'used',
  all: () => true,
};

/** Why a person has to look, was turned down, or was taken back. Whole sentences: the page shows them as they are. */
export const REASONS: Record<string, string> = {
  two_senders: 'Two families may have sent them. Choose one.',
  returns_off: 'They paid from a bank account, and the check for returned bank payments is off. Make sure that the payment stayed.',
  untied: 'A tuition payment is recorded, but it is not matched to a tuition bill.',
  gymdesk: 'Their first tuition was paid in GymDesk. Make sure that it went through, and that GymDesk did not already give a free month.',
  maybe_former: 'Someone with this email was a member before. Is this a new family?',
  same_student: 'A student with the same name was here before, or trains with the family that sent them. Is this a new student?',
  own_family: 'Staff saved this about their own family. Someone else has to check it.',
  same_card: 'Another family here has a card or bank account that looks the same. Is this a new family?',
  same_contact: 'The phone or email on their free class booking belongs to another family here. Is this a new family?',
  same_parent: 'Another family here has someone with the same name as this parent. Is this a new family?',
  part_back: 'Part of their first tuition payment already went back. Should it still count?',
  contest: 'They joined during the Holiday Referral Contest. Already counted in the contest?',
  switched_off: 'Referral links were turned off before this was used.',
  credit_canceled: 'Someone canceled the free payment on the profile.',
  self_referral: 'It is the same family: same email, phone, or card.',
  former_member: 'They were members before, so this is not a new family.',
  already_rewarded: 'This new family already earned someone a free payment.',
  referrer_left: 'The family that sent them has no LVLUP membership any more.',
  money_back: 'The first payment was refunded or came back. If they pay again, the free payment comes back too.',
  staff: 'Staff declined it.',
  nobody: 'Staff said that nobody sent them.',
};
export const LOOKS: Record<string, string> = {
  part_refunded: 'Part of the new family’s first payment was refunded. The free payment stays.',
  used_money_back: 'The new family’s first payment was refunded after the free payment was used. The family that sent them keeps it, and nobody is charged.',
  used_referrer_left: 'The family that sent them left after using part of it. What was used stays used.',
};

type Row = {
  id: string; status: AwardStatus; reason: string | null; question: string | null; look: string | null; source: string; locationId: string; referrerId: string | null; newId: string; createdAt: string; sentOn: string;
  paidOn: string | null; clearsOn: string | null; payments: number | null; scheduleId: string | null; free: FreeRow[];
};

async function awardRows(conn: Pick<Sql, 'query'>, where: string, params: unknown[]): Promise<Row[]> {
  return (await conn.query(
    `select a.id::text as id, a.status, a.reason, a.question, a.look, a.source, a.location_id, a.referrer_family_id::text as referrer, a.new_family_id::text as new_family, a.created_at, a.sent_on::text as sent_on,
            a.first_paid_on::text as paid_on, a.clears_on::text as clears_on, a.payments_count, a.chosen_schedule_id::text as chosen,
            ${FREE} as free
       from family_referral_awards a where ${where} order by a.created_at desc, a.id limit 1000`, params,
  )).rows.map(row => ({
    id: String(row.id), status: row.status as AwardStatus, reason: row.reason == null ? null : String(row.reason), question: row.question == null ? null : String(row.question), look: row.look == null ? null : String(row.look), source: String(row.source), locationId: String(row.location_id),
    referrerId: row.referrer == null ? null : String(row.referrer), newId: String(row.new_family), createdAt: new Date(row.created_at as string).toISOString(), sentOn: String(row.sent_on), paidOn: row.paid_on == null ? null : String(row.paid_on),
    clearsOn: row.clears_on == null ? null : String(row.clears_on), payments: row.payments_count == null ? null : Number(row.payments_count), scheduleId: row.chosen == null ? null : String(row.chosen), free: row.free as FreeRow[],
  }));
}

/** The other family that a question is about. */
const likeOf = (row: Row): string | null => (row.status === 'check' && /^same_\w+:[0-9a-f-]{36}$/.exec(row.question || '') ? row.question!.split(':')[1] : null);
const familiesOf = (rows: Row[]) => rows.flatMap(row => [row.referrerId, row.newId, likeOf(row)]);

const visible = (actor: Actor, row: Row, info: Map<string, FamilyInfo>) => canSeeLocation(actor, row.locationId) || sees(actor, info.get(row.referrerId || ''));

function firstPaymentWords(row: Row, today: string): string {
  if (!row.paidOn) return 'Not yet';
  if (row.status === 'waiting') return row.clearsOn && row.clearsOn > today ? `Paid ${daysText([row.paidOn])}, counts on ${daysText([row.clearsOn])}` : `Part of it is paid, or its bill is not closed`;
  return `Paid ${daysText([row.paidOn])}`;
}

function staffRow(actor: Actor, row: Row, info: Map<string, FamilyInfo>, today: string) {
  const from = info.get(row.referrerId || '');
  const money = (from?.schools || []).some(school => canSeeMoney(actor, school));
  const used = row.free.some(one => one.state === 'used');
  return {
    id: row.id, status: row.status, needsLook: TABS.check(row), why: row.look ? LOOKS[row.look] || null : row.reason ? REASONS[row.reason] || row.reason : null, question: row.status === 'check' ? row.question || row.reason : null, like: shown(actor, info.get(likeOf(row) || '')), seenOnly: row.status !== 'check' && !!row.look,
    from: shown(actor, from), to: shown(actor, info.get(row.newId)), school: schoolName(row.locationId), staffPicked: row.source === 'staff', joinedOn: chicagoToday(new Date(row.createdAt)),
    firstPayment: firstPaymentWords(row, today), payments: row.payments,
    free: row.free.map(one => ({ dueOn: one.dueOn, day: daysText([one.usedOn || one.dueOn]), used: one.state === 'used', oneMonth: partOfBill(one), ...(money ? { cents: one.cents } : {}) })),
    can: {
      confirm: row.status === 'check' && !!row.referrerId,
      decline: !['declined', 'used', 'taken_back'].includes(row.status),
      sender: !used || isOwnerActor(actor),
      student: !!from && sees(actor, from) && ['earned', 'placed'].includes(row.status),
      seen: !!row.look,
    },
  };
}

async function list(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  const tab = search.get('tab') || 'check';
  if (!TABS[tab]) throw new CrmError(400, 'bad_tab', 'Choose a list.');
  const school = search.get('locationId') || '';
  if (school && !canSeeLocation(actor, school)) throw HIDDEN();
  const rows = await awardRows(pool, 'true', []);
  const info = await familiesInfo(pool, familiesOf(rows));
  const mine = rows.filter(row => visible(actor, row, info) && (!school || row.locationId === school || info.get(row.referrerId || '')?.schools.includes(school)));
  const today = chicagoToday();
  const schools = REFERRAL_SCHOOLS.filter(id => canSeeLocation(actor, id) && (!school || id === school));
  const moneyAt = schools.filter(id => canSeeMoney(actor, id));
  // Free tuition is not money that came in. It is counted here and nowhere else.
  const given = moneyAt.length ? Number((await pool.query(
    `select coalesce(sum(p.cents), 0)::int as cents from family_referral_payments p join imported_billing_schedules s on s.id = p.schedule_id
      where p.state = 'used' and s.location_id = any($1::text[]) and p.used_on >= date_trunc('year', $2::date)`, [moneyAt, today])).rows[0].cents) : null;
  return {
    status: 200,
    body: {
      on: true, tab, counts: Object.fromEntries(Object.entries(TABS).map(([name, test]) => [name, mine.filter(test).length])),
      rows: mine.filter(TABS[tab]).slice(0, 200).map(row => staffRow(actor, row, info, today)), givenCents: given, charged: false,
    },
  };
}

/** Families with LVLUP lessons at a school this login covers. */
async function findFamilies(pool: SqlPool, actor: Actor, q: string): Promise<DispatchResult> {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
  if (words.join('').length < 2) return { status: 200, body: { on: true, families: [] } };
  const schools = REFERRAL_SCHOOLS.filter(id => canSeeLocation(actor, id));
  const ids = (await pool.query(
    `select f.id::text as id from families f
      where exists (select 1 from memberships ms where ms.family_id = f.id and ms.location_id = any($1::text[]) and ms.status::text in ('active', 'hold', 'pending_cancel', 'past_due'))
        and (select bool_and(strpos(lower(concat_ws(' ', f.display_name,
              (select string_agg(concat_ws(' ', g.first_name, g.last_name, g.email), ' ') from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = f.id),
              (select string_agg(concat_ws(' ', m.first_name, m.last_name), ' ') from members m where m.family_id = f.id))), w) > 0) from unnest($2::text[]) w)
      order by f.display_name, f.id limit 12`, [schools, words],
  )).rows.map(row => String(row.id));
  const info = await familiesInfo(pool, ids);
  return { status: 200, body: { on: true, families: ids.map(id => shown(actor, info.get(id))).filter(row => row?.familyId) } };
}

/** Who the link says sent this new family. The enrollment saves it by itself when staff leave it alone. */
async function suggest(pool: SqlPool, actor: Actor, search: URLSearchParams): Promise<DispatchResult> {
  const leadId = isId(search.get('leadId')) ? String(search.get('leadId')) : '';
  const lead = leadId ? (await pool.query(`select location_id, email, phone from leads where id = $1`, [leadId])).rows[0] : null;
  if (leadId && (!lead || !canSeeLocation(actor, String(lead.location_id)))) throw HIDDEN();
  const contacts = await contactsOf(pool, null, { email: String(lead?.email || search.get('email') || ''), phone: String(lead?.phone || search.get('phone') || '') });
  const none = { status: 200, body: { on: true, sentBy: null, nobody: false, two: false } };
  // The form a family filled in on the website keeps the code of its link.
  const requestId = isId(search.get('requestId')) ? String(search.get('requestId')) : '';
  const request = requestId ? (await pool.query(
    `select r.location_id, c.family_id::text as family from enrollment_requests r left join referral_codes c on c.code = r.children->0->>'referral' and c.active where r.id = $1`, [requestId])).rows[0] : null;
  if (requestId && (!request || !canSeeLocation(actor, String(request.location_id)))) throw HIDDEN();
  const byForm = request?.family ? [String(request.family)] : [];
  if (!leadId && !requestId && !contacts.emails.length && !contacts.phones.length) return none;
  const said = await staffSaid(pool, leadId ? [leadId] : [], null);
  if (said === 'nobody') return { status: 200, body: { on: true, sentBy: null, nobody: true, two: false } };
  const setting = await referralSetting(pool);
  const senders = said ? [said] : [...new Set([...byForm, ...(await openReferrals(pool, { leadIds: leadId ? [leadId] : [], memberId: null }, contacts, setting.startsAt!)).map(row => row.familyId)])];
  if (!senders.length) return none;
  if (senders.length > 1) return { status: 200, body: { on: true, sentBy: null, nobody: false, two: true } };
  return { status: 200, body: { on: true, sentBy: shown(actor, (await familiesInfo(pool, senders)).get(senders[0])), nobody: false, two: false } };
}

/** A family by its own number, or by one of its students. */
async function familyAsked(pool: SqlPool, search: URLSearchParams): Promise<string> {
  const memberId = search.get('memberId');
  if (!memberId) return String(search.get('familyId') || '');
  return String((await pool.query(`select family_id::text as id from members where id = $1`, [assertUuid(memberId)])).rows[0]?.id || '');
}

async function oneFamily(pool: SqlPool, actor: Actor, familyId: string): Promise<DispatchResult> {
  assertUuid(familyId);
  const self = (await familiesInfo(pool, [familyId])).get(familyId);
  if (!sees(actor, self)) throw HIDDEN();
  const rows = await awardRows(pool, '(a.referrer_family_id = $1 or a.new_family_id = $1)', [familyId]);
  const info = await familiesInfo(pool, familiesOf(rows));
  const today = chicagoToday();
  const came = rows.find(row => row.newId === familyId && row.status !== 'declined') || rows.find(row => row.newId === familyId);
  const history = (await pool.query(
    `select c.action, c.why, c.by_email, (c.created_at at time zone 'America/Chicago')::date::text as day from family_referral_changes c
      where c.family_id = $1 or c.award_id = any($2::uuid[]) order by c.created_at desc, c.id limit 30`, [familyId, rows.map(row => row.id)],
  )).rows.filter(row => HISTORY[String(row.action)]).map(row => ({ text: HISTORY[String(row.action)], why: String(row.why || ''), by: String(row.by_email).startsWith('system:') ? '' : String(row.by_email), day: daysText([String(row.day)]) }));
  return {
    status: 200,
    body: {
      on: true, familyId, trains: await trainsHere(pool, familyId), payments: (await rewardForFamily(pool, familyId)).payments, link: await linkOf(pool, familyId),
      sentBy: came ? staffRow(actor, came, info, today) : null, sent: rows.filter(row => row.referrerId === familyId).map(row => staffRow(actor, row, info, today)), history,
    },
  };
}

const HISTORY: Record<string, string> = {
  link_made: 'Link made', linked: 'Joined with a referral', sent_by: 'Changed who sent them', sent_by_nobody: 'Nobody sent them', earned: 'Free payment earned', free_payment: 'Free payment put on a bill',
  used: 'Free payment used', taken_back: 'Free payment taken back', declined: 'Declined', check: 'Needs a look', confirmed: 'Checked by staff', sender_confirmed: 'Checked by someone else', student: 'Moved to another student', price_changed: 'The price changed',
};

// ---------------------------------------------------------------------------
// Staff: buttons.
// ---------------------------------------------------------------------------

function reasonOf(body: Record<string, unknown>): string {
  const why = String(body.reason || '').trim().slice(0, 300);
  if (why.length < 3) throw new CrmError(400, 'reason_required', 'Write a short reason.');
  return why;
}

/** Staff cannot use their own family's code for somebody else. Says nothing while the switch is off. */
export async function refuseOwnCode(client: Sql, actor: Actor, code: unknown): Promise<void> {
  if (code && (await referralSetting(client)).on) await assertNotOwn(client, actor, [await familyOfCode(client, code)]);
}

/** Nobody decides about money for their own family. */
async function assertNotOwn(conn: Pick<Sql, 'query'>, actor: Actor, familyIds: Array<string | null>): Promise<void> {
  if (isOwnerActor(actor)) return;
  const email = String(actor.email || '').trim().toLowerCase();
  for (const id of familyIds) if (id && (await contactsOf(conn, id)).emails.includes(email)) throw ownFamily();
}
const ownFamily = () => new CrmError(403, 'own_family', 'This is about your own family. Ask someone else to do it.');

async function staffLink(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<DispatchResult> {
  const familyId = assertUuid(String(body.familyId || ''));
  if (!sees(actor, (await familiesInfo(pool, [familyId])).get(familyId))) throw HIDDEN();
  if (!await trainsHere(pool, familyId)) throw new CrmError(409, 'not_training', 'This family has no LVLUP membership now.');
  return { status: 200, body: { link: await makeLink(pool, familyId, actor.email), sent: false } };
}

/** The sender staff picked on the enrollment form. Undefined when they left it alone, so the link counts. */
export async function senderPicked(client: Sql, actor: Actor, raw: unknown): Promise<string | undefined> {
  if (raw === 'nobody') return 'nobody';
  if (!isId(raw) || !(await referralSetting(client)).on) return undefined;
  const id = String(raw).toLowerCase();
  return sees(actor, (await familiesInfo(client, [id])).get(id)) && await trainsHere(client, id) ? id : undefined;
}

async function sentBy(pool: SqlPool, actor: Actor, body: Record<string, unknown>, now = new Date()): Promise<DispatchResult> {
  const why = reasonOf(body);
  const nobody = body.referrerFamilyId == null || body.referrerFamilyId === '';
  const to = nobody ? null : assertUuid(String(body.referrerFamilyId));
  if (to) {
    if (!sees(actor, (await familiesInfo(pool, [to])).get(to))) throw HIDDEN();
    if (!await trainsHere(pool, to)) throw new CrmError(409, 'not_training', 'That family has no LVLUP membership now.');
  }
  if (body.leadId) {
    const leadId = assertUuid(String(body.leadId));
    const lead = (await pool.query(`select location_id, email, phone from leads where id = $1`, [leadId])).rows[0];
    if (!lead || !canSeeLocation(actor, String(lead.location_id))) throw HIDDEN();
    if (!isReferralSchool(lead.location_id)) throw new CrmError(409, 'not_lvlup', 'Referral links are for LVLUP schools.');
    await assertNotOwn(pool, actor, [to]);
    if (!isOwnerActor(actor) && String(lead.email || '').trim().toLowerCase() === String(actor.email || '').trim().toLowerCase()) throw ownFamily();
    await withTx(pool, client => note(client, { leadId, action: nobody ? 'sent_by_nobody' : 'sent_by', after: { referrerFamilyId: to }, why, by: actor.email, locationId: String(lead.location_id) }));
    return { status: 200, body: { saved: true, charged: false, sent: false } };
  }
  const familyId = assertUuid(String(body.familyId || ''));
  const info = (await familiesInfo(pool, [familyId])).get(familyId);
  if (!sees(actor, info)) throw HIDDEN();
  await assertNotOwn(pool, actor, [familyId, to]);
  const today = chicagoToday(now);
  const touched = new Set<string>();
  await withTx(pool, async client => {
    await client.query(`select pg_advisory_xact_lock_shared(hashtext('family-referrals'))`);
    const setting = await referralSetting(client);
    if (!setting.on) throw off();
    // The new family first, so two people cannot save two senders. Then every family the award touches, in one order.
    const had = (await client.query(`select id::text as id, referrer_family_id::text as referrer from family_referral_awards where new_family_id = $1 order by (status = 'declined'), created_at desc limit 1`, [familyId])).rows[0];
    for (const id of [...new Set([familyId, to, had?.referrer ? String(had.referrer) : null].filter(Boolean) as string[])].sort()) await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`family-referral:${id}`]);
    const held = had ? await lockAward(client, String(had.id)) : null;
    const award = held?.award || null;
    const usedAny = award ? !!(await client.query(`select 1 from family_referral_payments where award_id = $1 and state = 'used' limit 1`, [award.id])).rowCount : false;
    if (usedAny && !isOwnerActor(actor)) throw new CrmError(403, 'owner_only', 'A free payment was already used. Only an owner can change who sent them.');
    const contacts = await contactsOf(client, familyId);
    if (to) {
      const no = await refusal(client, { referrerFamilyId: to, newFamilyId: familyId, contacts });
      if (no) throw new CrmError(409, 'same_family', 'That is the same family: same email, phone, or card.');
    }
    if (award?.referrerFamilyId) touched.add(award.referrerFamilyId);
    if (to) touched.add(to);
    if (nobody) {
      if (award && award.status !== 'declined') await takeBack(client, award, 'nobody', why, actor.email, 'declined');
      await note(client, { familyId, awardId: award?.id, action: 'sent_by_nobody', before: { referrerFamilyId: award?.referrerFamilyId || null }, why, by: actor.email, locationId: award?.locationId });
      return;
    }
    if (!award || (award.status === 'declined' && !usedAny)) {
      const joined = await joinedOn(client, familyId);
      if (!joined) throw new CrmError(409, 'not_enrolled', 'This family has no LVLUP membership yet.');
      if (setting.startsOn && joined < setting.startsOn) throw new CrmError(409, 'before_start', `This family joined before referral links were turned on (${daysText([setting.startsOn])}).`);
      const member = (await client.query(
        `select m.id::text as id, ms.location_id from memberships ms join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id
          where m.family_id = $1 and ms.location_id = any($2::text[]) order by ms.started_on, m.id limit 1`, [familyId, REFERRAL_SCHOOLS])).rows[0];
      const saved = await saveAward(client, { familyId: to, referralId: null, sentOn: joined, source: 'staff', newFamilyId: familyId, newMemberId: String(member.id), locationId: String(member.location_id), by: actor.email, contacts });
      if (!saved) throw new CrmError(409, 'try_again', 'Somebody changed this at the same time. Look again.');
      await note(client, { familyId, awardId: saved.awardId, action: 'sent_by', before: { referrerFamilyId: award?.referrerFamilyId || null }, after: { referrerFamilyId: to }, why, by: actor.email, locationId: String(member.location_id) });
      const fresh = await lockAward(client, saved.awardId);
      if (fresh) await reviewAward(client, fresh.award, fresh.setting, today);
      return;
    }
    if (award.referrerFamilyId === to) return;
    const before = award.referrerFamilyId;
    const wasUsed = award.status === 'used';
    // What was not used comes off the first family's bills. What was used does not move.
    if (['earned', 'placed'].includes(award.status)) await takeBack(client, award, 'sender_changed', why, actor.email, 'check');
    await client.query(
      `update family_referral_awards set referrer_family_id = $2, source = 'staff', chosen_schedule_id = null, answered = '{}', payments_count = case when $4 then payments_count else null end, decided_by = $3, decided_at = now(), updated_at = now() where id = $1`, [award.id, to, actor.email, usedAny]);
    if (!usedAny) award.paymentsCount = null;
    award.referrerFamilyId = to;
    award.answered = [];
    await note(client, { awardId: award.id, familyId, action: 'sent_by', before: { referrerFamilyId: before }, after: { referrerFamilyId: to }, why, by: actor.email, locationId: award.locationId });
    if (wasUsed) return;
    await moveAward(client, award, { status: 'waiting' }, actor.email, why);
    await reviewAward(client, award, setting, today);
  });
  for (const id of touched) await placeFor(pool, id, today, actor.email);
  return { status: 200, body: { saved: true, charged: false, sent: false } };
}

async function decide(pool: SqlPool, actor: Actor, id: string, action: string, body: Record<string, unknown>, now = new Date()): Promise<DispatchResult> {
  const today = chicagoToday(now);
  const row = (await awardRows(pool, 'a.id = $1', [id]))[0];
  const info = row ? await familiesInfo(pool, familiesOf([row])) : new Map<string, FamilyInfo>();
  if (!row || !visible(actor, row, info)) throw HIDDEN();
  await assertNotOwn(pool, actor, [row.referrerId, row.newId]);
  const can = staffRow(actor, row, info, today).can;
  const why = action === 'decline' ? reasonOf(body) : String(body.reason || '').trim().slice(0, 300);
  let place: string | null = null;
  await withTx(pool, async client => {
    const held = await lockAward(client, id);
    if (!held?.setting.on) throw off();
    const { award, setting } = held;
    if (award.status !== row.status || !can[action as keyof typeof can]) throw changed();
    await client.query(`update family_referral_awards set decided_by = $2, decided_at = now(), look = case when $3 = 'seen' then null else look end, updated_at = now() where id = $1`, [id, actor.email, action]);
    if (action === 'seen') return note(client, { awardId: id, familyId: award.newFamilyId, action: 'seen', before: { look: award.look }, by: actor.email, locationId: award.locationId });
    if (action === 'decline') return takeBack(client, award, 'staff', why, actor.email, 'declined');
    if (action === 'confirm') return confirm(client, award, why);
    await chooseStudent(client, award);

    async function confirm(at: Sql, it: AwardRow, text: string) {
      // A yes is only for the question that was on their screen. The next one may be there by now.
      const question = it.question || '';
      if (String(body.question || '') !== question) throw changed();
      it.answered = [...it.answered, question];
      await at.query(`update family_referral_awards set answered = $2::text[] where id = $1`, [id, it.answered]);
      await note(at, { awardId: id, familyId: it.newFamilyId, action: it.reason === 'own_family' ? 'sender_confirmed' : 'confirmed', before: { reason: it.reason, question }, why: text, by: actor.email, locationId: it.locationId });
      await moveAward(at, it, { status: 'waiting' }, actor.email, text);
      await reviewAward(at, it, setting, today);
      place = it.referrerFamilyId;
    }
    async function chooseStudent(at: Sql, it: AwardRow) {
      const scheduleId = assertUuid(String(body.scheduleId || ''));
      const ok = (await at.query(
        `select 1 from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where s.id = $1 and ms.family_id = $2 and s.schedule_status = 'active' and s.location_id = any($3::text[])`, [scheduleId, it.referrerFamilyId, REFERRAL_SCHOOLS])).rowCount;
      if (!ok) throw new CrmError(409, 'not_theirs', 'That student has no tuition bill coming.');
      await takeBack(at, it, 'student_changed', 'Moved to another student.', actor.email, 'check');
      if (it.status !== 'check') throw changed();
      const used = (await at.query(`select 1 from family_referral_payments where award_id = $1 and state = 'used' limit 1`, [id])).rowCount;
      // Another student may pay at another rhythm. A reward that has started keeps its count.
      await at.query(`update family_referral_awards set chosen_schedule_id = $2, payments_count = case when $3 then payments_count else null end where id = $1`, [id, scheduleId, !!used]);
      await note(at, { awardId: id, familyId: it.referrerFamilyId, action: 'student', after: { scheduleId }, why, by: actor.email, locationId: it.locationId });
      await moveAward(at, it, { status: 'earned' }, actor.email);
      place = it.referrerFamilyId;
    }
  });
  if (place) await placeFor(pool, place, today, actor.email);
  const fresh = (await awardRows(pool, 'a.id = $1', [id]))[0];
  return { status: 200, body: { row: staffRow(actor, fresh, await familiesInfo(pool, familiesOf([fresh])), today), charged: false, sent: false } };
}

const changed = () => new CrmError(409, 'changed', 'This changed since you opened it. Look again.');

/** The students of the sending family whose tuition can be the free one. */
async function students(pool: SqlPool, actor: Actor, id: string): Promise<DispatchResult> {
  const row = (await awardRows(pool, 'a.id = $1', [assertUuid(id)]))[0];
  if (!row?.referrerId || !sees(actor, (await familiesInfo(pool, [row.referrerId])).get(row.referrerId))) throw HIDDEN();
  const rows = (await pool.query(
    `select s.id::text as id, string_agg(distinct m.first_name, ' and ') as who, min(s.plan_name) as plan from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
       join membership_members mm on mm.membership_id = ms.id join members m on m.id = mm.member_id
      where ms.family_id = $1 and s.schedule_status = 'active' and s.location_id = any($2::text[]) and s.amount_cents > 0 group by s.id order by 2, 1`, [row.referrerId, REFERRAL_SCHOOLS],
  )).rows;
  return { status: 200, body: { students: rows.map(one => ({ scheduleId: String(one.id), who: String(one.who || ''), plan: String(one.plan || ''), now: row.free.some(free => free.state === 'placed' && free.scheduleId === one.id) })) } };
}
