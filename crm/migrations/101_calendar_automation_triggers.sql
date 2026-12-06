-- Calendar / date-anchored automation triggers + a dunning trigger.
--
-- Adds four trigger types to the automation workflow catalog — birthday, anniversary,
-- membership_ending (fired by the daily calendar scan) and payment_failed (dunning) — so
-- GymDesk-style automations can be defined in our engine. Follows migration 010's pattern:
-- widen the trigger_type CHECK, then seed the new workflows. These workflows are DEFINABLE
-- and DISABLED by default (enabled=false, dry_run=true) — nothing is sent or charged;
-- delivery stays gated by AUTOMATION_DELIVERY_ENABLED on the engine's run path.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

-- Widen the trigger_type CHECK to include the four new triggers (drop any existing variant
-- by definition first, like migration 010).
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
    'birthday', 'anniversary', 'membership_ending', 'payment_failed'
  ));

-- Seed the four new workflows (generated from crm/src/automation-catalog.ts).
insert into automation_workflows (code, category, brand, name, trigger_type, trigger_rules, exit_conditions) values (
  'cal_birthday', 'RET', 'shared', 'Birthday', 'birthday',
  $crm${}$crm$::jsonb,
  $crm$[]$crm$::jsonb
);
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's1', 'email', 10, $crm${"subject":"Happy birthday, {first_name}!","body":"Happy birthday from everyone at {location_name}, {first_name}!"}$crm$::jsonb, 's2', null, null
from automation_workflows where code = 'cal_birthday';
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's2', 'task', 20, $crm${"title":"Wish them in person","body":"Say happy birthday to {first_name} at their next class."}$crm$::jsonb, null, null, null
from automation_workflows where code = 'cal_birthday';
insert into automation_workflows (code, category, brand, name, trigger_type, trigger_rules, exit_conditions) values (
  'cal_anniversary', 'RET', 'shared', 'Membership anniversary', 'anniversary',
  $crm${}$crm$::jsonb,
  $crm$[]$crm$::jsonb
);
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's1', 'email', 10, $crm${"subject":"Your training anniversary","body":"Thanks for training with {location_name}, {first_name}!"}$crm$::jsonb, null, null, null
from automation_workflows where code = 'cal_anniversary';
insert into automation_workflows (code, category, brand, name, trigger_type, trigger_rules, exit_conditions) values (
  'cal_membership_ending', 'RET', 'shared', 'Membership expiring', 'membership_ending',
  $crm${}$crm$::jsonb,
  $crm$[]$crm$::jsonb
);
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's1', 'email', 10, $crm${"subject":"Your membership is ending soon","body":"Hi {first_name}, your membership at {location_name} is ending soon — let us know if you want to renew."}$crm$::jsonb, 's2', null, null
from automation_workflows where code = 'cal_membership_ending';
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's2', 'task', 20, $crm${"title":"Offer a renewal","body":"Reach out to {first_name} about renewing at {location_name}."}$crm$::jsonb, null, null, null
from automation_workflows where code = 'cal_membership_ending';
insert into automation_workflows (code, category, brand, name, trigger_type, trigger_rules, exit_conditions) values (
  'bill_payment_failed', 'RET', 'shared', 'Payment failed', 'payment_failed',
  $crm${}$crm$::jsonb,
  $crm$[]$crm$::jsonb
);
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's1', 'email', 10, $crm${"subject":"We could not process your payment","body":"Hi {first_name}, a payment at {location_name} did not go through. Please update your card."}$crm$::jsonb, 's2', null, null
from automation_workflows where code = 'bill_payment_failed';
insert into automation_steps (workflow_id, step_key, step_type, sort_order, config, next_step_key, branch_yes_key, branch_no_key)
select id, 's2', 'task', 20, $crm${"title":"Follow up on a failed payment","body":"Call {first_name} about the failed payment at {location_name}."}$crm$::jsonb, null, null, null
from automation_workflows where code = 'bill_payment_failed';
