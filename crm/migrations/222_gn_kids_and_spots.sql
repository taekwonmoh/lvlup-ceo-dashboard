-- Go Ninja children: one row for each child, with allergies and who can pick up, and which camp
-- weeks and nights they are on.
--
-- Numbered 222. It follows 221_gn_sessions.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows, and adds none.
-- Safe to apply before the new Worker.

-- A name to compare: no capitals, accents, marks, or endings like Jr., and "Sample, Pat" is
-- "pat sample". nameWords in src/gn-words.ts says the same, and a test holds them together.
create or replace function gn_name(name text) returns text language sql immutable parallel safe set search_path = pg_catalog as $name$
  select btrim(regexp_replace(regexp_replace(' ' || regexp_replace(
    translate(replace(replace(replace(replace(replace(replace(replace(regexp_replace(lower(normalize(regexp_replace(btrim(regexp_replace(coalesce(name, ''), '\s+', ' ', 'g')), '^([^,]+),\s*([^,]+)$', '\2 \1'), NFKD)),
      '[\u0300-\u036f''’‘`.]', '', 'g'), 'æ', 'ae'), 'Æ', 'ae'), 'œ', 'oe'), 'Œ', 'oe'), 'ß', 'ss'), 'þ', 'th'), 'Þ', 'th'), 'øØłŁđĐðÐı', 'oollddddi'),
    '[\x01-\x2f\x3a-\x60\x7b-\xbf\u2000-\u206f]+', ' ', 'g') || ' ', ' (jr|sr|ii|iii|mr|mrs|ms|dr)(?= )', '', 'g'), ' +', ' ', 'g'))
$name$;

-- The words of a gn_name, and every row of words next to each other as one: o, brien, and obrien.
create or replace function gn_runs(folded text) returns text[] language sql immutable parallel safe set search_path = pg_catalog as $runs$
  select coalesce(array_agg(array_to_string(w[i:j], '')), '{}') from (select string_to_array(folded, ' ') as w) q, generate_subscripts(w, 1) i, generate_series(i, cardinality(w)) j
$runs$;

-- Two children may be one: the same name, also when only one of them has a middle name.
create or replace function gn_one_name(a text, b text) returns boolean language sql immutable parallel safe set search_path = public, pg_catalog, pg_temp as $one$
  select replace(x, ' ', '') <> '' and (replace(x, ' ', '') = replace(y, ' ', '')
      or (x like '% %' and y like '% %' and (string_to_array(x, ' ') <@ gn_runs(y) or string_to_array(y, ' ') <@ gn_runs(x))))
    from (select gn_name(a) as x, gn_name(b) as y) q
$one$;

revoke all on function gn_name(text), gn_runs(text), gn_one_name(text, text) from public;

-- One child, once, so an allergy is written in one place. A camp child is not a student: no
-- membership, no bill, no automatic message. member_id links the student when there is one.
create table if not exists gn_kids (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  member_id uuid unique references members (id),
  first_name text not null,
  last_name text not null,
  birth_date date,
  age integer check (age between 0 and 17),
  parent_name text,
  parent_phone text,
  parent_email text,
  emergency_name text,
  emergency_phone text,
  allergies text,
  no_allergies_on date,
  no_allergies_by text,
  pickup jsonb not null default '[]' check (jsonb_typeof(pickup) = 'array'),
  may_not jsonb not null default '[]' check (jsonb_typeof(may_not) = 'array'),
  grade text,
  school text,
  arrives text,
  days text[] check (days <@ array['mon', 'tue', 'wed', 'thu', 'fri']::text[]),
  waiver_on date,
  waiver_note text,
  note text,
  source text not null default 'crm' check (source in ('crm', 'gymdesk')),
  gymdesk_ref text,
  gymdesk_refs text[] not null default '{}',
  staff_changed_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz not null default now(),
  joined_to uuid references gn_kids (id),
  joined_by text,
  joined_at timestamptz,
  not_same uuid[] not null default '{}',
  may_be uuid[] not null default '{}',
  constraint gn_kids_allergy_answer_chk check (allergies is null or no_allergies_on is null)
);

-- Their own lines, so a copy of this table without them gets them too.
alter table gn_kids add column if not exists parent_by text;
alter table gn_kids add column if not exists parent_at timestamptz;

create unique index if not exists gn_kids_gymdesk_uidx on gn_kids (gymdesk_ref) where gymdesk_ref is not null;

comment on table gn_kids is
  'A child in a Go Ninja program. What Go Ninja staff wrote down is here. What the student page says is read from members and member_contacts and is never copied here.';
comment on column gn_kids.allergies is
  'Allergies and medical, in words. Empty means nobody has said, never that there are none. See no_allergies_on.';
comment on column gn_kids.no_allergies_on is 'The day a parent said there are none. no_allergies_by is the login that wrote it down.';
comment on column gn_kids.pickup is
  'Who else can pick this child up: [{name, phone, relation, by, at}]. by is the login that put the name there or changed it, and at is when.';
comment on column gn_kids.parent_at is 'When parent_name was typed or changed in the CRM, and parent_by is the login. Empty for a name from GymDesk.';
comment on column gn_kids.may_not is 'People who may not pick this child up: [{name, note}].';
comment on column gn_kids.days is 'After School days. Empty means every school day.';
comment on column gn_kids.joined_to is
  'This row was the same child as another one. Everything moved there. The row stays, and no list shows it.';
comment on column gn_kids.not_same is 'Rows with the same name that staff said are another child.';
comment on column gn_kids.may_be is
  'Rows under the same GymDesk number whose name is not in the newest list any more. It may be this child under an older name, so the page asks.';
comment on column gn_kids.gymdesk_refs is
  'Every GymDesk number of this child with the name it had there, as codes. GymDesk can have one child twice, and a later list may have only the second number.';
comment on column gn_kids.staff_changed_at is 'Staff changed this child in the CRM. Loading a newer GymDesk list never overwrites it.';

-- One child on one camp week or night.
create table if not exists gn_spots (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references gn_sessions (id),
  kid_id uuid not null references gn_kids (id),
  status text not null default 'on' check (status in ('on', 'off')),
  arrives text,
  paid_how text not null default 'not_paid' check (paid_how in ('not_paid', 'gymdesk', 'other')),
  paid_cents integer check (paid_cents >= 0),
  paid_note text,
  note text,
  source text not null default 'crm' check (source in ('crm', 'gymdesk')),
  gymdesk_ref text,
  client_key text,
  staff_changed_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz not null default now(),
  off_by text,
  off_at timestamptz,
  off_reason text
);

create unique index if not exists gn_spots_one_uidx on gn_spots (session_id, kid_id) where status = 'on';
create unique index if not exists gn_spots_gymdesk_uidx on gn_spots (session_id, gymdesk_ref) where gymdesk_ref is not null;
create unique index if not exists gn_spots_press_uidx on gn_spots (client_key) where client_key is not null;
create index if not exists gn_spots_kid_idx on gn_spots (kid_id);

comment on table gn_spots is
  'A child on a camp week, no-school day, or night. Taking a child off keeps the row, with who and why.';
comment on column gn_spots.paid_how is
  'A note for the desk, never CRM income. No money code reads it. gymdesk: paid in GymDesk. other: an owner says it was paid another way.';

alter table gn_kids enable row level security;
alter table gn_spots enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on gn_kids, gn_spots from anon, authenticated';
    execute 'revoke all on function gn_name(text), gn_runs(text), gn_one_name(text, text) from anon, authenticated';
  end if;
end $$;
