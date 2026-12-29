/**
 * A newsletter as a list of blocks, for a bot. Version 1.
 *
 * The studio keeps a newsletter as one piece of HTML, and that stays the only thing that is saved.
 * This file turns blocks into that HTML and that HTML back into blocks, so a person can open and
 * finish what a bot started, and a bot can read what a person changed.
 *
 *   blocks -> HTML   `compileBlocks`. Each kind of block has one exact way it is written. The studio's
 *                    own buttons write a banner, a picture and a list the same way.
 *   HTML -> blocks   `parseBlocks`. A piece is given back as a typed block only when writing that block
 *                    again gives the very same HTML. Anything else comes back as an `html` block, as
 *                    it is. So reading a newsletter and saving what was read never changes a letter.
 *
 * `readDoc` checks what a bot sent. It collects every problem, each with the place it is at and what
 * to do about it, in words a model can act on. See docs/crm/NEWSLETTER-FOR-AGENTS.md.
 */
import { cleanPreheader, PREHEADER_MAX } from './newsletter-render.ts';
import { hasPhoneText, httpsUrl, NEWSLETTER_FONTS, newsletterFontStack, sanitizeNewsletterHtml, type NewsletterFont } from './newsletter-sanitize.ts';

export const NEWSLETTER_DOC_VERSION = 1;

/** The email column, in pixels. A picture is never wider. */
export const COLUMN_WIDTH = 600;
export const IMAGE_MIN_WIDTH = 40;
export const DOC_LIMITS = {
  blocks: 80,
  subject: 200,
  preheader: PREHEADER_MAX,
  text: 5000,
  heading: 200,
  listItems: 30,
  listItem: 1000,
  buttonLabel: 60,
  alt: 200,
  html: 120000,
} as const;

export type Align = 'left' | 'center' | 'right';

export type NewsletterBlock =
  | { type: 'banner'; imageId: string; alt: string; link?: string }
  | { type: 'heading'; level: 1 | 2 | 3; text: string; align?: Align; font?: NewsletterFont }
  | { type: 'text'; text: string; align?: Align; font?: NewsletterFont }
  | { type: 'list'; style: 'bullet' | 'number'; items: string[]; font?: NewsletterFont }
  | { type: 'image'; imageId: string; alt: string; width: number; align?: Align; link?: string }
  | { type: 'button'; label: string; url: string; align?: Align }
  | { type: 'divider' }
  | { type: 'spacer'; size: number }
  | { type: 'html'; html: string };

export type Problem = { at: string; problem: string };

const BLOCK_FIELDS: Record<NewsletterBlock['type'], string[]> = {
  banner: ['imageId', 'alt', 'link'],
  heading: ['level', 'text', 'align', 'font'],
  text: ['text', 'align', 'font'],
  list: ['style', 'items', 'font'],
  image: ['imageId', 'alt', 'width', 'align', 'link'],
  button: ['label', 'url', 'align'],
  divider: [],
  spacer: ['size'],
  html: ['html'],
};
export const BLOCK_TYPES = Object.keys(BLOCK_FIELDS) as NewsletterBlock['type'][];
export const DOC_FIELDS = ['version', 'brand', 'subject', 'preheader', 'audience', 'blocks'];
export const NAME_TAGS = ['first', 'last', 'family_last'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ALIGNS = ['left', 'center', 'right'];
const FONT_KEYS = Object.keys(NEWSLETTER_FONTS) as NewsletterFont[];
const FONT_OF_STACK = new Map(FONT_KEYS.map(key => [NEWSLETTER_FONTS[key] as string, key]));
const LIST_STYLE = 'margin:0 0 16px 24px;padding:0';
const ITEM_OPEN = '<li style="margin:0 0 6px 0">';
const DIVIDER = '<div style="height:1px;line-height:1px;font-size:1px;background-color:#e5e7eb;margin:24px 0">&nbsp;</div>';
/** Every tag {first} may be written as (message-merge.ts). */
const KNOWN_TAGS = new Set(['first', 'last', 'family_last', 'first_name', 'last_name', 'family_last_name', 'member_last']);
const INLINE_HELP = 'Use only <b>, <i>, <u>, <a href="https://...">, <br> and <span style="font-family:...">.';

/** A few characters of what was sent, to point at it. */
const said = (value: unknown): string => String(value).replace(/\s+/g, ' ').slice(0, 40);

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function readAttr(value: string): string {
  return value.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'").replace(/&amp;/gi, '&');
}
/** Plain words as they stand between tags. A "<" or "&" that is only a character is written as one. */
function escapeText(value: string): string {
  return value
    .replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,30}|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
function altText(value: string): string {
  return escapeAttr(value.replace(/[<>"]/g, ''));
}

/** Words that every text of a newsletter is checked for, whatever block they are in. */
function checkWords(raw: string, at: string, problems: Problem[]): void {
  if (hasPhoneText(raw)) problems.push({ at, problem: 'A newsletter cannot include a phone number, or a link that calls or texts. Take it out.' });
  for (const found of raw.matchAll(/\{\{?\s*([a-zA-Z_]+)\s*\}?\}/g)) {
    if (!KNOWN_TAGS.has(found[1].toLowerCase())) problems.push({ at, problem: `${said(found[0])} is not a name tag. The name tags are {first}, {last} and {family_last}.` });
  }
}

/**
 * A short piece of rich text, in the one way it is saved: bold, italic, underline, links, line
 * breaks and a font for a few words. Anything else is a problem, said with the tag that caused it.
 */
function inlineHtml(raw: string, at: string, problems: Problem[]): string {
  let out = '';
  let last = 0;
  const open: string[] = [];
  for (const found of raw.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g)) {
    out += escapeText(raw.slice(last, found.index));
    last = found.index + found[0].length;
    const closing = found[1] === '/';
    const name = found[2].toLowerCase();
    const attrs = found[3].trim().replace(/\/$/, '').trim();
    if (name === 'br') { if (!closing) out += '<br>'; continue; }
    if (!['b', 'strong', 'i', 'em', 'u', 'a', 'span'].includes(name)) {
      if (!closing) problems.push({ at, problem: `The tag <${name}> cannot be used here. ${INLINE_HELP}${/^(p|div|ul|ol|li|h[1-6]|img|table)$/.test(name) ? ' Use a block of its own for a paragraph, a list, a heading or a picture.' : ''}` });
      continue;
    }
    if (closing) {
      if (open[open.length - 1] !== name) {
        problems.push({ at, problem: open.length ? `</${name}> comes where </${open[open.length - 1]}> is expected. Close the tags in the order they were opened, last one first.` : `</${name}> closes a tag that was never opened. Take it out.` });
        continue;
      }
      open.pop();
      out += `</${name}>`;
      continue;
    }
    if (name === 'a') {
      const href = /^href\s*=\s*(?:"([^"]*)"|'([^']*)')$/i.exec(attrs);
      const url = href ? httpsUrl(readAttr(href[1] ?? href[2] ?? '').trim()) : null;
      if (!url) {
        problems.push({ at, problem: 'A link is written <a href="https://...">words</a>. The address must start with https:// and href is the only attribute.' });
        continue;
      }
      open.push(name);
      out += `<a href="${escapeAttr(url)}">`;
      continue;
    }
    if (name === 'span') {
      const style = /^style\s*=\s*(?:"([^"]*)"|'([^']*)')$/i.exec(attrs);
      const family = style ? /^\s*font-family\s*:\s*([^;]+?)\s*;?\s*$/i.exec(readAttr(style[1] ?? style[2] ?? '')) : null;
      const stack = family ? newsletterFontStack(family[1]) || NEWSLETTER_FONTS[family[1].trim().toLowerCase() as NewsletterFont] : null;
      if (!stack) {
        problems.push({ at, problem: `A span only sets a font, like <span style="font-family:georgia">words</span>. The fonts are ${FONT_KEYS.join(', ')}.` });
        continue;
      }
      open.push(name);
      out += `<span style="font-family:${stack}">`;
      continue;
    }
    if (attrs) {
      problems.push({ at, problem: `<${name}> takes no attributes. Write <${name}>words</${name}>.` });
      continue;
    }
    open.push(name);
    out += `<${name}>`;
  }
  out += escapeText(raw.slice(last));
  if (open.length) problems.push({ at, problem: `<${open[open.length - 1]}> is never closed. Add </${open[open.length - 1]}> after the words it is for.` });
  return out;
}

function blockStyle(align: Align | undefined, font: NewsletterFont | undefined): string {
  const parts: string[] = [];
  if (align && align !== 'left') parts.push(`text-align:${align}`);
  if (font) parts.push(`font-family:${NEWSLETTER_FONTS[font]}`);
  return parts.length ? ` style="${parts.join(';')}"` : '';
}

function pictureHtml(imageId: string, alt: string, width: number | 'full', align: Align, link: string | undefined): string {
  const full = width === 'full';
  const img = `<img src="/v1/newsletters/images/${imageId}" alt="${altText(alt)}" width="${full ? COLUMN_WIDTH : width}" data-nl-image="${imageId}" ` +
    `style="display:block;width:${full ? '100%' : width + 'px'};max-width:${full ? COLUMN_WIDTH + 'px' : '100%'};height:auto;margin-left:${align === 'left' ? '0' : 'auto'};margin-right:${align === 'right' ? '0' : 'auto'}">`;
  return `<div align="${align}" style="text-align:${align}">${link ? `<a href="${escapeAttr(link)}">${img}</a>` : img}</div>`;
}

/** One block as the studio keeps it. The block has been checked already (`readDoc`) or was read from HTML (`parseBlocks`). */
export function compileBlock(block: NewsletterBlock): string {
  switch (block.type) {
    case 'banner': return pictureHtml(block.imageId, block.alt, 'full', 'center', block.link);
    case 'image': return pictureHtml(block.imageId, block.alt, block.width, block.align || 'center', block.link);
    case 'heading': return `<h${block.level}${blockStyle(block.align, block.font)}>${block.text}</h${block.level}>`;
    case 'text': return `<p${blockStyle(block.align, block.font)}>${block.text}</p>`;
    case 'list': {
      const tag = block.style === 'number' ? 'ol' : 'ul';
      return `<${tag} style="${LIST_STYLE}${block.font ? `;font-family:${NEWSLETTER_FONTS[block.font]}` : ''}">${block.items.map(item => `${ITEM_OPEN}${item}</li>`).join('')}</${tag}>`;
    }
    case 'button': return `<p${blockStyle(block.align, undefined)}><a class="nl-btn" href="${escapeAttr(block.url)}">${escapeText(block.label)}</a></p>`;
    case 'divider': return DIVIDER;
    case 'spacer': return `<div style="height:${block.size}px;line-height:${block.size}px;font-size:1px">&nbsp;</div>`;
    case 'html': return block.html;
  }
}

export function compileBlocks(blocks: NewsletterBlock[]): string {
  return blocks.map(compileBlock).join('');
}

/** The pieces of a newsletter that stand side by side at the top: whole elements, and whatever is between them. */
function topPieces(html: string): { html: string; element: boolean }[] {
  const pieces: { html: string; element: boolean }[] = [];
  const open = /<([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/y;
  let at = 0;
  let loose = '';
  const flush = () => { if (loose) pieces.push({ html: loose, element: false }); loose = ''; };
  while (at < html.length) {
    open.lastIndex = at;
    const found = html[at] === '<' ? open.exec(html) : null;
    if (!found) {
      const next = html.indexOf('<', at + 1);
      loose += html.slice(at, next < 0 ? html.length : next);
      at = next < 0 ? html.length : next;
      continue;
    }
    const name = found[1].toLowerCase();
    let end = at + found[0].length;
    if (!['br', 'img', 'hr'].includes(name)) {
      const same = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi');
      same.lastIndex = end;
      let depth = 1;
      let closed = -1;
      for (let tag = same.exec(html); tag; tag = same.exec(html)) {
        depth += tag[1] ? -1 : 1;
        if (!depth) { closed = same.lastIndex; break; }
      }
      // A tag that is never closed: the rest is kept as it is, in one piece.
      if (closed < 0) { loose += html.slice(at); at = html.length; break; }
      end = closed;
    }
    flush();
    pieces.push({ html: html.slice(at, end), element: true });
    at = end;
  }
  flush();
  return pieces;
}

function styleOf(style: string | undefined): { align?: Align; font?: NewsletterFont } | null {
  const out: { align?: Align; font?: NewsletterFont } = {};
  if (style === undefined) return out;
  for (const part of style.split(';')) {
    const at = part.indexOf(':');
    const name = part.slice(0, at);
    const value = part.slice(at + 1);
    if (name === 'text-align' && ALIGNS.includes(value)) out.align = value as Align;
    else if (name === 'font-family' && FONT_OF_STACK.has(value)) out.font = FONT_OF_STACK.get(value);
    else return null;
  }
  return out;
}

/** Rich text that is already written the one way it is saved. Null when it is not. */
function savedInline(inner: string): string | null {
  const problems: Problem[] = [];
  return inlineHtml(inner, '', problems) === inner && !problems.length ? inner : null;
}

/** The typed block this element might be. The caller checks it by writing it again. */
function guess(el: string): NewsletterBlock | null {
  let found = /^<(h[123]|p)(?: style="([^"]*)")?>([\s\S]*)<\/\1>$/.exec(el);
  if (found) {
    const style = styleOf(found[2]);
    if (!style) return null;
    if (found[1] === 'p') {
      const button = /^<a class="nl-btn" href="([^"]*)">([^<]*)<\/a>$/.exec(found[3]);
      if (button && !style.font) return { type: 'button', label: readAttr(button[2]), url: readAttr(button[1]), ...(style.align ? { align: style.align } : {}) };
    }
    const text = savedInline(found[3]);
    if (text === null || !text) return null;
    return found[1] === 'p' ? { type: 'text', text, ...style } : { type: 'heading', level: Number(found[1][1]) as 1 | 2 | 3, text, ...style };
  }
  found = /^<(ul|ol) style="margin:0 0 16px 24px;padding:0(?:;font-family:([^";]*))?">([\s\S]*)<\/\1>$/.exec(el);
  if (found) {
    if (found[2] !== undefined && !FONT_OF_STACK.has(found[2])) return null;
    const items: string[] = [];
    for (const item of found[3].split(ITEM_OPEN).slice(1)) {
      if (!item.endsWith('</li>')) return null;
      const text = savedInline(item.slice(0, -5));
      if (text === null) return null;
      items.push(text);
    }
    if (!items.length) return null;
    return { type: 'list', style: found[1] === 'ol' ? 'number' : 'bullet', items, ...(found[2] !== undefined ? { font: FONT_OF_STACK.get(found[2]) } : {}) };
  }
  found = /^<div align="(left|center|right)" style="text-align:\1">(?:<a href="([^"]*)">)?<img src="\/v1\/newsletters\/images\/([0-9a-f-]{36})" alt="([^"]*)" width="(\d{2,3})" data-nl-image="\3" style="display:block;width:(100%|\d+px);[^"]*">(?:<\/a>)?<\/div>$/.exec(el);
  if (found) {
    const link = found[2] !== undefined ? { link: readAttr(found[2]) } : {};
    if (found[6] === '100%') return { type: 'banner', imageId: found[3], alt: readAttr(found[4]), ...link };
    return { type: 'image', imageId: found[3], alt: readAttr(found[4]), width: Number(found[5]), ...(found[1] !== 'center' ? { align: found[1] as Align } : {}), ...link };
  }
  if (el === DIVIDER) return { type: 'divider' };
  found = /^<div style="height:(\d{1,2})px;line-height:\1px;font-size:1px">&nbsp;<\/div>$/.exec(el);
  if (found) return { type: 'spacer', size: Number(found[1]) };
  return null;
}

/**
 * The saved HTML of a newsletter as blocks. Writing the blocks again (`compileBlocks`) gives the
 * same HTML, letter for letter, whatever a person or an older version of the studio made.
 */
export function parseBlocks(html: string): NewsletterBlock[] {
  const blocks: NewsletterBlock[] = [];
  for (const piece of topPieces(String(html || ''))) {
    const typed = piece.element ? guess(piece.html) : null;
    if (typed && compileBlock(typed) === piece.html) { blocks.push(typed); continue; }
    const before = blocks[blocks.length - 1];
    if (before && before.type === 'html') before.html += piece.html;
    else blocks.push({ type: 'html', html: piece.html });
  }
  return blocks;
}

type Bag = Record<string, unknown>;
const isBag = (value: unknown): value is Bag => !!value && typeof value === 'object' && !Array.isArray(value);

function words(bag: Bag, key: string, at: string, problems: Problem[], max: number, what: string): string | null {
  const value = bag[key];
  if (typeof value !== 'string' || !value.trim()) { problems.push({ at, problem: `"${key}" is missing. ${what}` }); return null; }
  if (value.length > max) { problems.push({ at, problem: `"${key}" is ${value.length} characters long. Keep it under ${max}.` }); return null; }
  checkWords(value, at, problems);
  return value;
}

function alignOf(bag: Bag, at: string, problems: Problem[], normal: Align): Align | undefined {
  if (bag.align === undefined || bag.align === null) return undefined;
  if (!ALIGNS.includes(String(bag.align))) { problems.push({ at: `${at}.align`, problem: `"${said(bag.align)}" is not a side. Use "left", "center" or "right".` }); return undefined; }
  return bag.align === normal ? undefined : bag.align as Align;
}

function fontOf(bag: Bag, at: string, problems: Problem[]): NewsletterFont | undefined {
  if (bag.font === undefined || bag.font === null || bag.font === '' || bag.font === 'default') return undefined;
  const key = String(bag.font).toLowerCase() as NewsletterFont;
  if (!FONT_KEYS.includes(key)) { problems.push({ at: `${at}.font`, problem: `"${said(bag.font)}" is not one of the fonts. Use ${FONT_KEYS.map(name => `"${name}"`).join(', ')}, or leave "font" out for the normal one. Web fonts do not work in email.` }); return undefined; }
  return key;
}

function imageOf(bag: Bag, at: string, problems: Problem[]): { imageId: string; alt: string; link?: string } | null {
  const id = String(bag.imageId ?? '').trim().toLowerCase();
  if (!UUID.test(id)) {
    problems.push({ at: `${at}.imageId`, problem: bag.src || bag.url
      ? 'A picture is named by "imageId", not by an address. Upload the file to /v1/bot/newsletters/images first and use the id it answers with.'
      : '"imageId" is missing or is not an id. Upload the picture to /v1/bot/newsletters/images first and use the id it answers with.' });
    return null;
  }
  // The words for people who cannot see the picture. A banner with no words is read out as nothing at all.
  const alt = typeof bag.alt === 'string' ? bag.alt.replace(/\s+/g, ' ').trim() : '';
  if (!alt) problems.push({ at: `${at}.alt`, problem: '"alt" is missing. Say in a few words what the picture shows, for people who cannot see it.' });
  else if (alt.length > DOC_LIMITS.alt) problems.push({ at: `${at}.alt`, problem: `"alt" is ${alt.length} characters long. Keep it under ${DOC_LIMITS.alt}.` });
  else checkWords(alt, `${at}.alt`, problems);
  let link: string | undefined;
  if (bag.link !== undefined && bag.link !== null && bag.link !== '') {
    link = httpsUrl(String(bag.link).trim()) || undefined;
    if (!link) problems.push({ at: `${at}.link`, problem: 'A link must be a full address that starts with https://.' });
  }
  return { imageId: id, alt: alt.replace(/[<>"]/g, ''), ...(link ? { link } : {}) };
}

function readBlock(value: unknown, at: string, problems: Problem[], keepHtml: ReadonlySet<string>): NewsletterBlock | null {
  if (!isBag(value)) { problems.push({ at, problem: 'A block is an object like { "type": "text", "text": "Hello" }.' }); return null; }
  const type = String(value.type ?? '') as NewsletterBlock['type'];
  if (!BLOCK_TYPES.includes(type)) {
    problems.push({ at: `${at}.type`, problem: `${value.type === undefined ? 'The block has no "type"' : `"${said(value.type)}" is not a kind of block`}. The kinds are ${BLOCK_TYPES.join(', ')}.` });
    return null;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'type' && !BLOCK_FIELDS[type].includes(key)) {
      problems.push({ at: `${at}.${key}`, problem: `${type === 'image' || type === 'html' ? 'An' : 'A'} ${type} block has no "${said(key)}". ${BLOCK_FIELDS[type].length ? `Its fields are ${BLOCK_FIELDS[type].join(', ')}.` : 'It has no fields.'}` });
    }
  }
  const count = problems.length;
  switch (type) {
    case 'banner': {
      const picture = imageOf(value, at, problems);
      return picture && problems.length === count ? { type, ...picture } : null;
    }
    case 'image': {
      const picture = imageOf(value, at, problems);
      const align = alignOf(value, at, problems, 'center');
      let width = 480;
      if (value.width !== undefined && value.width !== null) {
        width = Number(value.width);
        if (!Number.isInteger(width) || width < IMAGE_MIN_WIDTH || width > COLUMN_WIDTH) {
          problems.push({ at: `${at}.width`, problem: `"width" is a whole number of pixels from ${IMAGE_MIN_WIDTH} to ${COLUMN_WIDTH}. The email is ${COLUMN_WIDTH} wide. For a picture as wide as the email, use a banner block.` });
        }
      }
      return picture && problems.length === count ? { type, imageId: picture.imageId, alt: picture.alt, width, ...(align ? { align } : {}), ...(picture.link ? { link: picture.link } : {}) } : null;
    }
    case 'heading':
    case 'text': {
      const raw = words(value, 'text', `${at}.text`, problems, type === 'heading' ? DOC_LIMITS.heading : DOC_LIMITS.text, type === 'heading' ? 'Write the heading.' : 'Write the paragraph.');
      const text = raw === null ? null : inlineHtml(raw.trim(), `${at}.text`, problems);
      const align = alignOf(value, at, problems, 'left');
      const font = fontOf(value, at, problems);
      if (type === 'text') return text !== null && problems.length === count ? { type, text, ...(align ? { align } : {}), ...(font ? { font } : {}) } : null;
      const level = value.level === undefined || value.level === null ? 1 : Number(value.level);
      if (![1, 2, 3].includes(level)) problems.push({ at: `${at}.level`, problem: '"level" is 1, 2 or 3. 1 is the biggest heading.' });
      return text !== null && problems.length === count ? { type, level: level as 1 | 2 | 3, text, ...(align ? { align } : {}), ...(font ? { font } : {}) } : null;
    }
    case 'list': {
      const style = value.style === undefined || value.style === null ? 'bullet' : String(value.style);
      if (style !== 'bullet' && style !== 'number') problems.push({ at: `${at}.style`, problem: `"${said(style)}" is not a kind of list. Use "bullet" or "number".` });
      const font = fontOf(value, at, problems);
      const items: string[] = [];
      if (!Array.isArray(value.items) || !value.items.length) problems.push({ at: `${at}.items`, problem: '"items" is a list of the lines, like ["Bring water", "Arrive early"]. It needs at least one.' });
      else if (value.items.length > DOC_LIMITS.listItems) problems.push({ at: `${at}.items`, problem: `A list has at most ${DOC_LIMITS.listItems} lines. This one has ${value.items.length}.` });
      else value.items.forEach((item, i) => {
        const place = `${at}.items[${i}]`;
        if (typeof item !== 'string' || !item.trim()) { problems.push({ at: place, problem: 'A line of a list is a piece of text. This one is empty.' }); return; }
        if (item.length > DOC_LIMITS.listItem) { problems.push({ at: place, problem: `This line is ${item.length} characters long. Keep it under ${DOC_LIMITS.listItem}.` }); return; }
        checkWords(item, place, problems);
        items.push(inlineHtml(item.trim(), place, problems));
      });
      return problems.length === count ? { type, style: style as 'bullet' | 'number', items, ...(font ? { font } : {}) } : null;
    }
    case 'button': {
      const label = words(value, 'label', `${at}.label`, problems, DOC_LIMITS.buttonLabel, 'Write the words on the button, like "See the schedule".');
      if (label && /<[a-zA-Z/]/.test(label)) problems.push({ at: `${at}.label`, problem: 'The words on a button are plain. Take out the tags.' });
      const url = httpsUrl(String(value.url ?? '').trim());
      if (!url) problems.push({ at: `${at}.url`, problem: '"url" is where the button goes. It must be a full address that starts with https://.' });
      else checkWords(url, `${at}.url`, problems);
      const align = alignOf(value, at, problems, 'left');
      return label && url && problems.length === count ? { type, label: label.replace(/\s+/g, ' ').trim(), url, ...(align ? { align } : {}) } : null;
    }
    case 'divider': return problems.length === count ? { type } : null;
    case 'spacer': {
      const size = value.size === undefined || value.size === null ? 24 : Number(value.size);
      if (!Number.isInteger(size) || size < 8 || size > 64) problems.push({ at: `${at}.size`, problem: '"size" is the height of the gap in pixels, a whole number from 8 to 64.' });
      return problems.length === count ? { type, size } : null;
    }
    case 'html': {
      if (typeof value.html !== 'string' || !value.html) { problems.push({ at: `${at}.html`, problem: '"html" is missing. An html block holds a part of a newsletter that a person made in the studio. Send it back as you read it.' }); return null; }
      // A part a person made, sent back as it was read: kept as it is.
      if (keepHtml.has(value.html)) return { type, html: value.html };
      let clean = '';
      try { clean = sanitizeNewsletterHtml(value.html); }
      catch { problems.push({ at: `${at}.html`, problem: 'A newsletter cannot include a phone number, or a link that calls or texts. Take it out.' }); return null; }
      checkWords(value.html.replace(/<[^>]*>/g, ' '), `${at}.html`, problems);
      // A picture from another website is how an email is followed. A bot uses uploaded pictures only.
      if (/<img\b(?![^>]*\ssrc="\/v1\/newsletters\/images\/[0-9a-f-]{36}")/i.test(clean)) {
        problems.push({ at: `${at}.html`, problem: 'An html block can only show pictures that were uploaded to /v1/bot/newsletters/images. Use an image or banner block for a new picture.' });
      }
      if (!clean.trim()) problems.push({ at: `${at}.html`, problem: 'Nothing was left of this html after it was cleaned. Use the other kinds of block for new parts.' });
      return problems.length === count ? { type, html: clean } : null;
    }
  }
}

export type DocRead = {
  subject?: string;
  preheader?: string;
  blocks?: NewsletterBlock[];
  /** The HTML the studio keeps, when blocks were sent. */
  html?: string;
  /** Every picture the blocks use, with the place it is named at. */
  images: { id: string; at: string }[];
};

/**
 * Checks a newsletter a bot sent. `whole` is a new newsletter, which needs a subject and blocks. An
 * update may leave out what stays as it is. `keepHtml` holds the html blocks the saved newsletter
 * already has: those were made by a person and pass as they are.
 */
export function readDoc(value: unknown, opts: { whole: boolean; keepHtml?: ReadonlySet<string> }): { ok: true; doc: DocRead } | { ok: false; problems: Problem[] } {
  const problems: Problem[] = [];
  if (!isBag(value)) return { ok: false, problems: [{ at: 'newsletter', problem: 'Send the newsletter as a JSON object with "version", "subject" and "blocks".' }] };
  if (value.version === undefined) problems.push({ at: 'version', problem: `Add "version": ${NEWSLETTER_DOC_VERSION}. It says which shape of newsletter this is.` });
  else if (value.version !== NEWSLETTER_DOC_VERSION) problems.push({ at: 'version', problem: `This server reads version ${NEWSLETTER_DOC_VERSION} only. Send "version": ${NEWSLETTER_DOC_VERSION}.` });
  for (const key of Object.keys(value)) {
    if (!DOC_FIELDS.includes(key)) problems.push({ at: key, problem: `A newsletter has no "${said(key)}". Its fields are ${DOC_FIELDS.join(', ')}.` });
  }
  const doc: DocRead = { images: [] };
  if (value.subject !== undefined || opts.whole) {
    const subject = typeof value.subject === 'string' ? value.subject.replace(/\s+/g, ' ').trim() : '';
    if (!subject) problems.push({ at: 'subject', problem: '"subject" is missing. Write the subject line of the email.' });
    else if (subject.length > DOC_LIMITS.subject) problems.push({ at: 'subject', problem: `The subject is ${subject.length} characters long. Keep it under ${DOC_LIMITS.subject}. About 50 reads best on a phone.` });
    else if (/<[a-zA-Z/]/.test(subject)) problems.push({ at: 'subject', problem: 'The subject is plain words. Take out the tags.' });
    else if (/\{\{?\s*[a-zA-Z_]+\s*\}?\}/.test(subject)) problems.push({ at: 'subject', problem: 'A name tag like {first} is not filled in in the subject. Write the subject without one.' });
    else { checkWords(subject, 'subject', problems); doc.subject = subject; }
  }
  if (value.preheader !== undefined && value.preheader !== null) {
    const line = typeof value.preheader === 'string' ? cleanPreheader(value.preheader) : null;
    if (line === null) problems.push({ at: 'preheader', problem: '"preheader" is a short piece of plain text, or leave it out.' });
    else if (line.length > DOC_LIMITS.preheader) problems.push({ at: 'preheader', problem: `The preview line is ${line.length} characters long. Keep it under ${DOC_LIMITS.preheader}. About 90 show in an inbox.` });
    else if (/<[a-zA-Z/]/.test(line)) problems.push({ at: 'preheader', problem: 'The preview line is plain words. Take out the tags.' });
    else if (/\{\{?\s*[a-zA-Z_]+\s*\}?\}/.test(line)) problems.push({ at: 'preheader', problem: 'A name tag like {first} is not filled in in the preview line. Write it without one.' });
    else { checkWords(line, 'preheader', problems); doc.preheader = line; }
  }
  if (value.blocks !== undefined || opts.whole) {
    if (!Array.isArray(value.blocks) || !value.blocks.length) problems.push({ at: 'blocks', problem: '"blocks" is the list of parts of the newsletter, from top to bottom. It needs at least one.' });
    else if (value.blocks.length > DOC_LIMITS.blocks) problems.push({ at: 'blocks', problem: `A newsletter has at most ${DOC_LIMITS.blocks} blocks. This one has ${value.blocks.length}. A short newsletter is read more.` });
    else {
      const blocks: NewsletterBlock[] = [];
      value.blocks.forEach((item, i) => {
        const block = readBlock(item, `blocks[${i}]`, problems, opts.keepHtml || new Set());
        if (!block) return;
        if (block.type === 'banner' && i > 0) problems.push({ at: `blocks[${i}]`, problem: 'A banner is the first block. Move it to the top, or use an image block here.' });
        if (block.type === 'banner' || block.type === 'image') doc.images.push({ id: block.imageId, at: `blocks[${i}].imageId` });
        if (block.type === 'html') for (const found of block.html.matchAll(/\/v1\/newsletters\/images\/([0-9a-f-]{36})/gi)) doc.images.push({ id: found[1].toLowerCase(), at: `blocks[${i}].html` });
        blocks.push(block);
      });
      if (!problems.length) {
        const html = compileBlocks(blocks);
        if (html.length > DOC_LIMITS.html) problems.push({ at: 'blocks', problem: `The newsletter is too long: ${html.length} characters of HTML, and the most is ${DOC_LIMITS.html}. Take some blocks out.` });
        else if (!blocks.some(block => block.type !== 'divider' && block.type !== 'spacer')) problems.push({ at: 'blocks', problem: 'The newsletter has only gaps and lines. Add a heading, a text or a picture.' });
        else { doc.blocks = blocks; doc.html = html; }
      }
    }
  }
  return problems.length ? { ok: false, problems: problems.slice(0, 40) } : { ok: true, doc };
}
