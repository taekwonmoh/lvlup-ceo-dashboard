-- 306: the staff price sheet. One switch, off.
--
-- price_sheet: a page in the staff menu that lists what everything costs at one school. It reads the
-- prices that are already saved (the memberships for sale, the Go Ninja prices, the family discount,
-- the intro credit) and the amounts the charging code uses. It saves nothing and changes no price.
-- Until the switch is on the page is not in any menu and the Worker answers that it is not on.
-- No new table and no new column. The Worker that is live today does not know the name and runs with it.
--
-- The list of switch names only grows: every name it allows now and every name stored stays allowed. So this file
-- can run before or after any other file that adds a switch, and it can run twice.
-- Undo: migrations/undo/306_price_sheet.sql.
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
             'participant_email', 'session_copy', 'party_concierge', 'first_class_followups', 'price_sheet'];
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in ('
    || (select string_agg(distinct quote_literal(k), ', ') from unnest(keys) as k) || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('price_sheet', false, 'The staff price sheet page. Off until the owner turns it on.')
on conflict (key) do nothing;
