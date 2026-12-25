/**
 * Referral feature — the owner's refined reward, wired onto the unified discount
 * engine and the existing referral credit model (migrations 008 + 020 + 070).
 *
 * The refined reward, modeled exactly:
 *   1. A member submits friends' cell numbers and/or emails to invite them. Each
 *      becomes one referral_invites row. The invite is delivered through the
 *      gated comms adapters — never actually sent while gated.
 *   2. The referred friend, when they ENROLL, pays the full FIRST 4-week
 *      installment normally. There is NO free first month.
 *   3. The friend's bonus is a FREE 2ND INSTALLMENT: a DEFERRED discount (a
 *      deferred_discounts row at cycle 2), applied by the gated billing run at
 *      the friend's second billing cycle — never at checkout.
 *   4. The REFERRING member's bonus is released ONLY after the friend's FIRST
 *      payment CLEARS (a payment-success event), NOT at enrollment — so a
 *      sign-up-and-quit earns nobody a bonus.
 *
 * NOTHING here charges, credits a live ledger, or sends a message. While gated
 * off everything is recorded / previewed: the pending referral, the scheduled
 * deferred credit, and the still-pending referrer bonus are all visible, inert.
 */
import { CrmError } from './errors.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { assertUuid } from './query.ts';
import { scheduleDeferredDiscount, type Queryable, type DiscountValue, type DispatchResult } from './discounts.ts';

// ---------------------------------------------------------------------------
// Pure contact handling. We never emit a phone or SMS deep-link; raw contacts are PII
// and stay out of logs. Phone digits are kept only as a normalized string.
// ---------------------------------------------------------------------------

export type InviteChannel = 'sms' | 'email';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function normalizeInviteContact(raw: unknown, channel: InviteChannel): string {
  const text = String(raw || '').trim();
  if (channel === 'email') {
    const email = text.toLowerCase();
    if (!EMAIL.test(email) || email.length > 160) {
      throw new CrmError(400, 'bad_contact', 'A valid email is required.');
    }
    return email;
  }
  const digits = text.replace(/[^\d]/g, '');
  if (digits.length < 10 || digits.length > 15) {
    throw new CrmError(400, 'bad_contact', 'A valid mobile number is required.');
  }
  return digits;
}

/** Mask a contact for any response or log: never echo a full number or address. */
export function maskContact(contact: string, channel: InviteChannel): string {
  if (channel === 'email') {
    const [name, domain] = contact.split('@');
    const head = name.slice(0, 1);
    return `${head}***@${domain || ''}`;
  }
  const tail = contact.slice(-4);
  return `***${tail}`;
}

// ---------------------------------------------------------------------------
// The reward logic as pure decisions — the heart of the feature.
// ---------------------------------------------------------------------------

/** The friend's offer: pay the full first installment; NO free first month. */
export function friendFirstInstallment(input: { installmentCents: number }): {
  dueCents: number;
  freeFirstMonth: false;
} {
  if (!Number.isInteger(input.installmentCents) || input.installmentCents < 0) {
    throw new CrmError(400, 'bad_amount', 'installmentCents must be whole cents >= 0.');
  }
  return { dueCents: input.installmentCents, freeFirstMonth: false };
}

/**
 * The friend's bonus value: one whole installment free, as a free_period
 * discount deferred to cycle 2. Used both to schedule the deferred_discounts row
 * and (in tests) to drive applyDiscounts and prove it is NOT applied at order time.
 */
export const FREE_SECOND_INSTALLMENT_CYCLE = 2;

export function freeSecondInstallmentValue(): DiscountValue {
  return { kind: 'free_period', periods: 1 };
}

/**
 * The referrer's bonus is released ONLY on the friend's first payment-success
 * event, never at enrollment. A later payment does not re-release it.
 */
export function referrerBonusReleases(input: {
  event: 'enrolled' | 'first_payment_success' | 'later_payment';
  alreadyReleased: boolean;
}): boolean {
  if (input.alreadyReleased) return false;
  return input.event === 'first_payment_success';
}

/** What enrollment decides: friend pays in full now, deferred credit scheduled, referrer pending. */
export function onFriendEnroll(input: { installmentCents: number }): {
  chargedNow: false;
  friendFirstInstallmentCents: number;
  freeFirstMonth: false;
  deferredCredit: { cycleIndex: number; value: DiscountValue };
  referrerBonusState: 'pending';
} {
  const first = friendFirstInstallment({ installmentCents: input.installmentCents });
  return {
    chargedNow: false,
    friendFirstInstallmentCents: first.dueCents,
    freeFirstMonth: false,
    deferredCredit: { cycleIndex: FREE_SECOND_INSTALLMENT_CYCLE, value: freeSecondInstallmentValue() },
    referrerBonusState: 'pending',
  };
}

export function referralEnabled(env: { REFERRAL_ENABLED?: string } | undefined): boolean {
  return env?.REFERRAL_ENABLED === '1';
}

/** Gated, always-dry-run delivery descriptor. Nothing is sent from this build. */
export function inviteDelivery(
  env: { REFERRAL_ENABLED?: string; AUTOMATION_DELIVERY_ENABLED?: string } | undefined,
  channel: InviteChannel,
) {
  return {
    channel,
    sent: false as const,
    dryRun: true as const,
    delivered: false as const,
    queued: false as const,
    referralEnabled: env?.REFERRAL_ENABLED === '1' ? '1' : '0',
    automationDelivery: env?.AUTOMATION_DELIVERY_ENABLED === '1' ? '1' : '0',
    reason: 'delivery_disabled_in_this_build' as const,
  };
}

// ===========================================================================
// DB-backed operations (thin). Everything records / previews; nothing live.
// ===========================================================================

async function touchActor(client: Queryable, email: string | null) {
  await client.query(`select set_config('crm.actor_email', $1, true)`, [email || '']);
}

export type InviteInput = {
  referrerFamilyId: string;
  referrerMemberId?: string | null;
  locationId: string;
  contacts: Array<{ channel: InviteChannel; contact: string }>;
  note?: string | null;
  actorEmail: string | null;
};

/**
 * Record a member's invites (one row per contact). Delivery stays gated and is a
 * dry run — nothing is sent. Returns the stored invites (contacts masked).
 */
export async function createInvites(
  client: Queryable,
  env: { REFERRAL_ENABLED?: string; AUTOMATION_DELIVERY_ENABLED?: string } | undefined,
  input: InviteInput,
): Promise<{ invites: Array<{ id: string; channel: InviteChannel; contact: string; status: string; delivery: ReturnType<typeof inviteDelivery> }>; charged: false; sent: false }> {
  if (!Array.isArray(input.contacts) || !input.contacts.length) {
    throw new CrmError(400, 'no_contacts', 'Add at least one friend to invite.');
  }
  if (input.contacts.length > 20) {
    throw new CrmError(400, 'too_many', 'Invite up to 20 friends at a time.');
  }
  await touchActor(client, input.actorEmail);
  const out: Array<{ id: string; channel: InviteChannel; contact: string; status: string; delivery: ReturnType<typeof inviteDelivery> }> = [];
  for (const entry of input.contacts) {
    const channel = entry.channel === 'sms' ? 'sms' : 'email';
    const contact = normalizeInviteContact(entry.contact, channel);
    const rows = await client.query(
      `insert into referral_invites
         (referrer_family_id, referrer_member_id, location_id, channel, contact, note,
          status, delivery_state, referrer_reward_state)
       values ($1, $2, $3, $4, $5, $6, 'sent', 'not_sent', 'pending')
       on conflict (referrer_family_id, channel, lower(contact))
         where status not in ('expired', 'revoked')
         do update set note = excluded.note, updated_at = now()
       returning id, status`,
      [input.referrerFamilyId, input.referrerMemberId || null, input.locationId, channel, contact, input.note || null],
    );
    out.push({
      id: String(rows.rows[0].id),
      channel,
      contact: maskContact(contact, channel),
      status: String(rows.rows[0].status),
      delivery: inviteDelivery(env, channel),
    });
  }
  return { invites: out, charged: false, sent: false };
}

/**
 * The enrollment hook. The referred friend has enrolled and paid (or will pay)
 * the full first installment. We:
 *   - schedule the FREE 2ND INSTALLMENT as a deferred_discounts row at cycle 2,
 *   - attach it to the invite,
 *   - leave the referrer's bonus PENDING (never released at enrollment).
 * Nothing is charged or credited. Returns the recorded, inert state.
 */
export async function recordFriendEnrollment(client: Queryable, input: {
  inviteId: string;
  referredMembershipId: string;
  referredFamilyId: string;
  referredMemberId?: string | null;
  locationId: string;
  installmentCents: number;
  actorEmail: string | null;
}): Promise<{
  inviteId: string;
  status: 'enrolled';
  friendFirstInstallmentCents: number;
  freeFirstMonth: false;
  deferredDiscountId: string;
  deferredCycle: number;
  referrerRewardState: 'pending';
  charged: false;
}> {
  const decision = onFriendEnroll({ installmentCents: input.installmentCents });
  const locked = await client.query(`select * from referral_invites where id = $1 for update`, [input.inviteId]);
  if (!locked.rowCount) throw new CrmError(404, 'not_found', 'Invite not found.');
  const invite = locked.rows[0];
  if (invite.status === 'first_payment_cleared') {
    throw new CrmError(409, 'already_cleared', 'That invite already cleared its first payment.');
  }
  await touchActor(client, input.actorEmail);

  // The free 2nd installment: a deferred credit at cycle 2. Never charges.
  const deferred = await scheduleDeferredDiscount(client, {
    familyId: input.referredFamilyId,
    memberId: input.referredMemberId || null,
    membershipId: input.referredMembershipId,
    locationId: input.locationId,
    cycleIndex: decision.deferredCredit.cycleIndex,
    value: decision.deferredCredit.value,
    source: 'referral',
    sourceRef: input.inviteId,
  });

  await client.query(
    `update referral_invites
     set status = 'enrolled',
         referred_membership_id = $2,
         deferred_discount_id = $3,
         referrer_reward_state = 'pending',
         updated_at = now()
     where id = $1`,
    [input.inviteId, input.referredMembershipId, deferred.id],
  );

  return {
    inviteId: input.inviteId,
    status: 'enrolled',
    friendFirstInstallmentCents: decision.friendFirstInstallmentCents,
    freeFirstMonth: false,
    deferredDiscountId: deferred.id,
    deferredCycle: decision.deferredCredit.cycleIndex,
    referrerRewardState: 'pending',
    charged: false,
  };
}

/**
 * The payment-success hook. Fires when the friend's FIRST payment CLEARS. This —
 * and only this — releases the referrer's bonus. Enrollment never does. The
 * released bonus is a PENDING referral_rewards month (consumed later at the
 * referrer's own billing run); nothing is credited live here.
 */
export async function releaseReferrerBonus(client: Queryable, env: { REFERRAL_ENABLED?: string } | undefined, input: {
  inviteId: string;
  on: string;
  actorEmail: string | null;
}): Promise<{
  inviteId: string;
  released: boolean;
  referrerRewardState: 'pending' | 'released' | 'void';
  rewardId: string | null;
  charged: false;
  credited: false;
}> {
  const locked = await client.query(`select * from referral_invites where id = $1 for update`, [input.inviteId]);
  if (!locked.rowCount) throw new CrmError(404, 'not_found', 'Invite not found.');
  const invite = locked.rows[0];
  await touchActor(client, input.actorEmail);

  const alreadyReleased = invite.referrer_reward_state === 'released';
  if (invite.status !== 'enrolled' && !alreadyReleased) {
    throw new CrmError(409, 'not_enrolled', 'The referred friend has not enrolled yet.');
  }
  const release = referrerBonusReleases({ event: 'first_payment_success', alreadyReleased });
  if (!release) {
    return {
      inviteId: input.inviteId,
      released: false,
      referrerRewardState: invite.referrer_reward_state,
      rewardId: invite.referrer_reward_id ? String(invite.referrer_reward_id) : null,
      charged: false,
      credited: false,
    };
  }

  // Create the referrer's pending bonus month (reuses referral_rewards). It stays
  // PENDING — the referrer's billing run consumes it later. Nothing credited now.
  let rewardId: string | null = invite.referrer_reward_id ? String(invite.referrer_reward_id) : null;
  if (!rewardId && invite.referral_id) {
    const reward = await client.query(
      `insert into referral_rewards
         (referral_id, referrer_family_id, referrer_member_id, location_id, month_index, status, amount_cents)
       select $1, r.referrer_family_id, r.referrer_member_id, $2, 1, 'pending', 0
       from referrals r where r.id = $1
       on conflict (referral_id, month_index) do nothing
       returning id`,
      [invite.referral_id, invite.location_id],
    );
    rewardId = reward.rowCount ? String(reward.rows[0].id) : null;
  }

  await client.query(
    `update referral_invites
     set status = 'first_payment_cleared',
         referrer_reward_state = 'released',
         referrer_reward_id = coalesce($2, referrer_reward_id),
         first_payment_cleared_at = coalesce(first_payment_cleared_at, now()),
         released_at = coalesce(released_at, now()),
         updated_at = now()
     where id = $1`,
    [input.inviteId, rewardId],
  );

  return {
    inviteId: input.inviteId,
    released: true,
    referrerRewardState: 'released',
    rewardId,
    charged: false,
    credited: false,
  };
}

// ===========================================================================
// Routes.
//   POST /v1/referrals/invite                  — a member invites friends (own family)
//   GET  /v1/referrals/invites                 — list invites (scoped)
//   POST /v1/referrals/hooks/enrolled          — friend enrolled (staff/internal)
//   POST /v1/referrals/hooks/payment-success   — friend's first payment cleared
// Member-scoped for sending invites; staff/admin for the internal hooks.
// ===========================================================================

export function isReferralPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'referrals') return false;
  if (parts[2] === 'invite' && parts.length === 3) return method === 'POST';
  if (parts[2] === 'invites' && parts.length === 3) return method === 'GET';
  if (parts[2] === 'hooks' && parts.length === 4) {
    return method === 'POST' && (parts[3] === 'enrolled' || parts[3] === 'payment-success');
  }
  return false;
}

function assertFamilyScope(actor: Actor, familyId: string) {
  if (actor.role === 'admin' || actor.role === 'staff') return;
  if (!actor.familyIds.includes(familyId)) {
    throw new CrmError(403, 'forbidden', 'You can only invite friends from your own family.');
  }
}

export async function handleReferrals(ctx: {
  method: string;
  parts: string[];
  search: URLSearchParams;
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Queryable;
  env: { REFERRAL_ENABLED?: string; AUTOMATION_DELIVERY_ENABLED?: string };
}): Promise<DispatchResult> {
  if (!ctx.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  const actorEmail = String(ctx.actor.email || '').trim().toLowerCase() || null;

  // POST /v1/referrals/invite — member submits friends' phone/email.
  if (ctx.parts[2] === 'invite') {
    const body = ctx.body || {};
    // A member's own app need not know its family UUID: default to the actor's
    // first family when the caller omits it (staff must still name one).
    const requestedFamilyId = String(body.referrerFamilyId ?? body.familyId ?? body.referrer_family_id ?? '');
    const referrerFamilyId = requestedFamilyId
      || ((ctx.actor.role !== 'admin' && ctx.actor.role !== 'staff') ? (ctx.actor.familyIds[0] ?? '') : '');
    if (!referrerFamilyId) throw new CrmError(400, 'bad_family', 'A referrerFamilyId is required.');
    assertFamilyScope(ctx.actor, referrerFamilyId);
    const contacts = Array.isArray(body.contacts) ? body.contacts : [];
    const parsed = contacts.map((row: unknown) => {
      const entry = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
      return { channel: (entry.channel === 'sms' ? 'sms' : 'email') as InviteChannel, contact: String(entry.contact ?? '') };
    });
    const result = await createInvites(ctx.pool, ctx.env, {
      referrerFamilyId,
      referrerMemberId: body.referrerMemberId == null ? null : String(body.referrerMemberId),
      locationId: String(body.locationId ?? body.location_id ?? ''),
      contacts: parsed,
      note: body.note == null ? null : String(body.note),
      actorEmail,
    });
    return { status: 201, body: { ...result, referralEnabled: referralEnabled(ctx.env) } };
  }

  // GET /v1/referrals/invites — scoped list.
  if (ctx.parts[2] === 'invites') {
    const familyId = ctx.search.get('familyId') || (ctx.actor.familyIds[0] ?? null);
    if (ctx.actor.role !== 'admin' && ctx.actor.role !== 'staff') {
      if (!familyId || !ctx.actor.familyIds.includes(familyId)) {
        throw new CrmError(403, 'forbidden', 'Not your family.');
      }
    }
    const rows = await ctx.pool.query(
      `select id, channel, contact, status, referrer_reward_state, deferred_discount_id, created_at
       from referral_invites
       where ($1::uuid is null or referrer_family_id = $1::uuid)
       order by created_at desc
       limit 200`,
      [familyId],
    );
    return {
      status: 200,
      body: {
        invites: rows.rows.map((row: Record<string, any>) => ({
          id: String(row.id),
          channel: row.channel,
          contact: maskContact(String(row.contact), row.channel === 'sms' ? 'sms' : 'email'),
          status: row.status,
          referrerRewardState: row.referrer_reward_state,
          deferredDiscountId: row.deferred_discount_id ? String(row.deferred_discount_id) : null,
        })),
        referralEnabled: referralEnabled(ctx.env),
      },
    };
  }

  // Internal hooks — staff/admin only.
  assertStaff(ctx.actor);
  const body = ctx.body || {};
  const inviteId = assertUuid(String(body.inviteId ?? body.invite_id ?? ''));
  const invite = (await ctx.pool.query(`select location_id from referral_invites where id = $1`, [inviteId])).rows[0];
  if (!invite || !canSeeLocation(ctx.actor, String(invite.location_id))) throw new CrmError(404, 'not_found', 'Invite not found.');

  if (ctx.parts[3] === 'enrolled') {
    const result = await recordFriendEnrollment(ctx.pool, {
      inviteId,
      referredMembershipId: String(body.membershipId ?? body.referredMembershipId ?? ''),
      referredFamilyId: String(body.familyId ?? body.referredFamilyId ?? ''),
      referredMemberId: body.memberId == null ? null : String(body.memberId),
      locationId: String(body.locationId ?? body.location_id ?? ''),
      installmentCents: Number(body.installmentCents ?? body.installment_cents ?? 0),
      actorEmail,
    });
    return { status: 200, body: { ...result, referralEnabled: referralEnabled(ctx.env) } };
  }

  // payment-success
  const result = await releaseReferrerBonus(ctx.pool, ctx.env, {
    inviteId,
    on: String(body.on || new Date().toISOString().slice(0, 10)),
    actorEmail,
  });
  return { status: 200, body: { ...result, referralEnabled: referralEnabled(ctx.env) } };
}
