import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrationsDir } from '../src/migrate.ts';
import {
  GRANDFATHERED_DUPLICATE_FILES,
  newDuplicateMigrationFiles,
} from '../src/migration-numbers.ts';

const root = dirname(fileURLToPath(import.meta.url));
const staleDir = join(root, '../supabase/migrations');

function sqlNames(dir: string): string[] {
  return readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
}

test('crm/migrations has no new duplicate migration number', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(newDuplicateMigrationFiles(names).length, 0, newDuplicateMigrationFiles(names).join(', '));
  for (const [num, files] of Object.entries(GRANDFATHERED_DUPLICATE_FILES)) {
    for (const file of files) assert.equal(names.includes(file), true, `${file} is a grandfathered ${num} file`);
  }
});

test('a new file that reuses a migration number is rejected', () => {
  const names = sqlNames(migrationsDir);
  assert.deepEqual(newDuplicateMigrationFiles([...names, '016_another.sql']), ['016_another.sql']);
  assert.deepEqual(
    newDuplicateMigrationFiles([...names, '099_one.sql', '099_two.sql']),
    ['099_one.sql', '099_two.sql'],
  );
  assert.deepEqual(newDuplicateMigrationFiles([...names, '093_enable_rls_catchall.sql']), []);
});

test('the grandfathered duplicate groups are exactly those four numbers', () => {
  assert.deepEqual(Object.keys(GRANDFATHERED_DUPLICATE_FILES).sort(), ['016', '017', '025', '026']);
});

test('crm/supabase/migrations is marked do-not-use and is not the apply directory', () => {
  const note = readFileSync(join(staleDir, 'DO-NOT-USE.md'), 'utf8');
  assert.match(note, /do not apply/i);
  assert.match(note, /crm\/migrations/);
  assert.equal(migrationsDir.endsWith(`${join('crm', 'migrations')}`), true);
  assert.equal(migrationsDir.includes(`${join('supabase', 'migrations')}`), false);
  assert.ok(sqlNames(staleDir).length > 0);
});
