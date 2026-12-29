/**
 * Private links in a stored message, hidden before the words reach a staff page.
 *
 * Some links let whoever holds them act as the family: change a card, pay a share, run a party,
 * see a camp spot, sign in. The family gets the full link in the message. The message log does
 * not need it: staff can always make a fresh link. So every staff read of a stored body goes
 * through `hidePrivateLinks`, which keeps the start of the address and takes the rest away:
 *
 *   https://staff.example.test/crm/preview/card-update.html?t=abc123...
 *   becomes
 *   https://staff.example.test/crm/preview/card-update.html (link hidden)
 *
 * Nothing stored is changed. `textShown` in auth.ts calls this for every staff login, owners included.
 *
 * A link is private when:
 *   1. it is one of the pages below and carries anything after the page (a code, a query, a fragment), or
 *   2. it has a query or fragment value under a name that carries a secret (t, token, code, key ...), or
 *   3. any part of it looks like a made-up code: long, no spaces, letters mixed with digits.
 * A plain public link (a class page, an event page, a shop page with a school and a product) is left alone.
 */

/** Pages that are private by what they are. Matched as one whole part of the path, ".html" or not. */
const PRIVATE_PAGES = new Set([
  'card-update', 'card-rescue', 'split-setup', 'my-class', 'party-host', 'party-rsvp', 'camp-spot',
  'family-calendar', 'family-email', 'member-answers', 'unsubscribe', 'waiver-sign', 'event-pay', 'pay',
  'sign-in', 'signin', 'login', 'finish-sign-in', 'action', 'invite', 'invites', 'host', 'h', 'p', 'gift',
]);
/** Names that carry a secret in a query or a fragment. */
const SECRET_NAMES = new Set([
  't', 'token', 'k', 'key', 'code', 'c', 's', 'sig', 'signature', 'oobcode', 'apikey', 'link', 'invite', 'auth',
  'access_token', 'id_token', 'session', 'secret', 'pass', 'otp', 'magic', 'h', 'host', 'guest',
]);
/** Names that never do, whatever their value looks like. */
const PUBLIC_NAMES = /^(utm_[a-z]+|school|gym|location|product|ref|source|v|q|lang|tab|view|date|month|week|day)$/;

export const LINK_HIDDEN = '(link hidden)';

const URL_RE = /\b(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:[/?#][^\s<>"'`]*)?/gi;
/** A link stored without its site, such as "/crm/preview/card-rescue.html?t=...". */
const PATH_RE = /(^|[\s("'=])(\/[A-Za-z0-9/_.~%-]+[?#][^\s<>"'`]+)/g;

/** Long, no spaces, letters with digits (or a long run of mixed capitals): a code somebody made up, not a word. */
function looksMadeUp(value: string): boolean {
  let words = value;
  try { words = decodeURIComponent(value); } catch { /* keep it as it is */ }
  if (words.length < 16 || !/^[A-Za-z0-9_.~+/=:-]+$/.test(words)) return false;
  if (/\d/.test(words) && /[A-Za-z]/.test(words)) return true;
  return words.length >= 24 && /[a-z][A-Z]|[A-Z][a-z][A-Z]/.test(words);
}

const pageName = (segment: string) => segment.toLowerCase().replace(/\.(html?|ics|php)$/, '');

function secretIn(pairs: string): boolean {
  if (!pairs) return false;
  // "a=b&c=d", or one bare code.
  if (!pairs.includes('=')) return looksMadeUp(pairs);
  return pairs.split(/[&;]/).some(pair => {
    const at = pair.indexOf('=');
    const name = (at < 0 ? pair : pair.slice(0, at)).toLowerCase();
    const value = at < 0 ? '' : pair.slice(at + 1);
    if (!value) return false;
    if (SECRET_NAMES.has(name)) return true;
    if (PUBLIC_NAMES.test(name)) return false;
    return looksMadeUp(value);
  });
}

/** The start of a private link that is safe to show, or null when the link is not private. */
function safeStart(link: string): string | null {
  const scheme = /^https?:\/\//i.exec(link)?.[0] || '';
  const rest = link.slice(scheme.length);
  const cut = rest.search(/[?#]/);
  const before = cut < 0 ? rest : rest.slice(0, cut);
  const after = cut < 0 ? '' : rest.slice(cut);
  const query = after.startsWith('?') ? after.slice(1).split('#')[0] : '';
  const fragment = after.includes('#') ? after.slice(after.indexOf('#') + 1) : '';
  const parts = before.split('/');
  const host = parts[0];
  const segments = parts.slice(1);
  const show = (count: number) => scheme + [host, ...segments.slice(0, count)].join('/').replace(/\/+$/, '');

  for (let at = 0; at < segments.length; at += 1) {
    const segment = segments[at];
    if (looksMadeUp(segment.replace(/\.(html?|ics)$/, ''))) return show(at);
    if (!PRIVATE_PAGES.has(pageName(segment))) continue;
    const more = segments.slice(at + 1).some(Boolean);
    // The page alone gives nothing away. With a code after it, it does.
    if (more || query || fragment.replace(/^[!/]+/, '')) return show(at + 1);
  }
  if (secretIn(query) || secretIn(fragment.replace(/^[!/?]+/, ''))) return show(segments.length);
  return null;
}

/** The same words with every private link cut down to its start and "(link hidden)". */
export function hidePrivateLinks(text: string): string {
  if (!text || (!text.includes('/') && !text.includes('?') && !text.includes('#'))) return text;
  const tidy = (link: string): { link: string; tail: string } => {
    const tail = /[.,;:!?)\]]+$/.exec(link)?.[0] || '';
    return { link: tail ? link.slice(0, -tail.length) : link, tail };
  };
  const swap = (found: string, withSite: boolean): string => {
    const { link, tail } = tidy(found);
    const start = safeStart(withSite ? link : 'x.invalid' + link);
    if (start == null) return found;
    return `${withSite ? start : start.slice('x.invalid'.length) || '/'} ${LINK_HIDDEN}${tail}`;
  };
  return text
    .replace(URL_RE, found => swap(found, true))
    .replace(PATH_RE, (_all, lead: string, path: string) => lead + swap(path, false));
}

/** True when the words hold a link this file would hide. For tests and checks. */
export function hasPrivateLink(text: string): boolean {
  return hidePrivateLinks(text) !== text;
}
