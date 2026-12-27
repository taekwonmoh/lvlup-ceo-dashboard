/**
 * Allowlist sanitizer for staff newsletters. Scripts, event handlers, and
 * non-HTTPS URLs are removed. Images must be https.
 */
const ALLOWED = new Set([
  'p', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'ul', 'ol', 'li',
  'strong', 'em', 'b', 'i', 'u', 'a', 'img', 'table', 'thead', 'tbody',
  'tr', 'td', 'th', 'hr', 'blockquote',
]);

const VOID = new Set(['br', 'img', 'hr']);

function httpsUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function cleanAttrs(tag: string, raw: string): string {
  const attrs: string[] = [];
  const re = /([a-zA-Z:_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw))) {
    const name = match[1].toLowerCase();
    const value = match[3] ?? match[4] ?? match[5] ?? '';
    if (name.startsWith('on') || name === 'style' || name === 'srcset') continue;
    if (tag === 'a' && name === 'href') {
      const href = httpsUrl(value);
      if (href) attrs.push(`href="${href.replace(/"/g, '')}"`);
      continue;
    }
    if (tag === 'img' && name === 'src') {
      const src = httpsUrl(value);
      if (src) attrs.push(`src="${src.replace(/"/g, '')}"`);
      continue;
    }
    if (tag === 'img' && (name === 'alt' || name === 'width' || name === 'height')) {
      attrs.push(`${name}="${value.replace(/[<>"]/g, '')}"`);
    }
    if ((tag === 'td' || tag === 'th') && (name === 'colspan' || name === 'rowspan')) {
      if (/^\d{1,2}$/.test(value)) attrs.push(`${name}="${value}"`);
    }
  }
  return attrs.length ? ' ' + attrs.join(' ') : '';
}

export function sanitizeNewsletterHtml(input: string): string {
  const source = String(input ?? '');
  if (!source.trim()) throw new Error('empty');
  const stripped = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|iframe|object|embed|link|meta|form|input|button|textarea|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|link|meta|form|input|button|textarea|svg)[^>]*>/gi, '');
  return stripped.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (all, tagName: string, attrs: string) => {
    const tag = tagName.toLowerCase();
    if (!ALLOWED.has(tag)) return '';
    const closing = all.startsWith('</');
    if (closing) return VOID.has(tag) ? '' : `</${tag}>`;
    if (tag === 'img') {
      const cleaned = cleanAttrs(tag, attrs);
      return cleaned.includes('src=') ? `<img${cleaned}>` : '';
    }
    if (tag === 'a') {
      const cleaned = cleanAttrs(tag, attrs);
      return cleaned.includes('href=') ? `<a${cleaned}>` : '<a>';
    }
    return `<${tag}${cleanAttrs(tag, attrs)}>`;
  });
}

export function htmlHasUnsafeImage(html: string): boolean {
  return /<img\b/i.test(html) && !/<img\b[^>]*\ssrc="https:\/\//i.test(html);
}
