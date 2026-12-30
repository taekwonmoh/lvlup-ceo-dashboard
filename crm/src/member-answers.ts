/**
 * The page behind the three buttons of "How is it going?".
 *
 * GET only shows the page. Mail programs open every link to check it, so an answer counts only
 * when a person presses Send. "Not so good" puts a task on Today for that school right away, and
 * pauses the family like a reply does, until staff tap "Keep going".
 */
import { FIRST_CLASS_PLACES } from './first-class.ts';
import { ANSWER_NAMES, ANSWERS, type Answer } from './member-automation-words.ts';
import { replyNeedsPerson } from './member-reply-kind.ts';
import { safeEqual, signParts } from './photo-sign.ts';
import { assertRateLimit } from './public-guard.ts';
import { isUuid, type Sql } from './query.ts';

export type AnswerEnv = { CRM_TOKEN_SECRET?: string; CRM_PUBLIC_BASE_URL?: string };
const secretOf = (env: AnswerEnv) => String(env.CRM_TOKEN_SECRET || '');
const baseOf = (env: AnswerEnv) => String(env.CRM_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
/** Without a secret or a public address there is no link, and the question is not sent. */
export const answersReady = (env: AnswerEnv) => !!secretOf(env) && /^https:\/\//.test(baseOf(env));
const token = (env: AnswerEnv, id: string) => `${id}.${signParts(secretOf(env), ['member-answer', id])}`;
export const answerLink = (env: AnswerEnv, id: string, value: Answer) => (answersReady(env) ? `${baseOf(env)}/v1/member-answers?t=${token(env, id)}&a=${value}` : '');

export const isMemberAnswerPath = (method: string, parts: string[]) => (method === 'GET' || method === 'POST') && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'member-answers';

const esc = (value: string) => value.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
const page = (status: number, title: string, body: string) => ({ status, body: null, contentType: 'text/html; charset=utf-8', text: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{margin:0;background:#fff;color:#111827;font:17px/1.5 -apple-system,BlinkMacSystemFont,'SF Pro Text',system-ui,sans-serif}main{max-width:480px;margin:0 auto;padding:40px 20px}h1{font-size:26px;line-height:1.25;margin:0 0 20px}label.a{display:flex;align-items:center;gap:12px;min-height:56px;padding:0 16px;margin:0 0 10px;border:1px solid #d1d5db;border-radius:12px;font-weight:600}label.a:has(:checked){border-color:#1d4ed8;box-shadow:inset 0 0 0 1px #1d4ed8}input[type=radio]{width:22px;height:22px;accent-color:#1d4ed8}textarea{box-sizing:border-box;width:100%;min-height:110px;margin:6px 0 16px;padding:12px;border:1px solid #d1d5db;border-radius:12px;font:inherit}button{width:100%;min-height:52px;border:0;border-radius:12px;background:#1d4ed8;color:#fff;font:600 17px/1 inherit;font-family:inherit}:focus-visible{outline:3px solid #93c5fd;outline-offset:2px}</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>` });

export async function handleMemberAnswer(input: { method: string; search: URLSearchParams; rawBody: () => Promise<string>; clientIp: string; pool: Sql; env: AnswerEnv }) {
  const { pool, env } = input;
  const [id, sig, extra] = String(input.search.get('t') || '').slice(0, 300).split('.');
  const bad = () => page(404, 'This link does not work', '<p>Reply to the email instead. A person reads it.</p>');
  if (!answersReady(env) || extra !== undefined || !isUuid(id) || !sig || !safeEqual(sig, signParts(secretOf(env), ['member-answer', id]))) return bad();
  const row = (await pool.query(
    `select s.id, s.member_id, s.family_id, s.location_id, s.message_key, s.occurrence::text as occurrence, coalesce(nullif(btrim(m.preferred_name), ''), m.first_name) as first, btrim(concat_ws(' ', m.first_name, m.last_name)) as name, s.to_student
       from member_automation_sends s join members m on m.id = s.member_id where s.id = $1 and s.created_at > now() - interval '60 days'`, [id],
  )).rows[0];
  if (!row) return bad();
  const about = row.to_student ? 'How is LVLUP going for you?' : `How is LVLUP going for ${row.first}?`;
  if (input.method === 'GET') {
    const picked = String(input.search.get('a') || '');
    return page(200, about, `<form method="post" action="/v1/member-answers?t=${esc(id)}.${esc(sig)}">${ANSWERS.map(value => `<label class="a"><input type="radio" name="answer" value="${value}" required${value === picked ? ' checked' : ''}> ${ANSWER_NAMES[value]}</label>`).join('')}
<label for="words">Anything you want to tell us? (optional)</label><textarea id="words" name="words" maxlength="1000"></textarea><button>Send</button></form>`);
  }
  await assertRateLimit(pool, {}, { ip: input.clientIp || id, endpoint: 'member-answers', limit: 20, windowSec: 3600 });
  const form = new URLSearchParams((await input.rawBody()).slice(0, 8000));
  const answer = String(form.get('answer') || '') as Answer;
  if (!ANSWERS.includes(answer)) return page(400, about, '<p>Pick one answer. Go back and try again.</p>');
  const words = String(form.get('words') || '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, 1000);
  await pool.query(`update member_automation_sends set answer = $2, answer_words = $3, answered_at = now() where id = $1`, [id, answer, words || null]);
  if (answer === 'not_great' || words) {
    const unhappy = answer === 'not_great';
    // A note that is only thanks does not pause. A question or concern does, the same as a reply.
    if (unhappy || (words && replyNeedsPerson(words))) await pool.query(`insert into member_automation_marks (kind, family_id, reason, created_by) select 'pause', $1, $2, 'answer' where $1::uuid is not null on conflict do nothing`, [row.family_id, unhappy ? 'not_great' : 'replied']);
    await pool.query(
      `insert into member_automation_tasks (member_id, location_id, kind, occurrence, title, detail) values ($1, $2, $3, $4::date, $5, $6)
       on conflict (member_id, kind) where kind not in ('replied', 'legacy') do update set title = excluded.title, detail = excluded.detail, status = 'open', closed_at = null, closed_by = null`,
      [row.member_id, row.location_id, `answer_${row.message_key}`, row.occurrence, unhappy ? `Not so good: call ${row.name}’s family today` : `${row.name}’s family wrote you a note`, `${unhappy ? 'They said it is not going so well.' : `They said: ${ANSWER_NAMES[answer]}.`}${words ? ` “${words}”` : ''}${unhappy ? ' Their automatic messages stopped. Tap “Keep going” to start them again.' : ''}`],
    );
  }
  return page(200, 'Thank you', `<p>${answer === 'not_great' ? `We're sorry to hear that. Somebody from LVLUP ${esc(FIRST_CLASS_PLACES[row.location_id as 'waunakee']?.name || '')} will get in touch soon.` : 'We read every answer.'}</p>`);
}
