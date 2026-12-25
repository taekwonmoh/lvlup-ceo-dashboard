/** An email address that came back as undeliverable. */
export const recordBounce = (db: { query: (sql: string, args: unknown[]) => Promise<unknown> }, email: string) =>
  db.query(`insert into message_suppressions (channel, address, reason) values ('email', $1, 'bounced')`, [email.toLowerCase()]);
