# Do not apply this folder

This directory is a stale copy of older CRM migrations. It is not the schema
the Worker or the migration CLI applies. Do not apply these files to a new
database, a test copy, or any live database. Do not add new files here.

Apply `crm/migrations/*.sql` only, in lexical filename order, with
`npm run migrate`. See `crm/docs/database.md` for the apply order and the
rule that an applied filename is never renamed.

Some tests still read individual files in this folder to compare them with
the canonical copy under `crm/migrations`. That comparison is why the SQL
files are still here. It is not permission to run them.
