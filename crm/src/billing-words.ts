/** Plain words for what daily billing did with a bill, and which bills a person can approve. */
import { prettyDay } from './billing-next-run.ts';
import { accountName } from './goninja-card.ts';
import { gymdeskNear, type GymdeskPaid, type PlanLine, type PlanMethod, type PlanReason, type SchoolBlock } from './billing-plan.ts';

/** Why a bill is where it is, for the front desk. */
export const REASON_TEXT: Record<PlanReason | SchoolBlock, string> = {
  no_membership: 'No membership is linked to this billing schedule.',
  paused: 'Billing is paused for this member.',
  cancelled: 'The membership is cancelled.',
  replaced: 'A newer membership replaced this one.',
  trial: 'Still on a trial.',
  on_hold: 'On hold.',
  no_active_student: 'No active student is on this membership.',
  change_waiting: 'A plan or school change has to finish first.',
  already_handled: 'This bill was already handled.',
  skipped_by_staff: 'Staff skipped this bill.',
  moved_by_staff: 'Staff moved this bill to a later day.',
  no_charge: 'The price is $0.',
  already_paid: 'Already paid through this date.',
  pays_in_person: 'Pays by cash or check. An owner records it.',
  retry_later: 'Declined. It will be tried again.',
  over_day_cap: 'The school reached its limit for the day.',
  two_schedules: 'This membership has two billing schedules. Neither is charged until one is stopped.',
  second_plan: 'This student is billed for two plans. Say whether both are right.',
  plan_replaced: 'GymDesk stopped listing this student\'s other plan when this one appeared. It looks like a plan change, so neither is charged until somebody picks the right one.',
  other_plan_charged: 'This month was already billed on the plan this one replaced.',
  gymdesk_also_paid: 'GymDesk also took a payment for a month that was already paid here, by the family or by a credit. Make sure GymDesk has stopped billing this family, and give one of the two back.',
  gymdesk_during_hold: 'GymDesk took a payment while this student was on hold. Make sure GymDesk has stopped billing this family. Then give that payment back, or use it for this bill.',
  unknown_cadence: 'How often this member pays could not be read.',
  before_start: 'Due before the CRM took over billing here. Check whether GymDesk collected it.',
  older_period: 'An older bill that was never collected.',
  late: 'Too many days late to charge without asking.',
  unpaid_in_person: 'Pays by cash or check, and no payment was found.',
  partial_payment: 'The family paid part of what is due.',
  payment_month_unclear: 'The family made a payment that could be for this month or the one before.',
  paid_ahead: 'The family may have paid ahead.',
  other_payer_paid_whole: 'The other parent paid about the whole bill. Say whether that was for the whole month. This parent is not charged until then.',
  gymdesk_unclear: 'GymDesk took a payment around this date. Check whether it was for this bill.',
  gymdesk_pending: 'GymDesk may still collect this, or already has. Look it up in GymDesk before you charge it here.',
  gymdesk_let_go: 'What GymDesk shows for this bill changed, and it does not hold the bill any more. Look in GymDesk for a new try before you charge it here.',
  gymdesk_gave_up: 'This bill was closed as collected by GymDesk. GymDesk does not show that payment as paid any more, so the month is open again. Look in GymDesk for a new try before you charge it here.',
  gymdesk_hold: 'The family put this student on hold while GymDesk collected the tuition, and nobody ticked that it was frozen there. Look up the next payment date in GymDesk, then charge this bill or move it to that day.',
  other_school_payment: 'A payment for about this amount was recorded at another school. Check whether it was for this bill.',
  declined: 'The payment was declined and will not be tried again by itself.',
  charge_error: 'The charge could not be sent.',
  record_not_found: 'Authorize.net has no record of this saved payment method, so nothing was charged and the family was not told. Ask them to add a payment method again.',
  answered_not_charged: 'Checked in Authorize.net. It did not go through.',
  payment_returned: 'The bank returned this payment. Collect it at the register.',
  payment_disputed: 'The cardholder disputed this payment. Answer it in Authorize.net before you collect it again.',
  payment_refunded: 'The payment for this month was given back in full, so the month is owed again.',
  charge_unanswered: 'A card may already have been charged for this at the register. Answer it under Billing, Charges to check.',
  no_saved_method: 'No saved payment method.',
  card_expired: 'The saved card has expired.',
  no_default_method: 'This family has more than one saved payment method and no single default. Open the profile and choose the one to charge. Nothing is charged until then.',
  choose_lvlup_card: 'This Go Ninja family has saved payment methods at LVLUP, and the CRM cannot tell which one to use. Staff must choose. Nothing is charged until then.',
  split_ended: 'The split payment ended. Choose who pays.',
  split_payer_left: 'One of the two payers is not in this family any more. Choose who pays.',
  split_off: 'Split payments are turned off, so nothing here is charged by itself. Record the payment by hand, or ask an owner to turn them on.',
  split_unclear: 'This bill does not match the split payment. Look at who pays for each student.',
  pays_by_hand: 'Pays by hand. Record the payment when it comes in.',
  share_no_method: 'This payer has no saved payment method that works here.',
  share_not_agreed: 'This payer has not agreed to be charged for this bill.',
  share_date_not_told: 'This payer has not been told the first charge date yet.',
  share_over_agreed: 'This share, with the card fee, is more than the payer agreed to. Tell them the new amount first.',
  share_not_due_yet: 'Not due yet.',
  share_waits_to_agree: 'This payer still has time to add a card or bank account and agree. This share is charged the morning after that.',
  other_bills_payer: 'Two people pay for this family, and nobody has said who pays this bill. Choose under Split payments.',
  other_bills_not_agreed: 'The payer has not agreed to pay all of this bill yet. Email them, or record that they agreed, under Split payments.',
  card_owner_unknown: 'Nobody has said whose saved card this is, so it is not used. Say whose card this is under Split payments.',
  other_parent_card: 'This bill was first tried on another parent\'s card, so it was not moved to this one. Ask who pays it.',
  gymdesk_payment: 'GymDesk already collected this.',
  crm_payment: 'Already paid here.',
  account_credit: 'Covered by a credit. Nothing is charged.',
  school_billing_off: 'Monthly tuition is turned off for this school.',
  school_paused: 'All card and bank payments are paused for this school.',
  school_environment_mismatch: 'This school\'s card account is not ready for real charges.',
  school_environment_live: 'This school\'s card account is not ready for real charges.',
  no_start_date: 'This school has no billing start date.',
  not_started: 'Billing has not started at this school yet.',
  no_own_login: 'The CRM does not have this school\'s own Authorize.net login and key, so nobody here is charged. It never uses a shared login or another school\'s.',
  lvlup_account_paused: 'This would be charged to a method saved at an LVLUP school, and payments are paused for that school.',
  lvlup_account_not_ready: 'This would be charged to a method saved at an LVLUP school, and that school\'s card account is not ready for real charges.',
  gymdesk_payments_old: 'Nobody here is charged yet. It is not certain that every GymDesk payment from before the start date is in the CRM. Make a new GymDesk export on the start date or later, and load it with all payments. If this stays, look in GymDesk for a payment from before the start date that is still scheduled.',
  fee_unavailable: 'This school\'s card fee could not be read, so nobody is charged.',
};

export const reasonText = (code: string | null): string => (code ? (REASON_TEXT as Record<string, string>)[code] || code : '');

const GYMDESK_WORD: Record<string, string> = {
  pending: 'pending', overdue: 'overdue', declined: 'declined', failed: 'failed', held: 'held', 'on hold': 'on hold', processing: 'still processing',
};

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** The open payments GymDesk shows for a bill, each with its own word. */
function showsText(rows: NonNullable<PlanLine['gymdeskShows']>['rows']): string {
  const said = rows.map(({ status, cents, on }) => {
    const word = GYMDESK_WORD[status];
    return `${dollars(cents)} for ${prettyDay(on)} ${word ? `as ${word}` : status ? `with the status "${status.slice(0, 40)}"` : 'with no status'}`;
  });
  return said.length > 1 ? `payments of ${said.slice(0, -1).join(', ')} and ${said[said.length - 1]}` : `a payment of ${said[0]}`;
}

/** GymDesk's words for a payment it has not come to yet. */
const STILL_COMING = new Set(['pending', 'processing', 'held', 'on hold']);

/** What GymDesk did take that may be for this bill, each with its amount and day. */
function paidText(line: PlanLine): string {
  const told = (rows: GymdeskPaid[], why: string) => (!rows.length ? ''
    : `GymDesk took ${rows.map(({ cents, on, words }) => `${dollars(cents)} for ${prettyDay(on)}${words ? ` (${words})` : ''}`).join(' and ')}${why}. Check whether ${rows.length > 1 ? 'they were' : 'it was'} for this bill.`);
  const rows = line.gymdeskPaid;
  const here = rows.filter(row => !row.otherSchool && !row.oldDay);
  // With or without the credit, and with what the desk has of it already.
  const price = line.tuitionCents + line.creditCents;
  const same = (cents: number) => [line.tuitionCents, price, price + (line.kind === 'due' ? line.deskPaidCents : 0)].includes(cents);
  return [
    told(rows.filter(row => row.otherSchool), ', at the school this student was at before'),
    told(rows.filter(row => !row.otherSchool && row.oldDay), ', around the day this bill was moved from'),
    told(here.filter(row => same(row.cents)), ' for this family'),
    told(here.filter(row => !same(row.cents)), ', a different amount than this bill'),
  ].filter(Boolean).join(' ');
}

/** Why this bill waits, with what GymDesk shows for it. One text that says all of it. */
export function lineReason(line: PlanLine): string {
  const paid = paidText(line);
  // The payments themselves say it better.
  const said = (reason: PlanReason | null) => (reason === 'gymdesk_unclear' && paid ? ''
    : reason === 'over_day_cap' && line.overAt ? `${accountName(line.overAt)} reached its limit for the day, and this would be charged there.` : reasonText(reason));
  return [waitsFor(line, said), paid].filter(Boolean).join(' ');
}

function waitsFor(line: PlanLine, said: (reason: PlanReason | null) => string): string {
  const rows = line.gymdeskShows?.rows || [];
  if (line.reason === 'gymdesk_gave_up' || line.besides === 'gymdesk_gave_up') {
    if (!rows.length) return REASON_TEXT.gymdesk_gave_up;
    const last = rows.some(row => STILL_COMING.has(row.status)) ? 'Look it up in GymDesk first, so the family does not pay twice.' : 'Make sure GymDesk will not try again. Then charge it here.';
    return `This bill was closed as collected by GymDesk. GymDesk now shows ${showsText(rows)}, so the month is open again. ${last}`;
  }
  if (!rows.length) return said(line.reason);
  return [
    line.reason === 'gymdesk_pending' ? '' : said(line.reason),
    `GymDesk shows ${showsText(rows)}. It may still collect ${rows.length > 1 ? 'them' : 'it'}, or already has. Look ${rows.length > 1 ? 'them' : 'it'} up in GymDesk first, so the family does not pay twice.`,
    said(line.besides),
  ].filter(Boolean).join(' ');
}

/** Only the LVLUP account that would carry a Go Ninja bill is in the way. The Go Ninja school itself bills as usual. */
export const LVLUP_ACCOUNT_OFF = new Set<string | null>(['lvlup_account_paused', 'lvlup_account_not_ready']);

/** Why a Go Ninja bill that is due stays where it is, and what happens after. Null when no LVLUP account is in the way. */
export function carrierWaits(line: PlanLine | undefined, maxDaysLate: number): string | null {
  if (!line?.method || !LVLUP_ACCOUNT_OFF.has(line.blockedBy)) return null;
  const name = accountName(line.method.merchantLocationId);
  const why = line.blockedBy === 'lvlup_account_paused'
    ? `Payments are paused at ${name}, and this bill is charged to a payment method saved there. Nothing is charged until payments start again at ${name}.`
    : `This bill is charged to a payment method saved at ${name}, and the card account there is not ready for real charges. Nothing is charged until that is fixed.`;
  // Anything but a plain charge waits for a person as well, and has its own words for that.
  return line.action !== 'charge' ? why
    : `${why} Then the next morning run charges it, unless it is more than ${maxDaysLate} ${maxDaysLate === 1 ? 'day' : 'days'} late or the next bill is due by then. If so, charge it here.`;
}

/** A saved run can also hold these, and the card network's own words, which are shown as they are. */
const RUN_TEXT: Record<string, string> = {
  not_saved: 'This bill could not be saved. Nothing was charged for it.',
  school_login_failed: 'Authorize.net refused the login for this school, so the run stopped there.',
  too_many_declines: 'Many payments in a row were declined at this school, so the run stopped there. Check the school\'s Authorize.net account before you charge anyone else.',
  records_not_found: 'Authorize.net could not use the saved payment methods for this school, so the run stopped there. This is about the account or the cards brought over from GymDesk, not the families. Check the account and check the saved cards.',
  gateway_not_answering: 'Authorize.net stopped answering for this school, so the run stopped there.',
  out_of_time: 'The run paused so it stays inside the Worker\'s limits. The rest continue on the next timer.',
  turned_off: 'Automatic billing was turned off during this run, so the rest were not charged.',
  lvlup_account_stopped: 'The LVLUP card account that carries some Go Ninja payments was paused or stopped during this run, so those payments were not charged.',
  school_turned_off: 'A school was turned off during this run, so the rest of its bills were not charged.',
  credit_changed: 'A credit was added, used, or canceled while the run was working on this bill. The next run looks at it again.',
  price_changed: 'The price changed while the run was working on this bill. The next run looks at it again.',
  method_changed: 'The family changed their payment method while the run was working. The next run uses the new one.',
  split_changed: 'The split payment changed while the run was working on this bill. The next run looks at it again.',
  plan_failed: 'One family could not be read, so its bills wait for the next pass.',
  not_finished: 'It ended before it was done, and nothing says why. Look at Past runs, and look here for charges with no clear answer.',
};
/** Billing was turned off during the run, so the next run does not take what it left either. */
export const TURNED_OFF = new Set(['turned_off', 'school_turned_off']);
export const runText = (code: string | null): string | null => (code ? RUN_TEXT[code] || reasonText(code) : null);

/** What a run writes down when it leaves bills it was going to charge. */
export const STOPS_A_RUN = new Set(['school_login_failed', 'too_many_declines', 'records_not_found', 'gateway_not_answering', 'out_of_time', 'turned_off', 'school_turned_off', 'lvlup_account_stopped', 'not_finished']);

/** A person can approve these. Everything else has to be fixed first. */
export const CAN_APPROVE = new Set<string>([
  'late', 'older_period', 'second_plan', 'unpaid_in_person', 'pays_in_person', 'partial_payment', 'payment_month_unclear', 'paid_ahead', 'other_payer_paid_whole',
  'gymdesk_unclear', 'gymdesk_pending', 'gymdesk_let_go', 'gymdesk_gave_up', 'gymdesk_hold', 'gymdesk_also_paid', 'gymdesk_during_hold', 'other_plan_charged', 'other_school_payment', 'declined', 'charge_error', 'record_not_found', 'answered_not_charged', 'payment_refunded', 'retry_later', 'over_day_cap', 'split_unclear',
]);

/** The family paid part of an older bill since. Charging the whole bill would take that part twice, so the rest is taken at the register. */
export const partPaidSince = (line: PlanLine): boolean => line.kind === 'retry' && line.deskPaidCents > 0;

export type ChargeOffer = { totalCents: number; tuitionCents: number; creditCents: number; feeCents: number; methodLabel: string };

/** What a person would charge by saying yes to this bill now. Null when it cannot be charged. */
export function chargeOffer(line: PlanLine | undefined): ChargeOffer | null {
  if (!line || line.blockedBy || line.beforeStart || partPaidSince(line) || (line.action !== 'charge' && line.action !== 'split' && !CAN_APPROVE.has(line.reason || ''))) return null;
  if (line.split) {
    const taken = line.split.shares.filter(share => share.method);
    const sum = (pick: 'totalCents' | 'feeCents') => taken.reduce((total, share) => total + share[pick], 0);
    return {
      totalCents: sum('totalCents'), tuitionCents: sum('totalCents') - sum('feeCents'), creditCents: line.creditCents, feeCents: sum('feeCents'),
      methodLabel: taken.map(share => `${share.name}: ${share.method!.label}`).join(', '),
    };
  }
  if (!line.method) return null;
  return { totalCents: line.totalCents, tuitionCents: line.tuitionCents, creditCents: line.creditCents, feeCents: line.feeCents, methodLabel: line.method.label };
}

const methodView = (method: PlanMethod | null) => (method ? { label: method.label, type: method.type, expires: method.expires, isDefault: method.isDefault } : null);

/** A bill as the screen gets it. No card network ids, and not which credits pay it. */
export function lineView(line: PlanLine) {
  const { method, besides: _besides, movedFrom: _days, creditUses: _uses, creditsSeen: _seen, memberIds: _members, graceDays: _grace, paidOnDay: _stored, countedSales: _counted, deskSeenCents: _kept, costsAgain: _again, beforeStart: _before, deskPaidCents, split, ...rest } = line;
  return {
    ...rest,
    paidCents: line.kind === 'due' ? deskPaidCents : 0,
    method: methodView(method),
    ...(split ? { split: { ...split, shares: split.shares.map(share => ({ ...share, method: methodView(share.method), reasonText: reasonText(share.reason) || null })) } } : {}),
    reasonText: lineReason(line) || null,
    blockedText: reasonText(line.blockedBy) || null,
    /** A bill GymDesk has a payment for is answered first. Moved away from that payment, it could be charged as if there was none. */
    canMove: line.kind === 'due' && !gymdeskNear(line).length,
  };
}
