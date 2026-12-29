-- Undo 292. The three switches and the preview line go away. Every newsletter, picture and send stays.
-- It stops while one of the three switches is on, and while a newsletter has a preview line, because
-- that line is written down nowhere else. Turn the switches off first. Safe to run twice.
do $$
declare
  keys text[];
  def text;
begin
  if exists (select 1 from crm_feature_flags where key in ('newsletter_rich_editor', 'newsletter_bot', 'newsletter_bot_send') and enabled) then
    raise exception 'Keep 292. Turn off newsletter_rich_editor, newsletter_bot and newsletter_bot_send first.';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'newsletter_studio_drafts' and column_name = 'preheader') then
    if exists (select 1 from newsletter_studio_drafts where preheader <> '') then
      raise exception 'Keep 292. A newsletter has a preview line.';
    end if;
    alter table newsletter_studio_drafts drop constraint if exists newsletter_studio_drafts_preheader_chk;
    alter table newsletter_studio_drafts drop column preheader;
  end if;
  delete from crm_feature_flags where key in ('newsletter_rich_editor', 'newsletter_bot', 'newsletter_bot_send');
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is null then return; end if;
  keys := array(select k from (select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags) names
                 where k not in ('newsletter_rich_editor', 'newsletter_bot', 'newsletter_bot_send'));
  execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;
