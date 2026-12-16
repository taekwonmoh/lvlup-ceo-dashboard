/**
 * Dry-run a Firebase black-belt snapshot, and apply it only with --commit.
 *
 *   node --experimental-strip-types scripts/midterm-refresh.ts \
 *     --project-ref fzsnmkcayqhwsvicwppb --snapshot students.json
 *
 * --firebase-url must be the members Realtime Database. The read is GET only.
 * The auth token is FIREBASE_DATABASE_SECRET in the environment, never an argument.
 * Prints counts. Does not print the connection string or member names.
 * A blank school, a name-to-school override, and a first-name alias come from
 * crm/src/midterm-match-config.ts. Archived tracker nodes are counted as
 * skipped_archived and are not written to the review table.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { MIDTERM_MATCH_CONFIG } from '../src/midterm-match-config.ts';
import {
  applyMidterms,
  fetchStudentsPayload,
  loadMidtermPeople,
  loadStoredMidterms,
  midtermReport,
  parseStudentsPayload,
  planMidterms,
} from '../src/midterm-refresh.ts';
import { assertRefreshProject, projectRefFromDatabaseUrl } from '../src/rank-refresh.ts';

function arg(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  if (index < 0) return '';
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return '';
  return value;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const commit = argv.includes('--commit');
  const allowProduction = argv.includes('--allow-production');
  const projectRef = arg(argv, '--project-ref');
  const snapshot = arg(argv, '--snapshot');
  const firebaseUrl = arg(argv, '--firebase-url');
  if (!projectRef || (!snapshot && !firebaseUrl)) {
    console.error('Required: --project-ref and either --snapshot or --firebase-url. Add --commit to write.');
    return 1;
  }
  const databaseUrl = process.env.CRM_TEST_DATABASE_URL || process.env.DATABASE_URL || '';
  assertRefreshProject(projectRefFromDatabaseUrl(databaseUrl) || '', projectRef, allowProduction);
  const payload = snapshot
    ? JSON.parse(await readFile(snapshot, 'utf8'))
    : await fetchStudentsPayload({
      databaseUrl: firebaseUrl,
      authToken: process.env.FIREBASE_DATABASE_SECRET || undefined,
    });
  const nodes = parseStudentsPayload(payload);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const people = await loadMidtermPeople(pool);
    let existing: Awaited<ReturnType<typeof loadStoredMidterms>> = [];
    try {
      existing = await loadStoredMidterms(pool);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== '42P01') throw err;
    }
    const plan = planMidterms(nodes, people, existing, MIDTERM_MATCH_CONFIG);
    console.log(JSON.stringify(midtermReport(plan, false)));
    if (!commit) return 0;
    const wrote = await applyMidterms(pool, plan);
    console.log(JSON.stringify({ ...midtermReport(plan, true), ...wrote }));
    return 0;
  } finally {
    await pool.end();
  }
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().then(code => {
    process.exitCode = code;
  }).catch(err => {
    const message = err instanceof Error ? err.message : 'midterm refresh failed';
    console.error(message);
    process.exitCode = 1;
  });
}
