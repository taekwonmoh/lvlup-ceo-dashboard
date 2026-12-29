/**
 * Allowlist sanitizer for newsletter HTML.
 * Scripts, event handlers, iframes, and phone links are removed.
 * Images may be https, cid, or a studio image path.
 */

const ALLOWED = new Set([
  'p', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'ul', 'ol', 'li',
  'strong', 'em', 'b', 'i', 'u', 'a', 'img', 'table', 'thead', 'tbody',
  'tr', 'td', 'th', 'hr', 'blockquote',
]);

const VOID = new Set(['br', 'img', 'hr']);

const STYLE_PROPS = new Set([
  'text-align', 'width', 'max-width', 'height', 'float', 'display',
  'margin', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom',
  'padding', 'border-radius', 'background', 'background-color', 'color',
  'font-weight', 'font-size', 'line-height', 'text-decoration',
]);

/**
 * The fonts a newsletter may name. Every one is on the phones and computers families read on, so
 * nothing is fetched. The names have no quotation marks, so a stack fits inside style="".
 */
export const NEWSLETTER_FONTS = {
  system: '-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif',
  arial: 'Arial, Helvetica, sans-serif',
  georgia: 'Georgia, Times New Roman, Times, serif',
  times: 'Times New Roman, Times, serif',
  trebuchet: 'Trebuchet MS, Lucida Grande, Tahoma, sans-serif',
  verdana: 'Verdana, Geneva, sans-serif',
  mono: 'Courier New, Courier, monospace',
} as const;

export type NewsletterFont = keyof typeof NEWSLETTER_FONTS;

const fontWords = (value: string) => value.replace(/["']/g, '').split(',').map(part => part.replace(/\s+/g, ' ').trim().toLowerCase()).join(',');
const FONT_BY_WORDS = new Map(Object.values(NEWSLETTER_FONTS).map(stack => [fontWords(stack), stack]));

/** The stack as it is kept, when the value names one of the fonts above and nothing else. A browser adds quotation marks: those are read. */
export function newsletterFontStack(value: string): string | null {
  return FONT_BY_WORDS.get(fontWords(String(value || ''))) || null;
}

const PHONE_TEXT = /\b(?:tel|sms):|(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/i;

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Text from an attribute, as it reads. Without this "A &amp; B" was escaped once more on every save. */
function readAttr(value: string): string {
  return value.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'").replace(/&amp;/gi, '&');
}

export function httpsUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    if (url.hostname === 'player.vimeo.com' || url.hostname === 'vimeo.com' || url.hostname.endsWith('.vimeo.com')) {
      url.searchParams.set('texttrack', 'false');
    }
    return url.toString();
  } catch {
    return null;
  }
}

function imageSrc(value: string): string | null {
  const src = String(value || '').trim();
  if (/^cid:[A-Za-z0-9._-]{1,80}$/.test(src)) return src;
  if (/^\/v1\/newsletters\/images\/[0-9a-f-]{36}$/i.test(src)) return src.toLowerCase();
  return httpsUrl(src);
}

function cleanStyle(raw: string): string {
  const kept: string[] = [];
  for (const part of String(raw || '').split(';')) {
    const idx = part.indexOf(':');
    if (idx < 1) continue;
    const name = part.slice(0, idx).trim().toLowerCase();
    const value = part.slice(idx + 1).trim();
    if (name === 'font-family') {
      // One of the listed stacks, word for word. Any other font is dropped, so nothing is fetched and nothing is run.
      const stack = newsletterFontStack(value);
      if (stack) kept.push(`font-family:${stack}`);
      continue;
    }
    if (!STYLE_PROPS.has(name)) continue;
    if (!value || /url\s*\(|expression|javascript:|behavior/i.test(value)) continue;
    if (!/^[#a-zA-Z0-9%.,()\s-]+$/.test(value)) continue;
    kept.push(`${name}:${value}`);
  }
  return kept.join(';');
}

function cleanAttrs(tag: string, raw: string): string {
  const attrs: string[] = [];
  const re = /([a-zA-Z:_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw))) {
    const name = match[1].toLowerCase();
    const value = readAttr(match[3] ?? match[4] ?? match[5] ?? '');
    if (name.startsWith('on') || name === 'srcset') continue;
    if (name === 'style') {
      const style = cleanStyle(value);
      if (style) attrs.push(`style="${escapeAttr(style)}"`);
      continue;
    }
    if (tag === 'a' && name === 'href') {
      const href = httpsUrl(value);
      if (href) attrs.push(`href="${escapeAttr(href)}"`);
      continue;
    }
    if (tag === 'a' && (name === 'class' || name === 'data-nl-btn') && (value === 'nl-btn' || value === '1')) {
      attrs.push('class="nl-btn"');
      continue;
    }
    if (tag === 'img' && name === 'src') {
      const src = imageSrc(value);
      if (src) attrs.push(`src="${escapeAttr(src)}"`);
      continue;
    }
    if (tag === 'img' && (name === 'alt' || name === 'width' || name === 'height' || name === 'data-nl-image')) {
      attrs.push(`${name}="${escapeAttr(value.replace(/[<>"]/g, ''))}"`);
      continue;
    }
    if (tag === 'img' && name === 'align' && /^(left|center|right)$/i.test(value)) {
      attrs.push(`align="${value.toLowerCase()}"`);
      continue;
    }
    if ((tag === 'td' || tag === 'th' || tag === 'table' || tag === 'div' || tag === 'p') && name === 'align') {
      if (/^(left|center|right)$/i.test(value)) attrs.push(`align="${value.toLowerCase()}"`);
    }
    if ((tag === 'td' || tag === 'th') && (name === 'colspan' || name === 'rowspan')) {
      if (/^\d{1,2}$/.test(value)) attrs.push(`${name}="${value}"`);
    }
  }
  return attrs.length ? ' ' + attrs.join(' ') : '';
}

/** Does this text hold a phone number or a call or text link? A newsletter with one is refused. */
export function hasPhoneText(text: string): boolean {
  return PHONE_TEXT.test(String(text || ''));
}

export function sanitizeNewsletterHtml(input: string): string {
  const source = String(input ?? '');
  const stripped = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|iframe|object|embed|link|meta|form|input|button|textarea|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|object|embed|link|meta|form|input|button|textarea|svg)[^>]*>/gi, '');
  const html = stripped.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (all, tagName: string, attrs: string) => {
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
      return cleaned.includes('href=') ? `<a${cleaned}>` : '';
    }
    return `<${tag}${cleanAttrs(tag, attrs)}>`;
  });
  if (PHONE_TEXT.test(source) || PHONE_TEXT.test(html.replace(/<[^>]+>/g, ' '))) {
    throw new Error('phone_not_accepted');
  }
  return html;
}

export function newsletterPlainText(html: string): string {
  return String(html || '')
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<img\b[^>]*alt="([^"]*)"[^>]*>/gi, ' $1 ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function imageIdsInHtml(html: string): string[] {
  const ids = new Set<string>();
  String(html || '').replace(/\/v1\/newsletters\/images\/([0-9a-f-]{36})/gi, (_all, id: string) => {
    ids.add(id.toLowerCase());
    return _all;
  });
  return [...ids];
}
