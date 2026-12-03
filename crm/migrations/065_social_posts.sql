-- Grok social-media posting pipeline — CRM side only (social-posts).
--
-- The owner's idea: STAFF upload photos / videos → the CRM auto-hands them to a Grok
-- bot to EDIT → the Grok bot returns the edited content to Mike Moh (HQ/admin) for
-- APPROVAL → on approval it is POSTED / scheduled to social media. This migration
-- models ONLY the CRM side of that flow. The Grok agent and the actual social-network
-- posting are Mike's side and are OUT OF SCOPE here.
--
-- A submission walks a fixed state machine:
--   uploaded → editing → pending_approval → approved → scheduled | posted
--                                                    ↘ rejected
-- `media_ref` / `media_refs` hold a REFERENCE to the uploaded media (a storage path or
-- opaque key), never the bytes themselves — the same concept the dashboard uses with
-- taskPhotos/content/{empId} + a ceo/contentSubmissions row, modelled here with the
-- CRM's own tables.
--
-- Posture (every line true):
--   * Do not apply to Supabase project xxyndswrierztzdbjvrd or any other live database.
--   * Do not deploy it. Local tests may read this file; they do not need Postgres.
--   * Performs no deletion. Additive and idempotent (create table if not exists).
--   * Does not enable charging, deletion, delivery, QBO, or webhooks.
--   * NO OUTBOUND OR POSTING WHILE GATED: the dispatch-for-edit and post/schedule steps
--     are gated by SOCIAL_POSTING_ENABLED (default '0'). While off, a submission only
--     advances through states that touch nothing external — no Grok dispatch leaves the
--     Worker and nothing is posted to any social network. The CRM code imports no HTTP
--     client on this path, so reaching an external host is impossible regardless of flag.
--
-- Numbered 065. Migrations 062 / 063 / 064 are reserved by concurrent siblings; the
-- next migration after this one must be 066_*.

create table if not exists social_submissions (
  id uuid primary key default gen_random_uuid(),
  brand text not null check (brand in ('lvlup', 'goninja')),
  -- The staff member who uploaded, by email (the CRM actor identity). Not a card,
  -- not a phone number — just who created the submission.
  uploader text not null,
  -- The PRIMARY media reference (a storage path / opaque key), and the full ordered
  -- list. NEVER the bytes: no base64, no data URI. A CHECK forbids a data: URI.
  media_ref text not null,
  media_refs jsonb not null default '[]'::jsonb,
  -- The edited media reference the Grok bot returns on its signed callback. Null until
  -- the callback lands. Also a REFERENCE, never bytes.
  edited_media_ref text,
  caption text,
  -- Optional staff note / context (student names, the event, why the moment matters).
  note text,
  status text not null default 'uploaded'
    check (status in ('uploaded', 'editing', 'pending_approval', 'approved', 'scheduled', 'posted', 'rejected')),
  -- When a scheduled post is intended to go out. Set only on an approve-with-schedule
  -- while the flag is on. No scheduler runs here; this is a record of intent.
  schedule_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (char_length(uploader) between 1 and 160),
  check (char_length(media_ref) between 1 and 1024),
  check (media_ref not ilike 'data:%'),
  check (caption is null or char_length(caption) <= 2000),
  check (note is null or char_length(note) <= 1000)
);

create index if not exists social_submissions_status_idx
  on social_submissions (status, created_at);
create index if not exists social_submissions_brand_idx
  on social_submissions (brand, created_at);

-- Status / events child: one append-only row per state change or notable step
-- (uploaded, dispatch_queued, callback_received, pending_approval, approved,
-- scheduled, posted, rejected). `detail` carries the step's context — e.g. the QUEUED
-- signed Grok edit job + its HMAC signature on a dispatch_queued row. It never holds
-- media bytes and never records an outbound call (none is made while gated).
create table if not exists social_submission_events (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references social_submissions (id) on delete cascade,
  event text not null,
  detail jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);

create index if not exists social_submission_events_sub_idx
  on social_submission_events (submission_id, at);

-- Approval record: Mike Moh (HQ/admin) approves or rejects the edited content. One row
-- per decision. `schedule_at` mirrors the intended schedule on an approve; `reason`
-- carries the rejection reason. The post/schedule step itself is gated — this row is
-- the human decision, not an outbound post.
create table if not exists social_submission_approvals (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references social_submissions (id) on delete cascade,
  reviewer text not null,
  decision text not null check (decision in ('approve', 'reject')),
  reason text,
  schedule_at timestamptz,
  decided_at timestamptz not null default now(),
  check (char_length(reviewer) between 1 and 160),
  check (reason is null or char_length(reason) <= 1000)
);

create index if not exists social_submission_approvals_sub_idx
  on social_submission_approvals (submission_id, decided_at);

comment on table social_submissions is
  'Grok social-posting pipeline (CRM side). Dispatch-for-edit and post/schedule are gated by SOCIAL_POSTING_ENABLED; while off, nothing is dispatched to Grok and nothing is posted. media_ref is a reference, never bytes. The Grok agent and real posting are out of scope.';
comment on column social_submissions.media_ref is
  'Primary media REFERENCE (storage path / opaque key), never the bytes. A data: URI is forbidden by CHECK.';
comment on column social_submissions.edited_media_ref is
  'The edited media reference returned by the Grok bot on its signed callback. Null until then.';
comment on table social_submission_events is
  'Append-only state/step log. A dispatch_queued row carries the queued signed Grok edit job + HMAC signature in detail; no outbound call is ever recorded here.';
comment on table social_submission_approvals is
  'Mike Moh / admin approve-or-reject decision on the edited content. The gated post/schedule step is separate; this is the human decision only.';
