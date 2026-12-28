-- Undo 263 only while nobody has used split payments. Every bill, payment, and saved card stays.

do $$
begin
  if exists (select 1 from crm_feature_flags where key = 'split_payments' and enabled) then
    raise exception 'Keep 263. Split payments are turned on.';
  end if;
  if to_regclass('payment_splits') is not null then
    if exists (select 1 from payment_splits) then raise exception 'Keep 263. A split is already saved.'; end if;
  end if;
  if to_regclass('payer_payment_methods') is not null then
    if exists (select 1 from payer_payment_methods) then raise exception 'Keep 263. A saved card already belongs to one parent.'; end if;
  end if;
  if exists (select 1 from payment_profiles where family_id is null) then
    raise exception 'Keep 263. A saved card has no family.';
  end if;
  if exists (select 1 from recurring_billing_items where status = 'split') then
    raise exception 'Keep 263. A bill is split.';
  end if;
end $$;

drop trigger if exists recurring_items_split_guard on recurring_billing_items;
drop function if exists refuse_whole_bill_when_split();

alter table manual_payments drop column if exists billing_share_id;
alter table manual_payments drop column if exists payer_guardian_id;
alter table manual_payments drop column if exists split_covers;
alter table recurring_billing_items drop column if exists payer_guardian_id;
alter table pro_shop_orders drop column if exists payer_guardian_id;
alter table event_orders drop column if exists payer_guardian_id;
alter table message_threads drop column if exists guardian_id;
alter table member_contacts drop column if exists added_by_guardian_id;
alter table view_as_sessions drop column if exists guardian_id;
alter table guardians drop column if exists second_contact_moved_to;

drop table if exists recurring_billing_shares;
drop table if exists payer_payment_methods;
drop table if exists split_setup_links;
drop table if exists split_agreements;
drop table if exists payment_split_payers;
drop table if exists payment_splits;

alter table payment_profiles alter column family_id set not null;

-- The list of statuses that 171 wrote.
alter table recurring_billing_items drop constraint if exists recurring_items_status_or_split_check;
alter table recurring_billing_items drop constraint if exists recurring_billing_items_status_check;
alter table recurring_billing_items add constraint recurring_billing_items_status_check check (status in (
  'planned', 'charged', 'declined', 'skipped', 'missing_profile', 'error', 'unconfirmed', 'settled', 'waived'
));

delete from crm_feature_flags where key = 'split_payments';

-- Without split_payments, and with every other name it allowed or that is stored.
do $$
declare
  def text;
  keys text[] := array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign'];
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags' and t.relnamespace = 'public'::regnamespace and c.conname = 'crm_feature_flags_key_check';
  if def is not null then keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]); end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  select string_agg(distinct quote_literal(k), ', ') into quoted from unnest(keys) as k where k <> 'split_payments';
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;
