-- Retention Radar: per-school quiet-day thresholds, snooze / dismiss state,
-- and the outreach log staff see on the front-desk queue.
--
-- Numbered 152. 150 is the latest file on main. 151 is reserved for a
-- parallel pull request and is not used here.
--
-- Additive. Does not charge, does not send, and does not remove rows.
-- Apply to the TEST CRM database only when reviewing this change.
-- Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd. Do not deploy.
--
-- Thresholds live in this table so the Worker needs no new text-var binding.
-- Defaults: warning 10 days, urgent 14 days, new-member quiet 7 days,
-- new-member window 30 days, hold-return window 7 days.

create table if not exists retention_radar_config (
  location_id text primary key references locations (id),
  warning_days integer not null default 10 check (warning_days between 3 and 60),
  urgent_days integer not null default 14 check (urgent_days between 4 and 90),
  new_member_quiet_days integer not null default 7 check (new_member_quiet_days between 2 and 30),
  new_member_window_days integer not null default 30 check (new_member_window_days between 7 and 90),
  hold_return_days integer not null default 7 check (hold_return_days between 1 and 30),
  updated_at timestamptz not null default now(),
  check (urgent_days > warning_days)
);

comment on table retention_radar_config is
  'Per-school Retention Radar thresholds. Missing rows use the defaults in the check constraints. Not a Worker binding.';

insert into retention_radar_config (location_id)
select id from locations
on conflict (location_id) do nothing;

create table if not exists retention_radar_cases (
  member_id uuid primary key references members (id),
  location_id text not null references locations (id),
  snoozed_until date,
  snooze_reason text,
  snoozed_at timestamptz,
  dismissed_at timestamptz,
  dismiss_reason text,
  cleared_at timestamptz,
  updated_at timestamptz not null default now(),
  check (snooze_reason is null or char_length(snooze_reason) <= 200),
  check (dismiss_reason is null or char_length(dismiss_reason) <= 200)
);

create index if not exists retention_radar_cases_location_idx
  on retention_radar_cases (location_id, snoozed_until);

comment on table retention_radar_cases is
  'Current snooze or dismiss for one member. A later check-in clears the row. Not a second member record.';

create table if not exists retention_radar_outreach (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id),
  location_id text not null references locations (id),
  kind text not null check (kind in ('note', 'message', 'copy', 'snooze', 'dismiss', 'clear')),
  channel text check (channel is null or channel in ('email', 'sms', 'copy', 'staff')),
  status text not null,
  body text,
  actor_staff_id uuid references staff_users (id),
  created_at timestamptz not null default now(),
  check (body is null or char_length(body) <= 4000),
  check (char_length(status) between 1 and 40)
);

create index if not exists retention_radar_outreach_member_idx
  on retention_radar_outreach (member_id, created_at desc);

comment on table retention_radar_outreach is
  'Retention Radar actions. Notes also write member_notes so the profile shows the same outreach.';

-- The outbound log kind list gains retention_checkin. Delivery stays off.
alter table outbound_message_log drop constraint if exists outbound_message_log_kind_check;

do $$
declare cname text;
begin
  select con.conname into cname
    from pg_constraint con
   where con.conrelid = 'outbound_message_log'::regclass
     and con.contype = 'c'
     and pg_get_constraintdef(con.oid) like '%receipt%'
     and pg_get_constraintdef(con.oid) like '%staff_2fa%'
   limit 1;
  if cname is not null then
    execute format('alter table outbound_message_log drop constraint %I', cname);
  end if;
end $$;

alter table outbound_message_log add constraint outbound_message_log_kind_check
  check (kind in (
    'receipt', 'payment_failed', 'booking_confirmation', 'trial_confirmation', 'staff_2fa',
    'automation', 'class_reminder', 'dunning_notice', 'camp_confirmation', 'party_confirmation',
    'broadcast', 'waiver_request', 'registration_moved', 'retention_checkin'
  ));

alter table retention_radar_config enable row level security;
alter table retention_radar_cases enable row level security;
alter table retention_radar_outreach enable row level security;

revoke all on table retention_radar_config from anon, authenticated;
revoke all on table retention_radar_cases from anon, authenticated;
revoke all on table retention_radar_outreach from anon, authenticated;
