/**
 * Member-facing billing self-service (member/guardian scoped).
 *
 * A signed-in member or guardian sees ONLY their own family's billing: their
 * charge history, any past-due balance, and the card on file (masked). They can
 * PREVIEW a payment of a past-due balance: payBalance goes through the gated charge
 * builder (prepareCharge in charge-gate.ts), which never calls the network and never
 * submits. Changing a saved card lives in member-payment-methods.ts.
 *
 * This module never accepts a card number, never calls the
 * network, and never writes a charge or a vaulted profile. The read queries are
 * scoped by the actor's family ids, so a member cannot read another family's
 * billing. A staff / admin / anonymous actor with no member identity is rejected;
 * staff use the finance billing views, not this self-service surface.
 */
import type { Actor } from './auth.ts';
import { stillInTimeSql } from './split-time.ts';
import { CrmError } from './errors.ts';
import {
  prepareCharge,
  type ChargeBody,
  type ChargeEnv,
} from './charge-gate.ts';
import { chicagoToday } from './dates.ts';
import { REFERRAL_LABEL } from './family-referrals.ts';
import { householdIds, oldPayments } from './family-payment-history.ts';
import { guardianFamilies } from './member-payment-methods.ts';
import { mayShowSql, purseOf, type Purse } from './payer-scope.ts';
import { chosenDefault, linkDefaultSql } from './payment-link.ts';
import type { SqlPool } from './query.ts';

export type MemberBillingActor = {
  actor: Actor | null;
  /** Whose money this is, when the caller has already looked. */
  purse?: Purse;
};

/**
 * Resolve the family scope for a member self-service request. Only a signed-in
 * member or guardian with at least one linked family reaches the data; everyone
 * else (staff, admin, or an actor with no family) is rejected. Returns the
 * family ids every read and the charge-profile lookup are scoped to.
 */
export function memberFamilyScope(actor: Actor | null): string[] {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  if (actor.role !== 'guardian' && actor.role !== 'member') {
    throw new CrmError(403, 'forbidden', 'Billing self-service is for a signed-in member or guardian.');
  }
  const familyIds = (actor.familyIds || []).filter((id): id is string => typeof id === 'string' && id.trim() !== '');
  if (!familyIds.length) {
    throw new CrmError(403, 'forbidden', 'No family is linked to this sign-in.');
  }
  return familyIds;
}

/**
 * The families whose money this login may read: only the ones it is a parent of, the same as on the
 * saved cards. A parent can be a student in somebody else's family too, and that family's payments
 * are not theirs. A login that is only a student gets `guardian_only`.
 */
async function moneyActor(pool: SqlPool, actor: Actor | null): Promise<Actor> {
  memberFamilyScope(actor);
  return { ...actor!, familyIds: await guardianFamilies(pool, actor!) };
}

/** The schools a staff person may see, when one looks at a family's page. Null: all of them. */
const schoolsSeen = (actor: Actor | null): string[] | null => actor?.viewAs?.locationIds ?? null;

export type HistoryKind = 'charge' | 'refund' | 'credit' | 'adjustment';
export type HistoryStatus = 'paid' | 'due' | 'failed' | 'returned' | 'posted';

export type BillingHistoryItem = {
  id: string;
  kind: HistoryKind;
  /** America/Chicago calendar date (YYYY-MM-DD) the item is dated for. */
  date: string;
  /** Always in the member's view: positive = a charge they owe/paid, positive refund/credit = money back. */
  amountCents: number;
  status: HistoryStatus;
  label: string;
  invoiceNumber?: string;
  locationId?: string;
  /** First name of the student, or students, it was for. */
  who?: string;
  /** What it was for, and how it was paid, in words. */
  what?: string;
  method?: string;
  /** In amountCents already. Negative on a refund. */
  taxCents?: number;
  feeCents?: number;
  /** What this line adds to the money the family paid: below zero on a refund, 0 on a credit, a planned payment, or one that failed. */
  moneyCents?: number;
};

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function chargeHistoryItem(row: Record<string, unknown>): BillingHistoryItem {
  const status = String(row.status || '');
  const mapped: HistoryStatus = status === 'charged' ? 'paid' : status === 'failed' ? 'failed' : 'due';
  const label = mapped === 'paid' ? 'Tuition payment'
    : mapped === 'failed' ? 'Tuition draft failed'
    : 'Upcoming tuition draft';
  return {
    id: String(row.id || ''),
    kind: 'charge',
    date: String(row.period_on || ''),
    amountCents: num(row.amount_cents),
    status: mapped,
    label,
    invoiceNumber: row.invoice_number ? String(row.invoice_number) : undefined,
    locationId: row.location_id ? String(row.location_id) : undefined,
    moneyCents: mapped === 'paid' ? num(row.amount_cents) : 0,
  };
}

/** Two children at one event: the event once, then the children. Each line is saved as "Event, Child". */
function whatFor(description: unknown): string {
  const out: Array<{ event: string; names: string[] }> = [];
  for (const line of String(description || '').split(LINE_BREAK).filter(Boolean)) {
    const at = line.lastIndexOf(', ');
    const event = at > 0 ? line.slice(0, at) : line;
    const same = at > 0 && out.find(row => row.event === event && row.names.length);
    if (same) same.names.push(line.slice(at + 2));
    else out.push({ event, names: at > 0 ? [line.slice(at + 2)] : [] });
  }
  return out.map(row => [row.event, row.names.join(' and ')].filter(Boolean).join(', ')).join(', ');
}

/** Between the lines of one payment. No description has this character in it. */
const LINE_BREAK = '\u001f';

/** A payment the school took: card, cash, or check. The amount includes tax and fee. */
function paymentHistoryItem(row: Record<string, unknown>): BillingHistoryItem {
  const back = String(row.entry_type || 'payment') !== 'payment';
  const was = whatFor(row.description), method = String(row.method_label || '');
  const what = [was, method].filter(Boolean).join(' · ');
  const label = back ? 'Money returned' : 'Payment';
  const sign = back ? -1 : 1;
  return {
    id: String(row.id || ''),
    kind: back ? 'refund' : 'charge',
    date: String(row.paid_on || ''),
    amountCents: Math.abs(num(row.amount_cents)),
    status: back ? 'returned' : 'paid',
    label: what ? `${label}: ${what}` : label,
    invoiceNumber: row.invoice_number ? String(row.invoice_number) : undefined,
    locationId: row.location_id ? String(row.location_id) : undefined,
    what: was || undefined,
    method: method || undefined,
    who: row.who ? String(row.who) : undefined,
    taxCents: sign * Math.abs(num(row.tax_cents)),
    feeCents: sign * Math.abs(num(row.fee_cents)),
    moneyCents: sign * Math.abs(num(row.amount_cents)),
  };
}

function adjustmentHistoryItem(row: Record<string, unknown>): BillingHistoryItem {
  const kind = String(row.kind || 'adjustment');
  const amount = num(row.amount_cents);
  const label = kind === 'refund' ? 'Refund'
    : kind === 'credit' ? 'Account credit'
    : 'Account adjustment';
  return {
    id: String(row.id || ''),
    kind: (kind === 'refund' || kind === 'credit' ? kind : 'adjustment'),
    date: String(row.occurred_on || ''),
    amountCents: amount,
    status: kind === 'refund' ? 'returned' : 'posted',
    label: row.reason ? `${label} — ${String(row.reason)}` : label,
    locationId: row.location_id ? String(row.location_id) : undefined,
    // Only the older refunds that reached the card are read here. A credit moves no money.
    moneyCents: kind === 'refund' || kind === 'void' ? -Math.abs(amount) : 0,
  };
}

function creditHistoryItem(row: Record<string, unknown>): BillingHistoryItem {
  const due = new Date(`${row.bill_date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  return {
    id: String(row.id || ''),
    kind: 'credit',
    date: String(row.occurred_on || ''),
    amountCents: num(row.amount_cents),
    status: 'posted',
    locationId: row.location_id ? String(row.location_id) : undefined,
    moneyCents: 0,
    label: row.referral ? (row.action === 'applied' ? REFERRAL_LABEL : `${REFERRAL_LABEL}, given back`) : row.action === 'applied' ? `Credit used on the ${due} tuition payment` : `Credit given back from the ${due} tuition payment`,
  };
}

/** The part of a split bill that this payer has not paid. */
type OpenShare = { id: string; dueOn: string; cents: number; status: string; locationId: string; /** This payer still has time to agree. */ inTime: boolean };

/** This person's own unpaid shares. In a family that has gone back to one purse, everybody's. */
async function openShares(pool: SqlPool, familyIds: string[], purse: Purse): Promise<OpenShare[]> {
  if (![...purse.scopes.values()].some(scope => scope.split)) return [];
  return (await pool.query(
    `select x.id::text as id, i.bill_date::text as due_on, x.amount_cents - x.paid_cents as cents, x.status, i.location_id, ${stillInTimeSql('$3::date')} as in_time
       from recurring_billing_shares x join recurring_billing_items i on i.id = x.item_id join memberships ms on ms.id = i.membership_id
      where i.status = 'split' and x.status not in ('paid', 'waived') and ms.family_id = any($1::uuid[])
        and x.guardian_id = any($2::uuid[]) order by i.bill_date`,
    [familyIds, purse.mine, chicagoToday()],
  )).rows.map(row => ({ inTime: row.in_time === true, id: String(row.id), dueOn: String(row.due_on), cents: num(row.cents), status: String(row.status), locationId: String(row.location_id) }));
}

const shareHistoryItem = (share: OpenShare): BillingHistoryItem => ({
  id: share.id, kind: 'charge', date: share.dueOn, amountCents: share.cents,
  status: share.status === 'declined' ? 'failed' : 'due', label: share.status === 'declined' ? 'Your share of tuition did not go through' : 'Your share of tuition',
  locationId: share.locationId,
});

/**
 * The member's billing history: recurring tuition charges (from the write-ahead
 * charge ledger, scoped to their family's memberships), what they paid in GymDesk, and any
 * refunds / credits / adjustments posted to their family. Most recent first. Read-only.
 * What a household paid before it was merged into this one is here too. Staff who look at a
 * family's page get only their own schools' lines, and `leftOut` says that there are more.
 */
export async function billingHistory(pool: SqlPool, input: MemberBillingActor): Promise<{ items: BillingHistoryItem[]; askSchool: boolean; leftOut: boolean }> {
  const familyIds = memberFamilyScope(input.actor);
  const purse = input.purse ?? await purseOf(pool, input.actor!, familyIds);
  const households = await householdIds(pool, familyIds);
  // Where two payers share a family, only what carries this payer is listed below.
  const shared = purse.separate.length ? await householdIds(pool, purse.shared) : households;
  const charges = await pool.query(
    `select l.id::text as id,
            l.location_id,
            to_char(l.period_on, 'YYYY-MM-DD') as period_on,
            l.invoice_number,
            l.amount_cents,
            l.status
       from billing_charge_ledger l
       join memberships m on m.id = l.membership_id
      where m.family_id = any($1::uuid[]) and l.status not in ('settled', 'waived')
        -- A split bill is one of the shares below.
        and not exists (select 1 from recurring_billing_items i where i.membership_id = l.membership_id and i.bill_date = l.period_on and i.status = 'split')
        -- A second or later try adds one digit to the invoice number (gatewayInvoiceNumber). The payment
        -- can be another household's: it stays with who paid when a student moves or two are merged.
        and not exists (select 1 from manual_payments p
                         where (p.family_id = any($1::uuid[]) or p.membership_id = l.membership_id)
                           and p.invoice_number = any (select l.invoice_number || n from unnest('{"",0,1,2,3,4,5,6,7,8,9}'::text[]) n))
      order by l.period_on desc, l.created_at desc
      limit 300`,
    [shared],
  );
  const shares = await openShares(pool, familyIds, purse);
  const payments = await pool.query(
    `select payment_ref::text as id, entry_type, location_id,
            to_char(paid_on, 'YYYY-MM-DD') as paid_on,
            sum(total_cents)::int as amount_cents,
            sum(tax_cents)::int as tax_cents,
            sum(fee_cents)::int as fee_cents,
            string_agg(distinct (select m.first_name from members m where m.id = member_id), ' and ') as who,
            min(invoice_number) as invoice_number,
            min(method_label) as method_label,
            coalesce(string_agg(description, chr(31) order by line_no), '') as description
       from manual_payments
      where ${mayShowSql('manual_payments', '$1', '$2', '$3')} and status = 'paid'
      group by payment_ref, entry_type, location_id, paid_on
      order by paid_on desc
      limit 3000`,
    [households, shared, purse.mine],
  );
  const adjustments = await pool.query(
    `select id::text as id,
            location_id,
            kind,
            amount_cents,
            to_char(occurred_on, 'YYYY-MM-DD') as occurred_on,
            reason,
            category
       from account_adjustments
      where family_id = any($1::uuid[])
        -- The older screen saved these whether or not any money went back.
        and not (kind in ('refund', 'void') and gateway_status <> 'submitted')
      order by occurred_on desc
      limit 300`,
    [shared],
  );
  // A bill shows what was collected. The credit on it is its own line, without the staff note.
  const credits = await pool.query(
    `select e.id::text as id, e.action, e.amount_cents, to_char(e.bill_date, 'YYYY-MM-DD') as bill_date,
            to_char(e.created_at at time zone 'America/Chicago', 'YYYY-MM-DD') as occurred_on, c.location_id,
            c.reason = 'referral_reward' and c.note = '${REFERRAL_LABEL}' as referral
       from tuition_credit_events e join tuition_credits c on c.id = e.credit_id
      where e.family_id = any($1::uuid[]) and e.action in ('applied', 'returned') and e.bill_date is not null
      order by e.created_at desc
      limit 300`,
    [shared],
  );
  const old = await oldPayments(pool, familyIds);
  const items = [
    ...old.items,
    ...charges.rows.map(chargeHistoryItem),
    ...shares.map(shareHistoryItem),
    ...payments.rows.map(paymentHistoryItem),
    ...adjustments.rows.map(adjustmentHistoryItem),
    ...credits.rows.map(creditHistoryItem),
  ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id.localeCompare(b.id)));
  const seen = schoolsSeen(input.actor);
  const shown = seen ? items.filter(item => !!item.locationId && seen.includes(item.locationId)) : items;
  return { items: shown, askSchool: old.askSchool || purse.separate.length > 0, leftOut: shown.length < items.length };
}

export type MemberBalance = {
  /** Sum of failed recurring drafts — tuition that did not go through. One of two payers: only their own shares. */
  pastDueCents: number;
  pastDueCount: number;
  /** Opening balance owed, carried over at cutover (imported, verbatim). */
  openingOwedCents: number;
  /** Credit the family holds and has not used: what came over at cutover, and tuition credits, which come off the next payments. */
  creditCents: number;
  /** What the family owes right now: past-due drafts plus the opening owed balance. */
  outstandingCents: number;
  currency: 'usd';
};

/**
 * The family's current outstanding balance. A failed recurring draft is past
 * due; the imported opening position adds what was owed at cutover. Credit the
 * family holds is reported separately and never auto-applied here. Read-only.
 */
export async function currentBalance(pool: SqlPool, input: MemberBillingActor): Promise<MemberBalance> {
  const familyIds = memberFamilyScope(input.actor);
  const seen = schoolsSeen(input.actor);
  const purse = input.purse ?? await purseOf(pool, input.actor!, familyIds);
  const failed = await pool.query(
    `select coalesce(sum(l.amount_cents), 0)::int as past_due_cents,
            count(*)::int as past_due_count
       from billing_charge_ledger l
       join memberships m on m.id = l.membership_id
      where m.family_id = any($1::uuid[])
        and l.status = 'failed' and ($2::text[] is null or l.location_id = any($2::text[]))
        and not exists (select 1 from recurring_billing_items i where i.membership_id = l.membership_id and i.bill_date = l.period_on and i.status = 'split')`,
    [purse.shared, seen],
  );
  const opening = await pool.query(
    `select coalesce(sum(owed_cents), 0)::int as owed_cents,
            coalesce(sum(creditable_cents), 0)::int as creditable_cents
       from imported_account_balances
      where family_id = any($1::uuid[]) and ($2::text[] is null or location_id = any($2::text[]))`,
    [purse.shared, seen],
  );
  const credits = await pool.query(
    `select coalesce(sum(remaining_cents), 0)::int as cents from tuition_credits
      where family_id = any($1::uuid[]) and voided = false and remaining_cents > 0 and (expires_on is null or expires_on >= $2::date)
        and ($3::text[] is null or location_id = any($3::text[]))
        -- A free payment from a referral is for one bill. It is shown there, not as money the family holds.
        and not (reason = 'referral_reward' and coalesce(note, '') = '${REFERRAL_LABEL}')`,
    [purse.shared, chicagoToday(), seen],
  );
  const today = chicagoToday();
  const shares = (await openShares(pool, familyIds, purse)).filter(share => !share.inTime && (share.dueOn < today || share.status === 'declined') && (!seen || seen.includes(share.locationId)));
  const pastDueCents = num(failed.rows[0]?.past_due_cents) + shares.reduce((sum, share) => sum + share.cents, 0);
  const pastDueCount = num(failed.rows[0]?.past_due_count) + shares.length;
  const openingOwedCents = num(opening.rows[0]?.owed_cents);
  const creditCents = num(opening.rows[0]?.creditable_cents) + num(credits.rows[0]?.cents);
  return {
    pastDueCents,
    pastDueCount,
    openingOwedCents,
    creditCents,
    outstandingCents: pastDueCents + openingOwedCents,
    currency: 'usd',
  };
}

export type MaskedCardOnFile = {
  brand: string | null;
  type: 'card' | 'bank' | null;
  expMonth: number | null;
  expYear: number | null;
  isDefault: boolean;
  linkStatus: string | null;
};

type FamilyCard = MaskedCardOnFile & ChargeProfile;

/**
 * The family's usable saved methods. The default is worked out per card account with the
 * same rule every charge uses (chosenDefault), never from the stored mark alone. A removed
 * method is never here.
 */
async function familyCards(pool: SqlPool, input: MemberBillingActor): Promise<FamilyCard[]> {
  const purse = input.purse ?? await purseOf(pool, input.actor!, memberFamilyScope(input.actor));
  const familyIds = purse.shared;
  const payers = [...purse.scopes.values()].filter(scope => scope.ownCards);
  const own = !payers.length ? [] : (await pool.query(
    `select pp.location_id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type, pp.brand, pp.exp_month, pp.exp_year, o.is_default, pp.link_status
       from payer_payment_methods o join payment_profiles pp on pp.id = o.payment_profile_id
      where o.family_id = any($1::uuid[]) and o.guardian_id = any($2::uuid[]) and pp.link_status = 'confirmed' order by o.is_default desc, pp.created_at desc, pp.id`,
    [payers.map(scope => scope.familyId), purse.mine],
  )).rows.map((row): FamilyCard => {
    const type: 'card' | 'bank' | null = row.method_type === 'card' || row.method_type === 'bank' ? row.method_type : null;
    return {
      brand: String(row.brand ?? '').trim() || null, type, methodType: type, expMonth: row.exp_month == null ? null : num(row.exp_month), expYear: row.exp_year == null ? null : num(row.exp_year),
      isDefault: row.is_default === true, linkStatus: String(row.link_status), locationId: String(row.location_id),
      customerProfileId: String(row.customer_profile_id || ''), paymentProfileId: String(row.payment_profile_id || ''),
    };
  });
  const rows = (await pool.query(
    `select pp.location_id, pp.customer_profile_id, pp.payment_profile_id, pp.method_type, pp.brand, pp.exp_month, pp.exp_year, pp.is_default, pp.link_status,
            pp.family_id <> all($1::uuid[]) as shared, ${linkDefaultSql('any($1::uuid[])')} as link_default
       from payment_profiles pp
      where pp.link_status is distinct from 'removed'
        and (pp.family_id = any($1::uuid[])
         or exists (
           select 1 from payment_profile_links ppl
            where ppl.profile_id = pp.id
              and ppl.family_id = any($1::uuid[])
              and ppl.merchant_location_id = pp.location_id
         ))
        and not exists (select 1 from payer_payment_methods o where o.payment_profile_id = pp.id and o.family_id = any($2::uuid[]))
      order by pp.created_at desc, pp.id`,
    [familyIds, payers.map(scope => scope.familyId)],
  )).rows;
  const marks = rows.map(row => ({
    row, confirmed: row.link_status === 'confirmed', isDefault: row.is_default === true, shared: row.shared === true, linkDefault: row.link_default === true,
  }));
  const usable = marks.filter(mark => mark.confirmed);
  const cards = marks.map(mark => {
    const here = usable.filter(other => other.row.location_id === mark.row.location_id);
    const type: 'card' | 'bank' | null = mark.row.method_type === 'card' || mark.row.method_type === 'bank' ? mark.row.method_type : null;
    return {
      brand: String(mark.row.brand ?? '').trim() || null,
      type,
      expMonth: mark.row.exp_month == null ? null : num(mark.row.exp_month),
      expYear: mark.row.exp_year == null ? null : num(mark.row.exp_year),
      isDefault: mark.confirmed && (here.length === 1 || chosenDefault(here) === mark),
      linkStatus: mark.row.link_status == null ? null : String(mark.row.link_status),
      locationId: String(mark.row.location_id || ''),
      customerProfileId: String(mark.row.customer_profile_id || ''),
      paymentProfileId: String(mark.row.payment_profile_id || ''),
      methodType: type,
    };
  });
  return [...own, ...cards.filter(card => card.isDefault), ...cards.filter(card => !card.isDefault)];
}

/**
 * The family's cards on file, masked. Brand, type, expiry and default flag only —
 * never a card number (none is stored; last-4 was dropped in migration 024), and
 * the opaque CIM profile ids are kept server-side, off this response.
 */
export async function cardsOnFile(pool: SqlPool, input: MemberBillingActor): Promise<MaskedCardOnFile[]> {
  const seen = schoolsSeen(input.actor);
  return (await familyCards(pool, input)).filter(card => !seen || seen.includes(card.locationId))
    .map(({ brand, type, expMonth, expYear, isDefault, linkStatus }) => ({ brand, type, expMonth, expYear, isDefault, linkStatus }));
}

type ChargeProfile = {
  locationId: string;
  customerProfileId: string;
  paymentProfileId: string;
  methodType: 'card' | 'bank' | null;
};

/**
 * The family's default confirmed CIM profile, resolved server-side for the
 * (gated) pay path. Never returned to the client. Null when nobody has chosen one.
 */
async function resolveChargeProfile(pool: SqlPool, input: MemberBillingActor): Promise<ChargeProfile | null> {
  return (await familyCards(pool, input)).find(card => card.isDefault) ?? null;
}

export type GateState = { blocked: boolean; reason: string | null };

export type PayBalancePreview = {
  /** Always false. This surface never charges a card. */
  charged: false;
  /** Always false. prepareCharge never submits; attemptCharge is never called. */
  submitted: false;
  preview: true;
  gate: GateState;
  amountCents: number;
  outstandingCents: number;
  hasProfile: boolean;
  /** The recorded (preview-only) intent. Persisting it is deferred to go-live. */
  intent: { kind: 'pay_balance'; amountCents: number; outstandingCents: number };
};

// Gate codes the charge path raises that mean "blocked, preview only" rather
// than an unexpected error. Any other CrmError propagates.
const PAY_GATE_CODES = new Set(['charges_disabled', 'live_disabled', 'live_network_disabled', 'bad_mode', 'profile_required', 'card_not_allowed']);

/**
 * Preview a payment of the family's outstanding balance. Routes through the
 * EXISTING gated charge builder (prepareCharge): while BILLING_CHARGES_ENABLED is
 * off the gate throws before a request is built, so nothing is charged — reported
 * here as a blocked-gate preview, never an error. Even with the flag on,
 * prepareCharge only BUILDS the CIM request (submitted:false); the live submitter
 * (attemptCharge) is never called from here. `charged` and `submitted` are always
 * false.
 */
export function payBalance(
  pool: SqlPool,
  env: ChargeEnv,
  input: MemberBillingActor & { amountCents: number },
): Promise<PayBalancePreview> {
  return payBalanceImpl(pool, env, input);
}

async function payBalanceImpl(
  pool: SqlPool,
  env: ChargeEnv,
  input: MemberBillingActor & { amountCents: number },
): Promise<PayBalancePreview> {
  const actor = await moneyActor(pool, input.actor);
  const cents = Math.round(num(input.amountCents));
  if (!Number.isInteger(cents) || cents <= 0) {
    throw new CrmError(400, 'bad_amount', 'A payment amount must be a positive number of cents.');
  }
  const scoped = { ...input, actor };
  const balance = await currentBalance(pool, scoped);
  const profile = await resolveChargeProfile(pool, scoped);
  const body: ChargeBody = profile
    ? {
        customerProfileId: profile.customerProfileId,
        paymentProfileId: profile.paymentProfileId,
        paymentProfileType: profile.methodType ?? undefined,
        // The stored CIM profile already lives under its merchant account; charge
        // it there so a member self-pay lands on the right one of the six accounts.
        merchantLocationId: profile.locationId || undefined,
        amountCents: cents,
        invoiceNumber: 'member-self-pay',
      }
    : { amountCents: cents, invoiceNumber: 'member-self-pay' };

  let gate: GateState = { blocked: true, reason: 'charges_disabled' };
  try {
    // Never submits, never a network call. On success it has only BUILT the body.
    prepareCharge(env, body);
    gate = { blocked: false, reason: null };
  } catch (err) {
    if (err instanceof CrmError && PAY_GATE_CODES.has(err.code)) {
      gate = { blocked: true, reason: err.code };
    } else {
      throw err;
    }
  }
  return {
    charged: false,
    submitted: false,
    preview: true,
    gate,
    amountCents: cents,
    outstandingCents: balance.outstandingCents,
    hasProfile: !!profile,
    intent: { kind: 'pay_balance', amountCents: cents, outstandingCents: balance.outstandingCents },
  };
}

export type MemberBillingSummary = {
  items: BillingHistoryItem[];
  balance: MemberBalance;
  cardsOnFile: MaskedCardOnFile[];
  /** Some earlier payments could not be tied to this family for certain, so they are not listed and the page says to ask the school. */
  askSchoolAboutEarlier?: true;
  /** Only when staff look at a family's page: lines of schools they may not see are left out, so nothing here adds up to a year. */
  otherSchoolsLeftOut?: true;
  charged: false;
  preview: true;
};

/** The GET /v1/me/billing payload: history + balance + masked cards, all member-scoped. */
export async function memberBillingSummary(pool: SqlPool, input: MemberBillingActor): Promise<MemberBillingSummary> {
  const actor = await moneyActor(pool, input.actor);
  const mine = { actor, purse: await purseOf(pool, actor, actor.familyIds) };
  const [history, balance, cards] = await Promise.all([
    billingHistory(pool, mine),
    currentBalance(pool, mine),
    cardsOnFile(pool, mine),
  ]);
  return {
    items: history.items,
    balance,
    cardsOnFile: cards,
    ...(history.askSchool ? { askSchoolAboutEarlier: true as const } : {}),
    ...(history.leftOut ? { otherSchoolsLeftOut: true as const } : {}),
    charged: false,
    preview: true,
  };
}
