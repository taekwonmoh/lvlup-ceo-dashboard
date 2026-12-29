-- Undo 277. Turn adp_auto_orders off first.
-- It stops while that switch is on, and while any form is on file, because a form and what was
-- decided about it are written down nowhere else. Every sale, order and custom order stays as it is.
-- The switch row and its name stay: migration 276 owns them. Safe to run twice.

do $$
begin
  if to_regclass('public.crm_feature_flags') is not null then
    if exists (select 1 from crm_feature_flags where key = 'adp_auto_orders' and enabled) then
      raise exception 'Keep 277. The switch adp_auto_orders is on. Turn it off first.';
    end if;
  end if;
  if to_regclass('public.program_applications') is not null then
    if exists (select 1 from program_applications) then
      raise exception 'Keep 277. A form is on file. What was decided about it must be kept.';
    end if;
  end if;
end $$;

drop table if exists adp_free_items;
drop table if exists program_applications;
drop table if exists adp_order_settings;
