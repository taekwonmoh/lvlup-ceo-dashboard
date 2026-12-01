-- Class scheduler: recurrence, membership gates, rank credits, closures.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or belfzlyvgjheudxhviyt, or to any other live database.
-- Local tests may apply crm/migrations/025_class_scheduler.sql.
-- No card data. No phone numbers. No live charges. No message delivery.
-- CLASS_SCHEDULER_ENABLED stays off. These tables are not written by the preview.

alter table class_templates add column if not exists weekdays smallint[];
alter table class_templates add column if not exists starts_on date;
alter table class_templates add column if not exists ends_on date;
alter table class_templates add column if not exists instructors text[] not null default '{}';
alter table class_templates add column if not exists waitlist_capacity integer not null default 0;
alter table class_templates add column if not exists age_min integer;
alter table class_templates add column if not exists age_max integer;
alter table class_templates add column if not exists credit_weight numeric(4,2) not null default 1;
alter table class_templates add column if not exists credit_program text;
alter table class_templates add column if not exists fee_mode text not null default 'free';
alter table class_templates add column if not exists price_cents integer not null default 0;
alter table class_templates add column if not exists drop_in_cents integer;
alter table class_templates add column if not exists book_open_hours integer not null default 168;
alter table class_templates add column if not exists book_close_min integer not null default 0;
alter table class_templates add column if not exists cancel_cutoff_min integer not null default 120;
alter table class_templates add column if not exists session_kind text not null default 'class';
alter table class_templates add column if not exists plan_codes text[] not null default '{}';
alter table class_templates add column if not exists week_of_month smallint;
alter table class_templates add column if not exists visibility text not null default 'members';

update class_templates
set weekdays = array[weekday]
where weekdays is null and weekday is not null;

alter table class_templates drop constraint if exists class_templates_fee_mode_chk;
alter table class_templates add constraint class_templates_fee_mode_chk
  check (fee_mode in ('free', 'charge_everyone', 'members_free'));
alter table class_templates drop constraint if exists class_templates_kind_chk;
alter table class_templates add constraint class_templates_kind_chk
  check (session_kind in ('class', 'private', 'belt_test', 'seminar', 'open_mat', 'clinic'));
alter table class_templates drop constraint if exists class_templates_visibility_chk;
alter table class_templates add constraint class_templates_visibility_chk
  check (visibility in ('members', 'staff', 'visitors'));
alter table class_templates drop constraint if exists class_templates_credit_chk;
alter table class_templates add constraint class_templates_credit_chk
  check (credit_weight >= 0 and credit_weight <= 10);
alter table class_templates drop constraint if exists class_templates_window_chk;
alter table class_templates add constraint class_templates_window_chk
  check (book_open_hours >= 0 and book_close_min >= 0 and cancel_cutoff_min >= 0 and waitlist_capacity >= 0);
alter table class_templates drop constraint if exists class_templates_price_chk;
alter table class_templates add constraint class_templates_price_chk
  check (price_cents >= 0 and (drop_in_cents is null or drop_in_cents >= 0));
alter table class_templates drop constraint if exists class_templates_dates_chk;
alter table class_templates add constraint class_templates_dates_chk
  check (ends_on is null or starts_on is null or ends_on >= starts_on);

alter table class_sessions add column if not exists occurrence_on date;
alter table class_sessions add column if not exists credit_weight numeric(4,2);
alter table class_sessions add column if not exists credit_program text;
alter table class_sessions add column if not exists detached boolean not null default false;
alter table class_sessions add column if not exists substitute_instructor text;
alter table class_sessions add column if not exists bookings_policy text;
alter table class_sessions add column if not exists fee_mode text;
alter table class_sessions add column if not exists price_cents integer;
alter table class_sessions add column if not exists drop_in_cents integer;
alter table class_sessions add column if not exists session_kind text;
alter table class_sessions add column if not exists book_open_hours integer;
alter table class_sessions add column if not exists book_close_min integer;
alter table class_sessions add column if not exists cancel_cutoff_min integer;

alter table class_sessions drop constraint if exists class_sessions_bookings_policy_chk;
alter table class_sessions add constraint class_sessions_bookings_policy_chk
  check (bookings_policy is null or bookings_policy in ('keep', 'cancel'));
alter table class_sessions drop constraint if exists class_sessions_credit_chk;
alter table class_sessions add constraint class_sessions_credit_chk
  check (credit_weight is null or (credit_weight >= 0 and credit_weight <= 10));

comment on column class_templates.credit_weight is
  'Rank credits one check-in is worth. 1 is a regular class, 2 a double, 0.5 an open mat, 0 a seminar or belt test.';
comment on column class_templates.plan_codes is
  'Membership plan codes that may book when access is limited to plans. Empty means the program gate is used.';
comment on column class_sessions.bookings_policy is
  'When a closure cancels the session: keep leaves bookings, cancel drops them.';

alter table bookings drop constraint if exists bookings_status_chk;
alter table bookings add constraint bookings_status_chk
  check (status in ('booked', 'waitlist', 'cancelled', 'no_show', 'released', 'late_cancel'));
alter table bookings add column if not exists override_reason text;
alter table bookings add column if not exists counts_toward_rank boolean;
alter table bookings drop constraint if exists bookings_override_reason_chk;
alter table bookings add constraint bookings_override_reason_chk
  check (
    override_reason is null
    or (char_length(override_reason) between 3 and 200 and override_reason !~* 'tel:' and override_reason !~* 'sms:')
  );

alter table attendance add column if not exists credit_weight numeric(4,2);
alter table attendance add column if not exists counts_toward_rank boolean;
alter table attendance drop constraint if exists attendance_credit_chk;
alter table attendance add constraint attendance_credit_chk
  check (credit_weight is null or (credit_weight >= 0 and credit_weight <= 10));

create table if not exists class_closures (
  id uuid primary key default gen_random_uuid(),
  location_id text references locations (id),
  template_id uuid references class_templates (id) on delete cascade,
  closed_on date not null,
  bookings_policy text not null check (bookings_policy in ('keep', 'cancel')),
  note text,
  created_at timestamptz not null default now(),
  check (note is null or (char_length(note) <= 500 and note !~* 'tel:' and note !~* 'sms:'))
);

create index if not exists class_closures_day_idx on class_closures (closed_on, location_id);

comment on table class_closures is
  'A holiday or a cancelled class. template_id null closes the day. location_id null closes every school.';

create table if not exists class_series_edits (
  id uuid primary key default gen_random_uuid(),
  template_id uuid not null references class_templates (id) on delete cascade,
  occurrence_on date not null,
  scope text not null check (scope in ('one', 'future')),
  patch jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  check (jsonb_typeof(patch) = 'object'),
  check (patch::text !~* 'tel:' and patch::text !~* 'sms:')
);

create index if not exists class_series_edits_template_idx
  on class_series_edits (template_id, occurrence_on);

comment on table class_series_edits is
  'scope one changes a single day. scope future changes that day and every later day in the series.';

create table if not exists plan_booking_limits (
  plan_code text not null,
  period text not null check (period in ('week', 'month')),
  max_bookings integer not null check (max_bookings > 0),
  primary key (plan_code, period)
);

comment on table plan_booking_limits is
  '1X or 2X plans. A missing row means the plan is unlimited. Late cancels and no-shows still count.';

insert into plan_booking_limits (plan_code, period, max_bookings) values
  ('mini-1x', 'week', 1),
  ('tigers-2x', 'week', 2),
  ('fitboxing', 'week', 1),
  ('fitboxing-2x', 'week', 2)
on conflict do nothing;

create table if not exists rank_credit_rules (
  program_code text not null,
  rank_key text not null,
  min_credits numeric(6,2) not null check (min_credits >= 0),
  min_days integer not null check (min_days >= 0),
  primary key (program_code, rank_key)
);

comment on table rank_credit_rules is
  'Credits and days since the last promotion. program_code matches the rank ladder (mini_tiger, tiger, songahm, goninja), not the older programs.code names. Counting starts at membership start and skips trial visits.';

insert into rank_credit_rules (program_code, rank_key, min_credits, min_days) values
  ('mini_tiger', 'white', 12, 60),
  ('tiger', 'white', 12, 60),
  ('songahm', 'yellow', 24, 90),
  ('songahm', 'green', 24, 90),
  ('songahm', 'black', 36, 120),
  ('goninja', 'white', 12, 60)
on conflict do nothing;

alter table class_closures enable row level security;
alter table class_series_edits enable row level security;
alter table plan_booking_limits enable row level security;
alter table rank_credit_rules enable row level security;

drop policy if exists class_closures_select on class_closures;
create policy class_closures_select on class_closures
  for select to crm_app
  using (location_id is null or crm_private.staff_at(location_id));

drop policy if exists class_closures_write on class_closures;
create policy class_closures_write on class_closures
  for all to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'ops')
      and (location_id is null or location_id = any (crm_private.actor_locations()))
    )
  )
  with check (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'ops')
      and (location_id is null or location_id = any (crm_private.actor_locations()))
    )
  );

drop policy if exists class_series_edits_select on class_series_edits;
create policy class_series_edits_select on class_series_edits
  for select to crm_app
  using (
    exists (
      select 1 from class_templates t
      where t.id = class_series_edits.template_id
        and crm_private.staff_at(t.location_id)
    )
  );

drop policy if exists class_series_edits_write on class_series_edits;
create policy class_series_edits_write on class_series_edits
  for all to crm_app
  using (
    exists (
      select 1 from class_templates t
      where t.id = class_series_edits.template_id
        and (
          (select crm_private.actor_role()) = 'owner'
          or (
            (select crm_private.actor_role()) in ('school_lead', 'ops')
            and t.location_id = any (crm_private.actor_locations())
          )
        )
    )
  )
  with check (
    exists (
      select 1 from class_templates t
      where t.id = class_series_edits.template_id
        and (
          (select crm_private.actor_role()) = 'owner'
          or (
            (select crm_private.actor_role()) in ('school_lead', 'ops')
            and t.location_id = any (crm_private.actor_locations())
          )
        )
    )
  );

drop policy if exists plan_booking_limits_select on plan_booking_limits;
create policy plan_booking_limits_select on plan_booking_limits
  for select to crm_app
  using ((select crm_private.actor_role()) is not null);

drop policy if exists rank_credit_rules_select on rank_credit_rules;
create policy rank_credit_rules_select on rank_credit_rules
  for select to crm_app
  using ((select crm_private.actor_role()) is not null);

do $$ begin
  execute 'grant select, insert, update, delete on class_closures, class_series_edits to crm_app';
  execute 'grant select on plan_booking_limits, rank_credit_rules to crm_app';
exception when undefined_object then null;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on class_closures, class_series_edits, plan_booking_limits, rank_credit_rules from anon, authenticated';
  end if;
end $$;
