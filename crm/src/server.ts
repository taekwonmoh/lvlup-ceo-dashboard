import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseMembersCsv, type CimProfile, type LeadRow } from './gymdesk.ts';
import { migrate } from './migrate.ts';
import type { FirebaseTaskExport } from './tasks.ts';
import type { ScheduleExport } from './schedule.ts';
import { lookupParentByEmail } from './parent-identity.ts';
import { createFirebaseVerifier, createGoogleCertProvider, type CertProvider } from '../worker/src/firebase-certs.ts';
import { dispatchCrm, type CrmLoaders, type FirebaseVerifier } from '../worker/src/routes.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export type App = {
  pool: pg.Pool;
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
};

function readRaw(req: IncomingMessage) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        const err = new Error('Request body is too large.') as Error & { code?: string };
        err.code = 'body_too_large';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown, extra?: { text?: string; contentType?: string; bytes?: Uint8Array }) {
  if (extra?.bytes) {
    res.writeHead(status, {
      'content-type': extra.contentType || 'application/octet-stream',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(Buffer.from(extra.bytes));
    return;
  }
  if (extra?.text != null) {
    res.writeHead(status, { 'content-type': extra.contentType || 'text/csv; charset=utf-8', 'cache-control': 'no-store' });
    res.end(extra.text);
    return;
  }
  const raw = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(raw);
}

function nodeAllowsLocalTokens() {
  const flag = process.env.CRM_ALLOW_LOCAL_TOKENS;
  if (flag == null || flag === '') return true;
  return flag === '1';
}

let nodeCerts: CertProvider | null = null;

/** Same Firebase path as the Worker, only when local tokens are explicitly off. */
function nodeFirebaseVerifier(pool: pg.Pool): FirebaseVerifier | undefined {
  if (nodeAllowsLocalTokens()) return undefined;
  const projectId = String(process.env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectId) return undefined;
  if (!nodeCerts) nodeCerts = createGoogleCertProvider();
  return createFirebaseVerifier({
    projectId,
    certProvider: nodeCerts,
    lookupParent: (email) => lookupParentByEmail(pool, email),
  });
}

function loaders(): CrmLoaders {
  return {
    async loadFixtures() {
      const [membersCsv, cimRaw, leadsRaw] = await Promise.all([
        readFile(join(root, 'fixtures/gymdesk-members.csv'), 'utf8'),
        readFile(join(root, 'fixtures/cim-profiles.json'), 'utf8'),
        readFile(join(root, 'fixtures/gymdesk-leads.json'), 'utf8'),
      ]);
      return {
        members: parseMembersCsv(membersCsv),
        profiles: (JSON.parse(cimRaw) as { profiles: CimProfile[] }).profiles,
        leads: (JSON.parse(leadsRaw) as { leads: LeadRow[] }).leads,
      };
    },
    async loadPlatformFixtures() {
      const [membersCsv, paymentsCsv, cimRaw, holdsRaw, waiversRaw, paymentCrosswalkCsv] = await Promise.all([
        readFile(join(root, 'fixtures/platform/members.csv'), 'utf8'),
        readFile(join(root, 'fixtures/platform/payments.csv'), 'utf8'),
        readFile(join(root, 'fixtures/platform/cim-profiles.json'), 'utf8'),
        readFile(join(root, 'fixtures/platform/holds.json'), 'utf8'),
        readFile(join(root, 'fixtures/platform/waivers.json'), 'utf8'),
        readFile(join(root, 'fixtures/platform/payment-crosswalk.csv'), 'utf8'),
      ]);
      const cim = JSON.parse(cimRaw) as { profiles: CimProfile[] };
      const holds = JSON.parse(holdsRaw) as { holds: { memberId: string; startOn: string; endOn: string; reason: string }[] };
      const waivers = JSON.parse(waiversRaw) as { waivers: { memberId: string; version: string; signedOn: string }[] };
      return { membersCsv, paymentsCsv, profiles: cim.profiles, holds: holds.holds, waivers: waivers.waivers, paymentCrosswalkCsv };
    },
    async loadTasks() {
      const raw = await readFile(join(root, 'fixtures/firebase-tasks.json'), 'utf8');
      return JSON.parse(raw) as FirebaseTaskExport;
    },
    async loadSchedule() {
      const raw = await readFile(join(root, 'fixtures/firebase-schedule.json'), 'utf8');
      return JSON.parse(raw) as ScheduleExport;
    },
  };
}

const fixtureLoaders = loaders();

export function createApp(pool: pg.Pool): App {
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || '/', 'http://localhost');
    const rawPromise = readRaw(req);
    const result = await dispatchCrm({
      method: req.method || 'GET',
      url,
      authorization: String(req.headers.authorization || ''),
      readBody: async () => (await rawPromise).toString('utf8'),
      readRawBody: async () => new Uint8Array(await rawPromise),
      contentType: String(req.headers['content-type'] || ''),
      anetSignature: String(req.headers['x-anet-signature'] || ''),
      twilioSignature: String(req.headers['x-twilio-signature'] || ''),
      clientIp: String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || ''),
      rosterFeedToken: String(req.headers['x-roster-feed-token'] || ''),
      origin: String(req.headers.origin || ''),
      referer: String(req.headers.referer || ''),
      portalHeader: String(req.headers['x-crm-portal'] || ''),
      pool,
      env: process.env,
      tokenSecret: process.env.CRM_TOKEN_SECRET || 'dev-only-secret',
      allowLocalTokens: nodeAllowsLocalTokens(),
      verifyFirebase: nodeFirebaseVerifier(pool),
      loaders: fixtureLoaders,
    });
    send(res, result.status, result.body, { text: result.text, contentType: result.contentType, bytes: result.bytes });
  }
  return { pool, handle };
}

export async function start(port = 0) {
  const pool = new pg.Pool({ connectionString: process.env.CRM_DATABASE_URL });
  await migrate(pool);
  const app = createApp(pool);
  const server = createServer((req, res) => {
    // Permissive CORS for LOCAL testing only (this Node server binds 127.0.0.1 and
    // is a dev/test harness, never production — production is the Cloudflare Worker).
    // Lets a preview served from another local port call this API with a Bearer token.
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('access-control-max-age', '600');
    if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
    app.handle(req, res).catch(err => { console.error(err); res.statusCode = 500; res.end(); });
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const got = typeof addr === 'object' && addr ? addr.port : port;
  return {
    url: 'http://127.0.0.1:' + got,
    pool,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())).then(() => pool.end()),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  start(Number(process.env.PORT || 8787)).then(s => {
    console.log('CRM API ' + s.url + ' (sandbox, charges disabled)');
  });
}
