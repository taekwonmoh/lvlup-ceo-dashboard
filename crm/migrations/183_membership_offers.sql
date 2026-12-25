-- Which prices staff can enroll someone into. The plans table also holds every old price a member
-- still pays, and those stay active because members bill on them. Only a row marked here is on the
-- enrollment list. A row loaded from GymDesk starts unmarked and is never marked by a load.
--
-- The current Worker does not read either column, so it keeps working before the new one ships.
-- public_sale is also added by 179. Whichever runs first adds it.
alter table plans add column if not exists public_sale boolean not null default false;

-- The owner's approved 2027 prices go on sale once, when the column is first added. Running this
-- file again never puts back a price the owner has since stopped selling.
do $$
begin
  if not exists (
    select 1 from pg_attribute
     where attrelid = 'plans'::regclass and attname = 'offered' and not attisdropped
  ) then
    alter table plans add column offered boolean not null default false;
    update plans set offered = true where active and name like '2027 %';
  end if;
end $$;

comment on column plans.offered is
  'Staff can enroll a new person into this. Old prices members still pay stay active and unmarked.';

create index if not exists plans_offered_idx on plans (location_id) where offered and active;
