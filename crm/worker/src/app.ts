/**
 * Worker fetch adapter. Builds a pg pool from Hyperdrive or DATABASE_URL and
 * dispatches the shared CRM routes. Connection strings stay in this module.
 */
import type pg from 'pg';
import { createCrmPool, probePool, resolveDatabase, type DbStatus } from './db.ts';
import { sanitizeJson, secretValues } from './redact.ts';
import { dispatchCrm, unconfiguredPool, type CrmLoaders, type CrmRuntimeEnv, type FirebaseVerifier } from './routes.ts';
import { lookupParentByEmail } from '../../src/parent-identity.ts';
import { createFirebaseVerifier, createGoogleCertProvider, type CertProvider } from './firebase-certs.ts';
import { isParked, parkedActorAllowed, parkedAllowlist } from '../../src/parked-access.ts';
import { handleProdImport, importGate, isProdImportPath, type ImportPool } from '../../src/prod-import.ts';
import type { Actor } from '../../src/auth.ts';

export type CrmWorkerEnv = CrmRuntimeEnv & {
  DATABASE_URL?: string;
  HYPERDRIVE?: { connectionString?: string } | null;
};

export type WorkerContext = {
  waitUntil?: (promise: Promise<unknown>) => void;
};

export type WorkerDeps = {
  pool?: pg.Pool | null;
  loaders?: CrmLoaders;
  createPool?: (connectionString: string) => pg.Pool;
  probe?: (pool: pg.Pool) => Promise<boolean>;
  /** Test seam: inject a network-free Firebase verifier instead of the live one. */
  verifyFirebase?: FirebaseVerifier;
  /** Test seam: signing certs so the live verifier runs without fetching Google. */
  certProvider?: CertProvider;
};

const MAX_BODY = 1_000_000;

/** Stop reading once the cap is passed, including when Content-Length is absent. */
async function readLimitedText(request: Request, max: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(declared) && declared > max) return { ok: false };
  if (!request.body) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > max) {
        try { await reader.cancel(); } catch { /* the caller only needs the 413 */ }
        return { ok: false };
      }
      chunks.push(step.value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(buf) };
}

// One signing-cert cache per isolate: Google's public certs are fetched on first
// use and reused (honoring Cache-Control) across requests the isolate serves.
let certProvider: CertProvider | null = null;

/** The live Firebase verifier, or null when `FIREBASE_PROJECT_ID` is unset (then no
 *  bearer can be verified in prod and every protected request is denied).
 *  A verified token with no staff claim is looked up by email on `pool`. */
function firebaseVerifier(env: CrmWorkerEnv, pool: pg.Pool, certs?: CertProvider): FirebaseVerifier | undefined {
  const projectId = (env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectId) return undefined;
  const provider = certs || (certProvider ||= createGoogleCertProvider());
  return createFirebaseVerifier({
    projectId,
    certProvider: provider,
    lookupParent: (email) => lookupParentByEmail(pool, email),
    // The allowlist grant exists only while this copy is parked. Any other
    // CRM_PARKED value leaves the argument unset, so a verified email cannot
    // become an admin here.
    parkedAllowlist: isParked(env) ? parkedAllowlist(env.CRM_PARKED_ALLOWLIST) : undefined,
  });
}

function previewOrigin(origin: string) {
  return origin === 'https://staff.lvlupma.com' || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('origin') || '';
  if (!previewOrigin(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-roster-feed-token, x-ads-intake-token',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

function withCors(response: Response, request: Request) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request))) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}

function json(status: number, body: unknown, secrets: string[]) {
  return Response.json(sanitizeJson(body, secrets), {
    status,
    headers: { 'cache-control': 'no-store' },
  });
}

function handlerEnv(env: CrmWorkerEnv): CrmRuntimeEnv {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (key === 'DATABASE_URL') continue;
    if (/postgres(?:ql)?:\/\//i.test(value)) continue;
    out[key] = value;
  }
  return out;
}

export function healthBody(env: CrmWorkerEnv, db: DbStatus) {
  const mode = (env.AUTHORIZENET_MODE || 'sandbox').toLowerCase();
  return {
    ok: true,
    // Build marker + serve time: additive, unauthenticated, leak-free. `version`
    // is an optional plain var (never a secret) so an uptime check can confirm
    // WHICH build answered; `time` is just `Date.now()` — no DB/network work.
    version: (env.CRM_BUILD_VERSION || '').trim() || 'dev',
    time: new Date().toISOString(),
    charges: false,
    qbo: false,
    qboSync: false,
    sandbox: mode !== 'live',
    dryRun: true,
    mode: env.AUTHORIZENET_MODE || 'sandbox',
    billingFlag: env.BILLING_CHARGES_ENABLED || '0',
    eventBookingFlag: env.EVENT_PUBLIC_BOOKING_ENABLED || '0',
    partyRsvpFlag: env.PARTY_RSVP_ENABLED || '0',
    checkinEnabled: env.CHECKIN_ENABLED || '0',
    bookingEnabled: env.BOOKING_ENABLED || '0',
    waiverEnforcement: '0',
    configuredWaiverEnforcement: env.WAIVER_ENFORCEMENT_ENABLED || '0',
    waiverBinding: env.WAIVER_BINDING_ENABLED === '1' ? '1' : '0',
    qboFlag: env.QBO_ENABLED || '0',
    qboSyncFlag: env.QBO_SYNC_ENABLED || '0',
    automationDelivery: '0',
    pushDelivery: '0',
    webhookDelivery: '0',
    profileEdit: '0',
    memberSelfEdit: '0',
    configuredAutomationDelivery: env.AUTOMATION_DELIVERY_ENABLED || '0',
    emailDelivery: env.EMAIL_DELIVERY_ENABLED === '1' ? '1' : '0',
    smsDelivery: env.SMS_DELIVERY_ENABLED === '1' ? '1' : '0',
    outboundMode: env.OUTBOUND_MODE === 'live' ? 'live' : 'test',
    configuredPushDelivery: env.PUSH_DELIVERY_ENABLED || '0',
    configuredWebhookDelivery: env.WEBHOOK_DELIVERY_ENABLED || '0',
    intendedHost: 'api.lvlupma.com',
    db,
    ...(isParked(env) ? { parked: true as const } : {}),
  };
}

async function closePool(pool: pg.Pool, ctx?: WorkerContext) {
  if (typeof pool.end !== 'function') return;
  const done = Promise.resolve(pool.end()).catch(() => undefined);
  if (ctx?.waitUntil) ctx.waitUntil(done);
  else await done;
}

function parkedDenied(secrets: string[]) {
  return json(403, {
    error: { code: 'parked', message: 'This test copy is limited to the allowlist.' },
  }, secrets);
}

/**
 * When CRM_PARKED=1, only a verified Firebase user on the allowlist continues.
 * The verifier turns a signature-checked token with email_verified true into
 * an admin when that email is on the list, even with no crm claim. Local
 * tokens are not accepted. An empty allowlist denies every request that is
 * not health or OPTIONS.
 */
async function parkedStaffDenied(
  request: Request,
  env: CrmWorkerEnv,
  pool: pg.Pool,
  deps: WorkerDeps,
  secrets: string[],
): Promise<Response | null> {
  const allow = parkedAllowlist(env.CRM_PARKED_ALLOWLIST);
  if (allow.size === 0) return parkedDenied(secrets);
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return parkedDenied(secrets);
  const verify = deps.verifyFirebase ?? firebaseVerifier(env, pool, deps.certProvider);
  if (!verify) return parkedDenied(secrets);
  let actor: Actor;
  try {
    actor = await verify(token);
  } catch {
    return parkedDenied(secrets);
  }
  if (!parkedActorAllowed(actor, allow)) return parkedDenied(secrets);
  return null;
}

export async function handleWorkerRequest(request: Request, env: CrmWorkerEnv, ctx?: WorkerContext, deps: WorkerDeps = {}): Promise<Response> {
  const secrets = secretValues(env);
  const url = new URL(request.url);
  const source = resolveDatabase(env);
  let pool: pg.Pool;
  let owns = false;
  if (deps.pool) {
    pool = deps.pool;
  } else if (source.connectionString) {
    try {
      pool = (deps.createPool || createCrmPool)(source.connectionString);
      owns = true;
    } catch {
      pool = unconfiguredPool();
    }
  } else {
    pool = unconfiguredPool();
  }

  try {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (request.method === 'GET' && url.pathname === '/v1/health') {
      let connected = false;
      if (source.via !== 'none') {
        try {
          connected = await (deps.probe || probePool)(pool);
        } catch {
          connected = false;
        }
        if (!connected) console.error(JSON.stringify({ event: 'db_probe_failed', connected: false }));
      }
      const db: DbStatus = { configured: source.via !== 'none', via: source.via, connected };
      return withCors(json(200, healthBody(env, db), secrets), request);
    }

    const photoUpload = request.method === 'PUT' && /^\/v1\/me\/photos\/uploads\/[0-9a-f-]{36}$/i.test(url.pathname);
    let rawBytes: Uint8Array | null = null;
    let cached: string | null = null;
    const readRawBody = async () => {
      if (rawBytes) return rawBytes;
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength > 10 * 1024 * 1024) {
        const err = new Error('Request body is too large.') as Error & { code?: string };
        err.code = 'body_too_large';
        throw err;
      }
      rawBytes = buf;
      return buf;
    };
    const readBody = async () => {
      if (photoUpload) return '';
      if (cached == null) {
        cached = await request.text();
        if (cached.length > MAX_BODY) {
          const err = new Error('Request body is too large.') as Error & { code?: string };
          err.code = 'body_too_large';
          throw err;
        }
      }
      return cached;
    };
    // The one-time import is bearer-gated and must answer while CRM_PARKED=1.
    // Disabled (flag unset/off, or no token) is 404, before the parked allowlist.
    if (isProdImportPath(url.pathname)) {
      const importEnv = handlerEnv(env);
      const gate = importGate(importEnv, request.headers.get('authorization') || '');
      if (!gate.ok) return withCors(json(gate.status, gate.body, secrets), request);
      let bodyText = '';
      if (request.method === 'POST') {
        const limited = await readLimitedText(request, MAX_BODY);
        if (!limited.ok) {
          return withCors(json(413, { error: { code: 'body_too_large', message: 'Request body is too large.' } }, secrets), request);
        }
        bodyText = limited.text;
      }
      const imported = await handleProdImport({
        method: request.method,
        pathname: url.pathname,
        authorization: request.headers.get('authorization') || '',
        bodyText,
        env: importEnv,
        pool: pool as unknown as ImportPool,
      });
      return withCors(json(imported.status, imported.body, secrets), request);
    }
    if (isParked(env)) {
      const denied = await parkedStaffDenied(request, env, pool, deps, secrets);
      if (denied) return withCors(denied, request);
    }

    const allowLocalTokens = isParked(env) ? false : env.CRM_ALLOW_LOCAL_TOKENS === '1';
    const result = await dispatchCrm({
      method: request.method,
      url,
      authorization: request.headers.get('authorization') || '',
      readBody,
      readRawBody: photoUpload ? readRawBody : undefined,
      contentType: request.headers.get('content-type') || '',
      anetSignature: request.headers.get('x-anet-signature') || '',
      twilioSignature: request.headers.get('x-twilio-signature') || '',
      grokSignature: request.headers.get('x-grok-signature') || '',
      fbSignature: request.headers.get('x-hub-signature-256') || '',
      // Client IP (Cloudflare sets cf-connecting-ip) for rate-limiting the public endpoints.
      clientIp: request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '',
      rosterFeedToken: request.headers.get('x-roster-feed-token') || '',
      adsIntakeToken: request.headers.get('x-ads-intake-token') || '',
      pool,
      env: handlerEnv(env),
      tokenSecret: env.CRM_TOKEN_SECRET || '',
      allowLocalTokens,
      verifyFirebase: allowLocalTokens ? undefined : (deps.verifyFirebase ?? firebaseVerifier(env, pool, deps.certProvider)),
      loaders: deps.loaders,
      redact: true,
      secrets,
    });
    if (result.bytes) {
      return withCors(new Response(Buffer.from(result.bytes), {
        status: result.status,
        headers: {
          'content-type': result.contentType || 'application/octet-stream',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      }), request);
    }
    if (result.text != null) {
      return withCors(new Response(result.text, {
        status: result.status,
        headers: { 'content-type': result.contentType || 'text/csv; charset=utf-8', 'cache-control': 'no-store' },
      }), request);
    }
    return withCors(json(result.status, result.body, secrets), request);
  } finally {
    if (owns) await closePool(pool, ctx);
  }
}
