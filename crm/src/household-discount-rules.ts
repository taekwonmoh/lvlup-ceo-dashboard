/**
 * Go Ninja household sibling-discount RULES config (the staff "Household discounts"
 * control). Reads the published rules; writes them when HOUSEHOLD_DISCOUNTS_ENABLED
 * is on. This is CONFIG — a rule sets a percent/amount off that the enrollment quote
 * applies elsewhere. Nothing here charges, credits, or sends.
 *
 *   - GET  /v1/households/discount-rules  → { rules, enabled, persisted } (reads, no gate)
 *   - PUT  /v1/households/discount-rules  → upsert rules; GATED: while off returns
 *          { disabled: true, persisted: false } and writes nothing.
 *
 * Staff/admin only. The row shape mirrors crm/lib/household-discounts.js exactly.
 */
import { CrmError } from './errors.ts';
import type { Sql } from './query.ts';
import { rethrowDb } from './query.ts';
import { assertFinance, assertStaff, type Actor } from './auth.ts';
import { isLocationId } from './automations.ts';
import { findCardPayload } from './card-guard.ts';
import { assertSettingsAccess, canEditSettings } from './staff-access.ts';

export type HouseholdDiscountsEnv = { HOUSEHOLD_DISCOUNTS_ENABLED?: string };

export function householdDiscountsEnabled(env: HouseholdDiscountsEnv | undefined): boolean {
  return env?.HOUSEHOLD_DISCOUNTS_ENABLED === '1';
}

const LOCATIONS = ['goninjaW', 'goninjaV', 'all'];
const PROGRAMS = ['ninja_8wk', 'summer_camp', 'afterschool', 'pno', 'all'];

export type DiscountSpec = { kind: 'percent' | 'amount'; percentOff: number | null; amountOffCents: number | null };
export type DiscountRule = {
  id: string;
  locationId: string;
  program: string;
  active: boolean;
  mode: 'stackable' | 'best';
  secondChild: DiscountSpec;
  thirdPlus: DiscountSpec;
  multiWeek: { minWeeks: number; discount: DiscountSpec } | null;
};

function asNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function cleanSpec(spec: unknown, label: string): DiscountSpec {
  const s = (spec && typeof spec === 'object' ? spec : {}) as Record<string, unknown>;
  if (s.kind !== 'percent' && s.kind !== 'amount') throw new CrmError(400, 'bad_discount', `${label} must be a percent or an amount.`);
  if (s.kind === 'percent') {
    const pct = asNumber(s.percentOff);
    if (pct == null || pct < 0 || pct > 100) throw new CrmError(400, 'bad_discount', `${label} percent must be from 0 to 100.`);
    return { kind: 'percent', percentOff: pct, amountOffCents: null };
  }
  const amount = asNumber(s.amountOffCents);
  if (amount == null || !Number.isInteger(amount) || amount < 0) throw new CrmError(400, 'bad_discount', `${label} amount must be a non-negative integer in cents.`);
  return { kind: 'amount', percentOff: null, amountOffCents: amount };
}

export function cleanRule(input: unknown): DiscountRule {
  const r = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const id = String(r.id || '').trim();
  if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new CrmError(400, 'bad_rule', 'Rule id must be a short id.');
  if (LOCATIONS.indexOf(String(r.locationId)) < 0) throw new CrmError(400, 'bad_rule', 'Unknown discount location.');
  if (PROGRAMS.indexOf(String(r.program)) < 0) throw new CrmError(400, 'bad_rule', 'Unknown discount program.');
  if (r.mode !== 'stackable' && r.mode !== 'best') throw new CrmError(400, 'bad_rule', 'Discount mode must be stackable or best.');
  let multi: DiscountRule['multiWeek'] = null;
  if (r.multiWeek) {
    const mw = r.multiWeek as Record<string, unknown>;
    const minWeeks = asNumber(mw.minWeeks);
    if (minWeeks == null || !Number.isInteger(minWeeks) || minWeeks < 2 || minWeeks > 16) {
      throw new CrmError(400, 'bad_rule', 'Multi-week minimum must be from 2 to 16.');
    }
    multi = { minWeeks, discount: cleanSpec(mw.discount, 'Multi-week discount') };
  }
  return {
    id,
    locationId: String(r.locationId),
    program: String(r.program),
    active: r.active !== false,
    mode: r.mode as 'stackable' | 'best',
    secondChild: cleanSpec(r.secondChild, '2nd child discount'),
    thirdPlus: cleanSpec(r.thirdPlus, '3rd+ child discount'),
    multiWeek: multi,
  };
}

function ruleFromRow(row: Record<string, any>): DiscountRule {
  return cleanRule({
    id: row.id,
    locationId: row.location_id,
    program: row.program,
    active: row.active,
    mode: row.mode,
    secondChild: { kind: row.second_kind, percentOff: row.second_percent, amountOffCents: row.second_amount_cents },
    thirdPlus: { kind: row.third_kind, percentOff: row.third_percent, amountOffCents: row.third_amount_cents },
    multiWeek: row.multi_week_min == null ? null : {
      minWeeks: row.multi_week_min,
      discount: { kind: row.multi_week_kind, percentOff: row.multi_week_percent, amountOffCents: row.multi_week_amount_cents },
    },
  });
}

export function isHouseholdDiscountsPath(method: string, parts: string[]): boolean {
  if (parts[0] !== 'v1' || parts[1] !== 'households' || parts[2] !== 'discount-rules' || parts.length !== 3) return false;
  return method === 'GET' || method === 'PUT';
}

async function readRules(pool: Sql): Promise<DiscountRule[]> {
  let rows: Record<string, any>[] = [];
  try {
    rows = (await pool.query(
      `select id, location_id, program, active, mode,
              second_kind, second_percent, second_amount_cents,
              third_kind, third_percent, third_amount_cents,
              multi_week_min, multi_week_kind, multi_week_percent, multi_week_amount_cents
         from household_discount_rules
        order by location_id, program`,
    )).rows;
  } catch (err) {
    rethrowDb(err);
  }
  return rows.map(ruleFromRow);
}

export async function handleHouseholdDiscounts(input: {
  method: string;
  parts: string[];
  actor: Actor | null;
  body: Record<string, unknown>;
  pool: Sql;
  env: HouseholdDiscountsEnv;
}): Promise<{ status: number; body: unknown }> {
  if (!input.actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(input.actor);
  const enabled = householdDiscountsEnabled(input.env);

  if (input.method === 'GET') {
    const rules = await readRules(input.pool);
    return { status: 200, body: { rules, enabled, persisted: rules.length > 0, charged: false as const } };
  }

  // PUT — replace the rule set. Who may do it is checked first, the same as every other setting.
  if (!canEditSettings(input.actor)) throw new CrmError(403, 'forbidden', 'Settings access required.');
  assertFinance(input.actor);
  if (findCardPayload(input.body as unknown)) {
    throw new CrmError(400, 'card_not_allowed', 'Discount rules store no payment data.');
  }
  const raw = Array.isArray(input.body.rules) ? input.body.rules : null;
  if (!raw || !raw.length) throw new CrmError(400, 'no_rules', 'Send the discount rules to save.');
  if (raw.length > 100) throw new CrmError(400, 'too_many', 'Too many discount rules.');
  // Validate every rule BEFORE the gate, so a bad request 400s whether or not writes are on.
  const rules = raw.map(cleanRule);
  // Reject duplicate ids within the payload.
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new CrmError(400, 'duplicate_rule', `Duplicate rule id ${rule.id}.`);
    seen.add(rule.id);
  }

  if (!enabled) {
    // Gated off: validate + echo, persist nothing.
    return { status: 200, body: { rules, enabled: false as const, persisted: false as const, disabled: true as const, charged: false as const } };
  }

  // A rule for every school needs an owner.
  for (const rule of rules) assertSettingsAccess(input.actor, isLocationId(rule.locationId) ? rule.locationId : null, { money: true });

  try {
    for (const rule of rules) {
      await input.pool.query(
        `insert into household_discount_rules
           (id, location_id, program, active, mode,
            second_kind, second_percent, second_amount_cents,
            third_kind, third_percent, third_amount_cents,
            multi_week_min, multi_week_kind, multi_week_percent, multi_week_amount_cents, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now())
         on conflict (id) do update set
           location_id = excluded.location_id, program = excluded.program, active = excluded.active,
           mode = excluded.mode, second_kind = excluded.second_kind, second_percent = excluded.second_percent,
           second_amount_cents = excluded.second_amount_cents, third_kind = excluded.third_kind,
           third_percent = excluded.third_percent, third_amount_cents = excluded.third_amount_cents,
           multi_week_min = excluded.multi_week_min, multi_week_kind = excluded.multi_week_kind,
           multi_week_percent = excluded.multi_week_percent, multi_week_amount_cents = excluded.multi_week_amount_cents,
           updated_at = now()
         where household_discount_rules.location_id = excluded.location_id`,
        [
          rule.id, rule.locationId, rule.program, rule.active, rule.mode,
          rule.secondChild.kind, rule.secondChild.percentOff, rule.secondChild.amountOffCents,
          rule.thirdPlus.kind, rule.thirdPlus.percentOff, rule.thirdPlus.amountOffCents,
          rule.multiWeek ? rule.multiWeek.minWeeks : null,
          rule.multiWeek ? rule.multiWeek.discount.kind : null,
          rule.multiWeek ? rule.multiWeek.discount.percentOff : null,
          rule.multiWeek ? rule.multiWeek.discount.amountOffCents : null,
        ],
      );
    }
  } catch (err) {
    rethrowDb(err);
  }
  const saved = await readRules(input.pool);
  return { status: 200, body: { rules: saved, enabled: true as const, persisted: true as const, charged: false as const } };
}
