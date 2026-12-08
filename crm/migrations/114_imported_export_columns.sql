-- Full GymDesk export columns. Additive. Idempotent.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging.

alter table imported_payments add column if not exists scheduled_on date;
alter table imported_payments add column if not exists invoice_ref text;
alter table imported_payments add column if not exists tax_cents integer;
alter table imported_payments add column if not exists fee_cents integer;
alter table imported_payments add column if not exists total_cents integer;
alter table imported_payments add column if not exists refunded_cents integer;
alter table imported_payments add column if not exists payment_class text;
alter table imported_payments add column if not exists gateway_txn_ref text;
alter table imported_payments add column if not exists signup_channel text;
alter table imported_payments add column if not exists person_kind text;
alter table imported_payments add column if not exists gymdesk_lead_id text;

alter table imported_bookings add column if not exists class_time time;
alter table imported_bookings add column if not exists instructor text;
alter table imported_bookings add column if not exists booked_at timestamptz;
alter table imported_bookings add column if not exists checked_in boolean;
alter table imported_bookings add column if not exists source text;
alter table imported_bookings add column if not exists person_kind text;

alter table imported_checkins add column if not exists checkin_time time;
alter table imported_checkins add column if not exists rank_level text;
alter table imported_checkins add column if not exists person_kind text;
alter table imported_checkins add column if not exists gymdesk_lead_id text;
alter table imported_checkins alter column member_id drop not null;

alter table imported_former_checkins add column if not exists checkin_time time;
alter table imported_former_checkins add column if not exists rank_level text;
alter table imported_former_checkins add column if not exists person_kind text;

alter table imported_leads add column if not exists phone text;
alter table imported_leads add column if not exists dob date;
alter table imported_leads add column if not exists joined_on date;
alter table imported_leads add column if not exists notes text;
alter table imported_leads add column if not exists contacts text;
alter table imported_leads add column if not exists guardian_first text;
alter table imported_leads add column if not exists guardian_last text;
alter table imported_leads add column if not exists program_interest text;
alter table imported_leads add column if not exists gymdesk_status text;
alter table imported_leads add column if not exists attribution jsonb;

alter table imported_pro_shop_sales add column if not exists channel text;
alter table imported_pro_shop_sales add column if not exists tax_cents integer;
alter table imported_pro_shop_sales add column if not exists fee_cents integer;
alter table imported_pro_shop_sales add column if not exists total_cents integer;
