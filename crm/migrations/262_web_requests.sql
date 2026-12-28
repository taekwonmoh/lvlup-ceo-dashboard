-- Requests from the two websites, where a sale came from, and party payments that did not go through.
--
-- Numbered 262. 253, 254 and 256 through 261 are used on other branches.
-- Additive and idempotent. Safe to re-run, and safe to apply before the new Worker: the old one
-- reads none of this. Does not send a message, charge a card, or change a row that is there.
-- Every switch starts off. See docs/crm/WEB-REQUESTS.md.

-- The key check is widened, never narrowed, as in 243.
do $$
declare
  keys text[];
  known text[] := array['goninja_ask', 'website_names', 'order_sources', 'party_unfinished', 'party_news'];
  def text;
  quoted text;
begin
  select coalesce(array_agg(distinct key), '{}') into keys from crm_feature_flags;
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  -- Without a check every key is allowed already, and adding one could shut a key out.
  if def is not null then
    keys := keys || array(select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]);
    select string_agg(quote_literal(k), ', ' order by k) into quoted from (select distinct k from unnest(known || keys) as k) as names;
    execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
    execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
  end if;
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('goninja_ask', false, 'The Ask Go Ninja form on goninja.net.'),
  ('website_names', false, 'Names from the chat, the parent guide and the backup booking form on lvlupma.com.'),
  ('order_sources', false, 'Saves which ad or link a party or camp payment came from.'),
  ('party_unfinished', false, 'Lists a party payment that did not go through, for 30 days.'),
  ('party_news', false, 'The news box on the party guest page.')
on conflict (key) do nothing;

-- One press of Send on a website, and what was typed. The lead has the family; this has the request.
create table if not exists web_requests (
  id uuid primary key default gen_random_uuid(),
  request_key text not null unique check (request_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  location_id text not null references locations (id),
  source text not null check (source in ('goninja.net', 'chat', 'free-guide', 'booking-backup', 'party guest')),
  lead_id uuid not null references leads (id) on delete cascade,
  about text check (char_length(about) <= 160),
  message text check (char_length(message) <= 500),
  name text not null check (char_length(name) <= 120),
  email text check (char_length(email) <= 160),
  phone text check (char_length(phone) <= 20),
  child_name text check (char_length(child_name) <= 80),
  child_age text check (char_length(child_age) <= 20),
  group_size integer check (group_size between 1 and 500),
  group_on date,
  texts boolean not null default false,
  consent_words text,
  attr jsonb not null default '{}',
  needs_call boolean not null,
  handled_at timestamptz,
  handled_by text,
  created_at timestamptz not null default now()
);

comment on table web_requests is
  'What a family typed on goninja.net or lvlupma.com. email and phone are as typed: an older lead with another phone is never written over, so staff see both.';
comment on column web_requests.needs_call is 'Somebody has to call. It is on Today until handled_at is set.';

create index if not exists web_requests_lead_idx on web_requests (lead_id, created_at desc);
create index if not exists web_requests_calls_idx on web_requests (location_id, created_at) where needs_call and handled_at is null;
create index if not exists web_requests_source_idx on web_requests (location_id, created_at);

-- The secret of a server that may add names. Only its SHA-256 is here, so the table does not open the door.
create table if not exists web_doors (
  name text primary key check (name in ('lvlupma.com')),
  secret_sha256 text not null check (secret_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz not null default now()
);

-- A parent who pressed Pay for a party and did not get it. One row for a family at a location. Deleted after 30 days.
create table if not exists party_unfinished (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  name text not null check (char_length(name) <= 120),
  email text not null check (char_length(email) <= 160 and email = lower(email)),
  phone text not null check (char_length(phone) <= 20),
  wanted_on date,
  wanted_at text check (wanted_at ~ '^\d{2}:\d{2}$'),
  why text not null check (why in ('declined', 'time_taken', 'other')),
  tries integer not null default 1,
  handled_at timestamptz,
  handled_by text,
  created_at timestamptz not null default now(),
  tried_at timestamptz not null default now(),
  unique (location_id, email)
);

comment on table party_unfinished is 'A contact list for the desk and nothing else. No card, no payment. The payment itself is in party_orders.';

alter table party_orders add column if not exists source text;
alter table party_orders add column if not exists utm jsonb;
alter table gn_orders add column if not exists source text;
alter table gn_orders add column if not exists utm jsonb;

comment on column party_orders.source is 'google, meta, the name in utm_source, or website when the page sent no tag. Empty: paid before this was saved, or at the desk.';
comment on column gn_orders.source is 'As in party_orders.';

alter table web_requests enable row level security;
alter table web_doors enable row level security;
alter table party_unfinished enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on web_requests, web_doors, party_unfinished from anon, authenticated';
  end if;
end $$;
