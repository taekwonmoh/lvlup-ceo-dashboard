import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FLAG = /\b([A-Z][A-Z0-9_]*_ENABLED)\b/g;

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'test') continue;
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else if (name.endsWith('.ts')) out.push(path);
  }
}

function flagsReadInCode(): string[] {
  const files: string[] = [];
  walk(join(root, 'src'), files);
  walk(join(root, 'worker'), files);
  const found = new Set<string>();
  for (const path of files) {
    const text = readFileSync(path, 'utf8');
    for (const match of text.matchAll(FLAG)) found.add(match[1]);
  }
  return [...found].sort();
}

function varsOf(path: string): Record<string, string> {
  const raw = readFileSync(path, 'utf8');
  const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const config = JSON.parse(stripped) as { vars: Record<string, string> };
  assert.equal(/postgres(?:ql)?:\/\//i.test(raw), false);
  return config.vars;
}

test('every enabled flag read in code is off in both worker configs', () => {
  const flags = flagsReadInCode();
  assert.ok(flags.includes('CLASS_SCHEDULER_ENABLED'));
  assert.ok(flags.includes('WAIVER_ENFORCEMENT_ENABLED'));
  assert.ok(flags.includes('PROFILE_EDIT_ENABLED'));
  assert.ok(flags.includes('MEMBER_SELF_EDIT_ENABLED'));
  const sandbox = varsOf(join(root, 'worker/wrangler.jsonc'));
  const example = varsOf(join(root, 'worker/wrangler.production.jsonc.example'));
  for (const flag of flags) {
    assert.equal(sandbox[flag], '0', `sandbox ${flag}`);
    assert.equal(example[flag], '0', `example ${flag}`);
  }
  for (const key of Object.keys(sandbox)) {
    assert.equal(Object.prototype.hasOwnProperty.call(example, key), true, `example missing ${key}`);
    if (key === 'CRM_PARKED') continue;
    assert.equal(example[key], sandbox[key], key);
  }
  assert.equal(sandbox.CRM_PARKED, '0');
  assert.equal(example.CRM_PARKED, '1');
  assert.equal(sandbox.AUTHORIZENET_MODE, 'sandbox');
  assert.equal(example.AUTHORIZENET_MODE, 'sandbox');
  assert.equal(sandbox.CRM_ALLOW_LOCAL_TOKENS, '0');
  assert.equal(example.CRM_ALLOW_LOCAL_TOKENS, '0');
});
