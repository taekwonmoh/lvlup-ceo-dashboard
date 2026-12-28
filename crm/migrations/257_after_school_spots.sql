-- Go Ninja After School in Waunakee: how many children fit, the waitlist, a spot that is offered to
-- one family, and a sign-up from the website that staff still have to finish.
--
-- Numbered 257. 251 to 256 are taken, and 258 is for the LVLUP card.
-- Additive and idempotent. Safe to re-run, and safe while the older Worker runs: it reads none of it.
-- It changes no plan, membership, student, card, or bill. Every switch starts off.

create table if not exists gn_after_school (
  location_id text primary key references locations (id) check (location_id = 'goninjaW'),
  spots integer not null default 30 check (spots between 1 and 200),
  last_day date not null default '2027-06-09',
  weekly_cents integer not null default 12900 check (weekly_cents between 100 and 100000),
  lvlup_off_cents integer not null default 1000 check (lvlup_off_cents >= 0),
  sibling_off_cents integer not null default 1000 check (sibling_off_cents >= 0),
  signup_fee_cents integer not null default 10000 check (signup_fee_cents between 0 and 100000),
  bill_weekday smallint not null default 2 check (bill_weekday between 0 and 6),
  offer_hours integer not null default 48 check (offer_hours between 1 and 336),
  staff_on boolean not null default false,
  wait_on boolean not null default false,
  join_on boolean not null default false,
  email_on boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default clock_timestamp(),
  constraint gn_after_school_price_chk check (weekly_cents - lvlup_off_cents - sibling_off_cents >= 100),
  constraint gn_after_school_staff_first_chk check (staff_on or not (wait_on or join_on or email_on))
);

comment on table gn_after_school is
  'After School in Waunakee: the number of spots, the prices of a new student, and four switches that start off. Everything that takes a spot locks this one row first, so two people never take the last spot.';
comment on column gn_after_school.last_day is
  'The last day of the school year, for new students only. Changing it does not change a student who is here.';
comment on column gn_after_school.bill_weekday is '0 is Sunday. Tuesday is 2.';

insert into gn_after_school (location_id) select 'goninjaW' where exists (select 1 from locations where id = 'goninjaW')
  on conflict (location_id) do nothing;

create table if not exists gn_after_school_requests (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id) check (location_id = 'goninjaW'),
  source text not null check (source in ('staff', 'website')),
  status text not null check (status in ('waiting', 'offered', 'joining', 'joined', 'enrolled', 'removed')),
  press_key text unique,
  press_hash text,
  join_key text unique,
  join_hash text,
  add_key text unique,
  add_hash text,
  child_first text not null,
  child_last text not null,
  birth_date date not null,
  school text,
  grade text,
  wants_on date,
  child_key text not null,
  parent_name text not null,
  email text,
  phone text,
  note text,
  says_lvlup boolean not null default false,
  says_sibling boolean not null default false,
  asked_at timestamptz not null default clock_timestamp(),
  code text unique check (code ~ '^[0-9a-f]{64}$'),
  offered_at timestamptz,
  offered_by text,
  offer_reason text,
  offer_until timestamptz,
  join_until timestamptz,
  offer_starts_on date,
  link_sent_at timestamptz,
  asked_again jsonb,
  starts_on date,
  first_bill_on date,
  ends_on date,
  weekly_cents integer check (weekly_cents >= 0),
  signup_cents integer check (signup_cents >= 0),
  terms_text text,
  agreed_at timestamptz,
  care jsonb,
  waiver_signer text,
  waiver_version text,
  waiver_hash text,
  waiver_at timestamptz,
  customer_profile_id text,
  payment_profile_id text,
  card_brand text,
  card_last4 text check (card_last4 ~ '^[0-9]{4}$'),
  card_exp_month smallint,
  card_exp_year smallint,
  card_environment text check (card_environment in ('sandbox', 'live')),
  membership_id uuid references memberships (id) on delete set null,
  member_id uuid references members (id) on delete set null,
  kid_id uuid references gn_kids (id) on delete set null,
  made_kid boolean not null default false,
  held boolean not null default false,
  waits jsonb,
  applied jsonb,
  told_answer text check (told_answer in ('used', 'not_used')),
  told_at timestamptz,
  told_by text,
  told_checked jsonb,
  removed_at timestamptz,
  removed_by text,
  removed_why text,
  created_by text,
  created_at timestamptz not null default clock_timestamp(),
  updated_by text,
  updated_at timestamptz not null default clock_timestamp(),
  constraint gn_after_school_requests_offer_chk check (status <> 'offered' or (code is not null and offer_until is not null and starts_on is not null)),
  constraint gn_after_school_requests_joined_chk check (status <> 'joined' or (payment_profile_id is not null and starts_on is not null and weekly_cents is not null))
);

comment on table gn_after_school_requests is
  'Families who asked for After School: the waitlist in the order of asked_at, a spot held for one family until offer_until, and a website sign-up that staff finish. No card number is ever here, only the ids of the saved card and its last four digits.';
comment on column gn_after_school_requests.press_key is
  'One press of a button saves once: press_key put the family in line, join_key is the sign-up on the website, add_key is staff adding the student. Each has a hash of what was sent with it.';
comment on column gn_after_school_requests.join_until is
  'While a card is being saved the spot is held this long, also when the offer ends in the meantime.';
comment on column gn_after_school_requests.care is
  'Allergies, the emergency contact, and who may pick up, as the family typed it. Emptied once the student is added or the line is removed. While some of it waits for a parent on file, it stays.';
comment on column gn_after_school_requests.waits is
  'What was typed online about a child whose family was on file already, and that nobody confirmed yet. The same as in gn_order_kids: held, made_kid, applied, and the told_ columns too.';
comment on column gn_after_school_requests.offer_starts_on is
  'The first day of the offer. starts_on is the day the family chose, and it goes back to this one when the card is not saved.';
comment on column gn_after_school_requests.ends_on is
  'The last day the family agreed to on the website, or was added with. A later change of the school year does not make it longer.';
comment on column gn_after_school_requests.asked_again is
  'What somebody typed on the website later for a child who is in line already. It changes nothing by itself. Staff see it.';

-- One child is in line once.
create unique index if not exists gn_after_school_requests_child_uidx on gn_after_school_requests (child_key)
  where status in ('waiting', 'offered', 'joining', 'joined');
create index if not exists gn_after_school_requests_line_idx on gn_after_school_requests (location_id, status, asked_at);
create index if not exists gn_after_school_requests_waits_idx on gn_after_school_requests (kid_id) where waits is not null;

alter table gn_after_school enable row level security;
alter table gn_after_school_requests enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on gn_after_school, gn_after_school_requests from anon, authenticated';
  end if;
end $$;

-- The two records of emails have to know this kind: the one that keeps an email from going out twice,
-- and the log of what went out. Every kind that is there now stays, whichever files ran before this.
do $$
declare
  one record;
  kinds text[];
begin
  for one in select * from (values ('transactional_messages', 'transactional_messages_kind_check'), ('outbound_message_log', 'outbound_message_log_kind_check')) as t(tab, chk) loop
    select array_agg(distinct word[1]) into kinds
      from pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z0-9_]+)''', 'g') as word
     where c.conname = one.chk and c.conrelid = to_regclass(one.tab);
    -- No check at all takes every kind already.
    if kinds is not null and not 'after_school' = any (kinds) then
      execute format('alter table %I drop constraint %I', one.tab, one.chk);
      execute format('alter table %I add constraint %I check (kind in (%s))', one.tab, one.chk,
        (select string_agg(quote_literal(kind), ', ' order by kind) from unnest(kinds || 'after_school'::text) as kind));
    end if;
  end loop;
end $$;
