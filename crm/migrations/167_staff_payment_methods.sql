-- Staff payment methods: public Accept.js client key + masked last-4.
--
-- Numbered 167. Latest file on main before this change is 166.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Do not apply this file to a live database from this pull request.
-- Do not apply it to Supabase project ywyvprxxtbosdfsydhrg
-- or xxyndswrierztzdbjvrd.
--
-- client_key is the public Authorize.net Accept.js Client Key. It is not a
-- secret and is never a Transaction Key. Transaction Keys stay in Worker
-- secrets. last4 is four digits only — a full card or bank number is never
-- stored. No new Worker text binding is required.

alter table merchant_accounts add column if not exists client_key text;

comment on column merchant_accounts.client_key is
  'Public Authorize.net Accept.js Client Key for this merchant account. Safe to return to the browser. Never a Transaction Key. Empty until an admin pastes the key from the Authorize.net merchant interface.';

alter table payment_profiles add column if not exists last4 text;

alter table payment_profiles drop constraint if exists payment_profiles_last4_chk;
alter table payment_profiles add constraint payment_profiles_last4_chk
  check (last4 is null or last4 ~ '^[0-9]{4}$');

comment on column payment_profiles.last4 is
  'Masked last four digits of the card or bank account, copied from the gateway after vaulting. Never a full number.';
