/**
 * SQL: one row per student whose family put them on hold and who is on it today, with the first
 * day back (null when no day is set). A hold the family placed leaves the student's own status on
 * Active, so every list and count that says "on hold" reads it from here.
 */
export const familyHoldsNowSql = (today: string): string => `(
    select mm.member_id, case when bool_or(h.end_on is null or (f.status = 'active' and not f.auto_resume)) then null else (max(h.end_on) + 1)::text end as back_on
      from holds h join membership_members mm on mm.membership_id = h.membership_id left join membership_freezes f on f.hold_id = h.id
     where h.family_hold_id is not null and h.status::text in ('approved', 'active')
       and h.start_on <= ${today} and (h.end_on is null or h.end_on >= ${today})
     group by mm.member_id)`;
