/**
 * Verify a parked test copy. Connection string: CRM_TEST_DATABASE_URL only.
 * Prints counts. Exits 1 on failure.
 */
import { pathToFileURL } from 'node:url';
import { executeParkedVerify } from '../src/parked-verify-run.ts';

function arg(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  if (index < 0) return '';
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return '';
  return value;
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const known = new Set(['--expect-host', '--health-url']);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    if (!known.has(token)) {
      console.error('unknown argument');
      return 1;
    }
    i += 1;
  }
  const result = await executeParkedVerify({
    databaseUrl: String(env.CRM_TEST_DATABASE_URL || ''),
    expectHost: arg(argv, '--expect-host'),
    healthUrl: arg(argv, '--health-url'),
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
    console.error('verify failed');
    process.exitCode = 1;
  });
}
