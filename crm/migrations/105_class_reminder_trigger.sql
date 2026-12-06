-- Class-reminder automation trigger.
--
-- Adds the 'class_reminder' trigger to the automation workflow catalog (fired by the
-- class-reminder scan ahead of a class a member is booked into), following migration 101's
-- pattern: widen the trigger_type CHECK, then seed the workflow. The workflow is DEFINABLE
-- and disabled + dry_run by default — nothing is sent; delivery stays gated by
-- AUTOMATION_DELIVERY_ENABLED on the engine's run path.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

do $$
declare cname text;
begin
  for cname in
    select c.conname from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    where t.relname = 'automation_workflows' and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%trigger_type%'
  loop
    execute format('alter table public.automation_workflows drop constraint %I', cname);
  end loop;
end $$;

alter table automation_workflows add constraint automation_workflows_trigger_type_chk
  check (trigger_type in (
    'membership_start', 'new_booking', 'manual', 'new_lead',
    'booking_no_show', 'promotion', 'absence', 'member_frozen',
    'form_submitted', 'booking_cancelled', 'lead_invite_accepted',
    'birthday', 'anniversary', 'membership_ending', 'payment_failed',
    'class_reminder'
  ));

-- Seed the class_reminder workflow (generated from crm/src/automation-catalog.ts).
insert into automation_workflows (code, category, brand, name, trigger_type, trigger_rules, exit_conditions) values (
  'class_reminder', 'BOOK', 'shared', 'Upcoming class reminder', 'class_reminder',
  $crm${}$crm$::jsonb,
  $crm$[]$crm$::jsonb
);
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's1', 'push', 10, $crm${"title":"Class reminder","body":"See you soon at {location_name}, {first_name}!"}$crm$::jsonb, 's2', null, null
from automation_workflows where code = 'class_reminder';
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's2', 'email', 20, $crm${"subject":"Your class is coming up","body":"Hi {first_name}, this is a reminder about your upcoming class at {location_name}. See you on the mat!"}$crm$::jsonb, null, null, null
from automation_workflows where code = 'class_reminder';
