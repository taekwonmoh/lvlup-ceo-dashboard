-- Booking and paying for Go Ninja camp weeks, no-school days, and Parent Night Out: prices, one
-- payment for several weeks and children, and what each place was paid with.
--
-- Numbered 224. It follows 223_gn_visits.sql.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows. It adds the
-- owner's prices, and never writes over one that is there.
-- Safe to apply before the new Worker. Nothing can be booked: every switch and every date starts off.

-- ---------------------------------------------------------------------------
-- Switches, the waiver, and prices.
-- ---------------------------------------------------------------------------

alter table gn_settings add column if not exists book_weeks_on boolean not null default false;
alter table gn_settings add column if not exists book_days_on boolean not null default false;
alter table gn_settings add column if not exists book_nights_on boolean not null default false;
alter table gn_settings add column if not exists refund_days integer not null default 14 check (refund_days between 0 and 120);
alter table gn_settings add column if not exists waiver_text text;
alter table gn_settings add column if not exists waiver_version text;

comment on column gn_settings.book_weeks_on is 'Families can book Summer Camp on goninja.net. Off until an owner turns it on. Turning it off touches nobody who paid.';
comment on column gn_settings.book_days_on is 'The same for no-school days.';
comment on column gn_settings.book_nights_on is 'The same for Parent Night Out.';
comment on column gn_settings.refund_days is 'Summer Camp: a child taken off this many days or more before the first day gets everything back. No-school days and nights count 24 hours instead, and have credits (gn_credits).';
comment on column gn_settings.waiver_text is 'The words a family signs, exactly as an owner saved them. Empty: they sign at the front desk.';

alter table gn_sessions add column if not exists book_open boolean not null default false;
alter table gn_sessions add column if not exists price_cents integer check (price_cents between 100 and 500000);
alter table gn_sessions add column if not exists after_school_cents integer check (after_school_cents between 100 and 500000);

comment on column gn_sessions.book_open is 'This date is on the website, when its program is on. Off for every new date, so nothing is sold by accident.';
comment on column gn_sessions.price_cents is 'Its own price. Empty: the usual one in gn_prices.';

create table if not exists gn_prices (
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  kind text not null check (kind in ('summer_week', 'no_school_day', 'parent_night_out')),
  from_day date not null default '2000-01-01',
  cents integer not null check (cents between 100 and 500000),
  after_school_cents integer check (after_school_cents between 100 and 500000),
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (location_id, kind, from_day)
);

comment on table gn_prices is
  'The full price for one child. A date uses the row with the newest from_day that is not after its first day. 2000-01-01 is for every date.';

create table if not exists gn_price_steps (
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  kind text not null check (kind in ('summer_week', 'no_school_day', 'parent_night_out')),
  until_day date not null,
  percent_off integer not null check (percent_off between 1 and 90),
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (location_id, kind, until_day)
);

comment on table gn_price_steps is
  'Early prices: percent_off for somebody who pays on or before until_day, Wisconsin calendar. The first step that has not ended counts.';

-- The owner's prices of Dec 25, 2026. One that is there already stays.
insert into gn_prices (location_id, kind, from_day, cents, after_school_cents)
select v.location_id, v.kind, v.from_day::date, v.cents, v.after_school_cents from (values
    ('goninjaW', 'summer_week', '2000-01-01', 29900, null::integer), ('goninjaW', 'summer_week', '2027-08-01', 31900, null), ('goninjaV', 'summer_week', '2000-01-01', 28900, null),
    ('goninjaW', 'no_school_day', '2000-01-01', 7000, 3500), ('goninjaV', 'no_school_day', '2000-01-01', 7000, 3500),
    ('goninjaW', 'parent_night_out', '2000-01-01', 3500, null), ('goninjaV', 'parent_night_out', '2000-01-01', 3500, null)
  ) v(location_id, kind, from_day, cents, after_school_cents)
 where exists (select 1 from locations l where l.id = v.location_id)
   and not exists (select 1 from gn_prices p where p.location_id = v.location_id and p.kind = v.kind and p.updated_by is not null)
on conflict do nothing;

insert into gn_price_steps (location_id, kind, until_day, percent_off)
select v.location_id, 'summer_week', v.until_day::date, v.percent_off from (values
    ('goninjaW', '2026-12-31', 10), ('goninjaW', '2027-02-28', 5), ('goninjaV', '2026-12-31', 10), ('goninjaV', '2027-02-28', 5)
  ) v(location_id, until_day, percent_off)
 where exists (select 1 from locations l where l.id = v.location_id)
   and not exists (select 1 from gn_prices p where p.location_id = v.location_id and p.kind = 'summer_week' and p.updated_by is not null)
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- One payment.
-- ---------------------------------------------------------------------------

-- One press of Pay, with the same key as its row in billing_gateway_claims. While it is
-- 'checking' its places count as taken. It holds no card number and no card token.
create table if not exists gn_orders (
  id uuid primary key default gen_random_uuid(),
  claim_key text not null unique check (claim_key ~ '^camp:[A-Za-z0-9_-]{16,64}$'),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  merchant_location_id text not null,
  channel text not null check (channel in ('online', 'desk')),
  buyer_name text not null,
  buyer_email text not null,
  buyer_phone text not null,
  quote jsonb not null,
  total_cents integer not null check (total_cents > 0),
  invoice_number text not null unique,
  method_label text,
  last4 text check (last4 ~ '^[0-9]{4}$'),
  transaction_id text,
  status text not null default 'checking' check (status in ('checking', 'paid', 'declined')),
  family_code text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  recorded_by text not null,
  held_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists gn_orders_checking_idx on gn_orders (location_id, created_at) where status = 'checking';
create index if not exists gn_orders_buyer_idx on gn_orders (location_id, lower(buyer_email));

comment on table gn_orders is 'A payment for Go Ninja camps and nights. checking: nobody knows yet whether the card was charged, so its places are kept and it is never charged again.';
comment on column gn_orders.held_until is 'Only for a payment on the website that was declined. Until then it still counts as being checked, and its places as taken, so the number of spots says nothing about whether a card was sent. Nothing has to end it.';
comment on column gn_orders.family_code is 'In the private link of the family. Whoever has it sees this booking.';

-- What the family typed. gn_kids is what staff read; the private page shows only this.
create table if not exists gn_order_kids (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references gn_orders (id),
  n integer not null,
  first_name text not null,
  last_name text not null,
  birth_date date,
  age integer check (age between 0 and 17),
  after_school_member_id uuid references members (id),
  asked_kid_id uuid references gn_kids (id),
  asked_member_id uuid references members (id),
  kid_id uuid references gn_kids (id),
  allergies text,
  no_allergies_on date,
  emergency_name text,
  emergency_phone text,
  pickup jsonb not null default '[]' check (jsonb_typeof(pickup) = 'array'),
  may_not jsonb not null default '[]' check (jsonb_typeof(may_not) = 'array'),
  waiver_signed_at timestamptz,
  waiver_signer text,
  waiver_version text,
  waiver_text_hash text,
  made_kid boolean not null default false,
  held boolean not null default false,
  told_answer text check (told_answer in ('used', 'not_used')),
  told_at timestamptz,
  told_by text,
  told_checked jsonb check (jsonb_typeof(told_checked) = 'object'),
  applied jsonb check (jsonb_typeof(applied) = 'object'),
  waits jsonb check (jsonb_typeof(waits) = 'object'),
  unique (order_id, n),
  constraint gn_order_kids_allergy_answer_chk check (allergies is null or no_allergies_on is null),
  constraint gn_order_kids_waiver_chk check ((waiver_signed_at is null) = (waiver_signer is null) and (waiver_signed_at is null) = (waiver_text_hash is null))
);

comment on table gn_order_kids is 'A child of one payment, as the family typed it, with the answers they gave. kid_id is the child on the lists. It can be a row that was joined to another one.';
comment on column gn_order_kids.held is 'Typed on the website about a child we already had, or who has the same name as one. Anybody can type that, so who can pick up, who may not, and the emergency contact wait here until staff asked a parent on file.';
comment on column gn_order_kids.applied is 'What of a held answer is on the child now. told_answer is what staff pressed, and is empty again when the family types something new.';
comment on column gn_order_kids.waits is 'What staff have to ask a parent about: the names, and which of the other parts. Empty: nothing. An answer staff gave, or a person staff took off, is not asked about again because the family saves something else.';
comment on column gn_order_kids.told_checked is 'Who somebody typed online may NOT pick up, what staff checked about it, and with whom.';

-- One child on one date, and what it cost. Its line in the payments has this id as ref_id.
create table if not exists gn_order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references gn_orders (id),
  order_kid_id uuid not null references gn_order_kids (id),
  n integer not null,
  session_id uuid not null references gn_sessions (id),
  list_cents integer not null check (list_cents > 0),
  cents integer not null check (cents > 0),
  fee_cents integer not null default 0 check (fee_cents >= 0),
  price_kind text not null check (price_kind in ('full', 'early', 'after_school', 'special')),
  percent_off integer check (percent_off between 0 and 100),
  price_reason text,
  needs_place boolean not null default false,
  needs_place_why text,
  move_asked_at timestamptz,
  move_asked_session uuid references gn_sessions (id),
  move_asked_note text,
  unique (order_id, n),
  unique (order_kid_id, session_id),
  constraint gn_order_items_special_chk check (price_kind <> 'special' or price_reason is not null)
);

create index if not exists gn_order_items_session_idx on gn_order_items (session_id);
create index if not exists gn_order_items_place_idx on gn_order_items (order_id) where needs_place;

comment on table gn_order_items is 'One child on one date in a payment. session_id is what was bought, and stays when the child moves. Where the child is now is in gn_spots.';
comment on column gn_order_items.needs_place is 'The money came and there was no spot. Staff give the child another date, or give the money back.';

-- Somebody tried to pay online for a child who is on that date already. It can be the family, and it
-- can be a stranger who asks week by week. So the page gets the same answer as for a card the bank
-- refused, no card is charged, and every date of this child answers the same until `until`. It ends
-- earlier when the child is on none of these dates any more. The bank itself never sees such a try,
-- so somebody who can look at the card's own list of tries can still tell.
create table if not exists gn_book_stops (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  order_id uuid not null references gn_orders (id),
  first_name text not null,
  last_name text not null,
  birth_date date,
  session_ids uuid[] not null,
  tries integer not null default 1 check (tries > 0),
  created_at timestamptz not null default now(),
  until timestamptz not null default now() + interval '24 hours',
  seen_at timestamptz,
  seen_by text,
  constraint gn_book_stops_seen_chk check ((seen_at is null) = (seen_by is null))
);

create index if not exists gn_book_stops_until_idx on gn_book_stops (until);

comment on table gn_book_stops is 'A child who is booked already, and somebody tried to pay online again. Staff look at it under Needs a look. Until it ends, or staff open it, the website books no date for this child.';

-- The people staff took off the two lists of a child, by name. A family that saves its private page
-- again does not bring them back.
alter table gn_kids add column if not exists taken_off jsonb not null default '{}' check (jsonb_typeof(taken_off) = 'object');
comment on column gn_kids.taken_off is 'Names staff took off who can pick up, and who may not: {pickup: [...], mayNot: [...]}. A name leaves this when staff put the person back.';

-- What staff checked before somebody left with a child, when a name was typed online as "may NOT pick up".
-- A waiver is with the company of one location. waiver_on and waiver_note are for the location of the line.
alter table gn_kids add column if not exists waivers jsonb not null default '{}' check (jsonb_typeof(waivers) = 'object');
comment on column gn_kids.waivers is 'Waivers signed for another location than location_id: {"goninjaV": {"on": "2027-02-01", "note": "..."}}. The one for location_id is in waiver_on and waiver_note.';
alter table gn_order_kids add column if not exists waivers jsonb not null default '{}' check (jsonb_typeof(waivers) = 'object');
comment on column gn_order_kids.waivers is 'Signed online for a date at the other location, booked with a free credit: {"goninjaV": {"at", "signer", "version", "hash"}}. The one for the location of the payment is in the waiver_ columns.';

alter table gn_visits add column if not exists told_checked jsonb check (jsonb_typeof(told_checked) = 'object');
comment on column gn_visits.told_checked is 'Somebody typed online that this person may NOT pick up: the names, what staff checked, and with whom.';

-- ---------------------------------------------------------------------------
-- A place paid by card.
-- ---------------------------------------------------------------------------

alter table gn_spots add column if not exists order_item_id uuid references gn_order_items (id);
alter table gn_spots add column if not exists refund_due_cents integer check (refund_due_cents >= 0);
alter table gn_spots add column if not exists used_move boolean not null default false;
alter table gn_spots add column if not exists moved_from uuid references gn_spots (id);
alter table gn_spots add column if not exists moved_difference_cents integer;
alter table gn_spots add column if not exists kept_back_cents integer check (kept_back_cents >= 0);
alter table gn_spots add column if not exists kept_price_cents integer check (kept_price_cents >= 0);
alter table gn_spots add column if not exists after_cancel_at timestamptz;
alter table gn_spots add column if not exists after_cancel_by text;
alter table gn_spots drop constraint if exists gn_spots_paid_how_check;
alter table gn_spots add constraint gn_spots_paid_how_check check (paid_how in ('not_paid', 'gymdesk', 'other', 'card', 'credit'));
alter table gn_spots drop constraint if exists gn_spots_card_chk;
alter table gn_spots add constraint gn_spots_card_chk check ((paid_how = 'card') = (order_item_id is not null));
create unique index if not exists gn_spots_item_uidx on gn_spots (order_item_id) where status = 'on' and order_item_id is not null;
create index if not exists gn_spots_items_idx on gn_spots (order_item_id) where order_item_id is not null;

comment on column gn_spots.order_item_id is 'Paid by card in the CRM: paid_how is card, and this is the payment. Every other paid_how is a note for the desk, never CRM income.';
comment on column gn_spots.refund_due_cents is 'What was owed back when the child was taken off, by the rule or by a manager. The refund itself is in the payments.';
comment on column gn_spots.after_cancel_at is 'We canceled the date after this child was taken off without money and without a credit, and an owner or a manager answered what goes back. Until then it is under Needs a look.';
comment on column gn_spots.used_move is 'The child was moved too late for a refund, so there is none later either.';
comment on column gn_spots.moved_difference_cents is 'After a move: what the new date costs more, or less, than was paid. Nobody was charged or given anything for it.';
comment on column gn_spots.kept_back_cents is 'The money went back and staff said the child still comes. How much had gone back then, without what an owner or a manager gave back on purpose while the child kept the spot, so the page asks again when more does.';

comment on column gn_spots.kept_price_cents is 'Of kept_back_cents, what made the price lower, such as an early price. The rest was the difference to a cheaper week. A lower price goes along when the child moves again.';

-- A no-school day or a night that was taken off in the last 24 hours: no money, and one free date of
-- the same program for this child, at either location, without an end. A row is one credit. It is
-- used on one spot, and is free again when that spot is taken off in time. It ends when the child is
-- put back on the first date, or when a manager gives the money instead: never both.
create table if not exists gn_credits (
  id uuid primary key default gen_random_uuid(),
  kid_id uuid not null references gn_kids (id),
  kind text not null check (kind in ('no_school_day', 'parent_night_out')),
  location_id text not null references locations (id) check (location_id in ('goninjaW', 'goninjaV')),
  from_spot_id uuid not null references gn_spots (id),
  order_item_id uuid references gn_order_items (id),
  why text not null,
  made_by text not null,
  made_at timestamptz not null default now(),
  used_spot_id uuid references gn_spots (id),
  used_by text,
  used_at timestamptz,
  ended_at timestamptz,
  ended_by text,
  ended_why text,
  constraint gn_credits_used_chk check ((used_spot_id is null) = (used_at is null) and (used_at is null) = (used_by is null)),
  constraint gn_credits_ended_chk check ((ended_at is null) = (ended_by is null) and (ended_at is null) = (ended_why is null)),
  constraint gn_credits_one_end_chk check (used_at is null or ended_at is null)
);

create unique index if not exists gn_credits_from_uidx on gn_credits (from_spot_id) where ended_at is null;
create unique index if not exists gn_credits_item_uidx on gn_credits (order_item_id) where ended_at is null and order_item_id is not null;
create unique index if not exists gn_credits_used_uidx on gn_credits (used_spot_id) where used_spot_id is not null;
create index if not exists gn_credits_kid_idx on gn_credits (kid_id) where ended_at is null;

comment on table gn_credits is 'One free no-school day or Parent Night Out for a child who was taken off less than 24 hours before the start. No card is charged for it and it is never income.';
comment on column gn_credits.location_id is 'Where the first date was. The credit is good at both locations.';
comment on column gn_credits.order_item_id is 'The card payment it came from. While the credit is there, that payment is not refunded. Empty: paid in GymDesk or another way.';
comment on column gn_credits.used_spot_id is 'The spot it paid for. Empty again when the child was taken off that one in time.';

alter table gn_spots add column if not exists credit_id uuid references gn_credits (id);
alter table gn_spots drop constraint if exists gn_spots_credit_chk;
alter table gn_spots add constraint gn_spots_credit_chk check ((paid_how = 'credit') = (credit_id is not null));
create unique index if not exists gn_spots_credit_uidx on gn_spots (credit_id) where status = 'on' and credit_id is not null;

comment on column gn_spots.credit_id is 'Booked with a free credit: paid_how is credit. Nothing was charged for it.';

-- What is left of a line that was paid by card: with the card fee, without what went back.
create or replace function gn_item_left(item uuid) returns integer
language sql stable set search_path = public, pg_temp as $left$
  select greatest(0, i.cents + i.fee_cents + coalesce((select sum(p.amount_cents + p.tax_cents + p.fee_cents) from manual_payments p
      where p.ref_id = i.id::text and p.entry_type in ('refund', 'void', 'return', 'chargeback') and p.status = 'paid'), 0))::integer
    from gn_order_items i where i.id = item
$left$;

-- The same as in 223, and a card payment is never lost when two lines become one.
create or replace function gn_join_kids(keep_id uuid, gone_id uuid, who text) returns void
language plpgsql set search_path = public, pg_temp as $join$
declare
  k gn_kids%rowtype; g gn_kids%rowtype; a gn_spots%rowtype; b gn_spots%rowtype; v gn_visits%rowtype; w gn_visits%rowtype; also text[] := '{}'; a_left integer; b_left integer; takes boolean; signed jsonb; closed uuid[] := '{}'; pays gn_spots%rowtype; goes gn_spots%rowtype;
  one_parent boolean; kind text; more jsonb := '[]'; off_names jsonb := '[]'; names text[] := '{}'; phones text[] := '{}'; emails text[] := '{}';
  -- What gn-bring-over.ts writes on a place that is not in the newest list.
  missing constant text := 'Not in the newest GymDesk list. It may be canceled or moved there. Please check.';
begin
  perform 1 from gn_sessions where id in (select session_id from gn_spots where kid_id in (keep_id, gone_id)) order by id for update;
  perform 1 from gn_kids where id in (keep_id, gone_id) order by id for update;
  select * into k from gn_kids where id = keep_id;
  select * into g from gn_kids where id = gone_id;
  if g.joined_to = keep_id then return; end if;
  if k.id is null or g.id is null or k.id = g.id or k.joined_to is not null or g.joined_to is not null or g.member_id is not null then
    raise exception 'gn_join_kids: these two rows cannot be joined';
  end if;

  -- Who is a parent already: the ones on the student's page, and the one written on the row that stays.
  if k.member_id is not null then
    select coalesce(array_agg(replace(gn_name(concat_ws(' ', x.first_name, x.last_name)), ' ', '')), '{}'), coalesce(array_agg(right(regexp_replace(x.phone, '\D', '', 'g'), 10)) filter (where x.phone <> ''), '{}'), coalesce(array_agg(lower(btrim(x.email))) filter (where x.email <> ''), '{}')
      into names, phones, emails from members m join guardian_families f on f.family_id = m.family_id join guardians x on x.id = f.guardian_id where m.id = k.member_id;
  end if;
  names := names || array_remove(array[replace(gn_name(k.parent_name), ' ', '')], '');
  phones := phones || array_remove(array[right(regexp_replace(coalesce(k.parent_phone, ''), '\D', '', 'g'), 10)], '');
  emails := emails || array_remove(array[lower(btrim(coalesce(k.parent_email, '')))], '');
  -- One parent has one name. Without a name on both, the same phone or email says it, unless the emails differ.
  -- An email stays with its own parent.
  one_parent := k.member_id is null and case when k.parent_name is not null and g.parent_name is not null then replace(gn_name(k.parent_name), ' ', '') = replace(gn_name(g.parent_name), ' ', '')
    else (k.parent_name is null and k.parent_phone is null and k.parent_email is null) or lower(btrim(g.parent_email)) = any (emails)
      or (right(regexp_replace(g.parent_phone, '\D', '', 'g'), 10) = any (phones) and (k.parent_email is null or g.parent_email is null)) end;
  one_parent := coalesce(one_parent, false);

  -- What does not fit in a field of its own is written in the note, so nobody loses a parent, a phone number, or an email.
  kind := case
    when g.parent_name is not null and not (replace(gn_name(g.parent_name), ' ', '') = any (names)) and not (one_parent and k.parent_name is null) then 'Another parent: '
    when g.parent_phone is not null and not (right(regexp_replace(g.parent_phone, '\D', '', 'g'), 10) = any (phones)) and not (one_parent and k.parent_phone is null) then 'Another parent phone: '
    when g.parent_email is not null and not (lower(btrim(g.parent_email)) = any (emails)) and not (one_parent and k.parent_email is null) then 'Another parent email: ' end;
  if kind is not null then also := also || (kind || concat_ws(' ', g.parent_name, g.parent_phone, g.parent_email)); end if;
  -- A parent on file could always pick up, so that stays true.
  -- Not somebody who only paid on the website for a child with this name: nobody asked the parent on file yet.
  if g.parent_name is not null and not one_parent and not (replace(gn_name(g.parent_name), ' ', '') = any (names))
     and not exists (select 1 from gn_order_kids c where c.kid_id = gone_id and c.held and c.told_answer is null) then
    more := jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('name', g.parent_name, 'phone', coalesce(g.parent_phone, ''), 'relation', 'Parent', 'by', g.parent_by, 'at', g.parent_at)));
  end if;
  -- Somebody staff took off one of the two lines does not come back from the other one. The note says so.
  select coalesce(jsonb_agg(distinct x), '[]') into off_names from jsonb_array_elements_text(coalesce(k.taken_off->'pickup', '[]') || coalesce(g.taken_off->'pickup', '[]')) x;
  also := also || array(select 'Staff took this person off the pickup list of one of the two lines: ' || (y->>'name') from jsonb_array_elements(k.pickup || g.pickup) y
    where exists (select 1 from jsonb_array_elements_text(off_names) x where gn_name(x) = gn_name(y->>'name')));
  if (g.emergency_name is not null or g.emergency_phone is not null) and (k.emergency_name is not null or k.emergency_phone is not null)
     and (g.emergency_name, g.emergency_phone) is distinct from (k.emergency_name, k.emergency_phone) then
    also := also || ('Another emergency contact: ' || concat_ws(' ', g.emergency_name, g.emergency_phone));
  end if;
  if k.member_id is null and gn_name(concat_ws(' ', g.first_name, g.last_name)) <> gn_name(concat_ws(' ', k.first_name, k.last_name)) then also := also || ('Also written as ' || concat_ws(' ', g.first_name, g.last_name)); end if;
  if g.birth_date <> k.birth_date then also := also || ('Another birthday: ' || to_char(g.birth_date, 'FMMM/FMDD/YYYY')); end if;
  if lower(btrim(g.grade)) <> lower(btrim(k.grade)) then also := also || ('Another grade: ' || g.grade); end if;
  if lower(btrim(g.school)) <> lower(btrim(k.school)) then also := also || ('Another school: ' || g.school); end if;
  if lower(btrim(g.arrives)) <> lower(btrim(k.arrives)) then also := also || ('Another way of getting here: ' || g.arrives); end if;
  -- A waiver counts for the location it was signed for, and the two lines can have two locations.
  signed := g.waivers || case when g.waiver_on is not null or g.waiver_note is not null then jsonb_build_object(g.location_id, jsonb_strip_nulls(jsonb_build_object('on', g.waiver_on, 'note', g.waiver_note))) else '{}' end;
  if lower(btrim(signed->k.location_id->>'note')) <> lower(btrim(k.waiver_note)) then also := also || ('Another waiver note: ' || (signed->k.location_id->>'note')); end if;

  update gn_kids set
    allergies = case when k.allergies is null then g.allergies when g.allergies is null or lower(btrim(g.allergies)) = lower(btrim(k.allergies)) then k.allergies else k.allergies || '. ' || g.allergies end,
    no_allergies_on = case when k.allergies is null and g.allergies is null then coalesce(k.no_allergies_on, g.no_allergies_on) end,
    no_allergies_by = case when k.allergies is null and g.allergies is null then case when k.no_allergies_on is not null then k.no_allergies_by else g.no_allergies_by end end,
    pickup = coalesce((select jsonb_agg(z.person order by z.n) from (
        select y.person, y.n from jsonb_array_elements(k.pickup) with ordinality y(person, n)
        union all
        select x.person, 1000 + x.n from jsonb_array_elements(g.pickup || more) with ordinality x(person, n)
         where not exists (select 1 from jsonb_array_elements(k.pickup) y where gn_name(y->>'name') = gn_name(x.person->>'name') and coalesce(x.person->>'phone', '') in ('', y->>'phone'))) z
      where not exists (select 1 from jsonb_array_elements_text(off_names) t where gn_name(t) = gn_name(z.person->>'name'))), '[]'),
    taken_off = jsonb_strip_nulls(jsonb_build_object('pickup', nullif(off_names, '[]'), 'mayNot', (select jsonb_agg(distinct x) from jsonb_array_elements_text(coalesce(k.taken_off->'mayNot', '[]') || coalesce(g.taken_off->'mayNot', '[]')) x))),
    may_not = k.may_not || coalesce((select jsonb_agg(x) from jsonb_array_elements(g.may_not) x where not (k.may_not @> jsonb_build_array(x))), '[]'),
    birth_date = coalesce(k.birth_date, g.birth_date), age = coalesce(k.age, g.age),
    parent_name = case when one_parent then coalesce(k.parent_name, g.parent_name) else k.parent_name end,
    parent_by = case when one_parent and k.parent_name is null then g.parent_by else k.parent_by end, parent_at = case when one_parent and k.parent_name is null then g.parent_at else k.parent_at end,
    parent_phone = case when one_parent then coalesce(k.parent_phone, g.parent_phone) else k.parent_phone end,
    parent_email = case when one_parent then coalesce(k.parent_email, g.parent_email) else k.parent_email end,
    emergency_name = case when k.emergency_name is null and k.emergency_phone is null then g.emergency_name else k.emergency_name end,
    emergency_phone = case when k.emergency_name is null and k.emergency_phone is null then g.emergency_phone else k.emergency_phone end,
    grade = coalesce(k.grade, g.grade), school = coalesce(k.school, g.school), arrives = coalesce(k.arrives, g.arrives), days = coalesce(k.days, g.days),
    waiver_on = coalesce(k.waiver_on, (signed->k.location_id->>'on')::date), waiver_note = coalesce(k.waiver_note, signed->k.location_id->>'note'), waivers = (signed - k.location_id) || k.waivers,
    note = nullif(concat_ws(E'\n', k.note, case when g.note is distinct from k.note then g.note end, nullif(array_to_string(also, E'\n'), '')), ''),
    not_same = array(select distinct x from unnest(k.not_same || g.not_same) x where x not in (keep_id, gone_id)),
    may_be = array(select distinct x from unnest(k.may_be || g.may_be) x where x not in (keep_id, gone_id)),
    staff_changed_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp()
  where id = keep_id;

  -- Both on one date is one place. The one with a payment written on it gives it to the one that stays.
  for b in select * from gn_spots where kid_id = gone_id and status = 'on' order by id for update loop
    select * into a from gn_spots where session_id = b.session_id and kid_id = keep_id and status = 'on' for update;
    continue when not found;
    -- One payment stays on the place. The one with more money left in it counts, and the one that is
    -- there when it is the same. A payment that went back pays for nothing any more, and what is left
    -- of the other card payment is owed back. Under the lock of a refund, so none is on its way unseen.
    -- Money beats a free credit, also when it was paid in GymDesk or another way: then the credit is free again.
    perform pg_advisory_xact_lock(hashtext('refund:' || ref)) from (select distinct p.payment_ref::text as ref from manual_payments p
      where p.entry_type = 'payment' and p.ref_id in (a.order_item_id::text, b.order_item_id::text) order by 1) r;
    a_left := gn_item_left(a.order_item_id);
    b_left := gn_item_left(b.order_item_id);
    takes := b.paid_how <> 'not_paid' and (a.paid_how = 'not_paid' or (a.credit_id is not null and (b_left > 0 or b.paid_how in ('gymdesk', 'other'))) or (a.order_item_id is not null and (b.order_item_id is not null and b_left > a_left or b.order_item_id is null and a_left = 0)));
    if takes then pays := b; goes := a; else pays := a; goes := b; end if;
    -- Without a card payment the closed line keeps what was written on it.
    if a.order_item_id is null and b.order_item_id is null and not (takes and a.credit_id is not null) then goes := b; end if;
    update gn_spots set status = 'off', off_by = who, off_at = clock_timestamp(), off_reason = 'The same child was on this list twice.',
      paid_how = goes.paid_how, paid_cents = goes.paid_cents, order_item_id = goes.order_item_id, credit_id = goes.credit_id, kept_back_cents = goes.kept_back_cents, kept_price_cents = goes.kept_price_cents, used_move = goes.used_move, moved_difference_cents = goes.moved_difference_cents,
      refund_due_cents = case when goes.order_item_id is not null then case when takes then a_left else b_left end end,
      staff_changed_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp() where id = b.id;
    update gn_spots set
      paid_how = pays.paid_how, paid_cents = pays.paid_cents, order_item_id = pays.order_item_id, credit_id = pays.credit_id, kept_back_cents = pays.kept_back_cents, kept_price_cents = pays.kept_price_cents, moved_difference_cents = pays.moved_difference_cents,
      paid_note = case when takes then coalesce(b.paid_note, a.paid_note) else a.paid_note end,
      -- A late move counts for the payment it was made with. Without a payment it is only a note.
      used_move = pays.used_move or (goes.order_item_id is null and (a.used_move or b.used_move)),
      arrives = coalesce(a.arrives, b.arrives),
      note = nullif(concat_ws('. ', nullif(a.note, missing), case when b.note is distinct from a.note then nullif(b.note, missing) end, case when a.paid_how <> 'not_paid' and b.paid_how in ('gymdesk', 'other') and not takes and coalesce(b.paid_cents::text, b.paid_note) is not null then 'The other line said it was paid too: ' || concat_ws(' ', b.paid_how, '$' || round(b.paid_cents / 100.0, 2), b.paid_note) end), ''),
      staff_changed_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp() where id = a.id;
    closed := closed || a.id || b.id;
  end loop;
  update gn_spots set kid_id = keep_id where kid_id = gone_id;
  -- The credits go along. One that paid for a line that was closed here is free again.
  update gn_credits set kid_id = keep_id where kid_id = gone_id;
  update gn_credits c set used_spot_id = (select p.id from gn_spots p where p.credit_id = c.id and p.status = 'on') where c.kid_id = keep_id and c.used_spot_id is not null
     and exists (select 1 from gn_spots p where p.credit_id = c.id and p.status = 'on' and p.id <> c.used_spot_id);
  with free as (
    update gn_credits c set used_spot_id = null, used_by = null, used_at = null where c.used_spot_id = any (closed) and not exists (select 1 from gn_spots p where p.credit_id = c.id and p.status = 'on') returning c.id, c.location_id)
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id, at, detail)
    select who, 'gn_credit_back', 'gn_credit', free.id, free.location_id, clock_timestamp(), jsonb_build_object('text', 'The free credit is there again. The child was on one list twice, and the other line was paid for.', 'kidId', keep_id) from free;

  -- Checked in twice at one time is one visit, and the line that says who picked the child up counts.
  -- Picked up under one and checked in later under the other is a child who came back: both lines stay.
  for w in select * from gn_visits where kid_id = gone_id and undone_at is null order by arrived_at, id for update loop
    for v in select * from gn_visits where kid_id = keep_id and undone_at is null and on_day = w.on_day and program = w.program and session_id is not distinct from w.session_id
        and arrived_at < coalesce(w.left_at, 'infinity') and w.arrived_at < coalesce(left_at, 'infinity') order by arrived_at, id for update loop
      update gn_visits set undone_at = clock_timestamp(), undone_by = who, undone_what = 'here' where id = case when v.left_at is null and w.left_at is not null then v.id else w.id end;
      exit when not (v.left_at is null and w.left_at is not null);
    end loop;
  end loop;
  update gn_visits set kid_id = keep_id where kid_id = gone_id;

  update gn_kids set not_same = array_replace(not_same, gone_id, keep_id) where gone_id = any (not_same);
  update gn_kids set may_be = array_replace(may_be, gone_id, keep_id) where gone_id = any (may_be);
  update gn_kids set joined_to = keep_id where joined_to = gone_id;
  update gn_kids set joined_to = keep_id, joined_by = who, joined_at = clock_timestamp(), updated_by = who, updated_at = clock_timestamp() where id = gone_id;
  insert into audit_log (actor_email, action, entity_type, entity_id, location_id, at, detail)
    values (who, 'gn_kids_joined', 'gn_kid', keep_id, k.location_id, clock_timestamp(), jsonb_build_object('text', 'Put two lines for this child together.', 'before', to_jsonb(k), 'other', to_jsonb(g)));
end $join$;

revoke all on function gn_join_kids(uuid, uuid, text) from public;
revoke all on function gn_item_left(uuid) from public;

alter table gn_prices enable row level security;
alter table gn_price_steps enable row level security;
alter table gn_orders enable row level security;
alter table gn_order_kids enable row level security;
alter table gn_order_items enable row level security;
alter table gn_book_stops enable row level security;
alter table gn_credits enable row level security;

-- 212_party_bookings.sql got these three columns a few hours after it was first written. They are
-- there already where the finished file ran, and then nothing happens here. A database that ran the
-- first one is not asked again for 212, so it gets them now. The undo of 212 takes them away, not ours.
alter table party_rsvps add column if not exists desk_note text not null default '';
alter table party_rsvps add column if not exists desk_note_for text not null default '';
alter table party_rsvps add column if not exists listed_as jsonb;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on gn_prices, gn_price_steps, gn_orders, gn_order_kids, gn_order_items, gn_book_stops, gn_credits from anon, authenticated';
    execute 'revoke all on function gn_join_kids(uuid, uuid, text), gn_item_left(uuid) from anon, authenticated';
  end if;
end $$;
