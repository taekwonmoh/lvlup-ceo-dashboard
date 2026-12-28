/**
 * Split payments, for staff with the billing switch and for the two payers.
 *
 *   GET  /v1/billing/splits?memberId=                 everything the setup screen needs
 *   POST /v1/billing/splits/preview                   what saving would do; nothing is saved
 *   POST /v1/billing/splits                           save what the preview showed (previewKey), or change one (replacesId)
 *   POST /v1/billing/splits/payer                     add the second payer, from a second contact or typed
 *   POST /v1/billing/splits/methods/:profileId/owner  whose saved method this is
 *   GET  /v1/billing/splits/unpaid?location=          shares nobody has paid, oldest first
 *   GET  /v1/billing/splits/tasks?location=           splits that ended and wait for a choice
 *   POST /v1/billing/splits/place-payment             put a payment that is already saved on one payer's share
 *   POST /v1/billing/splits/payer/move-email          one payer's own email is also on the other's record: take it off there
 *   POST /v1/billing/splits/:id/end | choose | choose-preview | other-bills   choose with change: true replaces an earlier choice
 *   GET  /v1/billing/splits/:id/emails, POST .../emails/send
 *   POST /v1/billing/splits/:id/payers/:slot/agreed | date-told | address | link
 *   POST /v1/billing/shares/:id/record | charge | retry | stop | waive
 *   GET  /v1/me/split, POST /v1/me/split/agree        a payer's own share
 *
 * Only "charge" can take money, and only with that payer's own method and agreement.
 *
 * The database switch split_payments is off until an owner turns it on. While it is off no page
 * shows any of this, no split can be saved, changed, or emailed, and nobody is charged a share.
 * What is left for a family that has a split already: shares somebody owes stay on the staff list,
 * where a payment can be written down and a share can be called not owed.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { planFamily } from './billing-family.ts';
import { schoolsCharging } from './billing-next-run.ts';
import { linkSavesCards } from './card-rescue.ts';
import { Changed, startRun, type DailyRunDeps, type RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { claimKeyOk } from './gateway-claim.ts';
import { manualPaymentsEnabled } from './manual-payment.ts';
import { emailChannelEnabled, type OutboundDeps } from './outbound.ts';
import { assertCanTakeCash, canTakeCash } from './owner-rules.ts';
import type { Queryable } from './payment-link.ts';
import { familyMethods, ownedMethods } from './payment-method-service.ts';
import {
  assignMethod, auditSplit, backToOneBill, billsNotSplit, endSplit, everyWords, familyKids, isLive, kidInScope, loadTuition, payerBills, previewChoice, previewSplit, readDraft, saveSplit,
  setOtherBills, splitInScope,
} from './payment-splits.ts';
import { canTakePlanPayments } from './plan-payments.ts';
import { assertUuid, rethrowDb, withTx, type Sql, type SqlPool } from './query.ts';
import { agreedInPerson, changeAddress, copyLink, createPayer, dateTold, isLead, memberAgree, memberSplit, moveAddress, payerNext, payerPlan, secondAddresses, sendSetup, setupEmail, slotOf, type SplitEnv } from './split-setup.ts';
import { openSplitIn, placePayment, recordShareByHand, stopShare, waiveShare } from './split-shares.ts';
import { loadSplits, ownCards, realEmail, type SplitTerms } from './split-terms.ts';
import { askedForBoth, chargeShareNow, retryShare, shareById, unpaidShares, type ShareView } from './split-unpaid.ts';
import { assertSwitch } from './staff-access.ts';

type Env = SplitEnv & RecurringBillingEnv;
type Answer = { status: number; body: unknown };
const ok = (body: unknown, status = 200): Answer => ({ status, body });
const missing = () => new CrmError(404, 'not_found', 'Not found.');
const splitsOn = (db: Queryable) => featureOn(db as unknown as Sql, 'split_payments');
const turnedOff = () => new CrmError(409, 'split_off', 'Split payments are turned off. Nothing was changed.');

const PAYER_ACTIONS = ['agreed', 'date-told', 'address', 'link'];
const SHARE_ACTIONS = ['record', 'charge', 'retry', 'stop', 'waive'];

export function isSplitPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'billing') return false;
  const [, , head, id, action, slot, last] = parts;
  if (head === 'shares') return method === 'POST' && parts.length === 5 && SHARE_ACTIONS.includes(action);
  if (head !== 'splits') return false;
  if (method === 'GET') return parts.length === 3 || (parts.length === 4 && (id === 'unpaid' || id === 'tasks')) || (parts.length === 5 && action === 'emails');
  if (method !== 'POST') return false;
  if (parts.length === 3) return true;
  if (parts.length === 4) return ['preview', 'payer', 'place-payment'].includes(id);
  if (parts.length === 5) return ['end', 'choose', 'choose-preview', 'other-bills'].includes(action) || (id === 'payer' && action === 'move-email');
  if (parts.length === 6) return (id === 'methods' && slot === 'owner') || (action === 'emails' && slot === 'send');
  return parts.length === 7 && action === 'payers' && PAYER_ACTIONS.includes(last);
}

export const isMemberSplitPath = (method: string, parts: string[]): boolean => parts[0] === 'v1' && parts[1] === 'me' && parts[2] === 'split'
  && ((method === 'GET' && parts.length === 3) || (method === 'POST' && parts.length === 4 && parts[3] === 'agree'));

export const isPublicSplitSetupPath = (method: string, parts: string[]): boolean => method === 'POST' && parts.length === 4 && parts[0] === 'v1' && parts[1] === 'public'
  && parts[2] === 'split-setup' && (parts[3] === 'open' || parts[3] === 'complete');

export async function handleMemberSplit(input: { method: string; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: SplitEnv; now?: Date }): Promise<Answer> {
  const { actor, pool, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'guardian' && actor.role !== 'member') throw new CrmError(403, 'family_only', 'This page is for families.');
  const now = input.now || new Date();
  if (!(await splitsOn(pool))) {
    if (input.method !== 'GET') throw new CrmError(409, 'split_off', 'This is not open right now. Please ask the school.');
    return ok({ readOnly: !!actor.viewAs, separate: false, you: null, shares: [], open: [], contactEmail: null, note: null });
  }
  return ok(input.method === 'GET' ? await memberSplit(pool, env, actor, now) : await memberAgree(pool, env, actor, input.body, now));
}

// ---------------------------------------------------------------------------
// What staff see.
// ---------------------------------------------------------------------------

const shareWords = (terms: SplitTerms) => (terms.shareKind === 'percent' ? { kind: 'percent' as const, firstPercent: terms.firstPercent } : { kind: 'fixed' as const, slot: terms.fixedSlot, cents: terms.fixedCents });

async function splitView(db: Queryable, env: Env, terms: SplitTerms, now: Date) {
  const links = (await db.query(
    `select distinct on (slot) slot, sent_to, send_status, send_reason, created_at, opened_at, used_at, revoked_at, expires_at from split_setup_links where split_id = $1 and sent_to is not null order by slot, created_at desc, revoked_at is null desc`, [terms.id])).rows;
  const payers = await Promise.all(terms.payers.map(async payer => {
    const plan = await payerPlan(db, env, terms, payer.slot, now);
    const link = links.find(row => Number(row.slot) === payer.slot);
    const next = plan.bills.filter(bill => bill.shareCents > 0).map(bill => bill.on).sort()[0] ?? null;
    const charges = (await Promise.all(plan.bills.map(bill => payerNext(db, plan, bill)))).filter(row => row !== null);
    return {
      slot: payer.slot, guardianId: payer.guardianId, name: payer.name, email: payer.email, inFamily: payer.inFamily, byHand: payer.byHand, state: plan.state,
      shares: plan.bills.map(bill => ({ scheduleId: bill.tuition.scheduleId, students: bill.tuition.firstNames, every: everyWords(bill.tuition.cadence), nextOn: bill.on, priceCents: bill.priceCents, shareCents: bill.shareCents, changes: bill.changes, ...(bill.whole ? { whole: true } : {}), ...(bill.until ? { until: bill.until } : {}) })),
      methods: payer.methods.map(method => ({ id: method.id, schoolId: method.locationId, brand: method.brand, last4: method.last4, type: method.methodType, isDefault: method.isDefault, addedBy: method.assignedBy === 'payer' ? 'payer' : 'staff' })),
      agreed: payer.agreement ? { on: payer.agreement.agreedOn, how: payer.agreement.how, firstChargeOn: payer.agreement.firstChargeOn } : null,
      agreeText: plan.agreement.terms.length ? plan.agreement.text : null, agreeKey: plan.agreement.terms.length ? plan.agreement.key : null, nextOn: next,
      /** The next day this payer's own method is charged. Null while a payment of theirs has to be looked at. */
      nextCharge: charges.length ? { on: charges.flatMap(row => row.on || []).sort()[0] ?? null, checking: charges.some(row => row.checking) } : null,
      /** Sent only when the email service took it. */
      emailed: link ? { to: link.sent_to, sent: link.send_status === 'sent', on: chicagoToday(new Date(link.created_at as string)), why: link.send_status === 'sent' ? null : link.send_reason ?? 'No answer came back.', opened: link.opened_at != null, used: link.used_at != null, oldAddress: String(link.sent_to).toLowerCase() !== String(payer.email || '').toLowerCase() } : null,
    };
  }));
  return {
    id: terms.id, memberId: terms.memberId, allStudents: !terms.memberId, share: shareWords(terms), startOn: terms.startOn, chargeBy: terms.chargeBy, endsOn: terms.endsOn, needsChoice: !!terms.endsOn && !terms.afterEnd,
    otherBillsGuardianId: terms.otherBillsGuardianId, ready: payers.every(payer => ['ready', 'by_hand', 'nothing_to_pay'].includes(payer.state)), payers,
  };
}

async function setupPage(pool: SqlPool, env: Env, actor: Actor, memberId: string, now: Date) {
  const kid = await kidInScope(pool, actor, memberId);
  const today = chicagoToday(now);
  const charging = await schoolsCharging(pool, env, now);
  const kids = (await familyKids(pool, kid.familyId)).filter(row => canSeeLocation(actor, row.locationId));
  const family = (await loadSplits(pool, [kid.familyId])).get(kid.familyId);
  const guardians = (await pool.query(
    `select g.id::text as id, g.first_name, g.last_name, g.email, g.phone, g.secondary_email, g.email_2, g.phone_2, gf.role::text as role from guardians g join guardian_families gf on gf.guardian_id = g.id
      where gf.family_id = $1 order by gf.role::text = 'payer' desc, g.created_at, g.id`, [kid.familyId])).rows;
  const loginOf = (await pool.query(`select btrim(concat_ws(' ', first_name, last_name)) as name, lower(email) as email from members where family_id = $1 and email is not null`, [kid.familyId])).rows;
  const owned = await ownedMethods(pool, kid.familyId, kid.locationId);
  const ids = new Set(owned.map(row => row.id));
  const cards = [...owned, ...(await familyMethods(pool, kid.familyId, kid.locationId)).filter(row => !ids.has(row.id)).map(row => ({ ...row, owner: null }))];
  const terms = (family?.terms || []).filter(row => isLive(row) && kids.some(student => !row.memberId || row.memberId === student.id));
  const tuition = await loadTuition(pool, kid.familyId, today);
  const mine = new Set(tuition.filter(row => canSeeLocation(actor, row.locationId)).map(row => row.scheduleId));
  const rule = family && ownCards(family) ? family.terms.find(row => row.id === family.otherBillsTermsId) : undefined;
  const wholes = rule ? (await billsNotSplit(pool, env, family!, tuition, now)).filter(bill => mine.has(bill.scheduleId)) : [];
  return {
    student: { id: kid.id, name: kid.name, schoolId: kid.locationId }, students: kids.map(row => ({ id: row.id, name: row.name, schoolId: row.locationId, active: row.live })),
    people: guardians.map(row => {
      const emails = secondAddresses(row);
      // With two addresses, one may be this parent's own. Staff choose.
      const second = { email: emails.length === 1 ? emails[0] : null, emails, phone: row.phone_2 ?? null };
      return {
        id: row.id, name: [row.first_name, row.last_name].filter(Boolean).join(' '), email: realEmail(row.email), phone: row.phone ?? null, firstPayer: row.role === 'payer',
        /** "Use this contact as the second payer." */
        secondContact: emails.length || second.phone ? second : null,
        /** A student signs in with this address, so what the student sees is not kept from this person. */
        sharedWith: loginOf.filter(student => student.email && student.email === String(row.email || '').toLowerCase()).map(student => student.name),
      };
    }),
    methods: cards.map(card => ({ id: card.id, label: card.label, type: card.methodType, expired: card.expired, owner: card.owner })),
    tuition: tuition.filter(row => canSeeLocation(actor, row.locationId)).map(row => ({ scheduleId: row.scheduleId, memberIds: row.memberIds, students: row.firstNames, planName: row.planName, schoolId: row.locationId, every: everyWords(row.cadence), nextOn: row.dueOn, collector: charging(row.locationId) ? 'crm' : 'gymdesk' })),
    splits: await Promise.all(terms.map(row => splitView(pool, env, row, now))), twoPayers: family?.separate === true,
    /** The bills nobody splits: who pays each one, or why nobody is charged. */
    otherBills: rule ? {
      splitId: rule.id, guardianId: family!.otherBillsGuardianId, payers: rule.payers.filter(payer => payer.inFamily).map(payer => ({ slot: payer.slot, guardianId: payer.guardianId, name: payer.name })),
      /** What this person still has to agree to, when no split is left to email them about. */
      agree: rule.endsOn ? await otherAgreement(pool, env, rule, family!.otherBillsGuardianId, now) : null,
      bills: wholes,
      /** After a split ended: who staff said pays the whole price. POST splits/:id/choose with change: true picks somebody else. */
      choices: family!.terms.filter(row => wholes.some(bill => bill.splitId === row.id)).map(row => ({
        splitId: row.id, guardianId: row.wholeBill?.guardianId ?? null, name: row.wholeBill?.name ?? null, inFamily: row.wholeBill?.inFamily ?? true, byHand: !row.wholeBill,
      })),
    } : null,
    unpaid: (await unpaidShares(pool, env, { locationIds: LOCATION_IDS.filter(id => canSeeLocation(actor, id)), today, familyId: kid.familyId })),
    can: { emailOn: emailChannelEnabled(env), cardsOnlineOn: linkSavesCards(env), recordByHand: manualPaymentsEnabled(env) && canTakeCash(actor), cashOff: !manualPaymentsEnabled(env), changeEmails: isLead(actor), chargeAndWaive: canTakePlanPayments(actor), readOnly: !!actor.viewAs },
  };
}

async function otherAgreement(pool: SqlPool, env: Env, terms: SplitTerms, guardianId: string | null, now: Date) {
  const payer = terms.payers.find(row => row.guardianId === guardianId && row.inFamily);
  const plan = payer && !payer.byHand ? await payerPlan(pool, env, terms, payer.slot, now) : null;
  return plan?.state === 'needs_agreement' && plan.agreement.terms.length && plan.agreement.terms.every(term => term.whole) ? { slot: payer!.slot, text: plan.agreement.text, key: plan.agreement.key } : null;
}

function schoolsAsked(actor: Actor, asked: string | null): string[] {
  if (asked && !isLocationId(asked)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (asked && !canSeeLocation(actor, asked)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
  return asked ? [asked] : LOCATION_IDS.filter(id => canSeeLocation(actor, id));
}

/** Splits nobody can bill until staff choose: one that ended, or one whose payer left the family. */
export async function splitTasks(db: Queryable, schools: string[], today: string) {
  const families = (await db.query(
    `select distinct s.family_id::text as id from payment_splits s
      where exists (select 1 from members m where m.family_id = s.family_id and m.location_id = any($1::text[]) and (s.member_id is null or s.member_id = m.id))
        and ((s.ends_on is not null and s.after_end is null) or (s.ends_on is null and exists (
              select 1 from payment_split_payers p where p.split_id = s.id and not exists (select 1 from guardian_families gf where gf.guardian_id = p.guardian_id and gf.family_id = s.family_id))))`, [schools])).rows.map(row => String(row.id));
  if (!families.length || !(await splitsOn(db))) return [];
  const splits = await loadSplits(db, families);
  const out = [];
  for (const [familyId, family] of splits) {
    const kids = (await familyKids(db, familyId)).filter(kid => kid.live && schools.includes(kid.locationId));
    for (const [index, terms] of family.terms.entries()) {
      const left = !terms.endsOn && terms.payers.some(payer => !payer.inFamily);
      if (!left && (!terms.endsOn || terms.afterEnd)) continue;
      const waiting = kids.filter(kid => (!terms.memberId || kid.id === terms.memberId) && (left || !family.terms.slice(0, index).some(newer => !newer.memberId || newer.memberId === kid.id)));
      if (!waiting.length) continue;
      const names = waiting.map(kid => kid.name).join(', ');
      out.push({
        kind: left ? 'payer_left' as const : 'choose' as const, splitId: terms.id, familyId, memberId: waiting[0].id, students: waiting.map(kid => ({ id: kid.id, name: kid.name })), endedOn: terms.endsOn,
        payers: terms.payers.map(payer => ({ slot: payer.slot, guardianId: payer.guardianId, name: payer.name, inFamily: payer.inFamily })),
        text: left ? `One of the two payers for ${names} is not in this family any more. Nothing is billed until you choose who pays.` : `Split payments ended for ${names}. Nothing is billed until you choose who pays.`,
      });
    }
  }
  return out.sort((a, b) => String(a.endedOn || today).localeCompare(String(b.endedOn || today)));
}

// ---------------------------------------------------------------------------
// Doing something with one share.
// ---------------------------------------------------------------------------

const leadsOnly = () => new CrmError(403, 'forbidden', 'Only an owner or a school lead can charge a share now or say it is not owed.');

async function shareAction(pool: SqlPool, env: Env, deps: DailyRunDeps, actor: Actor, share: ShareView, action: string, body: Record<string, unknown>, now: Date): Promise<Answer> {
  const today = chicagoToday(now);
  if (action === 'charge') {
    if (!canTakePlanPayments(actor)) throw leadsOnly();
    return ok(await chargeShareNow(pool, env, { ...deps, now }, share, { expectedCents: body.expectedCents, notFor: body.notFor, by: actor.email }));
  }
  if (action === 'retry') return ok(await retryShare(pool, env, share, { by: actor.email, now }));
  const again = async (extra: Record<string, unknown>) => ok({ ...extra, share: await shareById(pool, share.id, today) });
  const log = (tx: Queryable, name: string, detail: unknown) => tx.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, $2, 'billing_share', $3, $4, $5::jsonb)`, [actor.email, name, share.id, share.locationId, JSON.stringify(detail)]);
  if (action === 'stop') {
    await withTx(pool, async tx => { await stopShare(tx, share.id); await log(tx, 'split_share_stopped', {}); });
    return again({ stopped: true });
  }
  if (action === 'waive') {
    if (!canTakePlanPayments(actor)) throw leadsOnly();
    const note = String(body.note || '').trim();
    if (!note) throw new CrmError(400, 'note_required', 'Say why this share is not owed.');
    await withTx(pool, async tx => { await waiveShare(tx, share.id, { by: actor.email, note }); await log(tx, 'split_share_waived', { note: note.slice(0, 300), leftCents: share.leftCents }); });
    return again({ waived: true });
  }

  assertCanTakeCash(actor);
  const paidOn = String(body.paidOn || today);
  const cents = Number(body.amountCents);
  const how = body.method;
  if (how !== 'cash' && how !== 'check') throw new CrmError(400, 'bad_method', 'Choose cash or check.');
  if (!Number.isInteger(cents) || cents <= 0) throw new CrmError(400, 'bad_amount', 'Enter an amount.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(Date.parse(paidOn)) || paidOn > today) throw new CrmError(400, 'bad_date', 'Choose the day it was paid. It cannot be in the future.');
  if (!claimKeyOk(String(body.requestKey || ''))) throw new CrmError(400, 'bad_key', 'This page is out of date. Load it again. Nothing was recorded.');
  if (!manualPaymentsEnabled(env)) return ok({ enabled: false, disabled: true, persisted: false, message: 'Recording cash and checks is turned off. Nothing was recorded.' });
  const other = String(body.methodLabel || '').trim();
  const saved = await withTx(pool, async tx => {
    const result = await recordShareByHand(tx, share.id, {
      method: how, methodLabel: other || (how === 'cash' ? 'Cash' : 'Check'), cents, paidOn, checkNumber: String(body.checkNumber || '').trim().slice(0, 40) || null, note: String(body.note || '').trim(), by: actor.email, requestKey: String(body.requestKey),
    });
    if (!result.duplicate) await log(tx, 'split_share_recorded', { cents, method: how, paidOn, paymentRef: result.paymentRef });
    return result;
  });
  return again({ enabled: true, persisted: true, charged: false, ...saved });
}

/** A tuition payment that came in without a payer. The bill is opened first when it has to be. */
async function placeOnShare(pool: SqlPool, actor: Actor, body: Record<string, unknown>, now: Date): Promise<Answer> {
  const paymentRef = assertUuid(String(body.paymentRef || ''));
  const today = chicagoToday(now);
  if (body.dueOn && String(body.dueOn) > today) throw new CrmError(409, 'not_due', 'That bill is not due yet. Place this payment when the bill is made.');
  if (body.shareId) {
    const share = await shareById(pool, assertUuid(String(body.shareId)), today);
    if (!share || !canSeeLocation(actor, share.locationId)) throw missing();
    const forBoth = await askedForBoth(pool, share, paymentRef, today);
    const cents = await withTx(pool, tx => placePayment(tx, share.id, { paymentRef, by: actor.email, forBoth }));
    return ok({ usedCents: cents, share: await shareById(pool, share.id, today) });
  }
  const scheduleId = assertUuid(String(body.scheduleId || ''));
  const slot = slotOf(body.slot);
  const school = (await pool.query(`select location_id from imported_billing_schedules where id = $1`, [scheduleId])).rows[0]?.location_id;
  if (!school || !canSeeLocation(actor, String(school))) throw missing();
  const line = (await planFamily(pool, { scheduleId, on: today })).lines.find(found => found.scheduleId === scheduleId && found.dueOn === body.dueOn && found.split);
  // Only a bill that waits because of a payment with no payer. Anything else about it is decided first.
  if (!line || line.action !== 'decide' || !['partial_payment', 'payment_month_unclear', 'paid_ahead'].includes(String(line.reason))) throw new CrmError(409, 'not_waiting', 'This bill is not waiting for a payment to be placed. Load the page again.');
  if (!line.split!.shares.some(share => share.slot === slot)) throw new CrmError(409, 'nothing_to_pay', 'This payer has nothing to pay on this bill.');
  const runId = await startRun(pool, { on: today, mode: 'live', triggeredBy: 'manual', actorEmail: actor.email, locationIds: [line.locationId] });
  const placed = await withTx(pool, async tx => {
    const opened = await openSplitIn(tx, { runId, on: today }, line, actor.email);
    const share = opened.shares.find(row => row.slot === slot)!;
    return { id: share.id, cents: await placePayment(tx, share.id, { paymentRef, by: actor.email }) };
  });
  return ok({ usedCents: placed.cents, share: await shareById(pool, placed.id, today) });
}

// ---------------------------------------------------------------------------

export async function handleSplits(input: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; body: Record<string, unknown>; pool: SqlPool; env: Env; deps?: DailyRunDeps; outbound?: OutboundDeps; now?: Date;
}): Promise<Answer> {
  const { method, parts, search, actor, body, pool, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  assertSwitch(actor, 'billing');
  const now = input.now || input.deps?.now || new Date();
  const today = chicagoToday(now);
  const [, , head, id, action, third, last] = parts;
  try {
    if (head === 'shares') {
      const share = await shareById(pool, assertUuid(id), today);
      if (!share || !canSeeLocation(actor, share.locationId)) throw missing();
      if ((action === 'charge' || action === 'retry') && !(await splitsOn(pool))) throw new CrmError(409, 'split_off', 'Split payments are turned off. Nothing was charged.');
      return await shareAction(pool, env, input.deps || {}, actor, share, action, body, now);
    }
    const on = await splitsOn(pool);
    if (method === 'GET') {
      if (parts.length === 3 && !on) {
        const kid = await kidInScope(pool, actor, assertUuid(String(search.get('memberId') || '')));
        // Hidden. Only a family that has a split already gets one line that says why nothing is charged.
        return ok({ off: true, saved: ((await loadSplits(pool, [kid.familyId])).get(kid.familyId)?.terms || []).some(isLive), splits: [] });
      }
      if (parts.length === 3) return ok(await setupPage(pool, env, actor, assertUuid(String(search.get('memberId') || '')), now));
      if (id === 'unpaid') {
        const shares = await unpaidShares(pool, env, { locationIds: schoolsAsked(actor, search.get('location')), today });
        return ok({ shares, count: shares.length, leftCents: shares.reduce((sum, share) => sum + share.leftCents, 0), recordByHand: manualPaymentsEnabled(env) && canTakeCash(actor), cashOff: !manualPaymentsEnabled(env), chargeAndWaive: canTakePlanPayments(actor) });
      }
      if (id === 'tasks') return ok({ tasks: await splitTasks(pool, schoolsAsked(actor, search.get('location')), today) });
      if (!on) throw turnedOff();
      const { terms } = await splitInScope(pool, actor, id);
      return ok({ emails: await Promise.all(terms.payers.map(async payer => setupEmail(await payerPlan(pool, env, terms, payer.slot, now), today))), emailOn: emailChannelEnabled(env) });
    }

    // A payment that is here already can still go on a share that is open.
    if (!on && !(id === 'place-payment' && body.shareId)) throw turnedOff();
    if (parts.length === 3) {
      const saved = await saveSplit(pool, env, actor, readDraft(body), String(body.previewKey || ''), now);
      return ok({ split: await splitView(pool, env, (await splitInScope(pool, actor, saved.splitId)).terms, now), emailed: false }, 201);
    }
    if (id === 'preview') return ok(await previewSplit(pool, env, actor, readDraft(body), now));
    if (id === 'payer') return parts.length === 5 ? ok(await moveAddress(pool, actor, body)) : ok(await createPayer(pool, actor, body), 201);
    if (id === 'place-payment') return await placeOnShare(pool, actor, body, now);
    if (id === 'methods') {
      const kid = await kidInScope(pool, actor, assertUuid(String(body.memberId || '')));
      const guardianId = body.guardianId ? assertUuid(String(body.guardianId)) : null;
      await withTx(pool, async tx => {
        await tx.query(`select 1 from families where id = $1 for update`, [kid.familyId]);
        if (guardianId && !(await tx.query(`select 1 from guardian_families where family_id = $1 and guardian_id = $2`, [kid.familyId, guardianId])).rowCount) throw new CrmError(400, 'not_a_payer', 'That person is not on this family.');
        await assignMethod(tx, { familyId: kid.familyId, profileId: assertUuid(action), guardianId, by: actor.email });
        await tx.query(`insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'payment_method_owner', 'payment_profile', $2, $3, $4::jsonb)`,
          [actor.email, action, kid.locationId, JSON.stringify({ familyId: kid.familyId, guardianId })]);
      });
      return ok({ saved: true });
    }
    assertUuid(id);
    if (action === 'end') {
      const endsOn = await endSplit(pool, actor, id, now);
      return ok({ endsOn, message: 'The split ends with the next bill. Bills already open keep their shares. Choose who pays now, because nothing is billed until you do.' });
    }
    if (action === 'choose-preview') return ok(await previewChoice(pool, env, actor, id, body, now));
    if (action === 'choose') { await backToOneBill(pool, env, actor, id, body, now); return ok({ saved: true }); }
    if (action === 'other-bills') { await setOtherBills(pool, actor, id, body.guardianId ? assertUuid(String(body.guardianId)) : null, now); return ok({ saved: true }); }
    if (action === 'emails') return ok({ results: await sendSetup(pool, env, actor, id, body, now, input.outbound) });
    const slot = slotOf(third);
    if (last === 'link') return ok(await copyLink(pool, env, actor, id, slot, now), 201);
    if (last === 'address') await changeAddress(pool, actor, id, slot, body.email);
    if (last === 'agreed') await agreedInPerson(pool, env, actor, id, slot, body, now);
    if (last === 'date-told') await dateTold(pool, env, actor, id, slot, body, now);
    return ok({ split: await splitView(pool, env, (await splitInScope(pool, actor, id)).terms, now) });
  } catch (err) {
    if (err instanceof Changed && err.reason === 'split_off') throw turnedOff();
    if (err instanceof Changed) throw new CrmError(409, 'changed', 'This bill changed while you were looking at it. Load it again.');
    if (err instanceof CrmError) throw err;
    return rethrowDb(err);
  }
}

export { auditSplit, payerBills };
