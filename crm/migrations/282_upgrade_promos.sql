-- 282: dated promotions on the upgrade fee. One switch, off. One new table. Four columns on membership_upgrades.
-- Numbered 282: 279 is the upgrade tables, 281 is the welcome email, and 282 was 281's spare.
--
-- 1. One row in crm_feature_flags, off: upgrade_promos. The key check is widened, never narrowed.
-- 2. upgrade_promos is one promotion an owner set up: a name, the programs it is for, money off the
--    upgrade fee, how many bills keep the old price (0, 1 or 2), an optional first and last day, and
--    on or off. No last day means it runs until somebody turns it off.
-- 3. membership_upgrades gains the promotion an upgrade was saved with: its id, and its name and
--    amounts as they were that day. A promotion that is changed later does not change them.
--
-- While upgrade_promos is off nobody reads the table and the upgrade step is exactly as it was.
-- Changes no membership, no price, no bill, no fee and no date. Charges nothing and sends nothing.
-- Safe to run twice. Takes no long lock: the new columns have no default and nothing is rewritten.
-- The Worker that is live today does not know any of it and runs with it in place.
-- It needs 279. Undo: migrations/undo/282_upgrade_promos.sql.

do $$
begin
  if to_regclass('public.membership_upgrades') is null then
    raise exception 'STOP: run 279 first. membership_upgrades is not here.';
  end if;
end $$;

do $$
declare
  keys text[];
  known text[] := array['upgrade_promos'];
  def text;
  quoted text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  -- Widen, never narrow: a name the check already allows stays allowed, with or without a saved row.
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  -- A second run finds the name allowed and leaves the check alone.
  if def is null or not (known <@ keys) then
    select array_agg(distinct k order by k) into keys from unnest(known || keys) as k;
    select string_agg(quote_literal(k), ', ' order by k) into quoted from unnest(keys) as k;
    execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
    execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
  end if;
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('upgrade_promos', false, 'Dated promotions on the upgrade fee: an owner sets them up, staff pick one in the upgrade step.')
on conflict (key) do nothing;

create table if not exists upgrade_promos (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  -- The upgrades it is for. The kinds of membership_upgrades that have a fee.
  programs text[] not null check (cardinality(programs) > 0 and programs <@ array['adp', 'tiger_leaders', 'legacy']::text[]),
  -- Money off the upgrade fee. May be 0. Never more than the fee is taken off: the upgrade step stops at the fee.
  fee_off_cents integer not null default 0 check (fee_off_cents between 0 and 34900),
  -- How many bills keep the old price: 0, 1 or 2. Only ADP and Tiger Leaders use it.
  months_off smallint not null default 0 check (months_off between 0 and 2),
  -- By the day in America/Chicago. Null first day: from the start. Null last day: until it is turned off.
  starts_on date,
  ends_on date,
  active boolean not null default true,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz not null default now(),
  constraint upgrade_promos_days_chk check (starts_on is null or ends_on is null or ends_on >= starts_on),
  constraint upgrade_promos_gives_chk check (fee_off_cents > 0 or months_off > 0)
);

comment on table upgrade_promos is
  'Promotions on a membership upgrade. Read only while the upgrade_promos switch is on. Staff pick one by id and the server reads the amounts from here.';

alter table membership_upgrades add column if not exists promo_id uuid;
alter table membership_upgrades add column if not exists promo_name text;
alter table membership_upgrades add column if not exists promo_fee_off_cents integer;
alter table membership_upgrades add column if not exists promo_months_off smallint;

comment on column membership_upgrades.promo_id is 'The upgrade_promos row this upgrade was saved with. No foreign key: the record outlives the promotion. Null: no promotion.';
comment on column membership_upgrades.promo_name is 'The name of the promotion as it was when the upgrade was saved.';
comment on column membership_upgrades.promo_fee_off_cents is 'What the promotion took off the fee when the upgrade was saved. Also in fee_discount_cents.';
comment on column membership_upgrades.promo_months_off is 'How many bills the promotion allowed at the old price when the upgrade was saved. keep_old_bills is how many were given.';

-- Same policies and grants as 279 gives its tables. Who may add or change a promotion is decided by the Worker.
alter table upgrade_promos enable row level security;

do $$
begin
  drop policy if exists upgrade_promos_staff on upgrade_promos;
  begin
    create policy upgrade_promos_staff on upgrade_promos for all to crm_app
      using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
      with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));
    grant select, insert, update on upgrade_promos to crm_app;
  exception when undefined_object then null;
  end;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on upgrade_promos from anon, authenticated;
  end if;
end $$;
