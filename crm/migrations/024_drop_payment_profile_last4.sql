-- Drop stored card last-4. Authorize.net customer and payment profile ids
-- stay the only payment references. Safe on a database that already has
-- payment_profiles: the drop is a no-op when the column is already gone.
-- Also corrects the payment_method_on_file comment for databases that
-- already applied 023.
-- Local tests apply crm/migrations/024_drop_payment_profile_last4.sql.
-- The ordered Supabase copy is 20261130000024_drop_payment_profile_last4.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- Does not enable charging, QuickBooks, delivery, or webhooks.

alter table payment_profiles drop column if exists last4;

comment on column memberships.payment_method_on_file is
  'True when the GymDesk export says a payment method is on file. For a card or a bank row this follows card_on_file: yes stores true, and no or blank stores false. An explicit no-method flag stores false. A stored bank payment profile is not this column; the billing gate still treats that profile as a method on file.';
