-- 279: membership upgrades. Six switches, all off. Four columns on membership_transfers. Three new tables.
-- Numbered 279: 272 to 278 are used. 280 is this piece's spare and is not used.
--
-- 1. Six rows in crm_feature_flags, every one off: upgrade_flow, upgrade_paid_in_full, upgrade_step_down,
--    upgrade_welcome_email, upgrade_lead_approval, upgrade_public_terms. The key check is widened, never narrowed.
-- 2. membership_transfers gains the class access day, how many bills keep the old price, the keep the
--    rhythm mark and the upgrade the change belongs to. Constant defaults, so nothing is rewritten.
-- 3. membership_upgrades is one upgrade of one student. membership_upgrade_dues is what is still to pay
--    for it (fee, a year in full, the rest of a prepaid year, the background check reminder).
--    membership_step_downs is a family asking to go back to the standard membership.
--
-- Changes no membership, no price, no bill and no date. Charges nothing and sends nothing.
-- Safe to run twice. The Worker that is live today does not know any of it and runs with it in place.
-- Undo: migrations/undo/279_membership_upgrades.sql.

do $$
declare
  keys text[];
  known text[] := array['upgrade_flow', 'upgrade_paid_in_full', 'upgrade_step_down', 'upgrade_welcome_email', 'upgrade_lead_approval', 'upgrade_public_terms'];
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
  -- A second run finds every name allowed and leaves the check alone.
  if def is null or not (known <@ keys) then
    select array_agg(distinct k order by k) into keys from unnest(known || keys) as k;
    select string_agg(quote_literal(k), ', ' order by k) into quoted from unnest(keys) as k;
    execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
    execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
  end if;
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('upgrade_flow', false, 'The upgrade step in Change membership: set tuition, the fee, promotions, the class access day.'),
  ('upgrade_paid_in_full', false, 'A year paid in full on an upgrade, and the two choices for a prepaid family.'),
  ('upgrade_step_down', false, 'Families step down from ADP or Tiger Leaders in the members app.'),
  ('upgrade_welcome_email', false, 'The welcome email to new ADP and Tiger Leaders members.'),
  ('upgrade_lead_approval', false, 'A school lead approves an upgrade application before the fee step.'),
  ('upgrade_public_terms', false, 'The new words on the public upgrade page and in its emails.')
on conflict (key) do nothing;

alter table membership_transfers add column if not exists access_on date;
alter table membership_transfers add column if not exists keep_old_bills smallint not null default 0;
alter table membership_transfers add column if not exists keep_rhythm boolean not null default false;
alter table membership_transfers add column if not exists upgrade_id uuid;

comment on column membership_transfers.access_on is 'The day class access of the new plan starts. Null: the day of the change.';
comment on column membership_transfers.keep_old_bills is 'Tuition promotion. How many bills keep the old price: 0, 1 or 2.';
comment on column membership_transfers.keep_rhythm is 'True: the rhythm of the bill is never changed by this change.';
comment on column membership_transfers.upgrade_id is 'The membership_upgrades row. No foreign key: the upgrade row outlives a cancelled change.';

do $$
begin
  if not exists (select 1 from pg_constraint c join pg_class t on t.oid = c.conrelid
                  where t.relname = 'membership_transfers' and t.relnamespace = 'public'::regnamespace
                    and c.conname = 'membership_transfers_keep_old_bills_check') then
    alter table membership_transfers add constraint membership_transfers_keep_old_bills_check
      check (keep_old_bills between 0 and 2);
  end if;
end $$;

create table if not exists membership_upgrades (
  id uuid primary key default gen_random_uuid(),
  membership_id uuid not null references memberships (id),
  -- The student the upgrade is for.
  member_id uuid not null,
  location_id text not null references locations (id),
  kind text not null check (kind in ('adp', 'tiger_leaders', 'tl_to_adp', 'legacy', 'merge', 'year_only')),
  state text not null default 'waiting' check (state in ('waiting', 'active', 'cancelled')),
  -- The membership_transfers row. Null for year_only.
  transfer_id uuid,
  from_plan_id uuid,
  from_plan_name text,
  from_group text,
  to_plan_id uuid,
  to_plan_name text,
  -- The day the price changes.
  start_on date not null,
  -- The day class access starts.
  access_on date not null,
  -- The rhythm of the bill as the bill stores it.
  cadence text,
  -- What the bill cost on start_on before the change.
  standard_cents integer,
  add_cents integer not null default 0,
  new_cents integer not null check (new_cents > 0),
  -- True: a manager typed new_cents.
  agreed boolean not null default false,
  keep_old_bills smallint not null default 0 check (keep_old_bills between 0 and 2),
  fee_list_cents integer not null default 0 check (fee_list_cents >= 0),
  fee_discount_cents integer not null default 0 check (fee_discount_cents >= 0 and fee_discount_cents <= fee_list_cents),
  fee_discount_note text,
  fee_discount_by text,
  prepaid_rhythm text check (prepaid_rhythm in ('monthly', 'every_4_weeks')),
  prepaid_periods smallint check (prepaid_periods between 0 and 13),
  prepaid_choice text check (prepaid_choice in ('extra', 'lump')),
  background_check boolean not null default false,
  welcome_sent_at timestamptz,
  created_by text not null,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by text
);
create index if not exists membership_upgrades_membership_idx on membership_upgrades (membership_id);
create index if not exists membership_upgrades_member_idx on membership_upgrades (member_id);

create table if not exists membership_upgrade_dues (
  id uuid primary key default gen_random_uuid(),
  upgrade_id uuid not null references membership_upgrades (id),
  kind text not null check (kind in ('fee', 'year', 'prepaid_lump', 'prepaid_extra', 'background_check')),
  seq smallint not null default 1,
  of smallint not null default 1,
  due_on date not null,
  amount_cents integer not null check (amount_cents > 0),
  state text not null default 'due' check (state in ('due', 'charging', 'paid', 'paid_elsewhere', 'not_owed', 'cancelled')),
  -- Kind year only: the bills the payment covers.
  covers_from date,
  covers_through date,
  -- Kind year only: what each bill row and the membership held as paid through before the press.
  prev_paid_through jsonb,
  attempts smallint not null default 0,
  payment_ref text,
  invoice_number text,
  paid_on date,
  closed_by text,
  closed_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (upgrade_id, kind, seq)
);
create index if not exists membership_upgrade_dues_open_idx on membership_upgrade_dues (due_on) where state in ('due', 'charging');

create table if not exists membership_step_downs (
  id uuid primary key default gen_random_uuid(),
  membership_id uuid not null references memberships (id),
  member_id uuid not null,
  location_id text not null references locations (id),
  asked_by text not null,
  asked_at timestamptz not null default now(),
  -- The bill day it starts.
  on_date date not null,
  from_plan_name text,
  from_cents integer,
  -- Null until the price is known.
  to_plan_id uuid,
  to_cents integer,
  state text not null default 'asked' check (state in ('asked', 'saved', 'done', 'withdrawn', 'cancelled')),
  transfer_id uuid,
  finished_by text,
  finished_at timestamptz
);
create unique index if not exists membership_step_downs_one_open on membership_step_downs (membership_id) where state in ('asked', 'saved');

comment on table membership_upgrades is 'One upgrade of one student: the program, the days, the prices and the fee. No card data.';
comment on table membership_upgrade_dues is 'What is still to pay for an upgrade. A person presses to take each one. Nothing here charges by itself.';
comment on table membership_step_downs is 'A family asked to step a student down to the standard membership at the next bill.';

-- Same policies and grants as 272 gives its tables. crm_app is the role the policy tests use.
alter table membership_upgrades enable row level security;
alter table membership_upgrade_dues enable row level security;
alter table membership_step_downs enable row level security;

do $$
declare t text;
begin
  foreach t in array array['membership_upgrades', 'membership_upgrade_dues', 'membership_step_downs'] loop
    execute format('drop policy if exists %I on %I', t || '_staff', t);
    execute format($p$create policy %I on %I for all to crm_app
      using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))
      with check ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'))$p$, t || '_staff', t);
    begin
      execute format('grant select, insert, update on %I to crm_app', t);
    exception when undefined_object then null;
    end;
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on %I from anon, authenticated', t);
    end if;
  end loop;
end $$;
