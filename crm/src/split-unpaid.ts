/**
 * Split bills with a share nobody has paid yet, oldest first, and charging or trying one of
 * them again. For staff only: it says whose share it is and why it is not paid.
 *
 * Nothing here emails or texts anybody.
 */
import { planFamily } from './billing-family.ts';
import { liveGatesOpen, nextRun, prettyDay, schoolsCharging } from './billing-next-run.ts';
import { gatewayInvoiceNumber, loadBillingConfig, shareInvoiceNumber, type PlanLine } from './billing-plan.ts';
import { CAN_APPROVE, REASON_TEXT, reasonText, type ChargeOffer } from './billing-words.ts';
import type { ChargeEnv } from './charge-gate.ts';
import { closeStaleClaims, finishRun, startRun, type DailyRunDeps, type RecurringBillingEnv } from './daily-recurring-billing.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { addDays } from './hold-proration.ts';
import type { Queryable } from './payment-link.ts';
import { withTx, type Sql, type SqlPool } from './query.ts';
import { chargeShare, queueShare } from './split-shares.ts';
import type { Slot } from './split-terms.ts';
import { agreeBySql } from './split-time.ts';

const SHARE_VIEW = `
  select x.id::text as id, ${agreeBySql}::text as agree_by, x.item_id::text as item_id, x.split_id::text as split_id, x.slot, x.guardian_id::text as guardian_id, x.mode, x.amount_cents, x.paid_cents, x.fee_cents, x.total_cents, x.status, x.reason,
         x.needs_staff, x.attempt_count, x.attempted_at, x.retry_on::text as retry_on, x.method_label, x.resolution_note, i.schedule_id::text as schedule_id, i.membership_id::text as membership_id,
         i.location_id, i.bill_date::text as bill_date, i.amount_cents as bill_cents, ms.family_id::text as family_id, s.plan_name, btrim(concat_ws(' ', g.first_name, g.last_name)) as payer_name,
         (select coalesce(sum(o.paid_cents), 0)::int from recurring_billing_shares o where o.item_id = i.id) as bill_paid_cents,
         (select json_agg(json_build_object('name', btrim(concat_ws(' ', og.first_name, og.last_name)), 'paid', o.paid_cents, 'share', o.amount_cents, 'status', o.status) order by o.slot)
            from recurring_billing_shares o join guardians og on og.id = o.guardian_id where o.item_id = i.id and o.id <> x.id) as others,
         (select min(mm.member_id::text) from membership_members mm where mm.membership_id = i.membership_id) as member_id,
         (select string_agg(btrim(concat_ws(' ', m.first_name, m.last_name)), ', ' order by m.first_name, m.id)
            from membership_members mm join members m on m.id = mm.member_id where mm.membership_id = i.membership_id) as names
    from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join guardians g on g.id = x.guardian_id
    left join memberships ms on ms.id = i.membership_id left join imported_billing_schedules s on s.id = i.schedule_id`;

const dollars = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

/** Paid, Half paid, or how much of it. */
export function paidWords(paidCents: number, billCents: number): string {
  if (paidCents <= 0) return 'Not paid';
  if (paidCents >= billCents) return 'Paid';
  return Math.abs(paidCents * 2 - billCents) <= 1 ? 'Half paid' : `Part paid: ${dollars(paidCents)} of ${dollars(billCents)}`;
}

function shareView(row: Record<string, any>, today: string) {
  const paidCents = Number(row.paid_cents);
  const shareCents = Number(row.amount_cents);
  const slot = Number(row.slot) as Slot;
  const status = String(row.status);
  return {
    id: String(row.id), itemId: String(row.item_id), splitId: String(row.split_id), slot, guardianId: String(row.guardian_id), payerName: String(row.payer_name || 'Payer'),
    scheduleId: String(row.schedule_id), membershipId: row.membership_id as string | null, familyId: row.family_id as string | null, memberId: row.member_id as string | null,
    memberNames: String(row.names || ''), planName: String(row.plan_name || ''), locationId: String(row.location_id), dueOn: String(row.bill_date),
    daysLate: Math.max(0, Math.round((Date.parse(today) - Date.parse(String(row.bill_date))) / 86_400_000)),
    billCents: Number(row.bill_cents), billPaidCents: Number(row.bill_paid_cents), billState: paidWords(Number(row.bill_paid_cents), Number(row.bill_cents)),
    /** Who paid what of the same bill. Staff only: nothing here goes to a family. */
    others: ((row.others as Array<{ name: string; paid: number; share: number; status: string }> | null) || []).map(other => ({ name: other.name || 'Payer', shareCents: Number(other.share), paidCents: Number(other.paid), waived: other.status === 'waived' })),
    shareCents, paidCents, leftCents: status === 'paid' || status === 'waived' ? 0 : shareCents - paidCents,
    mode: row.mode as 'auto' | 'hand', status, reason: row.reason as string | null,
    reasonText: status === 'unconfirmed' || status === 'planned' ? 'No clear answer came back. Look it up in Authorize.net before doing anything else.'
      : status === 'waived' ? 'Not owed.' : reasonText(row.reason) || (status === 'error' ? REASON_TEXT.charge_error : status === 'declined' ? 'Declined.' : ''),
    needsStaff: row.needs_staff === true, attempt: Number(row.attempt_count), attemptedAt: row.attempted_at == null ? null : new Date(row.attempted_at).toISOString(), retryOn: asDay(row.retry_on),
    /** This payer still has time to agree until this day, so the share is not late. The morning after it is the last one that charges. */
    agreeBy: row.agree_by && today <= addDays(String(row.agree_by), 1) ? String(row.agree_by) : null,
    methodLabel: String(row.method_label || ''), note: row.resolution_note as string | null,
    /** What to look for in Authorize.net. */
    invoiceNumber: gatewayInvoiceNumber(shareInvoiceNumber(String(row.schedule_id), String(row.bill_date), slot), Math.max(1, Number(row.attempt_count))),
    /** For the charges-to-check route, when the answer is not known. */
    checkKey: status === 'unconfirmed' || status === 'planned' ? `recurring:${row.schedule_id}:${row.bill_date}:${slot}` : null,
  };
}
export type ShareView = ReturnType<typeof shareView>;
/** A payment that may be for this share already. Staff say so before anything can be charged. */
export type WaitingPayment = {
  ref: string; on: string; cents: number; how: string; payerName: string | null; text: string;
  /** The other payer made it, and may have paid this share too. */
  otherPayer: boolean;
  /** None of it is used yet, so the other payer's own share of this bill was paid another way. */
  allLeft: boolean;
};
export type UnpaidShare = ShareView & { chargeNow: ChargeOffer | null; canQueue: boolean; waiting: { reasonText: string; payments: WaitingPayment[]; ifNot: ChargeOffer | null } | null };

const PAID_MAYBE = new Set<string>(['partial_payment', 'payment_month_unclear', 'paid_ahead', 'other_payer_paid_whole']);

/** "Rob paid $104.50 cash on December 25, 2026. Is it for this bill?" */
async function waitingFor(db: Queryable, share: ShareView, line: PlanLine | undefined): Promise<WaitingPayment[]> {
  if (!line || !PAID_MAYBE.has(line.reason || '')) return [];
  const refs = line.openPayments.filter(payment => payment.source === 'ledger').map(payment => payment.ref);
  const rows = refs.length ? (await db.query(
    `select p.payment_ref::text as ref, max(p.method_label) as how, max(btrim(concat_ws(' ', g.first_name, g.last_name))) as payer_name,
            max(p.payer_guardian_id::text) as payer_id, sum(p.amount_cents)::int as cents from manual_payments p left join guardians g on g.id = p.payer_guardian_id
      where p.payment_ref = any($1::uuid[]) and p.entry_type = 'payment' group by p.payment_ref`, [refs])).rows : [];
  return line.openPayments.map(payment => {
    const row = rows.find(found => found.ref === payment.ref);
    const how = String(row?.how || (payment.source === 'gymdesk' ? 'in GymDesk' : '')).trim();
    const payerName = String(row?.payer_name || '').trim() || null;
    const otherPayer = !!row?.payer_id && row.payer_id !== share.guardianId;
    const paid = (cents: number) => `${payerName || 'Somebody in this family'} paid ${dollars(cents)}${how ? ` ${how.toLowerCase().startsWith('in ') ? how : how.toLowerCase()}` : ''} on ${prettyDay(payment.on)}.`;
    const allLeft = Number(row?.cents) === payment.cents;
    const text = otherPayer && allLeft ? `${paid(payment.cents)} None of it is used yet. Is it for this share, or only for ${payerName}'s own shares, this month and later?` : otherPayer ? `${paid(Number(row.cents))} ${dollars(payment.cents)} of it is not used yet. Did it pay the whole bill, or only ${payerName}'s own share, this month and later?` : `${paid(payment.cents)} Is it for this bill?`;
    return { ref: payment.ref, on: payment.on, cents: payment.cents, how, payerName, otherPayer, allLeft, text };
  });
}

export async function shareById(db: Queryable, id: string, today = chicagoToday()): Promise<ShareView | null> {
  const row = (await db.query(`${SHARE_VIEW} where x.id = $1`, [id])).rows[0];
  return row ? shareView(row, today) : null;
}

/** Every share of these bills, paid ones too. */
export async function sharesOfItems(db: Queryable, itemIds: string[], today = chicagoToday()): Promise<ShareView[]> {
  if (!itemIds.length) return [];
  return (await db.query(`${SHARE_VIEW} where x.item_id = any($1::uuid[]) order by i.bill_date, i.id, x.slot`, [itemIds])).rows.map(row => shareView(row, today));
}

/** Can the next run try this share again, if somebody asks? Null when it can. */
function whyNotQueued(share: ShareView, line: PlanLine | undefined): string | null {
  if (share.reason === 'payment_returned' || share.reason === 'payment_disputed') return REASON_TEXT[share.reason];
  if (!['declined', 'error'].includes(share.status) || share.attempt >= 9 || !line) return 'Record the payment by hand, or charge it now.';
  if (line.action === 'share' || line.reason === 'retry_later') return 'It is already set to be tried again.';
  if (!['declined', 'charge_error', 'record_not_found', 'answered_not_charged', 'late'].includes(line.reason || '')) return reasonText(line.reason);
  return line.method ? null : REASON_TEXT.share_no_method;
}

/** Did the plan ask whether this payment of the other payer is for this share too? */
export async function askedForBoth(db: Queryable, share: ShareView, ref: string, today: string): Promise<boolean> {
  const line = (await planFamily(db, { scheduleId: share.scheduleId, on: today, shareId: share.id })).lines.find(found => found.share?.id === share.id);
  return (await waitingFor(db, share, line)).some(payment => payment.ref === ref && payment.otherPayer);
}

/** The unpaid shares at these schools. One whose payer still has time to agree is only on the family's own page: nobody has to do anything about it. `lines` is a plan of today that has them, when the caller already made one. */
export async function unpaidShares(db: Queryable, env: ChargeEnv, input: { locationIds: string[]; today: string; lines?: PlanLine[]; familyId?: string }): Promise<UnpaidShare[]> {
  const shares = (await db.query(
    `${SHARE_VIEW} where i.location_id = any($1::text[]) and i.status = 'split' and x.status not in ('paid', 'waived') and ($2::uuid is null or ms.family_id = $2::uuid)
      order by i.bill_date, i.id, x.slot limit 500`,
    [input.locationIds, input.familyId ?? null],
  )).rows.map(row => shareView(row, input.today));
  if (!shares.length) return [];
  const config = await loadBillingConfig(db);
  const chargingOn = liveGatesOpen(env, config);
  const lines = new Map((input.lines || []).flatMap(line => (line.share ? [[line.share.id, line] as const] : [])));
  const out: UnpaidShare[] = [];
  for (const share of shares) {
    const open = !['planned', 'unconfirmed'].includes(share.status);
    // A share that is by hand is in no plan until somebody asks about it.
    const line = !open ? undefined : lines.get(share.id)
      ?? (await planFamily(db, { scheduleId: share.scheduleId, on: input.today, config, shareId: share.id })).lines.find(found => found.share?.id === share.id);
    const inTime = !!share.agreeBy && (line?.action === 'share' || line?.reason === 'share_waits_to_agree');
    if (inTime && !input.familyId) continue;
    const payments = await waitingFor(db, share, line);
    const offer = chargingOn ? shareOffer(line) : null;
    out.push({
      ...share, agreeBy: inTime ? share.agreeBy : null, chargeNow: payments.length ? null : offer, canQueue: open && !payments.length && !whyNotQueued(share, line),
      // What the plan says today, when that is more than what the last try said.
      reasonText: inTime && line!.action === 'share' ? 'Ready. It is charged with the next morning run.' : open && line?.reason && line.reason !== 'retry_later' && (share.status === 'due' || line.reason === 'split_off') ? reasonText(line.reason) || share.reasonText : share.reasonText,
      waiting: payments.length ? { reasonText: reasonText(line!.reason), payments, ifNot: offer } : null,
    });
  }
  return out;
}

const shareOffer = (line: PlanLine | undefined): ChargeOffer | null => {
  if (!line || line.blockedBy || !line.method || (line.action !== 'share' && !CAN_APPROVE.has(line.reason || ''))) return null;
  return { totalCents: line.totalCents, tuitionCents: line.tuitionCents, creditCents: 0, feeCents: line.feeCents, methodLabel: line.method.label };
};

const sayCharge: Record<string, string> = {
  charged: 'The payment went through.',
  declined: 'The payment was declined. Nothing was charged.',
  unconfirmed: 'No clear answer came back. Look it up in Authorize.net before trying again.',
  error: 'The charge could not be sent. Nothing was charged.',
};

/** Charge one payer's share now. Only that payer's own method, and only what they agreed to. */
export async function chargeShareNow(pool: SqlPool, env: RecurringBillingEnv, deps: DailyRunDeps, share: ShareView, input: { expectedCents: unknown; notFor?: unknown; by: string }) {
  const config = await loadBillingConfig(pool);
  if (!config.enabled || config.dryRun || !liveGatesOpen(env, config)) throw new CrmError(403, 'runner_disabled', 'Automatic billing is off. Nothing was charged.');
  const now = deps.now || new Date();
  const on = chicagoToday(now);
  await closeStaleClaims(pool, now);
  const line = (await planFamily(pool, { scheduleId: share.scheduleId, on, config, shareId: share.id })).lines.find(found => found.share?.id === share.id);
  if (!line) throw new CrmError(409, 'not_chargeable', 'This share cannot be charged now. Nothing was charged.');
  if (line.blockedBy) throw new CrmError(409, line.blockedBy, `${REASON_TEXT[line.blockedBy]} Nothing was charged.`);
  if (!line.method) throw new CrmError(409, line.reason || 'share_no_method', `${reasonText(line.reason) || REASON_TEXT.share_no_method} Nothing was charged.`);
  if (!shareOffer(line)) throw new CrmError(409, 'not_chargeable', `${reasonText(line.reason)} Nothing was charged.`);
  // A payment that may already be for this share is answered first, one by one.
  const waiting = await waitingFor(pool, share, line);
  const notFor = new Set(Array.isArray(input.notFor) ? input.notFor.map(String) : []);
  const asked = waiting.filter(payment => !notFor.has(payment.ref));
  if (asked.length) throw new CrmError(409, 'payment_waiting', `${asked[0].text} Say so first. Nothing was charged.`, { payments: asked });
  if (Number(input.expectedCents) !== line.totalCents) throw new CrmError(409, 'preview_changed', 'The amount changed since you looked. Nothing was charged.', { totalCents: line.totalCents });
  const runId = await startRun(pool, { on, mode: 'live', triggeredBy: 'manual', actorEmail: input.by, locationIds: [share.locationId] });
  // Staff just said it is only the other payer's own money, so it is not asked again next month.
  const own = waiting.filter(payment => payment.otherPayer).map(payment => payment.ref);
  if (own.length) await pool.query(`update manual_payments set split_covers = 'own' where payment_ref = any($1::uuid[]) and entry_type = 'payment' and split_covers is null`, [own]);
  const result = await chargeShare({ pool, env, deps, runId, on, now, config }, { ...line, action: 'share', reason: null }, { pastLimit: true });
  await finishRun(pool, runId, [result], []);
  await pool.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'split_share_charged_by_staff', 'billing_share', $2, $3, $4::jsonb)`,
    [input.by, share.id, share.locationId, JSON.stringify({ dueOn: share.dueOn, slot: share.slot, ...(waiting.length ? { notFor: waiting.map(payment => payment.ref) } : {}), totalCents: line.totalCents, status: result.status })],
  );
  return { status: result.status, transactionId: result.transactionId, retryOn: result.retryOn, totalCents: result.totalCents, message: sayCharge[result.status] || 'This share changed since you looked. Nothing was charged.' };
}

/** Let the next morning run try one failed share again. */
export async function retryShare(pool: SqlPool, env: ChargeEnv, share: ShareView, input: { by: string; now: Date }) {
  const next = nextRun(input.now).on;
  const refuse = (why: string) => new CrmError(409, 'not_retryable', `This share cannot be tried again. ${why}`);
  const line = (await planFamily(pool, { scheduleId: share.scheduleId, on: next, shareId: share.id })).lines.find(found => found.share?.id === share.id);
  const why = whyNotQueued(share, line);
  if (why) throw refuse(why);
  if (!(await withTx(pool, (client: Sql) => queueShare(client, share.id, chicagoToday(input.now))))) throw refuse('Record the payment by hand, or charge it now.');
  await pool.query(`insert into audit_log (actor_email, action, entity_type, entity_id, location_id) values ($1, 'split_share_retry_queued', 'billing_share', $2, $3)`, [input.by, share.id, share.locationId]);
  const billingEnabled = (await schoolsCharging(pool, env, input.now))(share.locationId);
  return {
    queued: true as const, charged: false as const, billingEnabled,
    message: billingEnabled ? `This will be tried again with the morning billing run on ${prettyDay(next)}. Nothing was charged now.`
      : 'Automatic billing is off at this school, so this will not be tried until it is turned on. Nothing was charged.',
  };
}
