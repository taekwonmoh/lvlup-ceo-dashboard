/**
 * Ordinary families, one of each kind the daily run meets, and everything the plan and the run
 * answer for them. test/fixtures/no-split-plans.json is this list as the code of
 * release 6 (add507d6, and 18a14728 the same) answers it, before split payments were merged. Nobody here has a split, so nothing in it may ever change because of one.
 */
import { planBillingRun, type PlanLine } from '../src/billing-plan.ts';
import type { World } from './billing-world.ts';

export async function ordinaryFamilies(w: World, also?: () => Promise<void>): Promise<unknown> {
  await w.reset();
  await w.pool.query(`update merchant_accounts set pass_through = true`);
  const names = new Map<string, string>();
  const kid = async (name: string, input: Parameters<World['kid']>[0] = {}) => {
    const made = await w.kid({ name, ...input });
    for (const [what, id] of Object.entries({ family: made.family, member: made.member, membership: made.membership, schedule: made.schedule, card: made.profile, customer: '91' + made.profile.slice(2) })) if (!names.has(id)) names.set(id, `${what} of ${name}`);
    return made;
  };
  const card = await kid('Card');
  await kid('Bank', { bank: true, cents: 15501 });
  await kid('Cash', { cash: true });
  await kid('NoCard', { card: false });
  const first = await kid('First');
  await kid('Second', { family: first.family, card: false, cents: 8000 });
  await kid('Third', { family: first.family, cents: 9000, cash: true });
  const held = await kid('Held');
  await w.pool.query(`insert into holds (membership_id, start_on, end_on, status, reason) values ($1, '2026-12-28', '2027-01-20', 'active', (enum_range(null::hold_reason))[1])`, [held.membership]);
  const declines = await kid('Declines');
  const drops = await kid('Drops');
  const stops = await kid('Stops', { dueOn: '2027-01-02' });
  const credit = await kid('Credit', { cents: 20900 });
  await w.pool.query(
    `insert into tuition_credits (location_id, family_id, member_id, amount_cents, remaining_cents, reason) values ('waunakee', $1, $2, 5000, 5000, 'manual_staff')`, [credit.family, credit.member]);
  const taken = await kid('Taken');
  await w.gymdeskPaid(taken, '2026-12-31');
  const odd = await kid('Odd');
  await w.gymdeskPaid(odd, '2026-12-31', 3300);
  const desk = await kid('Desk');
  await w.deskPaid(desk.family, '2027-01-01', 10000);
  const part = await kid('Part');
  await w.deskPaid(part.family, '2027-01-01', 4000);
  const rise = await kid('Rise', { cents: 14900 });
  await w.pool.query(`update imported_billing_schedules set rate_2027_cents = 16900, rate_effective_on = '2027-01-01' where id = $1`, [rise.schedule]);
  await kid('Late', { dueOn: '2026-12-01' });
  const moved = await kid('Moved');
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, new_due_on, new_amount_cents) values ($1, '2027-01-01', 10000, '2027-01-03', 7500)`, [moved.membership]);
  const skipped = await kid('Skipped');
  await w.pool.query(`insert into scheduled_payment_overrides (membership_id, due_on, original_amount_cents, skip) values ($1, '2027-01-01', 10000, true)`, [skipped.membership]);
  await kid('Weeks', { cadence: 'every_4_weeks', dueOn: '2027-01-03' });
  await kid('Gone', { status: 'cancelled' });
  await kid('East', { location: 'eastmad' });
  await kid('Verona', { location: 'verona' });
  await also?.();
  w.answers.set(declines.profile, ['decline', 'decline', 'decline']);
  w.answers.set(drops.profile, ['drop']);
  w.answers.set(stops.profile, ['decline']);

  const mine = new Set(names.keys());
  const out: Record<string, unknown> = {};
  const clean = async (value: unknown) => {
    for (const row of await w.rows(`select id::text as id, schedule_id::text as schedule_id, bill_date::text as day from recurring_billing_items`)) names.set(row.id, `bill of ${names.get(row.schedule_id)} on ${row.day}`);
    for (const row of await w.rows(`select id::text as id, payment_profile_id from payment_profiles`)) names.set(row.id, `method ${names.get(row.payment_profile_id) || row.payment_profile_id}`);
    let text = JSON.stringify(value);
    for (const [id, name] of names) text = text.replaceAll(id, name);
    return JSON.parse(text.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id').replace(/\b([rst])[0-9a-f]{12}(\d{6,7})\b/g, '$1$2')
      .replace(/ending \d{4}/g, 'ending ####').replace(/"last4":"\d{4}"/g, '"last4":"####"').replace(/"ref-\d+"/g, '"gymdesk"').replace(/"6000\d{7}"/g, '"transaction"'));
  };
  const inOrder = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).sort().map(row => JSON.parse(row));
  const plan = async (label: string, input: Partial<Parameters<typeof planBillingRun>[1]> & { on: string }) => {
    const { lines } = await planBillingRun(w.pool as never, { locationIds: ['waunakee', 'eastmad', 'verona'], ...input });
    out[label] = inOrder(await clean(lines.filter(line => mine.has(line.scheduleId)).map((line: PlanLine) => ({ ...line, memberIds: [...line.memberIds].sort(), creditsSeen: [...line.creditsSeen].sort() }))));
  };
  const run = async (day: string) => {
    w.charges.length = 0;
    const result = await w.at(day).run();
    out[`run ${day}`] = {
      lines: inOrder(await clean(result.lines.filter(line => mine.has(line.scheduleId)))),
      charges: inOrder(await clean(w.charges.filter(charge => charge.invoice.startsWith('r')))),
    };
  };
  await plan('nothing due', { on: '2026-11-20' });
  await plan('first day', { on: '2027-01-01' });
  await run('2027-01-01');
  await plan('second day', { on: '2027-01-02' });
  await run('2027-01-02');
  await run('2027-01-03');
  await plan('retry day', { on: '2027-01-04' });
  // A new card brings a declined bill forward.
  await w.card(declines.family, 'waunakee', '82000001');
  await plan('new card', { on: '2027-01-03' });
  await run('2027-01-04');
  await plan('one family', { on: '2027-02-01', scheduleIds: [first.schedule, card.schedule] });
  await plan('ahead', { on: '2027-03-31', since: '2027-01-04' });
  await run('2027-02-01');
  out.items = inOrder(await clean((await w.rows(
    `select schedule_id::text as schedule_id, bill_date::text as bill_date, status, live_claim, amount_cents, fee_cents, total_cents, credit_cents, reason, needs_staff, attempt_count, retry_on::text as retry_on, settled_with
       from recurring_billing_items`)).filter(row => mine.has(row.schedule_id))));
  out.payments = inOrder(await clean((await w.rows(
    `select family_id::text as family_id, membership_id::text as membership_id, period_on::text as period_on, amount_cents, fee_cents, kind, description, source from manual_payments`)).filter(row => mine.has(row.family_id))));
  return out;
}
