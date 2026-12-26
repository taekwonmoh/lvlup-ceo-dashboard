-- 2. Changes nothing. Run right before migration 188. It stops with an error when 188 would clean up more than expected.
-- Expected: a few doubles at most. If it stops, look at the rows before you go on.
do $$
declare
  most constant int := 25;
  n int;
begin
  select (select coalesce(sum(c - 1), 0) from (select count(*) as c from bookings where lead_id is not null and status in ('booked', 'waitlist') group by session_id, lead_id having count(*) > 1) x)
       + (select coalesce(sum(c - 1), 0) from (select count(*) as c from attendance where lead_id is not null group by session_id, lead_id having count(*) > 1) x) into n;
  if n > most then raise exception 'STOP: % doubles would be cleaned up. Expected % at most.', n, most; end if;
  raise notice 'OK: % doubles to clean up.', n;
end $$;
