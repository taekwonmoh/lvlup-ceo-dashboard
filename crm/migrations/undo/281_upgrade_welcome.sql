-- Undo 281. Every membership, price, bill and upgrade stays.
-- The Worker from before 281 runs with 281 in place, so going back a Worker does not need this.
-- It stops while the welcome email switch is on, and once a welcome email was stored, because the
-- record of what went out must be kept.
-- The name upgrade_welcome stays on the list of account emails: it harms nothing (widen, never narrow).
-- Safe to run twice.

do $$
begin
  if to_regclass('public.crm_feature_flags') is not null then
    if exists (select 1 from crm_feature_flags where key = 'upgrade_welcome_email' and enabled) then
      raise exception 'Keep 281. The welcome email switch is on. Turn it off first.';
    end if;
  end if;
  if exists (select 1 from transactional_messages where kind = 'upgrade_welcome') then
    raise exception 'Keep 281. A welcome email was stored. The record of it must be kept.';
  end if;
end $$;

drop table if exists upgrade_settings;
