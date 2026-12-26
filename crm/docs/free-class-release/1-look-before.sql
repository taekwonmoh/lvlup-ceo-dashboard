-- 1. READ ONLY. Changes nothing. Run before anything else and keep the answers.
-- No names, emails, or phones are shown.

-- a. How many classes from today on have the first class mark now, by school. On December 24 the mark was on 5,245 classes in all.
select location_id as school, count(*) filter (where trial_open) as marked_now, count(*) as classes
  from class_sessions where location_id in ('waunakee', 'eastmad', 'verona', 'deforest')
   and (starts_at at time zone 'America/Chicago')::date >= (now() at time zone 'America/Chicago')::date
 group by 1 order by 1;

-- b. The class names that sound like a first class, and whether migration 188 keeps the mark on them.
-- "LOSES THE MARK" on a real first class: write it down. A school lead marks that class again in Schedule after the release.
select location_id as school, btrim(title) as title, count(*) as coming_classes, count(*) filter (where status = 'scheduled') as running,
       case when lower(regexp_replace(btrim(title), '\s+', ' ', 'g')) in (
         '1st class - tigers', 'first class - tigers', 'first class: tigers (ages 4-7)', 'first class: mini-tigers (ages 3-4)', 'first class: beginners (ages 8+)', 'first class - ages 8+',
         'first class : ages 8 - adult', '1st class : ages 8 - adult', '1st class : teen/adults (13+)', 'first class - adults (18+)', 'trial class - fitboxing') then 'keeps the mark' else 'LOSES THE MARK' end as after_188
  from class_sessions
 where location_id in ('waunakee', 'eastmad', 'verona', 'deforest') and starts_at > now() and title ~* '\m(1st|first|trial|intro)\M'
 group by 1, 2, 5 order by 1, 5, 2;

-- c. What 188 cleans up: the same lead twice in one class, and the same lead marked here twice for one class.
select (select coalesce(sum(n - 1), 0) from (select count(*) as n from bookings where lead_id is not null and status in ('booked', 'waitlist') group by session_id, lead_id having count(*) > 1) x) as double_bookings,
       (select coalesce(sum(n - 1), 0) from (select count(*) as n from attendance where lead_id is not null group by session_id, lead_id having count(*) > 1) x) as double_marks;

-- d. Verona from January 2, by class name. The "canceled" column must add up to 415, and "still_running" must be 0 on every row.
-- If the canceled ones add up to another number, look why. Only then change old_canceled in step 4.
select btrim(title) as title, count(*) filter (where status = 'cancelled' and desk_edited_at is null) as canceled, count(*) filter (where status = 'scheduled') as still_running
  from class_sessions where location_id = 'verona' and title ~* '\m(1st|first|trial|intro)\M' and (starts_at at time zone 'America/Chicago')::date >= '2027-01-02'
 group by 1 order by 1;

-- e. Families with a booking on one of those canceled Verona classes. They are on the call list on Today after the release.
select count(*) as bookings_to_call from bookings b join class_sessions s on s.id = b.session_id
 where s.location_id = 'verona' and s.status = 'cancelled' and s.title ~* '\m(1st|first|trial|intro)\M' and b.lead_id is not null and b.cancelled_with_class is not null
   and (s.starts_at at time zone 'America/Chicago')::date >= '2027-01-02';
