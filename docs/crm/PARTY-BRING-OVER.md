# Bringing birthday parties over from GymDesk

`crm/scripts/party-bring-over.ts` reads a GymDesk registrations file for one Go Ninja location and writes SQL that puts its birthday parties, holds, and party times in the CRM. It works offline. It never connects to a database, sends a message, or charges anything. A party it brings over is marked "Paid in GymDesk" and is not CRM income.

It needs migrations 210 to 212. Do not run it before the new Worker is live: the older one would offer the open times without payment.

## Steps, for one location at a time

1. Export the registrations of the location from GymDesk. Keep the file in a private folder, never in a repository.
2. Copy `docs/crm/party-times-goninjaW.example.json` (or `goninjaV`) next to it. Fill in `openUntil`: the last date the GymDesk party page offers today. The lists hold no names.
3. Look first. Nothing is written:

   ```
   cd crm
   node --experimental-strip-types scripts/party-bring-over.ts --location goninjaW \
     --csv <private>/registrations.csv --times <private>/times.json --check-only
   ```

   The screen shows counts, dates, times, and problems, never a name. The plan was made from a file with 15 parties for `goninjaW`, 8 for `goninjaV`, and a hold on Feb 27, 2027 at 1:00 PM in Waunakee. Explain every difference before you go on. Many `unusual_time` lines mean the file is for the other location.
4. Run it again with `--out <private>/waunakee` instead of `--check-only`. It writes `apply.sql` and `problems.txt`. `apply.sql` holds names.
5. Run `apply.sql` with `psql -v ON_ERROR_STOP=1 -f apply.sql`. It is one transaction: all of it happens, or none. It prints what it did.
6. Compare the party board with the GymDesk calendar, day by day until the last party. Go through "Needs a look" with the desk.
7. Delete `apply.sql` and the export when you are done.

## Rules

- One party is one location, date, and start time, and lasts 1 hour 45 minutes. Everybody on its list becomes a guest, with the waiver still to sign at the desk.
- The family that booked is the one with the earliest "Booked on". If that is not certain, the party is marked so a person looks.
- A parent who booked for the child on the same list is not counted as a child.
- "Reserved for ..." is a closed time with no party. Two different titles at one time, or a person on a time still called open, give a closed time and a problem line. No party is written for it.
- Camps and everything else are left out and counted.
- A time in the file that the CRM has sold, or that is being paid for, stops everything. The message gives the date and time.

## Running it again with a newer file

- A new party or guest is added. A guest who is gone from the file is taken off, unless staff changed that guest.
- A new host or title is saved, unless staff changed the party. Then it is marked to be looked at.
- A party that staff moved or canceled is never moved back or booked again.
- A party that is missing from the newer file is not canceled and its time is not opened. It is marked "Not in the newest GymDesk list."
- A time staff opened, closed, or removed stays that way.
- The same file twice changes nothing.

Run it one last time before GymDesk closes in mid-January. Do not use `registrations-import.ts` for Go Ninja parties again.
