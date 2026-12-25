/**
 * The SQL that puts a GymDesk export into the payment history. The dry run writes these same
 * statements to files for the Supabase SQL editor, and a test database runs them directly, so
 * there is one version of the matching.
 *
 * Only imported_payments, the shop order tables, the older shop rows' "replaced by" mark, and
 * the history tables from migration 185 are written. No row is deleted. A filled value is
 * never replaced with a blank one. Running anything here twice changes nothing.
 */
import { GYMDESK_PAID } from './billing-gymdesk-check.ts';
import { WAITING as WAITING_WORDS, type HistoryFile, type HistoryRow, type HistorySource } from './gymdesk-history-files.ts';
import { BY_INVOICE, byKind, MONEY_WORDS, NEAR_DAYS, NO_MEMBER, passes, PAYMENT_PASSES, type Need, type Pass } from './gymdesk-payment-pairs.ts';

/** Small enough for the Supabase SQL editor, with room to spare. */
export const MAX_FILE_BYTES = 650_000;

/** A quoted text value. Works whatever the text is, because standard_conforming_strings is set first. */
export function quote(value: string): string {
  if (value.includes('\0')) throw new Error('A value has a zero byte.');
  return `'${value.replace(/'/g, "''")}'`;
}

const START = `set local standard_conforming_strings = on;\nset local statement_timeout = '10min';\n`;

/** All of it or none of it. */
export const asTransaction = (body: string) => `begin;\n${START}${body}commit;\n`;

const COLUMNS: Array<[string, string, (row: HistoryRow) => unknown]> = [
  ['row_no', 'integer', row => row.rowNo],
  ['gymdesk_ref', 'text', row => row.ref],
  ['gymdesk_member_id', 'text', row => row.memberId],
  ['person_name', 'text', row => row.personName],
  ['paid_on', 'date', row => row.paidOn],
  ['scheduled_on', 'date', row => row.scheduledOn],
  ['invoice_ref', 'text', row => row.invoiceRef],
  ['gateway_txn_ref', 'text', row => row.txnRef],
  ['status', 'text', row => row.status],
  ['amount_cents', 'integer', row => row.amountCents],
  ['tax_cents', 'integer', row => row.taxCents],
  ['fee_cents', 'integer', row => row.feeCents],
  ['total_cents', 'integer', row => row.totalCents],
  ['refunded_cents', 'integer', row => row.refundedCents],
  ['method_label', 'text', row => row.methodLabel],
  ['billed_to', 'text', row => row.billedTo],
  ['description', 'text', row => row.description],
  ['category', 'text', row => row.category],
  ['sale', 'jsonb', row => row.sale && {
    order: row.sale.orderNumber, at: row.sale.soldAt, by: row.sale.soldBy, channel: row.sale.channel, code: row.sale.discountCode,
    discount: row.sale.discountCents, email: row.sale.email, items: row.sale.items.map(item => [item.name, item.sku, item.qty, item.amountCents]),
  }],
];

function headSql(file: HistoryFile): string {
  return `insert into gymdesk_history_loads (id, location_id, source, exported_on, first_on, complete_through, row_count, total_cents, not_loaded)
values (${quote(file.id)}, ${quote(file.locationId)}, ${quote(file.source)}, ${quote(file.exportedOn)}, ${file.firstOn ? quote(file.firstOn) : 'null'}, ${quote(file.completeThrough)}, ${file.rows.length}, ${file.totalCents}, ${quote(JSON.stringify(file.notLoaded))}::jsonb)
on conflict (id) do nothing;
`;
}

function rowsSql(file: HistoryFile, values: string[]): string {
  return `insert into gymdesk_history_rows (load_id, location_id, ${COLUMNS.map(([name]) => name).join(', ')})
select ${quote(file.id)}, ${quote(file.locationId)}, ${COLUMNS.map(([, type], at) => (type === 'jsonb' ? `nullif(r->${at}, 'null'::jsonb)` : `(r->>${at})::${type}`)).join(', ')}
  from jsonb_array_elements(${quote(`[${values.join(',\n')}]`)}::jsonb) r
on conflict (load_id, row_no) do nothing;
`;
}

/** Step 1: what the file says, in as many pieces as the size limit needs. */
export function stageSql(file: HistoryFile, maxBytes = MAX_FILE_BYTES): string[] {
  const head = headSql(file);
  const room = maxBytes - Buffer.byteLength(asTransaction(head + rowsSql(file, [])));
  const parts: string[][] = [[]];
  let used = 0;
  for (const row of file.rows) {
    const value = JSON.stringify(COLUMNS.map(([, , read]) => read(row)));
    const size = Buffer.byteLength(quote(value)) + 2;
    if (size > room) throw new Error(`Row ${row.rowNo} is too large for one file.`);
    if (used + size > room) { parts.push([]); used = 0; }
    parts.at(-1)!.push(value);
    used += size;
  }
  return parts.map(values => head + (values.length ? rowsSql(file, values) : ''));
}

const memberOf = (id: string) => `coalesce((select lm.id from members lm where lm.firebase_student_key = 'gymdesk_' || ${id}),
    (select lm.id from external_ids le join members lm on lm.id = le.entity_id where le.system = 'gymdesk' and le.entity_type = 'member' and le.value = ${id}))`;
/** "INV-9001" and "inv 9001" are one number. */
const refKey = (ref: string) => `lower(regexp_replace(coalesce(${ref}, ''), '[^a-zA-Z0-9]+', '', 'g'))`;
const nameKey = (name: string) => `lower(regexp_replace(btrim(${name}), '[[:space:]]+', ' ', 'g'))`;
const isName = (typed: string, first: string, last: string) =>
  `(${nameKey(typed)} <> '' and ${nameKey(typed)} in (${nameKey(`concat_ws(' ', ${first}, ${last})`)}, ${nameKey(`concat(${last}, ', ', ${first})`)}))`;

/** Stops a merge before anything is written: a piece was not run, or a later export is already in. */
function guardSql(file: HistoryFile): string {
  return `do $check$
declare l gymdesk_history_loads; n integer; cents bigint;
begin
  select * into l from gymdesk_history_loads where id = ${quote(file.id)} for update;
  if l.id is null then raise exception 'Run the earlier files for this export first. Nothing was changed.'; end if;
  select count(*), coalesce(sum(total_cents), 0) into n, cents from gymdesk_history_rows where load_id = l.id;
  if n <> l.row_count or cents <> l.total_cents then
    raise exception 'Only % of % rows are here. Run every earlier file for this export first. Nothing was changed.', n, l.row_count;
  end if;
  -- One file with every sale covers what the Direct and Online ones do.
  if exists (select 1 from gymdesk_history_loads o where o.location_id = l.location_id and o.merged_at is not null and o.exported_on > l.exported_on
      and (o.source = l.source or (o.source = 'sales' and l.source like 'sales%') or (l.source = 'sales' and o.source like 'sales%'))) then
    raise exception 'A later export for this school is already loaded, so this older one was not used. Nothing was changed.';
  end if;
end $check$;
`;
}

/** Not paid yet, so not history yet. */
const WAITING = `(${WAITING_WORDS.map(quote).join(', ')})`;
const MONEY = `(${MONEY_WORDS.map(quote).join(', ')})`;

const NEEDS: Record<Need, string> = {
  ord: `x.ord <> ''`, noOrd: `x.ord = ''`, txn: `x.txn <> ''`, noTxn: `x.txn = ''`, inv: `x.inv <> ''`, noInv: `x.inv = ''`, who: `x.who <> ''`, money: 'x.money', waiting: 'x.waiting',
};

/** Both sides of a match, in the same columns. `at` and `id` put rows that are alike in order. */
type Sides = { target: 'payment_id' | 'order_id'; file: string; stored: string; fits: string };

function matchSql(loadId: string, sides: Sides, pass: Pass): string {
  const keys = pass.on.map(key => `x.${key}`).join(', ');
  const side = (rows: string, needs: Need[] = []) => `(select x.*, row_number() over (partition by ${keys} order by x.at, x.id) as n${pass.sure
    ? `, min(x.alike) over (partition by ${keys}) = max(x.alike) over (partition by ${keys}) as sure` : ''}
          from (${rows}) x where ${needs.map(need => NEEDS[need]).join(' and ') || 'true'})`;
  return `update gymdesk_history_rows r set ${sides.target} = c.id
  from ${side(sides.file, pass.incoming)} f
  join ${side(sides.stored, pass.stored)} c
    on ${pass.on.map(key => `f.${key} = c.${key}`).join(' and ')} and f.n = c.n${pass.sure ? ' and f.sure and c.sure' : ''} and ${sides.fits}
 where r.load_id = ${loadId} and r.row_no = f.id;
`;
}

const kindOf = (status: string) => `lower(${status}) as status, lower(${status}) in ${MONEY} as money, lower(${status}) in ${WAITING} as waiting`;
const alikeOf = (who: string, status: string, txn: string, amount: string) => `concat_ws('|', ${who}, lower(${status}), ${txn}, ${amount}) as alike`;

/** pairPayments in gymdesk-payment-pairs.ts does the same with the same passes. */
function paymentSides(load: string, school: string): Sides {
  const who = `coalesce(nullif(v.gymdesk_member_id, ${quote(NO_MEMBER)}), '')`;
  const columns = `${refKey('v.gateway_txn_ref')} as txn, ${refKey('v.invoice_ref')} as inv, ${who} as who, ${kindOf('v.status')}, v.amount_cents as amount, coalesce(v.total_cents::text, '') as total,
      coalesce(v.scheduled_on, v.paid_on) as due, v.paid_on as paid, ${nameKey(`coalesce(v.description, '')`)} as note, ${alikeOf(who, 'v.status', refKey('v.gateway_txn_ref'), 'v.amount_cents')}`;
  return {
    target: 'payment_id',
    file: `select v.row_no as id, 0 as at, ${columns} from gymdesk_history_rows v where v.load_id = ${load} and v.payment_id is null`,
    stored: `select v.id, v.imported_at as at, ${columns} from imported_payments v where v.location_id = ${school}
           and not exists (select 1 from gymdesk_history_rows u where u.load_id = ${load} and u.payment_id = v.id)`,
    fits: `(f.who = '' or c.who = '' or f.who = c.who)
      and case when f.txn <> '' and c.txn <> '' then f.txn = c.txn else not (c.money and not f.money and f.txn <> c.txn) and not (c.money and f.money and abs(f.paid - c.paid) > ${NEAR_DAYS}) end`,
  };
}

type OrderField = 'ord' | 'txn' | 'inv' | 'who' | 'person' | 'status' | 'day' | 'clock' | 'total' | 'items' | 'channel';

const TXN = [{ stored: ['txn'] as Need[] }];
/**
 * The same for shop orders. GymDesk's export has no order number, so an order is known by its
 * invoice, its transaction, and who bought it, and never by where it was in the file.
 */
const ORDER_PASSES: Pass<OrderField>[] = [
  ...passes<OrderField>(['ord', 'txn', 'inv', 'person', 'status', 'day', 'clock', 'total', 'items', 'channel'], [{}]),
  // An order number is one order, even when GymDesk now says somebody else bought it.
  ...passes<OrderField>(['ord', 'txn', 'inv', 'status', 'total'], [{ stored: ['ord'] }]),
  ...passes<OrderField>(['ord', 'person', 'status'], [{ stored: ['ord'] }]),
  ...passes<OrderField>(['ord'], byKind([{ stored: ['ord'] }]), true),
  // The same charge, invoice, and person.
  ...passes<OrderField>(['txn', 'inv', 'person', 'status', 'total', 'items'], TXN),
  ...passes<OrderField>(['txn', 'inv', 'person', 'status', 'total'], TXN),
  ...passes<OrderField>(['txn', 'inv', 'person', 'total'], byKind(TXN), true),
  ...passes<OrderField>(['txn', 'inv', 'person'], byKind([{ stored: ['txn', 'inv'] }]), true),
  ...passes<OrderField>(['txn', 'person', 'items'], byKind(TXN), true),
  ...passes<OrderField>(['txn', 'person', 'total'], byKind([{ stored: ['txn', 'noInv'] }, { stored: ['txn'], incoming: ['noInv'] }]), true),
  // The same invoice and person, where one side has no transaction number yet.
  ...passes<OrderField>(['inv', 'person', 'day', 'total', 'status', 'items'], BY_INVOICE),
  ...passes<OrderField>(['inv', 'person', 'day', 'total', 'status'], BY_INVOICE),
  ...passes<OrderField>(['inv', 'person', 'total'], byKind(BY_INVOICE), true),
  ...passes<OrderField>(['inv', 'person', 'day'], byKind(BY_INVOICE), true),
  // A name was spelled another way, or one side has no member number.
  ...passes<OrderField>(['txn', 'inv', 'total'], byKind([{ stored: ['txn', 'inv'] }]), true),
  ...passes<OrderField>(['txn', 'total', 'items'], byKind(TXN), true),
  ...passes<OrderField>(['inv', 'day', 'total', 'items'], byKind(BY_INVOICE), true),
  ...passes<OrderField>(['inv', 'day', 'total'], byKind(BY_INVOICE), true),
  // Stored with no number at all.
  ...passes<OrderField>(['person', 'day', 'total', 'items', 'status', 'channel'], [{ stored: ['noOrd', 'noInv', 'noTxn'], incoming: ['noOrd', 'noInv', 'noTxn'] }]),
  ...passes<OrderField>(['person', 'day', 'total', 'items'], byKind([{ stored: ['noOrd', 'noInv', 'noTxn'] }]), true),
];

function orderSides(load: string, school: string): Sides {
  const columns = (day: string, name: string) => `${refKey('v.gateway_txn_ref')} as txn, ${refKey('v.invoice_ref')} as inv, v.gymdesk_member_id as who,
      case when v.gymdesk_member_id <> '' then v.gymdesk_member_id else 'name ' || ${nameKey(name)} end as person, ${kindOf('v.status')}, ${day} as day, v.total_cents as total,
      ${alikeOf('v.gymdesk_member_id', 'v.status', refKey('v.gateway_txn_ref'), 'v.total_cents')}`;
  const list = (name: string, qty: string) => `coalesce(string_agg(${itemKey(name)} || '*' || ${qty}, ',' order by ${itemKey(name)} collate "C", ${qty}), '')`;
  return {
    target: 'order_id',
    file: `select v.row_no as id, 0 as at, ${refKey(`v.sale->>'order'`)} as ord, ${columns('v.paid_on', 'v.person_name')}, coalesce(v.sale->>'at', '') as clock, lower(coalesce(v.sale->>'channel', '')) as channel,
             (select ${list('i->>0', '(i->>2)')} from jsonb_array_elements(v.sale->'items') i) as items
        from gymdesk_history_rows v where v.load_id = ${load} and v.order_id is null`,
    stored: `select v.id, v.imported_at as at, ${refKey('v.order_number')} as ord, ${columns('v.sold_on', 'v.customer_name')}, coalesce(to_char(v.sold_at at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI'), '') as clock, lower(v.channel) as channel,
             (select ${list('i.item_name', 'i.qty::text')} from imported_shop_order_lines i where i.order_id = v.id) as items
        from imported_shop_orders v where v.location_id = ${school}
           and not exists (select 1 from gymdesk_history_rows u where u.load_id = ${load} and u.order_id = v.id)`,
    // With no invoice or transaction in common, a Direct sale and an Online sale are two sales.
    fits: `case when f.ord <> '' and c.ord <> '' then f.ord = c.ord else (f.who = '' or c.who = '' or f.who = c.who) and (f.inv = '' or c.inv = '' or f.inv = c.inv)
      and (f.txn = '' or c.txn = '' or f.txn = c.txn) and not (c.money and not f.money and f.txn <> c.txn)
      and ((f.txn <> '' and f.txn = c.txn) or not (c.money and f.money and abs(f.day - c.day) > ${NEAR_DAYS}))
      and ((f.txn <> '' and f.txn = c.txn) or (f.inv <> '' and f.inv = c.inv) or f.channel = '' or c.channel = '' or f.channel = c.channel) end`,
  };
}

/** SQL: this export has not been put in yet. Afterwards only the attaching is done again, so an old file cannot undo a later change. */
const firstTime = (loadId: string) => `(select nl.merged_at is null from gymdesk_history_loads nl where nl.id = ${loadId})`;

function paymentsSql(file: HistoryFile): string {
  const load = quote(file.id), school = quote(file.locationId);
  const filled = (column: string) => `coalesce(nullif(r.${column}, ''), p.${column})`;
  const known = (column: string) => `coalesce(r.${column}, p.${column})`;
  /** When what is here is newer than the file, the file only fills in blanks. */
  const newest = (column: string, value: string, blank: string): [string, string] => [column, `case when r.keep then ${blank} else ${value} end`];
  const sure = (column: string) => newest(column, `r.${column}`, `p.${column}`);
  const count = (column: string) => newest(column, known(column), `coalesce(p.${column}, r.${column})`);
  const word = (column: string) => newest(column, filled(column), `coalesce(nullif(p.${column}, ''), r.${column})`);
  const next: Array<[string, string]> = [
    sure('paid_on'), count('scheduled_on'), sure('status'), sure('amount_cents'), count('total_cents'), count('tax_cents'), count('fee_cents'), count('refunded_cents'),
    word('gateway_txn_ref'), word('invoice_ref'), word('method_label'), word('billed_to'), word('description'),
    ['gymdesk_member_id', `case when p.gymdesk_member_id in ('', ${quote(NO_MEMBER)}) then r.gymdesk_member_id else p.gymdesk_member_id end`],
  ];
  return `update gymdesk_history_rows set gymdesk_member_id = ${quote(NO_MEMBER)} where load_id = ${load} and gymdesk_member_id = '';
-- So the matching below knows how many rows it is working with.
analyze gymdesk_history_rows;
analyze imported_payments;
${PAYMENT_PASSES.map(pass => matchSql(load, paymentSides(load, school), pass)).join('')}-- Payments the CRM never had.
with added as (
  insert into imported_payments (location_id, gymdesk_member_id, gymdesk_ref, paid_on, scheduled_on, amount_cents, status, kind, payment_class, method_label,
      invoice_ref, tax_cents, fee_cents, total_cents, refunded_cents, gateway_txn_ref, description, billed_to)
  select r.location_id, r.gymdesk_member_id, r.gymdesk_ref, r.paid_on, r.scheduled_on, r.amount_cents, r.status, lower(coalesce(nullif(r.category, ''), 'other')), nullif(r.category, ''), r.method_label,
      nullif(r.invoice_ref, ''), r.tax_cents, r.fee_cents, r.total_cents, r.refunded_cents, nullif(r.gateway_txn_ref, ''), nullif(r.description, ''), nullif(r.billed_to, '')
    from gymdesk_history_rows r where r.load_id = ${load} and r.payment_id is null
  returning id, gymdesk_ref)
update gymdesk_history_rows r set payment_id = a.id from added a where r.load_id = ${load} and r.gymdesk_ref = a.gymdesk_ref;
-- Fill in what was missing on the ones it had. A school refresh can have read a later export
-- than this file, and then only blanks are filled. A row a history file wrote has the time that
-- file was finished, so it is as new as that file. Any other is as new as the day it was written.
update imported_payments p set ${next.map(([column, value]) => `${column} = ${value}`).join(', ')}, imported_at = now()
  from (select v.*, coalesce(h.day, (q.imported_at at time zone 'America/Chicago')::date) > ${quote(file.exportedOn)}::date
          -- Both on one day: which came first is not known, and a refund is not taken back.
          or (h.day is null and (q.imported_at at time zone 'America/Chicago')::date = ${quote(file.exportedOn)}::date
            and (coalesce(q.refunded_cents, 0) > coalesce(v.refunded_cents, 0) or (lower(q.status) = 'refunded' and lower(v.status) <> 'refunded'))) as keep
          from gymdesk_history_rows v join imported_payments q on q.id = v.payment_id
          left join (select l.merged_at, max(l.exported_on) as day from gymdesk_history_loads l where l.merged_at is not null group by 1) h on h.merged_at = q.imported_at
         where v.load_id = ${load}) r
 where r.payment_id = p.id and ${firstTime(load)}
   and (${next.map(([column]) => `p.${column}`).join(', ')}) is distinct from (${next.map(([, value]) => value).join(', ')});
-- Attach every payment to its student, by GymDesk's member number only.
update imported_payments p set member_id = m.id
  from (select distinct i.gymdesk_member_id as number, ${memberOf('i.gymdesk_member_id')} as id from imported_payments i where i.location_id = ${school} and i.member_id is null) m
 where p.location_id = ${school} and p.member_id is null and p.gymdesk_member_id = m.number and m.id is not null;
`;
}

/** The GymDesk item name without its count, letters and digits only. */
const itemKey = (name: string) => `regexp_replace(regexp_replace(lower(${name}), '^[[:space:]]*[0-9]+[[:space:]]*[x×][[:space:]]+', ''), '[^a-z0-9]+', '', 'g')`;

/**
 * Attach orders to a student or a family. GymDesk's member number first, then the payment
 * with the same transaction number, then an email only one family has, then an older shop row
 * from the same day with the same item where the names also agree. A name alone never does it.
 */
function linkOrdersSql(school: string): string {
  const open = `o.location_id = ${school} and o.member_id is null and o.family_id is null`;
  return `update imported_shop_orders o set member_id = ${memberOf('o.gymdesk_member_id')}
 where o.location_id = ${school} and o.member_id is null and o.gymdesk_member_id <> '' and ${memberOf('o.gymdesk_member_id')} is not null;
update imported_shop_orders o set member_id = p.member_id
  from (select op.gateway_txn_ref, min(op.member_id::text)::uuid as member_id from imported_payments op
         where op.location_id = ${school} and op.gateway_txn_ref <> '' group by 1 having count(distinct op.member_id) = 1 and count(*) = count(op.member_id)) p
 where ${open} and o.gymdesk_member_id = '' and o.gateway_txn_ref <> '' and p.gateway_txn_ref = o.gateway_txn_ref;
update imported_shop_orders o set family_id = e.family_id
  from (select x.email, min(x.family_id::text)::uuid as family_id from (
          select lower(btrim(v.email)) as email, gf.family_id from guardians g join guardian_families gf on gf.guardian_id = g.id
            cross join lateral (values (g.email), (g.secondary_email), (g.email_2)) v(email)) x
         where x.email <> '' group by 1 having count(distinct x.family_id) = 1) e
 where ${open} and o.customer_email <> '' and e.email = o.customer_email;
with evidence as (
  select o.id, m.family_id, case when ${isName('o.customer_name', 'm.first_name', 'm.last_name')} then m.id end as member_id
    from imported_shop_orders o
    join imported_shop_order_lines l on l.order_id = o.id
    join imported_pro_shop_sales s on s.location_id = o.location_id and s.sold_on = o.sold_on and ${itemKey('s.item_name')} = ${itemKey('l.item_name')}
    join members m on m.id = s.member_id
   where ${open} and o.gymdesk_member_id = ''
     and (${isName('o.customer_name', 'm.first_name', 'm.last_name')} or exists (
       select 1 from guardian_families gf join guardians g on g.id = gf.guardian_id where gf.family_id = m.family_id and ${isName('o.customer_name', 'g.first_name', 'g.last_name')}))),
one as (
  select id, min(family_id::text)::uuid as family_id, case when count(distinct member_id) = 1 then min(member_id::text)::uuid end as member_id
    from evidence group by id having count(distinct family_id) = 1)
update imported_shop_orders o set family_id = one.family_id, member_id = one.member_id from one where one.id = o.id;
update imported_shop_orders o set family_id = m.family_id from members m where o.location_id = ${school} and o.family_id is null and m.id = o.member_id;
`;
}

/**
 * Mark the older shop rows a full order now stands for. An older row joined everything one
 * person bought of one item on one day, so several orders can stand for one row. The item has
 * to be the same: the same amount is not enough. A row that says who bought it is only
 * replaced by an order known to be theirs. Every other row stays counted, and the report lists it.
 */
export function replaceShopRowsSql(school: string): string {
  return `update imported_pro_shop_sales s set replaced_by_order_id = x.order_id
  from (
    select distinct on (s.id) s.id, o.id as order_id
      from imported_pro_shop_sales s
      join imported_shop_orders o on o.location_id = s.location_id and o.sold_on = s.sold_on
      left join members sm on sm.id = s.member_id
      cross join lateral (
        select (coalesce(s.gymdesk_member_id, '') <> '' and o.gymdesk_member_id = s.gymdesk_member_id) or (s.member_id is not null and o.member_id = s.member_id)
                 or (o.member_id is null and o.family_id is not null and o.family_id = sm.family_id) as same_person,
               coalesce(s.gymdesk_member_id, '') = '' and s.member_id is null as nobody_named,
               exists (select 1 from imported_shop_order_lines l where l.order_id = o.id
                        and (${itemKey('l.item_name')} = ${itemKey('s.item_name')}
                          or (char_length(${itemKey('l.item_name')}) >= 4 and strpos(${itemKey('s.item_name')}, ${itemKey('l.item_name')}) > 0))) as same_item,
               s.amount_cents in (o.total_cents, o.amount_cents, o.total_cents - coalesce(o.fee_cents, 0), o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) as same_money) t
     where s.location_id = ${school} and s.replaced_by_order_id is null and t.same_item and (t.same_person or t.nobody_named)
     order by s.id, t.same_person desc, t.same_money desc, o.id) x
 where x.id = s.id;
`;
}

function ordersSql(file: HistoryFile): string {
  const load = quote(file.id), school = quote(file.locationId);
  const words = ['order_number', 'invoice_ref', 'gateway_txn_ref', 'gymdesk_member_id', 'customer_name', 'customer_email', 'billed_to', 'sold_by', 'channel', 'method_label', 'discount_code'];
  const maybe = ['sold_at', 'discount_cents', 'tax_cents', 'fee_cents', 'refunded_cents'];
  const sure = ['sold_on', 'amount_cents', 'total_cents', 'status'];
  const next: Array<[string, string]> = [
    ...words.map((column): [string, string] => [column, `coalesce(nullif(r.${column}, ''), o.${column})`]),
    ...maybe.map((column): [string, string] => [column, `coalesce(r.${column}, o.${column})`]),
    ...sure.map((column): [string, string] => [column, `r.${column}`]),
  ];
  /** The rows of the file, under the names the order table has for them. */
  const orders = `select r.row_no, r.order_id, r.location_id, r.gymdesk_ref, r.paid_on as sold_on, (r.sale->>'at')::timestamp at time zone 'America/Chicago' as sold_at, r.sale->>'order' as order_number,
      r.invoice_ref, r.gateway_txn_ref, r.gymdesk_member_id, r.person_name as customer_name, r.sale->>'email' as customer_email, r.billed_to, r.sale->>'by' as sold_by, r.sale->>'channel' as channel, r.method_label,
      r.sale->>'code' as discount_code, (r.sale->>'discount')::integer as discount_cents, r.amount_cents, r.tax_cents, r.fee_cents, r.total_cents, r.refunded_cents, r.status
    from gymdesk_history_rows r where r.load_id = ${load}`;
  const columns = ['location_id', 'gymdesk_ref', ...next.map(([column]) => column)].join(', ');
  // The order is somebody else's now, or it is known whose it is.
  const moved = `r.gymdesk_member_id <> '' and r.gymdesk_member_id <> o.gymdesk_member_id`;
  return `-- So the matching below knows how many rows it is working with.
analyze gymdesk_history_rows;
analyze imported_shop_orders;
${ORDER_PASSES.map(pass => matchSql(load, orderSides(load, school), pass)).join('')}-- Older shop rows an order stood for while it was somebody else's are looked at again below.
update imported_pro_shop_sales s set replaced_by_order_id = null
  from gymdesk_history_rows r join imported_shop_orders o on o.id = r.order_id
 where r.load_id = ${load} and s.replaced_by_order_id = o.id and ${moved} and ${firstTime(load)};
update imported_shop_orders o set ${next.map(([column, value]) => `${column} = ${value}`).join(', ')},
    member_id = case when ${moved} then null else o.member_id end, family_id = case when ${moved} then null else o.family_id end, imported_at = now()
  from (${orders}) r
 where r.order_id = o.id and ${firstTime(load)} and (${next.map(([column]) => `o.${column}`).join(', ')}) is distinct from (${next.map(([, value]) => value).join(', ')});
-- Orders the CRM never had.
with added as (
  insert into imported_shop_orders (${columns})
  select ${columns} from (${orders}) r where r.order_id is null
  returning id, gymdesk_ref)
update gymdesk_history_rows r set order_id = a.id from added a where r.load_id = ${load} and r.gymdesk_ref = a.gymdesk_ref;
insert into imported_shop_order_lines as l (order_id, line_no, item_name, sku, qty, amount_cents)
select r.order_id, i.at::integer, i.item->>0, i.item->>1, (i.item->>2)::integer, (i.item->>3)::integer
  from gymdesk_history_rows r cross join lateral jsonb_array_elements(r.sale->'items') with ordinality i(item, at) where r.load_id = ${load}
on conflict (order_id, line_no) do update set item_name = excluded.item_name, sku = coalesce(nullif(excluded.sku, ''), l.sku), qty = excluded.qty, amount_cents = coalesce(excluded.amount_cents, l.amount_cents)
  where ${firstTime(load)} and (l.item_name, l.sku, l.qty, l.amount_cents) is distinct from (excluded.item_name, coalesce(nullif(excluded.sku, ''), l.sku), excluded.qty, coalesce(excluded.amount_cents, l.amount_cents));
${linkOrdersSql(school)}${replaceShopRowsSql(school)}`;
}

/** Step 2: match, add, fill in, and attach. */
export function mergeSql(file: HistoryFile): string {
  return `${guardSql(file)}${file.source === 'payments' ? paymentsSql(file) : ordersSql(file)}update gymdesk_history_loads set merged_at = now() where id = ${quote(file.id)} and merged_at is null;
`;
}

/** The newest loaded export of each kind for each school. $1 or the text given: the schools. */
export const latestLoads = (schools: string) => `select distinct on (l.location_id, l.source) l.* from gymdesk_history_loads l
  where l.merged_at is not null and l.location_id = any(${schools}) order by l.location_id, l.source, l.exported_on desc, l.merged_at desc, l.id`;

const bucket = (status: string) => `case when lower(${status}) in ${GYMDESK_PAID} then 'paid' when lower(${status}) = 'refunded' then 'refunded'
  when lower(${status}) in ${WAITING} then 'pending' else 'other' end`;
const isShop = (source: string) => `case when ${source} = 'payments' then 'payments' else 'shop' end`;

const numberOf = (column: string) => `coalesce(nullif(${column}, ${quote(NO_MEMBER)}), '')`;

/** One GymDesk row can be a payment in the CRM or a shop order. Only days the export covers are compared. */
const both = (schools: string) => `
  loads as (${latestLoads(schools)}),
  -- An order in both the Direct and the Online list is one order. No number means GymDesk does not say who.
  file as (
    select distinct on (coalesce(r.payment_id, r.order_id)::text, case when coalesce(r.payment_id, r.order_id) is null then r.load_id || r.row_no end) ${isShop('l.source')} as list, r.location_id, r.paid_on, r.status, r.total_cents, coalesce(r.refunded_cents, 0) as refunded_cents, r.person_name, r.invoice_ref, r.gateway_txn_ref, ${numberOf('r.gymdesk_member_id')} as number,
           coalesce(r.payment_id, r.order_id) as id
      from gymdesk_history_rows r join loads l on l.id = r.load_id where r.paid_on <= l.exported_on),
  spans as (select ${isShop('source')} as list, location_id, min(first_on) as first_on, max(exported_on) as exported_on from loads group by 1, 2),
  crm as (
    select s.list, p.location_id, p.paid_on, p.status, coalesce(p.total_cents, p.amount_cents + coalesce(p.tax_cents, 0) + coalesce(p.fee_cents, 0)) as total_cents, coalesce(p.refunded_cents, 0) as refunded_cents,
           coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), p.billed_to, '') as person_name, coalesce(p.invoice_ref, '') as invoice_ref, coalesce(p.gateway_txn_ref, '') as gateway_txn_ref, ${numberOf('p.gymdesk_member_id')} as number, p.id
      from imported_payments p join spans s on s.list = 'payments' and s.location_id = p.location_id and p.paid_on between s.first_on and s.exported_on
      left join members m on m.id = p.member_id
    union all
    select s.list, o.location_id, o.sold_on, o.status, o.total_cents, coalesce(o.refunded_cents, 0), o.customer_name, coalesce(nullif(o.invoice_ref, ''), o.order_number), o.gateway_txn_ref, o.gymdesk_member_id, o.id
      from imported_shop_orders o join spans s on s.list = 'shop' and s.location_id = o.location_id and o.sold_on between s.first_on and s.exported_on)`;

/** SQL: one row per school, list, month, and kind, with GymDesk's count and dollars beside the CRM's. */
export const monthsSql = (schools: string) => `with ${both(schools)},
  counted as (
    select 'file' as side, list, location_id, to_char(paid_on, 'YYYY-MM') as month, ${bucket('status')} as kind, total_cents, refunded_cents from file
    union all select 'crm', list, location_id, to_char(paid_on, 'YYYY-MM'), ${bucket('status')}, total_cents, refunded_cents from crm)
  select location_id, list, month, kind,
         count(*) filter (where side = 'file')::int as file_count, coalesce(sum(total_cents) filter (where side = 'file'), 0)::bigint as file_cents,
         coalesce(sum(refunded_cents) filter (where side = 'file'), 0)::bigint as file_refunded_cents,
         count(*) filter (where side = 'crm')::int as crm_count, coalesce(sum(total_cents) filter (where side = 'crm'), 0)::bigint as crm_cents,
         coalesce(sum(refunded_cents) filter (where side = 'crm'), 0)::bigint as crm_refunded_cents
    from counted group by 1, 2, 3, 4`;

/** SQL: rows on one side only, and rows on both sides that do not say the same. */
export const differencesSql = (schools: string) => `with ${both(schools)}
  select 'gymdesk_only' as problem, f.list, f.location_id, f.paid_on, f.person_name, f.invoice_ref, f.gateway_txn_ref, f.status, f.total_cents, null::text as crm_status, null::integer as crm_total_cents
    from file f where f.id is null or not exists (select 1 from imported_payments p where p.id = f.id union all select 1 from imported_shop_orders o where o.id = f.id)
  union all
  -- The file has the same bill under another member number, so both are here and one may be wrong.
  select case when g.id is null then 'crm_only' else 'other_person' end, c.list, c.location_id, c.paid_on, concat_ws(' / ', nullif(c.person_name, ''), nullif(g.person_name, '')), c.invoice_ref, c.gateway_txn_ref, c.status, c.total_cents, c.status, c.total_cents
    from crm c left join lateral (select f.id, f.person_name from file f where f.list = c.list and f.location_id = c.location_id and f.invoice_ref <> '' and f.invoice_ref = c.invoice_ref
      and f.paid_on = c.paid_on and f.total_cents = c.total_cents and f.number <> c.number and f.number <> '' and c.number <> '' order by f.id limit 1) g on true
   where not exists (select 1 from gymdesk_history_rows r join loads l on l.id = r.load_id where r.payment_id = c.id or r.order_id = c.id)
  union all
  select 'different', f.list, f.location_id, f.paid_on, f.person_name, f.invoice_ref, f.gateway_txn_ref, f.status, f.total_cents, c.status, c.total_cents
    from file f join crm c on c.id = f.id and c.list = f.list
   where lower(c.status) <> lower(f.status) or c.total_cents is distinct from f.total_cents or c.refunded_cents <> f.refunded_cents
      or (c.number <> '' and f.number <> '' and c.number <> f.number)
  union all
  select 'old_shop_row', 'shop', s.location_id, s.sold_on, coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), ''), s.item_name, '', s.status, coalesce(s.total_cents, s.amount_cents), null, null
    from imported_pro_shop_sales s join spans sp on sp.list = 'shop' and sp.location_id = s.location_id and s.sold_on between sp.first_on and sp.exported_on
    left join members m on m.id = s.member_id where s.replaced_by_order_id is null`;

/**
 * SQL: one row per school and list whose newest files start after money the CRM already has.
 * A file downloaded with a date filter looks whole, and this is how it shows that it is not.
 */
export const notCoveredSql = (schools: string) => `with loads as (${latestLoads(schools)}),
  spans as (select ${isShop('source')} as list, location_id, min(first_on) as first_on from loads group by 1, 2),
  held as (
    select 'payments' as list, p.location_id, p.paid_on as day, p.status from imported_payments p
    union all select 'shop', o.location_id, o.sold_on, o.status from imported_shop_orders o
    union all select 'shop', s.location_id, s.sold_on, s.status from imported_pro_shop_sales s where s.replaced_by_order_id is null)
  select s.location_id, s.list, s.first_on, min(h.day) as earliest_on, count(*)::int as earlier
    from spans s join held h on h.list = s.list and h.location_id = s.location_id and (s.first_on is null or h.day < s.first_on)
   where lower(coalesce(h.status, '')) in ${MONEY} group by 1, 2, 3`;

/** SQL: payments and orders with nobody attached that GymDesk does not say belong to a former member, a lead, or a visitor. */
export const unattachedSql = (schools: string) => `
  select q.list, q.location_id, q.paid_on, q.person_name, q.ref, q.gateway_txn_ref, q.total_cents, q.status from (
    select 'payments' as list, p.location_id, p.paid_on, coalesce((select max(r.person_name) from gymdesk_history_rows r where r.payment_id = p.id), p.billed_to, '') as person_name, coalesce(p.invoice_ref, '') as ref, coalesce(p.gateway_txn_ref, '') as gateway_txn_ref,
           coalesce(p.total_cents, p.amount_cents) as total_cents, p.status, case when p.gymdesk_member_id = '${NO_MEMBER}' then '' else p.gymdesk_member_id end as number, p.person_kind
      from imported_payments p where p.member_id is null
    union all
    select 'shop', o.location_id, o.sold_on, o.customer_name, coalesce(nullif(o.invoice_ref, ''), o.order_number), o.gateway_txn_ref, o.total_cents, o.status, o.gymdesk_member_id, null
      from imported_shop_orders o where o.member_id is null and o.family_id is null) q
   where q.location_id = any(${schools}) and coalesce(q.person_kind, '') not in ('lead', 'visitor')
     and not (q.number <> '' and (exists (select 1 from imported_former_members f where f.gymdesk_member_id = q.number) or exists (select 1 from imported_leads f where f.gymdesk_lead_id = q.number)
       or exists (select 1 from imported_visitors f where f.gymdesk_member_id = q.number)))`;

/** SQL: students who train here now and have no payment of any kind under their own name. */
export const noPaymentSql = (schools: string) => `
  select m.id::text as member_id, m.location_id, btrim(concat_ws(' ', m.first_name, m.last_name)) as name, m.status::text as status,
         exists (select 1 from members k where k.family_id = m.family_id and k.id <> m.id and (exists (select 1 from imported_payments p where p.member_id = k.id) or exists (select 1 from manual_payments p where p.member_id = k.id)))
           or exists (select 1 from imported_shop_orders o where o.family_id = m.family_id) or exists (select 1 from manual_payments p where p.family_id = m.family_id) as family_paid
    from members m
   where m.location_id = any(${schools}) and m.status in ('active', 'hold')
     and not exists (select 1 from imported_payments p where p.member_id = m.id)
     and not exists (select 1 from manual_payments p where p.member_id = m.id)
     and not exists (select 1 from imported_shop_orders o where o.member_id = m.id)`;

/** The check to run by hand after loading. One read-only query, because the SQL editor shows only the last answer. */
export function checkSql(schools: string[]): string {
  const list = `array[${schools.map(quote).join(', ')}]::text[]`;
  const usd = (cents: string) => `to_char((${cents}) / 100.0, 'FM999,999,990.00')`;
  return `-- Read-only. Changes nothing. Rows under 1 say what is loaded. "1 not covered" means the file does not go back
-- far enough: download it again with every date. Under 2, "same" should be yes on every line.
-- Rows under 3 to 5 are for a person to look at. At most 300 of each are shown.
select * from (
  select '1 loaded' as part, location_id as school, source as list, exported_on::text as day, 'from ' || coalesce(first_on::text, 'no day') || ' through ' || complete_through as what, '' as who, row_count::text as gymdesk,
         (select count(*) from gymdesk_history_rows r where r.load_id = l.id and (r.payment_id is not null or r.order_id is not null))::text as crm,
         case when merged_at is null then 'NOT FINISHED' when jsonb_array_length(not_loaded) > 0 then jsonb_array_length(not_loaded) || ' rows could not be read' else 'yes' end as same
    from gymdesk_history_loads l where location_id = any(${list})
  union all
  select '1 not covered', location_id, list, coalesce(first_on::text, ''), 'the CRM has money from ' || earliest_on || ' on, before the first day in the file', '', '', earlier::text, 'NO' from (${notCoveredSql(list)}) e
  union all
  select '2 months', location_id, list, month, kind, '', file_count || ' / ' || ${usd('file_cents')} || ' / back ' || ${usd('file_refunded_cents')}, crm_count || ' / ' || ${usd('crm_cents')} || ' / back ' || ${usd('crm_refunded_cents')},
         case when (file_count, file_cents, file_refunded_cents) = (crm_count, crm_cents, crm_refunded_cents) then 'yes' else 'NO' end from (${monthsSql(list)}) m
  union all
  (select '3 ' || problem, location_id, list, paid_on::text, concat_ws(' · ', nullif(invoice_ref, ''), nullif(gateway_txn_ref, '')), person_name,
          case when problem in ('crm_only', 'old_shop_row') then '' else status || ' ' || ${usd('total_cents')} end, case when problem = 'old_shop_row' then status || ' ' || ${usd('total_cents')} when crm_status is null then '' else crm_status || ' ' || ${usd('crm_total_cents')} end, 'NO'
     from (${differencesSql(list)}) d order by paid_on desc limit 300)
  union all
  (select '4 nobody attached', location_id, list, paid_on::text, concat_ws(' · ', nullif(ref, ''), nullif(gateway_txn_ref, '')), person_name, '', status || ' ' || ${usd('total_cents')}, '' from (${unattachedSql(list)}) u order by paid_on desc limit 300)
  union all
  (select '5 no payment at all', location_id, '', '', case when family_paid then 'someone else in the family has paid' else '' end, name, '', status, '' from (${noPaymentSql(list)}) n order by location_id, name limit 300)
) answer order by part, school, list, day, what;
`;
}

export type HistorySqlFile = { name: string; body: string; readOnly?: boolean };

const ORDER: HistorySource[] = ['payments', 'sales', 'sales_direct', 'sales_online'];

/** Every file to run, in order. Payments go before shop orders, which look at them to find the family. */
export function historySqlFiles(files: HistoryFile[], maxBytes = MAX_FILE_BYTES): HistorySqlFile[] {
  const schools = [...new Set(files.map(file => file.locationId))];
  const out: HistorySqlFile[] = [];
  const number = () => String(out.length + 1).padStart(2, '0');
  for (const file of schools.flatMap(school => files.filter(file => file.locationId === school).sort((a, b) => ORDER.indexOf(a.source) - ORDER.indexOf(b.source)))) {
    const parts = stageSql(file, maxBytes);
    parts.forEach((body, index) => out.push({ name: `${number()}-${file.locationId}-${file.source}-rows-${index + 1}-of-${parts.length}.sql`, body: asTransaction(body) }));
    out.push({ name: `${number()}-${file.locationId}-${file.source}-finish.sql`, body: asTransaction(mergeSql(file)) });
  }
  out.push({ name: `${number()}-check.sql`, body: checkSql(schools), readOnly: true });
  return out;
}
