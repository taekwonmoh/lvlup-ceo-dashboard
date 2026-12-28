-- Families to group: people who look like one family but sit on separate accounts.
--
-- Applied by hand. Safe to run again. It adds two empty tables and one switch that starts off. It
-- moves nobody, and it reads and changes no price, bill date, card, or message. The Worker that is
-- live today reads none of this.
--
-- The key check is rebuilt from the keys already allowed, the keys already stored, and the new one,
-- so no other switch loses its name, whichever of the other migrations ran before this one.

do $$
declare
  def text := '';
  keys text[] := array[
    'family_groups',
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
  ('family_groups', false, 'The Families to group page. Off until the owner turns it on.')
on conflict (key) do nothing;

-- "Not a family". One row for two accounts. Taking the answer back keeps the row, with who did it.
create table if not exists family_group_marks (
  id uuid primary key default gen_random_uuid(),
  family_a uuid not null references families (id),
  family_b uuid not null references families (id),
  made_by text not null,
  made_at timestamptz not null default now(),
  removed_by text,
  removed_at timestamptz,
  check (family_a < family_b)
);
create unique index if not exists family_group_marks_one on family_group_marks (family_a, family_b) where removed_at is null;
create index if not exists family_group_marks_b_idx on family_group_marks (family_b);

-- One row for each time staff grouped accounts. `moved` lists the rows that changed account, so the
-- same rows can go back.
create table if not exists family_group_joins (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families (id),
  joined_family_ids uuid[] not null check (cardinality(joined_family_ids) > 0),
  level text not null check (level in ('sure', 'likely', 'maybe', 'question')),
  reasons jsonb not null default '[]'::jsonb check (jsonb_typeof(reasons) = 'array'),
  -- For a question: staff said that they asked the parents.
  asked boolean not null default false,
  moved jsonb not null check (jsonb_typeof(moved) = 'object'),
  joined_by text not null,
  joined_at timestamptz not null default now(),
  undone_by text,
  undone_at timestamptz
);
create index if not exists family_group_joins_recent_idx on family_group_joins (joined_at desc) where undone_at is null;
create index if not exists family_group_joins_family_idx on family_group_joins (family_id);

alter table family_group_marks enable row level security;
alter table family_group_joins enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on family_group_marks, family_group_joins from anon, authenticated';
  end if;
end $$;
