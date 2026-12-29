-- Movement Academy: the weekly Go Ninja classes, booked and paid on the same engine as camps.
-- A class is one gn_sessions row for one term, with one gn_session_days row for each weekly meeting.
-- Its price is its own (gn_sessions.price_cents), and its ages are its own.
--
-- Numbered 305. 275 to 304 are kept for the release that is being built beside this one.
-- Additive and idempotent. Safe to re-run, and safe to apply before the new Worker: the older Worker
-- never writes the new kind and never reads the new columns. Nothing is on: the switch starts off at
-- both locations, every class starts closed for the website, and no class is added here.
-- gn_credits keeps its two kinds. A Movement Academy class never has a free credit.

alter table gn_sessions drop constraint if exists gn_sessions_kind_check;
alter table gn_sessions add constraint gn_sessions_kind_check
  check (kind in ('summer_week', 'no_school_day', 'parent_night_out', 'movement_academy'));

alter table gn_prices drop constraint if exists gn_prices_kind_check;
alter table gn_prices add constraint gn_prices_kind_check
  check (kind in ('summer_week', 'no_school_day', 'parent_night_out', 'movement_academy'));

alter table gn_price_steps drop constraint if exists gn_price_steps_kind_check;
alter table gn_price_steps add constraint gn_price_steps_kind_check
  check (kind in ('summer_week', 'no_school_day', 'parent_night_out', 'movement_academy'));

alter table gn_settings add column if not exists book_academy_on boolean not null default false;

comment on column gn_settings.book_academy_on is
  'Families can book Movement Academy classes on goninja.net. Off until an owner turns it on. A class also has to be open for the website itself.';

alter table gn_sessions add column if not exists min_age integer;
alter table gn_sessions add column if not exists max_age integer;
alter table gn_sessions drop constraint if exists gn_sessions_ages_chk;
alter table gn_sessions add constraint gn_sessions_ages_chk
  check ((min_age is null or min_age between 0 and 17) and (max_age is null or max_age between 0 and 17) and (min_age is null or max_age is null or max_age >= min_age));

comment on column gn_sessions.min_age is
  'The youngest age for this date, on its first day. Empty: the age of its program. Movement Academy classes each have their own.';
comment on column gn_sessions.max_age is
  'The oldest age for this date, on its first day. Empty: no oldest age. The website refuses a child outside the ages. The desk can still add one.';
