import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffMigrations, migrationsDir } from '../src/migrate.ts';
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
    newDuplicateMigrationFiles([...names, '901_one.sql', '901_two.sql']),
    ['901_one.sql', '901_two.sql'],
  );
  assert.deepEqual(newDuplicateMigrationFiles([...names, '900_unique_number.sql']), []);
});

test('the website handoff migration is 130 so a recorded 129 still applies it', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('130_website_handoff.sql'), true);
  assert.equal(names.includes('129_website_handoff.sql'), false);
  assert.deepEqual(names.filter(name => name.startsWith('129_')), ['129_due_line_method_fallback.sql']);
  const recorded = names.filter(name => name !== '130_website_handoff.sql');
  const diff = diffMigrations(names, recorded);
  assert.deepEqual(diff.pending, ['130_website_handoff.sql']);
  assert.deepEqual(diff.unknownApplied, []);
});

test('retention radar is migration 152 and card rescue is 151', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('152_retention_radar.sql'), true);
  assert.equal(names.includes('151_declined_card_rescue.sql'), true);
});

test('registrations occurrence uniqueness is migration 153', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('153_registrations_occurrence_unique.sql'), true);
});

test('booking settings GymDesk parity is migration 155', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('155_booking_settings_gymdesk_parity.sql'), true);
  assert.equal(names.includes('154_membership_holds_proration.sql'), true);
});

test('Go Ninja party hardening is migration 156', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('156_goninja_party_hardening.sql'), true);
  assert.equal(names.includes('155_goninja_party_hardening.sql'), false);
});

test('Go Ninja party templates and cancel fix is migration 157', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('157_goninja_party_templates_and_cancel_fix.sql'), true);
});

test('Go Ninja party perks and invite link is migration 158', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('158_goninja_party_perks_and_invite_link.sql'), true);
});

test('events all_schools visibility is migration 159', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('159_events_all_schools.sql'), true);
  const sql = readFileSync(join(migrationsDir, '159_events_all_schools.sql'), 'utf8');
  assert.match(sql, /add column if not exists all_schools boolean not null default false/);
  assert.doesNotMatch(sql, /drop constraint/i);
});

test('historical former-member cancel dates are migration 160', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('160_historical_dates.sql'), true);
  const sql = readFileSync(join(migrationsDir, '160_historical_dates.sql'), 'utf8');
  assert.match(sql, /add column if not exists canceled_on date/);
});

test('private lesson instructors are migration 161', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('161_private_lessons_instructors.sql'), true);
  const sql = readFileSync(join(migrationsDir, '161_private_lessons_instructors.sql'), 'utf8');
  assert.match(sql, /create table if not exists private_lesson_instructors/);
  assert.match(sql, /staff_user_id uuid null references staff_users/);
  assert.match(sql, /add column if not exists instructor_id uuid/);
  assert.match(sql, /events_instructor_id_idx/);
  assert.match(sql, /maya-moh/);
  assert.match(sql, /chase-moh/);
  assert.match(sql, /carsten-cable/);
  assert.match(sql, /tarik-murrell/);
  assert.match(sql, /ash-mouille/);
  assert.match(sql, /griffin-phelps/);
  assert.match(sql, /on conflict \(slug\) do nothing/);
  assert.match(sql, /name ilike '%private lesson%'/);
});

test('black belt tournaments and tracker fields are migration 163', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('163_black_belt_tournaments_and_fields.sql'), true);
  const sql = readFileSync(join(migrationsDir, '163_black_belt_tournaments_and_fields.sql'), 'utf8');
  assert.match(sql, /add column if not exists classes_done integer not null default 0/);
  assert.match(sql, /add column if not exists registered boolean not null default false/);
  assert.match(sql, /add column if not exists approved boolean not null default false/);
  assert.match(sql, /add column if not exists tag text/);
  assert.match(sql, /add column if not exists test_date date/);
  assert.match(sql, /create table if not exists black_belt_tournaments/);
  assert.match(sql, /black_belt_tournaments_member_firebase_uidx/);
  assert.match(sql, /where firebase_key is not null/);
  assert.match(sql, /black_belt_tournaments_member_date_idx/);
  assert.match(sql, /where superseded_at is null/);
  assert.match(sql, /do not apply/i);
  assert.equal(sql.includes('delete from'), false);
  assert.equal(/update degree_requirements/i.test(sql), false);
});

test('untagged Scrapbook photos are migration 162', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('162_member_photos_untagged.sql'), true);
  const sql = readFileSync(join(migrationsDir, '162_member_photos_untagged.sql'), 'utf8');
  assert.match(sql, /alter table member_photos alter column context_type drop not null/);
  assert.match(sql, /context_type is null/);
  assert.match(sql, /context_type in \('event', 'tournament', 'belt_test', 'class'\)/);
  assert.match(sql, /context_type = 'class' and session_id is not null/);
  assert.match(sql, /context_type = 'belt_test' and \(testing_event_id is not null or event_id is not null\)/);
});

test('Billing sales tax settings are migration 164', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('164_sales_tax_settings.sql'), true);
  const sql = readFileSync(join(migrationsDir, '164_sales_tax_settings.sql'), 'utf8');
  assert.match(sql, /create table if not exists sales_tax_settings/);
  assert.match(sql, /rate_milli integer not null default 0/);
  assert.match(sql, /rate_milli >= 0 and rate_milli <= 20000/);
  assert.match(sql, /tuition_on boolean not null default false/);
  assert.match(sql, /proshop_on boolean not null default true/);
  assert.match(sql, /alter table sales_tax_settings enable row level security/);
  assert.match(sql, /do not apply/i);
  assert.equal(sql.includes('delete from'), false);
});

test('manual payments are migration 165 and recurring billing runs are 166', () => {
  const names = sqlNames(migrationsDir);
  assert.equal(names.includes('165_manual_payments.sql'), true);
  assert.equal(names.includes('166_recurring_billing_runs.sql'), true);
  const sql = readFileSync(join(migrationsDir, '166_recurring_billing_runs.sql'), 'utf8');
  assert.match(sql, /create table if not exists recurring_billing_config/);
  assert.match(sql, /enabled boolean not null default false/);
  assert.match(sql, /dry_run boolean not null default true/);
  assert.match(sql, /unique \(schedule_id, bill_date\)/);
  assert.match(sql, /do not apply/i);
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
