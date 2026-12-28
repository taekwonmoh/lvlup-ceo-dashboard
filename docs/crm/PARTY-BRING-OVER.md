# Bringing birthday parties over from GymDesk

`crm/scripts/party-bring-over.ts` reads a GymDesk registrations file for one Go Ninja location and writes SQL that puts its birthday parties, holds, and party times in the CRM. It works offline. It never connects to a database, sends a message, or charges anything. A party it brings over is marked "Paid in GymDesk" and is not CRM income.

It needs migrations 210 to 212, and 252 for the short links. Do not run it before the new Worker is live: the older one would offer the open times without payment.

## Steps, for one location at a time

1. Export the registrations of the location from GymDesk. Keep the file in a private folder, never in a repository.
2. Copy `docs/crm/party-times-goninjaW.example.json` (or `goninjaV`) next to it. Fill in `openUntil`: the last date the GymDesk party page offers today. The lists hold no names.
3. Look first. Nothing is written:

   ```
   cd crm
   node --experimental-strip-types scripts/party-bring-over.ts --location goninjaW \
     --csv <private>/registrations.csv --times <private>/times.json --check-only
   ```

   The screen shows counts, dates, times, and problems, never a name. The plan was made from a file with 15 parties for `goninjaW`, 8 for `goninjaV`, and a hold on Feb 27, 2027 at 1:00 PM in Waunakee. Explain every difference before you go on.

   **Is it the right file?** The tool cannot see that you gave it the file of the other location, because every Verona time is also a Waunakee time. Look in GymDesk, in the calendar of this location: count the parties from today on, and read the date and time of the last one. Both have to match the screen.

   **Is anything left out?** Every `unknown_title` and `other_session` line is a time the tool closed because it could not tell what is there. Look each one up in GymDesk. If "Left out, other" is above 0, each of those has a line with its date and time. Do not go on before every one is explained. A party with a title like that has to be added on the party board by hand, or renamed in GymDesk to "Name's Birthday Party" before you export again. If nothing is there after all, a manager presses "Nothing is there" on that time on the board. Then the times next to it can be opened.
4. Run it again with `--parties <the number you counted in GymDesk> --out <private>/waunakee` instead of `--check-only`. If the file has another number of parties, it stops and writes nothing. It writes `apply.sql` and `problems.txt`. `apply.sql` holds names.
5. **`apply.sql` MUST be made by the same version of the CRM that is live.** Throw away one that was made before the short links, and do step 4 again. The old SQL knows nothing of them. If GymDesk sold a time again, the first family would keep a private host link that opens the party of the second family. Migration 252 now ends the old links in the database as well, but parties that old SQL adds have no short links until 252 runs again.

   Run `apply.sql` with `psql -v ON_ERROR_STOP=1 -f apply.sql`. It is one transaction: all of it happens, or none. It prints what it did.
6. Compare the party board with the GymDesk calendar, day by day until the last party. Go through "Needs a look" with the desk.
7. Delete `apply.sql` and the export when you are done.

## Rules

- One party is one location, date, and start time, and lasts 1 hour 45 minutes. Everybody on its list becomes a guest, with the waiver still to sign at the desk.
- The family that booked is the one with the earliest "Booked on". If that is not certain, the party is marked so a person looks.
- A parent who booked for the child on the same list is not counted as a child.
- "Reserved for ..." is a closed time with no party. Two different titles at one time, or a person on a time still called open, give a closed time and a problem line. No party is written for it.
- Anything from today on with a title the tool does not know closes its time, with an `unknown_title` line. So does anything that sounds like a party, a birthday, a hold, or a private event.
- Camps, open gyms, and classes are left out and counted. If one is on top of a party time, that time is closed, with an `other_session` line. If the CRM has sold that time already, it stays sold.
- A time in the file that the CRM has sold, or that is being paid for, stops everything. The message gives the date and time.

## Running it again with a newer file

- A new party or guest is added. A guest who is gone from the file is taken off, unless staff changed that guest.
- A new host or title is saved, unless staff changed the party. Then it is marked to be looked at.
- A party that staff moved or canceled is never moved back or booked again.
- When another family has a party's time in the newer file, it is another party. It gets new guest and host links, short and long, the guests of the first family come off, and it is marked "Another family has this time in GymDesk now." Send the new links. What the first party was is in `audit_log`.
- A guest who answered on the new link is not added a second time.
- A party that is missing from the newer file is not canceled and its time is not opened. It is marked "Not in the newest GymDesk list."
- A time staff opened, closed, or removed stays that way.
- The same file twice changes nothing.
- A family may answer on the new link before GymDesk's next file lists it. It is one guest when the child's name is the same, or when GymDesk has the parent's own name. Another name with the same email is a guest of its own, because it could be a brother or sister. The party page points it out.

Run it one last time before GymDesk closes in mid-January. Do not use `registrations-import.ts` for Go Ninja parties again.
