-- One email to the person who paid for Go Ninja camps or nights: the children, the dates, the
-- place, what was paid, the waiver step, and the private page of the family.
--
-- Numbered 225. It follows 224_gn_booking.sql. 226 to 231 stay free.
-- Additive and idempotent. Safe to re-run, and safe to apply before the new Worker. It sends
-- nothing: the switch starts off at both locations, and only an owner turns it on.

alter table gn_settings add column if not exists book_email_on boolean not null default false;

comment on column gn_settings.book_email_on is
  'Email the person who paid for a camp or a night, once for each payment. Off until an owner turns it on. The card receipt is another email and does not ask this.';

-- What was paid before this file is "before", so turning the switch on never emails about it.
alter table gn_orders add column if not exists book_email text default 'before';
alter table gn_orders alter column book_email drop default;
alter table gn_orders drop constraint if exists gn_orders_book_email_chk;
alter table gn_orders add constraint gn_orders_book_email_chk
  check (book_email in ('before', 'sent', 'off', 'no_email', 'bounced', 'not_sent', 'nothing'));

comment on column gn_orders.book_email is
  'What happened to the booking email. Empty: nobody tried yet, and the morning job looks once more for a week. before: paid before there was one. off: the switch was off. no_email: a caller without one. nothing: no date was left to write about.';

create index if not exists gn_orders_book_email_idx on gn_orders (created_at) where status = 'paid' and book_email is null;

-- The ledger that keeps one message from going out twice has to know this kind.
alter table transactional_messages drop constraint if exists transactional_messages_kind_check;
alter table transactional_messages add constraint transactional_messages_kind_check
  check (kind in ('receipt', 'payment_failed', 'waiver_request', 'camp_confirmation'));
