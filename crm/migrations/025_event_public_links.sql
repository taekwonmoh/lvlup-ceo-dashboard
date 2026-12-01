-- Public event links and booking options.
-- Local tests read crm/migrations/025_event_public_links.sql.
-- The ordered Supabase copy is 20261201000025_event_public_links.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or any other live database. Do not deploy it.
-- EVENT_PUBLIC_BOOKING_ENABLED stays 0. This file does not charge a card
-- and does not add an anon read policy.

create or replace function crm_event_slug(p_title text, p_date date)
returns text
language sql
immutable
as $$
  select left(
    trim(both '-' from regexp_replace(lower(replace(coalesce(p_title, 'event'), '''', '')), '[^a-z0-9]+', '-', 'g'))
    || case when p_date is null then '' else '-' || to_char(p_date, 'YYYY-MM-DD') end,
    80
  );
$$;

comment on function crm_event_slug(text, date) is
  'Starter link from the title and date. Staff can edit it. Collisions get a numeric suffix in the app.';

do $event_links$
begin
  if to_regclass('public.events') is null then
    return;
  end if;

  execute 'alter table events add column if not exists slug text';
  execute 'alter table events add column if not exists audience text';
  execute 'alter table events add column if not exists eligible_programs text[] not null default ''{}''';
  execute 'alter table events add column if not exists waiver_required boolean not null default false';
  execute 'alter table events add column if not exists description text';
  execute 'alter table events add column if not exists start_time text';
  execute 'alter table events add column if not exists waitlist_count integer not null default 0';

  execute 'alter table events drop constraint if exists events_audience_chk';
  execute $chk$
    alter table events add constraint events_audience_chk
      check (audience is null or audience in ('public', 'members'))
  $chk$;

  execute 'alter table events drop constraint if exists events_slug_chk';
  execute $chk$
    alter table events add constraint events_slug_chk
      check (slug is null or slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
  $chk$;

  execute 'create unique index if not exists events_slug_uidx on events (slug) where slug is not null';

  execute $comment$
    comment on column events.slug is
      'Public path segment. LVLUP links are https://lvlupma.com/events/<slug>. Go Ninja links are https://goninja.net/events/<slug>.'
  $comment$;
  execute $comment$
    comment on column events.audience is
      'public is open to guests. members requires a signed-in member.'
  $comment$;
end
$event_links$;
