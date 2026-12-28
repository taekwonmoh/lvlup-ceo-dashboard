-- Email or text everybody on an event's roster, from the roster itself.
--
-- Numbered 259. 253 (family accounts), 254 (lesson alerts), and 256 (family referrals) are on
-- branches that are not merged yet. This file needs none of them, and either may run first.
--
-- Additive, and safe to run again. The Worker that is live before this one never reads these
-- tables. The switch starts off. Nothing here sends a message or writes to a family.
-- Undo: migrations/undo/259_event_roster_messages.sql.

-- The key check is widened, never narrowed: every name it allows and every saved switch stays.
do $$
declare
  def text;
  keys text[] := array[
    'profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign', 'bot_access',
    'html_newsletter', 'participant_email', 'session_copy', 'party_concierge', 'first_class_followups',
    'newsletter_studio', 'event_roster_messages'
  ];
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags' and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
  end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  select string_agg(quote_literal(k), ', ' order by k) into quoted from (select distinct unnest(keys) as k) as names;
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('event_roster_messages', false, 'Email and text from an event roster stay off until the owner turns them on.')
on conflict (key) do nothing;

-- One message staff wrote for one event. The words are kept as staff typed them, with the name tags.
create table if not exists event_messages (
  id uuid primary key default gen_random_uuid(),
  event_id uuid references events (id) on delete cascade,
  testing_event_id uuid references testing_events (id) on delete cascade,
  channel text not null check (channel in ('email', 'sms')),
  subject text,
  body text not null check (char_length(body) between 1 and 4000),
  -- The channel, subject, and words together. The same words for the same event on the same day are the same message.
  content_key text not null,
  audience text not null default 'all' check (audience in ('all', 'going', 'waitlist', 'unpaid', 'no_waiver', 'picked')),
  sent_by text not null,
  created_at timestamptz not null default now(),
  check (num_nonnulls(event_id, testing_event_id) = 1)
);
create index if not exists event_messages_event_idx on event_messages (event_id, created_at desc) where event_id is not null;
create index if not exists event_messages_testing_event_idx on event_messages (testing_event_id, created_at desc) where testing_event_id is not null;

-- One row for each phone or email and the children it was told about. It is written before the message goes out,
-- so a second press, a retry, or a second device finds it and does not send again. When another child of the family
-- signs up later, the same address gets one more row, about that child only. The address itself is not kept here.
create table if not exists event_message_sends (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references event_messages (id) on delete cascade,
  address_key text not null,
  -- The children it was about, sorted: the student, or for a guest a key made from the name. Not the sign-up,
  -- so a child who cancels and signs up again is still the same one.
  people uuid[] not null check (cardinality(people) > 0),
  -- What stands for each family in it, so two parents count as one family.
  families uuid[] not null,
  -- The children it named, and whose phone or email it is.
  names text not null,
  contact text,
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed', 'unclear')),
  reason text,
  at timestamptz not null default now()
);
create index if not exists event_message_sends_address_idx on event_message_sends (message_id, address_key);

comment on table event_messages is 'Messages staff sent from an event roster. Service role only.';
comment on column event_message_sends.status is
  'sending: on its way. unclear: nobody can tell if it went out, so it is never sent again. failed: it did not go out and may be tried again.';

alter table event_messages enable row level security;
alter table event_message_sends enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on event_messages, event_message_sends from anon, authenticated';
  end if;
end $$;
