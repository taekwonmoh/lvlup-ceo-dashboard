-- Undo 250 only when no newsletter has been stored.
-- The feature flag row is removed. Other feature-flag keys stay.

do $$
begin
  if exists (select 1 from newsletter_studio_sends) then
    raise exception 'Keep 250. A newsletter send is already stored.';
  end if;
  if exists (select 1 from newsletter_studio_drafts) then
    raise exception 'Keep 250. A newsletter draft is already stored.';
  end if;
end $$;

drop table if exists newsletter_studio_recipients;
drop table if exists newsletter_studio_sends;
drop table if exists newsletter_studio_templates;
drop table if exists newsletter_studio_drafts;
drop table if exists newsletter_studio_images;

delete from crm_feature_flags where key = 'newsletter_studio';
