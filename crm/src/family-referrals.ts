/**
 * Family referral links: a family sends a friend, and when the friend's first tuition payment has
 * gone through, the family's next tuition payment is free (two when they pay every 2 weeks).
 *
 *   linkReferral          a new family enrolled: who sent them. Never stops an enrollment.
 *   runFamilyReferrals    the morning step, before the billing run: finds first payments that went
 *                         through, takes back what was refunded, and keeps each free payment on its bill.
 *   placeFamily           the second half of that for one family.
 *   turnReferrals         the owner's switch.
 *
 * A reward counts payments, never dollars. The free payment is an ordinary tuition credit for the
 * whole price of one chosen bill (tuition-credits.ts), so the billing run, holds, refunds, and the
 * receipts treat it like every other credit, and a bill can only go down to $0. Billing never reads
 * the tables of this file.
 *
 * One switch, off until an owner turns it on. While it is off nothing here makes a link, a row, or a
 * credit. Turning it off cancels every free payment that was not used and leaves the rest for staff
 * to look at, so nothing is waiting to happen when it is turned on again.
 */
import { createHash } from 'node:crypto';
import type { Actor } from './auth.ts';
import { addDays } from './billing.ts';
import { cadenceOf, planBillingRun, type PlanLine } from './billing-plan.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { loadMoneyTaken, loadPaidPayment } from './money-back.ts';
import type { Queryable } from './payment-link.ts';
import { importedPaidSql, importedTotalSql, movedMoneySql } from './payments-ledger.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { insertCredit, staffId } from './rollover-routes.ts';
import { recordSettingsChange } from './school-settings-read.ts';
import { isOwnerActor } from './staff-access.ts';

/** What staff and families read wherever the free payment shows. It is the note on the credit. */
export const REFERRAL_LABEL = 'Referral: free payment';
/** Go Ninja is sold by the session and is not part of this. */
export const REFERRAL_SCHOOLS = ['waunakee', 'eastmad', 'verona', 'deforest'];
export const isReferralSchool = (id: unknown) => REFERRAL_SCHOOLS.includes(String(id));

const SYSTEM = 'system:family-referrals';
/** How far ahead a bill can be chosen. Somebody who paid the year ahead waits until their next bill is this close. */
const DAYS_AHEAD = 100;
/** A tuition sale with no bill beside it gets this long to find one before staff are asked. */
const UNTIED_DAYS = 3;
const LIVE = `('active', 'hold', 'pending_cancel', 'past_due')`;
/** SQL: plans whose name says they are only a way to try a class. */
const TRY_PLAN = `\\m(trials?|intro|free)\\M`;

export type AwardStatus = 'waiting' | 'check' | 'earned' | 'placed' | 'used' | 'taken_back' | 'declined';

const db = (client: Sql) => client as unknown as Queryable;
const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '').slice(-10);
const key = (value: unknown) => String(value ?? '').trim().toLowerCase();

// ---------------------------------------------------------------------------
// The switch.
// ---------------------------------------------------------------------------

export type ReferralSetting = { on: boolean; startsAt: string | null; startsOn: string | null; contestUntil: string | null; bankWaitDays: number; checkWaitDays: number };

const OFF: ReferralSetting = { on: false, startsAt: null, startsOn: null, contestUntil: null, bankWaitDays: 7, checkWaitDays: 10 };

/** Off when the switch is off, when the owner screen never set a start, and in a database without these tables. */
export async function referralSetting(conn: Pick<Sql, 'query'>): Promise<ReferralSetting> {
  if (!(await conn.query(`select to_regclass('public.family_referral_settings') is not null as there`)).rows[0]?.there) return OFF;
  const enabled = await featureOn(conn as Sql, 'family_referrals');
  const row = (await conn.query(
    `select starts_at, (starts_at at time zone 'America/Chicago')::date::text as starts_on, contest_until::text as contest_until, bank_wait_days, check_wait_days from family_referral_settings where id = 1`,
  )).rows[0];
  if (!row) return OFF;
  return {
    on: enabled && row.starts_at != null, startsAt: row.starts_at ? new Date(row.starts_at as string).toISOString() : null, startsOn: asDay(row.starts_on), contestUntil: asDay(row.contest_until),
    bankWaitDays: Number(row.bank_wait_days), checkWaitDays: Number(row.check_wait_days),
  };
}

/** Everybody who changes a reward holds this together. The switch holds it alone, so it waits for them and they wait for it. */
const holdSwitch = (client: Sql, alone = false) => client.query(`select ${alone ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtext('family-referrals'))`);
async function holdFamilies(client: Sql, ids: Array<string | null | undefined>): Promise<void> {
  // One order for everybody, so two runs cannot wait for each other.
  for (const id of [...new Set(ids.filter(Boolean))].sort()) await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [`family-referral:${id}`]);
}

export async function note(client: Sql, row: {
  awardId?: string | null; leadId?: string | null; familyId?: string | null; action: string; before?: unknown; after?: unknown; why?: string; by: string; locationId?: string | null;
}): Promise<void> {
  const why = String(row.why || '').slice(0, 300);
  await client.query(
    `insert into family_referral_changes (award_id, lead_id, family_id, action, before, after, why, by_email) values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)`,
    [row.awardId || null, row.leadId || null, row.familyId || null, row.action, JSON.stringify(row.before || {}), JSON.stringify(row.after || {}), why, row.by.slice(0, 200)],
  );
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'family_referral', $3, $4, $5::jsonb)`,
    [row.by, `family_referral_${row.action}`, row.awardId || row.leadId || row.familyId || null, row.locationId || null, JSON.stringify({ before: row.before || {}, after: row.after || {}, why })],
  );
}

/** What turning it off would undo. The screen says so first. */
export async function openRewards(conn: Pick<Sql, 'query'>): Promise<{ freePayments: number; waiting: number; toCheck: number }> {
  const row = (await conn.query(
    `select (select count(*)::int from family_referral_payments where state = 'placed') as free_payments,
            count(*) filter (where status in ('waiting', 'earned'))::int as waiting, count(*) filter (where status = 'check')::int as to_check
       from family_referral_awards`,
  )).rows[0];
  return { freePayments: Number(row.free_payments), waiting: Number(row.waiting), toCheck: Number(row.to_check) };
}

export function assertOwner(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (!isOwnerActor(actor)) throw new CrmError(403, 'owner_only', 'Only an owner can turn this on or off.');
  return actor;
}

/** Owners only. On: counts from this moment. Off: cancels what was not used, and everything still open waits for staff. */
export async function turnReferrals(pool: SqlPool, actor: Actor | null, on: boolean, now = new Date()): Promise<ReferralSetting> {
  const by = assertOwner(actor).email;
  await withTx(pool, async client => {
    await holdSwitch(client, true);
    const before = await referralSetting(client);
    if (before.on === on) return;
    await client.query(`update crm_feature_flags set enabled = $1 where key = 'family_referrals'`, [on]);
    await client.query(`update family_referral_settings set starts_at = $1, updated_by = $2, updated_at = now() where id = 1`, [on ? now.toISOString() : null, by.slice(0, 200)]);
    const gone = on ? null : await stopEverything(client, by);
    await recordSettingsChange(client, { locationId: null, section: 'plans', subject: 'Family referral links', before: { Switch: before.on }, after: { Switch: on }, by });
    await note(client, { action: on ? 'turned_on' : 'turned_off', after: gone || {}, by });
  });
  return referralSetting(pool);
}

async function stopEverything(client: Sql, by: string): Promise<{ canceled: number; toCheck: number }> {
  // What a bill already used stays used, also when the morning step had not written it down yet.
  const ids = (await client.query(`select id::text as id from family_referral_awards where status in ('earned', 'placed', 'used') order by id for update`)).rows.map(row => String(row.id));
  await syncPayments(client, ids, by);
  const placed = (await client.query(`select id::text as id from family_referral_payments where state = 'placed' order by id`)).rows;
  let canceled = 0;
  for (const row of placed) if (await cancelPayment(client, String(row.id), 'Family referral links were turned off.', by)) canceled += 1;
  await client.query(
    `update family_referral_awards a set status = 'used', updated_at = now()
      where status in ('earned', 'placed') and (select count(*) from family_referral_payments p where p.award_id = a.id and p.state = 'used') >= coalesce(payments_count, 1)`);
  const open = await client.query(
    `update family_referral_awards a set status = 'check', reason = 'switched_off', question = null, updated_at = now()
      where status in ('waiting', 'earned', 'placed') or (status = 'taken_back' and reason = 'money_back') returning id`,
  );
  return { canceled, toCheck: open.rowCount || 0 };
}

// ---------------------------------------------------------------------------
// Who is who.
// ---------------------------------------------------------------------------

type Contacts = { emails: string[]; phones: string[] };

/** Every email and phone this family uses. */
export async function contactsOf(conn: Pick<Sql, 'query'>, familyId: string | null, also: { email?: string; phone?: string } = {}): Promise<Contacts> {
  const rows = familyId ? (await conn.query(
    `select g.email, g.email_2, g.secondary_email, g.phone from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $1
     union all select m.email, null, null, null from members m where m.family_id = $1`, [familyId],
  )).rows : [];
  const emails = [key(also.email), ...rows.flatMap(row => [key(row.email), key(row.email_2), key(row.secondary_email)])].filter(value => value.includes('@') && !value.endsWith('@placeholder.invalid'));
  const phones = [digits(also.phone), ...rows.map(row => digits(row.phone))].filter(value => value.length === 10);
  return { emails: [...new Set(emails)], phones: [...new Set(phones)] };
}

const PHONE = (column: string) => `right(regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g'), 10)`;

/** SQL: this family has, or had, a real LVLUP membership. */
const MEMBER_FAMILY = (family: string, schools: string) => `exists (select 1 from memberships had left join plans hp on hp.id = had.plan_id
  where had.family_id = ${family} and had.location_id = any(${schools}::text[]) and had.status::text <> 'trial' and coalesce(hp.name, '') !~* '${TRY_PLAN}' and coalesce(hp.amount_cents, 1) > 0)`;

/** SQL: the families that use one of these emails ($n) or phones ($m). */
const sameContact = (emails: string, phones: string) => `
  select gf.family_id from guardian_families gf join guardians g on g.id = gf.guardian_id
   where lower(btrim(g.email)) = any(${emails}::text[]) or lower(btrim(g.email_2)) = any(${emails}::text[]) or lower(btrim(g.secondary_email)) = any(${emails}::text[]) or ${PHONE('g.phone')} = any(${phones}::text[])
  union select m.family_id from members m where lower(btrim(m.email)) = any(${emails}::text[])`;

/** The same family under another record: the same email or phone. */
export async function sameFamily(conn: Pick<Sql, 'query'>, one: string, contacts: Contacts): Promise<boolean> {
  return (await conn.query(`select exists (select 1 from (${sameContact('$2', '$3')}) x where x.family_id = $1) as same`, [one, contacts.emails, contacts.phones])).rows[0].same === true;
}

/**
 * Did anybody in this family have a real LVLUP membership before this day? One that was written down
 * with this very enrollment is not from before, even when staff gave it an earlier start.
 *  `unsure`: an old GymDesk record that does not say what they had. */
export async function memberBefore(client: Sql, familyId: string, contacts: Contacts, day: string, linkedAt: string): Promise<{ before: boolean; unsure: boolean }> {
  const row = (await client.query(
    `with them as (select $1::uuid as family_id union ${sameContact('$2', '$3')})
     select exists (select 1 from memberships ms left join plans p on p.id = ms.plan_id
                     where ms.family_id in (select family_id from them) and ms.location_id = any($4::text[])
                       and (ms.started_on < $5::date - 14 or (ms.started_on < $5::date and ms.created_at < $6::timestamptz - interval '2 days'))
                       and ms.status::text not in ('trial') and coalesce(p.name, '') !~* '${TRY_PLAN}' and coalesce(p.amount_cents, 1) > 0) as before,
            (select max(case when btrim(coalesce(f.plan_name, '')) = '' then 1 when f.plan_name !~* '${TRY_PLAN}' then 2 else 0 end)
               from imported_former_members f where f.location_id = any($4::text[]) and lower(btrim(f.email)) = any($2::text[])) as former`,
    [familyId, contacts.emails, contacts.phones, REFERRAL_SCHOOLS, day, linkedAt],
  )).rows[0];
  return { before: row.before === true || Number(row.former) === 2, unsure: Number(row.former) === 1 };
}

/** A family that has an LVLUP membership now. */
export async function trainsHere(conn: Pick<Sql, 'query'>, familyId: string): Promise<boolean> {
  return !!(await conn.query(`select 1 from memberships where family_id = $1 and location_id = any($2::text[]) and status::text in ${LIVE} limit 1`, [familyId, REFERRAL_SCHOOLS])).rowCount;
}

/** How many payments one new student is worth: 1, or 2 every 2 weeks, or 4 every week. By the family's next bill. */
export const paymentsFor = (cadence: string | null | undefined): number => (cadence === 'every_2_weeks' ? 2 : cadence === 'weekly' ? 4 : 1);

/** A bill for 6 months or a year holds many months, and one of them is free. */
export const manyMonths = (cadence: string | null | undefined): boolean => cadence === 'yearly' || cadence === 'every_6_months';

/** What one new student is worth to this family now. `oneMonth`: not a whole payment, but one month of a longer one. */
export async function rewardForFamily(conn: Pick<Sql, 'query'>, familyId: string): Promise<{ payments: number; oneMonth: boolean }> {
  const row = (await conn.query(
    `select s.billing_cadence as cadence from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where ms.family_id = $1 and s.schedule_status = 'active' and s.location_id = any($2::text[]) and s.amount_cents > 0
      order by coalesce(s.crm_next_bill_on, s.gymdesk_next_bill_on) nulls last, s.amount_cents desc, s.id limit 1`, [familyId, REFERRAL_SCHOOLS],
  )).rows[0];
  const cadence = cadenceOf(row?.cadence as string | undefined);
  return { payments: paymentsFor(cadence), oneMonth: manyMonths(cadence) };
}

function freeCents(line: PlanLine, cadence: string | null): number {
  const price = line.tuitionCents + line.creditCents;
  return cadence === 'yearly' ? Math.round(price / 12) : cadence === 'every_6_months' ? Math.round(price / 6) : price;
}

// ---------------------------------------------------------------------------
// A new family enrolled: who sent them.
// ---------------------------------------------------------------------------

export type LinkAsk = {
  familyId: string;
  memberId: string | null;
  locationId: string;
  leadIds?: string[];
  email?: string;
  phone?: string;
  /** The code the family came with on this very form. */
  code?: string | null;
  /** What staff picked on the form: a family, 'nobody', or undefined when they were not asked. */
  sentBy?: string | null;
  by: string;
  /** An owner may decide about their own family. Anybody else needs a second person. */
  byOwner?: boolean;
};

type Linked = { awardId: string; status: AwardStatus; reason: string | null } | null;

/**
 * Save who sent this family, inside the enrollment's own transaction. A code that is wrong, old, or
 * the family's own never stops an enrollment: whatever goes wrong here is undone by itself.
 */
export async function linkReferral(client: Sql, ask: LinkAsk): Promise<Linked> {
  await client.query('savepoint family_referral');
  try {
    const out = await linkNow(client, ask);
    await client.query('release savepoint family_referral');
    return out;
  } catch (err) {
    await client.query('rollback to savepoint family_referral');
    console.error(JSON.stringify({ event: 'family_referral_link_failed', familyId: ask.familyId, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
    return null;
  }
}

type OpenReferral = { id: string; familyId: string; sentOn: string };

/**
 * SQL: this family already trained here at that moment. Whoever typed their email with a link did not
 * send them, and must not find out from it that they are members.
 */
const TRAINED = (family: string, at: string, schools: string) => `exists (
  select 1 from memberships had left join plans hp on hp.id = had.plan_id
   where had.family_id = ${family} and had.location_id = any(${schools}::text[]) and had.status::text <> 'trial' and coalesce(hp.name, '') !~* '${TRY_PLAN}' and coalesce(hp.amount_cents, 1) > 0
     and (had.created_at < ${at} or had.started_on < (${at} at time zone 'America/Chicago')::date - 14)
     and (had.status::text in ${LIVE} or had.status::text = 'superseded' or had.ends_on >= (${at} at time zone 'America/Chicago')::date))`;

/** The links this family came through since the switch was turned on. With `familyId`, only those from before it trained here. */
export async function openReferrals(client: Pick<Sql, 'query'>, ask: Pick<LinkAsk, 'leadIds' | 'memberId'>, contacts: Contacts, startsAt: string, familyId: string | null = null): Promise<OpenReferral[]> {
  return (await client.query(
    `select r.id::text as id, ${AFTER_MERGE('r.referrer_family_id')}::text as family_id, (r.created_at at time zone 'America/Chicago')::date::text as sent_on
       from referrals r left join leads l on l.id = r.referred_lead_id
      where r.created_at >= $5::timestamptz and r.status not in ('rejected', 'expired', 'voided') and r.location_id = any($6::text[])
        and not exists (select 1 from family_referral_awards a where a.referral_id = r.id)
        and ($7::uuid is null or not ${TRAINED('$7::uuid', 'r.created_at', '$6')})
        and (r.referred_lead_id = any($1::uuid[]) or l.converted_member_id = $2::uuid or r.referred_member_id = $2::uuid
          or lower(btrim(r.referred_email)) = any($3::text[]) or lower(btrim(l.email)) = any($3::text[]) or ${PHONE('l.phone')} = any($4::text[]))
      order by (r.referred_lead_id = any($1::uuid[])) desc nulls last, r.created_at, r.id`,
    [ask.leadIds || [], ask.memberId, contacts.emails, contacts.phones, startsAt, REFERRAL_SCHOOLS, familyId],
  )).rows.map(row => ({ id: String(row.id), familyId: String(row.family_id), sentOn: String(row.sent_on) }));
}

/** SQL: the household a family record was merged into, or itself. */
const AFTER_MERGE = (id: string) => `(with recursive went as (select f.id, f.merged_into, 1 as n from families f where f.id = ${id}
  union all select f.id, f.merged_into, w.n + 1 from went w join families f on f.id = w.merged_into where w.n < 10) select id from went order by n desc limit 1)`;

/** The family behind a code. */
export async function familyOfCode(client: Sql, code: unknown): Promise<string | null> {
  const clean = cleanCode(code);
  const row = clean ? (await client.query(`select ${AFTER_MERGE('family_id')}::text as id from referral_codes where code = $1 and active`, [clean])).rows[0] : null;
  return row ? String(row.id) : null;
}

export function cleanCode(code: unknown): string | null {
  const clean = String(code || '').trim().toUpperCase();
  return /^[A-Z0-9]{6,16}$/.test(clean) ? clean : null;
}

/** For a form that waits for staff: the code goes with it. Nothing is kept while the switch is off. */
export async function codeToKeep(conn: Pick<Sql, 'query'>, code: unknown): Promise<{ referral?: string }> {
  const clean = cleanCode(code);
  return clean && (await referralSetting(conn)).on ? { referral: clean } : {};
}

async function linkNow(client: Sql, ask: LinkAsk): Promise<Linked> {
  if (!isReferralSchool(ask.locationId)) return null;
  await holdSwitch(client);
  const setting = await referralSetting(client);
  if (!setting.on) return null;
  await holdFamilies(client, [ask.familyId]);
  // A second student of the same new family, or the same press again.
  const had = (await client.query(`select id::text as id, status, reason from family_referral_awards where new_family_id = $1 order by (status = 'declined'), created_at limit 1`, [ask.familyId])).rows[0];
  if (had) return { awardId: String(had.id), status: had.status as AwardStatus, reason: had.reason as string | null };
  if (ask.sentBy === 'nobody') { await note(client, { familyId: ask.familyId, leadId: ask.leadIds?.[0], action: 'sent_by_nobody', by: ask.by, locationId: ask.locationId }); return null; }
  const said = await staffSaid(client, ask.leadIds || [], ask.familyId);
  if (said === 'nobody') return null;

  const contacts = await contactsOf(client, ask.familyId, { email: ask.email, phone: ask.phone });
  const today = chicagoToday();
  let from: { familyId: string | null; referralId: string | null; sentOn: string; source: 'link' | 'staff' } | null = null;
  const picked = ask.sentBy || said;
  if (picked) from = { familyId: picked, referralId: null, sentOn: today, source: 'staff' };
  else {
    const open = await openReferrals(client, ask, contacts, setting.startsAt!, ask.familyId);
    let byCode = await familyOfCode(client, ask.code);
    if (byCode && byCode !== ask.familyId && await trainedBefore(client, ask.familyId)) byCode = null;
    const senders = [...new Set(open.map(row => row.familyId))];
    if (senders.length > 1) from = { familyId: null, referralId: null, sentOn: open.map(row => row.sentOn).sort()[0], source: 'link' };
    else if (open.length) from = { familyId: open[0].familyId, referralId: open[0].id, sentOn: open.map(row => row.sentOn).sort()[0], source: 'link' };
    // The first booking says who sent them. A code on a later form only fills an empty place.
    else if (byCode) from = { familyId: byCode, referralId: null, sentOn: today, source: 'link' };
  }
  if (!from) return null;
  // Staff whose own family would earn it, by a pick or a link, or who picked who sent their own family. What was said on a lead was checked when it was saved.
  const me = key(ask.by);
  const own = !ask.byOwner && !!from.familyId && (!!ask.sentBy || !said)
    && ((!!ask.sentBy && contacts.emails.includes(me)) || (await contactsOf(client, from.familyId)).emails.includes(me));
  return saveAward(client, { ...from, own, newFamilyId: ask.familyId, newMemberId: ask.memberId, locationId: ask.locationId, by: ask.by, contacts });
}

/** A code on the enrollment itself. The membership that is being saved with it does not count, and neither does a sibling's from yesterday. */
async function trainedBefore(client: Sql, familyId: string): Promise<boolean> {
  return (await client.query(`select ${TRAINED('$1::uuid', `(now() - interval '2 days')`, '$2')} as yes`, [familyId, REFERRAL_SCHOOLS])).rows[0].yes === true;
}

/** What staff said on the lead or the profile: a family, 'nobody', or null when nobody was asked. */
export async function staffSaid(client: Pick<Sql, 'query'>, leadIds: string[], familyId: string | null): Promise<string | null> {
  const row = (await client.query(
    `select action, after->>'referrerFamilyId' as family from family_referral_changes where (lead_id = any($1::uuid[]) or family_id = $2) and action in ('sent_by_nobody', 'sent_by') order by created_at desc, id limit 1`, [leadIds, familyId],
  )).rows[0];
  return row?.action === 'sent_by_nobody' ? 'nobody' : text(row?.family);
}

/** Why this family cannot have sent that one. Null when it can. */
export async function refusal(client: Sql, input: { referrerFamilyId: string; newFamilyId: string; contacts: Contacts }): Promise<string | null> {
  if (input.referrerFamilyId === input.newFamilyId || await sameFamily(client, input.referrerFamilyId, input.contacts)) return 'self_referral';
  if (await sameSavedCard(client, input.referrerFamilyId, input.newFamilyId)) return 'self_referral';
  return null;
}

/** SQL: every saved card and the family it is for. A card of one of two parents who each pay a part has no family on itself. */
const SAVED_CARDS = `(select pp.id, pp.family_id from payment_profiles pp union select l.profile_id, l.family_id from payment_profile_links l union select o.payment_profile_id, o.family_id from payer_payment_methods o)`;

/** Do both families pay with the very same saved card? */
async function sameSavedCard(client: Sql, one: string, other: string): Promise<boolean> {
  return !!(await client.query(
    `select 1 from ${SAVED_CARDS} x join payment_profiles a on a.id = x.id join ${SAVED_CARDS} y on y.family_id = $2 join payment_profiles b on b.id = y.id
      where x.family_id = $1 and a.customer_profile_id = b.customer_profile_id and a.payment_profile_id = b.payment_profile_id limit 1`, [one, other],
  )).rowCount;
}

export async function saveAward(client: Sql, input: {
  familyId: string | null; referralId: string | null; sentOn: string; source: 'link' | 'staff'; newFamilyId: string; newMemberId: string | null; locationId: string; by: string; contacts: Contacts;
  /** Staff saved it about their own family, so somebody else has to look first. */
  own?: boolean;
}): Promise<Linked> {
  const no = input.familyId ? await refusal(client, { referrerFamilyId: input.familyId, newFamilyId: input.newFamilyId, contacts: input.contacts }) : null;
  const status: AwardStatus = no ? 'declined' : input.familyId && !input.own ? 'waiting' : 'check';
  const reason = no || (!input.familyId ? 'two_senders' : input.own ? 'own_family' : null);
  const row = (await client.query(
    `insert into family_referral_awards (referral_id, referrer_family_id, new_family_id, new_member_id, location_id, status, reason, source, sent_on, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10) on conflict do nothing returning id::text as id`,
    // A family that used its own link is kept without a sender, because one family cannot be both.
    [input.referralId, input.familyId === input.newFamilyId ? null : input.familyId, input.newFamilyId, input.newMemberId, input.locationId, status, reason, input.source, input.sentOn, input.by.slice(0, 200)],
  )).rows[0];
  if (!row) return null;
  await note(client, { awardId: String(row.id), familyId: input.newFamilyId, action: 'linked', after: { status, reason, referrerFamilyId: input.familyId, source: input.source }, by: input.by, locationId: input.locationId });
  return { awardId: String(row.id), status, reason };
}

// ---------------------------------------------------------------------------
// Did the first tuition payment go through?
// ---------------------------------------------------------------------------

export type FirstPayment = {
  /** none: nothing yet. part: some of it, or its bill is not closed. clearing: paid, and it can still come back. check: a person has to say. ok: it went through. */
  state: 'none' | 'part' | 'clearing' | 'check' | 'ok';
  /** The questions about this payment that a person has to answer. Each one names the payment, so another payment is asked about again. */
  asks: string[];
  ref: string | null;
  /** Every payment that closed that bill. */
  refs: string[];
  paidOn: string | null;
  clearsOn: string | null;
};

const NOTHING: FirstPayment = { state: 'none', asks: [], ref: null, refs: [], paidOn: null, clearsOn: null };

/** What is left of the tuition on one payment, after refunds, voids, bank returns, and disputes. */
export async function keptTuition(conn: Queryable, paymentRef: string): Promise<{ paidCents: number; keptCents: number }> {
  const paid = await loadPaidPayment(conn, { paymentRef });
  if (!paid) return { paidCents: 0, keptCents: 0 };
  const lines = paid.lines.filter(line => line.kind === 'tuition');
  const paidCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
  const taken = (await loadMoneyTaken(conn, [paymentRef])).get(paymentRef);
  const nos = new Set(lines.map(line => line.lineNo));
  const onLines = (taken?.lines || []).filter(line => nos.has(line.lineNo)).reduce((sum, line) => sum + line.amountCents, 0);
  // The older refund screen did not say which line it was for.
  const loose = Math.max(0, (taken?.cents || 0) - (taken?.lines || []).reduce((sum, line) => sum + line.amountCents + line.taxCents + line.feeCents, 0));
  return { paidCents, keptCents: Math.max(0, paidCents - onLines - loose) };
}

/** Some of it already went back, before anything was earned. The question holds what is left, so it is asked again when more goes back. */
const partBack = (ref: string, paidCents: number, keptCents: number): string[] => (keptCents < paidCents ? [`part_back:${ref}:${keptCents}`] : []);

/** The new family's first tuition payment from `since` on. Looks at money that was collected, never at a plan or a price. Reads only. */
export async function firstPayment(client: Sql, input: { familyId: string; since: string; today: string; setting: ReferralSetting }): Promise<FirstPayment> {
  const { today, setting } = input;
  const whose = `(p.family_id = $1 or p.member_id in (select id from members where family_id = $1))`;
  const payments = (await client.query(
    `select p.payment_ref::text as ref, min(p.paid_on)::text as paid_on, min(p.method) as method, bool_or(p.membership_id is not null and p.period_on is not null) as tied,
            bool_or(p.claim_key like 'online-enroll:%') as online, max(p.gateway_trans_id) as trans, (max(p.recorded_at) at time zone 'America/Chicago')::date::text as saved_on
       from manual_payments p
      where p.entry_type = 'payment' and p.status = 'paid' and p.kind = 'tuition' and p.amount_cents > 0 and p.location_id = any($2::text[]) and p.paid_on >= $3::date and ${whose}
      group by p.payment_ref order by 2, 1`,
    [input.familyId, REFERRAL_SCHOOLS, input.since],
  )).rows.map(row => ({ ref: String(row.ref), paidOn: String(row.paid_on), method: String(row.method), tied: row.tied === true, online: row.online === true, trans: row.trans == null ? null : String(row.trans), savedOn: String(row.saved_on) }));
  // A bill is closed only when all of it was paid, whoever paid each part.
  const bills = (await client.query(
    `select i.status, i.gateway_transaction_id as trans, i.settled_with
       from recurring_billing_items i join imported_billing_schedules s on s.id = i.schedule_id join memberships ms on ms.id = s.membership_id
      where ms.family_id = $1 and i.location_id = any($2::text[]) and i.status in ('charged', 'settled') order by i.bill_date, i.id`,
    [input.familyId, REFERRAL_SCHOOLS],
  )).rows;
  const returnsOn = (await client.query(`select check_returns from payment_controls where id = 1`)).rows[0]?.check_returns === true;
  const closed: string[][] = payments.filter(row => row.online).map(row => [row.ref]);
  for (const bill of bills) {
    const parts = Array.isArray(bill.settled_with) ? bill.settled_with as Array<{ source: string; ref: string }> : [];
    const refs = bill.status === 'charged' ? payments.filter(row => row.trans && row.trans === String(bill.trans || '')).map(row => row.ref) : [];
    refs.push(...parts.filter(part => part.source === 'ledger').map(part => String(part.ref)));
    if (refs.length) closed.push([...new Set(refs)]);
  }

  const found: FirstPayment[] = [];
  const inBill = new Set(closed.flat());
  for (const refs of closed) {
    const rows = payments.filter(row => refs.includes(row.ref));
    if (!rows.length) continue;
    let paid = 0, kept = 0;
    for (const row of rows) { const part = await keptTuition(db(client), row.ref); paid += part.paidCents; kept += part.keptCents; }
    if (!kept) continue;
    const last = rows.at(-1)!;
    const clears = rows.map(row => row.method === 'bank' ? addDays(row.paidOn, setting.bankWaitDays) : row.method === 'check' ? addDays([row.paidOn, row.savedOn].sort()[1], setting.checkWaitDays) : addDays([row.paidOn, row.savedOn].sort()[1], 1)).sort().at(-1)!;
    const at = { ref: rows[0].ref, refs: rows.map(row => row.ref), paidOn: last.paidOn, clearsOn: clears };
    const asks = partBack(at.ref, paid, kept);
    // Nobody is looking for returned bank payments, so nothing says that this one stayed.
    if (rows.some(row => row.method === 'bank') && !returnsOn) asks.push(`returns_off:${at.ref}`);
    if (today < clears) found.push({ state: 'clearing', asks: [], ...at });
    else found.push({ state: asks.length ? 'check' : 'ok', asks, ...at });
  }
  for (const row of payments.filter(one => !inBill.has(one.ref))) {
    const { paidCents, keptCents } = await keptTuition(db(client), row.ref);
    if (!keptCents) continue;
    const at = { ref: row.ref, refs: [row.ref], paidOn: row.paidOn, clearsOn: null };
    // Tied to a bill that is still open: half of it, or paid before its day.
    found.push(row.tied || today < addDays(row.paidOn, UNTIED_DAYS) ? { state: 'part', asks: [], ...at } : { state: 'check', asks: [`untied:${row.ref}`, ...partBack(row.ref, paidCents, keptCents)], ...at });
  }
  const gymdesk = (await client.query(
    `select i.id::text as id, i.paid_on::text as paid_on, ${importedTotalSql('i')}::int as cents, greatest(0, coalesce(i.refunded_cents, 0))::int as back from imported_payments i join members m on m.id = i.member_id
      where m.family_id = $1 and i.location_id = any($2::text[]) and i.paid_on >= $3::date and lower(coalesce(i.kind, '')) = 'tuition' and ${movedMoneySql('i.kind')}
        and ${importedPaidSql('i')} and ${importedTotalSql('i')} > 0
      order by i.paid_on, i.id limit 1`, [input.familyId, REFERRAL_SCHOOLS, input.since],
  )).rows[0];
  if (gymdesk) {
    const ref = `gymdesk:${gymdesk.id}`;
    found.push({ state: 'check', asks: [ref, ...partBack(ref, Number(gymdesk.cents), Number(gymdesk.cents) - Number(gymdesk.back))], ref, refs: [], paidOn: String(gymdesk.paid_on), clearsOn: null });
  }
  const order = ['ok', 'clearing', 'check', 'part'];
  return found.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || String(a.paidOn).localeCompare(String(b.paidOn)))[0] || NOTHING;
}

// ---------------------------------------------------------------------------
// One award, looked at again.
// ---------------------------------------------------------------------------

export type AwardRow = {
  id: string; referrerFamilyId: string | null; newFamilyId: string; locationId: string; status: AwardStatus; reason: string | null; look: string | null; sentOn: string; createdAt: string;
  /** What staff are asked now, such as `same_card:FAMILY`. It starts with the reason. `answered`: the ones they already said yes to. */
  question: string | null; answered: string[];
  firstPaymentRef: string | null; firstPaymentRefs: string[]; firstPaidOn: string | null; paymentsCount: number | null; chosenScheduleId: string | null;
};

const text = (value: unknown) => (value == null ? null : String(value));

export async function loadAward(client: Sql, id: string, lock = false): Promise<AwardRow | null> {
  const row = (await client.query(
    `select id::text as id, referrer_family_id::text as referrer, new_family_id::text as new_family, location_id, status, reason, look, sent_on::text as sent_on, created_at, first_payment_ref, first_payment_refs, first_paid_on::text as first_paid_on,
            payments_count, chosen_schedule_id::text as chosen, question, answered
       from family_referral_awards where id = $1 ${lock ? 'for update' : ''}`, [id],
  )).rows[0];
  return row ? {
    id: String(row.id), referrerFamilyId: text(row.referrer), newFamilyId: String(row.new_family), locationId: String(row.location_id), status: row.status as AwardStatus, reason: text(row.reason), look: text(row.look),
    sentOn: String(row.sent_on), createdAt: new Date(row.created_at as string).toISOString(), firstPaymentRef: text(row.first_payment_ref), firstPaymentRefs: (row.first_payment_refs as string[] | null) || [], firstPaidOn: text(row.first_paid_on), paymentsCount: row.payments_count == null ? null : Number(row.payments_count),
    chosenScheduleId: text(row.chosen), question: text(row.question) || text(row.reason), answered: (row.answered as string[] | null) || [],
  } : null;
}

/** Take the locks for one award and read it again. Null when it is gone or somebody turned the switch off. */
export async function lockAward(client: Sql, id: string): Promise<{ award: AwardRow; setting: ReferralSetting } | null> {
  await holdSwitch(client);
  const setting = await referralSetting(client);
  const seen = await loadAward(client, id);
  if (!seen) return null;
  await holdFamilies(client, [seen.referrerFamilyId, seen.newFamilyId]);
  const award = await loadAward(client, id, true);
  return award ? { award, setting } : null;
}

export async function moveAward(client: Sql, award: AwardRow, to: { status: AwardStatus; reason?: string | null; question?: string | null; paid?: FirstPayment }, by = SYSTEM, why = ''): Promise<void> {
  const question = to.question ?? null;
  const reason = to.reason ?? (question && question.split(':')[0]);
  await client.query(
    `update family_referral_awards set status = $2, reason = $3, first_payment_ref = coalesce($4, first_payment_ref), first_paid_on = coalesce($5::date, first_paid_on), clears_on = coalesce($6::date, clears_on),
            first_payment_refs = coalesce($7::text[], first_payment_refs), earned_at = case when $2 = 'earned' then coalesce(earned_at, now()) else earned_at end, question = $8, updated_at = now() where id = $1`,
    [award.id, to.status, reason, to.paid?.ref ?? null, to.paid?.paidOn ?? null, to.paid?.clearsOn ?? null, to.paid?.ref ? to.paid.refs : null, question],
  );
  if (award.status !== to.status || award.reason !== reason || award.question !== (question || reason)) {
    await note(client, { awardId: award.id, familyId: award.newFamilyId, action: to.status, before: { status: award.status, reason: award.reason }, after: { status: to.status, reason, ...(question ? { question } : {}) }, why, by, locationId: award.locationId });
  }
  award.status = to.status;
  award.reason = reason;
  award.question = question || reason;
}

/** The day the new family's first real membership here started. */
export async function joinedOn(client: Sql, familyId: string): Promise<string | null> {
  return asDay((await client.query(
    `select min(ms.started_on)::text as day from memberships ms left join plans p on p.id = ms.plan_id
      where ms.family_id = $1 and ms.location_id = any($2::text[]) and ms.status::text not in ('trial', 'superseded') and coalesce(p.name, '') !~* '${TRY_PLAN}'`, [familyId, REFERRAL_SCHOOLS],
  )).rows[0]?.day);
}

/**
 * Is a student of the new family somebody who trains with the family that sent them, or was here before,
 * such as the same child under the other parent's account? By first and last name, and the birthday when
 * both records have one. A person answers, because two students can share a name.
 */
async function sameStudent(client: Sql, award: AwardRow): Promise<string[]> {
  const same = (one: string) => `lower(btrim(${one}.first_name)) = lower(btrim(m.first_name)) and lower(btrim(${one}.last_name)) = lower(btrim(m.last_name))`;
  return familyList(await client.query(
    `with m as (select * from members where family_id = $1 and btrim(first_name) <> '' and btrim(last_name) <> '')
     select o.family_id::text as id from m join members o on o.family_id <> m.family_id and ${same('o')} and (o.birth_date is null or m.birth_date is null or o.birth_date = m.birth_date)
      where o.family_id = $2 or exists (select 1 from membership_members mm join memberships ms on ms.id = mm.membership_id left join plans p on p.id = ms.plan_id
              where mm.member_id = o.id and ms.location_id = any($3::text[]) and ms.status::text <> 'trial' and coalesce(p.name, '') !~* '${TRY_PLAN}' and coalesce(p.amount_cents, 1) > 0
                and (ms.started_on < $4::date or ms.created_at < $5::timestamptz))
     union select '${OLD_RECORD}' from m join imported_former_members f on f.location_id = any($3::text[]) and ${same('f')} and coalesce(f.plan_name, '') !~* '${TRY_PLAN}'`,
    [award.newFamilyId, award.referrerFamilyId, REFERRAL_SCHOOLS, award.sentOn, award.createdAt],
  ), award);
}

/** Somebody on the old GymDesk list, who has no family here. */
const OLD_RECORD = 'old';
/** The family that sent them first. */
const familyList = (found: { rows: Array<Record<string, unknown>> }, award: AwardRow): string[] =>
  [...new Set(found.rows.map(row => String(row.id)))].sort((a, b) => Number(b === award.referrerFamilyId) - Number(a === award.referrerFamilyId) || a.localeCompare(b));

type Typed = { emails: string[]; phones: string[]; parents: string[] };
const fullName = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * What this family typed before it enrolled: on the free class booking, the website form, and the link.
 * The online checkout keeps only an email, so a phone that gives them away can be here and nowhere else.
 */
async function typedBefore(client: Sql, award: AwardRow, contacts: Contacts): Promise<Typed> {
  const kids = `(select id from members where family_id = $2)`;
  const rows = (await client.query(
    `select l.email, l.phone, l.guardian_name as name from leads l
      where l.id in (select r.referred_lead_id from family_referral_awards a join referrals r on r.id = a.referral_id where a.id = $1) or l.converted_member_id in ${kids}
         or lower(btrim(l.email)) = any($3::text[]) or ${PHONE('l.phone')} = any($4::text[])
     union all select r.referred_email, null, null from referrals r
      where r.id = (select referral_id from family_referral_awards where id = $1) or r.referred_family_id = $2 or r.referred_member_id in ${kids}
     union all select q.email, q.phone, concat_ws(' ', q.guardian_first_name, q.guardian_last_name) from enrollment_requests q where q.family_id = $2 or lower(btrim(q.email)) = any($3::text[])
     union all select null, null, concat_ws(' ', g.first_name, g.last_name) from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = $2`,
    [award.id, award.newFamilyId, contacts.emails, contacts.phones],
  )).rows;
  const only = (values: string[], good: (value: string) => boolean, known: string[] = []) => [...new Set(values)].filter(value => good(value) && !known.includes(value));
  return {
    emails: only(rows.map(row => key(row.email)), value => value.includes('@') && !value.endsWith('@placeholder.invalid'), contacts.emails),
    phones: only(rows.map(row => digits(row.phone)), value => value.length === 10, contacts.phones),
    // A first name alone says nothing.
    parents: only(rows.map(row => fullName(row.name)), value => value.includes(' ')),
  };
}

/** Another family here has the email or phone they typed before. A parent can book for a friend, so a person answers. */
async function sameContactElsewhere(client: Sql, award: AwardRow, typed: Typed): Promise<string[]> {
  if (!typed.emails.length && !typed.phones.length) return [];
  return familyList(await client.query(
    `select x.family_id::text as id from (${sameContact('$3', '$4')}) x where x.family_id <> $1 and (x.family_id = $2 or ${MEMBER_FAMILY('x.family_id', '$5')})
     union select '${OLD_RECORD}' from imported_former_members f where f.location_id = any($5::text[]) and lower(btrim(f.email)) = any($3::text[]) and coalesce(f.plan_name, '') !~* '${TRY_PLAN}'`,
    [award.newFamilyId, award.referrerFamilyId, typed.emails, typed.phones, REFERRAL_SCHOOLS],
  ), award);
}

/** Another family here has a parent, or a grown student, with the same first and last name. */
async function sameParentElsewhere(client: Sql, award: AwardRow, parents: string[]): Promise<string[]> {
  if (!parents.length) return [];
  const named = (one: string) => `lower(regexp_replace(btrim(concat_ws(' ', btrim(${one}.first_name), btrim(${one}.last_name))), '\\s+', ' ', 'g')) = any($3::text[])`;
  return familyList(await client.query(
    `select x.family_id::text as id from (
       select gf.family_id from guardians g join guardian_families gf on gf.guardian_id = g.id where ${named('g')}
       union select m.family_id from members m where ${named('m')}) x
      where x.family_id <> $1 and (x.family_id = $2 or ${MEMBER_FAMILY('x.family_id', '$4')})`,
    [award.newFamilyId, award.referrerFamilyId, parents, REFERRAL_SCHOOLS],
  ), award);
}

/**
 * Another family here pays, or paid, with a card or bank account that looks the same: the type, the last 4,
 * and the expiry when both are known. An online enrollment never knows the expiry. For the family that
 * sent them the last 4 is enough when a type is not known.
 */
async function sameCardElsewhere(client: Sql, award: AwardRow): Promise<string[]> {
  const type = (column: string) => `(case regexp_replace(lower(coalesce(${column}, '')), '[^a-z]', '', 'g') when '' then null when 'amex' then 'americanexpress' else regexp_replace(lower(${column}), '[^a-z]', '', 'g') end)`;
  const saved = `(case when pp.method_type = 'bank' then 'bank' else 'card' end) as kind, ${type('pp.brand')} as brand, pp.last4, pp.exp_month, pp.exp_year, pp.customer_profile_id as customer, pp.payment_profile_id as profile`;
  return familyList(await client.query(
    `with cards as (
       select x.family_id, ${saved} from ${SAVED_CARDS} x join payment_profiles pp on pp.id = x.id
       -- A payment does not say when its card expires. The saved card of the same family may.
       union all select coalesce(p.family_id, m.family_id), p.method, ${type('p.brand')}, p.last4, e.exp_month, e.exp_year, p.customer_profile_id, p.payment_profile_id
         from manual_payments p left join members m on m.id = p.member_id
         left join lateral (select pp.exp_month, pp.exp_year from ${SAVED_CARDS} x join payment_profiles pp on pp.id = x.id where x.family_id = coalesce(p.family_id, m.family_id) and pp.last4 = p.last4 and pp.exp_year is not null order by pp.created_at desc limit 1) e on true
        where p.entry_type = 'payment' and p.method in ('card', 'bank'))
     select distinct o.family_id::text as id from cards mine join cards o on o.family_id <> mine.family_id and (
              (o.customer = mine.customer and o.profile = mine.profile)
              or (o.kind = mine.kind and o.last4 = mine.last4 and (o.kind = 'bank' or o.brand = mine.brand or (o.family_id = $2 and (o.brand is null or mine.brand is null)))
                  and (o.exp_year is null or mine.exp_year is null or (o.exp_year = mine.exp_year and o.exp_month is not distinct from mine.exp_month))))
      where mine.family_id = $1 and (o.family_id = $2 or ${MEMBER_FAMILY('o.family_id', '$3')})`,
    [award.newFamilyId, award.referrerFamilyId, REFERRAL_SCHOOLS],
  ), award);
}

/**
 * The first payment went through. Is anything else in the way? Null: the reward is earned.
 * Staff answer one question at a time, and each yes is only about what was asked.
 */
async function whyNot(client: Sql, award: AwardRow, setting: ReferralSetting): Promise<{ status: 'declined' | 'taken_back'; reason: string } | { status: 'check'; question: string } | null> {
  const contacts = await contactsOf(client, award.newFamilyId);
  const own = await refusal(client, { referrerFamilyId: award.referrerFamilyId!, newFamilyId: award.newFamilyId, contacts });
  if (own) return { status: 'declined', reason: own };
  const { before, unsure } = await memberBefore(client, award.newFamilyId, contacts, award.sentOn, award.createdAt);
  if (before) return { status: 'declined', reason: 'former_member' };
  // The same new family under a second record.
  const twice = await client.query(
    `select 1 from family_referral_awards a where a.id <> $1 and a.status in ('earned', 'placed', 'used') and a.new_family_id in (${sameContact('$2', '$3')}) limit 1`, [award.id, contacts.emails, contacts.phones]);
  if (twice.rowCount) return { status: 'declined', reason: 'already_rewarded' };
  const typed = await typedBefore(client, award, contacts);
  const joined = await joinedOn(client, award.newFamilyId);
  const about = (reason: string, families: string[]) => families.map(id => `${reason}:${id}`);
  const questions = [
    ...(unsure ? ['maybe_former'] : []),
    ...about('same_contact', await sameContactElsewhere(client, award, typed)),
    ...about('same_student', await sameStudent(client, award)),
    ...about('same_card', await sameCardElsewhere(client, award)),
    ...about('same_parent', await sameParentElsewhere(client, award, typed.parents)),
    ...(setting.contestUntil && joined && joined <= setting.contestUntil ? ['contest'] : []),
  ];
  const question = questions.find(one => !award.answered.includes(one));
  if (question) return { status: 'check', question };
  if (!await trainsHere(client, award.referrerFamilyId!)) return { status: 'taken_back', reason: 'referrer_left' };
  return null;
}

/** Has the first payment gone through, or gone back? Changes the award, never a bill by itself. */
export async function reviewAward(client: Sql, award: AwardRow, setting: ReferralSetting, today: string): Promise<void> {
  if (!setting.on || !award.referrerFamilyId) return;
  const since = award.sentOn;
  // A payment with no bill can still find its bill, such as when the other half comes in.
  const untied = award.status === 'check' && award.reason === 'untied';
  if (award.status === 'waiting' || untied || (award.status === 'taken_back' && award.reason === 'money_back')) {
    const paid = await firstPayment(client, { familyId: award.newFamilyId, since, today, setting });
    if (untied && paid.state !== 'ok' && paid.state !== 'check') return;
    if (paid.state === 'none' || paid.state === 'part' || paid.state === 'clearing') {
      if (paid.ref) await client.query(`update family_referral_awards set first_payment_ref = $2, first_paid_on = $3::date, clears_on = $4::date, first_payment_refs = $5::text[], updated_at = now() where id = $1`, [award.id, paid.ref, paid.paidOn, paid.clearsOn, paid.refs]);
      return;
    }
    const ask = paid.asks.find(one => !award.answered.includes(one));
    if (ask) return moveAward(client, award, { status: 'check', question: ask, paid });
    const no = await whyNot(client, award, setting);
    return moveAward(client, award, no ? { ...no, paid } : { status: 'earned', paid });
  }
  if (!['earned', 'placed', 'used'].includes(award.status)) return;
  const ref = award.firstPaymentRef;
  if (ref && !ref.startsWith('gymdesk:')) {
    // Two parents can each have paid a part, so all of the parts count together.
    let paidCents = 0, keptCents = 0;
    for (const one of award.firstPaymentRefs.length ? award.firstPaymentRefs : [ref]) {
      const part = await keptTuition(db(client), one);
      paidCents += part.paidCents;
      keptCents += part.keptCents;
    }
    if (!keptCents) {
      const again = await firstPayment(client, { familyId: award.newFamilyId, since, today, setting });
      // Paid again since: the same reward goes on.
      if (again.state === 'ok') { await moveAward(client, award, { status: award.status, reason: award.reason, paid: again }); return; }
      return takeBack(client, award, 'money_back', 'The new student’s first payment went back.');
    }
    // Staff already said that it counts with this much left.
    if (partBack(ref, paidCents, keptCents).some(one => !award.answered.includes(one))) await tell(client, award, 'part_refunded');
  }
  if (award.status !== 'used' && !await trainsHere(client, award.referrerFamilyId)) await takeBack(client, award, 'referrer_left', 'The family that sent them has no LVLUP membership any more.');
}

/** Something staff should know about a reward that stays as it is. Once. */
async function tell(client: Sql, award: AwardRow, look: string): Promise<void> {
  const told = await client.query(`select 1 from family_referral_changes where award_id = $1 and action = $2 limit 1`, [award.id, `look_${look}`]);
  if (told.rowCount) return;
  await client.query(`update family_referral_awards set look = $2, updated_at = now() where id = $1`, [award.id, look]);
  await note(client, { awardId: award.id, familyId: award.newFamilyId, action: `look_${look}`, by: SYSTEM, locationId: award.locationId });
}

/** Cancels what was not used. What a bill already used stays used: the family keeps it, and nobody is charged. */
export async function takeBack(client: Sql, award: AwardRow, reason: string, why: string, by = SYSTEM, status: 'taken_back' | 'declined' | 'check' = 'taken_back'): Promise<void> {
  await syncPayments(client, [award.id], by);
  const rows = (await client.query(`select id::text as id, state from family_referral_payments where award_id = $1 and state <> 'canceled' order by slot`, [award.id])).rows;
  for (const row of rows.filter(one => one.state === 'placed')) await cancelPayment(client, String(row.id), why, by);
  const used = rows.filter(row => row.state === 'used').length;
  if (used && (reason === 'money_back' || reason === 'referrer_left')) await tell(client, award, `used_${reason}`);
  // "The free payment stays" is not true any more.
  await client.query(`update family_referral_awards set look = null where id = $1 and look = 'part_refunded'`, [award.id]);
  if (used && used >= (award.paymentsCount || 1)) { if (award.status !== 'used') await moveAward(client, award, { status: 'used' }, by, why); return; }
  await moveAward(client, award, { status, reason }, by, why);
}

// ---------------------------------------------------------------------------
// The free payment, on a bill.
// ---------------------------------------------------------------------------

/** SQL: what bills hold of this credit now. A refund that gave it back takes it off again. */
const HELD = `coalesce((select sum(case e.action when 'applied' then e.amount_cents else -e.amount_cents end) from tuition_credit_events e where e.credit_id = c.id and e.bill_date is not null and e.action in ('applied', 'returned')), 0)`;

/** Cancels one free payment and its credit. False when a bill is using it: then only what that bill does not need is canceled. */
export async function cancelPayment(client: Sql, id: string, why: string, by: string): Promise<boolean> {
  const row = (await client.query(
    `select p.id, p.state, c.id::text as credit_id, c.family_id, c.location_id, c.remaining_cents, c.voided, ${HELD}::int as held
       from family_referral_payments p join tuition_credits c on c.id = p.credit_id where p.id = $1 for update of p, c`, [id],
  )).rows[0];
  if (!row || row.state !== 'placed') return false;
  await voidCredit(client, row, why, by);
  if (Number(row.held) > 0) return false;
  await client.query(`update family_referral_payments set state = 'canceled', why = $2, updated_at = now() where id = $1`, [id, why.slice(0, 300)]);
  return true;
}

async function voidCredit(client: Sql, row: Record<string, unknown>, why: string, by: string): Promise<void> {
  const cents = Number(row.remaining_cents);
  if (row.voided || !cents) return;
  const reason = why.slice(0, 300);
  await client.query(`update tuition_credits set voided = true, remaining_cents = 0, voided_at = now(), voided_by = $2, void_reason = $3 where id = $1`, [row.credit_id, by, reason]);
  await client.query(
    `insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, actor_email, note) values ($1, $2, 'voided', $3, 0, $4, $5)`, [row.credit_id, row.family_id, -cents, by, reason]);
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'tuition_credit_canceled', 'tuition_credit', $2, $3, $4::jsonb)`,
    [by, row.credit_id, row.location_id, JSON.stringify({ amountCents: cents, reason })]);
}

type Slot = { id: string; awardId: string; slot: number; scheduleId: string; dueOn: string; cents: number; creditId: string; state: 'placed' | 'used'; partOf: number };

/** What happened to each free payment since: used on a bill, given back, moved with a bill, or canceled by staff. */
async function syncPayments(client: Sql, awardIds: string[], by: string): Promise<{ slots: Slot[]; canceledByStaff: Set<string> }> {
  const rows = (await client.query(
    `select p.id::text as id, p.award_id::text as award_id, p.slot, p.schedule_id::text as schedule_id, p.due_on::text as due_on, p.cents, p.part_of, p.state, c.id::text as credit_id, c.family_id, c.location_id,
            c.remaining_cents, c.amount_cents, c.voided, c.due_on::text as credit_due, u.schedule_id::text as used_schedule, u.bill_date::text as used_on, u.closed
       from family_referral_payments p join tuition_credits c on c.id = p.credit_id
       left join lateral (
         select e.schedule_id, e.bill_date, exists (select 1 from recurring_billing_items i where i.schedule_id = e.schedule_id and i.bill_date = e.bill_date and i.status in ('charged', 'settled')) as closed
           from tuition_credit_events e where e.credit_id = c.id and e.bill_date is not null and e.action in ('applied', 'returned')
          group by 1, 2 having sum(case e.action when 'applied' then e.amount_cents else -e.amount_cents end) > 0 order by e.bill_date desc limit 1) u on true
      where p.award_id = any($1::uuid[]) and p.state <> 'canceled' order by p.award_id, p.slot for update of p, c`, [awardIds],
  )).rows;
  const slots: Slot[] = [];
  const canceledByStaff = new Set<string>();
  for (const row of rows) {
    const slot: Slot = {
      id: String(row.id), awardId: String(row.award_id), slot: Number(row.slot), scheduleId: String(row.schedule_id), dueOn: String(row.due_on), cents: Number(row.cents), creditId: String(row.credit_id), state: row.state as Slot['state'], partOf: Number(row.part_of),
    };
    if (row.used_on) {
      slot.state = row.closed ? 'used' : slot.state;
      if (row.closed) {
        slot.scheduleId = String(row.used_schedule);
        slot.dueOn = String(row.used_on);
        await client.query(`update family_referral_payments set state = 'used', schedule_id = $2, due_on = $3::date, used_on = $3::date, updated_at = now() where id = $1 and (state, schedule_id, due_on) is distinct from ('used', $2::uuid, $3::date)`, [slot.id, slot.scheduleId, slot.dueOn]);
        // The bill needed less than the whole price. The rest was only ever for this bill.
        await voidCredit(client, row, 'The payment it was for is closed.', by);
      }
    } else if (row.voided) {
      await client.query(`update family_referral_payments set state = 'canceled', why = 'The credit was canceled.', updated_at = now() where id = $1`, [slot.id]);
      canceledByStaff.add(slot.awardId);
      continue;
    } else if (row.state === 'used') {
      // The payment it was used with was refunded in full, so the bill gave it back.
      slot.state = 'placed';
      slot.dueOn = String(row.credit_due);
      slot.cents = Number(row.remaining_cents);
      await client.query(`update family_referral_payments set state = 'placed', due_on = $2::date, cents = $3, used_on = null, updated_at = now() where id = $1`, [slot.id, slot.dueOn, slot.cents]);
    } else if (row.credit_due !== row.due_on) {
      slot.dueOn = String(row.credit_due);
      await client.query(`update family_referral_payments set due_on = $2::date, updated_at = now() where id = $1`, [slot.id, slot.dueOn]);
    }
    slots.push(slot);
  }
  return { slots, canceledByStaff };
}

/** Nothing is collected here for these, or a person has a question about them first, so no free payment is put on them. */
const CAN_TAKE = new Set(['pays_in_person', 'unpaid_in_person', 'older_period', 'late', 'over_day_cap', 'account_credit']);
const elsewhere = (line: PlanLine) => line.deskOnly || line.reason === 'before_start' || line.blockedBy === 'no_start_date' || line.blockedBy === 'school_billing_off';
const canTake = (line: PlanLine) => line.kind === 'due' && !elsewhere(line) && !line.deskPaidCents && line.tuitionCents + line.creditCents > 0
  && (line.action === 'charge' || line.action === 'split' || line.action === 'no_method' || CAN_TAKE.has(line.reason || ''));
/** One that is already on a bill stays there while that bill is still to come, on hold, or waiting. */
const stays = (line: PlanLine) => !elsewhere(line) && line.tuitionCents + line.creditCents > 0
  && !['gymdesk_payment', 'crm_payment', 'already_paid', 'already_handled', 'no_charge', 'skipped_by_staff', 'cancelled', 'no_membership', 'trial', 'replaced', 'no_active_student', 'two_schedules', 'unknown_cadence'].includes(line.reason || '');

const requestKey = (awardId: string, slot: number, turn: number): string => {
  const hex = createHash('sha256').update(`family-referral:${awardId}:${slot}:${turn}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

type Bill = PlanLine & { cadence: string | null };

async function comingBills(client: Sql, familyId: string, today: string): Promise<Bill[]> {
  const schedules = (await client.query(
    `select s.id::text as id, s.billing_cadence as cadence from imported_billing_schedules s join memberships ms on ms.id = s.membership_id
      where ms.family_id = $1 and s.schedule_status = 'active' and s.location_id = any($2::text[]) order by s.id`, [familyId, REFERRAL_SCHOOLS],
  )).rows;
  if (!schedules.length) return [];
  const cadence = new Map(schedules.map(row => [String(row.id), cadenceOf(String(row.cadence || ''))]));
  const { lines } = await planBillingRun(db(client), { on: addDays(today, DAYS_AHEAD), since: today, locationIds: REFERRAL_SCHOOLS, scheduleIds: [...cadence.keys()] });
  return lines.filter(line => isReferralSchool(line.locationId)).map(line => ({ ...line, cadence: cadence.get(line.scheduleId) || null }));
}

/** One reward, in quarters: 1 monthly payment, 2 every 2 weeks, or 4 every week. */
const WHOLE = 4;
/** How many payments of this rhythm what is left comes to, to the nearest whole one. Half of one counts as one. */
const comesOut = (left: number, partOf: number) => Math.max(0, Math.floor((left * partOf) / WHOLE + 0.5));

/**
 * Put what this family earned on its next tuition bills, and keep it right: the credit is always the
 * price of the bill it is on, up or down. Rewards wait their turn, one bill each. Safe to repeat.
 */
export async function placeFamily(client: Sql, familyId: string, setting: ReferralSetting, today: string, by = SYSTEM): Promise<void> {
  if (!setting.on) return;
  const awards = (await client.query(
    `select id::text as id from family_referral_awards where referrer_family_id = $1 and (status in ('earned', 'placed') or (status = 'used' and updated_at > now() - interval '400 days')) order by earned_at, created_at, id for update`, [familyId],
  )).rows;
  const open: AwardRow[] = [];
  for (const row of awards) { const award = await loadAward(client, String(row.id)); if (award) open.push(award); }
  if (!open.length) return;
  const synced = await syncPayments(client, open.map(award => award.id), by);
  let slots = synced.slots;
  for (const award of open.filter(one => synced.canceledByStaff.has(one.id))) {
    // Somebody canceled the credit on the profile. It does not come back by itself.
    await takeBack(client, award, 'credit_canceled', 'The credit was canceled on the profile.', by, 'check');
    slots = slots.filter(slot => slot.awardId !== award.id || slot.state === 'used');
  }
  const going = open.filter(award => award.status === 'earned' || award.status === 'placed' || (award.status === 'used' && slots.some(slot => slot.awardId === award.id && slot.state === 'placed')));
  if (going.length) {
    const bills = await comingBills(client, familyId, today);
    const ours = new Set(slots.map(slot => slot.creditId));
    const chosen = new Set((await client.query(
      `select id::text as id from tuition_credits where schedule_id = any($1::uuid[]) and not voided and remaining_cents > 0`, [[...new Set(bills.map(bill => bill.scheduleId))]],
    )).rows.map(row => String(row.id)).filter(id => !ours.has(id)));
    const taken = new Set<string>(slots.map(slot => `${slot.scheduleId}:${slot.dueOn}`));
    const choices = bills.filter(bill => canTake(bill) && bill.billOn >= today && !bill.creditUses.some(use => chosen.has(use.creditId)))
      .sort((a, b) => a.dueOn.localeCompare(b.dueOn) || (b.tuitionCents + b.creditCents) - (a.tuitionCents + a.creditCents) || a.scheduleId.localeCompare(b.scheduleId));
    for (const award of going) {
      const mine = () => slots.filter(slot => slot.awardId === award.id).sort((a, b) => a.dueOn.localeCompare(b.dueOn) || a.slot - b.slot);
      // What bills already used stays used. The rest follows how the family pays now.
      let left = mine().filter(slot => slot.state === 'used').reduce((sum, slot) => sum - WHOLE / slot.partOf, WHOLE);
      for (const slot of mine().filter(one => one.state === 'placed')) {
        const bill = bills.find(line => line.scheduleId === slot.scheduleId && line.dueOn === slot.dueOn && stays(line));
        const partOf = bill ? paymentsFor(bill.cadence) : slot.partOf;
        // That payment is not coming any more: it was skipped, paid, or the plan changed. The next one is free instead.
        const why = !bill ? 'That payment is not coming any more.' : !comesOut(left, partOf) ? 'The family pays another way now, so this one is not free.' : '';
        if (why && await cancelPayment(client, slot.id, why, by)) {
          slots = slots.filter(one => one !== slot);
          if (bill) taken.delete(`${slot.scheduleId}:${slot.dueOn}`);
          continue;
        }
        if (bill) await setPrice(client, slot, freeCents(bill, bill.cadence), by);
        if (partOf !== slot.partOf) {
          await client.query(`update family_referral_payments set part_of = $2, updated_at = now() where id = $1`, [slot.id, partOf]);
          slot.partOf = partOf;
        }
        left -= WHOLE / partOf;
      }
      let partOf = mine().at(-1)?.partOf || null;
      for (;;) {
        const first = mine()[0];
        const free = choices.filter(bill => !taken.has(`${bill.scheduleId}:${bill.dueOn}`));
        // Two in a row are the same student's.
        const same = first && free.filter(bill => bill.scheduleId === first.scheduleId);
        const asked = award.chosenScheduleId ? free.filter(bill => bill.scheduleId === award.chosenScheduleId) : [];
        const bill = (same?.length ? same : asked.length ? asked : free)[0];
        if (bill) partOf = paymentsFor(bill.cadence);
        if (!bill || !comesOut(left, partOf!) || !await stillOpen(client, bill)) break;
        const slot = await put(client, award, [1, 2, 3, 4].find(no => !mine().some(one => one.slot === no))!, bill, by);
        taken.add(`${bill.scheduleId}:${bill.dueOn}`);
        slots.push(slot);
        left -= WHOLE / slot.partOf;
      }
      const count = partOf ? mine().length + comesOut(left, partOf) : null;
      if (count !== award.paymentsCount) {
        award.paymentsCount = count;
        await client.query(`update family_referral_awards set payments_count = $2 where id = $1`, [award.id, count]);
      }
    }
  }
  for (const award of open.filter(one => ['earned', 'placed', 'used'].includes(one.status))) {
    const mine = slots.filter(slot => slot.awardId === award.id);
    const status = mine.length && mine.filter(slot => slot.state === 'used').length >= (award.paymentsCount || 1) ? 'used' : mine.some(slot => slot.state === 'placed') ? 'placed' : 'earned';
    if (status !== award.status) await moveAward(client, award, { status }, by);
  }
}

async function put(client: Sql, award: AwardRow, no: number, bill: Bill, by: string): Promise<Slot> {
  const cents = freeCents(bill, bill.cadence);
  const partOf = paymentsFor(bill.cadence);
  const turn = Number((await client.query(`select count(*)::int as n from family_referral_payments where award_id = $1 and slot = $2`, [award.id, no])).rows[0].n) + 1;
  const own = bill.memberIds.length ? (await client.query(`select id::text as id from members where id = any($1::uuid[]) and family_id = $2 order by id limit 1`, [bill.memberIds, bill.familyId])).rows[0] : null;
  const creditId = await insertCredit(client as never, {
    familyId: bill.familyId!, memberId: own ? String(own.id) : null, locationId: bill.locationId, amountCents: cents, reason: 'referral_reward', expiresOn: null,
    issuedBy: await staffId(client as never, by), actorEmail: by, note: REFERRAL_LABEL, scheduleId: bill.scheduleId, dueOn: bill.dueOn, requestKey: requestKey(award.id, no, turn),
  });
  const id = String((await client.query(
    `insert into family_referral_payments (award_id, slot, schedule_id, due_on, cents, credit_id, part_of) values ($1, $2, $3, $4::date, $5, $6, $7) returning id::text as id`, [award.id, no, bill.scheduleId, bill.dueOn, cents, creditId, partOf],
  )).rows[0].id);
  await note(client, { awardId: award.id, familyId: bill.familyId, action: 'free_payment', after: { slot: no, scheduleId: bill.scheduleId, dueOn: bill.dueOn, cents }, by, locationId: bill.locationId });
  return { id, awardId: award.id, slot: no, scheduleId: bill.scheduleId, dueOn: bill.dueOn, cents, creditId, state: 'placed', partOf };
}

/** The price of the bill changed, so the credit does too. */
async function setPrice(client: Sql, slot: Slot, cents: number, by: string): Promise<void> {
  if (cents === slot.cents || cents <= 0) return;
  const row = (await client.query(
    `with old as (select c.id, c.remaining_cents from tuition_credits c where c.id = $1 and not c.voided and ${HELD} = 0)
     update tuition_credits t set amount_cents = $2, remaining_cents = $2 from old where t.id = old.id returning t.family_id, t.location_id, old.remaining_cents as had`, [slot.creditId, cents])).rows[0];
  if (!row) return; // A bill is using it right now.
  await client.query(
    `insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, actor_email, note) values ($1, $2, 'adjusted', $3, $4, $5, 'The price of the payment changed.')`, [slot.creditId, row.family_id, cents - Number(row.had), cents, by]);
  await client.query(`update family_referral_payments set cents = $2, updated_at = now() where id = $1`, [slot.id, cents]);
  await note(client, { awardId: slot.awardId, familyId: String(row.family_id), action: 'price_changed', before: { cents: slot.cents }, after: { cents }, by, locationId: String(row.location_id) });
  slot.cents = cents;
}

/** The billing run locks the same row before it charges, so the bill is still open here, or already gone. */
async function stillOpen(client: Sql, bill: PlanLine): Promise<boolean> {
  const row = (await client.query(`select coalesce(crm_next_bill_on, gymdesk_next_bill_on)::text as due_on from imported_billing_schedules where id = $1 and schedule_status = 'active' for update`, [bill.scheduleId])).rows[0];
  if (!row || !row.due_on || String(row.due_on) > bill.dueOn) return false;
  const item = (await client.query(`select status from recurring_billing_items where schedule_id = $1 and bill_date = $2::date for update`, [bill.scheduleId, bill.dueOn])).rows[0];
  return !item || item.status === 'planned';
}

// ---------------------------------------------------------------------------
// The morning step.
// ---------------------------------------------------------------------------

/** New families that enrolled on a page that did not ask who sent them, or whose lead was turned into a member another way. */
async function sweepNewFamilies(pool: SqlPool, setting: ReferralSetting): Promise<number> {
  const rows = (await pool.query(
    `select distinct m.family_id::text as family_id, (array_agg(m.id::text order by ms.started_on, m.id))[1] as member_id, (array_agg(ms.location_id order by ms.started_on, m.id))[1] as location_id
       from referrals r left join leads l on l.id = r.referred_lead_id
       join members m on m.id = l.converted_member_id or m.id = r.referred_member_id or m.family_id in (
         select gf.family_id from guardian_families gf join guardians g on g.id = gf.guardian_id
          where lower(btrim(g.email)) in (lower(btrim(r.referred_email)), lower(btrim(l.email))) and g.email like '%@%')
       join membership_members mm on mm.member_id = m.id join memberships ms on ms.id = mm.membership_id left join plans p on p.id = ms.plan_id
      where r.created_at >= $1::timestamptz and r.status not in ('rejected', 'expired', 'voided') and r.location_id = any($2::text[]) and ms.location_id = any($2::text[]) and ms.status::text in ${LIVE}
        and coalesce(p.name, '') !~* '${TRY_PLAN}' and coalesce(p.amount_cents, 1) > 0
        and not exists (select 1 from family_referral_awards a where a.referral_id = r.id or a.new_family_id = m.family_id)
        and not ${TRAINED('m.family_id', 'r.created_at', '$2')}
      group by m.family_id order by 1 limit 200`, [setting.startsAt, REFERRAL_SCHOOLS],
  )).rows;
  let linked = 0;
  for (const row of rows) {
    if (await withTx(pool, client => linkReferral(client, { familyId: String(row.family_id), memberId: String(row.member_id), locationId: String(row.location_id), by: SYSTEM }))) linked += 1;
  }
  return linked;
}

export type ReferralRun = { off?: true; linked?: number; looked?: number; families?: number; failed: string[] };

/**
 * Every morning, before the billing run. Each reward is on its own, so one problem does not stop the
 * others. Off: does nothing, except cancel a credit that a bill gave back after the switch was turned off.
 */
export async function runFamilyReferrals(pool: SqlPool, input: { now?: Date; familyId?: string } = {}): Promise<ReferralRun> {
  const today = chicagoToday(input.now || new Date());
  const setting = await referralSetting(pool);
  const stuck = await cancelReturned(pool, setting.on);
  if (!setting.on) return { off: true, failed: stuck };
  const out: ReferralRun = { linked: input.familyId ? 0 : await sweepNewFamilies(pool, setting), looked: 0, families: 0, failed: stuck };
  if (!input.familyId) await followMerges(pool, out);
  const awards = (await pool.query(
    `select id::text as id from family_referral_awards
      where (status in ('waiting', 'earned', 'placed') or (status = 'check' and reason = 'untied') or (status = 'taken_back' and reason = 'money_back') or (status = 'used' and updated_at > now() - interval '400 days'))
        and ($1::uuid is null or referrer_family_id = $1) order by created_at, id`, [input.familyId || null],
  )).rows;
  for (const row of awards) {
    try {
      await withTx(pool, async client => {
        const held = await lockAward(client, String(row.id));
        if (held) await reviewAward(client, held.award, held.setting, today);
      });
      out.looked! += 1;
    } catch (err) { out.failed.push(failed(err, { awardId: String(row.id) })); }
  }
  const families = (await pool.query(
    `select distinct a.referrer_family_id::text as id from family_referral_awards a
      where (a.status in ('earned', 'placed') or (a.status = 'used' and a.updated_at > now() - interval '400 days')) and ($1::uuid is null or a.referrer_family_id = $1) order by 1`, [input.familyId || null],
  )).rows;
  for (const row of families) {
    try {
      await placeFor(pool, String(row.id), today);
      out.families! += 1;
    } catch (err) { out.failed.push(failed(err, { familyId: String(row.id) })); }
  }
  return out;
}

/** A reward that is over. Nothing it left behind may lower a bill. */
const OVER = ['taken_back', 'check', 'declined'];

/**
 * A bill can give its credit back long after the reward is over or the switch is off: it was declined and
 * then waived, or its payment was refunded. Then that credit must not lower another bill.
 */
async function cancelReturned(pool: SqlPool, on: boolean): Promise<string[]> {
  const stuck: string[] = [];
  if (!(await pool.query(`select to_regclass('public.family_referral_payments') is not null as there`)).rows[0]?.there) return stuck;
  const awards = (await pool.query(
    `select distinct a.id::text as id from family_referral_payments p join tuition_credits c on c.id = p.credit_id join family_referral_awards a on a.id = p.award_id
      where (not $1 or a.status = any($2::text[])) and (p.state = 'placed' or (p.state = 'used' and not c.voided and c.remaining_cents > 0)) order by 1`, [on, OVER],
  )).rows;
  for (const row of awards) {
    try {
      await withTx(pool, async client => {
        const held = await lockAward(client, String(row.id));
        if (!held || (held.setting.on && !OVER.includes(held.award.status))) return;
        const { slots } = await syncPayments(client, [held.award.id], SYSTEM);
        for (const slot of slots.filter(one => one.state === 'placed')) await cancelPayment(client, slot.id, 'A bill gave this free payment back, and the reward is over.', SYSTEM);
      });
    } catch (err) { stuck.push(failed(err, { awardId: String(row.id) })); }
  }
  return stuck;
}

/** Two records of one household were put together, so a reward follows the family. The two families of a reward can turn out to be one. */
async function followMerges(pool: SqlPool, out: ReferralRun): Promise<void> {
  const rows = (await pool.query(
    `select a.id::text as id, ${AFTER_MERGE('a.referrer_family_id')}::text as referrer, ${AFTER_MERGE('a.new_family_id')}::text as new_family
       from family_referral_awards a join families f on f.id in (a.referrer_family_id, a.new_family_id) and f.merged_into is not null
      where a.status <> 'declined' group by a.id order by a.created_at, a.id`,
  )).rows;
  for (const row of rows) {
    try {
      await withTx(pool, async client => {
        const held = await lockAward(client, String(row.id));
        if (!held || held.award.status === 'declined') return;
        const { award } = held;
        const to = { referrer: text(row.referrer), newFamily: String(row.new_family) };
        const twice = await client.query(`select 1 from family_referral_awards where new_family_id = $1 and id <> $2 and status <> 'declined'`, [to.newFamily, award.id]);
        if (to.referrer === to.newFamily || twice.rowCount) return await takeBack(client, award, twice.rowCount ? 'already_rewarded' : 'self_referral', 'The two records are one family now.', SYSTEM, 'declined');
        await client.query(`update family_referral_awards set referrer_family_id = $2, new_family_id = $3, updated_at = now() where id = $1`, [award.id, to.referrer, to.newFamily]);
        await note(client, { awardId: award.id, familyId: to.newFamily, action: 'merged', before: { referrerFamilyId: award.referrerFamilyId, newFamilyId: award.newFamilyId }, after: { referrerFamilyId: to.referrer, newFamilyId: to.newFamily }, by: SYSTEM, locationId: award.locationId });
      });
    } catch (err) { out.failed.push(failed(err, { awardId: String(row.id) })); }
  }
}

function failed(err: unknown, who: Record<string, string>): string {
  console.error(JSON.stringify({ event: 'family_referral_failed', ...who, message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }));
  return Object.values(who)[0];
}

export function placeFor(pool: SqlPool, familyId: string, today: string, by = SYSTEM): Promise<void> {
  return withTx(pool, async client => {
    await holdSwitch(client);
    const setting = await referralSetting(client);
    if (!setting.on) return;
    await holdFamilies(client, [familyId]);
    await placeFamily(client, familyId, setting, today, by);
  });
}

/**
 * Something about this family's bills changed: a price, a plan, a hold, or a bill that staff closed. The
 * morning step does the same, so a problem here only waits until then. Off: only cancels what a bill gave back.
 */
export async function referralsAfterChange(pool: SqlPool, where: { scheduleId?: string; familyId?: string; membershipId?: string; itemId?: string }, now = new Date()): Promise<void> {
  try {
    const { on } = await referralSetting(pool);
    await cancelReturned(pool, on);
    if (!on) return;
    const families = (await pool.query(
      `select distinct a.referrer_family_id::text as id from family_referral_awards a
        where a.status in ('earned', 'placed') and (a.referrer_family_id = $1::uuid or a.referrer_family_id = (select family_id from memberships where id = $2::uuid)
           or a.referrer_family_id in (select ms.family_id from memberships ms join imported_billing_schedules s on s.membership_id = ms.id
                                        where s.id = $3::uuid or s.id = (select schedule_id from recurring_billing_items where id = $4::uuid)))`,
      [where.familyId || null, where.membershipId || null, where.scheduleId || null, where.itemId || null],
    )).rows;
    for (const row of families) await placeFor(pool, String(row.id), chicagoToday(now));
  } catch (err) { failed(err, where as Record<string, string>); }
}

/** Of these credits, the ones that are a free payment from a referral. */
export async function referralCredits(conn: Pick<Sql, 'query'>, creditIds: string[]): Promise<Set<string>> {
  if (!creditIds.length) return new Set();
  return new Set((await conn.query(`select id::text as id from tuition_credits where id = any($1::uuid[]) and reason = 'referral_reward' and note = $2`, [creditIds, REFERRAL_LABEL])).rows.map(row => String(row.id)));
}

/** The word staff see next to the credit on each of these bills: "Referral: free payment", or null for any other credit. */
export async function creditLabels(conn: Pick<Sql, 'query'>, lines: Array<{ creditUses: Array<{ creditId: string }> }>): Promise<Array<string | null>> {
  const free = await referralCredits(conn, [...new Set(lines.flatMap(line => line.creditUses.map(use => use.creditId)))]);
  return lines.map(line => (line.creditUses.length && line.creditUses.every(use => free.has(use.creditId)) ? REFERRAL_LABEL : null));
}

const longDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' });
/** "March 1" or "March 1 and March 15" */
export function daysText(days: string[]): string {
  const words = days.map(day => longDay.format(new Date(`${day}T00:00:00Z`)));
  return words.length < 2 ? words[0] || '' : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}
