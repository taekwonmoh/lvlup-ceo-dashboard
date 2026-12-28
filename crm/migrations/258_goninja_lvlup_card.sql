-- Go Ninja may charge a card the family saved at an LVLUP school, when it has none that works at Go Ninja.
--
-- Numbered 258. Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Apply it BEFORE the new Worker. That Worker reads these columns, and without them it charges
-- nobody at any school. The Worker that is live now never reads any of this, and an
-- item it saves simply has no merchant_location_id: that bill was charged on the school's own account.
-- The switch starts off, so nothing is charged differently until an owner turns it on.

alter table recurring_billing_config add column if not exists goninja_uses_lvlup_card boolean not null default false;
comment on column recurring_billing_config.goninja_uses_lvlup_card is
  'A Go Ninja bill with no usable method at Go Ninja uses the same family''s method at an LVLUP account. Never the other way round.';

alter table recurring_billing_items add column if not exists merchant_location_id text;
comment on column recurring_billing_items.merchant_location_id is
  'The card account this bill was last charged on, saved before the charge. Empty on older bills: then it is the account of the saved method.';

create table if not exists goninja_card_choices (
  family_id uuid not null references families (id) on delete cascade,
  location_id text not null check (location_id in ('goninjaW', 'goninjaV')),
  profile_id uuid not null references payment_profiles (id) on delete cascade,
  chosen_by text not null,
  chosen_at timestamptz not null default now(),
  primary key (family_id, location_id)
);
create index if not exists goninja_card_choices_profile_idx on goninja_card_choices (profile_id);
comment on table goninja_card_choices is
  'Which LVLUP school a person chose to pay for Go Ninja, by the method they picked there. The family''s default at that school is charged, and this very method only while there is none.';

alter table goninja_card_choices enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on goninja_card_choices from anon, authenticated';
  end if;
end $$;
