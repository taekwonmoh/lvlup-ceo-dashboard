#!/usr/bin/env node
/**
 * Dry-run a Firebase Black Belt extras snapshot. Writes only with --apply.
 *
 *   node --experimental-strip-types scripts/sync-firebase-black-belt-extras.mjs \
 *     --project-ref fzsnmkcayqhwsvicwppb --snapshot students.json
 *
 *   node --experimental-strip-types scripts/sync-firebase-black-belt-extras.mjs \
 *     --project-ref fzsnmkcayqhwsvicwppb --bb-board
 *
 * Prints counts only. Does not print names, emails, phones, or ATA numbers.
 * Does not write Firebase. Production refs stay refused unless --allow-production.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  applyBlackBeltExtras,
  extrasReport,
  fetchBbBoard,
  parseBlackBeltExtras,
  planBlackBeltExtras,
} from '../src/black-belt-extras-sync.ts';
import { assertRefreshProject, projectRefFromDatabaseUrl } from '../src/rank-refresh.ts';

function arg(argv, flag) {
  const index = argv.indexOf(flag);
  if (index < 0) return '';
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return '';
  return value;
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const allowProduction = argv.includes('--allow-production');
  const projectRef = arg(argv, '--project-ref');
  const snapshot = arg(argv, '--snapshot');
  const bbBoard = argv.includes('--bb-board');
  if (!projectRef || (!snapshot && !bbBoard)) {
    console.error('Required: --project-ref and either --snapshot or --bb-board. Add --apply to write.');
    return 1;
  }
  const databaseUrl = process.env.CRM_TEST_DATABASE_URL || process.env.DATABASE_URL || '';
  assertRefreshProject(projectRefFromDatabaseUrl(databaseUrl) || '', projectRef, allowProduction);
  const payload = snapshot
    ? JSON.parse(await readFile(snapshot, 'utf8'))
    : await fetchBbBoard();
  const nodes = parseBlackBeltExtras(payload);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const { plan, links } = await planBlackBeltExtras(pool, nodes);
    console.log(JSON.stringify(extrasReport(plan, false)));
    if (!apply) return 0;
    await applyBlackBeltExtras(pool, links);
    console.log(JSON.stringify(extrasReport(plan, true)));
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
    console.error(err instanceof Error ? err.message : 'Sync failed.');
    process.exitCode = 1;
  });
}
