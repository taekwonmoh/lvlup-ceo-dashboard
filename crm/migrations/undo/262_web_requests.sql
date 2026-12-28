-- Takes back 262_web_requests.sql. Not run by migrate: this folder is only for undoing by hand.
--
-- To stop one part, turn its switch off instead. Nothing here has to be undone for the old Worker.
-- The leads stay. What is lost: what each family typed, and which ad a payment came from.
-- It stops, and changes nothing, while a switch is on or a request is stored, unless you say:
--   set web_requests.drop = 'yes';

begin;
set local lock_timeout = '5s';

do $guard$
declare
  kept boolean := false;
begin
  if exists (select 1 from crm_feature_flags where enabled and key in ('goninja_ask', 'website_names', 'order_sources', 'party_unfinished', 'party_news')) then
    raise exception 'Keep 262. One of its switches is on. Turn it off first.';
  end if;
  if to_regclass('public.web_requests') is not null then execute 'select exists (select 1 from web_requests)' into kept; end if;
  if kept and coalesce(current_setting('web_requests.drop', true), '') <> 'yes' then
    raise exception 'STOP: families have sent requests. See the top of this file.';
  end if;
end $guard$;

drop table if exists web_requests;
drop table if exists web_doors;
drop table if exists party_unfinished;
alter table party_orders drop column if exists source, drop column if exists utm;
alter table gn_orders drop column if exists source, drop column if exists utm;

delete from crm_feature_flags where key in ('goninja_ask', 'website_names', 'order_sources', 'party_unfinished', 'party_news');

-- Every other name the check allows stays allowed.
do $$
declare
  def text;
  quoted text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and t.relnamespace = 'public'::regnamespace
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    select string_agg(quote_literal(k), ', ' order by k) into quoted from (
      select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1] as k union select key from crm_feature_flags
    ) as names where k <> all (array['goninja_ask', 'website_names', 'order_sources', 'party_unfinished', 'party_news']);
    execute 'alter table crm_feature_flags drop constraint crm_feature_flags_key_check';
    execute 'alter table crm_feature_flags add ' || 'constraint crm_feature_flags_key_check check (key in (' || quoted || '))';
  end if;
end $$;

delete from schema_migrations where name = '262_web_requests.sql';
commit;
