/**
 * Who said no to newsletters: the link in one, "spam" pressed on any email of ours, an emailed
 * "stop", or staff at the desk. It is about one address, and it stops newsletters and other marketing
 * to it and nothing else. Receipts, tuition notices, class changes, and what staff write to one family
 * still go out. The list that stops everything is message_suppressions.
 *
 * Somebody can also turn newsletters off in their own sign-in (message-choices.ts). That "no" counts here
 * the same way, but only they can take it back: staff cannot.
 */
import { normalizeSuppressionAddress, type Queryable } from './message-suppressions.ts';

export type NewsletterStop = 'link' | 'spam' | 'reply' | 'staff';
/** 'form': on a form, for each email of that parent. 'self': in their own sign-in. */
export type NewsletterStoppedBy = NewsletterStop | 'form' | 'self';

export async function stopNewsletters(db: Queryable, address: unknown, reason: NewsletterStop): Promise<void> {
  const email = normalizeSuppressionAddress('email', address);
  if (!email) return;
  try {
    await db.query(`insert into newsletter_optouts (email, reason) values ($1, $2) on conflict (email) do update set reason = case when newsletter_optouts.reason = 'spam' then 'spam' else excluded.reason end`, [email, reason]);
  } catch (err) {
    if (!noTableYet(err)) throw err;
    // The "no" is kept where a form keeps it, as the Worker before this one did. It then counts for all emails of that parent.
    await db.query(
      `insert into notification_preferences (guardian_id, marketing, marketing_revoked_at)
       select g.id, false, now() from guardians g where $1 in (lower(btrim(g.email)), lower(btrim(g.secondary_email)), lower(btrim(g.email_2)))
       on conflict (guardian_id) do update set marketing = false, marketing_revoked_at = now()`, [email]);
  }
}

/**
 * Staff put somebody back who asked for it, or they turned newsletters on themselves ('self'). A "no" on a
 * form is taken back too, when this is that parent's main email. It counts for all their addresses, so from
 * another one of them it is false and nothing changes. The same for staff when the person said no in their
 * own sign-in.
 */
export async function resumeNewsletters(db: Queryable, address: unknown, by: 'staff' | 'self' = 'staff'): Promise<boolean> {
  const email = normalizeSuppressionAddress('email', address);
  if (!email) return false;
  if (by === 'staff' && await turnedOff(db, email)) return false;
  if ((await db.query(`select 1 where exists (${REVOKED.replaceAll('w.email', '$1')} and lower(btrim(g.email)) <> $1)`, [email])).rows.length) return false;
  try {
    await db.query(`delete from newsletter_optouts where email = $1`, [email]);
  } catch (err) {
    if (!noTableYet(err)) throw err;
  }
  await db.query(
    `update notification_preferences p set marketing_revoked_at = null from guardians g
      where g.id = p.guardian_id and lower(btrim(g.email)) = $1 and p.marketing_revoked_at is not null`, [email]);
  return true;
}

/** The Worker can be newer than the database for a short time. Then this list is not there yet, and a "no" is kept on the parent. */
const noTableYet = (err: unknown) => (err as { code?: string } | null)?.code === '42P01';

/** The person turned newsletters off in their own sign-in. A database from before migration 253 has no such choice. */
async function turnedOff(db: Queryable, email: string): Promise<boolean> {
  return (await choicesKnown(db)) && !!(await db.query(`select 1 ${CHOSE_NO.replaceAll('w.email', '$1')}`, [email])).rows[0];
}
const choicesKnown = async (db: Queryable): Promise<boolean> => (await db.query(`select to_regclass('message_choices') is not null as known`)).rows[0]?.known === true;
const CHOSE_NO = `from message_choices c where c.email = w.email and c.newsletters = false`;

/** 'link', 'spam', 'reply', 'staff', 'self', or null when this address did not say no. */
export async function newslettersStopped(db: Queryable, address: unknown): Promise<string | null> {
  const email = normalizeSuppressionAddress('email', address);
  if (!email) return null;
  try {
    const row = (await db.query(`select reason from newsletter_optouts where email = $1`, [email])).rows[0];
    if (row) return String(row.reason);
  } catch (err) {
    if (!noTableYet(err)) throw err;
  }
  return await turnedOff(db, email) ? 'self' : null;
}

/** For the conversation page: whether newsletters go to this address, and who stopped them. Null before migration 261. */
export async function newsletterState(db: Queryable, address: unknown): Promise<{ stopped: boolean; by: NewsletterStoppedBy | null } | null> {
  const email = normalizeSuppressionAddress('email', address);
  if (!email) return null;
  if (await turnedOff(db, email)) return { stopped: true, by: 'self' };
  try {
    const row = (await db.query(
      `select (select reason from newsletter_optouts where email = $1) as reason,
              exists (${REVOKED.replaceAll('w.email', '$1')}) as form`, [email])).rows[0];
    const by = row?.reason ? String(row.reason) as NewsletterStop : row?.form === true ? 'form' : null;
    return { stopped: !!by, by };
  } catch (err) {
    if (noTableYet(err)) return null;
    throw err;
  }
}

/** A parent who said no on a form said it for each email of theirs. Addresses are kept as typed, so capitals and spaces are ignored. */
const REVOKED = `select 1 from guardians g join notification_preferences p on p.guardian_id = g.id
  where p.marketing_revoked_at is not null and w.email in (lower(btrim(g.email)), lower(btrim(g.secondary_email)), lower(btrim(g.email_2)))`;

/** Which of these addresses get no newsletter, in small letters. Everything that counts is asked here, for the review and again before each one goes out. */
export async function newslettersBlocked(db: Queryable, addresses: unknown[]): Promise<Set<string>> {
  const emails = [...new Set(addresses.map(one => normalizeSuppressionAddress('email', one)).filter((one): one is string => !!one))];
  if (!emails.length) return new Set();
  const chosen = await choicesKnown(db) ? `or exists (select 1 ${CHOSE_NO})` : '';
  const ask = async (list: string) => new Set((await db.query(
    `select w.email from unnest($1::text[]) as w(email)
      where exists (select 1 from message_suppressions s where s.channel = 'email' and s.address = w.email)
         ${list}
         ${chosen}
         or exists (${REVOKED})`, [emails])).rows.map(row => String(row.email)));
  try {
    return await ask('or exists (select 1 from newsletter_optouts o where o.email = w.email)');
  } catch (err) {
    if (noTableYet(err)) return ask('');
    throw err;
  }
}

/* ---- an emailed "stop" ---- */

const plain = (text: string) => text.toLowerCase().replace(/\S+@\S+/g, ' this address ').replace(/[’']/g, '').replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim()
  .replace(/^((hi|hello|hey|please|pls|kindly|just|can you|could you|would you|will you) )+/, '')
  .replace(/( (please|pls|thanks|thank you|now|asap|today|immediately|anymore|any more|any longer|going forward|again|ever))+$/, '');

const MAIL = '(e ?mails?|newsletters?|mailings?|mail)';
const THE = '((the|this|your|these|those|all|any|more|of|lvlup|go ninja|marketing|school) )*';
const LISTED = `${THE}((e ?mail|mailing|mail|newsletter) lists?|${MAIL}( from you)?)`;
const THESE = `(${LISTED}|${THE}(messages|updates)|(this|your) list|this|these|it|all|everything)`;
const ME = '(me|us|(this|my|our)( e ?mail)?( address)?|my name)';
const whole = (...ways: string[]) => new RegExp(`^(${ways.join('|')})$`);

/** Nothing else can be meant. More words under it change nothing. */
const CLEAR = whole(
  `(to )?unsubscribe( ${ME})?( (from|to) ${THESE})?`,
  `opt( ${ME})? out( (of|from) ${THESE})?`,
  `(id|i|we|i would|we would) ?(want|like|wish|need)? to (unsubscribe|be unsubscribed|opt out)( (from|of) ${THESE})?`,
  `(id|i|we|i would|we would) ?(want|like|wish|need)? to (be (removed|taken off)( from| of)?|stop (getting|receiving)) ${LISTED}`,
  `(stop|quit) (sending|emailing|e mailing)( me| us)?( ${THESE})?( to ${ME})?`,
  `(stop|cancel|no more) ${LISTED}`,
  `(do not|dont|never) (e ?mail)( ${ME})?`, `(do not|dont|never) send( me| us)? ${THESE}( to ${ME})?`,
  `(i|we)( do not| dont| no longer) (want|wish|need|like)( to (receive|get|be sent))? ${THESE}`,
  `(i|we)( do not| dont| no longer) (want|wish|like) to be on ${LISTED}`,
  `(remove|take|delete) ${ME}( off| from| out of| off of)? ${LISTED}`,
);
/** On a newsletter these say the same. Under an email about a waitlist or a camp they are about that. */
const LOOSE = whole(`(remove|take|delete) ${ME}( off| from| off of)?( (this|your) list)?`, `(stop|no more) ${THE}(messages|updates)`);
const STOP = whole('stop', 'stop all');
const TOPIC = /\b(wait ?-?list|class|classes|event|camp|party|parties|test|testing|tournament|clinic|seminar|trial|lesson|roster|registration|sign(ed)?[ -]?up|booking|appointment)\b/i;

const GREETING = /^(hi|hello|hey|dear|greetings|good (morning|afternoon|evening|day)|to whom it may concern)\b[^,.!:;]{0,40}([,.!:;]+\s*|$)/i;
const ENDS = /^(thanks?( you)?|thx|many thanks|(kind |best |warm )?regards|best|sincerely|cheers|respectfully|sent from|get outlook)\b/;
/** Words that say when or what, so "Stop" and then "Tomorrow" is not a name under a "stop". */
const NOT_A_NAME = /^(today|tomorrow|tonight|now|then|yes|no|ok|okay|maybe|soon|later|next|this|the|and|but|by|at|in|on|for|because|morning|afternoon|evening|(mon|tues?|wed(nes)?|thu(rs)?|fri|satur|sun)(day)?|class|classes|camp|practice|training|sparring|testing|payments?|billing|membership)$/i;

function isName(line: string): boolean {
  const parts = line.replace(/,$/, '').split(' ').filter(Boolean);
  return parts.length > 0 && parts.length <= 5 && parts.every(part => /^[A-Z(][\w.'’)-]{0,30}$/.test(part) && !NOT_A_NAME.test(part.replace(/\W/g, '')));
}
/** What people have under an email: a goodbye, a name, a phone, an email, a web page, a street, a city. */
function isSignature(line: string): boolean {
  if (line.length > 80) return false;
  return ENDS.test(plain(line) || line.toLowerCase()) || isName(line)
    || /^([a-z]{1,8}[:.]? ?)?[+(]?\d[\d\s().+-]{6,20}$/i.test(line)
    || /^\S+@\S+\.\S+$/.test(line) || /^(https?:\/\/|www\.)\S+$/i.test(line)
    || /^\d{1,6} [A-Z]/.test(line) || /\b[A-Z]{2},? \d{5}(-\d{4})?$/.test(line);
}

/** An email whose point is to get no more newsletters. A greeting above it, and a short reason or a signature under it, are fine. */
export function asksToStop(subject: string, text: string): boolean {
  const about = subject.slice(0, 200).trim();
  const all = text.slice(0, 600).split('\n').map(line => line.trim());
  const cut = all.findIndex(line => /^[_-]{2,}$/.test(line));
  const lines = cut < 0 ? all : all.slice(0, cut);
  while (lines.length && !lines[0]) lines.shift();
  // "Hi," or "Good morning LVLUP," above it, or in front of it. "Hi please stop" has no comma, and plain() takes the "hi" off.
  const hello = GREETING.exec(lines[0] || '');
  if (hello) {
    const left = lines[0].slice(hello[0].length).trim();
    if (left) lines[0] = left;
    else if (lines.some((line, i) => i > 0 && line)) lines.shift();
    while (lines.length && !lines[0]) lines.shift();
  }
  if (/^(re: *)*unsubscribe[.!]*$/i.test(about)) return !lines.length || asks(lines, '') || !aboutSomethingElse(lines);
  if (!lines.length || lines.every(line => !line || isSignature(line))) {
    if (/^(re: *)*stop[.!]*$/i.test(about)) return true;
    if (!lines.length) return false;
  }
  return asks(lines, about);
}

/** Under the subject "Unsubscribe", a question that is not about our emails. */
function aboutSomethingElse(lines: string[]): boolean {
  const said = lines.join(' ');
  return (said.includes('?') || /^(when|what|where|who|how|is|are|do|does|can|could|will)\b/i.test(said)) && !/\b(unsubscribe|remove|take|stop|e-?mails?|newsletters?|list)\b/i.test(said);
}

function asks(lines: string[], about: string): boolean {
  const next = lines[1] || '';
  // A long line is broken in two by some mail apps. Then the second one starts in the middle of the sentence.
  const joined = next && !/[.!?,]$/.test(lines[0]) && /^[a-z]/.test(next);
  const line = joined ? `${lines[0]} ${next}` : lines[0];
  const end = /[.!?;]+(\s|$)/.exec(line);
  const sentence = (end ? line.slice(0, end.index) : line).trim();
  if (sentence.length > 160) return false;
  const under = lines.slice(joined ? 2 : 1).filter(Boolean);
  const after = [end ? line.slice(end.index + end[0].length).trim() : '', ...under].filter(Boolean);
  const said = plain(sentence), reason = after.filter(row => !isSignature(row)).join(' ');
  if (CLEAR.test(said) || CLEAR.test(plain(sentence.split(/,| - | – | because | as we | since /)[0]))) return !reason.includes('?') || /unsubscribe|opt out/.test(said);
  if (LOOSE.test(said)) return !TOPIC.test(about) && !reason.includes('?') && reason.length <= 160;
  return STOP.test(said) && !end?.[0].includes('?') && !reason;
}
