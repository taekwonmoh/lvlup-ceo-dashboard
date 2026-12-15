/**
 * Dry-run a GymDesk Ranks column against the CRM, and apply it only with --commit.
 *
 *   node --experimental-strip-types scripts/rank-refresh.ts \
 *     --project-ref fzsnmkcayqhwsvicwppb --school waunakee --members members-active.csv
 *
 * Connection string: CRM_TEST_DATABASE_URL, else DATABASE_URL. The host must
 * contain --project-ref. Production refs are refused unless --allow-production
 * is also set. Prints counts and unresolved belt labels. Does not print the
 * connection string, member ids, or contact fields.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  applyRankRefresh,
  assertRefreshProject,
  detailDigest,
  loadRankMatches,
  planRankRefresh,
  projectRefFromDatabaseUrl,
  rankRefreshReport,
  readRankExportCsv,
} from '../src/rank-refresh.ts';

function arg(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  if (index < 0) return '';
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return '';
  return value;
}

function waived(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--waive' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
  }
  return out;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const commit = argv.includes('--commit');
  const allowProduction = argv.includes('--allow-production');
  const projectRef = arg(argv, '--project-ref');
  const school = arg(argv, '--school');
  const file = arg(argv, '--members');
  if (!projectRef || !school || !file) {
    console.error('Required: --project-ref, --school, --members. Add --commit to write.');
    return 1;
  }
  const databaseUrl = process.env.CRM_TEST_DATABASE_URL || process.env.DATABASE_URL || '';
  const connected = projectRefFromDatabaseUrl(databaseUrl) || '';
  assertRefreshProject(connected, projectRef, allowProduction);
  const members = readRankExportCsv(await readFile(file, 'utf8'), school);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const matches = await loadRankMatches(pool, members.map(member => member.gymdeskId));
    const plan = planRankRefresh({ members, matches, waived: waived(argv) });
    const report = rankRefreshReport(plan, null, projectRef);
    console.log(JSON.stringify({ ...report, planDigest: detailDigest(plan) }));
    if (!commit) return plan.stopped ? 2 : 0;
    if (plan.stopped) return 2;
    const wrote = await applyRankRefresh(pool, plan);
    console.log(JSON.stringify(rankRefreshReport(plan, wrote, projectRef)));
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
    const message = err instanceof Error ? err.message : 'rank refresh failed';
    console.error(message);
    process.exitCode = 1;
  });
}
