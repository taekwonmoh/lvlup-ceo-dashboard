/**
 * Refuses a load or a verify against a known live database, and against any
 * host other than the one the operator passed. The connection string is never
 * returned or logged.
 */
export const DENIED_PROJECT_REFS = ['xxyndswrierztzdbjvrd', 'belfzlyvgjheudxhviyt'] as const;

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
  if (!expect || host !== expect) return 'host does not match --expect-host';
  return null;
}
