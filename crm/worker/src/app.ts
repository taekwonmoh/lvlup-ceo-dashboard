/**
 * Worker fetch adapter. Builds a pg pool from Hyperdrive or DATABASE_URL and
 * dispatches the shared CRM routes. Connection strings stay in this module.
 */
import type pg from 'pg';
import { createCrmPool, probePool, resolveDatabase, type DbStatus } from './db.ts';
import { projectRefFromDatabaseUrl } from '../../src/rank-refresh.ts';
import { sanitizeJson, secretValues } from './redact.ts';
import { dispatchCrm, unconfiguredPool, type CrmLoaders, type CrmRuntimeEnv, type FirebaseVerifier } from './routes.ts';
import { lookupParentByEmail } from '../../src/parent-identity.ts';
import { actorFromStaffRow, MONEY_SCHOOLS_SQL, staffAccessLookupEnabled, type StoredAccessRow } from '../../src/staff-access.ts';
import { createFirebaseVerifier, createGoogleCertProvider, type CertProvider } from './firebase-certs.ts';
import { isParked, parkedActorAllowed, parkedAllowlist, parkedRequestOpen, parkedStaffAllowlist } from '../../src/parked-access.ts';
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
const REFRESH_BODY = 4_000_000;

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
    parkedAllowlist: isParked(env) ? parkedStaffAllowlist(env.CRM_PARKED_ALLOWLIST) : undefined,
    lookupStaff: staffAccessLookupEnabled(env) ? (email) => lookupStaffAccess(pool, email) : undefined,
  });
}

// Read through to_jsonb, so signing in still works before migration 190 adds the column.
const STAFF_ACCESS_SQL =
  `select s.email, s.firebase_role, s.dash_role, s.can_finance, s.active, s.access_preset,
          s.access_revenue, s.access_billing, s.access_payroll, s.access_reports,
          s.access_pos, s.access_events, s.access_messaging, s.access_settings,
          coalesce(array_agg(g.location_id) filter (where g.location_id is not null), '{}') as schools,
          ${MONEY_SCHOOLS_SQL} as money_schools
     from staff_users s
     left join staff_location_grants g on g.staff_id = s.id
    where lower(s.email) = lower($1)
    group by s.id`;

async function lookupStaffAccess(pool: pg.Pool, email: string): Promise<Actor | null> {
  const found = await pool.query(STAFF_ACCESS_SQL, [email]);
  const row = found.rows[0] as (StoredAccessRow & { email: string; active?: boolean; schools?: string[]; money_schools?: string[] }) | undefined;
  if (!row) return null;
  return actorFromStaffRow(row, 0);
}

function previewOrigin(origin: string) {
  return origin === 'https://staff.lvlupma.com' || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

/** Go Ninja's website is only files, so its pages call the party, camp, and After School paths straight from the browser. Nothing else opens to it. */
const GO_NINJA_SITE = new Set(['https://goninja.net', 'https://www.goninja.net', 'https://letsgoninja.com', 'https://www.letsgoninja.com']);
const GO_NINJA_PATHS = ['/v1/public/party-booking/', '/v1/public/camp-booking/', '/v1/public/go-ninja/', '/v1/public/after-school/'];

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('origin') || '';
  if (GO_NINJA_SITE.has(origin) && GO_NINJA_PATHS.some(path => new URL(request.url).pathname.startsWith(path))) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
      vary: 'Origin',
    };
  }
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
    if (key === 'DATABASE_URL' || key === 'CRM_PROJECT_REF') continue;
    if (/postgres(?:ql)?:\/\//i.test(value)) continue;
    out[key] = value;
  }
  const ref = projectRefFromDatabaseUrl(resolveDatabase(env).connectionString || '');
  if (ref) out.CRM_PROJECT_REF = ref;
  return out;
}

export function healthBody(env: CrmWorkerEnv, db: DbStatus) {
  const mode = (env.AUTHORIZENET_MODE || 'sandbox').toLowerCase();
  const chargesOn = env.BILLING_CHARGES_ENABLED === '1';
  return {
    ok: true,
    // Build marker + serve time: additive, unauthenticated, leak-free. `version`
    // is an optional plain var (never a secret) so an uptime check can confirm
    // WHICH build answered; `time` is just `Date.now()` — no DB/network work.
    version: (env.CRM_BUILD_VERSION || '').trim() || 'dev',
    time: new Date().toISOString(),
    charges: chargesOn,
    qbo: false,
    qboSync: false,
    sandbox: mode !== 'live',
    dryRun: !chargesOn,
    mode: env.AUTHORIZENET_MODE || 'sandbox',
    billingFlag: env.BILLING_CHARGES_ENABLED || '0',
    posChargesFlag: env.POS_CHARGES_ENABLED || '0',
    manualPaymentsFlag: env.MANUAL_PAYMENTS_ENABLED || '0',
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
    /** This build has the staff compose and reply routes. Not a flag. */
    staffMessages: '1',
    paymentReceipts: env.PAYMENT_RECEIPTS_ENABLED === '1' ? '1' : '0',
    paymentDeclineNotices: env.PAYMENT_DECLINE_NOTICES_ENABLED === '1' ? '1' : '0',
    paymentDeclineSms: env.PAYMENT_DECLINE_SMS_ENABLED === '1' ? '1' : '0',
    paymentDunning: env.PAYMENT_DUNNING_ENABLED === '1' ? '1' : '0',
    staffRefunds: env.STAFF_REFUNDS_ENABLED === '1' ? '1' : '0',
    cardOnFileFlag: env.CARD_ON_FILE_ENABLED === '1' ? '1' : '0',
    cardUpdateLinksFlag: env.CARD_UPDATE_LINKS_ENABLED === '1' ? '1' : '0',
    outboundMode: env.OUTBOUND_MODE === 'live' ? 'live' : env.OUTBOUND_MODE === 'redirect' ? 'redirect' : 'test',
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
  const allow = parkedStaffAllowlist(env.CRM_PARKED_ALLOWLIST);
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

    const photoUpload = request.method === 'PUT' && (
      /^\/v1\/me\/photos\/uploads\/[0-9a-f-]{36}$/i.test(url.pathname)
      || url.pathname === '/v1/newsletters/images'
      || url.pathname === '/v1/bot/newsletters/images'
      || url.pathname === '/v1/messages/pictures'
      || /^\/v1\/private-lessons\/desk\/instructors\/[0-9a-f-]{36}\/photo$/i.test(url.pathname)
    );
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
        const refreshPost = request.method === 'POST'
          && (url.pathname === '/v1/rank-refresh' || url.pathname === '/v1/midterm-refresh' || url.pathname === '/v1/legacy-refresh');
        if (cached.length > (refreshPost ? REFRESH_BODY : MAX_BODY)) {
          const err = new Error('Request body is too large.') as Error & { code?: string };
          err.code = 'body_too_large';
          throw err;
        }
      }
      return cached;
    };
    // Ads intake stays reachable while parked. Those three paths keep their own
    // secret or flag checks and answer 404 or {disabled:true} when they are off.
    // Every other path still requires an allowlisted staff user.
    if (isParked(env) && !parkedRequestOpen(request.method, url.pathname, env)) {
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
      svix: {
        id: request.headers.get('svix-id') || '',
        timestamp: request.headers.get('svix-timestamp') || '',
        signature: request.headers.get('svix-signature') || '',
      },
      grokSignature: request.headers.get('x-grok-signature') || '',
      fbSignature: request.headers.get('x-hub-signature-256') || '',
      // Client IP (Cloudflare sets cf-connecting-ip) for rate-limiting the public endpoints.
      clientIp: request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '',
      visitor: request.headers.get('x-lvlup-visitor') || '',
      userAgent: request.headers.get('user-agent') || '',
      rosterFeedToken: request.headers.get('x-roster-feed-token') || '',
      adsIntakeToken: request.headers.get('x-ads-intake-token') || '',
      viewAsFamily: request.headers.get('x-crm-view-as-family') || url.searchParams.get('viewAsFamily') || '',
      origin: request.headers.get('origin') || '',
      referer: request.headers.get('referer') || '',
      portalHeader: request.headers.get('x-crm-portal') || '',
      pool,
      env: handlerEnv(env),
      tokenSecret: env.CRM_TOKEN_SECRET || '',
      allowLocalTokens,
      verifyFirebase: allowLocalTokens ? undefined : (deps.verifyFirebase ?? firebaseVerifier(env, pool, deps.certProvider)),
      loaders: deps.loaders,
      redact: true,
      secrets,
      waitUntil: ctx?.waitUntil ? (promise) => ctx.waitUntil!(promise) : undefined,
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
        headers: { 'content-type': result.contentType || 'text/csv; charset=utf-8', 'cache-control': 'no-store', ...result.headers },
      }), request);
    }
    return withCors(json(result.status, result.body, secrets), request);
  } finally {
    if (owns) await closePool(pool, ctx);
  }
}
