# Prepaid rollover, tuition credits, and referrals

Sandbox only. Migration `008_rollover_credits_referrals.sql` (Supabase name `20261126000008_rollover_credits_referrals.sql`) is applied by `npm test` to a local database. Do not apply it to Supabase project `xxyndswrierztzdbjvrd` or `belfzlyvgjheudxhviyt`.

`BILLING_CHARGES_ENABLED`, `AUTOMATION_DELIVERY_ENABLED`, `PUSH_DELIVERY_ENABLED`, `WEBHOOK_DELIVERY_ENABLED`, and `QBO_ENABLED` stay `0`. Draft invoices are stored with `submitted: false` and `charged: false`. No card is charged and no message is sent.

## Prepaid rollover

Any prepaid membership can roll into a recurring draft when the prepaid window ends.

| Field | Meaning |
|---|---|
| `paid_through_on` | Last covered day. The API calls this `paidThroughDate`. `paid_through_date` is the same value. |
| `rollover_enabled` | The membership should start recurring drafts. |
| `rollover_cancelled` | Opt-out. After the window, drafts stop. Dates inside the window are still skipped. |
| `rollover_cadence` | `monthly`, `weekly`, or `every_4_weeks`. The API accepts `4_weeks` and stores `every_4_weeks`. |
| `rollover_plan_id`, `rollover_amount_cents` | Target plan and the draft amount, in cents. |
| `rollover_anchor_day` | Monthly: day of month, 1–31, clamped on a short month. Weekly and every 4 weeks: weekday, Monday 1 through Sunday 7. |
| `billing_schedules` | The same cadence, amount, anchor, and cancel flag on one row per membership. |

The shadow classifier and `POST /v1/billing/drafts` share one rule:

- Before `paid_through_date`, the answer is `skipped_prepaid`. The prepaid term is not drafted again.
- On or after that date, a draft is created only when the date is on the cadence.
- A cancelled rollover answers `skipped_rollover_cancelled` once the window has ended.
- A second draft for the same membership and period returns the original invoice.

`GET` and `POST /v1/memberships/:id/rollover` read and write that configuration. Families can read their own membership. Staff write is limited to their schools.

## Tuition credits

`tuition_credits` is the grant. `tuition_credit_events` is the audit trail (`issued`, `adjusted`, `applied`).

| Column | Meaning |
|---|---|
| `family_id` | Required. The balance is per family. |
| `member_id` | Optional. |
| `amount_cents`, `remaining_cents` | Grant and what is left. Remaining never goes below zero and never exceeds the grant. |
| `reason` | `manual_staff`, `referral_reward`, `promo`, `refund_credit`, or `adjustment`. |
| `expires_on` | Optional. A lot is skipped on a draft dated after this day. |
| `issued_by` | Staff row when one exists for the signed-in email. |

`POST /v1/families/:id/credits` issues a grant or adjusts one (`action: "adjust"` is a signed cent delta). `GET` returns `balanceCents` for the billing screen. The same balance is `creditBalanceCents` on `GET /v1/families/:id/statements`.

When a tuition draft is built, open lots are applied soonest expiration first, then oldest `created_at`. The tuition line stores `credit_applied_cents` and net `charge_amount_cents`. A second line of kind `refund_credit` records the offset. The invoice total is the net and is never negative. Each application writes a `household_ledger` row (`source_type` `tuition_credit`, negative cents). The grant itself is a ledger row too, so the family timeline shows it. Statement totals ignore positive grant rows and keep the net draft.

## Referrals

| Table | Role |
|---|---|
| `referral_codes` | One active code per family, and one per member when a member is set. The code is uppercase letters and digits. `sharePath` is `/v1/public/trials`. |
| `referrals` | Referrer family and member, referred lead, then the converted family and member. Status is `invited`, `lead`, `trial_booked`, `converted`, `rewarded`, or `voided`. |
| `referral_program_rules` | Per school, or a brand default when `location_id` is null. Referrer cents, optional new-family cents, and a trigger: `trial_converted` or `first_paid_membership`. Seeded school rules are 0 cents until a lead sets them. A zero rule does not issue a credit. |

Passing `referralCode` on `POST /v1/public/trials` (or on `POST /v1/leads/:id/convert`) attributes the lead. An unknown code never stops the booking, and the public response says nothing about the code. Convert moves the row to `converted`.

The reward runs once:

- `trial_converted` pays when the lead is converted.
- `first_paid_membership` pays when the first tuition draft with a positive gross is built for the new family.

The referrer credit, and the new-family credit when the rule has one, use reason `referral_reward`. A second convert or a second draft does not insert another grant. The same transaction plans `ret_referral_thanks` (the RET catalog row “Referral thanks”) and stores the enrollment with step status `dry_run`. The response is `sent: false`.

`GET /v1/referrals` and `GET /v1/referrals/codes` are scoped. A family sees their own code and status, without the other family’s ids. Staff see the schools on their grant. Row level security on `crm_app` matches that split.

## Bonus months

Migration `020_referral_bonus_months.sql` (Supabase name `20261128000020_referral_bonus_months.sql`) adds the member-portal reward Mike asked for. It is sandbox schema only. Do not apply it to `xxyndswrierztzdbjvrd`.

| Table | Role |
|---|---|
| `referral_programs` | Per school, or a brand default when `location_id` is null. `bonus_months` defaults to 1. `yearly_cap` is optional. `confirm_wait_days` defaults to 0. `active` can turn the program off. |
| `referral_codes` | The existing share code. The member link is `https://lvlupma.com/book?ref=CODE`. |
| `referrals` | Same table. New statuses are `trial`, `first_class`, `signed_up`, `confirmed`, `rejected`, and `expired`. `trial_booked` still means trial, and `converted` still means signed up. |
| `referral_rewards` | One row per bonus month. Status is `pending`, `applied`, or `reversed`. Applied rows store the billing period. |

A referral is confirmed when the referred family is an **active** paying member and their **first** tuition draft is built with a positive gross. A retail, party, or Pro Shop line never confirms a referral and never consumes a bonus month. `BILLING_CHARGES_ENABLED` stays off. The draft is stored with `charged: false` and `submitted: false`.

On confirmation the referrer receives `bonus_months` pending rewards. The next tuition draft for that family is stored at `$0` with a line described **Referral bonus month**. A later draft bills tuition again. If `confirm_wait_days` is greater than 0, the referral stays `confirmed` until the window passes, and a cancel or refund on or before `reversible_until` reverses the rewards. A same-day cancel still reverses when the wait is 0.

`POST /v1/billing/events` is the cancel and refund hook (`membership_cancelled`, `tuition_refunded`). Staff can `approve`, `override`, or `reverse` with a reason on `POST /v1/referrals/{id}`. Every status change writes `audit_log`. The trigger functions set `search_path = public`.

Notices for “your friend signed up” and “bonus earned” are dry-run. `sent` stays false while `AUTOMATION_DELIVERY_ENABLED` and `PUSH_DELIVERY_ENABLED` are off, and this build does not send even if those flags are flipped.
