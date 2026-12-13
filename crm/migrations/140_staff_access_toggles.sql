-- Per-person staff access switches.
--
-- Presets only prefill these columns. Each switch stays editable on
-- Admin → Staff access. Schools stay in staff_location_grants.
-- can_finance stays in sync with access_revenue so older finance gates
-- still see the same answer.
--
-- Numbered 140. Additive. Do not apply this file to Supabase project
-- ywyvprxxtbosdfsydhrg or xxyndswrierztzdbjvrd, or to any other live database.
-- Does not deploy. No member contact fields. Nothing here charges.
--
-- access_preset is owner, manager, instructor, or front_desk.
-- Front desk turns on the desk switches (billing, pro shop, events, messaging)
-- and leaves revenue, payroll, reports, and settings off.

alter table staff_users
  add column if not exists access_preset text,
  add column if not exists access_revenue boolean not null default false,
  add column if not exists access_billing boolean not null default false,
  add column if not exists access_payroll boolean not null default false,
  add column if not exists access_reports boolean not null default false,
  add column if not exists access_pos boolean not null default false,
  add column if not exists access_events boolean not null default false,
  add column if not exists access_messaging boolean not null default false,
  add column if not exists access_settings boolean not null default false;

alter table staff_users
  drop constraint if exists staff_users_access_preset_check;

alter table staff_users
  add constraint staff_users_access_preset_check
  check (access_preset is null or access_preset in ('owner', 'manager', 'instructor', 'front_desk'));

-- Owners already on the admin tier keep every switch.
update staff_users
   set access_preset = 'owner',
       access_revenue = true,
       access_billing = true,
       access_payroll = true,
       access_reports = true,
       access_pos = true,
       access_events = true,
       access_messaging = true,
       access_settings = true
 where access_preset is null
   and (firebase_role = 'admin' or dash_role = 'admin');

-- School leads and ops become managers. Revenue follows the finance flag
-- for ops, and is on for a lead (they already open growth).
update staff_users
   set access_preset = 'manager',
       access_revenue = case when dash_role = 'lead' then true else can_finance end,
       access_billing = true,
       access_payroll = true,
       access_reports = true,
       access_pos = true,
       access_events = true,
       access_messaging = true,
       access_settings = false
 where access_preset is null
   and dash_role in ('lead', 'ops');

-- Front desk: full desk, not the owner books.
update staff_users
   set access_preset = 'front_desk',
       access_revenue = can_finance,
       access_billing = true,
       access_payroll = false,
       access_reports = false,
       access_pos = true,
       access_events = true,
       access_messaging = true,
       access_settings = false
 where access_preset is null
   and dash_role = 'frontdesk';

update staff_users
   set can_finance = access_revenue
 where access_preset is not null;
