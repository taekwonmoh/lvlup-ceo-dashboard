-- DeForest bank/eCheck pass-through is 0%. Confirmed against GymDesk Dec 8, 2026.
--
-- Card stays 2.90% (290 basis points) at all six schools.
-- Bank/eCheck debit stays 0.80% (80 basis points) at Waunakee, East Madison,
-- Verona, Go Ninja Waunakee, and Go Ninja Verona.
-- DeForest's bank/eCheck debit is 0% (0 basis points). There is no flat add-on.
--
-- 113 applied one rate to every school. This file sets DeForest's confirmed
-- bank/eCheck rate. It does not rewrite 113.
-- The column default for ach_fee_bps stays 80, the five-school rate. DeForest
-- is stored as 0 on its own row.
--
-- Does not enable charging. live_billing_enabled stays false. environment stays
-- sandbox. Does not store a card or bank number.
-- Do not apply this file to any live database. Do not deploy it.

insert into merchant_accounts (
  location_id, label, environment, live_billing_enabled, billing_paused,
  pass_through, card_fee_bps, card_fee_fixed_cents, ach_fee_bps, ach_fee_cents
)
select l.id, l.name, 'sandbox', false, false, true, 290, 0, 0, 0
from locations l
where l.id = 'deforest'
on conflict (location_id) do update set
  pass_through = true,
  card_fee_bps = 290,
  card_fee_fixed_cents = 0,
  ach_fee_bps = 0,
  ach_fee_cents = 0;

update merchant_accounts
set pass_through = true,
    card_fee_bps = 290,
    card_fee_fixed_cents = 0,
    ach_fee_bps = 0,
    ach_fee_cents = 0
where location_id = 'deforest';

comment on column merchant_accounts.pass_through is
  'When true, card_fee_bps / ach_fee_bps are added to the charge. Default on. Confirmed against GymDesk Dec 8, 2026: card 2.90% at every school; bank/eCheck 0.80% at Waunakee, East Madison, Verona, Go Ninja Waunakee, and Go Ninja Verona; bank/eCheck 0% at DeForest. No flat add-on.';

comment on column merchant_accounts.ach_fee_bps is
  'Bank/eCheck debit fee in basis points. Confirmed against GymDesk Dec 8, 2026: 80 (0.80%) at Waunakee, East Madison, Verona, Go Ninja Waunakee, and Go Ninja Verona; 0 at DeForest. No flat add-on; ach_fee_cents stays 0. The column default of 80 is the five-school rate.';
