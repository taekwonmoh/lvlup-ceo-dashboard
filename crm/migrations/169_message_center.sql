-- Message center: incoming texts and emails filed to a family and school, with a
-- shared read mark.
--
-- Numbered 169. Latest file on main before this change is 168.
-- Additive and idempotent. Safe to re-run. Does not charge, send, or delete rows.
--
-- member_id and contact_name are filled when the sender is on file. A row with no
-- location_id is visible to owners only until one is chosen.

alter table inbound_messages add column if not exists member_id uuid references members (id) on delete set null;
alter table inbound_messages add column if not exists contact_name text;
alter table inbound_messages add column if not exists contact_relation text;
alter table inbound_messages add column if not exists subject text;
alter table inbound_messages add column if not exists read_at timestamptz;

-- A provider retries a webhook it did not hear back from. One row per message.
create unique index if not exists inbound_messages_provider_once_idx
  on inbound_messages (channel, provider_message_id) where provider_message_id is not null;
create index if not exists inbound_messages_address_idx
  on inbound_messages (channel, lower(from_address), received_at desc);
create index if not exists inbound_messages_unread_idx
  on inbound_messages (location_id) where read_at is null;
create index if not exists inbound_messages_member_idx on inbound_messages (member_id);

-- Finds what we sent to one phone or email, for a conversation.
create index if not exists outbound_message_log_to_idx
  on outbound_message_log (channel, lower(payload->>'to'), created_at desc) where payload ? 'to';

comment on column inbound_messages.read_at is
  'When any staff member opened the conversation. Shared by everyone at the school.';
