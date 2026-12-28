/**
 * Getting both payers of a split ready: a second contact becomes a person of their own, each
 * payer is emailed a private link when staff press Send, and each agrees to their own share, on
 * that link, in the portal, or in person.
 *
 * No message, page, or answer here names the other payer. Nothing is sent by saving, and nothing
 * here charges anything.
 */
import { randomBytes } from 'node:crypto';
import { toE164 } from './automation-run.ts';
import type { Actor } from './auth.ts';
import { planFamily } from './billing-family.ts';
import { nextRun, schoolsCharging } from './billing-next-run.ts';
import { findCardPayload } from './card-guard.ts';
import { linkSavesCards, type CardRescueEnv } from './card-rescue.ts';
import { chicagoInstant, chicagoToday } from './dates.ts';
import { dbOutboundLog } from './outbound-log.ts';
import { deliverOutbound, type OutboundDeps, type OutboundEnv } from './outbound.ts';
import { resendSender } from './email-resend.ts';
import { isValidEmail } from './email-send.ts';
import { CrmError } from './errors.ts';
import { claimKeyOk } from './gateway-claim.ts';
import { featureOn } from './feature-flags.ts';
import { handleGuardianEdit } from './guardian-edit.ts';
import { addDays } from './hold-proration.ts';
import { isSuppressed } from './message-suppressions.ts';
import { payersOf } from './payer-scope.ts';
import { fullSchoolName } from './payment-followup.ts';
import { cardIsExpired, type Queryable } from './payment-link.ts';
import { dropUnusedMethod, nextForPayer, PAID_ALREADY, recordAdded } from './payment-method-service.ts';
import {
  AGREE_DAYS, agreementFor, auditSplit, chargeDay, everyWords, feesFor, kidInScope, listed, loadTuition, longDay, money, payerBills, payerMethodAt, payerState, saveAgreement, sha256,
  splitInScope, type Agreement, type PayerBill, type PayerState,
} from './payment-splits.ts';
import { savedMethodLabel } from './pos-method.ts';
import { assertRateLimit, type PublicGuardEnv } from './public-guard.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { platformRoleOf } from './scope.ts';
import { familyContactEmail } from './school-senders.ts';
import { savedSettings } from './school-settings-read.ts';
import { loadSplits, realEmail, type Slot, type SplitPayer, type SplitTerms } from './split-terms.ts';
import { stillInTimeSql } from './split-time.ts';
import { loadAcceptPublicConfig, vaultMemberPaymentMethod } from './staff-payment-vault.ts';


export type SplitEnv = CardRescueEnv & OutboundEnv & PublicGuardEnv & { RESEND_API_KEY?: string; MANUAL_PAYMENTS_ENABLED?: string };
export type VaultDeps = Pick<Parameters<typeof vaultMemberPaymentMethod>[0], 'vault' | 'fetchProfile' | 'gatewayDeps'>;

const LINK_DAYS = AGREE_DAYS;
const PAGE = 'https://staff.lvlupma.com/crm/preview/split-setup.html#t=';

// ---------------------------------------------------------------------------
// One payer of one split, with everything they pay.
// ---------------------------------------------------------------------------

export type PayerPlan = { terms: SplitTerms; payer: SplitPayer; bills: PayerBill[]; state: PayerState; agreement: Agreement; charging: (locationId: string) => boolean; unpaid: OwnUnpaid[] };

/** A share of this payer that is due and that nothing will charge by itself. */
export type OwnUnpaid = { students: string[]; dueOn: string; leftCents: number; checking: boolean };

const planOf = async (db: Queryable, scheduleId: string, shareId: string, today: string) => (await planFamily(db, { scheduleId, on: today, shareId })).lines.find(row => row.share?.id === shareId);

/** They may have paid this share already, and staff still have to say so. */
async function paidMaybe(db: Queryable, scheduleId: string, shareId: string, today: string): Promise<boolean> {
  const line = await planOf(db, scheduleId, shareId, today);
  return !!line?.reason && PAID_ALREADY.has(line.reason);
}

async function unpaidOf(db: Queryable, familyId: string, guardianId: string, today: string): Promise<OwnUnpaid[]> {
  const rows = (await db.query(
    `select x.id::text as id, i.schedule_id::text as schedule_id, i.bill_date::text as due_on, x.amount_cents - x.paid_cents as left_cents, x.paid_cents, ${stillInTimeSql('$3::date')} as in_time,
            (select array_agg(btrim(m.first_name) order by m.first_name, m.id) from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = i.membership_id) as names
       from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join memberships ms on ms.id = i.membership_id
      where ms.family_id = $1 and x.guardian_id = $2 and i.status = 'split' and x.status in ('due', 'declined', 'error') and x.retry_on is null order by i.bill_date, x.id`, [familyId, guardianId, today])).rows;
  return (await Promise.all(rows.map(async (row): Promise<OwnUnpaid[]> => {
    const line = await planOf(db, String(row.schedule_id), String(row.id), today);
    // They agreed, and the next run takes it. Or they still have time to, and it is one of the bills they agree to now.
    if (row.in_time && (line?.action === 'share' || (line?.reason === 'share_waits_to_agree' && !Number(row.paid_cents)))) return [];
    return [{ students: ((row.names || []) as unknown[]).map(String), dueOn: String(row.due_on), leftCents: Number(row.left_cents), checking: !!line?.reason && PAID_ALREADY.has(line.reason) }];
  }))).flat();
}

/** Never says who paid: it can be the other parent. */
const CHECKING = 'The school is checking this bill. Please wait to pay it until you hear from the school.';
const unpaidWords = (unpaid: OwnUnpaid[]): string[] => unpaid.map(share => `Your ${longDay(share.dueOn)} share of ${money(share.leftCents)}${share.students.length ? ` for ${listed(share.students)}` : ''} is not paid yet. ${share.checking ? CHECKING : 'Please pay it at the front desk.'}`);

const shortDay = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' });
const nth = (day: number) => `${day}${day % 10 === 1 && day !== 11 ? 'st' : day % 10 === 2 && day !== 12 ? 'nd' : day % 10 === 3 && day !== 13 ? 'rd' : 'th'}`;

/** Bills staff gave this payer time to agree to, while that time runs. */
const inTime = (plan: Pick<PayerPlan, 'bills' | 'agreement'>, today: string) => (plan.agreement.firstChargeOn ? plan.bills.filter(bill => bill.shareCents > 0 && !!bill.agreeBy && today <= bill.agreeBy) : []);

/**
 * When the first payment is taken and when the ones after it are, for a payer who still has time to
 * agree to a bill. Empty for everybody else. `takenOn`: they agreed, so the day is known.
 * `once`: what they still do before it is taken.
 */
function firstPaymentWords(plan: Pick<PayerPlan, 'bills' | 'agreement'>, today: string, takenOn?: string, once = 'add it'): string {
  const soon = inTime(plan, today);
  if (!soon.length) return '';
  const paying = plan.bills.filter(bill => bill.shareCents > 0);
  const kid = (bill: PayerBill) => (paying.length > 1 ? ` for ${listed(bill.tuition.firstNames)}` : '');
  const says = soon.map(bill => {
    const monthly = bill.tuition.cadence === 'monthly';
    const what = monthly ? new Date(bill.on + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long' }) : `the bill of ${shortDay(bill.on)}`;
    const when = takenOn ? `is taken on ${shortDay([takenOn, bill.on].sort()[1])}` : `is taken the morning after you ${once}${bill.on > today ? `, but not before ${shortDay(bill.on)}` : ''}`;
    const after = !monthly ? `${everyWords(bill.tuition.cadence)}, counted from ${shortDay(bill.on)}` : bill.tuition.anchorDay > 28 ? `on the ${nth(bill.tuition.anchorDay)} of each month, or the last day of a shorter month` : `on the ${nth(bill.tuition.anchorDay)} of each month`;
    return `Your first payment of ${money(bill.shareCents)}${kid(bill)} is for ${what} and ${when}. After that it is taken ${after}.`;
  });
  return [...says, ...paying.filter(bill => !soon.includes(bill)).map(bill => `The first payment of ${money(bill.shareCents)} for ${listed(bill.tuition.firstNames)} is on ${shortDay(bill.on)}.`)].join(' ');
}

/** "January 8": the last day that still works, for them and for a link that ends on `linkEnds`. */
const lastDay = (plan: Pick<PayerPlan, 'bills' | 'agreement'>, today: string, linkEnds: string): string | null => {
  const days = inTime(plan, today).map(bill => bill.agreeBy!);
  return days.length ? shortDay([...days, linkEnds].sort()[0]) : null;
};

export async function payerPlan(db: Queryable, env: SplitEnv, terms: SplitTerms, slot: Slot, now: Date, short = false): Promise<PayerPlan> {
  const today = chicagoToday(now);
  const payer = terms.payers.find(row => row.slot === slot)!;
  const family = (await loadSplits(db, [terms.familyId])).get(terms.familyId)!;
  const bills = payerBills(terms, slot, await loadTuition(db, terms.familyId, today), family);
  const charging = await schoolsCharging(db, env, now, chargeDay(bills));
  const fees = await feesFor(db, bills);
  return {
    terms, payer, bills, charging, state: payerState(payer, bills, today, fees), agreement: await agreementFor({ terms, slot, bills, fees, charging, short }),
    unpaid: await unpaidOf(db, terms.familyId, payer.guardianId, today),
  };
}

const reload = async (db: Queryable, familyId: string, splitId: string) => (await loadSplits(db, [familyId])).get(familyId)?.terms.find(row => row.id === splitId);
const slotOf = (value: unknown): Slot => { if (String(value) !== '1' && String(value) !== '2') throw new CrmError(404, 'not_found', 'Not found.'); return Number(value) as Slot; };
const open = (terms: SplitTerms) => { if (terms.endsOn) throw new CrmError(409, 'ended', 'These split payments ended or changed. Load the page again.'); };

/** Their own method that would pay the first bill, to name in the agreement. */
const methodNow = (plan: PayerPlan, today: string) => {
  const first = plan.bills.find(bill => bill.shareCents > 0);
  return first ? payerMethodAt(plan.payer, first.tuition.merchantLocationId, [today, first.on].sort()[1]) : null;
};

// ---------------------------------------------------------------------------
// The second contact becomes a person.
// ---------------------------------------------------------------------------

const isLead = (actor: Actor) => actor.role === 'admin' || ['owner', 'school_lead'].includes(platformRoleOf(actor));
const leadsOnly = () => new CrmError(403, 'forbidden', 'Only an owner or a school lead can type or change a parent’s email, because the email is how they sign in.');

export async function createPayer(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<{ guardianId: string; name: string; email: string | null }> {
  const kid = await kidInScope(pool, actor, assertUuid(String(body.memberId || '')));
  const clean = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ');
  const [first, last] = [clean(body.firstName), clean(body.lastName)];
  if (!first || !last || first.length > 80 || last.length > 80) throw new CrmError(400, 'bad_name', 'Type the first and last name.');
  const typed = clean(body.email).toLowerCase();
  if (typed && !isValidEmail(typed)) throw new CrmError(400, 'bad_email', 'Enter a valid email address.');
  const typedPhone = clean(body.phone);
  if (typedPhone && !toE164(typedPhone)) throw new CrmError(400, 'bad_phone', 'Enter a 10-digit phone number.');
  const fromId = body.fromGuardianId ? assertUuid(String(body.fromGuardianId)) : null;
  return withTx(pool, async tx => {
    await tx.query(`select 1 from families where id = $1 for update`, [kid.familyId]);
    const from = fromId ? (await tx.query(
      `select id, email, secondary_email, email_2, phone_2 from guardians where id = $1 and exists (select 1 from guardian_families gf where gf.guardian_id = guardians.id and gf.family_id = $2) for update`,
      [fromId, kid.familyId])).rows[0] : undefined;
    if (fromId && !from) throw new CrmError(404, 'not_found', 'Not found.');
    const others = from ? secondAddresses(from) : [];
    // Two other addresses: one of them may be the first parent's own. Only staff can tell.
    if (!typed && others.length > 1) throw new CrmError(409, 'choose_address', 'There are two other emails on this record. Choose the one that belongs to the second payer.', { emails: others });
    const email = typed || others[0] || '';
    if (email && !others.includes(email) && !isLead(actor)) throw leadsOnly();
    if (email && from && email === String(from.email || '').toLowerCase()) throw new CrmError(409, 'own_address', 'That is the first parent’s own email. The second payer needs their own.');
    const taken = email ? (await tx.query(
      `select g.id::text as id, btrim(concat_ws(' ', g.first_name, g.last_name)) as name, lower(g.email) = $1 as own,
              exists (select 1 from guardian_families gf where gf.guardian_id = g.id and gf.family_id = $2) as here
         from guardians g where (lower(g.email) = $1 or lower(g.secondary_email) = $1 or lower(g.email_2) = $1) and g.id is distinct from $3::uuid limit 1`,
      [email, kid.familyId, from?.id ?? null])).rows[0] : undefined;
    if (taken?.here) throw new CrmError(409, 'already_here', `${taken.name} is already on this family with that email. Choose them as the payer.`, { guardianId: taken.id, name: taken.name });
    if (taken) throw new CrmError(409, 'email_in_use', 'Another family already uses that email.');
    const phone = typedPhone ? toE164(typedPhone) : from?.phone_2 ?? null;
    const id = String((await tx.query(
      `insert into guardians (email, first_name, last_name, phone) values ($1, $2, $3, $4) returning id::text as id`,
      [email || `payer+${crypto.randomUUID()}@placeholder.invalid`, first, last || null, phone])).rows[0].id);
    // Not 'payer': the lists that ask for the first payer must keep finding the same person.
    await tx.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'contact')`, [kid.familyId, id]);
    if (from) {
      await moveContact(tx, { fromId: String(from.id), toId: id, email, phone: from.phone_2 == null ? null : String(from.phone_2) });
    }
    const saved = [['email', email], ['firstName', first], ['lastName', last]].filter(([, value]) => value);
    for (const [field, value] of saved) {
      await tx.query(
        `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
         values ($1, $2, 'staff', 'guardian.add', 'guardian', $3, $4, $5, null, $6, false, $7)`, [actor.email, actor.role, id, kid.familyId, field, value, kid.locationId]);
    }
    await tx.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'split_payer_added', 'guardian', $2, $3, $4::jsonb)`,
      [actor.email, id, kid.locationId, JSON.stringify({ familyId: kid.familyId, movedFrom: from?.id ?? null })]);
    return { guardianId: id, name: [first, last].filter(Boolean).join(' '), email: email || null };
  }).catch(rethrowDb);
}

/** The emails on a parent's record besides the one they sign in with. */
export const secondAddresses = (row: Record<string, unknown>): string[] => [...new Set([row.secondary_email, row.email_2].flatMap(value => realEmail(value)?.toLowerCase() || []))]
  .filter(email => email !== String(row.email || '').trim().toLowerCase());

/** The second contact is another person now. Only the address and phone that are theirs come off. An address nobody chose stays. */
const moveContact = (tx: Sql, input: { fromId: string; toId: string; email: string; phone: string | null }) => tx.query(
  `update guardians set secondary_email = case when lower(btrim(secondary_email)) = $3 then null else secondary_email end, email_2 = case when lower(btrim(email_2)) = $3 then null else email_2 end,
          phone_2 = case when phone_2 = $4 then null else phone_2 end, second_contact_moved_to = $2 where id = $1`, [input.fromId, input.toId, input.email, input.phone]);

/** Both payers have a record already, and one's own email is also kept as a second contact of the other. Take it off that one. */
export async function moveAddress(pool: SqlPool, actor: Actor, body: Record<string, unknown>): Promise<{ moved: true; email: string }> {
  const kid = await kidInScope(pool, actor, assertUuid(String(body.memberId || '')));
  const [fromId, toId] = [assertUuid(String(body.fromGuardianId || '')), assertUuid(String(body.toGuardianId || ''))];
  return withTx(pool, async tx => {
    await tx.query(`select 1 from families where id = $1 for update`, [kid.familyId]);
    const rows = (await tx.query(
      `select g.id::text as id, g.email, g.secondary_email, g.email_2, g.phone, g.phone_2 from guardians g join guardian_families gf on gf.guardian_id = g.id
        where gf.family_id = $1 and g.id = any($2::uuid[]) for update of g`, [kid.familyId, [fromId, toId]])).rows;
    const [from, to] = [fromId, toId].map(id => rows.find(row => row.id === id));
    const email = String(to?.email || '').trim().toLowerCase();
    if (!from || !to || fromId === toId || !realEmail(email) || !secondAddresses(from).includes(email)) throw new CrmError(409, 'nothing_to_move', 'That email is not on both records any more. Load the page again.');
    const phone = from.phone_2 && from.phone_2 === to.phone ? String(from.phone_2) : null;
    await moveContact(tx, { fromId, toId, email, phone });
    for (const [field, was] of [['secondaryEmail', from.secondary_email], ['email2', from.email_2]].filter(([, value]) => String(value || '').trim().toLowerCase() === email)) {
      await tx.query(
        `insert into profile_audit (actor_email, actor_role, actor_kind, action, entity_type, entity_id, family_id, field, old_value, new_value, changed_by_parent, location_id)
         values ($1, $2, 'staff', 'guardian.edit', 'guardian', $3, $4, $5, $6, null, false, $7)`, [actor.email, actor.role, fromId, kid.familyId, field, was, kid.locationId]);
    }
    return { moved: true as const, email };
  }).catch(rethrowDb);
}

/** Change a payer's own email, by the rule of the parent card. Links sent to the old one stop working. */
export async function changeAddress(pool: SqlPool, actor: Actor, splitId: string, slot: Slot, email: unknown): Promise<void> {
  const { terms, kids } = await splitInScope(pool, actor, splitId);
  const kid = kids.find(row => !terms.memberId || row.id === terms.memberId)!;
  const payer = terms.payers.find(row => row.slot === slot)!;
  const address = String(email || '').trim().toLowerCase();
  const mine = await pool.query(
    `select 1 from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 and g.id <> $2 and (lower(g.email) = $3 or lower(g.secondary_email) = $3 or lower(g.email_2) = $3)`,
    [terms.familyId, payer.guardianId, address]);
  if (address && mine.rowCount) throw new CrmError(409, 'email_in_use', 'The other person on this family uses that email. Each payer needs their own.');
  await handleGuardianEdit({ parts: ['v1', 'desk', 'members', kid.id, 'guardians', payer.guardianId], actor, body: { email: address }, pool });
  await endLinksOf(pool, splitId, slot);
}

const endLinksOf = (db: Queryable, splitId: string, slot: Slot) => db.query(
  `update split_setup_links set revoked_at = now() where split_id = $1 and slot = $2 and used_at is null and revoked_at is null`, [splitId, slot]);

// ---------------------------------------------------------------------------
// Agreeing, said by staff.
// ---------------------------------------------------------------------------

/** "They agreed in person", or take an agreement back when the payer asks. */
export async function agreedInPerson(pool: SqlPool, env: SplitEnv, actor: Actor, splitId: string, slot: Slot, body: Record<string, unknown>, now: Date): Promise<void> {
  const today = chicagoToday(now);
  await withTx(pool, async tx => {
    const { terms } = await splitInScope(tx, actor, splitId);
    if (body.agreed === false) {
      await tx.query(`update split_agreements set revoked_at = now(), revoked_by = $3, revoked_reason = $4 where split_id = $1 and slot = $2 and revoked_at is null`,
        [splitId, slot, actor.email, String(body.reason || '').slice(0, 300) || null]);
      await auditSplit(tx, actor.email, 'split_agreement_taken_back', splitId, terms.locationId, { slot });
      return;
    }
    const on = String(body.agreedOn || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || Number.isNaN(Date.parse(on)) || on > today) throw new CrmError(400, 'bad_date', 'Choose the day they agreed. It cannot be in the future.');
    const plan = await payerPlan(tx, env, terms, slot, now);
    if (plan.payer.byHand) throw new CrmError(409, 'pays_by_hand', 'This payer pays by hand, so there is nothing to agree to.');
    // After an end only the bills that are not split are left to agree to.
    if (!plan.agreement.terms.length || !plan.agreement.terms.every(term => term.whole)) open(terms);
    if (!plan.agreement.terms.length) throw new CrmError(409, 'nothing_to_pay', 'This payer has nothing to pay.');
    if (body.agreeKey !== plan.agreement.key) throw new CrmError(409, 'terms_changed', 'The amounts changed since you looked. Read them again.');
    const method = methodNow(plan, today);
    await saveAgreement(tx, { terms, payer: plan.payer, agreement: plan.agreement, profileId: method?.profileId ?? null, methodLabel: method?.label ?? '', how: 'staff_in_person', by: actor.email, on });
    await auditSplit(tx, actor.email, 'split_agreed_in_person', splitId, terms.locationId, { slot, agreedOn: on });
  }).catch(rethrowDb);
}

/** Staff told this payer the first charge date. Until then their share is by hand. */
export async function dateTold(pool: SqlPool, env: SplitEnv, actor: Actor, splitId: string, slot: Slot, body: Record<string, unknown>, now: Date): Promise<void> {
  await withTx(pool, async tx => {
    const { terms } = await splitInScope(tx, actor, splitId);
    open(terms);
    const plan = await payerPlan(tx, env, terms, slot, now);
    const next = plan.bills.filter(bill => bill.shareCents > 0).map(bill => bill.on).sort()[0];
    if (!plan.payer.agreement) throw new CrmError(409, 'needs_agreement', 'This payer has not agreed yet.');
    if (!next || body.firstChargeOn !== next) throw new CrmError(409, 'date_changed', next ? `The next bill is ${longDay(next)}. Tell them that day.` : 'This payer has nothing to pay.', { firstChargeOn: next ?? null });
    await tx.query(`update split_agreements set first_charge_on = $2::date, date_told_at = now(), date_told_by = $3 where id = $1`, [plan.payer.agreement.id, next, actor.email]);
    await auditSplit(tx, actor.email, 'split_date_told', splitId, terms.locationId, { slot, firstChargeOn: next });
  }).catch(rethrowDb);
}

// ---------------------------------------------------------------------------
// The setup email.
// ---------------------------------------------------------------------------

export type SetupEmail = { slot: Slot; name: string; to: string | null; subject: string; text: string; html: string; emailKey: string; canSend: boolean; why: string | null };

const LINK_HERE = '[Add a card or bank account]';

const escaped = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

/** The same words as the text, with one button and the plain link under it. */
export function emailHtml(text: string, url: string): string {
  const [before, after] = text.split(LINK_HERE);
  const says = (part: string) => part.split('\n\n').filter(row => row.trim()).map(row => `<p style="margin:0 0 16px">${escaped(row.trim()).replaceAll('\n', '<br>')}</p>`).join('');
  const link = escaped(url);
  return `<div style="max-width:560px;margin:0 auto;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1a1a1a">${says(before)}`
    + `<p style="margin:0 0 8px"><a href="${link}" style="display:inline-block;padding:14px 22px;border-radius:8px;background:#1a1a1a;color:#ffffff;font-weight:bold;text-decoration:none">Add a card or bank account</a></p>`
    + `<p style="margin:0 0 16px;font-size:13px;word-break:break-all">Or open this link: ${link}</p>${says(after || '')}</div>`;
}

/** One text for the preview and for the send. The link is put in at the end, so staff never see it. */
export async function setupEmail(plan: PayerPlan, today: string): Promise<SetupEmail> {
  const { payer, terms } = plan;
  const bills = plan.bills.filter(bill => bill.shareCents > 0);
  const school = listed([...new Set(bills.map(bill => fullSchoolName(bill.tuition.locationId)))]) || fullSchoolName(terms.locationId);
  const names = listed([...new Set(bills.flatMap(bill => bill.tuition.firstNames))]);
  const percent = terms.shareKind === 'percent' ? (payer.slot === 1 ? terms.firstPercent! : 100 - terms.firstPercent!) : null;
  const says = bills.map(bill => {
    const every = everyWords(bill.tuition.cadence);
    if (bill.whole) {
      const changes = bill.changes.map(change => ` From ${longDay(change.on)} it is ${money(change.shareCents)}.`).join('');
      return `You also pay all of ${listed(bill.tuition.firstNames)}'s tuition${bill.until ? ` before ${longDay(bill.until)}` : ''}, ${money(bill.shareCents)} ${every}.${changes}`;
    }
    const share = bill.otherCents === 0 ? `You pay all of it, ${money(bill.shareCents)} ${every}.`
      : `It is set up as two payments, and your share is ${percent == null ? '' : `${percent}%, `}${money(bill.shareCents)} ${every}.`;
    const later = bill.changes.map(change => ` From ${longDay(change.on)} the price is ${money(change.priceCents)} and your share is ${money(change.shareCents)}.`).join('');
    return `${listed(bill.tuition.firstNames)}'s tuition is ${money(bill.priceCents)} ${every}. ${share}${later}`;
  });
  const first = plan.agreement.firstChargeOn;
  const only = bills.some(bill => bill.whole) ? 'You will be charged only for what is listed here.' : 'You will be charged only for your own share.';
  // Staff gave time to agree: by when, what the first payment is for, and when it is taken.
  const by = lastDay(plan, today, addDays(today, LINK_DAYS));
  const subject = `Your share of ${names}'s tuition at ${school}`;
  // It never says who the other parent is.
  const isNew = bills.some(bill => !bill.whole)
    ? `We have something new. Two parents can now split ${names}'s tuition, and each parent adds their own card or bank account.`
    : 'Each parent now adds their own card or bank account.';
  const text = [
    `Hi ${payer.firstName || 'there'},`,
    `${isNew} Your card stays private. You cannot see the other parent's card, and they cannot see yours.`,
    says.join('\n'),
    by ? `Please add your card or bank account by ${by}. ${firstPaymentWords(plan, today)} ${only}`
      : first ? `Your first charge is on ${longDay(first)}. ${only}`
      : `We will confirm the date of your first charge. Until then, keep paying the way you do now. ${only}`,
    ...unpaidWords(plan.unpaid),
    ['Please add your card or bank account, and tick the box to agree.', plan.agreement.feeText].filter(Boolean).join(' '),
    LINK_HERE,
    `This link is for you only and works until ${longDay(addDays(today, LINK_DAYS))}. The amount can change only if the price changes, and we will tell you first. Questions: reply to this email.`,
    school,
  ].join('\n\n');
  const why = terms.endsOn ? 'This split ended or changed.' : payer.byHand ? 'Pays by hand, so there is nothing to set up.' : !bills.length ? 'Has nothing to pay.' : !payer.email ? 'No email on file. Add one first.' : null;
  return { slot: payer.slot, name: payer.name, to: payer.email, subject, text, html: emailHtml(text, LINK_HERE), canSend: !why, why, emailKey: await sha256(JSON.stringify([terms.id, payer.slot, payer.email, subject, text])) };
}

const WHY_NOT: Record<string, string> = {
  disabled: 'Sending email is turned off.', suppressed: 'This address opted out or bounced before.', dropped: 'Sending is limited to test addresses right now.',
  deferred: 'It is waiting to go out later.', failed: 'The email service did not take it.', skipped: 'It was not sent.',
};

async function makeLink(db: Queryable, input: { terms: SplitTerms; slot: Slot; by: string; to: string | null; key: string | null; now: Date }): Promise<{ id: string; url: string; expiresOn: string } | null> {
  const token = randomBytes(24).toString('base64url');
  // It works to the end of the day it names.
  const expiresOn = addDays(chicagoToday(input.now), LINK_DAYS);
  const expires = new Date(chicagoInstant(addDays(expiresOn, 1)).getTime() - 1);
  const row = (await db.query(
    `insert into split_setup_links (split_id, slot, token_hash, sent_to, outbound_key, created_by, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (outbound_key) do nothing returning id::text as id`,
    [input.terms.id, input.slot, await sha256(token), input.to, input.key, input.by, input.now.toISOString(), expires.toISOString()])).rows[0];
  if (!row) return null;
  await db.query(`update split_setup_links set revoked_at = now() where split_id = $1 and slot = $2 and id <> $3 and used_at is null and revoked_at is null`, [input.terms.id, input.slot, row.id]);
  return { id: String(row.id), url: PAGE + token, expiresOn };
}

const outbound = (pool: SqlPool, env: SplitEnv, over?: OutboundDeps): OutboundDeps => over || {
  ...(String(env.RESEND_API_KEY || '').trim() ? { emailSender: resendSender({ apiKey: String(env.RESEND_API_KEY).trim() }) } : {}),
  log: dbOutboundLog(pool), checkSuppressed: (channel, address) => isSuppressed(pool, channel, address),
};

export type SendAnswer = { slot: Slot; name: string; sent: boolean; message: string };

/** Email the payers staff picked. One that cannot go does not stop the other, and each answer is what happened. */
export async function sendSetup(pool: SqlPool, env: SplitEnv, actor: Actor, splitId: string, body: Record<string, unknown>, now: Date, deps?: OutboundDeps): Promise<SendAnswer[]> {
  const wanted = (Array.isArray(body.send) ? body.send as Array<Record<string, unknown>> : []).map(row => ({ slot: slotOf(row?.slot), emailKey: String(row?.emailKey || '') }));
  const requestKey = String(body.requestKey || '');
  if (!wanted.length || new Set(wanted.map(row => row.slot)).size !== wanted.length) throw new CrmError(400, 'choose_payer', 'Choose who to email.');
  if (!claimKeyOk(requestKey)) throw new CrmError(400, 'bad_key', 'This page is out of date. Load it again. Nothing was sent.');
  const { terms } = await splitInScope(pool, actor, splitId);
  open(terms);
  const emails = new Map<Slot, SetupEmail>();
  for (const { slot, emailKey } of wanted) {
    const email = await setupEmail(await payerPlan(pool, env, terms, slot, now), chicagoToday(now));
    if (!email.canSend) throw new CrmError(409, 'cannot_send', `${email.name}: ${email.why} Nothing was sent.`);
    if (email.emailKey !== emailKey) throw new CrmError(409, 'email_changed', 'The email changed. Look at it again. Nothing was sent.');
    emails.set(slot, email);
  }
  const answers: SendAnswer[] = [];
  for (const [slot, email] of emails) {
    const key = `split-setup:${splitId}:${slot}:${requestKey}`;
    const link = await makeLink(pool, { terms, slot, by: actor.email, to: email.to, key, now });
    if (!link) {
      // The same press again, after a dropped connection.
      const row = (await pool.query(`select send_status, send_reason from split_setup_links where outbound_key = $1`, [key])).rows[0];
      answers.push({ slot, name: email.name, sent: row.send_status === 'sent', message: row.send_status === 'sent' ? `Sent to ${email.to}.` : `Could not send. ${row.send_reason || 'Look again in a minute.'}` });
      continue;
    }
    const text = email.text.replace(LINK_HERE, `Add a card or bank account:\n${link.url}`);
    const result = await deliverOutbound(env, {
      kind: 'broadcast', channel: 'email', locationId: terms.locationId, to: email.to!, idempotencyKey: `split-setup:${link.id}`, memberId: null, fields: {},
      renderedOverride: { subject: email.subject, text, textBody: text, html: emailHtml(email.text, link.url) }, recordText: false, now,
    }, outbound(pool, env, deps)).catch(() => ({ status: 'failed' as const, sent: false }));
    const why = result.sent ? null : WHY_NOT[result.status] || 'It was not sent.';
    await pool.query(`update split_setup_links set send_status = $2, send_reason = $3 where id = $1`, [link.id, result.sent ? 'sent' : 'not_sent', why]);
    answers.push({ slot, name: email.name, sent: result.sent, message: result.sent ? `Sent to ${email.to}.` : `Could not send. ${why}` });
  }
  await auditSplit(pool, actor.email, 'split_setup_emailed', splitId, terms.locationId, answers.map(({ slot, sent }) => ({ slot, sent })));
  return answers;
}

/** A link staff give the payer themselves. It ends the one before it. */
export async function copyLink(pool: SqlPool, env: SplitEnv, actor: Actor, splitId: string, slot: Slot, now: Date): Promise<{ url: string; expiresOn: string }> {
  const { terms } = await splitInScope(pool, actor, splitId);
  open(terms);
  const plan = await payerPlan(pool, env, terms, slot, now);
  if (plan.payer.byHand || !plan.agreement.terms.length) throw new CrmError(409, 'nothing_to_pay', 'This payer has nothing to set up.');
  const link = (await makeLink(pool, { terms, slot, by: actor.email, to: null, key: null, now }))!;
  await auditSplit(pool, actor.email, 'split_link_copied', splitId, terms.locationId, { slot });
  return { url: link.url, expiresOn: link.expiresOn };
}

// ---------------------------------------------------------------------------
// The page behind the link. No sign-in: whoever has it can add a card for this one share.
// ---------------------------------------------------------------------------

type LinkRow = { id: string; splitId: string; slot: Slot; familyId: string; used: boolean; ended: boolean; expiresOn: string };

async function linkFor(db: Queryable, token: unknown, now: Date): Promise<LinkRow | null> {
  const value = String(token || '');
  if (!/^[A-Za-z0-9_-]{32}$/.test(value)) return null;
  const row = (await db.query(
    `select l.id::text as id, l.split_id::text as split_id, l.slot, l.used_at, l.revoked_at, l.expires_at, s.family_id::text as family_id,
            l.sent_to is not null and lower(l.sent_to) is distinct from lower(g.email) as old_address
       from split_setup_links l join payment_splits s on s.id = l.split_id
       join payment_split_payers p on p.split_id = l.split_id and p.slot = l.slot join guardians g on g.id = p.guardian_id where l.token_hash = $1`, [await sha256(value)])).rows[0];
  if (!row) return null;
  return {
    id: String(row.id), splitId: String(row.split_id), slot: Number(row.slot) as Slot, familyId: String(row.family_id), used: row.used_at != null,
    // It went to an address that is not this payer's any more, wherever that was changed.
    ended: row.old_address === true || row.revoked_at != null || new Date(row.expires_at as string).getTime() <= now.getTime(), expiresOn: chicagoToday(new Date(row.expires_at as string)),
  };
}

/** What the link is for now, or null when it is over. */
async function planBehind(db: Queryable, env: SplitEnv, link: LinkRow | null, now: Date): Promise<PayerPlan | null> {
  if (!link || link.used || link.ended) return null;
  const terms = await reload(db, link.familyId, link.splitId);
  if (!terms || terms.endsOn) return null;
  const plan = await payerPlan(db, env, terms, link.slot, now, true);
  return plan.payer.inFamily && !plan.payer.byHand && plan.agreement.terms.length ? plan : null;
}

const linkShares = (bills: PayerBill[]) => bills.map(bill => ({
  students: bill.tuition.firstNames, yourShareCents: bill.shareCents, every: everyWords(bill.tuition.cadence), changes: bill.changes.map(({ on, shareCents }) => ({ on, yourShareCents: shareCents })),
  ...(bill.whole ? { whole: true } : {}), ...(bill.until ? { until: bill.until } : {}),
}));

const NOT_OPEN = 'This page is not open right now. Please ask the school.';
const NOT_ONLINE = 'Cards cannot be added online yet. Please ask the front desk.';
const over = (link: LinkRow | null) => (link?.used ? { state: 'done' as const, message: 'This is done. Thank you.' }
  : { state: 'ended' as const, message: 'This link has ended. Please ask the school for a new one.' });

export async function handlePublicSplitSetup(input: {
  parts: string[]; body: Record<string, unknown>; pool: SqlPool; env: SplitEnv; clientIp?: string; now?: Date;
} & VaultDeps): Promise<{ status: number; body: unknown }> {
  const { pool, env, body } = input;
  const now = input.now || new Date();
  await assertRateLimit(pool as unknown as Sql, env, { ip: String(input.clientIp || ''), endpoint: 'split-setup', limit: 30 });
  if (!(await featureOn(pool as unknown as Sql, 'split_payments'))) {
    // The link is kept, and works again when split payments are turned on.
    if (input.parts[3] === 'open') return { status: 200, body: { state: 'ended', message: NOT_OPEN } };
    throw new CrmError(409, 'split_off', NOT_OPEN);
  }
  const link = await linkFor(pool, body.token, now);
  const plan = await planBehind(pool, env, link, now);
  if (!link || !plan) {
    if (input.parts[3] === 'open') return { status: 200, body: over(link) };
    throw new CrmError(409, link?.used ? 'link_done' : 'link_ended', over(link).message);
  }
  const bills = plan.bills.filter(bill => bill.shareCents > 0);
  const school = bills[0].tuition.locationId;
  const by = lastDay(plan, chicagoToday(now), link.expiresOn);
  if (input.parts[3] === 'open') {
    await pool.query(`update split_setup_links set opened_at = coalesce(opened_at, now()) where id = $1`, [link.id]);
    const accept = linkSavesCards(env) ? await loadAcceptPublicConfig(pool as unknown as Sql, env, school, input.gatewayDeps) : null;
    const ready = accept?.clientKeyConfigured === true;
    return {
      status: 200,
      body: {
        state: 'open', schoolId: school, school: fullSchoolName(school),
        shares: linkShares(bills), unpaid: unpaidWords(plan.unpaid), ...(by ? { firstWords: `Please do this by ${by}. ${firstPaymentWords(plan, chicagoToday(now))}` } : {}),
        firstChargeOn: plan.agreement.firstChargeOn, feeText: plan.agreement.feeText, agreeText: plan.agreement.text, agreeKey: plan.agreement.key, expiresOn: link.expiresOn,
        canSave: ready, message: ready ? null : NOT_ONLINE,
        accept: ready ? { apiLoginId: accept!.apiLoginId, clientKey: accept!.clientKey, environment: accept!.environment } : null,
      },
    };
  }

  if (findCardPayload(body)) throw new CrmError(400, 'card_not_allowed', 'Card details go to the card processor, never to this page.');
  if (body.agree !== true) throw new CrmError(400, 'agree_needed', 'Tick the box to agree first.');
  if (body.agreeKey !== plan.agreement.key) throw new CrmError(409, 'terms_changed', 'The amounts changed. Load the page again.');
  if (!linkSavesCards(env)) throw new CrmError(409, 'cards_off', NOT_ONLINE);
  // Counts tries, so the page cannot be used to test stolen cards.
  await assertRateLimit(pool as unknown as Sql, env, { ip: `link-${link.id}`, endpoint: 'split-setup-card', limit: 5 });
  const saved = await vaultMemberPaymentMethod({
    pool, env, body, member: { id: '', family_id: link.familyId, location_id: school }, methodType: body.methodType === 'bank' ? 'bank' : 'card',
    // It becomes the one that is charged together with the agreement below, or not at all.
    setAsDefault: false,
    description: 'split-setup', owner: { guardianId: plan.payer.guardianId, email: plan.payer.email, assignedBy: 'payer' }, vault: input.vault, fetchProfile: input.fetchProfile, gatewayDeps: input.gatewayDeps,
  });
  const today = chicagoToday(now);
  const label = savedMethodLabel(saved.brand, saved.last4, saved.methodType);
  // A card this payer had saved before stays theirs.
  const drop = () => (saved.alreadySaved ? Promise.resolve() : withTx(pool, tx => dropUnusedMethod(tx, saved.profileId, 'setup link')));
  if (saved.methodType === 'card' && cardIsExpired(saved.expMonth, saved.expYear, today)) {
    await drop();
    throw new CrmError(409, 'card_expired', 'That card has expired. Please use another one.');
  }
  let done: PayerPlan | null;
  try {
    done = await withTx(pool, async tx => {
      const used = await tx.query(
        `update split_setup_links l set used_at = now() where l.id = $1 and l.used_at is null and l.revoked_at is null
            and (l.sent_to is null or exists (select 1 from payment_split_payers p join guardians g on g.id = p.guardian_id where p.split_id = l.split_id and p.slot = l.slot and lower(g.email) = lower(l.sent_to)))`, [link.id]);
      if (!used.rowCount) return null;
      const fresh = await reload(tx, link.familyId, link.splitId);
      const latest = fresh && !fresh.endsOn ? await payerPlan(tx, env, fresh, link.slot, now, true) : null;
      if (latest?.agreement.key !== plan.agreement.key) throw new CrmError(409, 'terms_changed', 'The amounts changed. Load the page again. Your card was not kept.');
      await tx.query(
        `update payer_payment_methods o set is_default = o.payment_profile_id = $3 from payment_profiles pp, payment_profiles mine
          where pp.id = o.payment_profile_id and mine.id = $3 and pp.location_id = mine.location_id and o.family_id = $1 and o.guardian_id = $2`, [link.familyId, plan.payer.guardianId, saved.profileId]);
      await saveAgreement(tx, { terms: latest.terms, payer: latest.payer, agreement: latest.agreement, profileId: saved.profileId, methodLabel: label, how: 'setup_link', by: 'setup link', on: today });
      return latest;
    });
  } catch (err) {
    await drop();
    return rethrowDb(err);
  }
  if (!done) {
    // Another tab finished first, or the school ended the link while the card was being saved.
    await drop();
    const now2 = await linkFor(pool, body.token, now);
    return { status: 200, body: { state: 'ended' as const, message: `${now2?.used ? 'This link was already used.' : 'This link has ended.'} ${saved.alreadySaved ? 'Nothing was changed.' : 'The card you just entered was not kept.'} Please ask the school if you need a new link.` } };
  }
  const words = firstPaymentWords(done, today, nextRun(now).on);
  await recordAdded(pool, env, { familyId: link.familyId, schoolId: school, email: 'setup link', by: 'family', payerId: plan.payer.guardianId }, { id: saved.profileId, label });
  return {
    status: 200,
    body: {
      ...over({ ...link, used: true }), message: done.unpaid.length ? 'Your payment method is saved.' : 'You are all set. Thank you.',
      shares: linkShares(done.bills.filter(bill => bill.shareCents > 0)), firstChargeOn: done.agreement.firstChargeOn, methodLabel: label, unpaid: unpaidWords(done.unpaid), ...(words ? { firstWords: words } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// The portal: a payer's own share.
// ---------------------------------------------------------------------------

const idOf = async (splitId: string, bill: PayerBill) => `${splitId}.${(await sha256(bill.tuition.membershipId + (bill.whole ? ':whole' : ''))).slice(0, 16)}`;

/** The shares of this login, one for each student's tuition. */
async function ownShares(db: Queryable, env: SplitEnv, actor: Actor, now: Date) {
  const scopes = [...(await payersOf(db, actor, actor.familyIds)).values()].filter(scope => scope.separate);
  const out: Array<{ id: string; plan: PayerPlan; bill: PayerBill; agreement: Agreement; state: PayerState }> = [];
  const today = chicagoToday(now);
  for (const scope of scopes) {
    if (!scope.guardianId) continue;
    const seen = actor.viewAs?.locationIds;
    for (const terms of scope.split!.terms.filter(row => !row.endsOn)) {
      const payer = terms.payers.find(row => row.guardianId === scope.guardianId);
      if (!payer) continue;
      const plan = await payerPlan(db, env, terms, payer.slot, now);
      const fees = await feesFor(db, plan.bills);
      for (const bill of plan.bills.filter(row => !seen || seen.includes(row.tuition.locationId))) {
        out.push({
          id: await idOf(terms.id, bill), plan, bill, state: payerState(payer, [bill], today, fees),
          agreement: await agreementFor({ terms, slot: payer.slot, bills: [bill], fees, charging: plan.charging }),
        });
      }
    }
  }
  return { separate: scopes.length > 0, payer: scopes.some(scope => scope.guardianId), scopes, shares: out };
}

/** Null when nothing is charged by itself: this payer is not ready, pays by hand, or the school still uses GymDesk. */
export async function payerNext(db: Queryable, plan: PayerPlan, bill: PayerBill, state = plan.state): Promise<{ on: string | null; checking: boolean } | null> {
  if (state !== 'ready' || bill.tuition.onHold || !(bill.shareCents > 0) || !plan.charging(bill.tuition.locationId)) return null;
  return nextForPayer(db, plan.terms.familyId, bill.tuition.locationId, bill.tuition.scheduleId, plan.payer.guardianId, bill.waiting && bill.on);
}

/**
 * For the website: by when they agree and when the first payment is taken, so it does not say to
 * pay at the front desk while there is still time. Null: the page's own words are right.
 */
function chargeNote(share: { bill: PayerBill; agreement: Agreement; state: PayerState }, open: { dueCents: number; waits: boolean } | null, today: string): string | null {
  const { bill, agreement, state } = share;
  if ((state !== 'needs_method' && state !== 'needs_agreement') || bill.tuition.onHold || (open && !open.waits)) return null;
  const plan = { bills: [bill], agreement };
  const by = lastDay(plan, today, bill.agreeBy || today);
  if (!by) return null;
  // A credit made it lower: the open bill on the page has the amount.
  return `Please do this by ${by}.${open && open.dueCents !== bill.shareCents ? '' : ` ${firstPaymentWords(plan, today, undefined, 'agree')}`}`;
}

export async function memberSplit(pool: SqlPool, env: SplitEnv, actor: Actor, now: Date): Promise<unknown> {
  const own = await ownShares(pool, env, actor, now);
  const readOnly = !!actor.viewAs;
  if (!own.payer) return { readOnly, separate: own.separate, you: own.separate ? 'none' : null, shares: [], open: [], contactEmail: null, note: null };
  const mine = own.scopes.flatMap(scope => scope.guardianId || []);
  const families = own.scopes.map(scope => scope.familyId);
  const unpaid = (await pool.query(
    `select x.id::text as id, x.status, x.amount_cents - x.paid_cents as due_cents, x.paid_cents, x.retry_on::text as retry_on, i.schedule_id::text as schedule_id, i.bill_date::text as due_on, i.location_id, ${stillInTimeSql('$4::date')} as in_time,
            (select array_agg(btrim(m.first_name) order by m.first_name) from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = i.membership_id) as names
       from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join memberships ms on ms.id = i.membership_id
      where i.status = 'split' and x.status not in ('paid', 'waived') and ms.family_id = any($1::uuid[]) and x.guardian_id = any($2::uuid[]) and ($3::text[] is null or i.location_id = any($3::text[]))
      order by i.bill_date, x.id`, [families, mine, actor.viewAs?.locationIds ?? null, chicagoToday(now)])).rows;
  const today = chicagoToday(now);
  const school = own.shares[0]?.bill.tuition.locationId || String(unpaid[0]?.location_id || '') || own.scopes[0].split!.terms[0].locationId;
  const contactEmail = familyContactEmail(env, school, await savedSettings(pool as unknown as Sql, school, 'memberships'));
  const checking = new Set((await Promise.all(unpaid.map(async row => (['due', 'declined', 'error'].includes(String(row.status)) && await paidMaybe(pool, String(row.schedule_id), String(row.id), today) ? String(row.id) : '')))).filter(Boolean));
  // What the plan says about a share whose payer still has time to agree.
  const soon = new Map(await Promise.all(unpaid.filter(row => row.in_time).map(async row => [String(row.id), await planOf(pool, String(row.schedule_id), String(row.id), today)] as const)));
  // A part they paid by hand already: what they agree to now starts with the next bill, so the rest of this one is not charged by itself.
  const waits = (row: Record<string, unknown>) => soon.get(String(row.id))?.reason === 'share_waits_to_agree' && !Number(row.paid_cents);
  // The day the morning run will charge, the same one the payment methods page shows.
  const next = new Map(await Promise.all(own.shares.map(async row => [row.id, await payerNext(pool, row.plan, row.bill, row.state)] as const)));
  return {
    readOnly, separate: true, you: 'payer',
    shares: own.shares.map(({ id, plan, bill, agreement, state }) => {
      const { tuition } = bill;
      const crm = plan.charging(tuition.locationId);
      const agreed = plan.payer.agreement?.terms.some(term => term.membershipId === tuition.membershipId && !!term.whole === !!bill.whole) ? { on: plan.payer.agreement.agreedOn } : null;
      const percent = plan.terms.shareKind === 'percent' ? (plan.payer.slot === 1 ? plan.terms.firstPercent! : 100 - plan.terms.firstPercent!) : null;
      const offer = state === 'needs_method' || state === 'needs_agreement';
      // Their part of this bill, when it is open already.
      const openShare = unpaid.find(row => String(row.schedule_id) === tuition.scheduleId && String(row.due_on) === bill.on);
      return {
        id, students: tuition.firstNames, schoolId: tuition.locationId, planLabel: tuition.planName, priceCents: bill.priceCents, yourShareCents: bill.shareCents,
        // Only that somebody else pays a share too. What the other parent pays is theirs.
        otherShare: bill.otherCents > 0,
        ...(bill.whole ? { whole: true } : {}), ...(bill.until ? { until: bill.until } : {}),
        yourPercent: bill.whole ? null : percent, every: everyWords(tuition.cadence), changes: bill.changes.map(change => ({ on: change.on, priceCents: change.priceCents, yourShareCents: change.shareCents })),
        nextOn: next.get(id)?.on || bill.on, nextOnKnown: crm && !tuition.onHold && state !== 'needs_date' && (bill.on >= today || !!next.get(id)?.on) && (!next.get(id) || !!next.get(id)!.on), checking: next.get(id)?.checking === true || (!!openShare && checking.has(String(openShare.id))), collector: crm ? 'crm' : 'gymdesk', onHold: tuition.onHold,
        payBy: plan.payer.byHand ? 'hand' : 'auto', state, agreed, agreeText: offer ? agreement.text : null, agreeKey: offer ? agreement.key : null,
        chargeNote: chargeNote({ bill, agreement, state }, openShare ? { dueCents: Number(openShare.due_cents), waits: waits(openShare) } : null, today),
      };
    }),
    open: unpaid.map(row => ({
      id: String(row.id), dueOn: String(row.due_on), students: (row.names as string[] | null) || [], dueCents: Number(row.due_cents), canPayHere: false,
      message: row.status === 'planned' || row.status === 'unconfirmed' ? 'We are checking this payment. Please do not pay it again.'
        : checking.has(String(row.id)) ? CHECKING
          : soon.get(String(row.id))?.action === 'share' ? 'You agreed, so this is charged with the next morning run. Please do not pay it another way.'
          : waits(row) ? 'You still have time. Add a card or bank account and agree, and this is charged the next morning.'
          : row.status === 'declined' ? (row.retry_on ? `Your payment was declined. We will try again on ${longDay(String(row.retry_on))}.` : 'Your payment was declined. Please pay this at the front desk.')
          : 'Please pay this at the front desk.',
    })),
    contactEmail, note: contactEmail ? 'To change your share, email the school.' : 'To change your share, ask the front desk.',
  };
}

export async function memberAgree(pool: SqlPool, env: SplitEnv, actor: Actor, body: Record<string, unknown>, now: Date): Promise<unknown> {
  if (actor.viewAs) throw new CrmError(403, 'view_only', 'This is a read-only view.');
  if (body.agree !== true) throw new CrmError(400, 'agree_needed', 'Tick the box to agree first.');
  const today = chicagoToday(now);
  const id = String(body.id || '');
  const state = await withTx(pool, async tx => {
    const splitId = id.split('.')[0];
    const share = (await ownShares(tx, env, actor, now)).shares.find(row => row.id === id);
    if (!share || share.plan.terms.id !== splitId) throw new CrmError(404, 'not_found', 'Not found.');
    if (share.plan.payer.byHand) throw new CrmError(409, 'pays_by_hand', 'You pay this at the front desk, so there is nothing to agree to.');
    if (body.agreeKey !== share.agreement.key) throw new CrmError(409, 'terms_changed', 'The amounts changed. Load the page again.');
    const method = payerMethodAt(share.plan.payer, share.bill.tuition.merchantLocationId, [today, share.bill.on].sort()[1]);
    if (!method) throw new CrmError(409, 'needs_method', 'Add a card or bank account first.');
    await saveAgreement(tx, { terms: share.plan.terms, payer: share.plan.payer, agreement: share.agreement, profileId: method.profileId, methodLabel: method.label, how: 'portal', by: actor.email, on: today });
    const after = (await reload(tx, share.plan.terms.familyId, splitId))!;
    return payerState(after.payers.find(payer => payer.slot === share.plan.payer.slot)!, [share.bill], today, await feesFor(tx, [share.bill]));
  }).catch(rethrowDb);
  return { agreed: { on: today }, state };
}

export { isLead, slotOf };
