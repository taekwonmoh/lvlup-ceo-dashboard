/**
 * Fail when a pull request adds a call/text link scheme, a card-like number,
 * or an ATA-number-shaped value. Scans added diff lines only, so older fixtures
 * stay put. No secrets. Forbidden examples are assembled in tests.
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SKIP = /(^|\/)(package-lock\.json|.*\.lock)$/;
const LINK = new RegExp('\\b(?:' + ['t', 'e', 'l'].join('') + '|' + ['s', 'm', 's'].join('') + '):', 'i');

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function sampleAta(num: string): boolean {
  if (/^(\d)\1+$/.test(num)) return true;
  return num === '1234567' || num === '12345678' || num === '123456789' || num === '1234567890';
}

/** Reasons a single added line should fail the check. Empty when the line is fine. */
export function lineFindings(line: string): string[] {
  const found: string[] = [];
  if (LINK.test(line)) found.push('tel-or-sms-link');

  const compact = line.match(/\d{13,19}/g) || [];
  for (const run of compact) {
    if (luhn(run)) {
      found.push('card-like-number');
      break;
    }
  }
  if (!found.includes('card-like-number')) {
    const grouped = line.match(/\b(?:\d{4}[ -]){3}\d{3,7}\b/g) || [];
    for (const group of grouped) {
      const digits = group.replace(/\D/g, '');
      if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) {
        found.push('card-like-number');
        break;
      }
    }
  }

  if (/\bata\b/i.test(line)) {
    const nums = line.match(/\b\d{7,10}\b/g) || [];
    if (nums.some(num => !sampleAta(num))) found.push('ata-number');
  }
  return found;
}

export function findingsInDiff(diffText: string): string[] {
  const problems: string[] = [];
  let file = '';
  let next = 1;
  for (const raw of String(diffText || '').split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const match = raw.match(/ b\/(.+)$/);
      file = match ? match[1] : '';
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('\\')) continue;
    if (raw.startsWith('-')) continue;
    const added = raw.startsWith('+');
    const line = added ? raw.slice(1) : raw;
    if (added && file && !SKIP.test(file)) {
      const reasons = lineFindings(line);
      if (reasons.length) problems.push(`${file}:${next} ${reasons.join(', ')}`);
    }
    if (!raw.startsWith('-')) next += 1;
  }
  return problems;
}

function main() {
  const base = String(process.env.SCAN_BASE || '').trim();
  if (!base || /^0+$/.test(base)) {
    console.log('No base commit to compare. Sensitive-addition scan skipped.');
    return;
  }
  let diff = '';
  try {
    diff = execFileSync('git', ['diff', '-U0', `${base}...HEAD`], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    console.error('Could not read the pull request diff.');
    process.exit(1);
  }
  const problems = findingsInDiff(diff);
  if (!problems.length) {
    console.log('Sensitive-addition scan passed.');
    return;
  }
  const schemes = ['t', 'e', 'l'].join('') + ':/' + ['s', 'm', 's'].join('') + ':';
  console.error(`This pull request adds a ${schemes} link, a card-like number, or an ATA-number-shaped value:`);
  for (const row of problems) console.error(row);
  process.exit(1);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) main();
