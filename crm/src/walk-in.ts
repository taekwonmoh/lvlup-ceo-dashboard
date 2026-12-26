/** Somebody who bought at the register and is not a student. They have no profile, so the payment's note says who. */

/** Someone who is not a student. The register asks for a name, and an email only for the receipt. */
export type WalkIn = { name: string; email: string | null };

/** Who bought it, kept on the payment. A walk-in has no profile to say so. */
export const walkInNote = (walkIn: WalkIn) => `Walk-in: ${walkIn.name}${walkIn.email ? ` (${walkIn.email})` : ''}`;

/** The walk-in named in a payment's note, or null. */
export function walkInFromNote(note: unknown): WalkIn | null {
  const found = String(note ?? '').match(/^Walk-in: (.+?)(?: \(([^\s()]+@[^\s()]+)\))?(?:\. Promo \S+)?$/);
  return found ? { name: found[1], email: found[2] || null } : null;
}

/** SQL: the same name, from a note column. Null when the note is not about a walk-in. */
export const walkInNameSql = (note: string) => `substring(${note} from '^Walk-in: (.+?)( [(][^ ()]+@[^ ()]+[)])?([.] Promo [^ ]+)?$')`;
