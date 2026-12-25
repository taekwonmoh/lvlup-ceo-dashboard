-- Daily operations: canceled classes and closed days that can be put back, class credits
-- returned to the right month, one belt promotion record, waiver and reminder switches,
-- and enrollment requests from the public page.
--
-- Numbered 179. Latest file on main before this change is 169 (170-178 belong to
-- sibling branches). Additive and idempotent. Safe to re-run, and safe to apply before
-- the new Worker. Does not charge, send, or delete rows.

-- One class on one day. A canceled class keeps its row so families can see why.
alter table class_sessions add column if not exists cancelled_at timestamptz;
alter table class_sessions add column if not exists cancelled_by text;
alter table class_sessions add column if not exists cancel_reason text;
alter table class_sessions add column if not exists cancelled_closure_id uuid references class_closures (id) on delete set null;
alter table class_sessions add column if not exists desk_edited_at timestamptz;
alter table class_templates add column if not exists desk_edited_at timestamptz;
alter table class_sessions add column if not exists own_capacity boolean not null default false;

comment on column class_sessions.desk_edited_at is
  'Set when staff change or cancel this class here. The GymDesk import leaves the row alone.';
comment on column class_templates.desk_edited_at is
  'Set when staff change this class here. The GymDesk import leaves the row alone.';
comment on column class_sessions.own_capacity is
  'Staff set the number of spots for this day only. A change to every class keeps it.';

-- Which month a class credit came from, and whether it was given back.
alter table bookings add column if not exists credit_ledger_id uuid references session_credit_ledger (id) on delete set null;
alter table bookings add column if not exists credit_returned_at timestamptz;
alter table bookings add column if not exists cancelled_with_class text;
alter table bookings drop constraint if exists bookings_cancelled_with_class_check;
alter table bookings add constraint bookings_cancelled_with_class_check
  check (cancelled_with_class is null or cancelled_with_class in ('booked', 'waitlist'));

comment on column bookings.cancelled_with_class is
  'The status a seat had when the whole class was canceled. Used to put it back.';

-- One promotion per student per testing, event, or desk entry, however often it is saved.
alter table member_rank_events add column if not exists source_ref text;
alter table member_rank_events add column if not exists prior_label text;
create unique index if not exists member_rank_events_source_ref_idx
  on member_rank_events (source_ref) where source_ref is not null;

-- Waivers are checked today. An owner can pause the check here without a deploy, and can
-- decide whether a waiver signed before the current wording (GymDesk, an older version)
-- still counts. Both off keeps the check exactly as it is.
create table if not exists waiver_settings (
  id boolean primary key default true check (id),
  paused boolean not null default false,
  accept_older boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into waiver_settings (id) values (true) on conflict (id) do nothing;
alter table waiver_settings enable row level security;

-- Messages that go out on a timer. Off until an owner turns it on.
create table if not exists message_schedule_settings (
  id boolean primary key default true check (id),
  scheduled_sending boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into message_schedule_settings (id) values (true) on conflict (id) do nothing;
alter table message_schedule_settings enable row level security;

-- A family asked to join on the public page. Staff turn it into a membership. request_key is
-- one student: the texted link's lead and the child, or the website email and the child. A
-- brother or sister is a second request, and a website visitor cannot change a texted one.
create table if not exists enrollment_requests (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  plan_id uuid references plans (id) on delete set null,
  term text not null default 'monthly' check (term in ('monthly', 'prepaid_12mo')),
  lead_id uuid references leads (id) on delete set null,
  guardian_first_name text not null,
  guardian_last_name text not null default '',
  email text not null,
  phone text not null default '',
  children jsonb not null default '[]'::jsonb,
  request_key text not null,
  status text not null default 'new' check (status in ('new', 'enrolled', 'declined')),
  family_id uuid references families (id) on delete set null,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists enrollment_requests_open_idx
  on enrollment_requests (location_id, request_key) where status = 'new';
create index if not exists enrollment_requests_school_idx
  on enrollment_requests (location_id, created_at desc);
alter table enrollment_requests enable row level security;

-- The website's join page lists only these. Every other plan, such as one loaded from GymDesk,
-- stays between the school and the family that has it. Off until an owner turns it on in Settings.
alter table plans add column if not exists public_sale boolean not null default false;
comment on column plans.public_sale is
  'Shown on the website join page, and accepted from it. Never for a grandfathered or $0 plan.';

-- The canceled-class notice staff can choose to send.
alter table outbound_message_log drop constraint if exists outbound_message_log_kind_check;
alter table outbound_message_log add constraint outbound_message_log_kind_check
  check (kind in (
    'receipt', 'payment_failed', 'booking_confirmation', 'trial_confirmation', 'staff_2fa',
    'automation', 'class_reminder', 'dunning_notice', 'camp_confirmation', 'party_confirmation',
    'broadcast', 'waiver_request', 'registration_moved', 'retention_checkin', 'class_change'
  ));

-- Supabase grants public tables to these two roles by default.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on waiver_settings, message_schedule_settings, enrollment_requests from anon, authenticated';
  end if;
end $$;
