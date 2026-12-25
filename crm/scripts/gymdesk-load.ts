/**
 * Load a GymDesk export into a test-copy database.
 * Dry-run unless --commit. Connection string: CRM_TEST_DATABASE_URL only.
 * Prints counts. Does not print the connection string or row contents.
 *
 * Billing frequency comes from `billing_frequency` (also `frequency`) on the
 * members file or the billing-schedules file. That value is stored on the
 * membership. A missing frequency is not rewritten to every 4 weeks by plan name.
 * Blank GymDesk member ids are counted and listed by source row.
 *
 * `--refresh` upserts GymDesk history by school and source id and reconciles
 * payments, bookings, check-ins, leads, and pro shop sales. A dry run reads
 * the test database and prints inserted, updated, and removed counts, then
 * rolls back. It does not charge and it does not delete CRM-native rows.
 *
 * A load that would put GymDesk's own price back where a rate file set one is refused.
 * Pass the same rate files again, or `--plain-prices` when that is really wanted.
 *
 * `--exported-on` is the day the files were downloaded. Give it on every load near a school's
 * billing start. The CRM charges nobody there until files made on the start date or later are
 * loaded, and a small school with no payment that week can only be cleared this way.
 *
 * `--payment-rows-checked N` says somebody looked up every payment row that could not be loaded.
 * N is the number in the report. Without it a load that left payment rows out proves nothing about
 * that school's payments, and the CRM charges nobody there because of it.
 *
 * Each of the six schools drafts on its own Authorize.net account
 * (`MERCHANT_ROUTES`). Go Ninja Waunakee is `goninja_waunakee`. Go Ninja Verona
 * is `goninja_verona`. The load stores that account id; it does not charge.
 */
import { pathToFileURL } from 'node:url';
import { executeGymdeskLoad, type LoadTier } from '../src/gymdesk-load-run.ts';

function arg(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  if (index < 0) return '';
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return '';
  return value;
}

function unknownArg(argv: string[]): boolean {
  const known = new Set([
    '--dir', '--manifest', '--tier', '--expect-host', '--commit', '--school', '--layout',
    '--overrides', '--rates-final', '--rates-live', '--crosswalk', '--reject-file', '--expect-counts',
    '--recurring', '--rank-map', '--dry-run', '--refresh', '--plain-prices', '--exported-on', '--payment-rows-checked',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    if (!known.has(token)) return true;
    if (token !== '--commit' && token !== '--dry-run' && token !== '--refresh' && token !== '--plain-prices') i += 1;
  }
  return false;
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (unknownArg(argv)) {
    console.error('unknown argument');
    return 1;
  }
  const tier = arg(argv, '--tier');
  if (tier !== 'parked' && tier !== 'full') {
    console.error('tier must be parked or full');
    return 1;
  }
  const dir = arg(argv, '--dir');
  const manifestPath = arg(argv, '--manifest');
  if (!dir || !manifestPath) {
    console.error('dir and manifest are required');
    return 1;
  }
  if (argv.includes('--commit') && argv.includes('--dry-run')) {
    console.error('dry-run and commit cannot both be set');
    return 1;
  }
  const commit = argv.includes('--commit');
  const layout = arg(argv, '--layout');
  if (layout && layout !== 'flat' && layout !== 'full-export') {
    console.error('layout must be flat or full-export');
    return 1;
  }
  const result = await executeGymdeskLoad({
    dir,
    manifestPath,
    tier: tier as LoadTier,
    commit,
    expectHost: arg(argv, '--expect-host'),
    databaseUrl: commit || argv.includes('--refresh') ? String(env.CRM_TEST_DATABASE_URL || '') : '',
    refresh: argv.includes('--refresh'),
    plainPrices: argv.includes('--plain-prices'),
    exportedOn: arg(argv, '--exported-on'),
    paymentRowsChecked: arg(argv, '--payment-rows-checked'),
    layout: layout === 'full-export' || layout === 'flat' ? layout : undefined,
    school: arg(argv, '--school'),
    overridesPath: arg(argv, '--overrides'),
    ratesFinalPath: arg(argv, '--rates-final'),
    ratesLivePath: arg(argv, '--rates-live'),
    crosswalkPath: arg(argv, '--crosswalk'),
    rejectPath: arg(argv, '--reject-file'),
    expectCountsPath: arg(argv, '--expect-counts'),
    loadConfirm: String(env.LOAD_CONFIRM || ''),
    recurringPath: arg(argv, '--recurring'),
    rankMapPath: arg(argv, '--rank-map'),
  });
  if (result.code === 0) console.log(result.text.trimEnd());
  else console.error(result.text.trimEnd());
  return result.code;
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }).catch(() => {
    console.error('load failed');
    process.exitCode = 1;
  });
}
