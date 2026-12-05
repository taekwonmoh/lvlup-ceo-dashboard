/**
 * Checks a parked test-copy database and its health endpoint.
 * Prints counts only. Exits 1 when any check fails.
 */
import pg from 'pg';

export const DENIED_PROJECT_REFS = ['xxyndswrierztzdbjvrd', 'belfzlyvgjheudxhviyt'] as const;

const PAYMENT_TABLES = [
  'payment_profiles',
  'billing_charge_runs',
  'billing_charge_ledger',
  'billing_dunning',
  'billing_webhook_events',
  'imported_cim_links',
  'imported_payments',
];

export type VerifyOptions = {
  databaseUrl: string;
  expectHost: string;
  healthUrl: string;
};

export function targetRefusal(connectionString: string, expectHost: string): string | null {
  let host = '';
  try {
    host = new URL(connectionString).hostname.toLowerCase();
  } catch {
    return 'connection string is not usable';
  }
  const expect = String(expectHost || '').trim().toLowerCase();
  const haystack = `${connectionString}\n${host}\n${expect}`.toLowerCase();
  if (DENIED_PROJECT_REFS.some(ref => haystack.includes(ref))) return 'known live project';
  if (!expect || host !== expect) return 'host does not match --expect-host';
  return null;
}

function ident(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export async function executeParkedVerify(options: VerifyOptions): Promise<{ code: number; text: string }> {
  const refusal = targetRefusal(options.databaseUrl, options.expectHost);
  if (refusal) return { code: 1, text: `refused: ${refusal}\n` };
  if (!options.healthUrl) return { code: 1, text: 'health url is required\n' };

  const counts: Record<string, number> = {
    tables: 0,
    rlsMissing: 0,
    privilegeGrants: 0,
    paymentTablesMissing: 0,
    paymentRows: 0,
    cardLike: 0,
    healthParked: 0,
    billingFlagOff: 0,
  };

  const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 2 });
  try {
    const tables = await pool.query<{ n: number }>(`
      select count(*)::int as n
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
    `);
    counts.tables = tables.rows[0].n;
    const missing = await pool.query<{ n: number }>(`
      select count(*)::int as n
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity = false
    `);
    counts.rlsMissing = missing.rows[0].n;
    const grants = await pool.query<{ n: number }>(`
      select count(*)::int as n
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join lateral aclexplode(c.relacl) acl on true
      join pg_roles grantee on grantee.oid = acl.grantee
      where n.nspname = 'public'
        and c.relkind in ('r', 'p')
        and grantee.rolname in ('anon', 'authenticated')
    `);
    counts.privilegeGrants = grants.rows[0].n;

    for (const table of PAYMENT_TABLES) {
      const exists = await pool.query<{ t: string | null }>(
        'select to_regclass($1) as t',
        [`public.${table}`],
      );
      if (!exists.rows[0].t) {
        counts.paymentTablesMissing += 1;
        continue;
      }
      const rows = await pool.query<{ n: number }>(`select count(*)::int as n from public.${ident(table)}`);
      counts.paymentRows += rows.rows[0].n;
    }

    const columns = await pool.query<{ relname: string; attname: string }>(`
      select c.relname, a.attname
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      join pg_type t on t.oid = a.atttypid
      where n.nspname = 'public'
        and c.relkind = 'r'
        and a.attnum > 0
        and not a.attisdropped
        and t.typname in ('text', 'varchar', 'json', 'jsonb')
    `);
    for (const column of columns.rows) {
      const found = await pool.query<{ n: number }>(
        `select count(*)::int as n from public.${ident(column.relname)} where ${ident(column.attname)}::text ~ $1`,
        ['[0-9]{13,19}'],
      );
      counts.cardLike += found.rows[0].n;
    }
  } catch {
    return { code: 1, text: 'verify failed\n' };
  } finally {
    await pool.end();
  }

  try {
    const res = await fetch(options.healthUrl);
    const body = await res.json() as { parked?: unknown; billingFlag?: unknown };
    counts.healthParked = body.parked === true ? 1 : 0;
    counts.billingFlagOff = body.billingFlag === '0' ? 1 : 0;
  } catch {
    counts.healthParked = 0;
    counts.billingFlagOff = 0;
  }

  const failed = counts.rlsMissing > 0
    || counts.privilegeGrants > 0
    || counts.paymentTablesMissing > 0
    || counts.paymentRows > 0
    || counts.cardLike > 0
    || counts.healthParked !== 1
    || counts.billingFlagOff !== 1
    || counts.tables === 0;
  const lines = Object.keys(counts).sort().map(key => `${key}: ${counts[key]}`);
  return { code: failed ? 1 : 0, text: lines.join('\n') + '\n' };
}
