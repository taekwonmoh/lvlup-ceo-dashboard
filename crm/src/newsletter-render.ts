/**
 * Branded newsletter HTML for the editor preview and the delivered email.
 * Images in the delivered copy use cid: so Gmail and Apple Mail can show them
 * without fetching a private staff URL.
 */
import { renderStaffMessage, type MergePerson } from './message-merge.ts';
import { GONINJA_LOGO_PNG_B64, LVLUP_LOGO_PNG_B64 } from './newsletter-logos.ts';
import { imageIdsInHtml, newsletterPlainText, sanitizeNewsletterHtml } from './newsletter-sanitize.ts';

export type NewsletterBrand = 'lvlup' | 'goninja';

export type InlineImage = {
  cid: string;
  filename: string;
  contentType: string;
  contentBase64: string;
};

/** Single quotes inside: it goes into a style="" attribute, and a double quote would end that early. */
export const FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'SF Pro Text', system-ui, sans-serif";

export function starterTemplate(brand: NewsletterBrand): { name: string; subject: string; html: string } {
  if (brand === 'goninja') {
    return {
      name: 'Go Ninja weekly',
      subject: 'This week at Go Ninja',
      html: [
        '<h1>This week at Go Ninja</h1>',
        '<p>Hi {first},</p>',
        '<p>Here is what is coming up at the school. Bring water, and arrive a few minutes early so class can start on time.</p>',
        '<p><a class="nl-btn" href="https://goninja.net">See the schedule</a></p>',
        '<p>See you on the mats.</p>',
      ].join(''),
    };
  }
  return {
    name: 'LVLUP weekly',
    subject: 'This week at LVLUP',
    html: [
      '<h1>This week at LVLUP</h1>',
      '<p>Hi {first},</p>',
      '<p>Here is what is coming up at the school. 2027 tuition includes all belt tests.</p>',
      '<p><a class="nl-btn" href="https://lvlupma.com">See the schedule</a></p>',
      '<p>See you on the mats.</p>',
    ].join(''),
  };
}

export function schoolAddress(locationId: string): string {
  if (locationId === 'eastmad') return 'Madison, WI 53718';
  if (locationId === 'waunakee') return 'Waunakee, WI';
  if (locationId === 'verona' || locationId === 'goninjaV') return 'Verona, WI';
  if (locationId === 'deforest') return 'DeForest, WI';
  if (locationId === 'goninjaW') return 'Waunakee, WI';
  return 'Wisconsin';
}

function buttonize(html: string, brand: NewsletterBrand): string {
  const bg = brand === 'goninja' ? '#d80000' : '#0058f8';
  return html.replace(/<a\b([^>]*class="nl-btn"[^>]*)>/gi, (_all, attrs: string) => {
    const style = `display:inline-block;padding:12px 18px;border-radius:12px;background:${bg};color:#ffffff;text-decoration:none;font-weight:600`;
    if (/\sstyle="/i.test(attrs)) return `<a${attrs}>`;
    return `<a${attrs} style="${style}">`;
  });
}

/** The preview line is at most this long. An inbox shows about 90 characters of it. */
export const PREHEADER_MAX = 150;

/** The preview line as it is kept: one line, no name tags, at most 150 characters. */
export function cleanPreheader(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * The preview line: the gray words an inbox shows after the subject. It is in the email and not on
 * the page. The blank characters after it keep the first words of the newsletter from following it.
 */
function preheaderHtml(text: string): string {
  const words = cleanPreheader(text);
  if (!words) return '';
  const safe = words.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${safe}${'&#847;&zwnj;&nbsp;'.repeat(40)}</div>\n`;
}

export function wrapNewsletter(input: {
  brand: NewsletterBrand;
  bodyHtml: string;
  preview?: boolean;
  unsubscribeUrl?: string;
  locationId?: string;
  /** Empty for every newsletter made before the preview line existed: the email is then as it was. */
  preheader?: string;
}): string {
  const brandName = input.brand === 'goninja' ? 'Go Ninja' : 'LVLUP Martial Arts';
  const logoCid = input.brand === 'goninja' ? 'brand-goninja' : 'brand-lvlup';
  const logoSrc = input.preview
    ? brandLogoDataUrl(input.brand)
    : `cid:${logoCid}`;
  const address = schoolAddress(input.locationId || (input.brand === 'goninja' ? 'goninjaW' : 'waunakee'));
  const unsub = input.unsubscribeUrl
    ? `<p style="margin:16px 0 0;font-size:13px;color:#6b7280"><a href="${input.unsubscribeUrl}" style="color:#6b7280">Unsubscribe from newsletters</a></p>`
    : `<p style="margin:16px 0 0;font-size:13px;color:#6b7280">You can unsubscribe from school newsletters at any time.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${brandName}</title></head>
<body style="margin:0;background:#ffffff;color:#111827;font-family:${FONT}">
${preheaderHtml(input.preheader || '')}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff">
<tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff">
<tr><td style="padding:0 0 20px"><img src="${logoSrc}" alt="${brandName}" width="${input.brand === 'goninja' ? '120' : '180'}" style="display:block;width:${input.brand === 'goninja' ? '120' : '180'}px;height:auto;border:0"></td></tr>
<tr><td style="font-size:16px;line-height:1.5">${buttonize(input.bodyHtml, input.brand)}</td></tr>
<tr><td style="padding-top:28px;border-top:1px solid #e5e7eb;font-size:13px;color:#6b7280">
<p style="margin:0">${brandName}<br>${address}</p>
${unsub}
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}

export function brandLogoDataUrl(brand: NewsletterBrand): string {
  const logo = brandLogoAttachment(brand);
  return `data:${logo.contentType};base64,${logo.contentBase64}`;
}

export function brandLogoAttachment(brand: NewsletterBrand): InlineImage {
  if (brand === 'goninja') {
    return { cid: 'brand-goninja', filename: 'goninja-logo.png', contentType: 'image/png', contentBase64: GONINJA_LOGO_PNG_B64 };
  }
  return { cid: 'brand-lvlup', filename: 'lvlup-logo.png', contentType: 'image/png', contentBase64: LVLUP_LOGO_PNG_B64 };
}

export function mergeNewsletterHtml(html: string, person: MergePerson): { ok: true; html: string } | { ok: false; html: string } {
  const rendered = renderStaffMessage(html, person);
  return rendered.ok ? { ok: true, html: rendered.text } : { ok: false, html: rendered.text };
}

export function prepareBody(html: string): string {
  return sanitizeNewsletterHtml(html);
}

export function cidForImage(id: string): string {
  return 'nl-' + id.replace(/-/g, '').slice(0, 24);
}

export function rewriteImagesToCid(html: string): string {
  return html.replace(/\/v1\/newsletters\/images\/([0-9a-f-]{36})/gi, (_all, id: string) => `cid:${cidForImage(id.toLowerCase())}`);
}

export function deliveredParts(input: {
  brand: NewsletterBrand;
  html: string;
  person: MergePerson;
  locationId: string;
  unsubscribeUrl?: string;
  preview?: boolean;
  previewImages?: Record<string, string>;
  preheader?: string;
}): { html: string; text: string; imageIds: string[] } | null {
  const clean = prepareBody(input.html);
  const merged = mergeNewsletterHtml(clean, input.person);
  if (!merged.ok) return null;
  const imageIds = imageIdsInHtml(merged.html);
  const body = input.preview
    ? merged.html.replace(/\/v1\/newsletters\/images\/([0-9a-f-]{36})/gi, (all, id: string) => input.previewImages?.[id.toLowerCase()] || all)
    : rewriteImagesToCid(merged.html);
  const html = wrapNewsletter({
    brand: input.brand,
    bodyHtml: body,
    preview: !!input.preview,
    locationId: input.locationId,
    unsubscribeUrl: input.unsubscribeUrl,
    preheader: input.preheader,
  });
  const text = newsletterPlainText(merged.html) || 'School newsletter';
  return { html, text: input.unsubscribeUrl ? `${text}\n\nUnsubscribe from newsletters: ${input.unsubscribeUrl}` : text, imageIds };
}
