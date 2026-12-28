-- Pictures in the emails staff write, and a list of who said no to newsletters.
--
-- Additive, and safe to run again. The Worker from before it does not look at any of this.
-- The switch starts off. Nothing here sends a message. Undo: undo/261_email_pictures.sql.

set lock_timeout = '5s';

-- The key check is rebuilt from the keys it allows now, the keys in use, and the new one. Never narrower.
do $$
declare
  def text := '';
  keys text[] := array['email_pictures'];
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
    'alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ') from unnest(keys) as k)
  );
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('email_pictures', false, 'Staff can put pictures in the emails they write. Off until the owner turns it on.')
on conflict (key) do nothing;

-- A picture for one family's email. The newsletter never opens it.
alter table newsletter_studio_images add column if not exists in_message boolean not null default false;

-- A reply in a family thread, with its picture marks. `body` stays the plain words.
alter table messages add column if not exists pictured text;

-- Newsletters and other marketing only, one address at a time. Receipts, tuition notices, and class changes do not look here.
create table if not exists newsletter_optouts (
  email text primary key check (email = lower(btrim(email))),
  reason text not null check (reason in ('link', 'spam', 'reply', 'staff')),
  created_at timestamptz not null default now()
);
alter table newsletter_optouts enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on newsletter_optouts from anon, authenticated';
  end if;
end $$;

reset lock_timeout;
