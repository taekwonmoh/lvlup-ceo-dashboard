-- Takes back 256_family_referrals.sql. Not run by migrate.
-- Refuses while the switch is on. Turn it off in the CRM first: that cancels every free payment that
-- was not used yet. Free payments that were already used stay used, and their credits stay in the
-- family's history. The name of the referral email stays on the list of account emails: it harms nothing.
-- Safe to run twice.

begin;
set local lock_timeout = '5s';

do $$ begin
  if exists (select 1 from crm_feature_flags where key = 'family_referrals' and enabled) then
    raise exception 'Keep 256. Family referral links are on. Turn them off first.';
  end if;
end $$;

do $undo$ begin
  if to_regclass('public.family_referral_payments') is null then return; end if;

  -- Any credit this made that is still not used, whatever left it there.
  with gone as (
    update tuition_credits c
       set voided = true, remaining_cents = 0, voided_at = now(), voided_by = 'undo 256', void_reason = 'Family referral links were taken out.'
      from (select x.id, x.remaining_cents as cents from tuition_credits x join family_referral_payments p on p.credit_id = x.id
             where not x.voided and x.remaining_cents > 0 for update of x) was
     where c.id = was.id
    returning c.id, c.family_id, c.location_id, was.cents
  ), told as (
    insert into tuition_credit_events (credit_id, family_id, action, amount_cents, remaining_cents, actor_email, note)
    select id, family_id, 'voided', -cents, 0, 'undo 256', 'Family referral links were taken out.' from gone
  )
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail)
  select 'undo 256', 'tuition_credit_canceled', 'tuition_credit', id, location_id, jsonb_build_object('amountCents', cents, 'reason', 'Family referral links were taken out.') from gone;

  -- A bill that used one can still give it back later: a waived bill, or a refund. By then nothing here
  -- is left to cancel it, so it comes back ended and lowers no other bill.
  update tuition_credits c set expires_on = current_date - 2
    from family_referral_payments p where p.credit_id = c.id and (c.expires_on is null or c.expires_on > current_date - 2);
end $undo$;

drop table if exists family_referral_changes;
drop table if exists family_referral_payments;
drop table if exists family_referral_awards;
drop table if exists family_referral_settings;

delete from crm_feature_flags where key = 'family_referrals';

-- The switch-name check keeps every other name it allowed and every name stored.
do $$
declare
  def text;
  keys text[];
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags' and t.relnamespace = 'public'::regnamespace and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]) || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  keys := array(select distinct k from unnest(keys) as k where k <> 'family_referrals' order by 1);
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format('alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ' order by k) from unnest(keys) as k));
end $$;

commit;
