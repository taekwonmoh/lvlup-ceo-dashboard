/**
 * Google signing-cert provider + Firebase bearer verifier for the Worker.
 *
 * This is the piece that was missing in production: `firebase-auth.ts` verifies a
 * token against RSA public keys handed to it but "does not fetch Google", and the
 * live dispatch path never called it. Here we fetch Google's public x509 certs,
 * cache them in-isolate honoring the response `Cache-Control: max-age`, refetch on
 * a `kid` miss or expiry, convert each X.509 certificate to an SPKI public-key PEM
 * (what `verifyFirebaseIdToken` consumes), and wire verification into an injectable
 * provider so tests stay network-free.
 *
 * Only Google's PUBLIC certs are fetched. No secret or service-account credential
 * is involved; nothing here is ever logged.
 */
import { CrmError } from '../../src/errors.ts';
import { firebaseTokenKid, verifyFirebaseIdToken, type FirebaseClaims } from '../../src/firebase-auth.ts';
import type { Actor } from '../../src/auth.ts';
import { firebaseActor, parkedAllowlistAdmin } from '../../src/firebase-identity.ts';
import { applyParentMatch, type ParentMatch } from '../../src/parent-identity.ts';

export const GOOGLE_SECURETOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

/** Floor for the cache lifetime when the response carries no usable `max-age`. */
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour

export type CertProvider = {
  /** Current signing certs as SPKI public-key PEMs keyed by `kid`. Pass the token's
   *  `kid` so an unknown key forces one refetch (cert rotation) before giving up. */
  getCerts(kid?: string): Promise<Record<string, string>>;
};

type CertDeps = {
  fetch?: typeof fetch;
  now?: () => number;
};

// ---- X.509 certificate -> SPKI public-key PEM (pure, runtime-agnostic) --------

function pemToDer(pem: string): Uint8Array {
  const body = pem.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function derToPem(der: Uint8Array, label: string): string {
  let bin = '';
  for (let i = 0; i < der.length; i++) bin += String.fromCharCode(der[i]);
  const b64 = btoa(bin).replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

type Tlv = { tag: number; contentStart: number; end: number };

function readTlv(der: Uint8Array, offset: number): Tlv {
  const tag = der[offset];
  let p = offset + 1;
  let len = der[p++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | der[p++];
  }
  return { tag, contentStart: p, end: p + len };
}

// OID 1.2.840.113549.1.1.1 rsaEncryption. The SubjectPublicKeyInfo SEQUENCE is the
// only child of tbsCertificate that carries exactly this OID (the signature field
// carries sha256WithRSAEncryption, ...01 01 0B, which does not match).
const RSA_ENCRYPTION_OID = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

function containsBytes(hay: Uint8Array, needle: number[]): boolean {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * Extract the SubjectPublicKeyInfo from an X.509 certificate PEM and return it as a
 * standalone `-----BEGIN PUBLIC KEY-----` (SPKI) PEM — exactly the format
 * `verifyFirebaseIdToken` imports. RSA keys only (Firebase ID tokens are RS256).
 */
export function spkiPemFromX509(certPem: string): string {
  const der = pemToDer(certPem);
  const cert = readTlv(der, 0); // Certificate ::= SEQUENCE
  if (cert.tag !== 0x30) throw new CrmError(500, 'bad_cert', 'Signing certificate is malformed.');
  const tbs = readTlv(der, cert.contentStart); // tbsCertificate ::= SEQUENCE (first child)
  if (tbs.tag !== 0x30) throw new CrmError(500, 'bad_cert', 'Signing certificate is malformed.');
  let p = tbs.contentStart;
  while (p < tbs.end) {
    const child = readTlv(der, p);
    if (child.tag === 0x30 && containsBytes(der.subarray(child.contentStart, child.end), RSA_ENCRYPTION_OID)) {
      return derToPem(der.subarray(p, child.end), 'PUBLIC KEY');
    }
    p = child.end;
  }
  throw new CrmError(500, 'bad_cert', 'Signing certificate has no RSA public key.');
}

// ---- Cert cache + fetch -------------------------------------------------------

function parseMaxAgeMs(header: string | null): number {
  if (!header) return DEFAULT_TTL_MS;
  const match = /max-age\s*=\s*(\d+)/i.exec(header);
  if (!match) return DEFAULT_TTL_MS;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_TTL_MS;
  return seconds * 1000;
}

export function createGoogleCertProvider(deps: CertDeps = {}): CertProvider {
  const doFetch = deps.fetch || fetch;
  const now = deps.now || (() => Date.now());
  let cache: { certs: Record<string, string>; expiresAt: number } | null = null;

  async function refresh(): Promise<Record<string, string>> {
    let res: Response;
    try {
      res = await doFetch(GOOGLE_SECURETOKEN_CERTS_URL, { headers: { accept: 'application/json' } });
    } catch {
      if (cache) return cache.certs; // serve the last good certs through a transient blip
      throw new CrmError(503, 'auth_unavailable', 'Sign-in is temporarily unavailable.');
    }
    if (!res.ok) {
      if (cache) return cache.certs;
      throw new CrmError(503, 'auth_unavailable', 'Sign-in is temporarily unavailable.');
    }
    const raw = (await res.json()) as Record<string, string>;
    const certs: Record<string, string> = {};
    for (const [kid, certPem] of Object.entries(raw)) {
      try { certs[kid] = spkiPemFromX509(certPem); } catch { /* skip an unparseable cert, keep the rest */ }
    }
    cache = { certs, expiresAt: now() + parseMaxAgeMs(res.headers.get('cache-control')) };
    return certs;
  }

  return {
    async getCerts(kid?: string) {
      const fresh = cache && now() < cache.expiresAt;
      const hasKid = !kid || (cache != null && kid in cache.certs);
      if (cache && fresh && hasKid) return cache.certs;
      return refresh();
    },
  };
}

// ---- Verifier ----------------------------------------------------------------

export type FirebaseVerifier = (token: string) => Promise<Actor>;

/**
 * Build the live bearer verifier: validate a Firebase ID token against the current
 * Google certs and map its signed claims to an {@link Actor}. A token that is not a
 * well-formed RS256 JWT (e.g. a local HMAC session token) is rejected up front with
 * no network fetch, so the local-token lockout never leaks into a Google call.
 */
export function createFirebaseVerifier(input: {
  projectId: string;
  certProvider: CertProvider;
  now?: () => number;
  /**
   * Read-only CRM lookup for a verified email. Used only when the token has no
   * staff `crm` claim. Omit it and a parent stays on the empty member actor.
   */
  lookupParent?: (email: string) => Promise<ParentMatch | null>;
  /**
   * Set only when `CRM_PARKED` is exactly `"1"`. A signature-verified token
   * with `email_verified: true` whose email is in this set becomes an admin
   * even with no `crm` claim. Omit it and that grant never runs.
   */
  parkedAllowlist?: ReadonlySet<string>;
  /**
   * Set only when `STAFF_ACCESS_LOOKUP_ENABLED` is exactly `"1"`.
   * A staff_users row replaces the claim. Parked allowlist admins return
   * before this runs. Omit it and the signed claim stays the authority.
   */
  lookupStaff?: (email: string) => Promise<Actor | null>;
}): FirebaseVerifier {
  const { projectId, certProvider } = input;
  const nowSec = () => Math.floor((input.now ? input.now() : Date.now()) / 1000);
  return async (token: string) => {
    const kid = firebaseTokenKid(token);
    if (!kid) throw new CrmError(401, 'unauthorized', 'Sign in required.');
    const certs = await certProvider.getCerts(kid);
    const verified: FirebaseClaims = await verifyFirebaseIdToken(token, { projectId, certs, nowSec: nowSec() });
    // Sign-in takes a token without the claim. Only a boolean true marks the email as verified.
    const emailVerified = verified.claims.email_verified === true;
    const withFamily = async (found: Actor): Promise<Actor> => {
      const actor = emailVerified ? { ...found, emailVerified } : found;
      if (!input.lookupParent) return actor;
      const match = await input.lookupParent(actor.email);
      return applyParentMatch(actor, match);
    };
    if (input.parkedAllowlist) {
      const admin = parkedAllowlistAdmin(verified, input.parkedAllowlist);
      if (admin) return withFamily(admin);
    }
    let actor = firebaseActor(verified);
    if (input.lookupStaff) {
      const fromRow = await input.lookupStaff(actor.email);
      if (fromRow && (fromRow.role === 'admin' || fromRow.role === 'staff')) {
        actor = { ...fromRow, exp: verified.exp };
      } else if (fromRow && fromRow.role === 'member') {
        actor = { ...fromRow, exp: verified.exp };
      }
    }
    return withFamily(actor);
  };
}
