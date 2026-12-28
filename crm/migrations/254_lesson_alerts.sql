-- Tell the instructor when a private lesson is booked, moved, or canceled, and remind them the evening before.
-- Off until an owner turns crm_feature_flags.lesson_alerts on.
--
-- Numbered 254. 252 is the short party links and 253 is taken by another branch.
--
-- Additive. Sends nothing. No trigger, and no change to events, sign-ups, or instructors, so the
-- Worker that is live now does not see it. The 5 minute job compares the lessons on the calendar with
-- lesson_alert_state (what each instructor was last told) and writes the messages to lesson_alert_outbox
-- in the same transaction.
--
-- Families can never read these tables. The mobile number is only here, never on
-- private_lesson_instructors, which the family pages read.
--
-- Both name checks are widened, never narrowed: every name they already allow stays.

do $$
declare
  part record;
  names text[];
  def text;
begin
  for part in select * from (values
      ('crm_feature_flags', 'key', 'crm_feature_flags_key_check', 'lesson_alerts'),
      ('outbound_message_log', 'kind', 'outbound_message_log_kind_check', 'lesson_alert')
    ) as v(tbl, col, chk, added)
  loop
    execute format('select coalesce(array_agg(distinct %I::text), ''{}'') from %I', part.col, part.tbl) into names;
    select pg_get_constraintdef(c.oid) into def
      from pg_constraint c
      join pg_class t on t.oid = c.conrelid
     where t.relname = part.tbl
       and t.relnamespace = 'public'::regnamespace
       and c.conname = part.chk;
    if def is null then
      raise exception '254 stops: % is missing on %.', part.chk, part.tbl;
    end if;
    names := names || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
    -- A second run finds the name already there and leaves the check alone.
    if def like '%''' || part.added || '''%' then continue; end if;
    names := array(select distinct k from unnest(names || part.added) as k order by 1);
    execute format('alter table %I drop constraint %I', part.tbl, part.chk);
    execute format('alter table %I add constraint %I check (%I in (%s))', part.tbl, part.chk, part.col,
      (select string_agg(quote_literal(k), ', ' order by k) from unnest(names) as k));
  end loop;
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('lesson_alerts', false, 'Messages to private lesson instructors stay off until an owner turns them on.')
on conflict (key) do nothing;

-- How to reach one instructor. The email is the one on their staff login (private_lesson_instructors.staff_user_id).
create table if not exists instructor_alert_contacts (
  instructor_id uuid primary key references private_lesson_instructors (id) on delete cascade,
  mobile text check (mobile ~ '^\+1[2-9][0-9]{9}$'),
  by_email boolean not null default false,
  by_text boolean not null default false,
  updated_by text not null default '',
  updated_at timestamptz not null default now()
);

create index if not exists instructor_alert_contacts_mobile_idx
  on instructor_alert_contacts (mobile) where mobile is not null;

comment on table instructor_alert_contacts is
  'Private. Staff only, and only an owner or a manager. Never read by a family or public page.';

-- One row. It is locked while the job compares, so two runs cannot both write a message.
create table if not exists lesson_alert_settings (
  id boolean primary key default true check (id),
  baseline_at timestamptz,
  changed_by text,
  changed_at timestamptz,
  -- The mark (import_batch) of every GymDesk load the job has seen. Only a new load is taken as already told.
  loads text[] not null default '{}'
);
insert into lesson_alert_settings (id) values (true) on conflict (id) do nothing;

-- What the instructor was last told about one sign-up, by email and by text apart: a text waits for the morning.
create table if not exists lesson_alert_state (
  sign_up text not null,
  channel text not null check (channel in ('email', 'sms')),
  told jsonb,
  seen text,
  seen_at timestamptz,
  since timestamptz,
  batch text not null default '',
  -- On a slot: the "reserved for" name that a sign-up has stood for already.
  used jsonb,
  primary key (sign_up, channel)
);

create table if not exists lesson_alert_outbox (
  id uuid primary key default gen_random_uuid(),
  instructor_id uuid not null references private_lesson_instructors (id) on delete cascade,
  kind text not null check (kind in ('booked', 'moved', 'canceled', 'given_away', 'given_to', 'reminder')),
  channel text not null check (channel in ('email', 'sms')),
  location_id text not null references locations (id),
  subject text not null default '',
  body text not null,
  html text,
  once_key text,
  status text not null default 'waiting'
    check (status in ('waiting', 'sending', 'sent', 'stopped', 'off', 'late', 'failed', 'unclear')),
  reason text,
  attempts integer not null default 0,
  good_until timestamptz not null,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  done_at timestamptz
);

create unique index if not exists lesson_alert_outbox_once_idx
  on lesson_alert_outbox (channel, once_key) where once_key is not null;
create index if not exists lesson_alert_outbox_open_idx
  on lesson_alert_outbox (created_at) where status in ('waiting', 'sending');
create index if not exists lesson_alert_outbox_instructor_idx
  on lesson_alert_outbox (instructor_id, created_at desc);

-- Who was moved off a slot. The job asks for a few slots at a time.
create index if not exists audit_log_moved_off_idx
  on audit_log ((detail->>'fromEventId')) where action = 'registration_moved';

alter table instructor_alert_contacts enable row level security;
alter table lesson_alert_settings enable row level security;
alter table lesson_alert_state enable row level security;
alter table lesson_alert_outbox enable row level security;

-- Supabase grants public tables to these two roles by default.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on instructor_alert_contacts, lesson_alert_settings, lesson_alert_state, lesson_alert_outbox from anon, authenticated';
  end if;
end $$;
