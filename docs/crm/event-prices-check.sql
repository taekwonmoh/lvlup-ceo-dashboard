-- Only reads. Every published event that is not over and has a blank or a zero price, or a price option of 0.
-- opens: what the new Worker does with it. BLOCKED means nobody in that group can sign up until a price is set.
-- LOOK means a 0 is saved. The old editor and the GymDesk load wrote 0 for a blank box, so ask the owner if it is really free.
-- A price option is used instead of the event price. "free option. LOOK" means the group can pick one that costs nothing.
with e as (
  select id, name, location_id, starts_on, hidden_from_students, audience, registered,
         price_cents as general, member_price_cents as member, non_member_price_cents as guest,
         t.options, t.lowest, t.highest, t.guest_lowest, t.guest_highest,
         (select max(o.price_cents) from event_offers o where o.event_id = events.id and (o.ends_at is null or o.ends_at > now())) as offer
    from events
    left join lateral (
      select string_agg(name || ' ' || (amount_cents / 100.0)::numeric(10,2) || case when member_only then ' (members)' else '' end, '; ' order by sort, name) as options,
             min(amount_cents) as lowest, max(amount_cents) as highest,
             min(amount_cents) filter (where not member_only) as guest_lowest, max(amount_cents) filter (where not member_only) as guest_highest
        from event_price_tiers where event_id = events.id and active) t on true
   where published and cancelled_at is null
     and coalesce(ends_on, starts_on, current_date) >= (now() at time zone 'America/Chicago')::date
), p as (
  select e.*,
         coalesce(member, nullif(greatest(coalesce(general, 0), coalesce(guest, 0)), 0), case when general = 0 then 0 end, nullif(offer, 0)) as member_pays,
         coalesce(guest, nullif(greatest(coalesce(general, 0), coalesce(member, 0)), 0), case when general = 0 then 0 end, nullif(offer, 0)) as guest_base
    from e
), q as (
  -- Only members have options: a guest pays the event price, or the highest option when there is none.
  select p.*, coalesce(nullif(guest_base, 0), nullif(highest, 0), guest_base) as guest_pays from p
)
select starts_on, location_id, name,
       case when highest = 0 then 'free. LOOK' when lowest = 0 then 'free option. LOOK' when highest > 0 then 'price options'
            when member_pays is null then 'BLOCKED' when member_pays = 0 then 'free. LOOK' else '$' || (member_pays / 100.0)::numeric(10,2) end as opens_for_members,
       case when guest_highest = 0 then 'free. LOOK' when guest_lowest = 0 then 'free option. LOOK' when guest_highest > 0 then 'price options'
            when guest_pays is null then 'BLOCKED' when guest_pays = 0 then 'free. LOOK' else '$' || (guest_pays / 100.0)::numeric(10,2) end as opens_for_guests,
       general, member, guest, options, offer, audience, coalesce(hidden_from_students, false) as hidden, registered as signed_up, id
  from q
 where member is null or guest is null or member = 0 or guest = 0 or lowest = 0
 order by starts_on nulls first, location_id, name;
