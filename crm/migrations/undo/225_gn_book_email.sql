-- Takes back 225_gn_book_email.sql. Not run by migrate: this folder is only for undoing by hand.
-- Undo this before 224. It stops, and changes nothing, while the switch is on or once an email went
-- out, because the record of it is what keeps a second one from going out. Put the older Worker back first.

begin;
set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from gn_settings where book_email_on) then
    raise exception 'STOP: the booking email is on. Turn it off first.';
  end if;
  if exists (select 1 from transactional_messages where kind = 'camp_confirmation') or exists (select 1 from gn_orders where book_email = 'sent') then
    raise exception 'STOP: booking emails went out. The record of them must be kept.';
  end if;
end $guard$;

alter table transactional_messages drop constraint if exists transactional_messages_kind_check;
alter table transactional_messages add constraint transactional_messages_kind_check
  check (kind in ('receipt', 'payment_failed', 'waiver_request'));

drop index if exists gn_orders_book_email_idx;
alter table gn_orders drop constraint if exists gn_orders_book_email_chk;
alter table gn_orders drop column if exists book_email;
alter table gn_settings drop column if exists book_email_on;

delete from schema_migrations where name = '225_gn_book_email.sql';
commit;
