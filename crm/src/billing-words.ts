/** Plain words for what daily billing did with a bill, and which bills a person can approve. */
import type { PlanLine, PlanMethod, PlanReason, SchoolBlock } from './billing-plan.ts';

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
  pays_in_person: 'Pays by cash or check. Collect it at the desk.',
  retry_later: 'Declined. It will be tried again.',
  over_day_cap: 'The school reached its limit for the day.',
  two_schedules: 'This membership has two billing schedules. Neither is charged until one is stopped.',
  second_plan: 'This student is billed for two plans. Say whether both are right.',
  plan_replaced: 'GymDesk stopped listing this student\'s other plan when this one appeared. It looks like a plan change, so neither is charged until somebody says which is right.',
  other_plan_charged: 'This month was already billed on the plan this one replaced.',
  gymdesk_also_paid: 'GymDesk also took a payment for a month that was charged here. Make sure GymDesk has stopped billing this family, and give one payment back.',
  unknown_cadence: 'How often this member pays could not be read.',
  before_start: 'Due before the CRM took over billing here. Check whether GymDesk collected it.',
  older_period: 'An older bill that was never collected.',
  late: 'Too many days late to charge without asking.',
  unpaid_in_person: 'Pays by cash or check, and no payment was found.',
  partial_payment: 'The family paid part of what is due.',
  payment_month_unclear: 'The family made a payment that could be for this month or the one before.',
  paid_ahead: 'The family may have paid ahead.',
  gymdesk_unclear: 'GymDesk took a payment around this date for a different amount. Check whether it was for this bill.',
  other_school_payment: 'A payment for about this amount was recorded at another school. Check whether it was for this bill.',
  declined: 'The payment was declined and will not be tried again by itself.',
  charge_error: 'The charge could not be sent.',
  answered_not_charged: 'Checked in Authorize.net. It did not go through.',
  payment_returned: 'The bank returned this payment. Collect it at the register.',
  no_saved_method: 'No saved payment method.',
  card_expired: 'The saved card has expired.',
  split_ended: 'The split payment ended. Choose who pays.',
  split_payer_left: 'One of the two payers is not in this family any more. Choose who pays.',
  split_unclear: 'This bill does not match the split payment. Look at who pays for each student.',
  pays_by_hand: 'Pays by hand. Record the payment when it comes in.',
  share_no_method: 'This payer has no saved payment method that works here.',
  share_not_agreed: 'This payer has not agreed to be charged for this bill.',
  share_date_not_told: 'This payer has not been told the first charge date yet.',
  share_over_agreed: 'This share, with the card fee, is more than the payer agreed to. Tell them the new amount first.',
  share_not_due_yet: 'Not due yet.',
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
  gymdesk_payments_old: 'The GymDesk payments loaded here stop before the start date. Load the latest ones first, so nobody pays twice.',
  fee_unavailable: 'This school\'s card fee could not be read, so nobody is charged.',
};

export const reasonText = (code: string | null): string => (code ? (REASON_TEXT as Record<string, string>)[code] || code : '');

/** A saved run can also hold these, and the card network's own words, which are shown as they are. */
const RUN_TEXT: Record<string, string> = {
  not_saved: 'This bill could not be saved. Nothing was charged for it.',
  school_login_failed: 'Authorize.net refused the login for this school, so the rest of its bills wait.',
  gateway_not_answering: 'Authorize.net stopped answering for this school, so the rest of its bills wait.',
  out_of_time: 'The run ran out of time. The rest wait for the next run.',
  turned_off: 'Automatic billing was turned off during this run, so the rest were not charged.',
  school_turned_off: 'A school was turned off during this run, so the rest of its bills were not charged.',
  credit_changed: 'A credit was added, used, or canceled while the run was working on this bill. The next run looks at it again.',
  price_changed: 'The price changed while the run was working on this bill. The next run looks at it again.',
  method_changed: 'The family changed their payment method while the run was working. The next run uses the new one.',
  split_changed: 'The split payment changed while the run was working on this bill. The next run looks at it again.',
  plan_failed: 'One family could not be read, so its bills wait for the next run.',
};
export const runText = (code: string | null): string | null => (code ? RUN_TEXT[code] || reasonText(code) : null);

/** A person can approve these. Everything else has to be fixed first. */
export const CAN_APPROVE = new Set<string>([
  'late', 'older_period', 'second_plan', 'unpaid_in_person', 'pays_in_person', 'partial_payment', 'payment_month_unclear', 'paid_ahead',
  'gymdesk_unclear', 'gymdesk_also_paid', 'other_plan_charged', 'other_school_payment', 'declined', 'charge_error', 'answered_not_charged', 'retry_later', 'over_day_cap', 'split_unclear',
]);

export type ChargeOffer = { totalCents: number; tuitionCents: number; creditCents: number; feeCents: number; methodLabel: string };

/** What a person would charge by saying yes to this bill now. Null when it cannot be charged. */
export function chargeOffer(line: PlanLine | undefined): ChargeOffer | null {
  if (!line || line.blockedBy || (line.action !== 'charge' && line.action !== 'split' && !CAN_APPROVE.has(line.reason || ''))) return null;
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
  const { method, creditUses: _uses, creditsSeen: _seen, memberIds: _members, graceDays: _grace, split, ...rest } = line;
  return {
    ...rest,
    method: methodView(method),
    ...(split ? { split: { ...split, shares: split.shares.map(share => ({ ...share, method: methodView(share.method), reasonText: reasonText(share.reason) || null })) } } : {}),
    reasonText: reasonText(line.reason) || null,
    blockedText: reasonText(line.blockedBy) || null,
  };
}
