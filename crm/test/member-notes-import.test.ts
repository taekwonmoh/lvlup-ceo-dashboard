/**
 * GymDesk profile notes land on member_notes, one row per member.
 * Synthetic ids only. No names, phones, or contact addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptFullExport } from '../src/gymdesk-export-adapter.ts';
import { parseMemberNotesCsv } from '../src/gymdesk-export.ts';
import { mergeMedicalNotes, parseStagingImport, type Db } from '../src/import-job.ts';
import { gymdeskNoteSourceRef, importGymdeskArchive } from '../src/mig-capture.ts';

const root = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(join(root, '../migrations/148_member_notes_import.sql'), 'utf8');
const importer = readFileSync(join(root, '../src/import-job.ts'), 'utf8');
const capture = readFileSync(join(root, '../src/mig-capture.ts'), 'utf8');
const MEMBER = '00000000-0000-4000-8000-000000000441';

test('migration 148 adds import columns and keeps staff note rules', () => {
  assert.match(sql, /add column if not exists source text not null default 'staff'/);
  assert.match(sql, /source in \('staff', 'gymdesk_import'\)/);
  assert.match(sql, /add column if not exists source_ref text/);
  assert.match(sql, /add column if not exists original_noted_on date/);
  assert.match(sql, /add column if not exists author_label text/);
  assert.match(sql, /create unique index if not exists member_notes_source_ref_uidx/);
  assert.match(sql, /where source_ref is not null/);
  assert.match(sql, /alter column noted_on drop not null/);
  assert.equal(/create policy/i.test(sql), false);
  assert.equal(/drop policy/i.test(sql), false);
  assert.equal(/enforce_pinned_note_cap/i.test(sql), false);
  assert.equal(/drop trigger/i.test(sql), false);
});

test('a profile Notes cell stays one note and does not borrow the join date', () => {
  const members = [
    'Member ID,First Name,Last Name,Status,Type,Joined,Notes,Location',
    '90008411,A,Sample,Active,Member,1/2/2024,"Line one',
    '',
    'Line three",Waunakee',
  ].join('\n');
  const adapted = adaptFullExport([{ name: 'members-active.csv', text: members }], 'waunakee', '2026-12-17');
  assert.ok(!('error' in adapted));
  if ('error' in adapted) return;
  const parsed = parseMemberNotesCsv(adapted.notesCsv);
  assert.equal(parsed.rejected.length, 0);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].body, 'Line one\n\nLine three');
  assert.equal(parsed.rows[0].notedOn, '');
  assert.equal(parsed.rows[0].author, 'GymDesk import');
  assert.equal(adapted.notesCsv.includes('2024-01-02'), false);
  assert.equal(adapted.notesCsv.includes('1/2/2024'), false);
});

test('Go Ninja visitors.csv and leads.csv are read, and visitor notes stay one cell', () => {
  const visitors = [
    'Member ID,First Name,Last Name,Status,Type,Notes',
    '90008421,A,Sample,Active,Visitor,"Came by',
    '',
    'Asked about class"',
  ].join('\n');
  const leads = [
    'ID,First Name,Last Name,Email,Status',
    '90008431,B,Sample,b@example.test,New',
  ].join('\n');
  const adapted = adaptFullExport([
    { name: 'visitors.csv', text: visitors },
    { name: 'leads.csv', text: leads },
  ], 'goninjaW', '2026-12-17');
  assert.ok(!('error' in adapted));
  if ('error' in adapted) return;
  assert.equal(adapted.sourceRows['visitors.csv'], 1);
  assert.equal(adapted.sourceRows['leads.csv'], 1);
  const notes = parseMemberNotesCsv(adapted.notesCsv);
  assert.equal(notes.rows.length, 1);
  assert.equal(notes.rows[0].memberId, '90008421');
  assert.equal(notes.rows[0].body, 'Came by\n\nAsked about class');
  assert.equal(notes.rows[0].notedOn, '');
  assert.match(adapted.leadsCsv, /90008431/);
  assert.equal(adapted.leadsCsv.includes('no-target'), false);
});

test('Verona restrictions fill medical notes only when staff have not written one', () => {
  const parsed = parseStagingImport([
    'member id,first name,last name,email,location,status,restrictions or allergies',
    '90008461,A,Sample,a@example.test,Verona,active,Peanuts',
  ].join('\n'));
  assert.equal(parsed.members[0]?.restrictions, 'Peanuts');
  assert.equal(mergeMedicalNotes(null, 'Peanuts'), 'Peanuts');
  assert.equal(mergeMedicalNotes('', '  Peanuts  '), 'Peanuts');
  assert.equal(mergeMedicalNotes('Staff wrote this', 'Peanuts'), 'Staff wrote this');
  assert.equal(mergeMedicalNotes('Staff wrote this', ''), 'Staff wrote this');
  assert.equal(mergeMedicalNotes(null, ''), null);
  assert.match(importer, /medical_notes = case/);
  assert.match(importer, /when coalesce\(btrim\(medical_notes\), ''\) <> '' then medical_notes/);
});

test('re-import updates the same profile note and leaves the staff note alone', async () => {
  const live = new Map<string, { body: string; notedOn: string | null; source: string }>();
  live.set('staff-note', { body: 'Staff wrote this', notedOn: null, source: 'staff' });
  const db: Db = {
    async query(sqlText: string, params: unknown[] = []) {
      const q = sqlText.toLowerCase();
      if (q.includes('firebase_student_key')) {
        return { rows: [{ id: MEMBER }], rowCount: 1 };
      }
      if (q.includes('insert into member_notes')) {
        const ref = String(params[2]);
        assert.equal(ref, gymdeskNoteSourceRef('90008441'));
        assert.equal(params[0], MEMBER);
        live.set(ref, {
          body: String(params[1]),
          notedOn: params[3] == null || params[3] === '' ? null : String(params[3]),
          source: 'gymdesk_import',
        });
        return { rows: [], rowCount: 1 };
      }
      if (q.includes('distinct on (gymdesk_member_id)')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  };
  const member = {
    memberId: '90008441',
    locationId: 'verona',
    status: 'active' as const,
    firstName: 'A',
    lastName: 'Sample',
    email: '',
    plan: '',
    joined: '2024-01-02',
  };
  const note = (body: string, date = '') => parseMemberNotesCsv([
    'member_id,date,note,author,location',
    `90008441,${date},"${body.replace(/"/g, '""')}",GymDesk import,Verona`,
  ].join('\n')).rows;
  const firstBody = 'Line one\n\nLine three';
  const once = await importGymdeskArchive(db, { members: [member], notes: note(firstBody) });
  assert.equal(once.notes, 1);
  assert.equal(live.get('gymdesk:90008441')?.body, firstBody);
  assert.equal(live.get('gymdesk:90008441')?.notedOn, null);
  assert.equal(live.get('staff-note')?.body, 'Staff wrote this');
  const edited = 'Line one\n\nBring a water bottle';
  const again = await importGymdeskArchive(db, { members: [member], notes: note(edited) });
  assert.equal(again.notes, 1);
  assert.equal(live.size, 2);
  assert.equal(live.get('gymdesk:90008441')?.body, edited);
  assert.equal(live.get('staff-note')?.body, 'Staff wrote this');
  const dated = await importGymdeskArchive(db, { members: [member], notes: note(edited, '2026-12-09') });
  assert.equal(dated.notes, 1);
  assert.equal(live.get('gymdesk:90008441')?.notedOn, '2026-12-09');
  assert.equal([...live.keys()].filter(key => key.startsWith('gymdesk:')).length, 1);
  assert.match(capture, /'GymDesk import'/);
  assert.match(capture, /where member_notes\.source = 'gymdesk_import'/);
});

test('backfill promotes a linked archive note without copying a join date', async () => {
  const writes: unknown[][] = [];
  const db: Db = {
    async query(sqlText: string, params: unknown[] = []) {
      const q = sqlText.toLowerCase();
      if (q.includes('distinct on (gymdesk_member_id)')) {
        return {
          rows: [{
            member_id: MEMBER,
            gymdesk_member_id: '90008451',
            body: 'Archive note',
            noted_on: '2024-01-02',
          }],
          rowCount: 1,
        };
      }
      if (q.includes('insert into member_notes')) {
        writes.push(params);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  await importGymdeskArchive(db, { members: [], notes: [] });
  await importGymdeskArchive(db, { members: [], notes: [] });
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map(row => row[2]), ['gymdesk:90008451', 'gymdesk:90008451']);
  assert.equal(writes[0][1], 'Archive note');
  assert.equal(writes[0][3], null);
  assert.match(String(writes[0][2]), /^gymdesk:/);
  assert.equal(String(writes[0][2]).includes('note:'), false);
});
