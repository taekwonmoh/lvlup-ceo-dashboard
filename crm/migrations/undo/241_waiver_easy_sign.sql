-- Undo 241 only when no initials signature has been stored.
-- Existing drawn signatures stay. The feature flag row is removed.

do $$
begin
  if exists (select 1 from waiver_signed_records where signature_method = 'initials' or drawn_signature like 'initials:%') then
    raise exception 'Keep 241. An initials signature is already stored.';
  end if;
end $$;

delete from crm_feature_flags where key = 'waiver_easy_sign';
-- Leave the key check as 241 wrote it. Another migration may already use public_enroll_checkout.

alter table waiver_signed_records drop constraint if exists waiver_signed_records_signature_mark_chk;
alter table waiver_signed_records drop constraint if exists waiver_signed_records_method_chk;
alter table waiver_signed_records
  add constraint waiver_signed_records_drawn_signature_check
  check (drawn_signature ~ '^drawn:[0-9 ,]+$');

alter table waiver_signed_records drop column if exists photo_opt_out;
alter table waiver_signed_records drop column if exists signer_initials;
alter table waiver_signed_records drop column if exists signature_method;
