/**
 * Whether a family's reply should pause the new-member sequence.
 *
 * A plain thank-you leaves the sequence running. A question, a concern, or anything unclear
 * pauses it so a person can answer. Quoted earlier mail and a signature are ignored.
 */

const QUOTE = /^\s*On\b.{5,}\bwrote:\s*$|^\s*-{2,}\s*Original Message\s*-{2,}|^\s*From:\s/i;
const SIGNATURE = /^(--|—|thanks,?|thank you,?|best,?|regards,?|sent from my )\b/i;

/** The words the family just wrote, without a quoted earlier email or a signature block. */
export function replyBody(raw: unknown): string {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    if (QUOTE.test(line) || /^\s*>/.test(line)) break;
    if (kept.length && SIGNATURE.test(line.trim()) && kept.some(row => row.trim())) break;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const THANKS = /^(thanks|thank you|thankyou|thx|ty|appreciate(d| it)?|much appreciated|sounds good|ok(ay)?|great|perfect|got it|will do|see you( then)?|awesome)([\s,!.]*(thanks|thank you|so much|again|team|all)?)*[\s,!.]*$/i;
const ASK = /\?|(\b(what|when|where|why|how|who|which|can|could|would|should|is|are|do|does|did|will)\b)|(\b(wear|uniform|schedule|cancel|hold|hurt|injur|sick|concern|problem|issue|help|question|worry|worried|not sure|confused)\b)/i;

/** True when a person should read this and the sequence should pause. */
export function replyNeedsPerson(raw: unknown): boolean {
  const text = replyBody(raw);
  if (!text) return true;
  if (ASK.test(text)) return true;
  const flat = text.replace(/\s+/g, ' ').trim();
  return !THANKS.test(flat);
}
