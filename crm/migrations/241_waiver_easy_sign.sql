-- One-time, low-friction waiver signing. Off until the owner turns the switch on.
--
-- Numbered 241. 156, 224 through 233, and 240 are already used or reserved.
-- Additive. Existing signatures stay. Waiver checks stay paused.
-- Nothing here sends a message or writes Firebase, Storage, or GymDesk.

-- A second run must keep every flag a later migration already allowed or stored.
do $$
declare
  def text := '';
  keys text[] := array['profile_edit', 'member_self_edit', 'public_enroll_checkout', 'waiver_easy_sign'];
  found text;
begin
  select pg_get_constraintdef(c.oid) into def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
   where t.relname = 'crm_feature_flags'
     and c.conname = 'crm_feature_flags_key_check';
  if def is not null then
    for found in select (regexp_matches(def, '''([a-z0-9_]+)''', 'g'))[1]
    loop
      keys := array_append(keys, found);
    end loop;
  end if;
  keys := keys || coalesce((select array_agg(key) from crm_feature_flags), '{}');
  keys := array(select distinct unnest(keys) order by 1);
  execute 'alter table crm_feature_flags drop constraint if exists crm_feature_flags_key_check';
  execute format(
    'alter table crm_feature_flags add constraint crm_feature_flags_key_check check (key in (%s))',
    (select string_agg(quote_literal(k), ', ') from unnest(keys) as k)
  );
end $$;

insert into crm_feature_flags (key, enabled, note) values
  ('waiver_easy_sign', false, 'Easy waiver signing stays off until the owner turns it on.')
on conflict (key) do nothing;

alter table waiver_signed_records
  add column if not exists signature_method text not null default 'drawn';

alter table waiver_signed_records
  add column if not exists signer_initials text not null default '';

alter table waiver_signed_records
  add column if not exists photo_opt_out boolean;

alter table waiver_signed_records drop constraint if exists waiver_signed_records_drawn_signature_check;
alter table waiver_signed_records drop constraint if exists waiver_signed_records_signature_mark_chk;

do $$
declare
  con text;
begin
  for con in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'waiver_signed_records'::regclass
       and c.contype = 'c'
       and pg_get_constraintdef(c.oid) like '%drawn_signature%'
  loop
    execute format('alter table waiver_signed_records drop constraint %I', con);
  end loop;
end $$;

alter table waiver_signed_records
  add constraint waiver_signed_records_signature_mark_chk
  check (
    drawn_signature ~ '^drawn:[0-9 ,]+$'
    or drawn_signature ~ '^initials:[A-Za-z]{2,4}$'
  );

alter table waiver_signed_records drop constraint if exists waiver_signed_records_method_chk;
alter table waiver_signed_records
  add constraint waiver_signed_records_method_chk
  check (signature_method in ('drawn', 'initials'));

comment on column waiver_signed_records.signature_method is
  'drawn when the signer used a finger or mouse. initials when typed initials were the signature.';
comment on column waiver_signed_records.signer_initials is
  'The initials typed as the signature. Empty when the signature was drawn.';
comment on column waiver_signed_records.photo_opt_out is
  'Left empty on new signatures. Photos and videos are covered by the waiver text itself. An older row keeps whatever was stored.';
