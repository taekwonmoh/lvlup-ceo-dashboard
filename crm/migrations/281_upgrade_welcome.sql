-- 281: the welcome email of a membership upgrade. One settings row and one new name of an account email.
-- Numbered 281: 279 is the upgrade tables, 280 is their spare. 282 is this piece's spare and is not used.
--
-- 1. upgrade_settings is one row. welcome_from is empty, and no screen sets it. While it is empty no
--    welcome email is ever sent. The owner sets it by hand after reading the wording, and an upgrade
--    whose class access started before that day is never emailed later.
-- 2. The list of account emails learns the name upgrade_welcome and keeps every name it had.
--
-- Changes no membership, no price, no bill and no date. Charges nothing and sends nothing.
-- Safe to run twice. The Worker that is live today does not know any of it and runs with it in place.
-- It does not need 279. Undo: migrations/undo/281_upgrade_welcome.sql.

create table if not exists upgrade_settings (
  id boolean primary key default true check (id),
  -- Null: no welcome email is ever sent.
  welcome_from date,
  updated_by text,
  updated_at timestamptz not null default now()
);

insert into upgrade_settings (id) values (true) on conflict (id) do nothing;

comment on table upgrade_settings is
  'Membership upgrades: one row. The welcome email goes out only while the upgrade_welcome_email switch is on and welcome_from is set, for an upgrade whose class access starts on or after that day.';

-- Row level security the way 272 turns it on, and closed to the public roles. Staff may read the row.
-- Nobody changes it through the app: no screen sets welcome_from, so crm_app gets no insert and no update.
alter table upgrade_settings enable row level security;

do $$
begin
  drop policy if exists upgrade_settings_staff on upgrade_settings;
  begin
    create policy upgrade_settings_staff on upgrade_settings for select to crm_app
      using ((select crm_private.actor_role()) in ('owner', 'school_lead', 'front_desk', 'ops'));
    grant select on upgrade_settings to crm_app;
  exception when undefined_object then null;
  end;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on upgrade_settings from anon, authenticated;
  end if;
end $$;

-- The list of account emails learns that one, and keeps every name it had. Widen, never narrow.
-- No check at all takes every name already. A second run finds the name there and changes nothing.
do $$
declare
  kinds text[];
  def text;
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def from pg_constraint c
   where c.conrelid = 'public.transactional_messages'::regclass and c.conname = 'transactional_messages_kind_check';
  if def is null or position('''upgrade_welcome''' in def) > 0 then return; end if;
  kinds := array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]) || array['upgrade_welcome'];
  select string_agg(quote_literal(k), ', ' order by k) into quoted from (select distinct unnest(kinds) as k) x;
  execute 'alter table transactional_messages drop constraint if exists transactional_messages_kind_check';
  execute 'alter table transactional_messages add ' || 'constraint transactional_messages_kind_check check (kind in (' || quoted || '))';
end $$;
