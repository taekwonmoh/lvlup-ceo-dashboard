/** Books a free first class the way the website does, for tests about what happens after. Invented people. */
import { randomUUID } from 'node:crypto';
import { bookOnline, readForm } from '../src/first-class.ts';
import { splitName } from '../src/names.ts';
import type { SqlPool } from '../src/query.ts';

let phones = 0;
export async function onlineTrial(pool: unknown, locationId: string, input: { sessionId: string; guardianName: string; email: string; childName: string; childAge: string; referralCode?: string; phone?: string }) {
  const name = (whole: string) => { const parts = splitName(whole); return { first: parts.firstName, last: parts.lastName }; };
  const form = readForm({
    key: randomUUID(), school: locationId, parent: { ...name(input.guardianName), email: input.email, phone: input.phone || '608555' + String(100 + phones++).padStart(4, '0') },
    students: [{ ...name(input.childName), age: input.childAge, classId: input.sessionId }], from: { referral: input.referralCode || '' },
  }, { classes: true });
  const got = await bookOnline(pool as SqlPool, {}, form, new Date());
  const leadId = got.classes[0].leadId;
  const referral = (await (pool as SqlPool).query(`select status from referrals where referred_lead_id = $1`, [leadId])).rows[0];
  return { leadId, referral: referral ? String(referral.status) : null };
}
