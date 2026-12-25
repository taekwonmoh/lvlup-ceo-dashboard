/**
 * Puts GymDesk's payments and Sales exports into the payment history.
 *
 * Reads the files and says what is in them. --sql-out writes SQL files for the Supabase SQL
 * editor, which is the only way into the live database. --compare and --commit use
 * CRM_TEST_DATABASE_URL with --expect-host, and refuse anything but the CRM test project.
 *
 * It charges nothing, deletes nothing, and changes no schedule, price, bill date, or student.
 * See docs/gymdesk-export.md, section 8.
 */
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { HistoryProblem, readOptions, runHistory } from '../src/gymdesk-history-run.ts';
import type { SqlPool } from '../src/query.ts';
import { targetRefusal } from '../src/test-copy-guard.ts';

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let pool: pg.Pool | null = null;
  try {
    const options = readOptions(argv);
    if (options.compare || options.commit) {
      const url = String(env.CRM_TEST_DATABASE_URL || '');
      const at = argv.indexOf('--expect-host');
      const refusal = targetRefusal(url, at < 0 ? '' : argv[at + 1] || '');
      if (refusal) throw new HistoryProblem(`Refused: ${refusal}.`);
      pool = new pg.Pool({ connectionString: url, max: 1 });
      const marker = await pool.query(`select 1 from crm_private.environment_marker where kind = 'test_copy'`);
      if (!marker.rowCount) throw new HistoryProblem('Refused: this database is not marked as the test copy.');
    }
    console.log(await runHistory(options, pool as unknown as SqlPool | null));
    return 0;
  } catch (err) {
    // A database error can repeat a value from a row, so only its code is shown.
    console.error(err instanceof HistoryProblem ? err.message : `The load failed (${(err as { code?: string }).code || 'unexpected error'}). Nothing was saved.`);
    return 1;
  } finally {
    await pool?.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
