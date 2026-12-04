-- Incident reports (incidents backend).
--
-- The old HQ dashboard lets a staffer LOG an injury / behavior incident against a student
-- and track its follow-up. The CRM has no equivalent. This fills that gap with a
-- staff-logged incident record LINKED to a member, plus an optional follow-up log, so a
-- school can record what happened, what was done, and whether it is resolved — WITHOUT
-- re-inventing member identity (every incident references members (id)).
--
-- Net-new state, two additive tables:
--
--   incidents          — one logged incident against a member: the type
--                         (injury | behavior | other), a severity, when it occurred, a
--                         free-text description + the action taken, a follow-up status
--                         (open | resolved), whether the guardian has been notified, and
--                         the staffer who logged it (actor email). location_id is the
--                         member's school, so the list is scoped to the actor's locations.
--   incident_followups — zero-or-more follow-up notes against an incident: a free-text
--                         note and the staffer who added it. A child of incidents
--                         (cascade delete). Used to record the resolution trail.
--
-- GATING — nothing on this path charges, sends, or moves money, and WRITES ship dark:
--   * Creating an incident, updating its follow-up status, and adding a follow-up note are
--     all held behind INCIDENTS_ENABLED (default '0'). While off, those writes return
--     disabled and persist NOTHING. Reads (an incident, a member's incidents, a location's
--     incidents) stay available. An incident is a record — it never charges a card, never
--     calls a gateway, and never puts a message on the wire. A guardian-notified flag is a
--     RECORD that a notification happened out-of-band; this module imports no send client,
--     so flipping it sends nothing.
--
-- Scoped: an incident belongs to a member at a location; the API refuses to create or read
-- an incident for a member outside the actor's locations (admins see every school). Staff /
-- admin only — a guardian or member actor is refused. Written by the staff-scoped API route
-- through the normal API pool. RLS mirrors the neighboring staff-only tables
-- (review_requests 078 / member_groups 068 / message_suppressions 033): row-level security
-- ON with NO client policy, so only the service role (the API pool) reaches it.
--
-- Additive and idempotent: both tables, their indexes, and the RLS enablement are created
-- only when absent; no shipped table is altered or dropped. Numbered 088 (079 is the latest
-- applied here; several sibling sessions have slots in flight through the 080s, so this
-- takes a clear high slot). The ordered Supabase copy would be
-- 20261204000088_incidents.sql.
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion of shipped data. Does not enable charging, deletion, delivery,
--     webhooks, or any mutation/send while a feature gate is off.

create table if not exists incidents (
  id uuid primary key default gen_random_uuid(),
  -- The member this incident is logged against. An incident always links to a member;
  -- rows go when the member does.
  member_id uuid not null references members (id) on delete cascade,
  -- The member's school at the time of logging, so a location-scoped list never leaks an
  -- incident from a school the actor cannot see.
  location_id text not null references locations (id),
  -- What kind of incident this is.
  type text not null check (type in ('injury', 'behavior', 'other')),
  -- A coarse severity. 'low' | 'medium' | 'high'. Not a clinical grade — a triage hint.
  severity text not null default 'low' check (severity in ('low', 'medium', 'high')),
  -- When the incident happened (not when it was logged — that is created_at).
  occurred_at timestamptz not null default now(),
  -- What happened, in the staffer's words.
  description text not null,
  -- What was done about it at the time (first aid, parent call, time-out, etc.).
  action_taken text,
  -- Where the follow-up stands. 'open' (needs follow-up) | 'resolved'.
  follow_up_status text not null default 'open' check (follow_up_status in ('open', 'resolved')),
  -- Whether the guardian has been told. A RECORD only — setting it true sends nothing;
  -- this feature imports no send client.
  guardian_notified boolean not null default false,
  -- The staffer who logged it (actor email).
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists incidents_member_idx
  on incidents (member_id, occurred_at desc);

create index if not exists incidents_location_idx
  on incidents (location_id, occurred_at desc);

create index if not exists incidents_follow_up_idx
  on incidents (follow_up_status, occurred_at desc);

comment on table incidents is
  'One logged injury/behavior/other incident against a member (incidents backend): the type, a severity, when it occurred, a description + action taken, a follow-up status (open | resolved), a guardian-notified record flag, and the staffer who logged it. location_id is the member''s school, so the list is scoped to the actor''s locations. Writes are held behind INCIDENTS_ENABLED (default off) and persist nothing while off; reads stay available. Staff/admin only. An incident is a record — it never charges a card, calls a gateway, or sends a message. RLS on with no client policy (service role only).';

create table if not exists incident_followups (
  id uuid primary key default gen_random_uuid(),
  -- The incident this follow-up belongs to; rows go when the incident does.
  incident_id uuid not null references incidents (id) on delete cascade,
  -- The follow-up note, in the staffer's words.
  note text not null,
  -- The staffer who added it (actor email).
  created_by text not null,
  created_at timestamptz not null default now()
);

create index if not exists incident_followups_incident_idx
  on incident_followups (incident_id, created_at);

comment on table incident_followups is
  'A follow-up note against an incident (incidents backend): a free-text note and the staffer who added it. Child of incidents (cascade delete); records the resolution trail. Writes held behind INCIDENTS_ENABLED; nothing here charges or sends. RLS on with no client policy (service role only).';

alter table incidents enable row level security;
alter table incident_followups enable row level security;
