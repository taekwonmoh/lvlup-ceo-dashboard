-- A due line can use the other saved payment type when the membership's
-- autopay method has no usable profile at that merchant. fallback_from is
-- that membership method. The method_type column is the profile actually used.
-- Numbered 129. The next migration must be 130_*.
-- Adds a column only. No client policy.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.

alter table due_billing_lines add column if not exists fallback_from text;

alter table due_billing_lines drop constraint if exists due_billing_lines_fallback_chk;
alter table due_billing_lines add constraint due_billing_lines_fallback_chk
  check (
    fallback_from is null
    or (
      fallback_from in ('card', 'bank')
      and method_type in ('card', 'bank')
      and fallback_from <> method_type
    )
  );

comment on column due_billing_lines.fallback_from is
  'Membership autopay method when this draft used the other saved profile at the same merchant. Null when the profile matched autopay, or when no profile was used.';
