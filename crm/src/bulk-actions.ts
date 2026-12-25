/**
 * Bulk member actions (bulk-member-actions backend) — the dispatcher behind the owner's
 * GymDesk-style "check off students → bulk action" flow.
 *
 * ONE entry point, `bulkAction(pool, env, {actor, selection, action, params})`:
 *
 *   1. RESOLVE the selection to a concrete, scoped member set. `selection` is one of
 *        { memberIds[] | basketId | groupId | audienceQuery }
 *      and every path reuses the bulk-email picker's own resolution (`resolveRecipients`
 *      from audience.ts), so location scope and member validation are the SAME rules the
 *      recipient picker already enforces — a staffer can never bulk-act on members outside
 *      their locations (an out-of-scope id is refused).
 *
 *   2. FAN OUT into the existing per-member operation for `action`:
 *        - email / sms  → reuse the picker's recipient resolution; DELIVERY stays gated by
 *                         AUTOMATION_DELIVERY_ENABLED and this build has no path that puts a
 *                         message on the wire, so this only resolves + previews, never sends.
 *        - hold / cancel → reuse the members-pipeline transition per member
 *                         (`placeHold` / `cancelMember`), which stays behind its own
 *                         MEMBERS_PIPELINE_WRITE_ENABLED gate.
 *        - add_to_group → add the resolved set to a member_group (member-groups.ts).
 *
 * TOP-LEVEL GATE `BULK_ACTIONS_ENABLED` (default '0'): while OFF the dispatcher RESOLVES
 * the set and returns the affected count + a per-member PREVIEW, but performs NO send, NO
 * hold, NO cancel, and NO mutation — no transition function is called, no group row is
 * written, no external call is made, and nothing charges. While ON, each action still
 * runs through its OWN existing gate, so email/sms stay dry-run (delivery off) and
 * hold/cancel stay behind the pipeline write gate. Nothing in this module moves money.
 *
 * Returns per-member typed outcomes (done / skipped / failed / preview + reason) plus
 * roll-up counts and a sample, so the UI can show exactly what would (or did) happen.
 *
 * DB-free testable: takes a minimal `Sql`/`SqlPool`; an in-memory query mock stands in
 * for Postgres (see test/bulk-actions.test.ts).
 */
import { CrmError } from './errors.ts';
import type { Sql, SqlPool } from './query.ts';
import { isUuid, rethrowDb } from './query.ts';
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { findCardPayload } from './card-guard.ts';
import {
  readFilter,
  resolveRecipients,
  type AudienceFilter,
  type ResolvedRecipients,
} from './audience.ts';
import {
  cancelMember,
  placeHold,
  type MembersPipelineEnv,
} from './members-pipeline.ts';
import {
  addGroupMembers,
  resolveGroup,
  type MemberGroupsEnv,
} from './member-groups.ts';

export type DispatchResult = { status: number; body: unknown };

// ---------------------------------------------------------------------------
// Flag — the top-level bulk-actions gate. OFF ⇒ resolve + preview only.
// ---------------------------------------------------------------------------

export type BulkActionsEnv = MembersPipelineEnv & MemberGroupsEnv & {
  BULK_ACTIONS_ENABLED?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
};

/** On only for the exact string '1'. Any other value keeps the dispatcher preview-only. */
export function bulkActionsEnabled(env: BulkActionsEnv | undefined): boolean {
  return env?.BULK_ACTIONS_ENABLED === '1';
}

function deliveryEnabled(env: BulkActionsEnv | undefined): boolean {
  return env?.AUTOMATION_DELIVERY_ENABLED === '1';
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BulkActionName = 'email' | 'sms' | 'hold' | 'cancel' | 'add_to_group';
const ACTIONS: readonly BulkActionName[] = ['email', 'sms', 'hold', 'cancel', 'add_to_group'];

export type Selection = {
  memberIds?: unknown;
  basketId?: unknown;
  groupId?: unknown;
  audienceQuery?: unknown;
};

/** done = really performed; skipped = resolved but not actionable (with a reason);
 *  failed = attempted and errored; preview = gate off, this is what WOULD happen. */
export type OutcomeStatus = 'done' | 'skipped' | 'failed' | 'preview';

export type MemberOutcome = {
  memberId: string;
  status: OutcomeStatus;
  reason?: string;
};

export type BulkActionInput = {
  actor: Actor | null;
  selection: Selection;
  action: string;
  params?: Record<string, unknown>;
};

function requireStaff(actor: Actor | null): Actor {
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  return actor;
}

function cleanIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Selection → a concrete, scoped member set (reusing the picker's resolution)
// ---------------------------------------------------------------------------

type ResolveInput = { filter?: AudienceFilter; includeIds?: string[] };

export type ResolvedSelection = {
  kind: 'memberIds' | 'basketId' | 'groupId' | 'audienceQuery';
  memberIds: string[];
  /** Full recipient resolution (members + willSend/suppressed email lines) for the
   *  email/sms preview. Null only for an empty set that was short-circuited. */
  recipients: ResolvedRecipients | null;
};

/** Exactly one selection kind must be given. */
function pickSelectionKind(selection: Selection): ResolvedSelection['kind'] {
  const present: ResolvedSelection['kind'][] = [];
  if (selection.audienceQuery != null) present.push('audienceQuery');
  if (selection.groupId != null && String(selection.groupId).trim() !== '') present.push('groupId');
  if (selection.basketId != null && String(selection.basketId).trim() !== '') present.push('basketId');
  if (Array.isArray(selection.memberIds) && selection.memberIds.length) present.push('memberIds');
  if (present.length === 0) {
    throw new CrmError(400, 'empty_selection', 'Provide memberIds, a basketId, a groupId, or an audienceQuery.');
  }
  if (present.length > 1) {
    throw new CrmError(400, 'ambiguous_selection', 'Provide exactly one of memberIds, basketId, groupId, or audienceQuery.');
  }
  return present[0];
}

/** The member ids of a saved basket this actor owns (created-by scoped). 404 if foreign. */
async function ownedBasketMemberIds(db: Sql, actor: Actor, basketId: string): Promise<string[]> {
  if (!isUuid(basketId)) throw new CrmError(400, 'bad_id', 'Use a basket uuid.');
  let rows: Record<string, any>[] = [];
  try {
    rows = (await db.query(
      `select i.member_id
         from email_recipient_basket_items i
         join email_recipient_baskets b on b.id = i.basket_id
        where b.id = $1 and b.owner = $2
        order by i.added_at`,
      [basketId, actor.email],
    )).rows;
    if (rows.length === 0) {
      const exists = (await db.query(
        `select 1 from email_recipient_baskets where id = $1 and owner = $2`,
        [basketId, actor.email],
      )).rowCount;
      if (!exists) throw new CrmError(404, 'not_found', 'Not found.');
    }
  } catch (err) {
    rethrowDb(err);
  }
  return rows.map(r => String(r.member_id));
}

/**
 * Resolve any selection to a scoped member set. Reuses `resolveRecipients` for the
 * actual scoping + email resolution, so the rules match the recipient picker exactly. A
 * basket or a static group that resolves to no members short-circuits to an empty set
 * (not an error). An out-of-scope member id is refused inside `resolveRecipients`.
 */
export async function resolveSelection(pool: Sql, actor: Actor, selection: Selection): Promise<ResolvedSelection> {
  if (findCardPayload(selection as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A selection carries no payment data.');
  }
  const kind = pickSelectionKind(selection);

  let resolveInput: ResolveInput;
  if (kind === 'audienceQuery') {
    const filter = readFilter(selection.audienceQuery);
    resolveInput = { filter };
  } else if (kind === 'memberIds') {
    resolveInput = { includeIds: cleanIds(selection.memberIds) };
  } else if (kind === 'basketId') {
    resolveInput = { includeIds: await ownedBasketMemberIds(pool, actor, String(selection.basketId)) };
  } else {
    const group = await resolveGroup(pool, actor, String(selection.groupId));
    resolveInput = group.kind === 'rule' ? { filter: group.filter } : { includeIds: group.memberIds };
  }

  // An empty hand-picked set (empty basket / empty static group) is a valid empty result.
  if (!resolveInput.filter && (resolveInput.includeIds ?? []).length === 0) {
    return { kind, memberIds: [], recipients: null };
  }

  const recipients = await resolveRecipients(pool, actor, resolveInput);
  return { kind, memberIds: recipients.memberIds, recipients };
}

// ---------------------------------------------------------------------------
// Per-action fan-out
// ---------------------------------------------------------------------------

function sampleOf(ids: string[], n = 25): string[] {
  return ids.slice(0, n);
}

/** Address counts per member from a recipient resolution, for the email/sms preview. */
function addressCounts(recipients: ResolvedRecipients | null): Map<string, { willSend: number; suppressed: number }> {
  const map = new Map<string, { willSend: number; suppressed: number }>();
  if (!recipients) return map;
  const bump = (memberId: string | null, key: 'willSend' | 'suppressed') => {
    if (!memberId) return;
    const cur = map.get(memberId) ?? { willSend: 0, suppressed: 0 };
    cur[key] += 1;
    map.set(memberId, cur);
  };
  for (const line of recipients.willSend) bump(line.memberId, 'willSend');
  for (const line of recipients.suppressed) bump(line.memberId, 'suppressed');
  return map;
}

/**
 * Email / SMS fan-out. Reuses the picker's recipient resolution (already done in
 * `resolveSelection`). DELIVERY is gated by AUTOMATION_DELIVERY_ENABLED and this build
 * ships no live send path, so this resolves + previews and NEVER sends:
 *   - gate off  ⇒ every member with a deliverable address is `preview`; a member whose
 *                 only address is hard-suppressed is `skipped: suppressed`; a member with
 *                 no deliverable address is `skipped: no_recipient`.
 *   - gate on   ⇒ still never sends (delivery off) — a deliverable member is
 *                 `skipped: <channel>_delivery_disabled`, keeping the "resolves but does
 *                 not send" contract explicit.
 */
function fanOutMessage(
  channel: 'email' | 'sms',
  members: string[],
  resolved: ResolvedSelection,
  enabled: boolean,
  env: BulkActionsEnv | undefined,
): MemberOutcome[] {
  // SMS numbers are resolved only at real (gated-off) send time; the picker resolves
  // EMAIL addresses. For SMS we preview at the member level without touching phone data.
  const counts = channel === 'email' ? addressCounts(resolved.recipients) : null;
  return members.map(memberId => {
    if (channel === 'email') {
      const c = counts!.get(memberId) ?? { willSend: 0, suppressed: 0 };
      if (c.willSend === 0) {
        return { memberId, status: 'skipped' as const, reason: c.suppressed > 0 ? 'suppressed' : 'no_recipient' };
      }
    }
    if (!enabled) return { memberId, status: 'preview' as const, reason: 'bulk_actions_disabled' };
    // Enabled, but message delivery stays gated — this build never puts a message on the wire.
    if (!deliveryEnabled(env)) {
      return { memberId, status: 'skipped' as const, reason: `${channel}_delivery_disabled` };
    }
    // Unreachable in this build (no live send path); kept explicit for the contract.
    return { memberId, status: 'skipped' as const, reason: 'send_not_implemented' };
  });
}

/** Map a per-member pipeline transition result / error to a typed outcome. */
function outcomeFromTransition(memberId: string, result: DispatchResult): MemberOutcome {
  if (result.status === 200 || result.status === 201) {
    // A cancel dated later is saved, but the member has not left yet.
    return (result.body as { scheduled?: boolean } | undefined)?.scheduled ? { memberId, status: 'done', reason: 'scheduled' } : { memberId, status: 'done' };
  }
  if (result.status === 503) return { memberId, status: 'skipped', reason: 'members_pipeline_disabled' };
  const body = result.body as { error?: { code?: string } } | undefined;
  return { memberId, status: 'skipped', reason: body?.error?.code ?? 'not_applied' };
}

/**
 * Hold / cancel fan-out. Reuses the members-pipeline transition per member — never a
 * reimplementation. While the top-level gate is OFF, no transition is called at all
 * (every member is `preview`). While ON, each member runs through `placeHold` /
 * `cancelMember`, which themselves stay behind MEMBERS_PIPELINE_WRITE_ENABLED, so a
 * member is `done` only when BOTH gates are on; otherwise `skipped` with the reason.
 */
async function fanOutPipeline(
  pool: SqlPool,
  actor: Actor,
  action: 'hold' | 'cancel',
  members: string[],
  params: Record<string, unknown>,
  enabled: boolean,
  env: BulkActionsEnv,
): Promise<MemberOutcome[]> {
  if (!enabled) {
    return members.map(memberId => ({ memberId, status: 'preview' as const, reason: 'bulk_actions_disabled' }));
  }
  const out: MemberOutcome[] = [];
  for (const memberId of members) {
    const body = { ...params, memberId };
    try {
      const result = action === 'hold'
        ? await placeHold(pool, actor, body, env)
        : await cancelMember(pool, actor, body, env);
      out.push(outcomeFromTransition(memberId, result));
    } catch (err) {
      // A validation error (bad reason, illegal transition, not found) skips just this
      // member with its reason; auth errors (401/403) belong to the whole request.
      if (err instanceof CrmError) {
        if (err.status === 401 || err.status === 403) throw err;
        out.push({ memberId, status: 'skipped', reason: err.code });
      } else {
        out.push({ memberId, status: 'failed', reason: 'error' });
      }
    }
  }
  return out;
}

/**
 * add_to_group fan-out. Reuses member-groups' `addGroupMembers`. While the gate is OFF,
 * nothing is written (every member is `preview`). While ON, the resolved set is added to
 * the target static group in one call (idempotent via the composite PK); each resolved
 * member is `done`.
 */
async function fanOutAddToGroup(
  pool: SqlPool,
  actor: Actor,
  members: string[],
  params: Record<string, unknown>,
  enabled: boolean,
  env: BulkActionsEnv,
): Promise<MemberOutcome[]> {
  const groupId = String(params.groupId ?? params.group_id ?? '').trim();
  if (!groupId) throw new CrmError(400, 'bad_group', 'add_to_group needs a target groupId.');
  if (!enabled) {
    // Confirm the target group is the actor's (so the preview is honest) without writing.
    await resolveGroup(pool, actor, groupId);
    return members.map(memberId => ({ memberId, status: 'preview' as const, reason: 'bulk_actions_disabled' }));
  }
  if (members.length === 0) return [];
  await addGroupMembers(pool, actor, env, groupId, { memberIds: members });
  return members.map(memberId => ({ memberId, status: 'done' as const }));
}

// ---------------------------------------------------------------------------
// The dispatcher
// ---------------------------------------------------------------------------

function rollUp(outcomes: MemberOutcome[]) {
  const counts = { done: 0, skipped: 0, failed: 0, preview: 0 };
  for (const o of outcomes) counts[o.status] += 1;
  return counts;
}

export type BulkActionResult = {
  status: number;
  body: {
    action: BulkActionName;
    selection: ResolvedSelection['kind'];
    enabled: boolean;
    /** True only when a real mutation/send happened — always false while gated off. */
    performed: boolean;
    counts: { resolved: number } & ReturnType<typeof rollUp>;
    sample: string[];
    outcomes: MemberOutcome[];
    sent: false;
    charged: false;
  };
};

/**
 * The bulk-action dispatcher. Resolves the selection to a scoped member set and fans out
 * into the per-action operation, honoring the top-level BULK_ACTIONS_ENABLED gate (and,
 * beneath it, each action's own existing gate). Staff-scoped. Sends nothing and charges
 * nothing; while gated off it mutates nothing either.
 */
export async function bulkAction(
  pool: SqlPool,
  env: BulkActionsEnv | undefined,
  input: BulkActionInput,
): Promise<BulkActionResult> {
  const actor = requireStaff(input.actor);
  const action = String(input.action ?? '').trim() as BulkActionName;
  if (!ACTIONS.includes(action)) {
    throw new CrmError(400, 'bad_action', `action must be one of ${ACTIONS.join(', ')}.`);
  }
  const params = (input.params && typeof input.params === 'object') ? input.params : {};
  if (findCardPayload(params as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Card numbers are not accepted. A bulk action never charges.');
  }
  const enabled = bulkActionsEnabled(env);

  const resolved = await resolveSelection(pool, actor, input.selection);
  const members = resolved.memberIds;

  let outcomes: MemberOutcome[];
  if (action === 'email' || action === 'sms') {
    outcomes = fanOutMessage(action, members, resolved, enabled, env);
  } else if (action === 'hold' || action === 'cancel') {
    outcomes = await fanOutPipeline(pool, actor, action, members, params, enabled, env ?? {});
  } else {
    outcomes = await fanOutAddToGroup(pool, actor, members, params, enabled, env ?? {});
  }

  const counts = rollUp(outcomes);
  // A real mutation/send only ever happens for a `done` outcome, which is impossible
  // while the gate is off — so `performed` is false in preview mode by construction.
  const performed = enabled && counts.done > 0;

  return {
    status: 200,
    body: {
      action,
      selection: resolved.kind,
      enabled,
      performed,
      counts: { resolved: members.length, ...counts },
      sample: sampleOf(members),
      outcomes,
      sent: false,
      charged: false,
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP dispatch — POST /v1/members/bulk-action
// ---------------------------------------------------------------------------

export function isBulkActionPath(method: string, parts: string[]): boolean {
  return parts[0] === 'v1' && parts[1] === 'members' && parts[2] === 'bulk-action' && parts.length === 3 && method === 'POST';
}

export async function handleBulkAction(ctx: {
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: SqlPool;
  env?: BulkActionsEnv;
}): Promise<DispatchResult> {
  const body = ctx.body || {};
  const selection: Selection = (body.selection && typeof body.selection === 'object')
    ? body.selection as Selection
    : { memberIds: body.memberIds, basketId: body.basketId, groupId: body.groupId, audienceQuery: body.audienceQuery };
  const result = await bulkAction(ctx.pool, ctx.env, {
    actor: ctx.actor,
    selection,
    action: String(body.action ?? ''),
    params: (body.params && typeof body.params === 'object') ? body.params as Record<string, unknown> : {},
  });
  return { status: result.status, body: result.body };
}
