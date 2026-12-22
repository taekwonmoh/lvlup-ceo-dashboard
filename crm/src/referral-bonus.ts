/**
 * Referral bonus months. Draft tuition only.
 * Nothing here submits a charge or sends a message.
 * Pro Shop and other retail lines are never waived.
 */
import { addDays } from './rollover.ts';
import { CrmError } from './errors.ts';

export type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

export type BonusProgram = {
  id: string;
  locationId: string | null;
  bonusMonths: number;
  yearlyCap: number | null;
  confirmWaitDays: number;
  active: boolean;
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const OPEN_BLOCK = ['rejected', 'expired', 'voided'];
const CONFIRM_FROM = ['lead', 'trial', 'first_class', 'trial_booked', 'signed_up', 'converted', 'confirmed', 'rewarded'];
const PIPELINE = ['invited', 'lead', 'trial', 'first_class', 'trial_booked', 'signed_up', 'converted', 'confirmed', 'rewarded', 'rejected', 'expired', 'voided'];

export function generateReferralCode(bytes: Uint8Array): string {
  let out = '';
  const n = Math.min(8, bytes.length);
  for (let i = 0; i < n; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

export function normalizeReferralCode(raw: unknown): string {
  return String(raw || '').trim().toUpperCase();
}

export function referralCodeFrom(body: Record<string, unknown> | null | undefined, search?: { get(name: string): string | null } | null): string {
  const bag = body || {};
  const raw = bag.referralCode || bag.referral_code || bag.ref || (search ? search.get('ref') : '') || '';
  return normalizeReferralCode(raw);
}

export function shareLink(code: string) {
  const clean = normalizeReferralCode(code);
  return {
    sharePath: '/v1/public/trials',
    shareUrl: 'https://lvlupma.com/book?ref=' + encodeURIComponent(clean),
  };
}

export function isSelfReferral(input: {
  referrerFamilyId: string;
  referredFamilyId?: string | null;
  referrerEmails?: string[];
  referredEmail?: string | null;
}): boolean {
  if (input.referredFamilyId && input.referredFamilyId === input.referrerFamilyId) return true;
  const email = String(input.referredEmail || '').trim().toLowerCase();
  if (!email) return false;
  return (input.referrerEmails || []).some(row => row.trim().toLowerCase() === email);
}

export function monthsToGrant(program: Pick<BonusProgram, 'active' | 'bonusMonths' | 'yearlyCap'> | null, alreadyThisYear: number): number {
  if (!program || !program.active) return 0;
  const months = Math.max(0, Math.round(program.bonusMonths));
  if (!months) return 0;
  if (program.yearlyCap != null && alreadyThisYear >= program.yearlyCap) return 0;
  return months;
}

export function reversibleUntil(on: string, waitDays: number): string {
  return addDays(on, Math.max(0, waitDays));
}

function dayText(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value || '').slice(0, 10);
}

export function withinReversalWindow(eventOn: string, until: string | Date | null): boolean {
  if (!until) return false;
  return dayText(eventOn) <= dayText(until);
}

/** Tuition drafts only. Retail, parties, and Pro Shop stay full price. */
export function referralBonusApplies(input: { kind?: string | null; category?: string | null }): boolean {
  const kind = String(input.kind || '').trim().toLowerCase();
  const category = String(input.category || '').trim().toLowerCase();
  if (kind === 'retail' || kind === 'pro_shop' || kind === 'proshop' || kind === 'party') return false;
  if (category.includes('pro shop') || category.includes('proshop') || category === 'retail') return false;
  return kind === 'tuition' || kind === 'rollover' || kind === '';
}

export function draftConfirmsReferral(input: {
  membershipStatus: string;
  grossCents: number;
  kind?: string | null;
  category?: string | null;
  firstTuitionDraft: boolean;
}): boolean {
  if (input.membershipStatus !== 'active') return false;
  if (!(input.grossCents > 0)) return false;
  if (!input.firstTuitionDraft) return false;
  return referralBonusApplies({ kind: input.kind || 'tuition', category: input.category });
}

export function applyBonusMonth(input: {
  chargeCents: number;
  pending: boolean;
  kind?: string | null;
  category?: string | null;
}): { chargeCents: number; waivedCents: number; description: 'Referral bonus month' | null } {
  if (!input.pending || !referralBonusApplies(input) || input.chargeCents <= 0) {
    return { chargeCents: input.chargeCents, waivedCents: 0, description: null };
  }
  return { chargeCents: 0, waivedCents: input.chargeCents, description: 'Referral bonus month' };
}

export function paintReferralSchedule<T extends { amountCents: number; skip: boolean }>(rows: T[], pending: number): Array<T & { label: string; bonus: boolean }> {
  let left = Math.max(0, pending);
  return rows.map(row => {
    if (left > 0 && !row.skip && row.amountCents > 0) {
      left -= 1;
      return { ...row, amountCents: 0, label: 'Referral bonus month', bonus: true };
    }
    return { ...row, label: row.skip ? 'Skipped' : 'Tuition', bonus: false };
  });
}

export type ReferralStatRow = { school: string; status: string; createdOn: string };

export function referralStats(rows: ReferralStatRow[], month: string, schoolId: string) {
  const scoped = rows.filter(row => {
    if (schoolId && schoolId !== 'all' && row.school !== schoolId) return false;
    return String(row.createdOn || '').slice(0, 7) === month;
  });
  const confirmed = scoped.filter(row => row.status === 'confirmed' || row.status === 'rewarded').length;
  const total = scoped.length;
  return {
    month,
    schoolId: schoolId || 'all',
    referralsThisMonth: total,
    confirmedThisMonth: confirmed,
    conversionPct: total ? Math.round((confirmed / total) * 1000) / 10 : 0,
  };
}

export function referralNotice(
  env: { AUTOMATION_DELIVERY_ENABLED?: string; PUSH_DELIVERY_ENABLED?: string } | null | undefined,
  event: 'friend_signed_up' | 'bonus_earned',
) {
  return {
    event,
    sent: false as const,
    dryRun: true as const,
    delivered: false as const,
    queued: false as const,
    automationDelivery: env?.AUTOMATION_DELIVERY_ENABLED === '1' ? '1' : '0',
    pushDelivery: env?.PUSH_DELIVERY_ENABLED === '1' ? '1' : '0',
    reason: 'delivery_disabled_in_this_build' as const,
  };
}

export function pipelineLabel(status: string): string {
  if (status === 'trial' || status === 'first_class' || status === 'trial_booked') return 'Trial / first class';
  if (status === 'signed_up' || status === 'converted') return 'Signed up';
  if (status === 'invited') return 'Invited';
  if (status === 'lead') return 'Lead';
  if (status === 'confirmed') return 'Confirmed';
  if (status === 'rewarded') return 'Rewarded';
  if (status === 'rejected') return 'Rejected';
  if (status === 'expired') return 'Expired';
  if (status === 'voided') return 'Voided';
  return status;
}

function assertReason(reason: unknown) {
  const text = String(reason || '').trim();
  if (text.length < 3 || text.length > 500) throw new CrmError(400, 'bad_reason', 'A reason is required.');
  return text;
}

async function touchActor(client: Queryable, email: string | null) {
  await client.query(`select set_config('crm.actor_email', $1, true)`, [email || '']);
}

async function audit(client: Queryable, email: string | null, action: string, entityId: string, locationId: string) {
  await client.query(
    `insert into audit_log (actor_email, action, entity_type, entity_id, location_id)
     values ($1, $2, 'referral', $3, $4)`,
    [email, action, entityId, locationId],
  );
}

export async function loadBonusProgram(client: Queryable, locationId: string): Promise<BonusProgram | null> {
  const rows = await client.query(
    `select id, location_id, bonus_months, yearly_cap, confirm_wait_days, active
     from referral_programs
     where location_id = $1
        or (location_id is null and brand = (select brand from locations where id = $1))
     order by location_id nulls last
     limit 1`,
    [locationId],
  );
  if (!rows.rowCount) return null;
  const row = rows.rows[0];
  return {
    id: row.id,
    locationId: row.location_id,
    bonusMonths: row.bonus_months,
    yearlyCap: row.yearly_cap,
    confirmWaitDays: row.confirm_wait_days,
    active: row.active === true,
  };
}

export async function assertReferralAllowed(client: Queryable, input: {
  referrerFamilyId: string;
  referredFamilyId?: string | null;
  referredEmail?: string | null;
  leadId?: string | null;
}) {
  const email = String(input.referredEmail || '').trim().toLowerCase();
  const guardians = await client.query(
    `select lower(g.email) as email
     from guardian_families gf
     join guardians g on g.id = gf.guardian_id
     where gf.family_id = $1 and g.email is not null`,
    [input.referrerFamilyId],
  );
  if (isSelfReferral({
    referrerFamilyId: input.referrerFamilyId,
    referredFamilyId: input.referredFamilyId,
    referrerEmails: guardians.rows.map(row => String(row.email || '')),
    referredEmail: email,
  })) {
    throw new CrmError(422, 'self_referral', 'A family cannot refer itself.');
  }
  if (email) {
    const dup = await client.query(
      `select id from referrals
       where lower(referred_email) = $1
         and not (status = any($2::text[]))
         and ($3::uuid is null or referred_lead_id is distinct from $3::uuid)
       limit 1`,
      [email, OPEN_BLOCK, input.leadId || null],
    );
    if (dup.rowCount) throw new CrmError(409, 'duplicate_referral', 'That family already has a referral.');
  }
  if (input.referredFamilyId) {
    const dupFam = await client.query(
      `select id from referrals
       where referred_family_id = $1
         and not (status = any($2::text[]))
       limit 1`,
      [input.referredFamilyId, OPEN_BLOCK],
    );
    if (dupFam.rowCount) throw new CrmError(409, 'duplicate_referral', 'That family already has a referral.');
  }
}

export async function countBonusReferralsThisYear(client: Queryable, familyId: string, on: string, exceptReferralId: string): Promise<number> {
  const rows = await client.query(
    `select count(distinct rw.referral_id)::int as n
     from referral_rewards rw
     join referrals r on r.id = rw.referral_id
     where r.referrer_family_id = $1
       and rw.status <> 'reversed'
       and rw.created_at >= date_trunc('year', $2::date)
       and rw.created_at < date_trunc('year', $2::date) + interval '1 year'
       and r.id <> $3`,
    [familyId, on, exceptReferralId],
  );
  return rows.rows[0]?.n || 0;
}

export async function lockPendingBonus(client: Queryable, familyId: string): Promise<{ id: string; monthIndex: number } | null> {
  const rows = await client.query(
    `select id, month_index
     from referral_rewards
     where referrer_family_id = $1 and status = 'pending'
     order by created_at, month_index
     limit 1
     for update`,
    [familyId],
  );
  if (!rows.rowCount) return null;
  return { id: rows.rows[0].id, monthIndex: rows.rows[0].month_index };
}

export async function markBonusApplied(client: Queryable, input: {
  rewardId: string;
  invoiceId: string;
  membershipId: string;
  on: string;
  periodEnd: string | null;
  amountCents: number;
  actorEmail: string | null;
}) {
  await touchActor(client, input.actorEmail);
  const updated = await client.query(
    `update referral_rewards
     set status = 'applied', invoice_id = $2, membership_id = $3,
         billing_period_start = $4::date, billing_period_end = $5::date,
         amount_cents = $6
     where id = $1 and status = 'pending'
     returning id`,
    [input.rewardId, input.invoiceId, input.membershipId, input.on, input.periodEnd, input.amountCents],
  );
  if (!updated.rowCount) throw new CrmError(409, 'bonus_conflict', 'That bonus month was already used.');
  await client.query(
    `insert into ledger_entries
       (occurred_on, family_id, member_id, location_id, source_type, source_id, amount_cents, shadow, memo)
     select $2::date, referrer_family_id, referrer_member_id, location_id, 'referral_reward', id, $3, false,
            'Referral bonus month'
     from referral_rewards where id = $1`,
    [input.rewardId, input.on, -input.amountCents],
  );
}

async function insertRewardMonths(client: Queryable, row: any, months: number) {
  for (let index = 1; index <= months; index += 1) {
    await client.query(
      `insert into referral_rewards
         (referral_id, referrer_family_id, referrer_member_id, location_id, month_index, status, amount_cents)
       values ($1, $2, $3, $4, $5, 'pending', 0)
       on conflict (referral_id, month_index) do nothing`,
      [row.id, row.referrer_family_id, row.referrer_member_id, row.location_id, index],
    );
  }
}

export async function confirmReferralsForDraft(client: Queryable, input: {
  familyId: string;
  membershipStatus: string;
  grossCents: number;
  kind: string;
  on: string;
  firstTuitionDraft: boolean;
  actorEmail: string | null;
  env?: { AUTOMATION_DELIVERY_ENABLED?: string; PUSH_DELIVERY_ENABLED?: string };
}): Promise<any[]> {
  await matureReferrals(client, input.on, input.actorEmail);
  if (!draftConfirmsReferral(input)) return [];
  const found = await client.query(
    `select * from referrals
     where referred_family_id = $1 and status = any ($2::text[])
     for update`,
    [input.familyId, CONFIRM_FROM],
  );
  const out = [];
  for (const row of found.rows) {
    const existing = await client.query(
      `select count(*)::int as n from referral_rewards where referral_id = $1 and status <> 'reversed'`,
      [row.id],
    );
    if (existing.rows[0].n > 0) continue;
    const program = await loadBonusProgram(client, row.location_id);
    if (!program || !program.active || program.bonusMonths <= 0) continue;
    const already = await countBonusReferralsThisYear(client, row.referrer_family_id, input.on, row.id);
    const months = monthsToGrant(program, already);
    const until = reversibleUntil(input.on, program.confirmWaitDays);
    await touchActor(client, input.actorEmail);
    if (row.status !== 'rewarded') {
      await client.query(
        `update referrals
         set status = 'confirmed', confirmed_at = coalesce(confirmed_at, now()),
             reversible_until = $2, updated_at = now()
         where id = $1 and status <> 'rewarded'`,
        [row.id, until],
      );
    } else {
      await client.query(
        `update referrals
         set confirmed_at = coalesce(confirmed_at, now()),
             reversible_until = coalesce(reversible_until, $2::date),
             updated_at = now()
         where id = $1`,
        [row.id, until],
      );
      await audit(client, input.actorEmail, 'referral_bonus_confirmed', row.id, row.location_id);
    }
    if (months <= 0) {
      await client.query(`update referrals set status_reason = 'yearly_cap', updated_at = now() where id = $1`, [row.id]);
      await audit(client, input.actorEmail, 'referral_yearly_cap', row.id, row.location_id);
      out.push({
        referralId: row.id,
        status: row.status === 'rewarded' ? 'rewarded' : 'confirmed',
        months: 0,
        capped: true,
        notice: referralNotice(input.env, 'bonus_earned'),
        sent: false,
      });
      continue;
    }
    await insertRewardMonths(client, row, months);
    let status = row.status === 'rewarded' ? 'rewarded' : 'confirmed';
    if (program.confirmWaitDays === 0 && status !== 'rewarded') {
      await client.query(
        `update referrals
         set status = 'rewarded', rewarded_at = coalesce(rewarded_at, now()), updated_at = now()
         where id = $1 and status = 'confirmed'`,
        [row.id],
      );
      status = 'rewarded';
    }
    const notice = referralNotice(input.env, 'bonus_earned');
    await audit(client, input.actorEmail, 'referral_notice_dry_run', row.id, row.location_id);
    out.push({ referralId: row.id, status, months, capped: false, reversibleUntil: until, notice, sent: false });
  }
  return out;
}

export async function matureReferrals(client: Queryable, on: string, actorEmail: string | null) {
  const rows = await client.query(
    `select id from referrals
     where status = 'confirmed' and reversible_until is not null and reversible_until < $1::date
     for update`,
    [on],
  );
  await touchActor(client, actorEmail);
  for (const row of rows.rows) {
    await client.query(
      `update referrals set status = 'rewarded', rewarded_at = coalesce(rewarded_at, now()), updated_at = now()
       where id = $1 and status = 'confirmed'`,
      [row.id],
    );
  }
  return rows.rows.length;
}

async function restoreDraft(client: Queryable, reward: any, on: string) {
  if (!reward.invoice_id || reward.status !== 'applied') return;
  const charged = await client.query(
    `select 1 from charges where invoice_id = $1 and status = 'approved' limit 1`,
    [reward.invoice_id],
  );
  if (charged.rowCount) return;
  await client.query(
    `update invoices
     set total_cents = total_cents + $2
     where id = $1 and status = 'draft'`,
    [reward.invoice_id, reward.amount_cents],
  );
  await client.query(
    `delete from invoice_lines
     where invoice_id = $1 and kind = 'referral_bonus' and description = 'Referral bonus month'`,
    [reward.invoice_id],
  );
  if (reward.amount_cents > 0) {
    await client.query(
      `insert into ledger_entries
         (occurred_on, family_id, member_id, location_id, source_type, source_id, amount_cents, shadow, memo)
       values ($1::date, $2, $3, $4, 'referral_reward', $5, $6, false, 'Referral bonus month reversed')`,
      [on, reward.referrer_family_id, reward.referrer_member_id, reward.location_id, reward.id, reward.amount_cents],
    );
  }
}

export async function reverseReferralRewards(client: Queryable, input: {
  referralId?: string | null;
  referredFamilyId?: string | null;
  on: string;
  reason: string;
  actorEmail: string | null;
  force: boolean;
}) {
  const rows = await client.query(
    `select * from referrals
     where ($1::uuid is null or id = $1::uuid)
       and ($2::uuid is null or referred_family_id = $2::uuid)
       and status in ('confirmed', 'rewarded', 'signed_up', 'converted')
     for update`,
    [input.referralId || null, input.referredFamilyId || null],
  );
  const changed = [];
  for (const row of rows.rows) {
    if (!input.force && !withinReversalWindow(input.on, row.reversible_until)) continue;
    const rewards = await client.query(
      `select * from referral_rewards where referral_id = $1 and status in ('pending', 'applied') for update`,
      [row.id],
    );
    await touchActor(client, input.actorEmail);
    for (const reward of rewards.rows) {
      await restoreDraft(client, reward, input.on);
      await client.query(
        `update referral_rewards set status = 'reversed', reason = $2 where id = $1 and status <> 'reversed'`,
        [reward.id, input.reason],
      );
    }
    await client.query(
      `update referrals
       set status = 'rejected', status_reason = $2, rejected_at = coalesce(rejected_at, now()), updated_at = now()
       where id = $1 and status <> 'rejected'`,
      [row.id, input.reason],
    );
    changed.push({ referralId: row.id, status: 'rejected', reversed: rewards.rowCount || 0 });
  }
  return changed;
}

export async function staffReferralAction(client: Queryable, input: {
  referralId: string;
  action: string;
  status?: string | null;
  reason: string;
  on: string;
  actorEmail: string | null;
  env?: { AUTOMATION_DELIVERY_ENABLED?: string; PUSH_DELIVERY_ENABLED?: string };
}) {
  const reason = assertReason(input.reason);
  const locked = await client.query(`select * from referrals where id = $1 for update`, [input.referralId]);
  if (!locked.rowCount) throw new CrmError(404, 'not_found', 'Not found.');
  const row = locked.rows[0];
  await touchActor(client, input.actorEmail);
  if (input.action === 'reverse' || input.action === 'void') {
    const changed = await reverseReferralRewards(client, {
      referralId: row.id,
      on: input.on,
      reason,
      actorEmail: input.actorEmail,
      force: true,
    });
    if (input.action === 'void') {
      await client.query(
        `update referrals set status = 'voided', status_reason = $2, updated_at = now() where id = $1`,
        [row.id, reason],
      );
      return { id: row.id, status: 'voided', sent: false, notice: referralNotice(input.env, 'bonus_earned') };
    }
    return { id: row.id, status: changed[0]?.status || 'rejected', reversed: changed[0]?.reversed || 0, sent: false };
  }
  if (input.action === 'override') {
    const status = String(input.status || '');
    if (!PIPELINE.includes(status)) throw new CrmError(400, 'bad_status', 'That status is not in the referral pipeline.');
    if (OPEN_BLOCK.includes(status)) {
      await reverseReferralRewards(client, {
        referralId: row.id,
        on: input.on,
        reason,
        actorEmail: input.actorEmail,
        force: true,
      });
    }
    await client.query(
      `update referrals set status = $2, status_reason = $3, updated_at = now() where id = $1`,
      [row.id, status, reason],
    );
    return { id: row.id, status, sent: false };
  }
  if (input.action === 'approve') {
    const program = await loadBonusProgram(client, row.location_id);
    const months = program && program.active ? Math.max(1, program.bonusMonths) : 1;
    const until = reversibleUntil(input.on, program?.confirmWaitDays || 0);
    if (row.status !== 'rewarded') {
      await client.query(
        `update referrals
         set status = 'confirmed', status_reason = $2, confirmed_at = coalesce(confirmed_at, now()),
             reversible_until = $3, updated_at = now()
         where id = $1`,
        [row.id, reason, until],
      );
    }
    const existing = await client.query(
      `select count(*)::int as n from referral_rewards where referral_id = $1 and status <> 'reversed'`,
      [row.id],
    );
    if (!existing.rows[0].n) await insertRewardMonths(client, row, months);
    if ((program?.confirmWaitDays || 0) === 0) {
      await client.query(
        `update referrals set status = 'rewarded', rewarded_at = coalesce(rewarded_at, now()), updated_at = now()
         where id = $1 and status = 'confirmed'`,
        [row.id],
      );
    }
    const notice = referralNotice(input.env, 'bonus_earned');
    await audit(client, input.actorEmail, 'referral_notice_dry_run', row.id, row.location_id);
    const fresh = await client.query(`select status from referrals where id = $1`, [row.id]);
    return { id: row.id, status: fresh.rows[0].status, months, notice, sent: false, charged: false };
  }
  throw new CrmError(400, 'bad_action', 'Action must be approve, override, or reverse.');
}

export async function firstTuitionDraft(client: Queryable, familyId: string, invoiceId: string): Promise<boolean> {
  const rows = await client.query(
    `select count(*)::int as n
     from invoices i
     join invoice_lines l on l.invoice_id = i.id
     where i.family_id = $1 and i.id <> $2 and i.status <> 'void' and i.shadow = false
       and l.kind = 'tuition' and l.amount_cents > 0`,
    [familyId, invoiceId],
  );
  return (rows.rows[0]?.n || 0) === 0;
}

export function isPipelineStatus(status: string) {
  return PIPELINE.includes(status);
}
