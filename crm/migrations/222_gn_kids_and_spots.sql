-- Go Ninja children: one row for each child, with allergies and who can pick up, and which camp
-- weeks and nights they are on.
--
-- Numbered 222. It follows 221_gn_sessions.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows, and adds none.
-- Safe to apply before the new Worker.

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
  staff_changed_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz not null default now(),
  joined_to uuid references gn_kids (id),
  joined_by text,
  joined_at timestamptz,
  not_same uuid[] not null default '{}',
  constraint gn_kids_allergy_answer_chk check (allergies is null or no_allergies_on is null)
);

create unique index if not exists gn_kids_gymdesk_uidx on gn_kids (gymdesk_ref) where gymdesk_ref is not null;

comment on table gn_kids is
  'A child in a Go Ninja program. What Go Ninja staff wrote down is here. What the student page says is read from members and member_contacts and is never copied here.';
comment on column gn_kids.allergies is
  'Allergies and medical, in words. Empty means nobody has said, never that there are none. See no_allergies_on.';
comment on column gn_kids.no_allergies_on is 'The day a parent said there are none. no_allergies_by is the login that wrote it down.';
comment on column gn_kids.may_not is 'People who may not pick this child up: [{name, note}].';
comment on column gn_kids.days is 'After School days. Empty means every school day.';
comment on column gn_kids.joined_to is
  'This row was the same child as another one. Everything moved there. The row stays, and no list shows it.';
comment on column gn_kids.not_same is 'Rows with the same name that staff said are another child.';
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
  end if;
end $$;
