-- Public membership checkout. One row per idempotency key so a double click or a
-- retry cannot charge twice. No card number is stored.
-- Numbered 233. 224 through 231 are reserved by other work. 232, 240, and 241 are
-- already applied in production, so there this file runs after 241.
-- Additive. Does not charge by itself. Safe to run again.
-- The checkout switch lives in crm_feature_flags and stays off.

-- The switch-name check is widened, never narrowed. It is rebuilt from the names it
-- already allows, the names already stored, and public_enroll_checkout, so it keeps
-- waiver_easy_sign and every later switch whether this file runs before or after them.
do $$
declare
  def text := '';
  keys text[] := array['profile_edit', 'member_self_edit', 'public_enroll_checkout'];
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
  ('public_enroll_checkout', false, 'Public membership checkout stays off until the owner turns it on.')
on conflict (key) do nothing;

create table if not exists public_enroll_checkouts (
  idempotency_key text primary key,
  location_id text not null,
  email text not null,
  child_name text not null default '',
  status text not null check (status in ('pending', 'charged', 'declined', 'unclear', 'failed', 'reconcile')),
  amount_cents integer not null check (amount_cents >= 0),
  transaction_id text,
  response jsonb,
  intro_follow_up boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists public_enroll_checkouts_student_idx
  on public_enroll_checkouts (location_id, lower(email), lower(child_name), status);

create unique index if not exists public_enroll_checkouts_open_student_idx
  on public_enroll_checkouts (location_id, lower(email), lower(child_name))
  where status in ('pending', 'unclear', 'reconcile');

alter table public_enroll_checkouts enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on public_enroll_checkouts from anon, authenticated';
  end if;
end $$;
