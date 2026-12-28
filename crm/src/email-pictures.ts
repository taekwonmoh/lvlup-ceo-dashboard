/**
 * Pictures inside the emails staff write. Switch: crm_feature_flags.email_pictures, off.
 *
 * The message stays one piece of text. A picture in it is a short mark:
 *   [picture:<id>:<width>:<short description>]
 * So a draft, a retry, and "the same words are the same message" need nothing new. When an email
 * goes out, each mark becomes "[Picture: ...]" in the plain text and an inline image in the HTML.
 * With no mark in the words, nothing here runs and the email is the plain one it always was.
 *
 * The pictures live in the newsletter's table and use its cleaning and its inline images. A picture
 * for a message is marked `in_message`, and the newsletter never opens it.
 *
 * To use it from another composer, see docs/crm/EMAIL-PICTURES.md.
 */
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { cidForImage, FONT, prepareBody, rewriteImagesToCid, type InlineImage } from './newsletter-render.ts';
import { normalizeMime, processImage } from './photo-bytes.ts';
import type { Sql } from './query.ts';

/** One picture, after the composer made it smaller. */
export const PICTURE_MAX = 2 * 1024 * 1024;
/** One email. Gmail takes 25 MB, and a picture grows by a third on the way. */
export const PICTURES_PER_EMAIL = 6;
export const PICTURES_TOTAL = 5 * 1024 * 1024;

const MARK = /\[picture:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{2,3}):([^[\]\n]{0,120})\]/gi;
const marks = (text: string) => [...text.matchAll(MARK)].map(([, id, width, alt]) => ({ id: id.toLowerCase(), width: Number(width), alt: alt.trim() }));

/** What a reader with no pictures sees, and what a text or a family's own page shows. */
export const withoutMarks = (text: string): string => text.replace(MARK, (_all, _id, _width, alt: string) => alt.trim() ? `[Picture: ${alt.trim()}]` : '[Picture]');

/** Cleans and stores one picture. The place it was taken and the rest of the camera's notes are removed. */
export async function savePicture(pool: Sql, by: string, contentType: string | undefined, raw: Uint8Array | undefined, inMessage: boolean) {
  const mime = normalizeMime(String(contentType || ''));
  if (!mime || mime === 'image/heic' || mime === 'image/heif') throw new CrmError(400, 'bad_type', 'Use a JPEG, PNG, or WebP image.');
  const tooLarge = () => new CrmError(400, 'too_large', 'Keep the image under 2 MB.');
  const bytes = Buffer.from(raw || []);
  if (!bytes.length || bytes.length > PICTURE_MAX) throw tooLarge();
  const clean = processImage(bytes, mime);
  if (!clean.ok) throw new CrmError(400, clean.code, clean.message);
  if (clean.bytes.length > PICTURE_MAX) throw tooLarge();
  const values = [by, clean.contentType, clean.bytes, clean.bytes.length, clean.width, clean.height];
  return (await pool.query(
    `insert into newsletter_studio_images (created_by, content_type, bytes, byte_size, width, height${inMessage ? ', in_message' : ''})
     values ($1, $2, $3, $4, $5, $6${inMessage ? ', true' : ''}) returning id::text as id, width, height`,
    values,
  )).rows[0] as { id: string; width: number; height: number };
}

export const asInline = (row: Record<string, any>): InlineImage => ({
  cid: cidForImage(String(row.id)),
  filename: `${String(row.id)}.${String(row.content_type).split('/')[1]}`,
  contentType: String(row.content_type),
  contentBase64: Buffer.from(row.bytes).toString('base64'),
});

export type EmailPictures = Map<string, InlineImage>;

/**
 * The pictures one message uses, or null when it has none. Everything that could be wrong with them
 * is said here, before anybody is sent anything. Only pictures this writer added count.
 */
export async function picturesFor(pool: Sql, writer: string, channel: 'email' | 'sms', body: string): Promise<EmailPictures | null> {
  const used = marks(body);
  if (used.length !== (body.match(/\[picture:[0-9a-f]{8}-/gi) || []).length) throw new CrmError(400, 'bad_picture', 'A picture did not come through. Take it out and add it again.');
  if (!used.length) return null;
  if (channel === 'sms') throw new CrmError(400, 'pictures_email_only', 'Pictures only go out by email. Take the picture out, or send this as an email.');
  if (!await featureOn(pool, 'email_pictures')) throw new CrmError(409, 'email_pictures_off', 'Pictures in emails are off. Take the picture out to send this.');
  if (used.length > PICTURES_PER_EMAIL) throw new CrmError(400, 'too_many_pictures', `Use ${PICTURES_PER_EMAIL} pictures or fewer in one email.`);
  const ids = [...new Set(used.map(mark => mark.id))];
  const mine = `from newsletter_studio_images where id = any($1::uuid[]) and in_message and lower(created_by) = lower($2)`;
  const size = (await pool.query(`select count(*)::int as n, coalesce(sum(byte_size), 0)::int as bytes ${mine}`, [ids, writer])).rows[0];
  if (size.n !== ids.length) throw new CrmError(409, 'picture_missing', 'A picture in this email could not be found. Take it out and add it again.');
  if (size.bytes > PICTURES_TOTAL) throw new CrmError(400, 'pictures_too_large', 'The pictures are too large together. Take one out.');
  const rows = (await pool.query(`select id::text as id, content_type, bytes ${mine}`, [ids, writer])).rows;
  return new Map(rows.map(row => [String(row.id), asInline(row)]));
}

const esc = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** A link ends at a space, at < or >, and at a quotation mark. What only ends the sentence is not part of it. */
function linkOf(found: string): string {
  let url = found;
  for (;;) {
    const last = url.at(-1)!;
    if (/[.,;:!?'’]/.test(last)
      || (last === ')' && url.split(')').length > url.split('(').length)
      || (last === ']' && url.split(']').length > url.split('[').length)
      || last === '}') url = url.slice(0, -1);
    else return url;
  }
}
/** Links are found in the words as written, before anything is escaped, so "&quot;" can never end up inside one. */
function words(text: string): string {
  let html = '', at = 0;
  for (const found of text.matchAll(/https:\/\/[^\s<>"“”«»`]+/g)) {
    const url = linkOf(found[0]);
    if (url.length <= 'https://'.length) continue;
    html += esc(text.slice(at, found.index)) + `<a href="${esc(url)}" style="color:#0058f8">${esc(url)}</a>`;
    at = found.index + url.length;
  }
  return (html + esc(text.slice(at))).replace(/\r?\n/g, '<br>');
}

/** One finished email. `text` has the name tags filled in and still has the picture marks. */
export function emailWithPictures(text: string, pictures: EmailPictures): { text: string; html: string; attachments: InlineImage[]; pictured: string } {
  let html = '', at = 0;
  const used = new Map<string, InlineImage>();
  for (const found of text.matchAll(MARK)) {
    const id = found[1].toLowerCase(), picture = pictures.get(id);
    if (!picture) continue;
    used.set(id, picture);
    const width = Math.min(600, Math.max(80, Number(found[2])));
    html += words(text.slice(at, found.index)) +
      `<img src="/v1/newsletters/images/${id}" alt="${esc(found[3].trim() || 'Picture')}" width="${width}" style="width:${width}px;max-width:100%;height:auto;border-radius:8px">`;
    at = found.index + found[0].length;
  }
  html += words(text.slice(at));
  return {
    text: withoutMarks(text),
    html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
      `<body style="margin:0;background:#ffffff"><div style="max-width:600px;padding:16px;font-family:${FONT};font-size:16px;line-height:1.5;color:#111827">` +
      rewriteImagesToCid(prepareBody(html)) + '</div></body></html>',
    attachments: [...used.values()],
    pictured: text,
  };
}
