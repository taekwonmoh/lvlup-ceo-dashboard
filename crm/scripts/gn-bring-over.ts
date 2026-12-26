/**
 * Brings camps, no-school days, and Parent Night Out booked in GymDesk into the CRM, for one Go
 * Ninja location. It works offline: it reads the files and writes SQL to a private folder.
 *
 *   1. node --experimental-strip-types scripts/gn-bring-over.ts --location goninjaW --csv <bookings file> \
 *        [--payments <payments file>] --out <private folder> [--as-of YYYY-MM-DD]
 *      writes check.sql. Run it: it saves nothing and prints the counts and a check code.
 *   2. The same line with --code <check code> writes apply.sql. It saves only what the check showed.
 *
 * --dates-only in place of --csv makes only the 2027 camp weeks and no-school days, without children.
 * --check-only reads the file, prints the counts, and writes nothing.
 * See docs/crm/GN-BRING-OVER.md. The screen shows counts and dates, never a name.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { chicagoToday } from '../src/dates.ts';
import { bringOverSql, planBringOver, reportLines } from '../src/gn-bring-over.ts';

function inGit(folder: string): boolean {
  let at = resolve(folder);
  const missing: string[] = [];
  while (!existsSync(at)) { missing.unshift(basename(at)); at = dirname(at); }
  for (at = join(realpathSync(at), ...missing); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (dirname(at) === at) return false;
  }
}

function options(args: string[]) {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const name = args[i];
    if (name === '--check-only' || name === '--dates-only') { out[name.slice(2)] = '1'; continue; }
    if (!['--location', '--csv', '--payments', '--out', '--as-of', '--code'].includes(name) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Not understood: ' + name);
    out[name.slice(2)] = args[i += 1];
  }
  for (const name of ['location', ...(out['dates-only'] ? [] : ['csv']), ...(out['check-only'] ? [] : ['out'])]) if (!out[name]) throw new Error('Missing --' + name + '.');
  if (out['dates-only'] && (out.csv || out.payments)) throw new Error('--dates-only does not read a file. Leave out --csv and --payments.');
  return out;
}

try {
  const opt = options(process.argv.slice(2));
  if (opt.out && inGit(opt.out)) throw new Error('The --out folder is inside a git repository. Names do not belong there. Choose a private folder.');
  const read = (file: string | undefined, what: string) => { if (!file) return null; try { return readFileSync(file, 'utf8'); } catch { throw new Error('The ' + what + ' file could not be read.'); } };
  const plan = planBringOver({ locationId: opt.location, csv: read(opt.csv, 'bookings'), payments: read(opt.payments, 'payments'), asOf: opt['as-of'] || chicagoToday() });
  const lines = reportLines(plan);
  console.log(lines.join('\n'));
  if (opt['check-only']) console.log('Checked only. Nothing was written.');
  else {
    const folder = resolve(opt.out), name = opt.code ? 'apply.sql' : 'check.sql';
    const sql = bringOverSql(plan, opt.code ?? null);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    // An apply.sql from an older check must not be run by mistake.
    for (const old of ['check.sql', 'apply.sql', 'problems.txt']) if (old !== 'check.sql' || !opt.code) rmSync(join(folder, old), { force: true });
    writeFileSync(join(folder, 'problems.txt'), lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    writeFileSync(join(folder, name), sql, { mode: 0o600, flag: 'wx' });
    console.log(opt.code ? 'Wrote apply.sql. It saves only when the check code still matches.' : 'Wrote check.sql. Run it. It saves nothing. Then run this again with --code and the check code it prints.');
    console.log(name + ' holds names: keep it private, and delete it when you are done.');
  }
} catch (err) {
  console.error('STOP: ' + (err instanceof Error ? err.message : 'It did not work.'));
  process.exitCode = 1;
}
