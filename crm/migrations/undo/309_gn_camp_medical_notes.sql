-- Undo 309: the optional medical-notes columns go. Allergies, pickup, and parent contact stay.
-- Safe to run twice. Stops when any child or payment still has medical notes, so those words are not lost.
do $$
begin
  if exists (select 1 from gn_kids where medical_notes is not null and btrim(medical_notes) <> '')
     or exists (select 1 from gn_order_kids where medical_notes is not null and btrim(medical_notes) <> '') then
    raise exception 'Medical notes are on file. Leave 309 in place.';
  end if;
end $$;

alter table gn_order_kids drop column if exists medical_notes;
alter table gn_kids drop column if exists medical_notes;
