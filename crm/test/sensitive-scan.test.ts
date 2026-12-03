import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findingsInDiff, lineFindings } from '../src/sensitive-scan.ts';

const link = ['t', 'e', 'l', ':'].join('');
const sms = ['s', 'm', 's', ':'].join('');
const card = ['4111', '1111', '1111', '1111'].join('');
const ataLine = ['A', 'T', 'A'].join('') + ' ' + ('4821' + '933');

test('added links, card numbers, and ATA-shaped values fail the scan', () => {
  assert.ok(lineFindings(`Call ${link}+000`).includes('tel-or-sms-link'));
  assert.ok(lineFindings(`Text ${sms}+000`).includes('tel-or-sms-link'));
  assert.ok(lineFindings(`pan ${card}`).includes('card-like-number'));
  assert.ok(lineFindings(ataLine).includes('ata-number'));
  assert.deepEqual(lineFindings('Sample studio. Door check-in stays off.'), []);
  assert.deepEqual(lineFindings('ata sample 1234567'), []);
});

test('only added diff lines are checked', () => {
  const diff = [
    'diff --git a/notes.txt b/notes.txt',
    '--- a/notes.txt',
    '+++ b/notes.txt',
    '@@ -1 +1,2 @@',
    `-kept ${card}`,
    `+added ${link}home`,
  ].join('\n');
  const problems = findingsInDiff(diff);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /notes\.txt:1/);
  assert.match(problems[0], /tel-or-sms-link/);
});
