/**
 *   PUT /v1/messages/pictures              one picture, the raw bytes. Needs the switch.
 *   GET /v1/messages/pictures/:id          whoever added it, for the composer
 *   GET /v1/messages/pictures/:id?in=<message>
 *       staff who may see that message, and only a picture that is in it. <message> is an
 *       out_<uuid> from a conversation or the history, or a msg_<uuid> from a family thread.
 * To everybody else the address does not exist. Families have the picture in their email.
 */
import { assertStaff, canSeeLocation, type Actor } from './auth.ts';
import { loadAnchor } from './conversations.ts';
import { savePicture } from './email-pictures.ts';
import { CrmError } from './errors.ts';
import { featureOn } from './feature-flags.ts';
import { isUuid, type Sql } from './query.ts';

export const isPictureUpload = (method: string, parts: string[]): boolean =>
  method === 'PUT' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'messages' && parts[2] === 'pictures';

export const isEmailPicturePath = (method: string, parts: string[]): boolean =>
  isPictureUpload(method, parts) || (method === 'GET' && parts.length === 4 && parts[0] === 'v1' && parts[1] === 'messages' && parts[2] === 'pictures');

const notFound = () => new CrmError(404, 'not_found', 'Not found.');

/** The words of a message this login may read, with the picture marks. */
async function wordsOf(pool: Sql, actor: Actor, message: string): Promise<string> {
  const id = message.slice(4);
  if (!isUuid(id)) throw notFound();
  if (message.startsWith('out_')) {
    await loadAnchor(pool, actor, message);
    return String((await pool.query(`select payload->>'pictured' as words from outbound_message_log where id = $1`, [id])).rows[0]?.words || '');
  }
  const row = message.startsWith('msg_') ? (await pool.query(
    `select m.pictured as words, t.location_id from messages m join message_threads t on t.id = m.thread_id where m.id = $1`, [id],
  )).rows[0] : null;
  if (!row || !canSeeLocation(actor, String(row.location_id))) throw notFound();
  return String(row.words || '');
}

export async function handleEmailPictures(input: {
  method: string; parts: string[]; search: URLSearchParams; actor: Actor | null; rawBody?: Uint8Array; contentType?: string; pool: Sql;
}): Promise<{ status: number; body: unknown; bytes?: Uint8Array; contentType?: string }> {
  const { actor, pool } = input;
  if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  assertStaff(actor);
  if (input.method === 'PUT') {
    if (!await featureOn(pool, 'email_pictures')) throw new CrmError(409, 'email_pictures_off', 'Pictures in emails are off.');
    return { status: 200, body: await savePicture(pool, actor.email, input.contentType, input.rawBody, true) };
  }
  const id = String(input.parts[3]).toLowerCase(), message = input.search.get('in') || '';
  if (!isUuid(id)) throw notFound();
  if (message && !(await wordsOf(pool, actor, message)).toLowerCase().includes(`[picture:${id}:`)) throw notFound();
  const row = (await pool.query(
    `select content_type, bytes from newsletter_studio_images where id = $1 and in_message and ($2 or lower(created_by) = lower($3))`,
    [id, !!message, actor.email],
  )).rows[0];
  if (!row) throw notFound();
  return { status: 200, body: null, bytes: new Uint8Array(row.bytes), contentType: String(row.content_type) };
}
