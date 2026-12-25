/**
 * Every visit on file, from the three places one can be written: a door check-in
 * (checkins), a class roster mark (attendance), and GymDesk history
 * (imported_checkins). The same person can be in more than one of them on a day,
 * so readers count one visit per person per day. Dates are America/Chicago.
 */
export const ATTENDANCE_VISITS = `(
  select c.member_id, c.location_id, c.checkin_on as on_day, cs.title as class_name, c.checked_in_at as at, c.source
    from checkins c left join class_sessions cs on cs.id = c.class_session_id
  union all
  select a.member_id, a.location_id, a.attended_on, cs.title, null::timestamptz, null::text
    from attendance a left join class_sessions cs on cs.id = a.session_id
   where a.member_id is not null and a.status in ('present', 'late')
  union all
  select ic.member_id, ic.location_id, ic.checkin_on, ic.class_name, null::timestamptz, null::text
    from imported_checkins ic
)`;
