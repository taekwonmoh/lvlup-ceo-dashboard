-- Pass-through processing fees, from GymDesk's Waunakee Billing Settings.
--
-- CONFIRMED for Waunakee: card 2.90% (290 basis points) and bank/eCheck debit
-- 0.80% (80 basis points). Both are a percent of the charge. There is no flat
-- add-on (card_fee_fixed_cents and ach_fee_cents stay 0).
--
-- NOT YET CONFIRMED: East Madison, Verona, DeForest, Go Ninja Waunakee, and
-- Go Ninja Verona use these same numbers until each school's GymDesk billing
-- settings are confirmed. Do not treat this copy as those schools' own rates.
--
-- Does not enable charging. live_billing_enabled stays false. environment stays
-- sandbox. Does not store a card or bank number.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table merchant_accounts add column if not exists ach_fee_bps integer not null default 80;
alter table merchant_accounts drop constraint if exists merchant_accounts_ach_fee_bps_chk;
alter table merchant_accounts add constraint merchant_accounts_ach_fee_bps_chk
  check (ach_fee_bps between 0 and 10000);

alter table merchant_accounts alter column pass_through set default true;
alter table merchant_accounts alter column card_fee_bps set default 290;
alter table merchant_accounts alter column card_fee_fixed_cents set default 0;
alter table merchant_accounts alter column ach_fee_bps set default 80;
alter table merchant_accounts alter column ach_fee_cents set default 0;

comment on column merchant_accounts.pass_through is
  'When true, card_fee_bps / ach_fee_bps are added to the charge. Default on. Waunakee is confirmed at 2.90% card and 0.80% bank/eCheck. The other five schools copy those rates until confirmed.';

comment on column merchant_accounts.ach_fee_bps is
  'Bank/eCheck debit fee in basis points (80 = 0.80% of the charge). No flat add-on; ach_fee_cents stays 0. Waunakee GymDesk Billing Settings. Other schools are unconfirmed copies.';

-- Every school gets the Waunakee schedule. New rows pick up the column defaults.
-- Existing rows are overwritten so a school created earlier at 0 does not stay at 0.
insert into merchant_accounts (
  location_id, label, environment, live_billing_enabled, billing_paused,
  pass_through, card_fee_bps, card_fee_fixed_cents, ach_fee_bps, ach_fee_cents
)
select l.id, l.name, 'sandbox', false, false, true, 290, 0, 80, 0
from locations l
where l.id in ('waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV')
on conflict (location_id) do update set
  pass_through = true,
  card_fee_bps = 290,
  card_fee_fixed_cents = 0,
  ach_fee_bps = 80,
  ach_fee_cents = 0;

update merchant_accounts
set pass_through = true,
    card_fee_bps = 290,
    card_fee_fixed_cents = 0,
    ach_fee_bps = 80,
    ach_fee_cents = 0
where location_id in ('waunakee', 'eastmad', 'verona', 'deforest', 'goninjaW', 'goninjaV');
