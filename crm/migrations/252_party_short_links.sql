-- Short links for Go Ninja birthday parties.
--   goninja.net/p/smith0205      for the guests: the last name of the family that booked, and the day
--   goninja.net/h/k7m2xq9fhw4c   for the family that booked: 12 random letters and numbers
--
-- Numbered 252. 251 is taken by another branch.
-- Apply it by hand, before the new Worker. Additive and idempotent. Safe to re-run: a party keeps the
-- links it has, and a second run gives links to parties the older Worker booked in between.
-- Does not charge, send, or delete rows. The long links (guest_code, host_code) are not touched.
-- short_alias and short_url are not used for this. They hold the link Kiki makes on goninja.live, and
-- the party concierge writes over them.
--
-- The last result is counts only. No name and no link is printed.

-- Only when they are missing, so a second run never waits for, or stops, a party that is being booked.
do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'party_bookings' and column_name = 'guest_short') then
    alter table party_bookings add column guest_short text constraint party_bookings_guest_short_chk check (guest_short ~ '^[a-z0-9]{3,31}$');
    create unique index party_bookings_guest_short_uidx on party_bookings (guest_short) where guest_short is not null;
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'party_bookings' and column_name = 'host_short') then
    alter table party_bookings add column host_short text constraint party_bookings_host_short_chk check (host_short ~ '^[a-hjkmnp-z2-9]{12}$');
    create unique index party_bookings_host_short_uidx on party_bookings (host_short) where host_short is not null;
  end if;
end $$;

comment on column party_bookings.guest_short is
  'goninja.net/p/<this>. The last name of the host and MMDD. Chosen once and kept, also when the party moves. Anybody could guess it.';
comment on column party_bookings.host_short is
  'goninja.net/h/<this>. Random and private: that page shows the guest list. Never show it on a guest page.';

-- The same rules are in crm/src/party-short.ts and crm/src/tinyurl.ts. A test compares them.

-- "Jose Munoz-Smith Jr." is munozsmith, "Sample, Jordan" is sample. Empty when nothing can be used.
create or replace function party_host_last(p_name text) returns text
language plpgsql immutable
set search_path = pg_catalog
as $$
declare
  after_name constant text[] := array['jr', 'sr', 'ii', 'iii', 'iv', 'v', 'esq', 'md', 'phd', 'dds', 'family'];
  t text := coalesce(p_name, '');
  part text;
  words text[];
begin
  t := regexp_replace(t, '\([^)]*\)', ' ', 'g');
  t := regexp_replace(t, '\S*@\S*', ' ', 'g');
  -- Sharp s, ae, oe and thorn, then the crossed o, l and d, and the i without a dot. Marks on other letters are taken off below.
  t := replace(replace(replace(replace(replace(replace(replace(t, U&'\00DF', 'ss'), U&'\00C6', 'ae'), U&'\00E6', 'ae'), U&'\0152', 'oe'), U&'\0153', 'oe'), U&'\00DE', 'th'), U&'\00FE', 'th');
  t := translate(t, U&'\00D8\00F8\0141\0142\0110\0111\00D0\00F0\0131', 'oollddddi');
  t := regexp_replace(normalize(t, NFKD), '\s+', ' ', 'g');
  t := lower(regexp_replace(t, '[^A-Za-z, ]', '', 'g'));
  -- What the list from GymDesk says when it has no name.
  if btrim(t) = 'not known' then return ''; end if;
  foreach part in array string_to_array(t, ',') loop
    words := array_remove(string_to_array(part, ' '), '');
    exit when not words <@ after_name;
    words := '{}';
  end loop;
  while cardinality(words) > 1 and words[cardinality(words)] = any (after_name) loop
    words := words[1:cardinality(words) - 1];
  end loop;
  t := coalesce(words[cardinality(words)], '');
  return case when length(t) < 2 then '' else left(t, 24) end;
end $$;

-- 12 letters and numbers, about 59 bits, from the same source as the long codes.
create or replace function party_new_host_short() returns text
language plpgsql volatile
set search_path = pg_catalog
as $$
declare
  letters constant text := 'abcdefghjkmnpqrstuvwxyz23456789';
  made text := '';
  bytes bytea;
  n integer;
begin
  while length(made) < 12 loop
    bytes := uuid_send(gen_random_uuid());
    for i in 0..15 loop
      -- 6 and 8 are partly fixed in every uuid. Above 247 the first letters would come more often.
      continue when i in (6, 8);
      n := get_byte(bytes, i);
      exit when length(made) = 12;
      if n < 248 then made := made || substr(letters, n % 31 + 1, 1); end if;
    end loop;
  end loop;
  return made;
end $$;

-- Gives one party its short links, and says if it did. p_again: another family has this party now, so both are new.
create or replace function party_short_codes(p_id uuid, p_again boolean default false) returns boolean
language plpgsql volatile
set search_path = public, pg_catalog
as $$
declare
  words constant text[] := array['comet', 'rocket', 'tiger', 'dragon', 'falcon', 'maple', 'river', 'summit', 'thunder', 'panda', 'koala', 'otter', 'puma', 'bison', 'canyon', 'meteor', 'planet', 'galaxy', 'jungle', 'breeze'];
  p record;
  base text;
  pick text;
  n integer := 1;
begin
  -- One at a time, with the Worker too.
  perform pg_advisory_xact_lock(hashtext('party-short-links'));
  select b.guest_short, b.host_short, b.host_name, case b.location_id when 'goninjaW' then 'w' else 'v' end as school,
         to_char(s.starts_at at time zone 'America/Chicago', 'MMDD') as day into p
    from party_bookings b join party_slots s on s.id = b.slot_id
   where b.id = p_id and b.location_id in ('goninjaW', 'goninjaV');
  if not found or (not p_again and p.guest_short is not null and p.host_short is not null) then return false; end if;
  base := coalesce(nullif(party_host_last(p.host_name), ''), words[1 + floor(random() * 20)::integer]) || p.day;
  -- smith0205, smith0205w, smith0205w2. The link this party has now is taken too.
  pick := base;
  while exists (select 1 from party_bookings b where b.guest_short = pick) loop
    pick := base || p.school || case when n = 1 then '' else n::text end;
    n := n + 1;
  end loop;
  update party_bookings b
     set guest_short = case when p_again or b.guest_short is null then pick else b.guest_short end,
         host_short = case when p_again or b.host_short is null then party_new_host_short() else b.host_short end
   where b.id = p_id;
  return true;
end $$;

-- For whoever runs the SQL by hand. Nobody calls these over the web.
revoke all on function party_host_last(text), party_new_host_short(), party_short_codes(uuid, boolean) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function party_host_last(text), party_new_host_short(), party_short_codes(uuid, boolean) from anon, authenticated';
  end if;
end $$;

-- Parties that are still to come, in the order they were booked. Past and canceled ones keep their long links.
do $$
declare
  r record;
  given integer := 0;
begin
  for r in
    select b.id from party_bookings b join party_slots s on s.id = b.slot_id
     where b.status = 'booked' and b.location_id in ('goninjaW', 'goninjaV') and (b.guest_short is null or b.host_short is null)
       and s.starts_at >= date_trunc('day', now() at time zone 'America/Chicago') at time zone 'America/Chicago'
     order by b.created_at, b.id
  loop
    if party_short_codes(r.id) then given := given + 1; end if;
  end loop;
  raise notice 'Parties given short links now: %', given;
end $$;

select count(*) filter (where b.guest_short is not null and b.host_short is not null) as upcoming_with_short_links,
       count(*) filter (where b.guest_short is null or b.host_short is null) as upcoming_without
  from party_bookings b join party_slots s on s.id = b.slot_id
 where b.status = 'booked' and b.location_id in ('goninjaW', 'goninjaV')
   and s.starts_at >= date_trunc('day', now() at time zone 'America/Chicago') at time zone 'America/Chicago';
