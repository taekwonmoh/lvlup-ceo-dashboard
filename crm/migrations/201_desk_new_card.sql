-- The register can charge a card that is typed in at the desk. One switch for each school.
--
-- Numbered 201. Additive and idempotent. Safe to re-run, and safe to apply while the Worker
-- from before it is live: that Worker neither reads nor writes it.
-- Off at every school until an owner turns it on in Settings, Taxes and fees. It charges
-- nothing, sends nothing, and changes no row that is there now.
-- Undo: migrations/undo/201_desk_new_card.sql.

alter table locations add column if not exists desk_new_card_on boolean not null default false;

comment on column locations.desk_new_card_on is
  'Set by an owner in Settings. Staff at this school can charge a card typed into the card form at the register.';
