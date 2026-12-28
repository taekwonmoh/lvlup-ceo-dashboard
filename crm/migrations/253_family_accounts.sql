-- Family accounts: more than one sign-in for a family, message choices and a private calendar link
-- for each sign-in, and joining a relative who already trains here.
--
-- Applied by hand. Safe to run again. Nothing here sends a message, moves a student, or touches a
-- price, a bill date, or a card. The three switches start off, and the Worker that is live today
-- reads none of these tables.
--
-- The key check is rebuilt from the keys already allowed, the keys already stored, and the three
-- new ones, so no other switch loses its name.

do $$
declare
  def text := '';
  keys text[] := array[
    'family_logins', 'message_choices', 'family_links',
    'newsletter_studio', 'profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign',
    'bot_access', 'html_newsletter', 'participant_email', 'session_copy', 'party_concierge', 'first_class_followups'
  ];
  found text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    for found in select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]
    loop
      keys := array_append(keys, found);
    end loop;
  end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  keys := array(select distinct unnest(keys) order by 1);
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format(
    'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ' order by k) from unnest(keys) as k)
  );
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('family_logins', false, 'A parent can let another adult sign in or get newsletters. Off until the owner turns it on.'),
  ('message_choices', false, 'Each sign-in picks its own emails and calendar link. Off until the owner turns it on.'),
  ('family_links', false, 'A parent can ask to join a relative who already trains here. Off until the owner turns it on.')
on conflict (key) do nothing;

-- What a person on the family's contact list may do beyond being called. The name, the relationship,
-- and the phone stay on member_contacts. Removing the contact removes the access with it.
create table if not exists family_logins (
  contact_id uuid primary key references member_contacts (id) on delete cascade,
  family_id uuid not null references families (id),
  email text not null,
  can_sign_in boolean not null default false,
  can_manage boolean not null default false,
  wants_newsletters boolean not null default false,
  -- The email already belongs to somebody else in the CRM. It opens nothing until staff allow it.
  needs_staff boolean not null default false,
  first_sign_in_at timestamptz,
  newsletters_confirmed_at timestamptz,
  added_by text not null,
  added_by_kind text not null check (added_by_kind in ('staff', 'family')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (email = lower(btrim(email)) and position('@' in email) > 1 and char_length(email) <= 200),
  check (can_sign_in or not can_manage),
  unique (family_id, email)
);
create index if not exists family_logins_email_idx on family_logins (email);
create index if not exists family_logins_review_idx on family_logins (created_at) where needs_staff;

-- One row for a sign-in that changed something. Null is "never chose".
create table if not exists message_choices (
  email text primary key,
  class_reminders boolean,
  booking_emails boolean,
  newsletters boolean,
  updated_at timestamptz not null default now(),
  updated_by text not null,
  check (email = lower(btrim(email)) and char_length(email) <= 200)
);
create index if not exists message_choices_reminders_idx on message_choices (email) where class_reminders;

-- The link itself is never stored: only its hash, and the random part it is made from together with
-- the Worker's own secret.
create table if not exists family_calendar_links (
  email text primary key,
  nonce text not null check (nonce ~ '^[A-Za-z0-9_-]{32,64}$'),
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default now(),
  last_read_on date,
  check (email = lower(btrim(email)) and char_length(email) <= 200)
);

create table if not exists family_link_requests (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'join' check (kind in ('join', 'leave')),
  family_id uuid not null references families (id),
  asked_by text not null,
  started_by text not null check (started_by in ('staff', 'family')),
  typed_name text not null default '' check (char_length(typed_name) <= 170),
  -- Empty when nobody matched. The parent who asked is never told which it was.
  member_id uuid references members (id),
  other_family_id uuid references families (id),
  state text not null default 'asked' check (state in ('no_match', 'asked', 'with_school', 'joined', 'declined', 'ended')),
  in_the_way jsonb not null default '[]'::jsonb check (jsonb_typeof(in_the_way) = 'array'),
  approved_by text,
  approved_at timestamptz,
  -- Every sign-in on the other account that said yes. Another parent there can still say no.
  said_yes text[] not null default '{}',
  decided_by text,
  decided_at timestamptz,
  -- Which parents were taken off, in case staff have to put it back, and so the next GymDesk load
  -- does not put them on the household the student is in now.
  detached jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  check ((member_id is null) = (other_family_id is null)),
  check (state <> 'no_match' or member_id is null)
);
create index if not exists family_link_requests_family_idx on family_link_requests (family_id, created_at desc);
create index if not exists family_link_requests_other_idx on family_link_requests (other_family_id) where state = 'asked';
create index if not exists family_link_requests_school_idx on family_link_requests (created_at) where state = 'with_school';
create unique index if not exists family_link_requests_open_uidx
  on family_link_requests (kind, family_id, member_id) where state in ('asked', 'with_school') and member_id is not null;

-- Emails about family accounts wait here for the 5-minute timer. A page that sent them itself would
-- answer slower when somebody matched, and that would give the match away.
create table if not exists family_account_mail (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('login_invite', 'newsletter_invite', 'login_added', 'login_removed', 'link_approve', 'link_joined')),
  to_email text not null check (char_length(to_email) <= 200),
  family_id uuid references families (id),
  location_id text not null references locations (id),
  contact_id uuid,
  request_id uuid references family_link_requests (id) on delete cascade,
  words jsonb not null default '{}'::jsonb check (jsonb_typeof(words) = 'object'),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  outcome text,
  tries smallint not null default 0,
  -- Later after every try, so a mail service that is down for a few hours loses nothing.
  next_try_at timestamptz not null default now()
);
create index if not exists family_account_mail_waiting_idx on family_account_mail (next_try_at) where done_at is null;
create index if not exists family_account_mail_family_idx on family_account_mail (family_id, created_at desc);
create index if not exists family_account_mail_address_idx on family_account_mail (to_email, created_at desc);

-- One row for each class reminder that is being sent or was sent. Two timer runs at the same moment
-- both try to write it, and only one can. Rows older than a week are deleted.
create table if not exists class_reminder_claims (
  key text primary key,
  claimed_at timestamptz not null default now()
);

alter table family_logins enable row level security;
alter table message_choices enable row level security;
alter table family_calendar_links enable row level security;
alter table family_link_requests enable row level security;
alter table family_account_mail enable row level security;
alter table class_reminder_claims enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on family_logins, message_choices, family_calendar_links, family_link_requests, family_account_mail, class_reminder_claims from anon, authenticated';
  end if;
end $$;
