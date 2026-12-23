-- Untagged Scrapbook photos.
--
-- Numbered 162. Latest file on main before this change is 161.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
-- Do not apply this file to a live database from this pull request.
-- Apply it to CRM PROD before deploying the Worker that accepts untagged saves.
--
-- member_photos.context_type may be null when a family saves a Scrapbook photo
-- with no tag ("No tag", omitted contextType, or contextType "moment").
-- Tagged rows still require the matching id:
--   event / tournament -> event_id
--   class -> session_id
--   belt_test -> testing_event_id or event_id
-- Existing tagged rows are left unchanged.

alter table member_photos alter column context_type drop not null;

do $$
declare
  rec record;
begin
  for rec in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public'
      and t.relname = 'member_photos'
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%context_type%'
  loop
    execute format('alter table public.member_photos drop constraint %I', rec.conname);
  end loop;
end $$;

alter table member_photos
  add constraint member_photos_context_type_chk
  check (
    context_type is null
    or context_type in ('event', 'tournament', 'belt_test', 'class')
  );

alter table member_photos
  add constraint member_photos_context_ids_chk
  check (
    (
      context_type is null
      and event_id is null
      and session_id is null
      and testing_event_id is null
    )
    or (context_type in ('event', 'tournament') and event_id is not null)
    or (context_type = 'class' and session_id is not null)
    or (context_type = 'belt_test' and (testing_event_id is not null or event_id is not null))
  );

comment on column member_photos.context_type is
  'event, tournament, belt_test, or class when the photo is tagged. Null is an untagged Scrapbook photo.';
