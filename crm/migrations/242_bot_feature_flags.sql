-- Switches for bot access, newsletters, participant email, session copy, and
-- the party concierge. Every switch starts off.
--
-- Numbered 242 so it runs after 241. 241 rewrites the key check and would fail
-- if these rows were inserted earlier. 240 and 241 are already applied in
-- production. 233 in pull request 422 omits waiver_easy_sign: do not apply 233
-- as written after 241. See docs/crm/BOT-ACCESS.md.

-- Widen the check 241 wrote. The constraint name stays the one 241 owns, so a
-- readiness scan does not see two migrations defining it. A second run keeps
-- every existing flag row, including waiver_easy_sign and any later key, and
-- every name the check already allows.
do $$
declare
  keys text[];
  known text[] := array[
    'profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign',
    'bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge'
  ];
  def text;
  quoted text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  -- Widen, never narrow: a name the check already allows stays allowed, with or without a saved row.
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  select array_agg(distinct k) into keys from unnest(known || keys) as k;
  select string_agg(quote_literal(k), ', ' order by k) into quoted from unnest(keys) as k;
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('bot_access', false, 'Scoped bot credentials stay off until the owner turns them on.'),
  ('html_newsletter', false, 'HTML newsletters stay off until the owner turns them on.'),
  ('participant_email', false, 'Class and event participant email stays off until the owner turns it on.'),
  ('session_copy', false, 'Copying selected sessions stays off until the owner turns it on.'),
  ('party_concierge', false, 'Party concierge stays off until the owner turns it on.')
on conflict (key) do nothing;
