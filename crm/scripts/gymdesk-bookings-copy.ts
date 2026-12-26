/**
 * The last copy of class bookings from GymDesk, for the four LVLUP schools. It works offline: it
 * reads the bookings files and writes SQL to a private folder. Nothing is sent or charged.
 *
 *   node --experimental-strip-types scripts/gymdesk-bookings-copy.ts \
 *     --waunakee <csv> --eastmad <csv> --verona <csv> --deforest <csv> \
 *     --from YYYY-MM-DD --through YYYY-MM-DD --out <private folder> [--code <code from check.sql>] [--many-canceled]
 *
 * Without --code it writes check.sql. With it, apply.sql and undo.sql.
 * See docs/crm/GYMDESK-BOOKINGS-COPY.md. The screen shows counts and line numbers, never a name.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { COPY_SCHOOLS, copySql, fileReport, planBookingsCopy, undoSql, type CopySchool } from '../src/gymdesk-bookings-copy.ts';

function inGit(folder: string): boolean {
  let at = resolve(folder);
  const missing: string[] = [];
  while (!existsSync(at)) { missing.unshift(basename(at)); at = dirname(at); }
  for (at = join(realpathSync(at), ...missing); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (dirname(at) === at) return false;
  }
}

function options(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const name = args[i].replace(/^--/, '');
    if (args[i] === '--many-canceled') { out[name] = '1'; continue; }
    if (!args[i].startsWith('--') || ![...COPY_SCHOOLS, 'from', 'through', 'out', 'code'].includes(name) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Not understood: ' + args[i]);
    out[name] = args[i += 1];
  }
  for (const name of ['from', 'through', 'out']) if (!out[name]) throw new Error('Missing --' + name + '.');
  return out;
}

try {
  const opt = options(process.argv.slice(2));
  if (inGit(opt.out)) throw new Error('The --out folder is inside a git repository. Choose a private folder.');
  const files: Partial<Record<CopySchool, string>> = {};
  let madeAt = Date.now();
  for (const loc of COPY_SCHOOLS) {
    if (!opt[loc]) continue;
    try { files[loc] = readFileSync(opt[loc], 'utf8'); madeAt = Math.min(madeAt, statSync(opt[loc]).mtimeMs); } catch { throw new Error(`The ${loc} file could not be read.`); }
  }
  const plan = planBookingsCopy({ from: opt.from, through: opt.through, madeAt: new Date(madeAt).toISOString(), files });
  const lines = fileReport(plan);
  const manyCanceled = Boolean(opt['many-canceled']);
  const write: [string, string][] = opt.code
    ? [['apply.sql', copySql(plan, { code: opt.code, manyCanceled })], ['undo.sql', undoSql(plan)]]
    : [['check.sql', copySql(plan, { manyCanceled })], ['files.txt', lines.join('\n') + '\n']];
  const folder = resolve(opt.out);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  for (const [name, text] of write) {
    rmSync(join(folder, name), { force: true });
    writeFileSync(join(folder, name), text, { mode: 0o600, flag: 'wx' });
  }
  console.log(lines.join('\n'));
  const left = COPY_SCHOOLS.filter(loc => !files[loc]);
  if (left.length) console.log('No file, so nothing happens there: ' + left.join(', '));
  console.log('Wrote ' + write.map(([name]) => name).join(' and ') + '. Keep the folder private, and delete it when you are done.');
} catch (err) {
  console.error('STOP: ' + (err instanceof Error ? err.message : 'It did not work.'));
  process.exitCode = 1;
}
