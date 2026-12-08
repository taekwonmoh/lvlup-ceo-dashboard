/**
 * Refuses a load against any database other than the CRM test project.
 * The connection string is never returned or logged.
 *
 * Commit is allowed only when the URL names project ref fzsnmkcayqhwsvicwppb
 * (direct host or the pooler user for that ref) and the host equals --expect-host.
 */
export const DENIED_PROJECT_REFS = ['xxyndswrierztzdbjvrd', 'belfzlyvgjheudxhviyt'] as const;

export const ALLOWED_PROJECT_REF = 'fzsnmkcayqhwsvicwppb';

export const ALLOWED_DIRECT_HOST = `db.${ALLOWED_PROJECT_REF}.supabase.co`;

export function targetRefusal(connectionString: string, expectHost: string): string | null {
  let host = '';
  try {
    host = new URL(connectionString).hostname.toLowerCase();
  } catch {
    return 'connection string is not usable';
  }
  const expect = String(expectHost || '').trim().toLowerCase();
  const haystack = `${connectionString}\n${host}\n${expect}`.toLowerCase();
  if (DENIED_PROJECT_REFS.some(ref => haystack.includes(ref.toLowerCase()))) {
    return 'known live project';
  }
  if (!haystack.includes(ALLOWED_PROJECT_REF)) return 'host is not the test project';
  if (!expect || host !== expect) return 'host does not match --expect-host';
  return null;
}

/** Commit also requires the dry-run manifest hash, as a prefix of at least 8 hex chars. */
export function loadConfirmRefusal(manifestSha: string, confirm: string): string | null {
  const sha = String(manifestSha || '').trim().toLowerCase();
  const given = String(confirm || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(given)) return 'LOAD_CONFIRM must be the dry-run manifest sha256 prefix';
  if (!sha.startsWith(given)) return 'LOAD_CONFIRM does not match this manifest';
  return null;
}

export function markerRefusal(kinds: readonly string[]): string | null {
  if (kinds.some(kind => String(kind) === 'test_copy')) return null;
  return 'environment marker missing';
}
