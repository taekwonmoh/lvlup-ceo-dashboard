/**
 * Brings birthday parties booked in GymDesk into the CRM, for one Go Ninja location. It works
 * offline: it reads two files and writes SQL to a private folder. Nothing is sent or charged.
 *
 *   node --experimental-strip-types scripts/party-bring-over.ts --location goninjaW --csv <file> \
 *     --times <times.json> --parties <how many GymDesk shows> --out <private folder> [--as-of YYYY-MM-DD]
 *
 * With --check-only instead of --out it writes nothing, and --parties may be left out.
 *
 * See docs/crm/PARTY-BRING-OVER.md. The screen shows counts, dates, and times, never a name.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { chicagoToday } from '../src/dates.ts';
import { bringOverSql, checkCount, checkTimes, planBringOver, reportLines } from '../src/party-bring-over.ts';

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
    if (name === '--check-only') { out['check-only'] = '1'; continue; }
    if (!['--location', '--csv', '--times', '--out', '--as-of', '--parties'].includes(name) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Not understood: ' + name);
    out[name.slice(2)] = args[i += 1];
  }
  if (!out['check-only'] && !out.parties) throw new Error('Missing --parties. Count the parties of this location in the GymDesk calendar, from today on, and give the number.');
  if (out.parties && !/^\d{1,3}$/.test(out.parties)) throw new Error('--parties must be a number.');
  for (const name of ['location', 'csv', 'times', ...(out['check-only'] ? [] : ['out'])]) if (!out[name]) throw new Error('Missing --' + name + '.');
  return out;
}

try {
  const opt = options(process.argv.slice(2));
  if (opt.out && inGit(opt.out)) throw new Error('The --out folder is inside a git repository. Names do not belong there. Choose a private folder.');
  const read = (file: string, what: string) => { try { return readFileSync(file, 'utf8'); } catch { throw new Error('The ' + what + ' file could not be read.'); } };
  let raw: unknown;
  try { raw = JSON.parse(read(opt.times, 'times')); } catch (err) { throw err instanceof SyntaxError ? new Error('The times file is not JSON.') : err; }
  const plan = planBringOver({ locationId: opt.location, csv: read(opt.csv, 'registrations'), times: checkTimes(raw), asOf: opt['as-of'] || chicagoToday() });
  const lines = reportLines(plan);
  console.log(lines.join('\n'));
  if (opt.parties) checkCount(plan, Number(opt.parties));
  if (opt['check-only']) console.log('Checked only. Nothing was written.');
  else {
    const folder = resolve(opt.out);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    for (const [name, text] of [['apply.sql', bringOverSql(plan)], ['problems.txt', lines.join('\n') + '\n']]) {
      const file = join(folder, name);
      rmSync(file, { force: true });
      writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
    }
    console.log('Wrote apply.sql and problems.txt. apply.sql holds names: keep it private, and delete it when you are done.');
  }
} catch (err) {
  console.error('STOP: ' + (err instanceof Error ? err.message : 'It did not work.'));
  process.exitCode = 1;
}
