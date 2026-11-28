-- Member photos, household consent, and the digital scrapbook.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or belfzlyvgjheudxhviyt, or to any other live database.
-- Local tests apply crm/migrations/021_member_photos_journey.sql.
-- The ordered Supabase copy is 20261128000021_member_photos_journey.sql.
-- No real member photos. Placeholder bytes stay in member_photo_blobs.
-- Buckets member-avatars and member-photos are private. No anon policy.
-- No public object URL. Delivery and live billing flags are not changed here.

-- ---------------------------------------------------------------------------
-- Household photo consent. Off until a guardian turns it on.
-- ---------------------------------------------------------------------------

alter table families add column if not exists photo_consent boolean not null default false;
alter table families add column if not exists photo_consent_at timestamptz;
alter table families add column if not exists photo_consent_by text;

alter table families drop constraint if exists families_photo_consent_chk;
alter table families add constraint families_photo_consent_chk
  check (
    (photo_consent = false and photo_consent_at is null)
    or (photo_consent = true and photo_consent_at is not null)
  );

alter table families drop constraint if exists families_photo_consent_by_chk;
alter table families add constraint families_photo_consent_by_chk
  check (
    photo_consent_by is null
    or (
      char_length(photo_consent_by) between 3 and 200
      and photo_consent_by !~* 'tel:'
      and photo_consent_by !~* 'sms:'
    )
  );

-- ---------------------------------------------------------------------------
-- Avatar metadata. members.photo_storage_path stays the private object path.
-- ---------------------------------------------------------------------------

alter table members add column if not exists avatar_thumb_path text;
alter table members add column if not exists avatar_content_type text;
alter table members add column if not exists avatar_bytes integer;
alter table members add column if not exists avatar_width integer;
alter table members add column if not exists avatar_height integer;
alter table members add column if not exists avatar_exif_stripped boolean;

alter table members drop constraint if exists members_avatar_thumb_chk;
alter table members add constraint members_avatar_thumb_chk
  check (
    avatar_thumb_path is null
    or (
      avatar_thumb_path !~* 'https?://'
      and avatar_thumb_path !~* '/object/public/'
      and char_length(avatar_thumb_path) <= 300
    )
  );

alter table members drop constraint if exists members_avatar_type_chk;
alter table members add constraint members_avatar_type_chk
  check (
    avatar_content_type is null
    or avatar_content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic')
  );

alter table members drop constraint if exists members_avatar_bytes_chk;
alter table members add constraint members_avatar_bytes_chk
  check (avatar_bytes is null or avatar_bytes between 1 and 10485760);

-- ---------------------------------------------------------------------------
-- Private bucket contract. Created in Supabase Storage when that schema exists.
-- ---------------------------------------------------------------------------

create table if not exists photo_buckets (
  id text primary key,
  public boolean not null default false,
  file_size_limit integer not null,
  allowed_mime_types text[] not null,
  check (id in ('member-avatars', 'member-photos')),
  check (public = false),
  check (file_size_limit = 10485760),
  check (allowed_mime_types <@ array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']::text[])
);

insert into photo_buckets (id, public, file_size_limit, allowed_mime_types) values
  ('member-avatars', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']),
  ('member-photos', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

comment on table photo_buckets is
  'Private image buckets. public must stay false. Bytes are not public URLs.';

-- ---------------------------------------------------------------------------
-- Upload grants and the sandbox object store (stripped bytes, not git).
-- ---------------------------------------------------------------------------

create table if not exists photo_upload_grants (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families (id),
  member_id uuid not null references members (id),
  location_id text not null references locations (id),
  purpose text not null check (purpose in ('avatar', 'moment')),
  content_type text not null,
  declared_bytes integer not null check (declared_bytes between 1 and 10485760),
  bucket text not null check (bucket in ('member-avatars', 'member-photos')),
  storage_path text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  linked_at timestamptz,
  created_by_email text not null,
  created_at timestamptz not null default now(),
  check (storage_path !~* 'https?://' and storage_path !~* '/object/public/' and char_length(storage_path) <= 300),
  check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'))
);

create index if not exists photo_upload_grants_member_idx on photo_upload_grants (member_id, created_at desc);

create table if not exists member_photo_blobs (
  storage_path text primary key,
  bucket text not null check (bucket in ('member-avatars', 'member-photos')),
  family_id uuid not null references families (id),
  member_id uuid not null references members (id),
  location_id text not null references locations (id),
  content_type text not null,
  bytes bytea not null,
  byte_size integer not null check (byte_size between 1 and 10485760),
  width integer,
  height integer,
  created_at timestamptz not null default now(),
  check (octet_length(bytes) = byte_size),
  check (width is null or width between 1 and 8000),
  check (height is null or height between 1 and 8000),
  check (storage_path !~* 'https?://' and storage_path !~* '/object/public/'),
  check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic'))
);

comment on table member_photo_blobs is
  'Sandbox object bytes after EXIF removal. Not a public bucket. Do not commit the bytes.';

-- ---------------------------------------------------------------------------
-- Gallery moments. Minors stay household + staff. Featured needs consent.
-- ---------------------------------------------------------------------------

create table if not exists member_photos (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references families (id),
  member_id uuid not null references members (id),
  location_id text not null references locations (id),
  context_type text not null check (context_type in ('event', 'tournament', 'belt_test', 'class')),
  event_id uuid references events (id),
  session_id uuid references class_sessions (id),
  testing_event_id uuid references testing_events (id),
  caption text,
  bucket text not null default 'member-photos' check (bucket = 'member-photos'),
  storage_path text not null,
  thumb_path text,
  content_type text not null,
  byte_size integer not null check (byte_size between 1 and 10485760),
  width integer,
  height integer,
  exif_stripped boolean not null default true,
  subject_is_minor boolean not null default true,
  household_consent boolean not null default false,
  moderation_status text not null default 'pending' check (moderation_status in ('pending', 'approved', 'hidden', 'deleted')),
  featured boolean not null default false,
  audience text not null default 'household' check (audience in ('household', 'recap')),
  created_by_email text,
  created_at timestamptz not null default now(),
  moderated_at timestamptz,
  moderated_by text,
  deleted_at timestamptz,
  check (caption is null or (char_length(caption) <= 280 and caption !~* 'tel:' and caption !~* 'sms:')),
  check (storage_path !~* 'https?://' and storage_path !~* '/object/public/' and char_length(storage_path) <= 300),
  check (thumb_path is null or (thumb_path !~* 'https?://' and thumb_path !~* '/object/public/' and char_length(thumb_path) <= 300)),
  check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'image/heic')),
  check (exif_stripped = true),
  check (width is null or width between 1 and 8000),
  check (height is null or height between 1 and 8000),
  check (
    (context_type in ('event', 'tournament') and event_id is not null)
    or (context_type = 'class' and session_id is not null)
    or (context_type = 'belt_test' and (testing_event_id is not null or event_id is not null))
  )
);

create index if not exists member_photos_location_idx
  on member_photos (location_id, moderation_status, created_at desc);
create index if not exists member_photos_member_idx
  on member_photos (member_id, created_at desc);
create index if not exists member_photos_family_idx
  on member_photos (family_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Digital scrapbook. Generated rows plus member custom entries.
-- ---------------------------------------------------------------------------

create table if not exists journey_milestones (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references members (id),
  family_id uuid not null references families (id),
  location_id text references locations (id),
  milestone_type text not null check (milestone_type in (
    'start', 'rank_promotion', 'belt_test', 'tournament', 'event', 'certificate', 'custom'
  )),
  occurred_on date not null,
  title text not null,
  result text,
  rank_id uuid references ranks (id),
  stripe_name text,
  notes text,
  source text not null check (source in (
    'membership_start', 'member_rank_events', 'testing_registrations',
    'event_registrations', 'certificate_jobs', 'member'
  )),
  source_id uuid,
  subject_is_minor boolean not null default true,
  audience text not null default 'household' check (audience = 'household'),
  member_edited boolean not null default false,
  created_by_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  check (char_length(btrim(title)) between 1 and 140),
  check (result is null or char_length(result) <= 80),
  check (notes is null or (char_length(notes) <= 1000 and notes !~* 'tel:' and notes !~* 'sms:')),
  check (stripe_name is null or char_length(stripe_name) <= 40),
  check ((source = 'member' and source_id is null and milestone_type = 'custom') or (source <> 'member' and source_id is not null and milestone_type <> 'custom')),
  check (occurred_on >= date '1990-01-01')
);

create unique index if not exists journey_milestones_source_uidx
  on journey_milestones (member_id, source, source_id)
  where source_id is not null and deleted_at is null;

create index if not exists journey_milestones_member_idx
  on journey_milestones (member_id, occurred_on desc);

create table if not exists journey_milestone_photos (
  milestone_id uuid not null references journey_milestones (id),
  photo_id uuid not null references member_photos (id),
  attached_at timestamptz not null default now(),
  primary key (milestone_id, photo_id)
);

create index if not exists journey_milestone_photos_photo_idx
  on journey_milestone_photos (photo_id);

-- ---------------------------------------------------------------------------
-- Rules. search_path is pinned. Minor and consent cannot be spoofed.
-- ---------------------------------------------------------------------------

create or replace function public.member_is_minor(p_birth date, p_on date default current_date)
returns boolean
language sql
stable
set search_path = public
as $$
  select p_birth is null or p_birth > (p_on - interval '18 years')::date
$$;

create or replace function public.enforce_member_photo_rules()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  fam uuid;
  loc text;
  birth date;
  consent boolean;
begin
  select family_id, location_id, birth_date into fam, loc, birth
  from members where id = new.member_id;
  if fam is null then
    raise exception 'missing_member' using errcode = '23514';
  end if;
  new.family_id := fam;
  new.location_id := loc;
  new.subject_is_minor := public.member_is_minor(birth, current_date);
  select photo_consent into consent from families where id = fam;
  new.household_consent := coalesce(consent, false);
  new.exif_stripped := true;
  if new.moderation_status = 'deleted' then
    new.deleted_at := coalesce(new.deleted_at, now());
    new.featured := false;
  end if;
  if new.deleted_at is not null then
    new.moderation_status := 'deleted';
    new.featured := false;
  end if;
  if new.subject_is_minor or new.featured is not true or new.household_consent is not true or new.moderation_status <> 'approved' then
    new.audience := 'household';
  else
    new.audience := 'recap';
  end if;
  if new.featured and (new.household_consent is not true or new.moderation_status <> 'approved' or new.deleted_at is not null) then
    raise exception 'photo_consent_required' using errcode = '23514';
  end if;
  if new.audience = 'recap' and (new.subject_is_minor or new.household_consent is not true) then
    raise exception 'photo_not_public' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists member_photos_rules on member_photos;
create trigger member_photos_rules
  before insert or update on member_photos
  for each row execute function public.enforce_member_photo_rules();

create or replace function public.clear_featured_photos()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.photo_consent is false and old.photo_consent is distinct from false then
    update member_photos
      set featured = false,
          audience = 'household',
          household_consent = false
      where family_id = new.id
        and deleted_at is null
        and (featured = true or household_consent = true or audience <> 'household');
  end if;
  return new;
end;
$$;

drop trigger if exists families_clear_featured_photos on families;
create trigger families_clear_featured_photos
  after update of photo_consent on families
  for each row execute function public.clear_featured_photos();

create or replace function public.enforce_journey_milestone()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  fam uuid;
  home text;
  birth date;
begin
  select family_id, location_id, birth_date into fam, home, birth
  from members where id = new.member_id;
  if fam is null then
    raise exception 'missing_member' using errcode = '23514';
  end if;
  new.family_id := fam;
  if new.location_id is null then
    new.location_id := home;
  end if;
  new.subject_is_minor := public.member_is_minor(birth, current_date);
  new.audience := 'household';
  new.updated_at := now();
  if new.source = 'member' and new.milestone_type <> 'custom' then
    raise exception 'custom_only' using errcode = '23514';
  end if;
  if new.source <> 'member' and new.milestone_type = 'custom' then
    raise exception 'custom_only' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists journey_milestones_rules on journey_milestones;
create trigger journey_milestones_rules
  before insert or update on journey_milestones
  for each row execute function public.enforce_journey_milestone();

create or replace function public.enforce_milestone_photo()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  milestone_member uuid;
  photo_member uuid;
  photo_deleted timestamptz;
begin
  select member_id into milestone_member
  from journey_milestones
  where id = new.milestone_id and deleted_at is null;
  select member_id, deleted_at into photo_member, photo_deleted
  from member_photos where id = new.photo_id;
  if milestone_member is null or photo_member is null or photo_deleted is not null or milestone_member <> photo_member then
    raise exception 'photo_member_mismatch' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists journey_milestone_photos_rules on journey_milestone_photos;
create trigger journey_milestone_photos_rules
  before insert or update on journey_milestone_photos
  for each row execute function public.enforce_milestone_photo();

revoke all on function public.member_is_minor(date, date) from public;
revoke all on function public.enforce_member_photo_rules() from public;
revoke all on function public.clear_featured_photos() from public;
revoke all on function public.enforce_journey_milestone() from public;
revoke all on function public.enforce_milestone_photo() from public;

do $$ begin
  execute 'revoke all on function public.member_is_minor(date, date) from anon, authenticated';
  execute 'revoke all on function public.enforce_member_photo_rules() from anon, authenticated';
  execute 'revoke all on function public.clear_featured_photos() from anon, authenticated';
  execute 'revoke all on function public.enforce_journey_milestone() from anon, authenticated';
  execute 'revoke all on function public.enforce_milestone_photo() from anon, authenticated';
exception when undefined_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- RLS. crm_app is the test role. The Worker uses the table owner.
-- ---------------------------------------------------------------------------

alter table photo_buckets enable row level security;
alter table photo_upload_grants enable row level security;
alter table member_photo_blobs enable row level security;
alter table member_photos enable row level security;
alter table journey_milestones enable row level security;
alter table journey_milestone_photos enable row level security;

drop policy if exists photo_buckets_read on photo_buckets;
create policy photo_buckets_read on photo_buckets
  for select to crm_app
  using (public = false);

drop policy if exists photo_upload_grants_select on photo_upload_grants;
create policy photo_upload_grants_select on photo_upload_grants
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and location_id = any (crm_private.actor_locations())
    )
  );

drop policy if exists member_photo_blobs_select on member_photo_blobs;
create policy member_photo_blobs_select on member_photo_blobs
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and location_id = any (crm_private.actor_locations())
    )
  );

drop policy if exists member_photos_select on member_photos;
create policy member_photos_select on member_photos
  for select to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
      and location_id = any (crm_private.actor_locations())
    )
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
      and deleted_at is null
      and moderation_status not in ('hidden', 'deleted')
    )
  );

drop policy if exists member_photos_insert on member_photos;
create policy member_photos_insert on member_photos
  for insert to crm_app
  with check (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  );

drop policy if exists member_photos_update on member_photos;
create policy member_photos_update on member_photos
  for update to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'ops')
      and location_id = any (crm_private.actor_locations())
    )
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  )
  with check (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'ops')
      and location_id = any (crm_private.actor_locations())
    )
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  );

drop policy if exists journey_milestones_select on journey_milestones;
create policy journey_milestones_select on journey_milestones
  for select to crm_app
  using (
    deleted_at is null
    and (
      (select crm_private.actor_role()) = 'owner'
      or (
        (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
        and location_id = any (crm_private.actor_locations())
      )
      or (
        (select crm_private.actor_role()) = 'family'
        and family_id = any (crm_private.actor_families())
      )
    )
  );

drop policy if exists journey_milestones_insert on journey_milestones;
create policy journey_milestones_insert on journey_milestones
  for insert to crm_app
  with check (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
      and source = 'member'
      and milestone_type = 'custom'
    )
  );

drop policy if exists journey_milestones_update on journey_milestones;
create policy journey_milestones_update on journey_milestones
  for update to crm_app
  using (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  )
  with check (
    (select crm_private.actor_role()) = 'owner'
    or (
      (select crm_private.actor_role()) = 'family'
      and family_id = any (crm_private.actor_families())
    )
  );

drop policy if exists journey_milestone_photos_all on journey_milestone_photos;
create policy journey_milestone_photos_all on journey_milestone_photos
  for all to crm_app
  using (
    exists (
      select 1 from journey_milestones m
      where m.id = journey_milestone_photos.milestone_id
        and (
          (select crm_private.actor_role()) = 'owner'
          or (
            (select crm_private.actor_role()) = 'family'
            and m.family_id = any (crm_private.actor_families())
          )
          or (
            (select crm_private.actor_role()) in ('school_lead', 'front_desk', 'coach', 'ops')
            and m.location_id = any (crm_private.actor_locations())
          )
        )
    )
  )
  with check (
    exists (
      select 1 from journey_milestones m
      where m.id = journey_milestone_photos.milestone_id
        and (
          (select crm_private.actor_role()) = 'owner'
          or (
            (select crm_private.actor_role()) = 'family'
            and m.family_id = any (crm_private.actor_families())
          )
        )
    )
  );

do $$ begin
  execute 'grant select on photo_buckets to crm_app';
  execute 'grant select, insert, update on photo_upload_grants, member_photo_blobs, member_photos, journey_milestones, journey_milestone_photos to crm_app';
  execute 'grant execute on function public.member_is_minor(date, date) to crm_app';
  execute 'grant execute on function public.enforce_member_photo_rules() to crm_app';
  execute 'grant execute on function public.clear_featured_photos() to crm_app';
  execute 'grant execute on function public.enforce_journey_milestone() to crm_app';
  execute 'grant execute on function public.enforce_milestone_photo() to crm_app';
exception when undefined_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- Supabase Storage buckets, only when the storage schema is already there.
-- Private. No anon or authenticated policy is added, so the default is deny.
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('storage.buckets') is null then
    return;
  end if;
  insert into storage.buckets (id, name, public)
  values
    ('member-avatars', 'member-avatars', false),
    ('member-photos', 'member-photos', false)
  on conflict (id) do update set public = false, name = excluded.name;
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'storage' and table_name = 'buckets' and column_name = 'file_size_limit'
  ) then
    update storage.buckets
      set file_size_limit = 10485760
      where id in ('member-avatars', 'member-photos');
  end if;
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'storage' and table_name = 'buckets' and column_name = 'allowed_mime_types'
  ) then
    update storage.buckets
      set allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
      where id in ('member-avatars', 'member-photos');
  end if;
end $$;
