/**
 * Dry-run GymDesk upcoming bookings into the CRM, and apply them only with --commit.
 *
 *   node --experimental-strip-types scripts/registrations-import.ts \
 *     --project-ref fzsnmkcayqhwsvicwppb \
 *     --dir /path/to/export \
 *     --batch regs_2026-12-22 \
 *     --plan-out /path/to/plan.json
 *
 * Connection string: CRM_TEST_DATABASE_URL, else DATABASE_URL. The host must
 * contain --project-ref. Production refs are refused unless --allow-production
 * is also set. Prints counts, session kinds, membersCreated, unpriced plan
 * names, and session ids for rows whose session is not in the schedule.
 * Does not print names, contact fields, or member ids.
 *
 * A school folder's member roster is members.csv plus any split GymDesk
 * member export (members-active.csv, members-website-signups.csv,
 * members-canceled.csv, members-frozen.csv, or another members-*.csv).
 */
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { formatReport, runImport } from '../src/registrations-import.ts';

async function main(): Promise<number> {
  const databaseUrl = process.env.CRM_TEST_DATABASE_URL || process.env.DATABASE_URL || '';
  const pool = databaseUrl ? new pg.Pool({ connectionString: databaseUrl, max: 1 }) : null;
  try {
    const result = await runImport({ argv: process.argv.slice(2), pool });
    if (result.report) console.log(formatReport(result.report));
    return result.code;
  } finally {
    await pool?.end();
  }
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().then(code => {
    process.exitCode = code;
  }).catch(err => {
    const message = err instanceof Error ? err.message : 'registrations import failed';
    console.error(message);
    process.exitCode = 1;
  });
}
