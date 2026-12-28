/**
 * The payment code reads who a camp payment is for (gn-owed.ts), and the party and camp pages take
 * payments. When the payment code imports a page, that is a circle: the file that is loaded first
 * finds words of another one that are not there yet, and then nothing starts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const SRC = new URL('../src/', import.meta.url).pathname;
const links = new Map<string, string[]>();
function linksOf(file: string): string[] {
  if (!links.has(file)) {
    links.set(file, [...readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+'(\.[^']+\.ts)'/gm)].map(row => join(dirname(file), row[1])).filter(existsSync));
  }
  return links.get(file)!;
}
/** The way from one file to another, or null. */
function way(from: string, to: string): string | null {
  const ways = [[from]], seen = new Set([from]);
  for (const now of ways) {
    for (const next of linksOf(now[now.length - 1])) {
      if (next === to) return [...now, next].map(file => file.slice(SRC.length)).join(' > ');
      if (!seen.has(next)) { seen.add(next); ways.push([...now, next]); }
    }
  }
  return null;
}

test('the payment code never imports a page of the parties or the camps', () => {
  const pages = readdirSync(SRC).filter(name => /^(gn|party)-.*\.ts$/.test(name) && !/^(gn-(owed|paid|access|words)|party-words)\.ts$/.test(name));
  assert.ok(pages.length > 15);
  for (const money of ['money-back.ts', 'gn-owed.ts', 'gn-paid.ts']) {
    for (const page of pages) assert.equal(way(SRC + money, SRC + page), null);
  }
  assert.match(String(way(SRC + 'gn-prices.ts', SRC + 'gn-owed.ts')), /money-back\.ts > gn-owed\.ts$/, 'the other way is fine, and it is found');
});
