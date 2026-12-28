/**
 * Referral codes, and the older bonus months. Nothing new is earned here: a reward for sending a
 * family is made by family-referrals.ts. The old rows can still be read, reversed, and voided.
 * Nothing here submits a charge or sends a message.
 */
import { addDays } from './rollover.ts';
import { CrmError } from './errors.ts';

export type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const OPEN_BLOCK = ['rejected', 'expired', 'voided'];
const PIPELINE = ['invited', 'lead', 'trial', 'first_class', 'trial_booked', 'signed_up', 'converted', 'confirmed', 'rewarded', 'rejected', 'expired', 'voided'];

export function generateReferralCode(bytes: Uint8Array): string {
  let out = '';
  const n = Math.min(8, bytes.length);
  for (let i = 0; i < n; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

/** Rewards are not made here any more. Old rows can still be read, reversed, and voided. */
export const referralsMoved = () => new CrmError(409, 'moved', 'This moved to Family referrals. Nothing was changed.');

/** The family's code, and a new one when it has none. Two presses at once get the same one. */
export async function mintReferralCode(client: Queryable, input: { familyId: string; memberId: string | null; locationId: string }): Promise<{ code: any; made: boolean }> {
  const mine = async () => (await client.query(
    `select id, code, family_id, member_id, location_id from referral_codes where family_id = $1 and active and member_id is not distinct from $2::uuid`, [input.familyId, input.memberId],
  )).rows[0];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const had = await mine();
    if (had) return { code: had, made: false };
    const saved = (await client.query(
      `insert into referral_codes (code, family_id, member_id, location_id) values ($1, $2, $3, $4) on conflict do nothing returning id, code, family_id, member_id, location_id`,
      [generateReferralCode(crypto.getRandomValues(new Uint8Array(8))), input.familyId, input.memberId, input.locationId],
    )).rows[0];
    if (saved) return { code: saved, made: true };
  }
  throw new CrmError(409, 'code_conflict', 'The link could not be made. Try again.');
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

function dayText(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value || '').slice(0, 10);
}

export function withinReversalWindow(eventOn: string, until: string | Date | null): boolean {
  if (!until) return false;
  return dayText(eventOn) <= dayText(until);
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
  if (input.action === 'override' || input.action === 'approve') throw referralsMoved();
  throw new CrmError(400, 'bad_action', 'Action must be reverse or void.');
}

export function isPipelineStatus(status: string) {
  return PIPELINE.includes(status);
}
