-- Pro Shop returns and exchanges: which items came back on a sale, and whether they went
-- back on the shelf.
--
-- Numbered 178. Builds on 170 (the payments ledger) and 172 (shop orders).
-- Additive and idempotent. Safe to re-run. Does not charge, refund, send, or delete rows.
-- Safe to apply before the new Worker: the older Worker never reads the new table, and the
-- replaced check accepts everything the old one did.
--
-- The money side of a refund stays in billing_gateway_claims and manual_payments. A row
-- here is saved before the refund is asked for and closed when the stock is updated, so a
-- refund that stops halfway can be finished and is never done twice.

create table if not exists pro_shop_returns (
  -- The refund's request number. The ledger keeps the same refund under 'refund:' and this key.
  return_key text primary key check (return_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  payment_ref uuid not null,
  location_id text not null references locations (id),
  kind text not null check (kind in ('refund', 'exchange')),
  lines jsonb not null check (jsonb_typeof(lines) = 'array'),
  new_item jsonb,
  restock boolean not null,
  amount_cents integer not null default 0 check (amount_cents >= 0),
  reason text not null check (char_length(reason) between 1 and 300),
  status text not null default 'open' check (status in ('open', 'done', 'failed')),
  actor_email text,
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  check ((kind = 'exchange') = (new_item is not null))
);

create index if not exists pro_shop_returns_payment_idx on pro_shop_returns (payment_ref);
create index if not exists pro_shop_returns_open_idx on pro_shop_returns (created_at) where status = 'open';

comment on table pro_shop_returns is
  'Items that came back on a register sale, or were swapped. payment_ref is manual_payments.payment_ref. open: the refund or the stock is not finished. failed: no money went back and nothing moved. No card data and no contact fields.';

alter table pro_shop_stock_moves drop constraint if exists pro_shop_stock_moves_reason_check;
alter table pro_shop_stock_moves add constraint pro_shop_stock_moves_reason_check
  check (reason in ('received', 'sold', 'damaged', 'transfer', 'adjust', 'assigned', 'returned'));

comment on column manual_payments.claim_key is
  'The idempotency key of the gateway charge. For cash or a check taken at the register, ''cash:'' and the sale number. Null for any other cash or check.';

alter table pro_shop_returns enable row level security;

drop policy if exists pro_shop_returns_select on pro_shop_returns;
create policy pro_shop_returns_select on pro_shop_returns
  for select to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

drop policy if exists pro_shop_returns_write on pro_shop_returns;
create policy pro_shop_returns_write on pro_shop_returns
  for all to crm_app
  using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
  with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));

do $$ begin
  execute 'grant select, insert, update on pro_shop_returns to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on pro_shop_returns from anon, authenticated';
  end if;
end $$;
