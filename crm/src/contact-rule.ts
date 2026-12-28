/**
 * How much of a contact one parent may read where two payers share the family, or did. A file of its
 * own, because the payment code reaches it and must never load a page (test/import-circle.test.ts).
 */
import type { PayerScope } from './payer-scope.ts';
import type { Sql } from './query.ts';

type Row = Record<string, any>;
const str = (value: unknown) => String(value ?? '').trim();
const digits = (value: unknown) => str(value).replace(/\D/g, '').slice(-10);
const lower = (value: unknown) => str(value).toLowerCase();

/** One nobody's name is on may hold the other parent's number, so with two payers, now or before, it is nobody's. */
export const isTheirs = (row: Row, scope: PayerScope): boolean => !scope.split || (!!row.added_by_guardian_id && row.added_by_guardian_id === scope.selfId);

/** What one of two payers reads in place of the other one's name. */
export const ANOTHER_PARENT = 'Another parent';

/**
 * How much of a contact one parent may read where two payers share the family, or did. The same on
 * every page. all: they added it. name: somebody else did. nothing: it is really the other payer, by
 * name, address, or number.
 */
export async function contactRule(db: Sql, scope: PayerScope): Promise<(row: Row) => 'all' | 'name' | 'nothing'> {
  if (!scope.split) return () => 'all';
  const people = (await db.query(
    `select g.id::text as id, g.first_name, g.last_name, g.email, g.secondary_email, g.email_2, g.phone, g.phone_2
       from guardians g where g.id in (select p.guardian_id from payment_split_payers p join payment_splits s on s.id = p.split_id where s.family_id = $1) or g.id = $2::uuid`,
    [scope.familyId, scope.selfId],
  )).rows as Row[];
  const named = (row: Row, person: Row) => !!lower(row.first_name) && lower(row.first_name) === lower(person.first_name) && lower(row.last_name) === lower(person.last_name);
  const [others, self] = [people.filter(person => person.id !== scope.selfId), people.find(person => person.id === scope.selfId)];
  return row => {
    if (isTheirs(row, scope)) return 'all';
    if (!(self && named(row, self)) && others.some(person => named(row, person)
      || (!!lower(row.email) && [person.email, person.secondary_email, person.email_2].map(lower).includes(lower(row.email)))
      || (!!digits(row.phone) && [person.phone, person.phone_2].map(digits).includes(digits(row.phone))))) return 'nothing';
    return 'name';
  };
}

