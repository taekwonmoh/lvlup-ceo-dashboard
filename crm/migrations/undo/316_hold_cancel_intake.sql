-- Undo 316. Stops if a request stored by the new columns is still open, or if a
-- confirmation email was written. Safe to run twice after that.
do $$
begin
  if exists (
    select 1 from hold_cancel_requests
     where fingerprint is not null or auto_processed or student_name is not null
  ) then
    raise exception 'hold_cancel_requests still has rows from the public intake';
  end if;
  if exists (select 1 from transactional_messages where kind = 'hold_cancel_confirm') then
    raise exception 'transactional_messages still has hold_cancel_confirm rows';
  end if;
end $$;

drop index if exists hold_cancel_requests_fingerprint_open_idx;
drop index if exists hold_cancel_requests_member_id_idx;
alter table hold_cancel_requests drop constraint if exists hold_cancel_requests_match_status_check;
alter table hold_cancel_requests drop column if exists last_day;
alter table hold_cancel_requests drop column if exists hold_length;
alter table hold_cancel_requests drop column if exists actions;
alter table hold_cancel_requests drop column if exists feedback;
alter table hold_cancel_requests drop column if exists review_reason;
alter table hold_cancel_requests drop column if exists auto_processed;
alter table hold_cancel_requests drop column if exists fingerprint;
alter table hold_cancel_requests drop column if exists match_status;
alter table hold_cancel_requests drop column if exists member_id;
alter table hold_cancel_requests drop column if exists email;
alter table hold_cancel_requests drop column if exists student_name;
