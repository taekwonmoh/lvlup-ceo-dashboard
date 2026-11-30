-- Card versus bank auto-draft for GymDesk payment_method_type.
-- Local tests apply crm/migrations/023_autopay_method.sql.
-- The ordered Supabase copy is 20261130000023_autopay_method.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table memberships add column if not exists autopay_method text;
alter table memberships drop constraint if exists memberships_autopay_method_chk;
alter table memberships add constraint memberships_autopay_method_chk
  check (autopay_method is null or autopay_method in ('card', 'bank'));

comment on column memberships.autopay_method is
  'GymDesk auto-draft instrument. card is Payment Card. bank is Bank Account, ACH, or eCheck. Null when manual_payment is true or the row has no payment method. The billing run uses this to choose an Authorize.net CIM payment profile type.';

alter table memberships add column if not exists payment_method_on_file boolean not null default false;

comment on column memberships.payment_method_on_file is
  'True when the GymDesk export says a payment method is on file. For a card or a bank row this follows card_on_file: yes stores true, and no or blank stores false. An explicit no-method flag stores false. A stored bank payment profile is not this column; the billing gate still treats that profile as a method on file.';

comment on column memberships.manual_payment is
  'Cash, check, cheque, or an explicitly manual ACH (ACH manual or manual ACH). Left out of auto-draft. A GymDesk Bank Account, ACH, or eCheck is autopay_method bank, not this flag.';

alter table payment_profiles add column if not exists method_type text;
alter table payment_profiles drop constraint if exists payment_profiles_method_type_chk;
alter table payment_profiles add constraint payment_profiles_method_type_chk
  check (method_type is null or method_type in ('card', 'bank'));

comment on column payment_profiles.method_type is
  'Authorize.net CIM payment profile type. card is a payment card. bank is a stored bank account. Null on rows saved before this distinction. The billing run prefers a profile whose type matches memberships.autopay_method and does not charge a card profile for a bank payer when a type is known.';
