-- Cutover billing: membership frequency, manual payment, and one merchant per school.
-- Local tests apply crm/migrations/022_billing_cadence_cutover.sql.
-- The ordered Supabase copy is 20261130000022_billing_cadence_cutover.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

-- New plan intervals. Imported memberships store the same values on
-- memberships.billing_cadence. The name rule stays a default for plans
-- created in the CRM with no interval of their own.
alter type plan_interval add value if not exists 'weekly';
alter type plan_interval add value if not exists 'every_2_weeks';
alter type plan_interval add value if not exists 'every_6_months';
alter type plan_interval add value if not exists 'yearly';

alter table memberships add column if not exists billing_cadence text;
alter table memberships drop constraint if exists memberships_billing_cadence_chk;
alter table memberships add constraint memberships_billing_cadence_chk
  check (
    billing_cadence is null
    or billing_cadence in (
      'weekly', 'every_2_weeks', 'every_4_weeks', 'monthly',
      'every_6_months', 'yearly', 'prepaid_term'
    )
  );

comment on column memberships.billing_cadence is
  'GymDesk frequency for an imported membership. Null on a plan created in the CRM, which still uses the Mini-Tigers / grandfathered / every-4-weeks default.';

alter table memberships add column if not exists manual_payment boolean not null default false;
alter table memberships add column if not exists last_paid_on date;

comment on column memberships.manual_payment is
  'Cash, check, or other non-card tuition. Left out of auto-draft and listed for staff.';

comment on column memberships.last_paid_on is
  'Last GymDesk tuition charge. The first CRM draft is one interval after this date, on or after 2027-01-01.';

-- A member can keep more than one plan at a school (add-ons).
drop index if exists memberships_gymdesk_loc_idx;
create unique index if not exists memberships_gymdesk_loc_plan_idx
  on memberships (location_id, gymdesk_member_id, plan_id)
  where gymdesk_member_id is not null;

-- Each school drafts on its own Authorize.net merchant.
-- DeForest and Go Ninja do not use Waunakee's account.
update merchant_routes
   set merchant_location_id = location_id,
       note = 'Own Authorize.net merchant. Not rolled into another school.'
 where location_id in ('waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV');
