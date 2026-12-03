-- Pro Shop catalog & inventory. Migration 058.
--
-- Extends the pro_shop_items catalog (014) so the real GymDesk store can be
-- IMPORTED into it and so staff can track stock. Everything here is additive and
-- idempotent: it only ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS, and
-- renames nothing. Existing columns, checks, triggers, and seeded sample rows
-- (uniform-dobok, etc.) are untouched, so older rows are never stranded.
--
-- New columns on pro_shop_items:
--   * photo_url           — product image URL (GymDesk files.gymdesk.com / Printful),
--                           null when the store shows images/blank.gif.
--   * gymdesk_product_id  — the GymDesk product id from the store's product link.
--                           The importer UPSERTs on this, so a re-run never dupes.
--                           Unique (partial: only non-null ids), so hand-entered
--                           items (null) and the 014 samples are unaffected.
--   * stock_qty           — on-hand count. NULL means "not stock-tracked" (print-on-
--                           demand, gift cards); 0 means out of stock.
--   * low_stock_at        — the low-stock threshold (default 5). stock_qty <=
--                           low_stock_at (and > 0) reads as "Low"; <= 0 is "Out".
--
-- Member-facing category reconciliation (the storefront's 7 categories vs
-- GymDesk's 6) is done IN THE IMPORTER (crm/src/gymdesk-shop-import.ts), which
-- writes a normalized member category string into the existing `category` column:
--   GymDesk "Uniforms" (41170)                 -> Uniforms
--   GymDesk "Apparel" (104075)                 -> Apparel
--   GymDesk "Weapons" (41171)                  -> Weapons
--   GymDesk "Training Equipment" (104088)      -> Training & Sparring
--   GymDesk "Safety Gear And Gear Bags" (41169)-> Training & Sparring,
--                                                 or Gear Bags when the name says "bag"
--   GymDesk "Accessories & Gifts" (104062)     -> Accessories & Gifts
--   any category, a gift card / gift certificate by name -> Gift Cards
-- The 014 category CHECK (1..40 chars, no call/text link schemes) already admits
-- every one of these strings, so no constraint change is needed.
--
-- Numbered 058. 057 is reserved by a concurrent rank-system pull request, so this
-- is deliberately NOT 057.
-- Local tests may read this file. They do not need Postgres to run.
-- The ordered Supabase copy would be the 20261203-dated 000058_pro_shop_catalog.sql.
-- Do not apply this file to Supabase project xxyndswrierztzdbjvrd
-- or belfzlyvgjheudxhviyt, or to any other live database. Do not deploy it.
-- Orders stay sandbox previews: charged stays false, preview stays true.
-- Does not enable charging, QuickBooks, delivery, or webhooks. Nothing here takes
-- a card or a phone number. No call or text link schemes.

-- ---------------------------------------------------------------------------
-- 1. Catalog columns. Each is ADD COLUMN IF NOT EXISTS so the file re-runs clean.
-- ---------------------------------------------------------------------------

alter table pro_shop_items
  add column if not exists photo_url text;

alter table pro_shop_items
  add column if not exists gymdesk_product_id text;

alter table pro_shop_items
  add column if not exists stock_qty integer;

alter table pro_shop_items
  add column if not exists low_stock_at integer not null default 5;

-- ---------------------------------------------------------------------------
-- 2. Value checks for the new columns, added by name so they can be dropped and
--    re-added idempotently. NOT NULL is NOT imposed on photo_url / gymdesk id /
--    stock (all optional), so existing rows need no backfill.
-- ---------------------------------------------------------------------------

alter table pro_shop_items drop constraint if exists pro_shop_items_photo_url_ck;
alter table pro_shop_items
  add constraint pro_shop_items_photo_url_ck check (
    photo_url is null
    or (
      char_length(photo_url) between 1 and 500
      and photo_url ~ '^https?://'
      and photo_url !~* '(tel|sms):'
    )
  );

alter table pro_shop_items drop constraint if exists pro_shop_items_gymdesk_id_ck;
alter table pro_shop_items
  add constraint pro_shop_items_gymdesk_id_ck check (
    gymdesk_product_id is null
    or gymdesk_product_id ~ '^[0-9]{1,18}$'
  );

alter table pro_shop_items drop constraint if exists pro_shop_items_stock_qty_ck;
alter table pro_shop_items
  add constraint pro_shop_items_stock_qty_ck check (
    stock_qty is null or stock_qty >= 0
  );

alter table pro_shop_items drop constraint if exists pro_shop_items_low_stock_ck;
alter table pro_shop_items
  add constraint pro_shop_items_low_stock_ck check (
    low_stock_at >= 0
  );

-- ---------------------------------------------------------------------------
-- 3. Idempotency key for the importer. A PARTIAL unique index over the non-null
--    gymdesk_product_id lets the 014 samples and any hand-entered items keep a
--    null id while every imported item maps 1:1 to its GymDesk product.
-- ---------------------------------------------------------------------------

create unique index if not exists pro_shop_items_gymdesk_id_uidx
  on pro_shop_items (gymdesk_product_id)
  where gymdesk_product_id is not null;

create index if not exists pro_shop_items_category_idx
  on pro_shop_items (active, category, sort_order, name);

-- A low-stock lookup for the staff inventory "needs attention" view. Only rows
-- that actually track stock are indexed.
create index if not exists pro_shop_items_low_stock_idx
  on pro_shop_items (stock_qty)
  where stock_qty is not null;

comment on column pro_shop_items.photo_url is
  'Product image URL (GymDesk/Printful). Null when the store uses images/blank.gif.';
comment on column pro_shop_items.gymdesk_product_id is
  'GymDesk store product id. Importer UPSERT key (unique when non-null); null for hand-entered items.';
comment on column pro_shop_items.stock_qty is
  'On-hand count. NULL = not stock-tracked (print-on-demand, gift cards); 0 = out of stock.';
comment on column pro_shop_items.low_stock_at is
  'Low-stock threshold. stock_qty>0 and <= this reads as Low; <=0 reads as Out.';
