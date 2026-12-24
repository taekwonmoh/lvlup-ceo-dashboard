-- Extra phone numbers and emails for a family, such as a parent in another home.
--
-- Numbered 168. Latest file on main before this change is 167.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
--
-- gets_texts and gets_emails default to false, so every contact already on file
-- keeps receiving nothing. added_by is null for imported and older rows. A
-- contact never grants a sign-in: portal access still comes from guardians only.

alter table member_contacts add column if not exists gets_texts boolean not null default false;
alter table member_contacts add column if not exists gets_emails boolean not null default false;
alter table member_contacts add column if not exists added_by text;

alter table member_contacts drop constraint if exists member_contacts_added_by_chk;
alter table member_contacts add constraint member_contacts_added_by_chk
  check (added_by is null or added_by in ('staff', 'family'));

alter table member_contacts drop constraint if exists member_contacts_gets_chk;
alter table member_contacts add constraint member_contacts_gets_chk
  check ((not gets_texts or phone is not null) and (not gets_emails or email is not null));

comment on column member_contacts.gets_texts is
  'Texts staff write to this family also go to this phone. Billing notices do not.';
comment on column member_contacts.gets_emails is
  'Emails staff write to this family also go to this address. Billing notices do not.';
comment on column member_contacts.added_by is
  'staff or family when added from a profile. Null for imported and older rows.';
