-- Gift-card void: add a 'void' ledger kind so deactivating a card (lost / refunded / fraud)
-- is recorded distinctly from a redemption. The gift_cards.status enum already has 'void';
-- this only widens the transaction-kind CHECK. Voiding keeps the balance on record and
-- deletes nothing.
--
-- Writes stay gated behind GIFT_CARDS_ENABLED (default '0'); while off nothing persists.
--
-- Additive and dev-only: do NOT apply to the live DB and do NOT deploy from this repo.
-- Performs no deletion of data. Does not enable charging, deletion, delivery, QBO, or webhooks.

alter table gift_card_transactions drop constraint if exists gift_card_transactions_kind_check;
alter table gift_card_transactions add constraint gift_card_transactions_kind_check
  check (kind in ('issue', 'redeem', 'void'));
