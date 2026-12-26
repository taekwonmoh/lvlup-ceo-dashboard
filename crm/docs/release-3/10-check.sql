-- FILE 10. READ ONLY. After files 1 to 9. "ok" must be true on every row. If one is not, stop: the new Worker must not go up.
select 1 as n, 'every file of this release and of the party release is recorded' as what, count(*) = 12 as ok, count(*) || ' of 12' as answer
  from schema_migrations where name in ('187_intro_credit.sql', '188_free_class_booking.sql', '190_money_per_school.sql', '192_cycles_2027.sql', '198_auto_checkin.sql', '199_class_access.sql', '200_membership_categories.sql', '201_desk_new_card.sql', '202_extend_classes.sql', '210_party_times.sql', '211_party_orders.sql', '212_party_bookings.sql')
union all select 2, 'the new tables belong to crm_owner, are locked, and are closed to the public',
       count(*) = 5 and bool_and(c.relrowsecurity and pg_get_userbyid(c.relowner) = 'crm_owner'
         and not exists (select 1 from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))),
       string_agg(c.relname::text, ', ' order by c.relname)
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname in ('class_access_plans', 'class_access_titles', 'class_access_overrides', 'member_categories', 'membership_name_categories')
union all select 3, 'everybody still has payments at each of their schools', not coalesce(bool_or(not money_access), false), count(*) filter (where not money_access) || ' turned off' from staff_location_grants
union all select 4, 'five LVLUP cycles in 2027', count(*) = 5, count(*) || ' of 5' from curriculum_cycles where start_on between '2027-01-01' and '2027-12-01'
union all select 5, 'every new switch is off at every school', not bool_or(auto_checkin_on or class_limits_on or desk_new_card_on or extend_classes_on), count(*) || ' schools' from locations
union all select 6, 'free class booking and the $100 credit are off everywhere',
       not exists (select 1 from first_class_settings where booking_on or messages <> '{}'::jsonb) and not exists (select 1 from intro_credit_settings where is_on), null
order by 1;
