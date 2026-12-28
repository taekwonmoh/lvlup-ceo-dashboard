/** Shared setup for the family account tests. Real Postgres, invented people, and senders that only write things down. */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Actor } from '../src/auth.ts';
import { handleFamilyContacts, handleStaffContacts, isFamilyContactPath, isStaffContactPath } from '../src/family-contacts.ts';
import { handleFamilyLinks, handleStaffFamilyRequests, isFamilyLinksPath, isStaffFamilyRequestsPath } from '../src/family-links.ts';
import { noticeDepsFor } from '../src/member-notices.ts';
import { handleMyMessages, isMyMessagesPath } from '../src/message-choices.ts';
import { migrate } from '../src/migrate.ts';
import { applyParentMatch, lookupParentByEmail } from '../src/parent-identity.ts';
import { bootstrapDatabase } from './bootstrap.ts';

export const ENV = {
  CRM_TOKEN_SECRET: 'test-only', EMAIL_DELIVERY_ENABLED: '1', AUTOMATION_DELIVERY_ENABLED: '1', OUTBOUND_MODE: 'live', EMAIL_FROM_LVLUP: 'desk@example.test',
} as any;

export type Mail = { to: string; subject: string; text: string };

export async function familyKit(database: string) {
  bootstrapDatabase(database);
  const pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${database}` });
  await migrate(pool);
  const mail: Mail[] = [];
  const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
  const idOf = async (sql: string, params: unknown[] = []) => String((await one(sql + ' returning id::text as id', params)).id);
  const flag = async (key: string, on: boolean) => { await pool.query(`update crm_feature_flags set enabled = $2 where key = $1`, [key, on]); };
  const deps = (env = ENV) => ({ ...noticeDepsFor(pool as never, env), emailSender: async (msg: any) => { mail.push({ to: String(msg.to), subject: String(msg.subject), text: String(msg.text ?? msg.body ?? '') }); return { providerMessageId: 'm' + mail.length }; } }) as never;

  async function family(last: string, input: { parents?: Array<[string, string]>; students?: Array<[string, string | null, string?, string?]> } = {}) {
    const familyId = await idOf(`insert into families (display_name) values ($1)`, [`${last} family`]);
    for (const [index, [first, email]] of (input.parents ?? []).entries()) {
      const guardian = await idOf(`insert into guardians (email, first_name, last_name) values ($1, $2, $3)`, [email, first, last]);
      await pool.query(`insert into guardian_families (family_id, guardian_id, role) values ($1, $2, $3)`, [familyId, guardian, index === 0 ? 'payer' : 'contact']);
    }
    const students: string[] = [];
    for (const [first, born, email, school] of input.students ?? []) {
      students.push(await idOf(`insert into members (family_id, location_id, first_name, last_name, birth_date, email, status) values ($1, $2, $3, $4, $5, $6, 'active')`, [familyId, school ?? 'waunakee', first, last, born, email ?? null]));
    }
    return { familyId, students };
  }

  /** Exactly what the Worker does with a proved email on every request. */
  async function signIn(email: string): Promise<Actor> {
    const base = { role: 'none', email, locationIds: [], familyIds: [], memberId: null, canFinance: false, exp: 9999999999 } as unknown as Actor;
    return applyParentMatch(base, await lookupParentByEmail(pool as never, email));
  }
  const staff = (locationIds = ['waunakee', 'verona'], platformRole = 'school_lead'): Actor => ({ role: 'staff', platformRole, email: 'lead@example.test', locationIds, familyIds: [], memberId: null, canFinance: false, exp: 9999999999 } as unknown as Actor);

  async function call(actor: Actor | null, method: string, path: string, body: Record<string, unknown> = {}, env = ENV): Promise<any> {
    const parts = path.split('/').filter(Boolean);
    const input = { method, parts, actor, body, pool: pool as never, env };
    const run = isStaffContactPath(method, parts) ? handleStaffContacts : isFamilyContactPath(method, parts) ? handleFamilyContacts
      : isMyMessagesPath(method, parts) ? handleMyMessages : isFamilyLinksPath(method, parts) ? handleFamilyLinks
        : isStaffFamilyRequestsPath(method, parts) ? handleStaffFamilyRequests : null;
    if (!run) throw new Error(`no route: ${method} ${path}`);
    return (await run(input as never)).body;
  }

  /** A class and a booking on it. `at` is a UTC time. */
  async function booked(memberId: string, at: string, title = 'Karate', school = 'waunakee') {
    const session = await idOf(`insert into class_sessions (location_id, title, starts_at, ends_at, capacity) values ($1, $2, $3::timestamptz, $3::timestamptz + interval '45 minutes', 20)`, [school, title, at]);
    const booking = await idOf(`insert into bookings (session_id, kind, member_id, status) values ($1, 'member', $2, 'booked')`, [session, memberId]);
    return { session, booking };
  }

  async function plan(amountCents: number) {
    return idOf(`insert into plans (location_id, name, program, amount_cents, interval) values ('waunakee', $1, (enum_range(null::program_code))[1], $2, (enum_range(null::plan_interval))[1])`, [`Plan ${randomUUID().slice(0, 6)}`, amountCents]);
  }
  async function membership(familyId: string, memberId: string, amountCents = 15900) {
    const id = await idOf(`insert into memberships (family_id, plan_id, location_id, status, started_on, anchor_on) values ($1, $2, 'waunakee', 'active', '2026-01-01', '2026-01-01')`, [familyId, await plan(amountCents)]);
    await pool.query(`insert into membership_members (membership_id, member_id) values ($1, $2)`, [id, memberId]);
    return id;
  }
  const card = (familyId: string) => pool.query(
    `insert into payment_profiles (location_id, family_id, customer_profile_id, payment_profile_id, method_type, last4, is_default, environment, link_status) values ('waunakee', $1, '99', $2, 'card', '1234', true, 'live', 'confirmed')`,
    [familyId, String(Math.floor(Math.random() * 1e9))],
  );
  /** Two parents of this family each pay a part from now on. Returns the split and both payers. */
  async function split(familyId: string, input: { startOn?: string } = {}) {
    await flag('split_payments', true);
    const people = (await pool.query(`select g.id::text as id, g.email from guardians g join guardian_families gf on gf.guardian_id = g.id where gf.family_id = $1 order by (gf.role::text = 'payer') desc, g.created_at limit 2`, [familyId])).rows as Array<{ id: string; email: string }>;
    if (people.length !== 2) throw new Error('a split needs two parents');
    const id = await idOf(`insert into payment_splits (family_id, location_id, share_kind, first_percent, start_on, created_by) values ($1, 'waunakee', 'percent', 60, $2::date, 'test')`, [familyId, input.startOn ?? '2026-01-01']);
    for (const [i, person] of people.entries()) await pool.query(`insert into payment_split_payers (split_id, slot, guardian_id) values ($1, $2, $3)`, [id, i + 1, person.id]);
    return { id, payers: people };
  }
  return { pool, mail, one, split, idOf, flag, deps, family, signIn, staff, call, booked, membership, card, freshTries: () => pool.query(`delete from public_rate_events`) };
}
export type FamilyKit = Awaited<ReturnType<typeof familyKit>>;
