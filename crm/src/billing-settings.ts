/**
 * The daily billing switches: on or off, each school's start date and daily limit, retry
 * days, and how late a bill may be.
 *
 *   GET   /v1/admin/billing/config
 *   GET   /v1/admin/billing/first-run?location=&startOn=&dayCapCents=   one school, or none for the main switch
 *   PATCH /v1/admin/billing/config
 *
 * Turning billing on, or moving the start date of a school that is on, needs the number of
 * charges and the total of that first run, worked out again here. If they changed since the
 * owner looked, nothing is saved.
 *
 * A school's tuition switch (on) only starts and stops the morning run. Its pause (paused) is
 * the emergency stop: while it is set the register and one-off charges are refused too.
 */
import { canSeeLocation, type Actor } from './auth.ts';
import { isLocationId, LOCATION_IDS } from './automations.ts';
import { addDays } from './billing.ts';
import { firstRun, wouldCharge, type FirstRun, type SchoolToStart } from './billing-first-run.ts';
import { liveGatesOpen, nextRun } from './billing-next-run.ts';
import { loadBillingConfig, loadSchoolBilling, merchantAccountId, type RecurringConfig, type SchoolBilling } from './billing-plan.ts';
import { lineView } from './billing-words.ts';
import type { RecurringBillingEnv } from './daily-recurring-billing.ts';
import { chicagoToday } from './dates.ts';
import { checkCardRuleChange } from './goninja-card-desk.ts';
import { CrmError } from './errors.ts';
import { dueMembershipChanges } from './membership-finish.ts';
import { withTx, type SqlPool } from './query.ts';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const seesAll = (actor: Actor) => LOCATION_IDS.every(id => canSeeLocation(actor, id));

export async function schoolStatus(db: SqlPool, on: string, locationIds: string[]) {
  const schools = await loadSchoolBilling(db, on);
  return locationIds.map(locationId => {
    const school = schools.get(merchantAccountId(locationId, null));
    return {
      locationId, on: school?.gate.liveEnabled === true, paused: school?.gate.paused === true,
      startOn: school?.startOn ?? null, dayCapCents: school?.dayCapCents ?? null,
    };
  });
}

export async function billingConfigView(pool: SqlPool, env: RecurringBillingEnv, actor: Actor, now: Date) {
  const config = await loadBillingConfig(pool);
  return {
    config,
    /** Whether the next morning run charges anybody at all. */
    chargingOn: liveGatesOpen(env, config),
    nextRun: nextRun(now),
    schools: await schoolStatus(pool, chicagoToday(now), LOCATION_IDS.filter(id => canSeeLocation(actor, id))),
    canAct: actor.role === 'admin',
    canChangeAll: actor.role === 'admin' && seesAll(actor),
  };
}

/** Only the people in the total. A school that cannot start is listed with its reason in `schools`. */
function firstRunView(first: FirstRun) {
  return { ...first, lines: first.lines.filter(wouldCharge).map(lineView) };
}

function readStart(value: unknown, today: string): string {
  const startOn = String(value ?? '');
  if (!DAY.test(startOn) || startOn < today || startOn > addDays(today, 400)) throw new CrmError(400, 'bad_date', 'The start date must be today or later.');
  return startOn;
}

function readCap(value: unknown): number | null {
  if (value === null || value === '') return null;
  const cap = Number(value);
  if (!Number.isInteger(cap) || cap <= 0 || cap > 100_000_000) throw new CrmError(400, 'bad_config', 'The daily limit must be more than $0.');
  return cap;
}

/** The schools the main switch would start, as they are saved now. */
function schoolsOn(saved: Map<string, SchoolBilling>): SchoolToStart[] {
  return LOCATION_IDS.flatMap(locationId => {
    const school = saved.get(merchantAccountId(locationId, null));
    return school?.gate.liveEnabled && school.startOn ? [{ locationId, startOn: school.startOn, dayCapCents: school.dayCapCents }] : [];
  });
}

/** What the owner looks at before turning a school, or everything, on. */
export async function firstRunPreview(pool: SqlPool, env: RecurringBillingEnv, actor: Actor, search: URLSearchParams, now: Date) {
  const today = chicagoToday(now);
  const config = await loadBillingConfig(pool);
  const saved = await loadSchoolBilling(pool, today);
  const locationId = search.get('location');
  if (!locationId) {
    if (!seesAll(actor)) throw new CrmError(403, 'forbidden', 'Only an owner of every school can change this.');
    return firstRunView(await firstRun(pool, { schools: schoolsOn(saved), nextOn: nextRun(now).on, config, env }));
  }
  if (!isLocationId(locationId) || !canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
  const school = saved.get(merchantAccountId(locationId, null));
  if (!school) throw new CrmError(409, 'no_card_account', 'This school has no card account set up yet.');
  const asked = search.get('startOn') || school.startOn;
  if (!asked) throw new CrmError(400, 'start_date_required', 'Set a start date before turning billing on for this school.');
  const startOn = asked === school.startOn ? asked : readStart(asked, today);
  const dayCapCents = search.has('dayCapCents') ? readCap(search.get('dayCapCents')) : school.dayCapCents;
  return firstRunView(await firstRun(pool, { schools: [{ locationId, startOn, dayCapCents }], nextOn: nextRun(now).on, config, env }));
}

function onlyFields(row: Record<string, unknown>, known: string[]): void {
  const extra = Object.keys(row).filter(key => !known.includes(key));
  if (extra.length) throw new CrmError(400, 'bad_config', `Unknown setting: ${extra.join(', ').slice(0, 100)}. Nothing was saved.`);
}

const MAIN = ['enabled', 'dryRun', 'declineNotices', 'maxDaysLate', 'retryDays', 'finishMemberships', 'goninjaUsesLvlupCard'];

export async function patchBillingConfig(pool: SqlPool, env: RecurringBillingEnv, actor: Actor, body: Record<string, unknown>, now: Date) {
  const today = chicagoToday(now);
  onlyFields(body, [...MAIN, 'schools', 'confirm', 'expectedCount', 'expectedCents', 'expectedChanges', 'expectedFamilies']);
  const changesMain = MAIN.some(key => body[key] != null);
  if (changesMain && !seesAll(actor)) throw new CrmError(403, 'forbidden', 'Only an owner of every school can change this.');
  const config = await loadBillingConfig(pool);
  const saved = await loadSchoolBilling(pool, today);
  const flag = (key: string): boolean | null => {
    if (body[key] == null) return null;
    if (typeof body[key] !== 'boolean') throw new CrmError(400, 'bad_config', `${key} must be true or false.`);
    return body[key] as boolean;
  };
  const asked = {
    enabled: flag('enabled'),
    dryRun: flag('dryRun'),
    declineNotices: flag('declineNotices'),
    finishMemberships: flag('finishMemberships'),
    goninjaUsesLvlupCard: flag('goninjaUsesLvlupCard'),
    maxDaysLate: body.maxDaysLate == null ? null : Number(body.maxDaysLate),
    retryDays: body.retryDays == null ? null : Array.isArray(body.retryDays) ? body.retryDays.map(Number) : [],
  };
  const { maxDaysLate, retryDays } = asked;
  if (maxDaysLate !== null && (!Number.isInteger(maxDaysLate) || maxDaysLate < 0 || maxDaysLate > 60)) throw new CrmError(400, 'bad_config', 'Days late must be 0 to 60.');
  if (retryDays && (!retryDays.length || retryDays.length > 4 || retryDays.some((day, i) => !Number.isInteger(day) || day < 1 || day > 60 || (i > 0 && day <= retryDays[i - 1])))) {
    throw new CrmError(400, 'bad_config', 'Retry days must be 1 to 4 whole numbers, smallest first.');
  }
  const next: RecurringConfig = {
    enabled: asked.enabled ?? config.enabled, dryRun: asked.dryRun ?? config.dryRun, declineNotices: asked.declineNotices ?? config.declineNotices,
    finishMemberships: asked.finishMemberships ?? config.finishMemberships, goninjaUsesLvlupCard: asked.goninjaUsesLvlupCard ?? config.goninjaUsesLvlupCard,
    maxDaysLate: maxDaysLate ?? config.maxDaysLate, retryDays: retryDays ?? config.retryDays,
  };

  // A family is always told when a tuition payment is declined, so billing never runs without the notices.
  if (next.enabled && !next.dryRun) {
    if (asked.declineNotices === false) throw new CrmError(409, 'notices_stay_on', 'Families are always told when a payment is declined, so this stays on while billing is on. Nothing was changed.');
    if (!config.declineNotices) next.declineNotices = asked.declineNotices = true;
  }

  const starting: SchoolToStart[] = [];
  const schools = (Array.isArray(body.schools) ? body.schools : []).map(raw => {
    const row = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    onlyFields(row, ['locationId', 'on', 'paused', 'startOn', 'dayCapCents']);
    const locationId = String(row.locationId);
    if (!isLocationId(locationId)) throw new CrmError(400, 'bad_location', 'Unknown school.');
    if (!canSeeLocation(actor, locationId)) throw new CrmError(404, 'not_found', 'Not found.');
    const merchant = merchantAccountId(locationId, null);
    const was = saved.get(merchant);
    if (!was) throw new CrmError(409, 'no_card_account', 'This school has no card account set up yet.');
    // A form sends the date it was shown. That one may be in the past by now.
    const startOn = row.startOn === undefined || row.startOn === was.startOn ? undefined : row.startOn === null ? null : readStart(row.startOn, today);
    const cap = row.dayCapCents === undefined ? undefined : readCap(row.dayCapCents);
    if (row.on !== undefined && typeof row.on !== 'boolean') throw new CrmError(400, 'bad_config', 'on must be true or false.');
    if (row.paused !== undefined && typeof row.paused !== 'boolean') throw new CrmError(400, 'bad_config', 'paused must be true or false.');
    const paused = row.paused === was.gate.paused ? undefined : row.paused as boolean | undefined;
    if (paused !== undefined) was.gate.paused = paused;
    const on = row.on === was.gate.liveEnabled ? undefined : row.on as boolean | undefined;
    const startsOn = startOn === undefined ? was.startOn : startOn;
    if (row.on === true && !startsOn) throw new CrmError(400, 'start_date_required', 'Set a start date before turning billing on for this school.');
    if (startOn === null && (row.on ?? was.gate.liveEnabled)) throw new CrmError(409, 'turn_off_first', 'Turn this school off before you clear its start date. Nothing was changed.');
    if (startsOn && (on === true || (startOn && (row.on ?? was.gate.liveEnabled)))) starting.push({ locationId, startOn: startsOn, dayCapCents: cap === undefined ? was.dayCapCents : cap });
    if (startsOn || on !== undefined) was.startOn = startsOn;
    if (on !== undefined) was.gate.liveEnabled = on;
    if (cap !== undefined) was.dayCapCents = cap;
    return { locationId, merchant, startOn, cap, on, paused };
  });

  if (next.finishMemberships && !config.finishMemberships) {
    if (body.confirm !== true || !Number.isInteger(body.expectedChanges)) {
      throw new CrmError(400, 'confirm_required', 'Look at who would be changed first. Nothing was changed.');
    }
    const count = (await dueMembershipChanges(pool, today)).length;
    if (count !== body.expectedChanges) throw new CrmError(409, 'preview_changed', 'The list changed since you looked. Check it again. Nothing was changed.', { count });
  }
  await checkCardRuleChange(pool, env, body, { was: config.goninjaUsesLvlupCard, wanted: asked.goninjaUsesLvlupCard }, now);
  const startsCharging = next.enabled && !next.dryRun && (!config.enabled || config.dryRun);
  // Otherwise a student whose hold is over is charged while every screen still says on hold.
  if (!next.finishMemberships && (startsCharging || (starting.length && next.enabled && !next.dryRun))) {
    throw new CrmError(409, 'finish_first', 'Turn on "End holds and cancellations on their day" first, so nobody is charged while the CRM still shows them on hold. Nothing was changed.');
  }
  if (startsCharging || starting.length) {
    const expected = [body.expectedCount, body.expectedCents];
    if (body.confirm !== true || !expected.every(Number.isInteger)) {
      throw new CrmError(400, 'confirm_required', 'Look at what the first run would charge, and type its total. Nothing was changed.');
    }
    const first = await firstRun(pool, { schools: startsCharging ? schoolsOn(saved) : starting, nextOn: nextRun(now).on, config: next, env });
    const stuck = first.schools.find(school => school.problem && (school.problem === 'no_own_login' || starting.some(row => row.locationId === school.locationId)));
    if (stuck) throw new CrmError(409, stuck.problem!, `${stuck.problemText} Nothing was changed.`);
    if (first.chargeCount !== expected[0] || first.totalCents !== expected[1]) {
      throw new CrmError(409, 'preview_changed', 'The first run changed since you looked. Check it again. Nothing was changed.', { count: first.chargeCount, totalCents: first.totalCents });
    }
  }

  await withTx(pool, async client => {
    if (changesMain || asked.declineNotices) {
      await client.query(`insert into recurring_billing_config (id) values (1) on conflict (id) do nothing`);
      // Only what was asked. Saving retry days from an old page must not turn billing back on.
      await client.query(
        `update recurring_billing_config set enabled = coalesce($1, enabled), dry_run = coalesce($2, dry_run), max_days_late = coalesce($3, max_days_late),
            retry_days = coalesce($4, retry_days), decline_notices = coalesce($5, decline_notices), finish_memberships = coalesce($6, finish_memberships),
            goninja_uses_lvlup_card = coalesce($7, goninja_uses_lvlup_card), updated_at = now() where id = 1`,
        [asked.enabled, asked.dryRun, maxDaysLate, retryDays && retryDays.join(','), asked.declineNotices, asked.finishMemberships, asked.goninjaUsesLvlupCard],
      );
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, detail) values ($1, 'billing_settings_changed', 'recurring_billing_config', $2::jsonb)`,
        [actor.email, JSON.stringify({ before: config, after: next })],
      );
    }
    for (const school of schools) {
      if (school.startOn !== undefined) await client.query(`update merchant_accounts set billing_start_on = $2::date where location_id = $1`, [school.merchant, school.startOn]);
      if (school.cap !== undefined) await client.query(`update merchant_accounts set billing_day_cap_cents = $2 where location_id = $1`, [school.merchant, school.cap]);
      if (school.on !== undefined) await client.query(`update merchant_accounts set tuition_billing_on = $2 where location_id = $1`, [school.merchant, school.on]);
      if (school.paused !== undefined) await client.query(`update merchant_accounts set billing_paused = $2 where location_id = $1`, [school.merchant, school.paused]);
      await client.query(
        `insert into audit_log (actor_email, action, entity_type, location_id, detail) values ($1, 'billing_school_changed', 'merchant_account', $2, $3::jsonb)`,
        [actor.email, school.locationId, JSON.stringify({ account: school.merchant, startOn: school.startOn, dayCapCents: school.cap, on: school.on, paused: school.paused })],
      );
    }
  });
  return billingConfigView(pool, env, actor, now);
}
