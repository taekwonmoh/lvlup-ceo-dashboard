-- Account balances & prepaid credits from the GymDesk export (mig-balances).
--
-- At cutover every member/household carries a financial opening position in
-- GymDesk: an outstanding balance (what they owe) and/or prepaid credit (what
-- they have paid ahead, plus any account credit). This table records that
-- position per imported member so the CRM starts from the correct financial
-- state, WITHOUT applying anything: it never charges a card, never writes
-- `memberships`, and never materializes a tuition credit. Applying a carried
-- credit to a live draft is a later, separately gated step (see the comment on
-- `credit_reason` below); this item only records the authoritative figures and
-- resolves which member/family/location they belong to.
--
-- Nothing here is destructive: it is a brand-new, additive table, every
-- statement is `if not exists`, and no shipped column is dropped or retyped.
--
--   * balance_cents — the GymDesk account balance, preserved verbatim with its
--     statement sign: POSITIVE means the account OWES money (a debit), NEGATIVE
--     means the account carries a credit. Never recomputed.
--   * owed_cents / account_credit_cents — balance_cents split into its two
--     non-negative halves so a debit and a credit are unambiguous downstream.
--   * prepaid_credit_cents — prepaid credit the account holds (session packs,
--     deposits), always >= 0.
--   * creditable_cents — account_credit_cents + prepaid_credit_cents, the total
--     the member could later draw down. A convenience sum for mig-validate and
--     the downstream (separately gated) credit-apply step; never applied here.
--   * credit_reason — the `tuition_credits.reason` a LATER gated step would use
--     when it materializes creditable_cents into the tuition-credit ledger. It
--     is only a hint; this migration writes no tuition_credits row.
--   * gymdesk_account_key — the stable idempotency key: the GymDesk member id
--     when the row carries one, otherwise the household id. Re-running the same
--     export updates the row in place instead of double-counting a balance.

create table if not exists imported_account_balances (
  id uuid primary key default gen_random_uuid(),
  location_id text not null references locations (id),
  -- The stable per-account idempotency key (member id, else `H:<household id>`).
  gymdesk_account_key text not null,
  gymdesk_member_id text,
  gymdesk_household_id text,
  -- The CRM member/family the balance was attributed to (resolved via the
  -- staging crosswalk members.firebase_student_key = gymdesk_<member id>).
  member_id uuid references members (id),
  family_id uuid references families (id),
  -- The GymDesk balance, signed verbatim: positive = owes, negative = credit.
  balance_cents integer not null,
  -- balance_cents split into non-negative halves.
  owed_cents integer not null default 0 check (owed_cents >= 0),
  account_credit_cents integer not null default 0 check (account_credit_cents >= 0),
  -- Prepaid credit the account holds, always >= 0.
  prepaid_credit_cents integer not null default 0 check (prepaid_credit_cents >= 0),
  -- account_credit_cents + prepaid_credit_cents; the total drawable later.
  creditable_cents integer not null default 0 check (creditable_cents >= 0),
  -- The tuition_credits.reason a downstream gated apply step would use. Hint
  -- only; no tuition_credits row is written here.
  credit_reason text,
  as_of date,
  imported_at timestamptz not null default now(),
  constraint imported_account_balances_credit_reason_chk check (
    credit_reason is null
    or credit_reason in ('manual_staff', 'referral_reward', 'promo', 'refund_credit', 'adjustment')
  )
);

-- Idempotency key: one authoritative balance record per account per school. A
-- re-run of the same export updates this row in place instead of duplicating or
-- double-counting the balance.
create unique index if not exists imported_account_balances_account_idx
  on imported_account_balances (location_id, gymdesk_account_key);

comment on table imported_account_balances is
  'Authoritative GymDesk account balance & prepaid credit per imported member (mig-balances). Records the financial opening position without charging, applying credit, or writing memberships. Migration tooling only.';
comment on column imported_account_balances.balance_cents is
  'The exact GymDesk account balance, preserved verbatim with its statement sign: positive = owes (debit), negative = account credit. Never recomputed.';
comment on column imported_account_balances.creditable_cents is
  'account_credit_cents + prepaid_credit_cents: the total the member could later draw down. A later, separately gated step materializes this into tuition_credits; this migration never applies it.';
comment on column imported_account_balances.credit_reason is
  'The tuition_credits.reason a downstream gated apply step would use for creditable_cents. Hint only; no tuition_credits row is written here.';
