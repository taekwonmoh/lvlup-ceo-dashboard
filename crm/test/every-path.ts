import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const crm = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every /v1 path written anywhere in the source or the API document, with real-looking ids. */
export function everyPath(id = '00000000-0000-4000-8000-000000000001'): string[] {
  const files = ['src', 'worker/src', 'ui'].flatMap(dir => readdirSync(join(crm, dir)).filter(f => /\.(ts|js)$/.test(f)).map(f => join(crm, dir, f)));
  const found = new Set<string>();
  for (const file of files) for (const m of readFileSync(file, 'utf8').matchAll(/\/v1(?:\/(?:[a-z0-9-]+|:[A-Za-z]+|\{[A-Za-z]+\}|\$\{[A-Za-z.]+\}))+/g)) found.add(m[0]);
  for (const m of readFileSync(join(crm, '../docs/crm/api/openapi.yaml'), 'utf8').matchAll(/^ {2}(\/[^:\s]+):/gm)) found.add('/v1' + m[1]);
  return [...found].map(path => path.replace(/:[A-Za-z]+|\$?\{[A-Za-z.]+\}/g, id)).sort();
}
