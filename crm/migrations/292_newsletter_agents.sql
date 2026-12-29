-- Newsletter editor tools and newsletters by a bot. Three switches, all off, and one short line of text.
--
--   newsletter_rich_editor  The new tools in the newsletter studio: drag a picture by its corner, banner,
--                           underline, fonts, numbered lists, the emoji row and the preview line.
--   newsletter_bot          A bot key may build a newsletter draft through /v1/bot/newsletters, upload
--                           pictures for it, preview it, and send a test to the person who made the key.
--   newsletter_bot_send     A bot key may send a newsletter to families. Off until the owner says yes.
--
-- newsletter_studio_drafts.preheader is the preview line: the gray words an inbox shows after the subject.
-- It is empty for every newsletter there is, and an empty one changes nothing in the email.
--
-- Nothing here sends a message. The Worker of today does not know these names or this column and leaves
-- them alone. The list of switch names only grows, so this file can run before or after any other file
-- that adds a switch, and it can run twice. See docs/crm/NEWSLETTER-FOR-AGENTS.md.
do $$
declare
  keys text[];
  def text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  keys := keys || array(select (regexp_matches(coalesce(def, ''), '''([a-z0-9_]+)''', 'g'))[1])
    || array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign', 'bot_access', 'html_newsletter',
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'newsletter_studio',
             'newsletter_rich_editor', 'newsletter_bot', 'newsletter_bot_send'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('newsletter_rich_editor', false, 'The new newsletter editor tools stay off until the owner turns them on.'),
  ('newsletter_bot', false, 'A bot key cannot build a newsletter until the owner turns this on.'),
  ('newsletter_bot_send', false, 'A bot key cannot send a newsletter to families until the owner turns this on.')
on conflict (key) do nothing;

do $$
begin
  if to_regclass('public.newsletter_studio_drafts') is not null then
    alter table newsletter_studio_drafts add column if not exists preheader text not null default '';
    if not exists (select 1 from pg_constraint where conname = 'newsletter_studio_drafts_preheader_chk') then
      alter table newsletter_studio_drafts add constraint newsletter_studio_drafts_preheader_chk check (char_length(preheader) <= 150);
    end if;
  end if;
end $$;
