-- Go Ninja party confirmation and reminder emails to the host.
--
-- Numbered 317. Latest file on main before this change is 316.
-- Additive and idempotent. Safe to re-run. Sends nothing.
-- Do not apply this file to a live database from this pull request.
--
-- The master switch is crm_feature_flags.party_host_emails and starts off.
-- party_message_settings.cutoff_at starts empty: while it is empty, nothing is sent.
-- party_message_sends records each send, unique on booking and template kind.
-- party_settings.invitation_url is the printable invitation for that school.
-- Waunakee keeps the invitation already used in the old party copy.
-- Verona uses its own Drive invitation. The Verona street address stays Clarity Street.
-- Undo: migrations/undo/317_party_host_emails.sql.

do $$
declare
  keys text[];
  def text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  keys := keys || array(select (regexp_matches(coalesce(def, ''), '''([a-z0-9_]+)''', 'g'))[1])
    || array['party_host_emails'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('party_host_emails', false, 'Go Ninja party confirmation and reminder emails to the host. Off until the owner turns it on.')
on conflict (key) do nothing;

create table if not exists party_message_settings (
  id smallint primary key default 1 check (id = 1),
  cutoff_at timestamptz,
  reminder_hour integer not null default 9 check (reminder_hour between 0 and 23),
  reminder_minute integer not null default 0 check (reminder_minute between 0 and 59),
  updated_at timestamptz not null default now()
);

insert into party_message_settings (id) values (1) on conflict (id) do nothing;

comment on table party_message_settings is
  'One row. cutoff_at is the first booking time that may get a confirmation or reminder. Empty means send nothing. Reminders go out at reminder_hour:reminder_minute in America/Chicago.';
comment on column party_message_settings.cutoff_at is
  'Bookings created before this time get no confirmation and no reminder. Empty means send nothing.';

alter table party_settings add column if not exists invitation_url text;

comment on column party_settings.invitation_url is
  'Printable birthday invitation for this school. Waunakee and Verona each have their own Drive file.';

update party_settings
   set invitation_url = 'https://drive.google.com/file/d/1JPCpdfl21qi1rNHj__8EYjV3h9IHda1M/view?usp=drivesdk'
 where location_id = 'goninjaW'
   and (invitation_url is null or invitation_url = '');

update party_settings
   set invitation_url = 'https://drive.google.com/file/d/1_i2CJNmIvNDGVWpAWCypOWxHUyTn2sVp/view?usp=drivesdk'
 where location_id = 'goninjaV'
   and (invitation_url is null or invitation_url = '');

create table if not exists party_message_sends (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references party_bookings (id),
  kind text not null check (kind in ('confirmation', 'reminder_7d', 'reminder_1d')),
  status text not null check (status in ('claimed', 'sent', 'failed', 'skipped')),
  reason text,
  claimed_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (booking_id, kind)
);

create index if not exists party_message_sends_status_idx on party_message_sends (status, claimed_at);

comment on table party_message_sends is
  'One row for each host email. The unique booking and kind claim is taken before the mail service is asked, so a retry cannot send twice.';

alter table party_message_settings enable row level security;
alter table party_message_sends enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_owner') then
    execute 'alter table party_message_settings owner to crm_owner';
    execute 'alter table party_message_sends owner to crm_owner';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on party_message_settings, party_message_sends from anon, authenticated';
  end if;
end $$;
