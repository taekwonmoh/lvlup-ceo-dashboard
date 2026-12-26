/** Minimal query surface shared by the Node server and the Worker dispatcher. */
import { CrmError } from './errors.ts';

export type Sql = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[]; rowCount: number | null }>;
  release?: () => void;
};

/** SQL: always true. A query that asks now() is never answered from a kept copy, so an old answer cannot decide about money. */
export const FRESH = 'and now() is not null';

export type SqlPool = Sql & { connect: () => Promise<Sql> };

export async function withTx<T>(pool: SqlPool, fn: (client: Sql) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    try { await client.query('rollback'); } catch { /* the original error is the one to throw */ }
    throw err;
  } finally {
    client.release?.();
  }
}

/**
 * The same question asked again gets the first answer, without asking the database. Only for work
 * that writes nothing, and only while one request is answered.
 */
export function readOnce(db: Pick<Sql, 'query'>): Pick<Sql, 'query'> {
  const known = new Map<string, Awaited<ReturnType<Sql['query']>>>();
  return {
    query: async (text, params) => {
      const key = JSON.stringify([text, params ?? []]);
      if (!known.has(key)) known.set(key, await db.query(text, params));
      const { rows, rowCount } = known.get(key)!;
      // Every caller gets rows of its own, so nobody changes what the next one reads.
      return { rows: structuredClone(rows), rowCount };
    },
  };
}

/**
 * Several reads that all see the database as it was at one moment. What somebody else saves in
 * between is in none of them. Inside a transaction, or with a stand-in, the reads run as they are.
 */
export async function atOneMoment<T>(db: Pick<Sql, 'query'>, fn: (client: Sql) => Promise<T>): Promise<T> {
  const pool = db as SqlPool;
  if (typeof pool.connect !== 'function' || typeof pool.release === 'function') return fn(db as Sql);
  const client = await pool.connect();
  try {
    await client.query('begin isolation level repeatable read, read only');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    try { await client.query('rollback'); } catch { /* the original error is the one to throw */ }
    throw err;
  } finally {
    client.release?.();
  }
}

export function rethrowDb(err: unknown): never {
  if (err instanceof CrmError) throw err;
  const pgErr = err as { code?: string; message?: string };
  const message = pgErr.message || '';
  if (pgErr.code === '23514' && message.includes('photo_consent_required')) {
    throw new CrmError(409, 'consent_required', 'Featuring a photo needs household photo consent and approval.');
  }
  if (pgErr.code === '23514' && message.includes('photo_member_mismatch')) {
    throw new CrmError(409, 'photo_member_mismatch', 'That photo belongs to a different member.');
  }
  if (pgErr.code === '23514' && message.includes('pinned_note_cap')) {
    throw new CrmError(409, 'pinned_note_cap', 'A profile can have at most 3 pinned notes.');
  }
  if (pgErr.code === '23514' && message.includes('sale_credit_share_cap')) {
    throw new CrmError(409, 'sale_credit_share_cap', 'Sold-by shares cannot total more than 100%.');
  }
  if (pgErr.code === '23505') throw new CrmError(409, 'conflict', 'That record already exists.');
  throw err;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function assertUuid(value: string): string {
  if (!isUuid(value)) throw new CrmError(400, 'bad_id', 'Use a uuid.');
  return value;
}
