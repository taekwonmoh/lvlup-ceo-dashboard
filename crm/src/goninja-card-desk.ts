/**
 * The owner's look at the Go Ninja card rule before turning it on, and the choice an owner makes when the
 * CRM cannot tell which LVLUP method a family wants used. It can be made before the rule is on, and before
 * a bill is due, and it can be changed. The rule itself is in goninja-card.ts.
 *
 *   GET  /v1/admin/billing/goninja-card                      which families, which account, and how much
 *   GET  /v1/admin/billing/goninja-card/choice?scheduleId=   the methods to choose from
 *   POST /v1/admin/billing/goninja-card/choice               { scheduleId, profileId }
 *
 * Nothing here charges. A login that may not see an LVLUP school is not shown a family's methods there.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { LOCATION_IDS } from './automations.ts';
import { addDays, merchantAccountKey } from './billing.ts';
import { loadBillingConfig, loadSchoolBilling, planBillingRun, type PlanLine } from './billing-plan.ts';
import { nextRun } from './billing-next-run.ts';
import { chicagoToday } from './dates.ts';
import { CrmError } from './errors.ts';
import { accountName, isGoNinjaAccount, loadCardRule, loadProfiles, lvlupChoices, LVLUP_ACCOUNTS, pickFamilyMethod, savedAtLabel } from './goninja-card.ts';
import { savedMethodLabel } from './pos-method.ts';
import { assertUuid, withTx, type SqlPool } from './query.ts';
import type { SubmitChargeEnv } from './authorize.ts';

export const CARD_RULE_DAYS = 40;

const NINJA = LOCATION_IDS.filter(id => id.startsWith('goninja'));

export type CardRuleFamily = {
  familyId: string; memberId: string | null; memberNames: string; locationId: string;
  /** The LVLUP account, or null while staff have to choose. */
  account: string | null; accountName: string | null; methodLabel: string | null;
  dueCents: number; count: number; firstOn: string | null;
  /** How many methods an owner could choose from, and the bill to say it with. */
  choices: number; scheduleId: string;
};

/** What the rule does to the bills of the next 40 days, whether it is on or not. */
export async function cardRulePreview(pool: SqlPool, env: SubmitChargeEnv, now: Date) {
  const today = chicagoToday(now), run = nextRun(now).on;
  const through = addDays(today, CARD_RULE_DAYS);
  const saved = await loadBillingConfig(pool);
  const { lines, schools } = await planBillingRun(pool, { on: through, since: run, eachDay: true, locationIds: NINJA, env, promise: true, config: { ...saved, goninjaUsesLvlupCard: true } });
  const profiles = await loadProfiles(pool, [...new Set(lines.flatMap(line => line.familyId || []))]);
  const families = new Map<string, CardRuleFamily>();
  for (const line of lines) {
    const borrowed = !!line.method && line.method.merchantLocationId !== line.merchantLocationId;
    // Over the limit of one day is still due. The next runs take it.
    const due = line.action === 'charge' || line.reason === 'over_day_cap';
    const choose = line.reason === 'choose_lvlup_card';
    if (!line.familyId || !(choose || (borrowed && due))) continue;
    const account = borrowed ? line.method!.merchantLocationId : null;
    const key = `${line.familyId}:${line.locationId}:${account}`;
    const row = families.get(key) || {
      familyId: line.familyId, memberId: line.memberId, memberNames: '', locationId: line.locationId,
      account, accountName: account && accountName(account), methodLabel: line.method?.label ?? null, dueCents: 0, count: 0, firstOn: null,
      choices: lvlupChoices(profiles.get(line.familyId) || [], run).length, scheduleId: line.scheduleId,
    };
    row.memberNames = [...new Set([...row.memberNames.split(', '), ...line.memberNames.split(', ')])].filter(Boolean).join(', ');
    row.dueCents += line.totalCents;
    row.count += 1;
    row.firstOn = [row.firstOn, dayOf(line, run)].filter((day): day is string => !!day).sort()[0] ?? null;
    families.set(key, row);
  }
  const rows = [...families.values()].sort((a, b) => a.memberNames.localeCompare(b.memberNames));
  const moving = rows.filter(row => row.account);
  const accounts = await loadSchoolBilling(pool, today);
  return {
    on: saved.goninjaUsesLvlupCard,
    from: today, through,
    families: rows,
    chooseCount: rows.length - moving.length,
    familyCount: new Set(moving.map(row => row.familyId)).size,
    totalCents: moving.reduce((sum, row) => sum + row.dueCents, 0),
    /** Each LVLUP account the money would land in. Its limit and pause count too. */
    accounts: LVLUP_ACCOUNTS.flatMap(account => {
      const mine = moving.filter(row => row.account === account);
      return mine.length ? [{
        account, name: accountName(account), familyCount: new Set(mine.map(row => row.familyId)).size, totalCents: mine.reduce((sum, row) => sum + row.dueCents, 0),
        dayCapCents: accounts.get(account)?.dayCapCents ?? null, paused: accounts.get(account)?.gate.paused === true,
      }] : [];
    }),
    /** The Go Ninja school decides if a bill is charged at all, so its limit counts first. */
    schools: NINJA.map(locationId => ({ locationId, dayCapCents: schools.get(merchantAccountKey(locationId))?.dayCapCents ?? null, billingOn: schools.get(merchantAccountKey(locationId))?.gate.liveEnabled === true })),
  };
}

/** The morning that charges it. */
const dayOf = (line: PlanLine, run: string) => [run, line.kind === 'retry' ? line.retryOn || line.dueOn : line.billOn].sort()[1];

/** Before the rule is turned on, the owner has to have seen today's list. */
export async function checkCardRuleChange(pool: SqlPool, env: SubmitChargeEnv, body: Record<string, unknown>, change: { was: boolean; wanted: boolean | null }, now: Date): Promise<void> {
  if (change.wanted !== true || change.was) return;
  if (body.confirm !== true || !Number.isInteger(body.expectedFamilies) || !Number.isInteger(body.expectedCents)) {
    throw new CrmError(400, 'confirm_required', 'Look at which families this touches first. Nothing was changed.');
  }
  const { familyCount, totalCents } = await cardRulePreview(pool, env, now);
  if (familyCount !== body.expectedFamilies || totalCents !== body.expectedCents) {
    throw new CrmError(409, 'preview_changed', 'The list changed since you looked. Check it again. Nothing was changed.', { familyCount, totalCents });
  }
}

async function choices(pool: SqlPool, actor: Actor, rawId: unknown, on: string) {
  const row = (await pool.query(
    `select s.location_id, ms.family_id::text as family_id from imported_billing_schedules s join memberships ms on ms.id = s.membership_id where s.id = $1`, [assertUuid(String(rawId || ''))],
  )).rows[0];
  if (!row || !row.family_id || !canSeeLocation(actor, String(row.location_id))) throw new CrmError(404, 'not_found', 'That bill was not found.');
  const familyId = String(row.family_id), locationId = String(row.location_id);
  const account = merchantAccountKey(locationId);
  if (!isGoNinjaAccount(account)) throw new CrmError(409, 'not_used', 'Only a Go Ninja bill can use a payment method saved at LVLUP. Nothing was changed.');
  const rule = await loadCardRule(pool, [familyId], true);
  // Two payers: every saved method is one parent's own, and the rule never takes one.
  if (rule.own.has(familyId)) throw new CrmError(409, 'own_cards', 'This family has two payers, and each payment method belongs to one of them. The parent who pays this bill can save one for Go Ninja. Nothing was changed.');
  const profiles = (await loadProfiles(pool, [familyId])).get(familyId) || [];
  const usable = lvlupChoices(profiles, on);
  // Which LVLUP schools a family pays at is theirs to know only for a login that sees those schools.
  if (usable.some(profile => !canSeeLocation(actor, profile.locationId))) {
    throw new CrmError(403, 'ask_lvlup', 'This family has payment methods at an LVLUP school you cannot see. Ask an owner to choose.');
  }
  const now = pickFamilyMethod(profiles, { familyId, account, on, autopay: null, rule });
  return {
    familyId, locationId, chosenId: now.borrowed ? now.profile!.id : null,
    methods: usable.map(profile => ({ id: profile.id, label: savedAtLabel(savedMethodLabel(profile.brand, profile.last4, profile.methodType === 'bank' ? 'bank' : 'card'), profile.locationId) })),
  };
}

export async function cardChoices(pool: SqlPool, actor: Actor, scheduleId: unknown, now: Date) {
  const { chosenId, methods } = await choices(pool, actor, scheduleId, chicagoToday(now));
  return { chosenId, methods };
}

/** A person says which one: that school, and that very method while the family has no default there. A bill that was declined on another account may use it from now on. */
export async function chooseCard(pool: SqlPool, actor: Actor, body: Record<string, unknown>, now: Date) {
  const { familyId, locationId, methods } = await choices(pool, actor, body.scheduleId, chicagoToday(now));
  const method = methods.find(row => row.id === String(body.profileId || ''));
  if (!method) throw new CrmError(404, 'method_not_found', 'That payment method cannot be used for this family. Nothing was changed.');
  await withTx(pool, async client => {
    await client.query(
      `insert into goninja_card_choices (family_id, location_id, profile_id, chosen_by, chosen_at) values ($1, $2, $3, $4, $5)
       on conflict (family_id, location_id) do update set profile_id = excluded.profile_id, chosen_by = excluded.chosen_by, chosen_at = excluded.chosen_at`,
      [familyId, locationId, method.id, actor.email, now.toISOString()],
    );
    await client.query(
      `insert into audit_log (actor_email, action, entity_type, entity_id, location_id, detail) values ($1, 'goninja_card_chosen', 'payment_profile', $2, $3, $4::jsonb)`,
      [actor.email, method.id, locationId, JSON.stringify({ familyId, method: method.label })],
    );
  });
  return { chosen: true, method, charged: false };
}
