/**
 * Dry-run the Legacy portal snapshot, and apply it only with --commit.
 *
 *   node --experimental-strip-types scripts/legacy-refresh.ts \
 *     --project-ref fzsnmkcayqhwsvicwppb --snapshot legacy-students.json
 *
 * --firebase-url must be the members Realtime Database. The read is GET
 * /legacy/students.json. The auth token is FIREBASE_DATABASE_SECRET, never
 * an argument. Prints counts. Does not print member names.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  applyLegacy,
  fetchLegacyStudents,
  legacyReport,
  loadLegacyPeople,
  parseLegacyStudents,
  planLegacy,
} from '../src/legacy-refresh.ts';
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
    : await fetchLegacyStudents({
      databaseUrl: firebaseUrl,
      authToken: process.env.FIREBASE_DATABASE_SECRET || undefined,
    });
  const nodes = parseLegacyStudents(payload);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const plan = planLegacy(nodes, await loadLegacyPeople(pool));
    console.log(JSON.stringify(legacyReport(plan, false)));
    if (!commit) return 0;
    const wrote = await applyLegacy(pool, plan);
    console.log(JSON.stringify({ ...legacyReport(plan, true), ...wrote }));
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
    console.error(err instanceof Error ? err.message : 'legacy refresh failed');
    process.exitCode = 1;
  });
}
