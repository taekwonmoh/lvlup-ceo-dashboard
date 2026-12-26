/**
 * A CRM database with the Go Ninja side on, invented families, and one login of each kind.
 * It asks handleGoNinja the way the Worker does. No network.
 */
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { chicagoToday } from '../src/dates.ts';
import type { CrmError } from '../src/errors.ts';
import { handleGoNinja } from '../src/gn-routes.ts';
import { plusDays } from '../src/gn-words.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase, grantCrmApp } from './bootstrap.ts';

export let pool: pg.Pool;
export const TODAY = chicagoToday();
export const day = (n: number) => plusDays(TODAY, n);

const login = (over: Partial<Actor>): Actor => ({ role: 'staff', email: 'staff@example.test', locationIds: ['goninjaW'], familyIds: [], memberId: null, canFinance: false, exp: 4_000_000_000, ...over });
export const owner = login({ role: 'admin', email: 'owner@example.test', locationIds: [], canFinance: true, platformRole: 'owner' });
export const lead = login({ email: 'lead@example.test', platformRole: 'school_lead', canFinance: true });
export const ops = login({ email: 'ops@example.test', platformRole: 'ops' });
export const front = login({ email: 'front@example.test', platformRole: 'front_desk' });
export const coach = login({ email: 'coach@example.test', platformRole: 'coach' });
export const verona = login({ email: 'verona@example.test', platformRole: 'school_lead', locationIds: ['goninjaV'], canFinance: true });
export const both = login({ email: 'both@example.test', platformRole: 'front_desk', locationIds: ['goninjaW', 'goninjaV', 'waunakee'] });
export const lvlup = login({ email: 'lvlup@example.test', platformRole: 'school_lead', locationIds: ['waunakee'], canFinance: true });
export const parent = login({ role: 'guardian', email: 'parent@example.test', locationIds: [], platformRole: 'family' });

export type Reply = { status: number; body: any };
/** An error comes back thrown; the Worker turns it into its status and code. */
export async function ask(who: Actor | null, method: string, path: string, body: Record<string, unknown> = {}, now?: Date): Promise<Reply> {
  const url = new URL('http://127.0.0.1/v1/goninja/' + path);
  try {
    return await handleGoNinja({ method, parts: url.pathname.split('/').filter(Boolean), search: url.searchParams, body, pool: pool as any, actor: who }, now);
  } catch (err) {
    const { status, code, message } = err as CrmError;
    if (!status || !code) throw err;
    return { status, body: { error: { code, message } } };
  }
}
export const code = (reply: Reply) => [reply.status, reply.body?.error?.code];

let n = 0;
export const newKey = () => `press-${String(++n).padStart(6, '0')}`;

export async function openGn(db: string): Promise<void> {
  bootstrapDatabase(db);
  grantCrmApp();
  pool = new pg.Pool({ connectionString: 'postgres://crm:crm@127.0.0.1:5432/' + db });
  await migrate(pool);
  await pool.query(`insert into staff_users (email, name) values ('front@example.test', 'Sam Test'), ('lead@example.test', 'Alex Test')`);
}
export const closeGn = () => pool.end();

/** Everything a test made, and the side on for all staff with camps on at both locations. */
export async function clearGn(): Promise<void> {
  await pool.query(`update gn_credits set used_spot_id = null, used_by = null, used_at = null`);
  await pool.query(`delete from gn_spots where credit_id is not null`);
  for (const table of ['party_bookings', 'party_slots', 'gn_visits', 'gn_credits', 'gn_spots', 'gn_order_items', 'gn_order_kids', 'gn_orders', 'gn_kids', 'gn_session_days', 'gn_sessions', 'audit_log', 'recurring_billing_items', 'recurring_billing_runs', 'imported_billing_schedules', 'scheduled_cancellations',
    'membership_members', 'memberships', 'member_contacts', 'guardian_families', 'guardians', 'members', 'families']) {
    if (table === 'gn_visits') await pool.query(`update gn_visits set copied_from = null`);
    if (table === 'gn_kids') await pool.query(`update gn_kids set joined_to = null`);
    await pool.query(`delete from ${table}`);
  }
  await pool.query(`insert into crm_sides (open_to) values ('staff') on conflict (only_row) do update set open_to = 'staff'`);
  await pool.query(`insert into gn_settings (location_id, camps_on) values ('goninjaW', true), ('goninjaV', true) on conflict (location_id) do update set camps_on = true`);
}

export async function addDate(over: { on?: string[]; kind?: string; spots?: number; locationId?: string; name?: string } = {}): Promise<string> {
  const { on = [TODAY], kind = 'no_school_day', locationId = 'goninjaW', name = 'No School Day Camp' } = over;
  const id = (await pool.query(`insert into gn_sessions (location_id, kind, name) values ($1, $2, $3) returning id`, [locationId, kind, name])).rows[0].id;
  if (over.spots != null) await pool.query(`update gn_sessions set spots = $2 where id = $1`, [id, over.spots]);
  for (const one of on) await pool.query(`insert into gn_session_days (session_id, on_day, start_time, end_time) values ($1, $2, '09:00', '16:00')`, [id, one]);
  return id;
}

let who = 0;
/** A child typed by the desk, straight into the tables. */
export async function putKid(sessionId: string | null, over: Record<string, unknown> = {}): Promise<{ kidId: string; spotId: string }> {
  const kid: Record<string, unknown> = { location_id: 'goninjaW', first_name: `Kid${++who}`, last_name: 'Sample', age: 7, parent_name: 'Jordan Sample', parent_phone: '(555) 010-0101', staff_changed_at: new Date(), ...over };
  const names = Object.keys(kid);
  const kidId = (await pool.query(`insert into gn_kids (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, Object.values(kid))).rows[0].id;
  const spotId = sessionId ? (await pool.query(`insert into gn_spots (session_id, kid_id) values ($1, $2) returning id`, [sessionId, kidId])).rows[0].id : '';
  return { kidId, spotId };
}

/** A student with a parent, on a weekly After School membership with a GymDesk billing line. */
export async function addStudent(over: {
  first?: string; last?: string; locationId?: string; familyId?: string; membershipId?: string; plan?: string | null; line?: string | null; cents?: number;
  startsOn?: string; endsOn?: string | null; medical?: string | null; restrictions?: string | null; born?: string; next?: string; parentEmail?: string; gymdeskId?: string;
} = {}): Promise<{ memberId: string; familyId: string; membershipId: string; scheduleId: string }> {
  const { first = `Student${++who}`, last = 'Sample', locationId = 'goninjaW', plan = 'After School', line = plan, cents = 12900, startsOn = '2026-09-01', endsOn = '2027-06-09', next = day(5) } = over;
  let familyId = over.familyId;
  if (!familyId) {
    familyId = (await pool.query(`insert into families default values returning id`)).rows[0].id as string;
    const guardian = (await pool.query(`insert into guardians (email, first_name, last_name, phone) values ($1, 'Jordan', $2, '(555) 010-0101') returning id`, [over.parentEmail ?? `parent${++who}@example.test`, last])).rows[0].id;
    await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, 'payer')`, [familyId, guardian]);
  }
  const memberId = (await pool.query(
    `insert into members (family_id, location_id, first_name, last_name, status, birth_date, medical_notes, restrictions) values ($1, $2, $3, $4, 'active', $5, $6, $7) returning id`,
    [familyId, locationId, first, last, over.born ?? '2019-05-02', over.medical ?? null, over.restrictions ?? null])).rows[0].id;
  let membershipId = over.membershipId || '', scheduleId = '';
  if (membershipId) await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, memberId]);
  else if (plan) {
    const planId = (await pool.query(`insert into plans (location_id, name, program, amount_cents, interval) values ($1, $2, 'taekwondo', $3, 'weekly') returning id`, [locationId, plan, cents])).rows[0].id;
    const gymdeskId = over.gymdeskId ?? `gd-${++who}`;
    membershipId = (await pool.query(
      `insert into memberships (family_id, location_id, plan_id, status, started_on, anchor_on, ends_on, gymdesk_member_id) values ($1, $2, $3, 'active', $4, $4, $5, $6) returning id`, [familyId, locationId, planId, startsOn, endsOn, gymdeskId])).rows[0].id;
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [membershipId, memberId]);
    if (line) scheduleId = (await pool.query(
      `insert into imported_billing_schedules (location_id, gymdesk_member_id, membership_id, plan_name, amount_cents, billing_cadence, schedule_status, gymdesk_next_bill_on) values ($1, $2, $3, $4, $5, 'weekly', 'active', $6) returning id`,
      [locationId, gymdeskId, membershipId, line, cents, next])).rows[0].id;
  }
  return { memberId, familyId, membershipId, scheduleId };
}

export const history = async (entity: string) => (await pool.query(`select actor_email as by, action, detail->>'text' as text, detail from audit_log where entity_type = $1 order by at`, [entity])).rows;
