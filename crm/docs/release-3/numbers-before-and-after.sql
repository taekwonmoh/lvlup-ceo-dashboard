-- READ ONLY. Totals by school, no names: what the old pages show and what the new ones will show.
-- Run it before the release and keep the answer. docs/crm/RELEASE-3.md says which numbers move and why.
begin transaction read only;
-- Totals by school only: no names. Month so far, up to today in Chicago.
with d as (select (now() at time zone 'America/Chicago')::date as t, date_trunc('month', now() at time zone 'America/Chicago')::date as m),
money as (select x.* from (select ip.location_id, ip.paid_on as on_day, coalesce(ip.kind, '') as kind, case when (lower(coalesce(ip.status, '')) = 'paid' or (lower(coalesce(ip.status, '')) = 'refunded'
 and ip.refunded_cents > 0 and ip.refunded_cents < coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)))) then (case when coalesce(ip.refunded_cents, 0) <= 0 or coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) <= 0 then (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)
 else greatest(0, (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) - round(ip.refunded_cents::numeric * (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) / coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0))))::int end) else 0 end as cents,
 case when (lower(coalesce(ip.status, '')) = 'paid' or (lower(coalesce(ip.status, '')) = 'refunded'
 and ip.refunded_cents > 0 and ip.refunded_cents < coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)))) then least(greatest(0, coalesce((case when coalesce(ip.refunded_cents, 0) <= 0 or coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) <= 0 then ip.tax_cents
 else greatest(0, ip.tax_cents - round(ip.refunded_cents::numeric * ip.tax_cents / coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0))))::int end), 0)), greatest((case when coalesce(ip.refunded_cents, 0) <= 0 or coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) <= 0 then (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)
 else greatest(0, (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) - round(ip.refunded_cents::numeric * (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) / coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0))))::int end), coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) - greatest(0, coalesce(ip.refunded_cents, 0))) - (case when coalesce(ip.refunded_cents, 0) <= 0 or coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) <= 0 then (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)
 else greatest(0, (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) - round(ip.refunded_cents::numeric * (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) / coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0))))::int end)) else 0 end as tax_cents,
 case when (lower(coalesce(ip.status, '')) = 'paid' or (lower(coalesce(ip.status, '')) = 'refunded'
 and ip.refunded_cents > 0 and ip.refunded_cents < coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)))) then greatest((case when coalesce(ip.refunded_cents, 0) <= 0 or coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) <= 0 then (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)
 else greatest(0, (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) - round(ip.refunded_cents::numeric * (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) / coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0))))::int end), coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) - greatest(0, coalesce(ip.refunded_cents, 0))) else 0 end as total_cents,
 case when lower(ip.status) = 'refunded' then coalesce(nullif(ip.refunded_cents, 0), coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)))
 else greatest(0, coalesce(ip.refunded_cents, 0)) end as refunded_cents
 from imported_payments ip
 where lower(coalesce(ip.status, '')) in ('paid', 'refunded')
 and (lower(coalesce(ip.kind, '')) not like '%referral%' and lower(coalesce(ip.kind, '')) not like '%skip%')
 and lower(coalesce(ip.kind, '')) not in ('retail', 'proshop', 'pro shop', 'pro_shop', 'shop')
 and not exists (select 1 from manual_payments lp where lp.gateway_trans_id = ip.gateway_txn_ref and lp.entry_type = 'payment') union all select s.location_id, s.sold_on as on_day, 'retail' as kind,
 case when lower(s.status) = 'paid' then (case when s.total_cents is null then s.amount_cents
 else greatest(0, s.total_cents - coalesce(s.fee_cents, 0) - coalesce(s.tax_cents, 0)) end) else 0 end as cents,
 case when lower(s.status) = 'paid' then least(greatest(0, coalesce(s.tax_cents, 0)), greatest(0, coalesce(s.total_cents, s.amount_cents + coalesce(s.tax_cents, 0) + coalesce(s.fee_cents, 0)) - (case when s.total_cents is null then s.amount_cents
 else greatest(0, s.total_cents - coalesce(s.fee_cents, 0) - coalesce(s.tax_cents, 0)) end))) else 0 end as tax_cents,
 case when lower(s.status) = 'paid' then greatest((case when s.total_cents is null then s.amount_cents
 else greatest(0, s.total_cents - coalesce(s.fee_cents, 0) - coalesce(s.tax_cents, 0)) end), coalesce(s.total_cents, s.amount_cents + coalesce(s.tax_cents, 0) + coalesce(s.fee_cents, 0))) else 0 end as total_cents,
 case when lower(s.status) = 'refunded' then coalesce(s.total_cents, s.amount_cents + coalesce(s.tax_cents, 0) + coalesce(s.fee_cents, 0)) else 0 end as refunded_cents
 from imported_pro_shop_sales s
 where lower(coalesce(s.status, '')) in ('paid', 'refunded') and s.replaced_by_order_id is null
 union all
 select o.location_id, o.sold_on, 'retail', case when (lower(coalesce(o.status, '')) = 'paid' or (lower(coalesce(o.status, '')) = 'refunded'
 and o.refunded_cents > 0 and o.refunded_cents < coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)))) then (case when coalesce(o.refunded_cents, 0) <= 0 or coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) <= 0 then (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end)
 else greatest(0, (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) - round(o.refunded_cents::numeric * (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) / coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0))))::int end) else 0 end as cents,
 case when (lower(coalesce(o.status, '')) = 'paid' or (lower(coalesce(o.status, '')) = 'refunded'
 and o.refunded_cents > 0 and o.refunded_cents < coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)))) then least(greatest(0, coalesce((case when coalesce(o.refunded_cents, 0) <= 0 or coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) <= 0 then o.tax_cents
 else greatest(0, o.tax_cents - round(o.refunded_cents::numeric * o.tax_cents / coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0))))::int end), 0)), greatest((case when coalesce(o.refunded_cents, 0) <= 0 or coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) <= 0 then (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end)
 else greatest(0, (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) - round(o.refunded_cents::numeric * (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) / coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0))))::int end), coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) - greatest(0, coalesce(o.refunded_cents, 0))) - (case when coalesce(o.refunded_cents, 0) <= 0 or coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) <= 0 then (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end)
 else greatest(0, (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) - round(o.refunded_cents::numeric * (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) / coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0))))::int end)) else 0 end as tax_cents,
 case when (lower(coalesce(o.status, '')) = 'paid' or (lower(coalesce(o.status, '')) = 'refunded'
 and o.refunded_cents > 0 and o.refunded_cents < coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)))) then greatest((case when coalesce(o.refunded_cents, 0) <= 0 or coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) <= 0 then (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end)
 else greatest(0, (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) - round(o.refunded_cents::numeric * (case when o.total_cents is null then o.amount_cents
 else greatest(0, o.total_cents - coalesce(o.fee_cents, 0) - coalesce(o.tax_cents, 0)) end) / coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0))))::int end), coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) - greatest(0, coalesce(o.refunded_cents, 0))) else 0 end as total_cents,
 case when lower(o.status) = 'refunded' then coalesce(nullif(o.refunded_cents, 0), coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)))
 else greatest(0, coalesce(o.refunded_cents, 0)) end as refunded_cents
 from imported_shop_orders o
 where lower(coalesce(o.status, '')) in ('paid', 'refunded') and not exists (select 1 from manual_payments lp where lp.gateway_trans_id = o.gateway_txn_ref and lp.entry_type = 'payment') and not (exists (select 1 from imported_payments op where o.gateway_txn_ref <> '' and op.gateway_txn_ref = o.gateway_txn_ref
 and (op.invoice_ref = nullif(o.invoice_ref, '') or ((o.invoice_ref = '' or coalesce(op.invoice_ref, '') = '') and coalesce(op.total_cents, op.amount_cents) = o.total_cents)) and op.location_id = o.location_id and lower(coalesce(op.status, '')) in ('paid', 'approved', 'refunded') and lower(coalesce(op.kind, '')) not in ('retail', 'proshop', 'pro shop', 'pro_shop', 'shop') and lower(coalesce(op.kind, '')) not like '%referral%' and lower(coalesce(op.kind, '')) not like '%skip%')
 or exists (select 1 from imported_payments op where o.invoice_ref <> '' and op.invoice_ref = o.invoice_ref and coalesce(op.total_cents, op.amount_cents) = o.total_cents
 and (o.gateway_txn_ref = '' or coalesce(op.gateway_txn_ref, '') in ('', o.gateway_txn_ref)) and op.location_id = o.location_id and lower(coalesce(op.status, '')) in ('paid', 'approved', 'refunded') and lower(coalesce(op.kind, '')) not in ('retail', 'proshop', 'pro shop', 'pro_shop', 'shop') and lower(coalesce(op.kind, '')) not like '%referral%' and lower(coalesce(op.kind, '')) not like '%skip%')) union all select mp.location_id, mp.paid_on as on_day, mp.kind, mp.amount_cents as cents, mp.tax_cents, mp.total_cents,
 case when mp.entry_type = 'payment' then 0 else -mp.total_cents end as refunded_cents
 from manual_payments mp
 where lower(mp.status) = 'paid') x, d where on_day between d.m and d.t),
new_m as (select location_id, sum(cents) as revenue, sum(total_cents) as collected from money group by 1),
paid as (select ip.location_id, (case when coalesce(ip.refunded_cents, 0) <= 0 or coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) <= 0 then (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)
 else greatest(0, (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) - round(ip.refunded_cents::numeric * (case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) / coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0))))::int end) as cents, (case when coalesce(ip.refunded_cents, 0) <= 0 or coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)) <= 0 then ip.tax_cents
 else greatest(0, ip.tax_cents - round(ip.refunded_cents::numeric * ip.tax_cents / coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0))))::int end) as tax, (lower(coalesce(ip.kind, '')) not like '%referral%' and lower(coalesce(ip.kind, '')) not like '%skip%') as moved from imported_payments ip, d where (lower(coalesce(ip.status, '')) = 'paid' or (lower(coalesce(ip.status, '')) = 'refunded'
 and ip.refunded_cents > 0 and ip.refunded_cents < coalesce(ip.total_cents, ip.amount_cents + coalesce(ip.tax_cents, 0) + coalesce(ip.fee_cents, 0)))) and not exists (select 1 from manual_payments lp where lp.gateway_trans_id = ip.gateway_txn_ref and lp.entry_type = 'payment') and ip.paid_on between d.m and d.t),
led as (select location_id, sum(amount_cents) as cents, sum(tax_cents) as tax from manual_payments, d where lower(status) = 'paid' and paid_on between d.m and d.t group by 1),
gym as (select location_id, sum(cents) as cents, sum(tax) as old_tax, coalesce(sum(tax) filter (where moved), 0) as new_tax from paid group by 1),
orders as (select o.location_id, sum((case when coalesce(o.refunded_cents, 0) <= 0 or coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)) <= 0 then o.tax_cents
 else greatest(0, o.tax_cents - round(o.refunded_cents::numeric * o.tax_cents / coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0))))::int end)) as tax from imported_shop_orders o, d where (lower(coalesce(o.status, '')) = 'paid' or (lower(coalesce(o.status, '')) = 'refunded'
 and o.refunded_cents > 0 and o.refunded_cents < coalesce(o.total_cents, o.amount_cents + coalesce(o.tax_cents, 0) + coalesce(o.fee_cents, 0)))) and not exists (select 1 from manual_payments lp where lp.gateway_trans_id = o.gateway_txn_ref and lp.entry_type = 'payment') and not (exists (select 1 from imported_payments op where o.gateway_txn_ref <> '' and op.gateway_txn_ref = o.gateway_txn_ref
 and (op.invoice_ref = nullif(o.invoice_ref, '') or ((o.invoice_ref = '' or coalesce(op.invoice_ref, '') = '') and coalesce(op.total_cents, op.amount_cents) = o.total_cents)) and op.location_id = o.location_id and lower(coalesce(op.status, '')) in ('paid', 'approved', 'refunded'))
 or exists (select 1 from imported_payments op where o.invoice_ref <> '' and op.invoice_ref = o.invoice_ref and coalesce(op.total_cents, op.amount_cents) = o.total_cents
 and (o.gateway_txn_ref = '' or coalesce(op.gateway_txn_ref, '') in ('', o.gateway_txn_ref)) and op.location_id = o.location_id and lower(coalesce(op.status, '')) in ('paid', 'approved', 'refunded'))) and o.sold_on between d.m and d.t group by 1),
unlisted as (select s.location_id, count(*) as n from imported_pro_shop_sales s, d where lower(s.status) = 'paid' and s.replaced_by_order_id is null and s.sold_on between d.m and d.t and not exists (select 1 from imported_payments q where q.location_id = s.location_id and q.paid_on = s.sold_on and (lower(coalesce(q.status, '')) = 'paid' or (lower(coalesce(q.status, '')) = 'refunded'
 and q.refunded_cents > 0 and q.refunded_cents < coalesce(q.total_cents, q.amount_cents + coalesce(q.tax_cents, 0) + coalesce(q.fee_cents, 0)))) and coalesce(q.total_cents, q.amount_cents + coalesce(q.tax_cents, 0) + coalesce(q.fee_cents, 0)) = coalesce(s.total_cents, s.amount_cents + coalesce(s.tax_cents, 0) + coalesce(s.fee_cents, 0)) and coalesce(q.gymdesk_member_id, '') = coalesce(s.gymdesk_member_id, '')) group by 1),
old_failed as (select ip.location_id, sum((case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)) as cents from imported_payments ip, d where lower(coalesce(ip.status, '')) in ('failed','declined','overdue','past_due','error') and ip.paid_on <= d.t group by 1),
old_sched as (select ip.location_id, sum((case when ip.total_cents is null then ip.amount_cents
 else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)) as cents from imported_payments ip, d where lower(coalesce(ip.status, '')) in ('scheduled','pending','open') and ip.paid_on >= d.t group by 1),
gd_failed as (select location_id, count(*) as n, sum(cents) as cents from (select f.*, m.family_id::text as family_id, coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''), f.billed_to, '') as name
       from (
         
         select distinct on (ip.location_id, ip.gymdesk_member_id, coalesce(ip.member_id::text, ip.billed_to, ''), coalesce(nullif(ip.invoice_ref, ''), ip.scheduled_on::text, to_char(ip.paid_on, 'YYYY-MM') || ':' || (case when ip.total_cents is null then ip.amount_cents
    else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)))
                ip.id, ip.location_id, ip.gymdesk_member_id, ip.member_id, ip.paid_on, ip.scheduled_on, ip.invoice_ref, ip.billed_to, coalesce(ip.description, '') as description, (case when ip.total_cents is null then ip.amount_cents
    else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) as cents
           from imported_payments ip
          where ip.location_id = any(array['waunakee','eastmad','verona','deforest','goninjaW','goninjaV']) and ip.paid_on between (select t - 60 from d) and (select t from d)
            and lower(btrim(coalesce(ip.status, ''))) in ('failed', 'declined', 'overdue', 'past_due', 'error')
            and (lower(coalesce(ip.kind, '')) not like '%referral%' and lower(coalesce(ip.kind, '')) not like '%skip%') and (case when ip.total_cents is null then ip.amount_cents
    else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end) > 0
          order by ip.location_id, ip.gymdesk_member_id, coalesce(ip.member_id::text, ip.billed_to, ''), coalesce(nullif(ip.invoice_ref, ''), ip.scheduled_on::text, to_char(ip.paid_on, 'YYYY-MM') || ':' || (case when ip.total_cents is null then ip.amount_cents
    else greatest(0, ip.total_cents - coalesce(ip.fee_cents, 0) - coalesce(ip.tax_cents, 0)) end)), ip.paid_on desc, ip.id
       ) f left join members m on m.id = f.member_id
      
      where not exists (select 1 from imported_payments p where p.location_id = f.location_id and (case when coalesce(f.gymdesk_member_id, '') not in ('', 'no-number') then p.gymdesk_member_id = f.gymdesk_member_id
        else p.member_id = f.member_id or (btrim(coalesce(f.billed_to, '')) <> '' and lower(btrim(p.billed_to)) = lower(btrim(f.billed_to))) end) and (case when coalesce(p.invoice_ref, '') <> '' and coalesce(f.invoice_ref, '') <> '' then p.invoice_ref = f.invoice_ref
        when p.scheduled_on is not null and f.scheduled_on is not null then p.scheduled_on = f.scheduled_on
        else p.paid_on <= f.paid_on + 20 end)
                          and p.paid_on >= f.paid_on - 3 and ((lower(p.status) in ('paid', 'settled', 'approved', 'captured', 'success', 'succeeded', 'charged') or (lower(coalesce(p.status, '')) = 'paid' or (lower(coalesce(p.status, '')) = 'refunded'
    and p.refunded_cents > 0 and p.refunded_cents < coalesce(p.total_cents, p.amount_cents + coalesce(p.tax_cents, 0) + coalesce(p.fee_cents, 0))))) and (case when coalesce(p.refunded_cents, 0) <= 0 or coalesce(p.total_cents, p.amount_cents + coalesce(p.tax_cents, 0) + coalesce(p.fee_cents, 0)) <= 0 then (case when p.total_cents is null then p.amount_cents
    else greatest(0, p.total_cents - coalesce(p.fee_cents, 0) - coalesce(p.tax_cents, 0)) end)
    else greatest(0, (case when p.total_cents is null then p.amount_cents
    else greatest(0, p.total_cents - coalesce(p.fee_cents, 0) - coalesce(p.tax_cents, 0)) end) - round(p.refunded_cents::numeric * (case when p.total_cents is null then p.amount_cents
    else greatest(0, p.total_cents - coalesce(p.fee_cents, 0) - coalesce(p.tax_cents, 0)) end) / coalesce(p.total_cents, p.amount_cents + coalesce(p.tax_cents, 0) + coalesce(p.fee_cents, 0))))::int end) > 0) and (case when coalesce(p.refunded_cents, 0) <= 0 or coalesce(p.total_cents, p.amount_cents + coalesce(p.tax_cents, 0) + coalesce(p.fee_cents, 0)) <= 0 then (case when p.total_cents is null then p.amount_cents
    else greatest(0, p.total_cents - coalesce(p.fee_cents, 0) - coalesce(p.tax_cents, 0)) end)
    else greatest(0, (case when p.total_cents is null then p.amount_cents
    else greatest(0, p.total_cents - coalesce(p.fee_cents, 0) - coalesce(p.tax_cents, 0)) end) - round(p.refunded_cents::numeric * (case when p.total_cents is null then p.amount_cents
    else greatest(0, p.total_cents - coalesce(p.fee_cents, 0) - coalesce(p.tax_cents, 0)) end) / coalesce(p.total_cents, p.amount_cents + coalesce(p.tax_cents, 0) + coalesce(p.fee_cents, 0))))::int end) * 10 >= f.cents * 9)
        and not exists (select 1 from manual_payments mp where f.member_id is not null and mp.status = 'paid' and mp.entry_type = 'payment' and mp.paid_on >= f.paid_on - 3
                          and (mp.member_id = f.member_id or mp.family_id = m.family_id) and mp.amount_cents * 10 >= f.cents * 9
                          
                          and (mp.period_on is null or abs(mp.period_on - coalesce(f.scheduled_on, f.paid_on)) <= 14))
        
        and not exists (select 1 from recurring_billing_items i join imported_billing_schedules s on s.id = i.schedule_id
                         where s.location_id = f.location_id and s.gymdesk_member_id = f.gymdesk_member_id and coalesce(s.gymdesk_member_id, '') not in ('', 'no-number') and abs(i.bill_date - f.paid_on) <= 14)
      ) f group by 1),
stu as (select ms.location_id, count(distinct mm.member_id) filter (where ms.status::text in ('active','past_due')) as old_n, count(distinct mm.member_id) filter (where (
  (ms.status::text in ('active', 'past_due')
    or (ms.status::text = 'pending_cancel' and (ms.ends_on is null or ms.ends_on >= (select t from d))
        and not exists (select 1 from scheduled_cancellations tc where tc.membership_id = ms.id and tc.status = 'scheduled' and tc.resume_status = 'trial')))
  and not exists (select 1 from members tm where tm.id = mm.member_id and tm.status::text in ('hold', 'cancelled', 'inactive'))
  and not exists (select 1 from holds th left join membership_freezes tf on tf.hold_id = th.id
                   where th.membership_id = ms.id and th.status::text in ('approved', 'active') and (th.start_on <= (select t from d)
  and (th.end_on is null or th.end_on >= (select t from d) or (tf.status = 'active' and not tf.auto_resume))))
  and not exists (select 1 from membership_freezes tf where tf.membership_id = ms.id and tf.hold_id is null and tf.status = 'active' and (tf.start_on <= (select t from d)
  and (tf.end_on is null or tf.end_on >= (select t from d) or (tf.status = 'active' and not tf.auto_resume)))))) as new_n from memberships ms join membership_members mm on mm.membership_id=ms.id group by 1),
zero_tax as (select location_id, count(*) as n from imported_shop_orders, d where lower(status)='paid' and tax_cents=0 and sold_on between d.m and d.t group by 1),
crm_bills as (select location_id, count(*) as n, sum(total_cents) as cents from recurring_billing_items where status not in ('charged', 'settled', 'waived', 'planned') group by 1),
dun as (select location_id, count(*) as n, sum(amount_cents) as cents from billing_dunning where status = 'open' group by 1)
select l.id as school,
 round((coalesce(gym.cents,0)+coalesce(led.cents,0))/100.0,2) as billing_collected_old,
 round(coalesce(new_m.revenue,0)/100.0,2) as billing_revenue_new,
 round(coalesce(new_m.collected,0)/100.0,2) as total_collected_new,
 round((coalesce(gym.old_tax,0)+coalesce(led.tax,0))/100.0,2) as tax_report_old,
 round((coalesce(gym.new_tax,0)+coalesce(led.tax,0)+coalesce(orders.tax,0))/100.0,2) as tax_report_new,
 coalesce(unlisted.n,0) as shop_rows_not_listed,
 round(coalesce(old_failed.cents,0)/100.0,2) as past_due_old_gymdesk_part,
 round(coalesce(crm_bills.cents,0)/100.0,2) as crm_bills_open, round(coalesce(dun.cents,0)/100.0,2) as older_declines_open,
 round(coalesce(gd_failed.cents,0)/100.0,2) as gymdesk_unpaid_60_days, coalesce(gd_failed.n,0) as gymdesk_unpaid_count,
 round(coalesce(old_sched.cents,0)/100.0,2) as scheduled_old,
 coalesce(stu.old_n,0) as students_active_status, coalesce(stu.new_n,0) as students_now_new, coalesce(zero_tax.n,0) as shop_orders_zero_tax
from (values ('waunakee'),('eastmad'),('verona'),('deforest'),('goninjaW'),('goninjaV')) l(id)
left join new_m on new_m.location_id=l.id left join gym on gym.location_id=l.id left join led on led.location_id=l.id left join orders on orders.location_id=l.id
left join unlisted on unlisted.location_id=l.id left join old_failed on old_failed.location_id=l.id left join old_sched on old_sched.location_id=l.id
left join gd_failed on gd_failed.location_id=l.id left join stu on stu.location_id=l.id left join zero_tax on zero_tax.location_id=l.id left join crm_bills on crm_bills.location_id=l.id left join dun on dun.location_id=l.id
order by 1;
commit;
