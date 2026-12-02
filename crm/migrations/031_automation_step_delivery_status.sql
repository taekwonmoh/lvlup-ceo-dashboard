-- com-connect: wire the automation sequences to the live email/SMS choke points.
--
-- Until now an automation_step_runs row could only be 'dry_run' (migration 007).
-- With delivery wired, a message step records its real outcome once the shared gate
-- (AUTOMATION_DELIVERY_ENABLED=1) AND concrete senders are in play:
--   * 'sent'      — handed to the provider, provider message id captured;
--   * 'delivered' — reserved for a later delivery-receipt webhook (com-consent);
--   * 'skipped'   — no deliverable contact for that channel, nothing sent;
--   * 'failed'    — the provider send threw; recorded with a short reason code.
-- Every other step, and every step while delivery is OFF (the default), is still
-- 'dry_run'. This migration only PERMITS the new values — it changes no behaviour
-- on its own, and the rendered no-contact-info checks (no {phone}/tel:/sms:) stay.
alter table automation_step_runs
  drop constraint if exists automation_step_runs_status_check;

alter table automation_step_runs
  add constraint automation_step_runs_status_check
  check (status in ('dry_run', 'sent', 'delivered', 'skipped', 'failed'));
