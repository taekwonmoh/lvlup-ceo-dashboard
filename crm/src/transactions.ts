/**
 * The payment history: what the CRM took, what went back, and what GymDesk recorded before.
 *
 * GET /v1/billing/transactions
 *   ?from=&to=&locationId=&brand=lvlup|goninja&method=cash|check|card|bank&type=payment|returned&q=&limit=&offset=
 *   &format=csv
 * q finds a name, an item, an amount, an invoice number, or a transaction number.
 *
 * One row per payment and one per refund, void, return, or dispute. A GymDesk row that is
 * also in the ledger is listed once, as the ledger row. A GymDesk shop order is one row, and
 * shows for the whole family when a parent bought it. A credit used on a tuition bill is a row
 * of its own with no amount, because no money moved. Billing and the member's page read the same rows. Read-only. Nothing here calls the network.
 */
import { assertFinance, assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { asDay, chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { eventRefundPeople } from './event-refund-people.ts';
import { toCsv } from './financials.ts';
import { campParts, type CampPart } from './gn-owed.ts';
import { linesTotal, loadMoneyTaken, waitingText, type MoneyLine, type MoneyTaken } from './money-back.ts';
import type { RefundPerson } from './tournament-money.ts';
import { receiptEmailsSending, type FollowUpEnv } from './payment-followup.ts';
import type { Queryable } from './payment-link.ts';
import { plain } from './payments-export.ts';
import { orderItemsSql, orderListedSql } from './gymdesk-orders.ts';
import { LIVE } from './party-words.ts';
import { importedInLedgerSql, importedPriceSql, importedTotalSql, movedMoneySql, TUITION_KINDS } from './payments-ledger.ts';
import { assertUuid, type Sql } from './query.ts';
import { canTakeCash } from './owner-rules.ts';
import { canRefund, cardRefundsOn, type RefundEnv } from './refund-access.ts';
import { platformRoleOf } from './scope.ts';
import { assertSwitch } from './staff-access.ts';
import { locationLabel } from './tax.ts';
import { CREDITS_USED } from './tuition-credits.ts';
import { walkInNameSql } from './walk-in.ts';

export function isTransactionsPath(method: string, parts: string[]): boolean {
  return method === 'GET' && parts[0] === 'v1' && parts[1] === 'billing' && parts[2] === 'transactions' && parts.length === 3;
}

export type Transaction = {
  /** The payment to refund. Null for a GymDesk row. */
  paymentRef: string | null;
  source: 'crm' | 'gymdesk';
  type: 'payment' | 'refund' | 'void' | 'return' | 'chargeback' | 'credit';
  /** paid, refunded, partly_refunded, or GymDesk's own word. */
  status: string;
  paidOn: string;
  locationId: string;
  memberId: string | null;
  memberName: string;
  description: string;
  kind: string;
  method: string;
  priceCents: number;
  /** Null when the CRM never learned how much of the total was tax. */
  taxCents: number | null;
  feeCents: number;
  /** What the family paid. Negative when money went back. */
  amountCents: number;
  /** On a credit row: how much of it was used. Negative when it was given back. */
  creditCents: number;
  invoiceNumber: string;
  transactionId: string;
  note: string;
  recordedBy: string;
  /** Which of two payers paid. */
  payerName?: string;
  refundedCents: number;
  /** What the money that went back was for, on a payment with several lines: "$51.50 for Winter Camp, Riley Sample". */
  wentBackFor: string[];
  /** A refund with no clear answer yet. */
  waitingCents: number;
  /** What to do about the refund that is waiting. */
  waitingNote: string;
  /** What giving a whole tuition payment back does to its month. */
  monthNote: string;
  /** This payment is for a birthday party that is still booked. A refund does not cancel it. */
  partyBooked: boolean;
  refundableCents: number;
  /** This login can refund this payment here, now. */
  canRefund: boolean;
  /** Its receipt can be emailed again. */
  canEmail: boolean;
  /** A payment for camp dates: every child on every date, what went back for it, and what is owed. Only for a login that can refund. */
  camp?: CampPart[];
  /** A payment for a tournament for two or more people: who, what went back for each, and what is left. Only for a login that can refund. */
  people?: RefundPerson[];
};

export type TransactionFilter = {
  locations: string[];
  from?: string | null;
  to?: string | null;
  memberId?: string | null;
  method?: string | null;
  type?: string | null;
  q?: string | null;
  limit: number;
  offset?: number;
};

/** Neither has happened yet, so neither is history. */
const NOT_YET = `('scheduled', 'pending', 'overdue', 'upcoming', 'canceled', 'cancelled')`;

/** SQL: how GymDesk says it was paid, as one of the four ways the filter has. */
const methodSql = (label: string) => `case when ${label} ~* 'cash' then 'cash' when ${label} ~* 'che(ck|que)' then 'check'
              when ${label} ~* 'bank|ach' then 'bank' when ${label} ~* 'card|visa|master|amex|discover' then 'card' else '' end`;

const ROWS = `
  select mp.payment_ref, mp.entry_type as type, 'crm' as source, 'paid' as status, mp.paid_on, max(mp.recorded_at) as at, mp.location_id,
         max(mp.member_id::text) as member_id,
         -- Somebody who is not a student is named in the payment's note. Money that went back has it on the payment it belongs to.
         case when max(mp.member_id::text) is null then coalesce(${walkInNameSql(`case when mp.entry_type = 'payment' then max(mp.note)
              else (select max(o.note) from manual_payments o where o.payment_ref::text = max(mp.refund_of::text) and o.entry_type = 'payment') end`)} || ' (walk-in)', '') else '' end as billed_to,
         coalesce(string_agg(mp.description, ', ' order by mp.line_no), '') as description,
         string_agg(distinct mp.kind, ', ') as kind, max(mp.method) as method, max(mp.method_label) as method_label,
         sum(mp.amount_cents)::int as price_cents, case when bool_or(mp.needs_details) then null else sum(mp.tax_cents)::int end as tax_cents,
         sum(mp.fee_cents)::int as fee_cents, sum(mp.total_cents)::int as total_cents,
         coalesce(max(mp.invoice_number), '') as invoice, coalesce(max(mp.gateway_trans_id), '') as txn,
         coalesce(max(mp.note), '') as note, max(mp.recorded_by) as recorded_by, 0 as imported_refund, 0 as credit_cents,
         max(mp.payer_guardian_id::text) as payer_id
    from manual_payments mp
   where mp.status = 'paid' and mp.location_id = any($1::text[]) and mp.paid_on between $2::date and $3::date
     and ($4::uuid is null or mp.member_id = $4::uuid)
   group by mp.payment_ref, mp.entry_type, mp.paid_on, mp.location_id
  union all
  select null, 'payment', 'gymdesk', lower(ip.status), ip.paid_on, ip.imported_at, ip.location_id,
         ip.member_id::text, coalesce(h.person_name, ip.billed_to, ''), coalesce(ip.description, ''), coalesce(ip.kind, ''),
         ${methodSql('ip.method_label')},
         ip.method_label, ${importedPriceSql('ip')}, ip.tax_cents, coalesce(ip.fee_cents, 0),
         ${importedTotalSql('ip')},
         coalesce(ip.invoice_ref, ''), coalesce(ip.gateway_txn_ref, ''),
         case when lower(ip.billed_to) <> lower(h.person_name) then 'Billed to ' || nullif(btrim(ip.billed_to), '') end, '', coalesce(ip.refunded_cents, 0), 0, null
    from imported_payments ip
    -- Nobody in the CRM is attached, so the name is the one GymDesk's own file has.
    left join lateral (select nullif(btrim(max(r.person_name)), '') as person_name from gymdesk_history_rows r where ip.member_id is null and r.payment_id = ip.id) h on true
   where ip.location_id = any($1::text[]) and ip.paid_on between $2::date and $3::date
     and ($4::uuid is null or ip.member_id = $4::uuid)
     and lower(coalesce(ip.status, '')) not in ${NOT_YET} and not ${importedInLedgerSql('ip')}
  union all
  select null, 'payment', 'gymdesk', lower(o.status), o.sold_on, coalesce(o.sold_at, o.imported_at), o.location_id, o.member_id::text, o.customer_name, ${orderItemsSql('o')}, 'retail',
         ${methodSql('o.method_label')}, o.method_label, ${importedPriceSql('o')}, o.tax_cents, coalesce(o.fee_cents, 0), o.total_cents,
         coalesce(nullif(o.invoice_ref, ''), o.order_number), o.gateway_txn_ref,
         concat_ws(' · ', nullif(o.channel, ''), 'Code ' || nullif(o.discount_code, ''), case when lower(o.billed_to) <> lower(o.customer_name) then 'Billed to ' || nullif(o.billed_to, '') end), o.sold_by, coalesce(o.refunded_cents, 0), 0, null
    from imported_shop_orders o
   where o.location_id = any($1::text[]) and o.sold_on between $2::date and $3::date
     and ($4::uuid is null or o.member_id = $4::uuid or (o.member_id is null and o.family_id = (select fm.family_id from members fm where fm.id = $4::uuid)))
     and lower(o.status) not in ${NOT_YET} and ${orderListedSql('o')}
  union all
  select null, 'credit', 'crm', 'credit', c.used_on, c.at, c.location_id, c.member_id, '', c.description, c.kind, 'credit', 'Credit', 0, 0, 0, 0, '', '', coalesce(c.note, ''), c.actor_email, 0, c.credit_cents, null
    from (${CREDITS_USED}) c
   where c.location_id = any($1::text[]) and c.used_on between $2::date and $3::date and ($4::uuid is null or c.member_id = $4::uuid::text)`;

const RETURNED = `(t.type not in ('payment', 'credit') or t.imported_refund > 0 or t.status in ('refunded', 'void', 'voided'))`;

const FOUND = `
  select t.*, coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), t.billed_to) as member_name,
         nullif(btrim(concat_ws(' ', payer.first_name, payer.last_name)), '') as payer_name
    from (${ROWS}) t left join members m on m.id::text = t.member_id left join guardians payer on payer.id::text = t.payer_id
   where ($5::text is null or t.method = $5)
     and ($6::text is null or ($6 = 'payment' and t.type = 'payment') or ($6 = 'returned' and ${RETURNED}))
     and ($7::text is null or concat_ws(' ', m.first_name, m.last_name, t.billed_to, t.description, t.method_label, t.invoice, t.txn, t.note, payer.first_name, payer.last_name)
          ilike '%' || $7 || '%' or abs(t.total_cents) = $8::int or abs(t.price_cents) = $8::int)`;

/** "$45", "45.50", or "1,040.00" is also looked for as an amount. */
function amountAsked(q: string | null | undefined): number | null {
  const text = String(q || '').replace(/^\$\s*/, '').replace(/,(?=\d{3}\b)/g, '');
  return /^\d{1,7}(\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : null;
}

const params = (filter: TransactionFilter) => [
  filter.locations, filter.from || '1990-01-01', filter.to || '2999-12-31', filter.memberId || null, filter.method || null, filter.type || null,
  filter.q ? filter.q.replace(/[\\%_]/g, '\\$&') : null, amountAsked(filter.q),
];

export type TransactionDay = { on: string; count: number; paidCents: number; returnedCents: number; netCents: number };
export type TransactionPage = {
  /** Every day the filters match, newest first, with everything that day and not only what is on this page. */
  days: TransactionDay[];
  transactions: Transaction[];
  count: number;
  /** Everything the filters match. GymDesk rows count only when they were paid, and referral rewards never do. */
  totals: { paidCents: number; returnedCents: number; netCents: number };
};

/** SQL: what came in and what went back, over FOUND rows. */
const MONEY_IN_AND_BACK = `coalesce(sum(total_cents) filter (where money and type = 'payment' and status in ('paid', 'approved', 'refunded')), 0)::bigint as paid,
            coalesce(sum(case when not money then 0
                              when type not in ('payment', 'credit') then -total_cents
                              when status = 'refunded' then coalesce(nullif(imported_refund, 0), total_cents)
                              when status in ('paid', 'approved') then imported_refund else 0 end), 0)::bigint as returned
       from (select *, (source <> 'gymdesk' or ${movedMoneySql('kind')}) as money from (${FOUND}) f) f`;

/** The total this list shows for each school on these days, for a page that opens it. */
export async function listedBySchool(db: Queryable, locations: string[], from: string, to: string): Promise<Map<string, number>> {
  return new Map((await db.query(`select location_id, ${MONEY_IN_AND_BACK} group by location_id`, params({ locations, from, to, limit: 0 }))).rows
    .map(row => [String(row.location_id), (Number(row.paid) || 0) - (Number(row.returned) || 0)]));
}

/** For the refund window: who or what the money that went back was for, so nobody gives the same part back twice. */
async function backByLine(db: Queryable, paymentRefs: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!paymentRefs.length) return out;
  const rows = (await db.query(
    `select b.refund_of::text as ref, b.line_no, max(b.description) as description, -sum(b.total_cents)::int as cents from manual_payments b
      where b.refund_of = any($1::uuid[]) and b.entry_type <> 'payment' and b.status = 'paid'
        and (select count(*) from manual_payments p where p.payment_ref = b.refund_of and p.entry_type = 'payment') > 1
      group by b.refund_of, b.line_no order by b.refund_of, b.line_no`, [paymentRefs])).rows;
  for (const row of rows) {
    if (Number(row.cents) > 0) out.set(String(row.ref), [...(out.get(String(row.ref)) || []), `$${(Number(row.cents) / 100).toFixed(2)} for ${row.description || 'one item'}`]);
  }
  return out;
}

export async function listTransactions(db: Queryable, actor: Actor, env: RefundEnv, filter: TransactionFilter): Promise<TransactionPage> {
  const values = params(filter);
  const rows = (await db.query(
    `select * from (${FOUND}) f order by paid_on desc, at desc, source, payment_ref, txn limit $9 offset $10`, [...values, filter.limit, filter.offset || 0])).rows;
  const byDay = (await db.query(
    `select paid_on, count(*)::int as n,
            ${MONEY_IN_AND_BACK} group by paid_on order by paid_on desc`, values)).rows;
  // The total is the days added up, so the two cannot differ.
  const days = byDay.map((row): TransactionDay => ({
    on: asDay(row.paid_on) || '', count: Number(row.n) || 0, paidCents: Number(row.paid) || 0, returnedCents: Number(row.returned) || 0, netCents: (Number(row.paid) || 0) - (Number(row.returned) || 0),
  }));
  const taken = await loadMoneyTaken(db, rows.filter(row => row.payment_ref && row.type === 'payment').map(row => String(row.payment_ref)));
  const daily = new Set((await db.query(
    `select distinct payment_ref::text as ref from manual_payments where payment_ref = any($1::uuid[]) and entry_type = 'payment' and source = 'recurring'`,
    [rows.flatMap(row => (row.payment_ref && row.type === 'payment' ? [String(row.payment_ref)] : []))])).rows.map(row => String(row.ref)));
  const partyRefs = rows.flatMap(row => (row.payment_ref && row.type === 'payment' && String(row.kind || '').split(', ').includes('gn_parties') ? [String(row.payment_ref)] : []));
  const booked = new Set(!partyRefs.length ? [] : (await db.query(
    `select distinct p.payment_ref::text as ref from manual_payments p join party_orders o on o.claim_key = p.claim_key
       join party_bookings b on b.id = o.booking_id and b.${LIVE} join party_slots s on s.id = b.slot_id and s.starts_at > now()
      where p.payment_ref = any($1::uuid[]) and p.entry_type = 'payment'`, [partyRefs])).rows.map(row => String(row.ref)));
  const wentBackFor = await backByLine(db, [...taken].filter(([, back]) => back.lines.length).map(([ref]) => ref));
  const mayRefund = canRefund(actor);
  const emails = receiptEmailsSending({ env: env as FollowUpEnv });
  const cards = mayRefund && await cardRefundsOn(db, env);
  const camps = mayRefund ? await campsOf(db, rows, taken, actor) : new Map<string, CampPart[]>();
  const people = mayRefund ? await peopleOf(db, rows, taken) : new Map<string, RefundPerson[]>();
  const transactions = rows.map((row): Transaction => {
    const paymentRef = row.payment_ref == null ? null : String(row.payment_ref);
    const amountCents = Number(row.total_cents) || 0;
    const back = paymentRef && row.type === 'payment' ? taken.get(paymentRef) : undefined;
    const waitingCents = back?.waitingCents ?? 0;
    const refundedCents = back ? back.cents - waitingCents : Number(row.imported_refund) || 0;
    const refundableCents = paymentRef && row.type === 'payment' ? Math.max(0, amountCents - refundedCents - waitingCents) : 0;
    const byHand = row.method === 'cash' || row.method === 'check';
    let status = String(row.status || '');
    if (row.type !== 'payment') status = String(row.type);
    else if (paymentRef && refundedCents) status = refundedCents >= amountCents ? 'refunded' : 'partly_refunded';
    return {
      paymentRef: row.type === 'payment' ? paymentRef : null,
      source: row.source as Transaction['source'],
      type: row.type as Transaction['type'],
      status,
      paidOn: asDay(row.paid_on) || '',
      locationId: String(row.location_id),
      memberId: row.member_id == null ? null : String(row.member_id),
      memberName: String(row.member_name || ''),
      description: String(row.description || ''),
      kind: String(row.kind || ''),
      method: String(row.method_label || ''),
      priceCents: Number(row.price_cents) || 0,
      taxCents: row.tax_cents == null ? null : Number(row.tax_cents),
      feeCents: Number(row.fee_cents) || 0,
      amountCents,
      creditCents: Number(row.credit_cents) || 0,
      invoiceNumber: String(row.invoice || ''),
      transactionId: String(row.txn || ''),
      note: String(row.note || ''),
      recordedBy: String(row.recorded_by || ''),
      ...(row.payer_name ? { payerName: String(row.payer_name) } : {}),
      refundedCents,
      wentBackFor: (paymentRef && row.type === 'payment' && wentBackFor.get(paymentRef)) || [],
      waitingCents,
      waitingNote: waitingText(back),
      monthNote: !paymentRef || !String(row.kind || '').split(', ').some(kind => TUITION_KINDS.includes(kind)) ? ''
        : daily.has(paymentRef) ? 'If you give all of it back, this month stays closed and the CRM does not ask for it again.'
          : 'If you give all of it back, this month can show as owed again.',
      partyBooked: !!paymentRef && booked.has(paymentRef),
      refundableCents,
      canRefund: mayRefund && refundableCents > 0 && !waitingCents && canSeeLocation(actor, String(row.location_id)) && (byHand ? canTakeCash(actor) : cards && !!row.txn),
      canEmail: emails && !!paymentRef && row.type === 'payment',
      ...(paymentRef && row.type === 'payment' && camps.has(paymentRef) ? { camp: camps.get(paymentRef) } : {}),
      ...(paymentRef && row.type === 'payment' && people.has(paymentRef) ? { people: people.get(paymentRef) } : {}),
    };
  });
  const sum = (field: 'count' | 'paidCents' | 'returnedCents') => days.reduce((n, row) => n + row[field], 0);
  const paidCents = sum('paidCents');
  const returnedCents = sum('returnedCents');
  return { transactions, count: sum('count'), days, totals: { paidCents, returnedCents, netCents: paidCents - returnedCents } };
}

/** The children and dates of the camp payments on this page. */
async function campsOf(db: Queryable, rows: Record<string, unknown>[], taken: Map<string, MoneyTaken>, actor: Actor): Promise<Map<string, CampPart[]>> {
  const lines = (await db.query(
    `select payment_ref::text as ref, line_no, ref_id, (amount_cents + tax_cents + fee_cents)::int as cents from manual_payments
      where payment_ref = any($1::uuid[]) and entry_type = 'payment' and source = 'camp' order by line_no`,
    [rows.flatMap(row => (row.payment_ref && row.type === 'payment' ? [String(row.payment_ref)] : []))])).rows;
  const out = new Map<string, CampPart[]>();
  for (const ref of new Set(lines.map(line => String(line.ref)))) {
    const own = lines.filter(line => line.ref === ref).map(line => ({ lineNo: Number(line.line_no), refId: line.ref_id == null ? null : String(line.ref_id), cents: Number(line.cents) }));
    const back = taken.get(ref)?.lines ?? [];
    out.set(ref, await campParts(db, { totalCents: own.reduce((sum, line) => sum + line.cents, 0), lines: own.map(line => ({ ...line, amountCents: line.cents, taxCents: 0, feeCents: 0 })) }, lineNo => ({
      paid: own.find(line => line.lineNo === lineNo)?.cents ?? 0, back: linesTotal(back.filter(line => line.lineNo === lineNo)),
    }), actor));
  }
  return out;
}

/** Who the event payments for two or more people on this page were for. */
async function peopleOf(db: Queryable, rows: Record<string, unknown>[], taken: Map<string, MoneyTaken>): Promise<Map<string, RefundPerson[]>> {
  const lines = (await db.query(
    `select payment_ref::text as ref, line_no, ref_id, (amount_cents + tax_cents + fee_cents)::int as cents from manual_payments
      where payment_ref = any($1::uuid[]) and entry_type = 'payment' and source = 'event' order by line_no`,
    [rows.flatMap(row => (row.payment_ref && row.type === 'payment' ? [String(row.payment_ref)] : []))])).rows;
  const refs = [...new Set(lines.map(line => String(line.ref)))].map(paymentRef => ({
    paymentRef, lines: lines.filter(line => line.ref === paymentRef).map((line): MoneyLine => ({ lineNo: Number(line.line_no), kind: 'event', description: null, refId: line.ref_id == null ? null : String(line.ref_id), qty: 1, amountCents: Number(line.cents), taxCents: 0, feeCents: 0 })),
  }));
  return eventRefundPeople(db, refs.filter(one => one.lines.length > 1), taken);
}

const TYPE_LABEL: Record<Transaction['type'], string> = {
  payment: 'Payment', refund: 'Refund', void: 'Void', return: 'Returned by the bank', chargeback: 'Card dispute', credit: 'Credit',
};
const HEADER = ['Date', 'School', 'Type', 'Member', 'For', 'Price', 'Sales tax', 'Card fee', 'Total', 'Paid with', 'Status', 'Invoice', 'Transaction', 'Taken by', 'Note', 'From', 'Credit'];
/** A spreadsheet file, not a page. Past this the dates have to be narrowed. */
const CSV_ROWS = 20000;

function csv(rows: Transaction[]): string {
  const money = (cents: number | null) => (cents == null ? '' : (cents / 100).toFixed(2));
  const payers = rows.some(row => row.payerName);
  return toCsv(payers ? [...HEADER, 'Payer'] : HEADER, rows.map(row => [
    row.paidOn, locationLabel(row.locationId), TYPE_LABEL[row.type], plain(row.memberName), plain(row.description || row.kind),
    money(row.priceCents), money(row.taxCents), money(row.feeCents), money(row.amountCents), plain(row.method), plain(row.status.replace('_', ' ')),
    plain(row.invoiceNumber), plain(row.transactionId), plain(row.recordedBy), plain(row.note), row.source === 'crm' ? 'CRM' : 'GymDesk', row.creditCents ? money(row.creditCents) : '', ...(payers ? [plain(row.payerName)] : []),
  ]));
}

export async function handleTransactions(input: { actor: Actor | null; search: URLSearchParams; db: Queryable; env: RefundEnv }): Promise<{
  status: number; body: unknown; text?: string; contentType?: string;
}> {
  const { actor, search, db, env } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (actor.access) assertSwitch(actor, 'billing');
  else if (platformRoleOf(actor) === 'coach') throw new CrmError(403, 'forbidden', 'An instructor login cannot open billing.');
  const asked = search.get('locationId') || '';
  if (asked && !isLocationId(asked)) throw new CrmError(400, 'bad_location', 'Unknown school.');
  if (asked && !canSeeLocation(actor, asked)) throw new CrmError(403, 'forbidden', 'That school is outside your schools.');
  const brand = search.get('brand') || '';
  if (brand && brand !== 'lvlup' && brand !== 'goninja') throw new CrmError(400, 'bad_filter', 'Unknown brand.');
  const day = (name: string) => {
    const value = search.get(name) || '';
    if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))) throw new CrmError(400, 'bad_date', 'Choose a date.');
    return value || null;
  };
  const choice = (name: string, allowed: string[]) => {
    const value = search.get(name) || '';
    if (value && !allowed.includes(value)) throw new CrmError(400, 'bad_filter', `Unknown ${name}.`);
    return value || null;
  };
  const whole = (name: string, fallback: number, max: number) => {
    const value = Number(search.get(name) ?? fallback);
    return Number.isInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
  };
  const filter: TransactionFilter = {
    locations: asked ? [asked] : LOCATION_IDS.filter(id => canSeeLocation(actor, id) && (!brand || (brand === 'goninja') === id.startsWith('goninja'))),
    from: day('from'),
    to: day('to'),
    memberId: search.get('memberId') ? assertUuid(search.get('memberId')!) : null,
    method: choice('method', ['cash', 'check', 'card', 'bank']),
    type: choice('type', ['payment', 'returned']),
    q: (search.get('q') || '').trim().slice(0, 80) || null,
    limit: Math.max(1, whole('limit', 50, 100)),
    offset: whole('offset', 0, 1_000_000),
  };
  let finance = true;
  try { assertFinance(actor); } catch { finance = false; }
  if (search.get('format') === 'csv') {
    assertFinance(actor);
    const page = await listTransactions(db, actor, env, { ...filter, limit: CSV_ROWS, offset: 0 });
    if (page.count > CSV_ROWS) throw new CrmError(400, 'too_many', `That is more than ${CSV_ROWS.toLocaleString('en-US')} payments. Choose fewer days.`);
    return {
      status: 200,
      body: { format: 'csv', filename: `transactions-${asked || brand || 'all-schools'}-${filter.from || 'start'}-to-${filter.to || chicagoToday()}.csv` },
      text: csv(page.transactions),
      contentType: 'text/csv; charset=utf-8',
    };
  }
  const page = await listTransactions(db, actor, env, filter);
  return {
    status: 200,
    body: {
      transactions: page.transactions, count: page.count, limit: filter.limit, offset: filter.offset,
      // How much a school took is for people who may see revenue.
      totals: finance ? page.totals : null,
      days: finance ? page.days : null,
      canExport: finance,
    },
  };
}
