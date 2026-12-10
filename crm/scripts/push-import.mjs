/**
 * Push a local GymDesk mirror into the CRM Worker import endpoint.
 *
 * Reads IMPORT_DATABASE_URL (a local Postgres mirror). Never pass a Supabase
 * URL. Posts allowlisted columns only, in FK order, with the bearer token from
 * CRM_IMPORT_TOKEN or CRM_IMPORT_TOKEN_FILE. The token and the connection
 * string are never printed. Row values are never printed.
 *
 *   node --experimental-strip-types scripts/push-import.mjs --dry-run
 *   node --experimental-strip-types scripts/push-import.mjs --tables families,members
 *   node --experimental-strip-types scripts/push-import.mjs --verify
 *
 * From crm/: npm run import:push -- --dry-run
 *
 * FK order is families, members, guardians, guardian_families, memberships,
 * membership_members, external_ids, identity_crosswalk, then the imported_*
 * tables. Plans are not sent; memberships.plan_id must already exist in prod.
 * --tables does not add missing parents. Re-runs skip existing natural keys.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { IMPORT_ORDER, MEMBER_SCHOOLS, tableSpec } from '../src/prod-import.ts';

const IDENT = /^[a-z_][a-z0-9_]*$/;
const BLOCKED = ['supabase.co', 'supabase.com', 'ywyvprxxtbosdfsydhrg', 'xxyndswrierztzdbjvrd'];

pg.types.setTypeParser(1082, value => value);
pg.types.setTypeParser(1083, value => value);
pg.types.setTypeParser(1114, value => value);
pg.types.setTypeParser(1184, value => value);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function usage() {
  console.log(`Usage: node --experimental-strip-types scripts/push-import.mjs [--dry-run | --verify] [--tables a,b] [--batch-size 400]

Reads the local mirror in IMPORT_DATABASE_URL. Sends it to CRM_IMPORT_URL.
The bearer token is CRM_IMPORT_TOKEN, or the file CRM_IMPORT_TOKEN_FILE.
--dry-run prints local counts and does not call the Worker.
--verify compares local counts to GET /admin/import/counts.
Nothing here prints the token, the connection string, or row values.`);
}

function parseArgs(argv) {
  const out = { dry: false, verify: false, help: false, tables: null, batchSize: 400 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') out.dry = true;
    else if (arg === '--verify') out.verify = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--tables' || arg.startsWith('--tables=')) {
      const raw = arg === '--tables' ? argv[++i] || '' : arg.slice('--tables='.length);
      out.tables = raw.split(',').map(part => part.trim()).filter(Boolean);
    } else if (arg === '--batch-size' || arg.startsWith('--batch-size=')) {
      const raw = arg === '--batch-size' ? argv[++i] : arg.slice('--batch-size='.length);
      out.batchSize = Number(raw);
    } else if (/^--[a-z0-9-]+$/.test(arg)) {
      console.error('Unknown argument: ' + arg);
      process.exit(2);
    } else {
      console.error('Unknown argument');
      process.exit(2);
    }
  }
  return out;
}

function assertLocal(connectionString) {
  const lower = String(connectionString || '').toLowerCase();
  if (!lower || BLOCKED.some(part => lower.includes(part))) {
    fail('Refusing this database URL. The pusher only reads a local mirror.');
  }
}

function connectionString() {
  const value = process.env.IMPORT_DATABASE_URL || '';
  if (!value.trim()) {
    console.error('IMPORT_DATABASE_URL is required');
    process.exit(2);
  }
  assertLocal(value);
  return value;
}

function readToken() {
  const file = process.env.CRM_IMPORT_TOKEN_FILE;
  try {
    if (file && file.trim()) {
      const text = readFileSync(file, 'utf8').trim();
      if (!text) fail('Import token is empty');
      return text;
    }
  } catch {
    fail('Import token file is unreadable');
  }
  const inline = (process.env.CRM_IMPORT_TOKEN || '').trim();
  if (!inline) {
    console.error('CRM_IMPORT_TOKEN or CRM_IMPORT_TOKEN_FILE is required');
    process.exit(2);
  }
  return inline;
}

function workerOrigin() {
  const raw = (process.env.CRM_IMPORT_URL || '').trim();
  let url;
  try { url = new URL(raw); } catch { fail('CRM_IMPORT_URL must be an https URL'); }
  if (url.protocol !== 'https:') fail('CRM_IMPORT_URL must be https');
  if (url.username || url.password || url.search || url.hash) fail('CRM_IMPORT_URL must not carry user info or a query');
  return url.origin;
}

function selectedTables(filter) {
  if (!filter) return [...IMPORT_ORDER];
  const unknown = filter.filter(name => !IMPORT_ORDER.includes(name) || !IDENT.test(name));
  if (unknown.length) {
    console.error('Unknown table in --tables');
    process.exit(2);
  }
  return IMPORT_ORDER.filter(name => filter.includes(name));
}

function quoteIdent(name) {
  if (!IDENT.test(name)) throw new Error('bad_ident');
  return name;
}

function cell(value, type) {
  if (value === null || value === undefined) return null;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) throw new Error('binary_column');
  if (value instanceof Date) return value.toISOString();
  if ((type === 'int' || type === 'smallint') && typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return value;
}

async function columnsFor(client, spec) {
  const found = await client.query(
    `select column_name from information_schema.columns
     where table_schema = $1 and table_name = $2`,
    [spec.schema, spec.table],
  );
  const present = new Set(found.rows.map(row => String(row.column_name)));
  const selected = spec.columns.filter(column => present.has(column.name)).map(column => column.name);
  const omitted = spec.columns.map(column => column.name).filter(name => !present.has(name));
  const unsent = [...present].filter(name => !spec.columns.some(column => column.name === name)).filter(name => IDENT.test(name));
  return { selected, omitted, unsent };
}

async function localCounts(client, tables) {
  const counts = {};
  for (const name of tables) {
    const spec = tableSpec(name);
    const result = await client.query(`select count(*)::int as n from ${quoteIdent(spec.schema)}.${quoteIdent(spec.table)}`);
    counts[name] = result.rows[0].n;
  }
  let schools = null;
  if (tables.includes('members')) {
    const result = await client.query('select location_id, count(*)::int as n from public.members group by location_id');
    schools = {};
    for (const school of MEMBER_SCHOOLS) schools[school] = 0;
    for (const row of result.rows) {
      const school = String(row.location_id || '');
      if (/^[A-Za-z0-9_]{1,40}$/.test(school)) schools[school] = row.n;
    }
  }
  return { counts, schools };
}

function printCounts(label, counts, schools) {
  for (const [table, n] of Object.entries(counts)) console.log(`${label} ${table} count=${n}`);
  if (schools) {
    for (const [school, n] of Object.entries(schools)) console.log(`${label} membersBySchool.${school} count=${n}`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function safeCode(value) {
  return typeof value === 'string' && /^[a-z0-9_]+$/i.test(value) ? value : '';
}

async function requestJson(url, token, method, body) {
  let last = 'network';
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await fetch(url, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body,
        signal: AbortSignal.timeout(120_000),
      });
      const text = await response.text();
      let parsed = {};
      try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {}; }
      const code = safeCode(parsed.error && parsed.error.code);
      if (response.ok) return parsed;
      last = `http_${response.status}${code ? '_' + code : ''}`;
      if (![408, 429, 500, 502, 503, 504].includes(response.status) || attempt === 5) {
        fail(last);
      }
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'UND_ERR' ) last = 'network';
      else if (String(err && err.message || '') === 'last') last = 'network';
      else last = 'network';
      if (attempt === 5) fail('network');
    }
    await sleep(1000 * 2 ** (attempt - 1));
  }
  fail(last);
}

async function postRows(origin, token, table, rows) {
  const payload = JSON.stringify({ table, rows });
  if (payload.length > 900_000 && rows.length > 1) {
    const mid = Math.ceil(rows.length / 2);
    const left = await postRows(origin, token, table, rows.slice(0, mid));
    const right = await postRows(origin, token, table, rows.slice(mid));
    return {
      received: left.received + right.received,
      inserted: left.inserted + right.inserted,
      skipped: left.skipped + right.skipped,
    };
  }
  if (payload.length > 900_000) fail('row_too_large');
  const body = await requestJson(origin + '/admin/import/batch', token, 'POST', payload);
  if (body.table !== table || typeof body.received !== 'number' || typeof body.inserted !== 'number' || typeof body.skipped !== 'number') {
    fail('bad_response');
  }
  return { received: body.received, inserted: body.inserted, skipped: body.skipped };
}

async function pushTable(client, origin, token, spec, batchSize) {
  const { selected, omitted, unsent } = await columnsFor(client, spec);
  if (omitted.length) console.log(`${spec.name} omitted=${omitted.join(',')}`);
  if (unsent.length) console.log(`${spec.name} unsent=${unsent.slice(0, 20).join(',')}`);
  if (selected.length === 0) {
    console.log(`${spec.name} received=0 inserted=0 skipped=0`);
    return;
  }
  const order = spec.orderBy.filter(name => selected.includes(name)).map(quoteIdent);
  const list = selected.map(quoteIdent).join(', ');
  const sql = `declare import_cur no scroll cursor for select ${list} from ${quoteIdent(spec.schema)}.${quoteIdent(spec.table)}${order.length ? ' order by ' + order.join(', ') : ''}`;
  await client.query('begin');
  try {
    await client.query(sql);
    const totals = { received: 0, inserted: 0, skipped: 0 };
    const types = new Map(spec.columns.map(column => [column.name, column.type]));
    for (;;) {
      const fetched = await client.query(`fetch forward ${batchSize} from import_cur`);
      if (fetched.rows.length === 0) break;
      const rows = fetched.rows.map(row => {
        const out = {};
        for (const name of selected) out[name] = cell(row[name], types.get(name));
        return out;
      });
      const result = await postRows(origin, token, spec.name, rows);
      totals.received += result.received;
      totals.inserted += result.inserted;
      totals.skipped += result.skipped;
    }
    await client.query('close import_cur');
    await client.query('commit');
    console.log(`${spec.name} received=${totals.received} inserted=${totals.inserted} skipped=${totals.skipped}`);
  } catch (err) {
    try { await client.query('rollback'); } catch { /* already failing */ }
    if (err && err.message === 'row_too_large') fail('row_too_large');
    throw err;
  }
}

async function verify(client, origin, token, tables) {
  const local = await localCounts(client, tables);
  const remote = await requestJson(origin + '/admin/import/counts', token, 'GET');
  if (!remote.tables || !remote.membersBySchool) fail('bad_response');
  let mismatch = false;
  for (const name of tables) {
    const left = local.counts[name];
    const right = remote.tables[name];
    const ok = left === right;
    if (!ok) mismatch = true;
    console.log(`${name} local=${left} remote=${right} ${ok ? 'ok' : 'mismatch'}`);
  }
  if (local.schools) {
    const schools = new Set([...Object.keys(local.schools), ...Object.keys(remote.membersBySchool)]);
    for (const school of schools) {
      if (!/^[A-Za-z0-9_]{1,40}$/.test(school)) continue;
      const left = local.schools[school] || 0;
      const right = remote.membersBySchool[school] || 0;
      const ok = left === right;
      if (!ok) mismatch = true;
      console.log(`membersBySchool.${school} local=${left} remote=${right} ${ok ? 'ok' : 'mismatch'}`);
    }
  }
  if (mismatch) fail('verify_mismatch');
  console.log('verify_ok');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (args.dry && args.verify) {
    console.error('Use either --dry-run or --verify');
    process.exit(2);
  }
  if (!Number.isInteger(args.batchSize) || args.batchSize < 1 || args.batchSize > 500) {
    console.error('--batch-size must be an integer from 1 to 500');
    process.exit(2);
  }
  const tables = selectedTables(args.tables);
  const db = new pg.Pool({ connectionString: connectionString(), max: 1 });
  db.on('error', () => {
    console.error('database_connection_error');
  });
  const client = await db.connect();
  try {
    if (args.dry) {
      const local = await localCounts(client, tables);
      printCounts('dry-run', local.counts, local.schools);
      console.log('dry_run_ok');
      return;
    }
    const origin = workerOrigin();
    const token = readToken();
    if (args.verify) {
      await verify(client, origin, token, tables);
      return;
    }
    for (const name of tables) {
      const spec = tableSpec(name);
      if (!spec) fail('unknown_table');
      await pushTable(client, origin, token, spec, args.batchSize);
    }
    console.log('push_ok');
  } finally {
    client.release();
    await db.end();
  }
}

main().catch(err => {
  const code = err && typeof err.code === 'string' && /^[0-9A-Za-z_]{1,40}$/.test(err.code) ? err.code : 'error';
  console.error('push_failed ' + code);
  process.exit(1);
});
