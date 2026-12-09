/**
 * Go Ninja merchant account keys are the routed names.
 * goninjaW drafts on goninja_waunakee. goninjaV drafts on goninja_verona.
 * The loader, the billing-run gate, and the Authorize.net env suffix all use
 * those names. No live network and no live credentials.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { merchantAccountFor, merchantAccountKey } from '../src/billing.ts';
import { merchantEnvSuffix } from '../src/authorize.ts';
import { feeForLocation } from '../src/billing-wave2.ts';
import { executeGymdeskLoad } from '../src/gymdesk-load-run.ts';
import { loadFailureText } from '../src/gymdesk-full-export.ts';
import { runScheduledCharges, type DueCharge } from '../src/recurring-billing.ts';
import { ALLOWED_PROJECT_REF } from '../src/test-copy-guard.ts';
import { migrate } from '../src/migrate.ts';
import { bootstrapDatabase } from './bootstrap.ts';
import type { Queryable } from '../src/payment-link.ts';

const root = dirname(fileURLToPath(import.meta.url));
const MIGRATION = '125_goninja_merchant_account_keys.sql';
const GNW = '00000000-0000-4000-8000-0000000000a1';
const GNV = '00000000-0000-4000-8000-0000000000a2';

test('migration 125 rekeys the seeded Go Ninja accounts onto the routed names', async () => {
  const sql = await readFile(join(root, '../migrations', MIGRATION), 'utf8');
  assert.match(sql, /location_id = 'goninja_waunakee'/);
  assert.match(sql, /location_id = 'goninja_verona'/);
  assert.match(sql, /where location_id = 'goninjaW'/);
  assert.match(sql, /where location_id = 'goninjaV'/);
  assert.match(sql, /merchant_accounts_location_id_fkey/);
  assert.equal(merchantAccountKey('goninjaW'), 'goninja_waunakee');
  assert.equal(merchantAccountKey('goninjaV'), 'goninja_verona');
  assert.equal(merchantAccountFor('goninjaW').merchantLocationId, merchantAccountKey('goninjaW'));
  assert.equal(merchantAccountFor('goninjaV').merchantLocationId, merchantAccountKey('goninjaV'));
  assert.equal(merchantEnvSuffix(merchantAccountKey('goninjaW')), 'GONINJA_WAUNAKEE');
  assert.equal(merchantEnvSuffix(merchantAccountKey('goninjaV')), 'GONINJA_VERONA');
});

test('a migrated database stores the routed Go Ninja account keys', async () => {
  const name = 'crm_goninja_merchant';
  bootstrapDatabase(name);
  const pool = new pg.Pool({ connectionString: `postgres://crm:crm@127.0.0.1:5432/${name}` });
  try {
    await migrate(pool);
    const accounts = await pool.query<{ location_id: string }>(
      `select location_id from merchant_accounts where location_id like 'goninja%' order by 1`,
    );
    assert.deepEqual(accounts.rows.map(row => row.location_id), ['goninja_verona', 'goninja_waunakee']);
    const routes = await pool.query<{ location_id: string; merchant_location_id: string }>(
      `select location_id, merchant_location_id from merchant_routes
        where location_id in ('goninjaW', 'goninjaV') order by 1`,
    );
    assert.deepEqual(routes.rows, [
      { location_id: 'goninjaV', merchant_location_id: 'goninja_verona' },
      { location_id: 'goninjaW', merchant_location_id: 'goninja_waunakee' },
    ]);
    const paused = await pool.query<{ live_billing_enabled: boolean; environment: string }>(
      `select live_billing_enabled, environment from merchant_accounts
        where location_id in ('goninja_waunakee', 'goninja_verona')`,
    );
    assert.equal(paused.rows.every(row => row.live_billing_enabled === false && row.environment === 'sandbox'), true);
  } finally {
    await pool.end();
  }
});

type Stub = { lookedUp: string[] };

function installPool(accounts: Set<string>, fail?: Error): Stub {
  const lookedUp: string[] = [];
  const client = {
    async query() {
      if (fail) throw fail;
      return { rows: [{ id: '00000000-0000-4000-8000-0000000000aa', inserted: false }], rowCount: 1 };
    },
    release() {},
  };
  const Original = pg.Pool;
  class Pool {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('environment_marker')) return { rows: [{ kind: 'test_copy' }], rowCount: 1 };
      if (sql.includes('merchant_accounts')) {
        const id = String(params?.[0] || '');
        lookedUp.push(id);
        const found = accounts.has(id);
        return { rows: found ? [{ ok: 1 }] : [], rowCount: found ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    }
    async connect() {
      return client;
    }
    async end() {}
  }
  (pg as { Pool: typeof pg.Pool }).Pool = Pool as unknown as typeof pg.Pool;
  return {
    lookedUp,
    restore() {
      (pg as { Pool: typeof pg.Pool }).Pool = Original;
    },
  } as Stub & { restore(): void };
}

async function confirmFor(dir: string): Promise<string> {
  const manifestPath = join(dir, 'manifest.json');
  const dry = await executeGymdeskLoad({
    dir,
    manifestPath,
    tier: 'full',
    commit: false,
    expectHost: '',
    databaseUrl: '',
    layout: 'full-export',
    school: 'goninjaW',
  });
  assert.equal(dry.code, 0, dry.text);
  const saved = JSON.parse(await readFile(manifestPath, 'utf8')) as { sha256: string };
  return saved.sha256;
}

test('Go Ninja Waunakee and Verona commit-load the routed account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-goninja-'));
  await writeFile(join(dir, 'members-active.csv'), 'Member ID,First Name,Last Name,Status,Type\n');
  const manifestPath = join(dir, 'manifest.json');
  const databaseUrl = `postgres://crm:crm@127.0.0.1:5432/crm?application_name=${ALLOWED_PROJECT_REF}`;
  const stub = installPool(new Set(['goninja_waunakee', 'goninja_verona'])) as Stub & { restore(): void };
  try {
    const loadConfirm = await confirmFor(dir);
    for (const [school, account] of [
      ['goninjaW', 'goninja_waunakee'],
      ['goninjaV', 'goninja_verona'],
    ] as const) {
      const result = await executeGymdeskLoad({
        dir,
        manifestPath,
        tier: 'full',
        commit: true,
        expectHost: '127.0.0.1',
        databaseUrl,
        layout: 'full-export',
        school,
        loadConfirm,
      });
      assert.equal(result.code, 0, result.text);
      assert.match(result.text, new RegExp(`school: ${school}`));
      assert.match(result.text, /dryRun: false/);
      assert.equal(result.text.includes('merchant account missing'), false);
      assert.equal(stub.lookedUp.at(-1), account);
    }
    assert.deepEqual(stub.lookedUp, ['goninja_waunakee', 'goninja_verona']);
  } finally {
    stub.restore();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a school-keyed Go Ninja account is not the account the loader looks up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-goninja-'));
  await writeFile(join(dir, 'members-active.csv'), 'Member ID,First Name,Last Name,Status,Type\n');
  const manifestPath = join(dir, 'manifest.json');
  const databaseUrl = `postgres://crm:crm@127.0.0.1:5432/crm?application_name=${ALLOWED_PROJECT_REF}`;
  const stub = installPool(new Set(['goninjaW', 'goninjaV'])) as Stub & { restore(): void };
  try {
    const loadConfirm = await confirmFor(dir);
    const result = await executeGymdeskLoad({
      dir,
      manifestPath,
      tier: 'full',
      commit: true,
      expectHost: '127.0.0.1',
      databaseUrl,
      layout: 'full-export',
      school: 'goninjaW',
      loadConfirm,
    });
    assert.equal(result.code, 1);
    assert.equal(result.text, 'refused: merchant account missing\n');
    assert.deepEqual(stub.lookedUp, ['goninja_waunakee']);
  } finally {
    stub.restore();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed school commit reports the database error without the row or the connection string', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gymdesk-goninja-'));
  await writeFile(join(dir, 'members-active.csv'), 'Member ID,First Name,Last Name,Status,Type\n');
  const manifestPath = join(dir, 'manifest.json');
  const databaseUrl = `postgres://crm:crm@127.0.0.1:5432/crm?application_name=${ALLOWED_PROJECT_REF}`;
  const mail = ['student', 'example.test'].join('@');
  const secretUrl = ['postgres://', 'crm:secret@db.example.test/crm'].join('');
  const err = new Error(`duplicate key value violates unique constraint "import_runs_pkey" near ${mail} ${secretUrl}`);
  Object.assign(err, {
    code: '23505',
    table: 'import_runs',
    constraint: 'import_runs_pkey',
    detail: `Key (email)=(${mail}) already exists.`,
  });
  const stub = installPool(new Set(['goninja_waunakee']), err) as Stub & { restore(): void };
  try {
    const loadConfirm = await confirmFor(dir);
    const result = await executeGymdeskLoad({
      dir,
      manifestPath,
      tier: 'full',
      commit: true,
      expectHost: '127.0.0.1',
      databaseUrl,
      layout: 'full-export',
      school: 'goninjaW',
      loadConfirm,
    });
    assert.equal(result.code, 1);
    assert.match(result.text, /load failed: duplicate key value violates unique constraint "import_runs_pkey"/);
    assert.match(result.text, /23505/);
    assert.match(result.text, /import_runs/);
    assert.equal(result.text, loadFailureText(err));
    assert.equal(result.text.includes(mail), false);
    assert.equal(result.text.includes('secret'), false);
    assert.equal(result.text.includes('already exists'), false);
    assert.equal(result.text.includes('postgres://'), false);
    assert.notEqual(result.text, 'load failed\n');
  } finally {
    stub.restore();
    await rm(dir, { recursive: true, force: true });
  }
});

function gateDb(accounts: Record<string, { live?: boolean; paused?: boolean; environment?: string }>): Queryable {
  return {
    async query(sql: string) {
      const q = sql.toLowerCase().replace(/\s+/g, ' ').trim();
      if (q.startsWith('select') && q.includes('from merchant_accounts')) {
        const rows = Object.entries(accounts).map(([location_id, row]) => ({
          location_id,
          billing_paused: row.paused === true,
          live_billing_enabled: row.live !== false,
          environment: row.environment || 'sandbox',
        }));
        return { rows, rowCount: rows.length };
      }
      if (q.startsWith('insert into billing_charge_ledger')) return { rows: [{ id: 'led-1' }], rowCount: 1 };
      if (q.startsWith('update billing_charge_ledger')) return { rows: [], rowCount: 1 };
      throw new Error('unexpected sql');
    },
  };
}

function due(locationId: string, id: string): DueCharge {
  return {
    id,
    memberId: null,
    locationId,
    on: '2027-01-05',
    invoiceNumber: locationId === 'goninjaW' ? 'gnw-draft' : 'gnv-draft',
    amountCents: 8900,
    autopayMethod: 'card',
    profiles: [{ customerProfileId: '910000020', paymentProfileId: '810000012', methodType: 'card' }],
  };
}

const BILLING_ENV = {
  BILLING_CHARGES_ENABLED: '1',
  AUTHORIZENET_MODE: 'sandbox',
  AUTHORIZENET_API_LOGIN_ID__GONINJA_WAUNAKEE: 'login-goninja-waunakee',
  AUTHORIZENET_TRANSACTION_KEY__GONINJA_WAUNAKEE: 'key-goninja-waunakee',
  AUTHORIZENET_API_LOGIN_ID__GONINJA_VERONA: 'login-goninja-verona',
  AUTHORIZENET_TRANSACTION_KEY__GONINJA_VERONA: 'key-goninja-verona',
};

function sentLogin(init: RequestInit | undefined): string {
  const parsed = JSON.parse(String(init?.body || '{}'));
  return String(parsed.createTransactionRequest.merchantAuthentication.name || '');
}

test('billing chooses the routed Go Ninja account and its env suffix', async () => {
  const fees: unknown[][] = [];
  await feeForLocation({
    query: async (_sql: string, params?: unknown[]) => {
      fees.push(params || []);
      return {
        rows: [{ card_fee_bps: 290, card_fee_fixed_cents: 0, ach_fee_bps: 80, ach_fee_cents: 0, pass_through: false }],
        rowCount: 1,
      };
    },
  } as unknown as Parameters<typeof feeForLocation>[0], 'goninjaW', 8900, 'card');
  await feeForLocation({
    query: async (_sql: string, params?: unknown[]) => {
      fees.push(params || []);
      return {
        rows: [{ card_fee_bps: 290, card_fee_fixed_cents: 0, ach_fee_bps: 80, ach_fee_cents: 0, pass_through: false }],
        rowCount: 1,
      };
    },
  } as unknown as Parameters<typeof feeForLocation>[0], 'goninjaV', 8900, 'card');
  assert.deepEqual(fees, [['goninja_waunakee'], ['goninja_verona']]);

  const calls: { init?: RequestInit }[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ init });
    return new Response(await readFile(join(root, '../fixtures/authnet/approved.json'), 'utf8'), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const missed = await runScheduledCharges(BILLING_ENV, {
    due: [due('goninjaW', GNW)],
  }, { db: gateDb({ goninjaW: { live: true } }), fetch: fetchImpl });
  assert.equal(missed.items[0].outcome, 'skipped_school_paused');
  assert.equal(missed.items[0].reason, 'school_billing_off');
  assert.equal(calls.length, 0);

  const charged = await runScheduledCharges(BILLING_ENV, {
    due: [due('goninjaW', GNW), due('goninjaV', GNV)],
  }, {
    db: gateDb({
      goninja_waunakee: { live: true },
      goninja_verona: { live: true },
    }),
    fetch: fetchImpl,
  });
  assert.equal(charged.chargedCount, 2);
  assert.deepEqual(charged.items.map(item => item.outcome), ['charged', 'charged']);
  assert.deepEqual(calls.map(call => sentLogin(call.init)), ['login-goninja-waunakee', 'login-goninja-verona']);
});
