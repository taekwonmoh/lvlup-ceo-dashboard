/**
 * Standalone CRM migration CLI.
 *
 * A thin wrapper around the shared, idempotent runner in `migrate.ts`. It opens a
 * `pg.Pool` from an EXPLICIT target and either applies pending migrations (`up`) or
 * reports applied-vs-pending status (`status`). It provisions nothing, defaults to no
 * URL, and is the tool the owner runs by hand against the production Supabase Postgres
 * (see docs/database.md). The migration logic itself is NOT re-implemented here.
 *
 * Target (REQUIRED — there is no default, and no prod URL is ever baked in):
 *   --url <conn>  |  a bare positional connection string  |  CRM_DATABASE_URL  |  DATABASE_URL
 *   (first found wins, in that order). With no target the CLI refuses to run.
 *
 * Usage:
 *   node --experimental-strip-types src/migrate-cli.ts up        # apply pending migrations
 *   node --experimental-strip-types src/migrate-cli.ts status    # list applied / pending (alias: verify)
 *   # or via package.json: `npm run migrate -- up`, `npm run migrate:status`
 *
 * No-leak rule (mirrors worker/src/db.ts): the connection string is NEVER logged,
 * echoed, or interpolated into output — not in success messages and not in errors.
 * Status/up output is migration file names and counts only.
 *
 * Exit codes: 0 = success / up to date; 3 = pending migrations remain (so `status`
 * doubles as a readiness gate in CI); 1 = the run failed (connection, SQL, bad args).
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { diffMigrations, listMigrationFiles, migrate, type MigrationDiff } from './migrate.ts';

export type Command = 'up' | 'status';

/**
 * Parse argv (already sliced past `node script`). Never echoes a value that could be a
 * connection string: unknown flags are reported by flag name, bare non-URL tokens are
 * reported generically.
 */
export function parseArgs(argv: string[]): { command: Command; url?: string } {
  let command: Command | undefined;
  let url: string | undefined;
  const rest = [...argv];
  while (rest.length) {
    const a = rest.shift() as string;
    if (a === '--url') {
      url = rest.shift();
    } else if (a.startsWith('--url=')) {
      url = a.slice('--url='.length);
    } else if (a === 'up') {
      command = 'up';
    } else if (a === 'status' || a === 'verify') {
      command = 'status';
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(a)) {
      // A bare positional connection string (e.g. `npm run migrate -- postgres://...`).
      url = a;
    } else if (a.startsWith('-')) {
      throw new Error(`unknown flag: ${a}`);
    } else {
      throw new Error('unexpected argument (expected: up | status | --url <conn>)');
    }
  }
  return { command: command ?? 'up', url };
}

/**
 * Resolve the connection string from an explicit source. Throws (without echoing any
 * value) when nothing is provided — this CLI never defaults to a production URL.
 */
export function resolveTarget(opts: { url?: string; env: Record<string, string | undefined> }): string {
  const target = opts.url || opts.env.CRM_DATABASE_URL || opts.env.DATABASE_URL;
  if (!target || !target.trim()) {
    throw new Error(
      'No database target. Pass --url <conn> (or a bare connection string), or set ' +
        'CRM_DATABASE_URL / DATABASE_URL. This CLI never defaults to a production URL.',
    );
  }
  return target.trim();
}

async function readApplied(pool: pg.Pool): Promise<string[]> {
  const exists = await pool.query("select to_regclass('public.schema_migrations') as t");
  if (!exists.rows[0]?.t) return []; // table not created yet → nothing applied
  const r = await pool.query<{ name: string }>('select name from schema_migrations order by name');
  return r.rows.map(x => x.name);
}

/** Compare the migrations on disk against what the database reports as applied. */
export async function computeStatus(pool: pg.Pool): Promise<MigrationDiff> {
  const all = await listMigrationFiles();
  const applied = await readApplied(pool);
  return diffMigrations(all, applied);
}

/** Render a status diff to lines (pure, so it is unit-testable without a database). */
export function formatStatus(diff: MigrationDiff): string[] {
  const total = diff.applied.length + diff.pending.length;
  const lines = [`Applied ${diff.applied.length}/${total} migration(s).`];
  for (const n of diff.applied) lines.push(`  [x] ${n}`);
  for (const n of diff.pending) lines.push(`  [ ] ${n}  (pending)`);
  if (diff.unknownApplied.length) {
    lines.push('Recorded in schema_migrations but MISSING from migrations/ (investigate):');
    for (const n of diff.unknownApplied) lines.push(`  [?] ${n}`);
  }
  lines.push(
    diff.pending.length
      ? `\n${diff.pending.length} migration(s) pending — run: npm run migrate -- up`
      : '\nDatabase is up to date.',
  );
  return lines;
}

async function main(): Promise<void> {
  const { command, url } = parseArgs(process.argv.slice(2));
  const connectionString = resolveTarget({ url, env: process.env });
  // Small pool: this is a short-lived one-shot CLI, not the request path.
  const pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 10_000 });
  try {
    if (command === 'status') {
      const diff = await computeStatus(pool);
      for (const line of formatStatus(diff)) console.log(line);
      if (diff.pending.length) process.exitCode = 3;
    } else {
      const before = await computeStatus(pool);
      await migrate(pool);
      const after = await computeStatus(pool);
      const newly = after.applied.length - before.applied.length;
      console.log(
        `Applied ${newly} new migration(s). Database now at ${after.applied.length}/` +
          `${after.applied.length + after.pending.length}.`,
      );
      if (after.pending.length) {
        for (const n of after.pending) console.log(`  [ ] ${n}  (still pending)`);
        process.exitCode = 3;
      }
    }
  } finally {
    await pool.end();
  }
}

const isMain = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err: unknown) => {
    // Print the message only, never the connection string (it is not referenced here).
    console.error('migrate-cli failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
