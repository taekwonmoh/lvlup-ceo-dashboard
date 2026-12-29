-- Undo 279. Every membership, price, bill and payment stays.
-- The Worker from before 279 runs with 279 in place, so going back a Worker does not need this.
-- It stops, and changes nothing, while one of the six switches is on, while an upgrade payment was
-- taken or is being taken, while a family's step down is open, and while a waiting change carries an
-- upgrade, a class access day, the keep the rhythm mark or a tuition promotion. Those are written
-- down nowhere else. The key check on crm_feature_flags stays wide. Safe to run twice.

do $guard$
begin
  if to_regclass('public.crm_feature_flags') is not null then
    if exists (select 1 from crm_feature_flags where enabled and key in
        ('upgrade_flow', 'upgrade_paid_in_full', 'upgrade_step_down', 'upgrade_welcome_email', 'upgrade_lead_approval', 'upgrade_public_terms')) then
      raise exception 'STOP: an upgrade switch is on. Turn all six off first.';
    end if;
  end if;
  if to_regclass('public.membership_upgrade_dues') is not null then
    if exists (select 1 from membership_upgrade_dues where state in ('paid', 'paid_elsewhere', 'charging')) then
      raise exception 'STOP: keep 279. An upgrade payment was taken or is being taken.';
    end if;
  end if;
  if to_regclass('public.membership_step_downs') is not null then
    if exists (select 1 from membership_step_downs where state in ('asked', 'saved')) then
      raise exception 'STOP: keep 279. A family asked to step down and it is not finished.';
    end if;
  end if;
  -- A second run finds no column to ask about.
  if to_regclass('public.membership_transfers') is not null then
    if exists (select 1 from membership_transfers t
                where t.applied_at is null
                  and (to_jsonb(t)->>'upgrade_id' is not null
                    or to_jsonb(t)->>'access_on' is not null
                    or coalesce((to_jsonb(t)->>'keep_rhythm')::boolean, false)
                    or coalesce((to_jsonb(t)->>'keep_old_bills')::int, 0) > 0)) then
      raise exception 'STOP: keep 279. A waiting change carries an upgrade, a class access day or a promotion.';
    end if;
  end if;
end $guard$;

drop table if exists membership_step_downs;
drop table if exists membership_upgrade_dues;
drop table if exists membership_upgrades;
alter table if exists membership_transfers drop constraint if exists membership_transfers_keep_old_bills_check;
alter table if exists membership_transfers drop column if exists upgrade_id;
alter table if exists membership_transfers drop column if exists keep_rhythm;
alter table if exists membership_transfers drop column if exists keep_old_bills;
alter table if exists membership_transfers drop column if exists access_on;
delete from crm_feature_flags where key in
  ('upgrade_flow', 'upgrade_paid_in_full', 'upgrade_step_down', 'upgrade_welcome_email', 'upgrade_lead_approval', 'upgrade_public_terms');
