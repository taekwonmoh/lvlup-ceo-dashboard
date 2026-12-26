/** Shared set-up for the free first class tests. Invented people, a local database, no network. */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { signToken } from '../src/auth.ts';
import { formStamp } from '../src/first-class.ts';
import { migrate } from '../src/migrate.ts';
import { handleWorkerRequest, type CrmWorkerEnv } from '../worker/src/app.ts';
import { bootstrapDatabase } from './bootstrap.ts';

export const SECRET = 'test-only-secret';
export type Json = any;
export type Kit = Awaited<ReturnType<typeof firstClassKit>>;

export async function firstClassKit(name: string, on: string[] = ['verona']) {
  bootstrapDatabase(name);
  const pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${name}` });
  await migrate(pool);
  await pool.query(`update first_class_settings set booking_on = true where location_id = any($1::text[])`, [on]);
  let seq = 0;
  const env = (over: Record<string, string> = {}) => ({ AUTHORIZENET_MODE: 'sandbox', CRM_TOKEN_SECRET: SECRET, CRM_ALLOW_LOCAL_TOKENS: '1', MEMBERS_PIPELINE_WRITE_ENABLED: '1', ...over }) as unknown as CrmWorkerEnv;
  const login = (platformRole: string, locationIds: string[] = ['verona'], email = `${platformRole}@example.test`) => signToken({
    role: platformRole === 'owner' ? 'admin' : 'staff', platformRole, email, locationIds: platformRole === 'owner' ? [] : locationIds, familyIds: [], memberId: null, canFinance: false,
  } as never, SECRET);
  const kit = {
    pool, env, login,
    async api(method: string, path: string, body?: unknown, token?: string, opts: { env?: Record<string, string>; headers?: Record<string, string> } = {}) {
      const res = await handleWorkerRequest(new Request('https://crm.test' + path, {
        method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...opts.headers },
        body: body == null ? undefined : JSON.stringify(body),
      }), env(opts.env), undefined, { pool });
      const text = await res.text();
      return { status: res.status, text, json: (text ? JSON.parse(text) : null) as Json };
    },
    async one(sql: string, params: unknown[] = []) { return (await pool.query(sql, params)).rows[0] as Json; },
    async count(sql: string, params: unknown[] = []) { return Number((await pool.query(`select count(*)::int as n from ${sql}`, params)).rows[0].n); },
    async klass(over: { school?: string; hours?: number; at?: Date; capacity?: number; ageMin?: number | null; ageMax?: number | null; program?: string; status?: string; open?: boolean; template?: string; title?: string } = {}) {
      const at = over.at || new Date(Date.now() + (over.hours ?? 48 + seq++) * 3_600_000);
      return String((await pool.query(
        `insert into class_sessions (location_id, title, starts_at, ends_at, capacity, status, trial_open, trial_program, age_min, age_max, template_id, occurrence_on)
         values ($1, $2, $3::timestamptz, $3::timestamptz + interval '45 minutes', $4, $5, $6, $7, $8, $9, $10::uuid, ($3::timestamptz at time zone 'America/Chicago')::date) returning id`,
        [over.school || 'verona', over.title || 'First Tigers Class', at.toISOString(), over.capacity ?? 2, over.status || 'scheduled', over.open ?? true, over.program || 'tigers', over.ageMin === undefined ? 5 : over.ageMin, over.ageMax === undefined ? 7 : over.ageMax, over.template || null],
      )).rows[0].id);
    },
    form(students: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) {
      const { parent, ...rest } = over;
      return {
        key: randomUUID(), form: formStamp({ CRM_TOKEN_SECRET: SECRET }, new Date(Date.now() - 10_000)), website: '', school: 'verona',
        parent: { first: 'Dana', last: 'Example', phone: '608-555-0100', email: 'dana@example.test', ...(parent as object || {}) },
        students: students.map(row => ({ self: false, first: 'Ava', last: '', age: '6', ...row })), note: '', texts: false, from: {}, ...rest,
      };
    },
    async book(students: Array<Record<string, unknown>>, over: Record<string, unknown> = {}, opts = {}) {
      return kit.api('POST', '/v1/public/first-classes/book', kit.form(students, over), undefined, opts);
    },
    async wipe() {
      await pool.query(`truncate first_class_requests, bookings, attendance, leads, class_sessions, public_rate_events cascade`);
    },
  };
  return kit;
}
