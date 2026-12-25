/**
 * Runs scripts/gymdesk-history.ts: reads a folder of GymDesk exports, says what is in them,
 * and writes the SQL files, or loads the test database.
 *
 * Prints counts and row numbers, never a name. Lists with names go to a private file.
 */
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOCATION_IDS } from './automations.ts';
import { chicagoToday } from './dates.ts';
import { fieldNames, HeaderProblem, readHistoryFile, type HeaderChoices, type HistoryFile, type HistorySource } from './gymdesk-history-files.ts';
import { historyReport, historySchools, type HistoryPart, type HistoryReport } from './gymdesk-history-report.ts';
import { historySqlFiles, mergeSql, stageSql } from './gymdesk-history-sql.ts';
import { insideGitWorkTree } from './private-path.ts';
import type { Sql, SqlPool } from './query.ts';
import { locationLabel } from './tax.ts';

const KINDS: Record<string, HistorySource> = { payments: 'payments', sales: 'sales', 'sales-direct': 'sales_direct', 'sales-online': 'sales_online' };

export type HistoryOptions = {
  dir: string;
  exportedOn: string;
  sqlOut: string;
  reportOut: string;
  /** Go on when some rows cannot be read. They are listed, and staff see how many. */
  allowUnread: boolean;
  compare: boolean;
  commit: boolean;
  /** "sales:Their Column=total", "sales:Their Column", "sales:staff". */
  map: string[];
  ignore: string[];
  without: string[];
};

export class HistoryProblem extends Error {}

export const USAGE = `Usage:
  node --experimental-strip-types scripts/gymdesk-history.ts --dir <folder> --exported-on YYYY-MM-DD [options]

The folder holds GymDesk's files, named <school>-payments.csv and <school>-sales.csv, or
<school>-sales-direct.csv and <school>-sales-online.csv when they were downloaded apart.
Schools: ${LOCATION_IDS.join(', ')}.

  --sql-out <new folder>     write the SQL files to run by hand
  --report-out <new file>    write the lists that have names in them (needs --compare or --commit)
  --allow-unread             go on when some rows cannot be read
  --map "sales:Column=field" say what a column is      --ignore "sales:Column"   leave a column out
  --without "sales:field"    the file has no such column
  --compare                  try it on the test database, compare, and undo it
  --commit                   load the test database`;

export function readOptions(argv: string[]): HistoryOptions {
  const options: HistoryOptions = { dir: '', exportedOn: '', sqlOut: '', reportOut: '', allowUnread: false, compare: false, commit: false, map: [], ignore: [], without: [] };
  const flags: Record<string, () => void> = { '--allow-unread': () => { options.allowUnread = true; }, '--compare': () => { options.compare = true; }, '--commit': () => { options.commit = true; } };
  const values: Record<string, (value: string) => void> = {
    '--dir': value => { options.dir = value; }, '--exported-on': value => { options.exportedOn = value; }, '--sql-out': value => { options.sqlOut = value; }, '--report-out': value => { options.reportOut = value; },
    '--map': value => options.map.push(value), '--ignore': value => options.ignore.push(value), '--without': value => options.without.push(value), '--expect-host': () => {},
  };
  for (let i = 0; i < argv.length; i++) {
    if (flags[argv[i]]) flags[argv[i]]();
    else if (values[argv[i]] && argv[i + 1] && !argv[i + 1].startsWith('--')) values[argv[i]](argv[++i]);
    else throw new HistoryProblem(`${argv[i]} is not an option, or needs a value.\n\n${USAGE}`);
  }
  if (!options.dir || !options.exportedOn) throw new HistoryProblem(USAGE);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.exportedOn) || Number.isNaN(Date.parse(options.exportedOn))) throw new HistoryProblem('--exported-on is the day the files were downloaded, like 2026-12-28.');
  if (options.exportedOn > chicagoToday()) throw new HistoryProblem('--exported-on is in the future.');
  if (options.compare && options.commit) throw new HistoryProblem('Use --compare or --commit, not both.');
  if (options.reportOut && !options.compare && !options.commit) throw new HistoryProblem('--report-out needs --compare or --commit.');
  for (const path of [options.dir, options.sqlOut, options.reportOut]) {
    if (path && insideGitWorkTree(path)) throw new HistoryProblem(`${path} is inside the code folder. These files have people's names in them, so keep them outside it.`);
  }
  return options;
}

/** "sales:Price=unit_price" for the Sales files only. */
function choicesFor(options: HistoryOptions, source: HistorySource): HeaderChoices {
  const list = source === 'payments' ? 'payments' : 'sales';
  const mine = (entries: string[], flag: string) => entries.flatMap(entry => {
    const at = entry.indexOf(':');
    const name = entry.slice(0, at);
    if (name !== 'payments' && name !== 'sales') throw new HistoryProblem(`${flag} starts with payments: or sales:, like ${flag} "sales:Column".`);
    return name === list ? [entry.slice(at + 1)] : [];
  });
  const map: Record<string, string> = {};
  for (const entry of mine(options.map, '--map')) {
    const at = entry.lastIndexOf('=');
    if (at < 1) throw new HistoryProblem('--map looks like "sales:Column=field".');
    map[entry.slice(0, at)] = entry.slice(at + 1).trim();
  }
  return { map, ignore: mine(options.ignore, '--ignore'), without: mine(options.without, '--without') };
}

export async function readHistoryFolder(options: HistoryOptions): Promise<HistoryFile[]> {
  const names = (await readdir(options.dir)).filter(name => /\.(csv|tsv)$/i.test(name)).sort();
  const files: HistoryFile[] = [];
  const problems: string[] = [];
  for (const name of names) {
    const match = name.match(/^([a-z]+)-(payments|sales|sales-direct|sales-online)\.(?:csv|tsv)$/i);
    const locationId = LOCATION_IDS.find(id => id.toLowerCase() === match?.[1].toLowerCase());
    if (!match || !locationId) { problems.push(`${name}: the name is not <school>-payments.csv, -sales.csv, -sales-direct.csv, or -sales-online.csv.`); continue; }
    const source = KINDS[match[2].toLowerCase()];
    try {
      files.push(readHistoryFile({ text: await readFile(join(options.dir, name), 'utf8'), locationId, source, exportedOn: options.exportedOn, ...choicesFor(options, source) }));
    } catch (err) {
      if (!(err instanceof HeaderProblem)) throw err;
      problems.push(`${name}:\n  ${err.message.replace(/\n/g, '\n  ')}`);
    }
  }
  for (const school of new Set(files.map(file => file.locationId))) {
    const has = (source: HistorySource) => files.some(file => file.locationId === school && file.source === source);
    if (has('sales') && (has('sales_direct') || has('sales_online'))) problems.push(`${school}: use one Sales file, or the Direct and Online ones, not both.`);
  }
  if (!files.length && !problems.length) problems.push('No files were found.');
  if (problems.length) {
    throw new HistoryProblem(`Stopped. Nothing was read into the CRM.\n\n${problems.join('\n\n')}\n\nFields for payments: ${fieldNames('payments').join(', ')}\nFields for sales: ${fieldNames('sales').join(', ')}\nUse --map, --ignore, or --without to say what a column is.`);
  }
  return files;
}

const usd = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** What is in the files, to check against GymDesk's own screens before anything is loaded. */
export function describeFiles(files: HistoryFile[]): string {
  const lines: string[] = [];
  for (const file of files) {
    const kinds = new Map<string, { n: number; cents: number; back: number }>();
    for (const row of file.rows) {
      const kind = kinds.get(row.status) || { n: 0, cents: 0, back: 0 };
      kinds.set(row.status, { n: kind.n + 1, cents: kind.cents + row.totalCents, back: kind.back + (row.refundedCents || 0) });
    }
    const last = file.rows.reduce((day, row) => (row.paidOn > day ? row.paidOn : day), '');
    lines.push(`${locationLabel(file.locationId)} ${file.source.replace('_', ' ')}: ${file.rows.length} ${file.source === 'payments' ? 'payments' : 'orders'}, ${file.firstOn || 'no days'} to ${last || 'no days'}. Complete through ${file.completeThrough}.`);
    lines.push(`  Columns: ${file.columns.map(column => `${column.header} = ${column.field}`).join(', ')}`);
    for (const [status, kind] of [...kinds].sort((a, b) => b[1].n - a[1].n)) lines.push(`  ${status}: ${kind.n}, ${usd(kind.cents)}${kind.back ? `, given back ${usd(kind.back)}` : ''}`);
    const blank = (of: (row: HistoryFile['rows'][number]) => string) => file.rows.filter(row => !of(row)).length;
    lines.push(`  No member number: ${blank(row => row.memberId)}. No transaction number: ${blank(row => row.txnRef)}. No payment method: ${blank(row => row.methodLabel)}.`);
    if (file.notDue) lines.push(`  Not due yet, so left out: ${file.notDue}`);
    if (file.source !== 'payments') lines.push(`  Items: ${file.rows.reduce((n, row) => n + row.sale!.items.length, 0)}`);
    if (file.notLoaded.length) lines.push(`  NOT READ: ${file.notLoaded.length}. ${file.notLoaded.slice(0, 50).map(bad => `Row ${bad.row}: ${bad.reason}`).join('. ')}.`);
  }
  return lines.join('\n');
}

/** Everything the SQL files do, on one connection. The caller owns the transaction. */
export async function applyHistory(client: Sql, files: HistoryFile[]): Promise<void> {
  await client.query(`set local standard_conforming_strings = on`);
  const order: HistorySource[] = ['payments', 'sales', 'sales_direct', 'sales_online'];
  for (const file of [...files].sort((a, b) => a.locationId.localeCompare(b.locationId) || order.indexOf(a.source) - order.indexOf(b.source))) {
    for (const body of stageSql(file)) await client.query(body);
    await client.query(mergeSql(file));
  }
}

const reach = (part: HistoryPart | null) => (part ? `from ${part.from || 'no day'}${part.earlier ? `, and the CRM has ${part.earlier} from before that` : ''}` : 'not loaded');

function describeReport(schools: Awaited<ReturnType<typeof historySchools>>, report: HistoryReport): { counts: string; lists: string } {
  const off = report.months.filter(month => !month.same);
  const counts = [
    ...schools.map(school => `${locationLabel(school.locationId)}: ${school.completeThrough ? `complete through ${school.completeThrough}` : 'not complete'} (payments ${reach(school.payments)}; shop sales ${reach(school.shop)})`),
    `Months that match: ${report.months.length - off.length} of ${report.months.length}`,
    ...['gymdesk_only', 'crm_only', 'other_person', 'different', 'old_shop_row'].map(problem => `${problem}: ${report.differences.filter(row => row.problem === problem).length}`),
    `Nobody attached: ${report.unattachedCount}`,
    `Students here now with no payment: ${report.noPaymentCount}`,
  ].join('\n');
  const lists = [
    'MONTHS (GymDesk, then the CRM)', ...report.months.map(row => [row.same ? 'same' : 'NOT THE SAME', row.locationId, row.list, row.month, row.kind, row.gymdeskCount, usd(row.gymdeskCents), usd(row.gymdeskRefundedCents), row.crmCount, usd(row.crmCents), usd(row.crmRefundedCents)].join('\t')),
    '', `DIFFERENCES (${report.differenceCount})`, ...report.differences.map(row => [row.problem, row.locationId, row.list, row.day, row.name, row.invoice, row.transactionId, row.status, usd(row.cents), row.crmStatus ?? '', row.crmCents == null ? '' : usd(row.crmCents)].join('\t')),
    '', `NOBODY ATTACHED (${report.unattachedCount})`, ...report.unattached.map(row => [row.locationId, row.list, row.day, row.name, row.invoice, row.transactionId, row.status, usd(row.cents)].join('\t')),
    '', `STUDENTS HERE NOW WITH NO PAYMENT (${report.noPaymentCount})`, ...report.noPayment.map(row => [row.locationId, row.name, row.status, row.familyPaid ? 'someone else in the family has paid' : ''].join('\t')), '',
  ].join('\n');
  return { counts, lists };
}

export async function runHistory(options: HistoryOptions, pool: SqlPool | null): Promise<string> {
  const files = await readHistoryFolder(options);
  const out = [describeFiles(files)];
  const unread = files.reduce((n, file) => n + file.notLoaded.length, 0);
  if (unread && !options.allowUnread) {
    if (options.sqlOut || options.compare || options.commit) throw new HistoryProblem(`${out[0]}\n\nStopped. ${unread} rows cannot be read. Fix the files, or add --allow-unread to go on without those rows. Nothing was written.`);
    out.push(`${unread} rows cannot be read. Writing SQL or loading needs --allow-unread, or a fixed file.`);
  }
  if (options.sqlOut) {
    await mkdir(options.sqlOut, { recursive: true, mode: 0o700 });
    if ((await readdir(options.sqlOut)).length) throw new HistoryProblem(`${options.sqlOut} is not empty. Use a new folder, so old files are not run by mistake.`);
    await chmod(options.sqlOut, 0o700);
    const sql = historySqlFiles(files);
    for (const file of sql) await writeFile(join(options.sqlOut, file.name), file.body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    out.push(`Wrote ${sql.length} SQL files to ${options.sqlOut}. Run them in order. The last one only reads.`);
  }
  if (options.compare || options.commit) {
    if (!pool) throw new HistoryProblem('No test database was given.');
    const client = await pool.connect();
    try {
      await client.query('begin');
      await applyHistory(client, files);
      const schools = [...new Set(files.map(file => file.locationId))];
      const report = describeReport(await historySchools(client, schools), await historyReport(client, schools));
      out.push(report.counts);
      if (options.reportOut) {
        await writeFile(options.reportOut, report.lists, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        out.push(`The lists are in ${options.reportOut}.`);
      }
      await client.query(options.commit ? 'commit' : 'rollback');
    } catch (err) {
      try { await client.query('rollback'); } catch { /* the original error is the one to throw */ }
      throw err;
    } finally {
      client.release?.();
    }
    out.push(options.commit ? 'Saved in the test database.' : 'Undone. The test database is as it was.');
  }
  return out.join('\n\n');
}
