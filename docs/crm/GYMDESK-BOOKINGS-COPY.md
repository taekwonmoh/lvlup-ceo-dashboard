# The last copy of class bookings from GymDesk

`crm/scripts/gymdesk-bookings-copy.ts` reads GymDesk's bookings list for Waunakee, East Madison, Verona and DeForest, and writes SQL that puts the newest class bookings in the CRM. It works offline. It sends nothing, charges nothing, and changes no class.

Do not use `registrations-import.ts` for this. It also rewrites the classes, and would bring Verona's old times back.

It needs no migration beyond the ones in production on Dec 25, 2026 (179), and it also works after 188, 195 and 198.

## Steps

1. In GymDesk, open the Bookings list of one school. Pick the days from today to the last day you want, and download the CSV. Do the same for the other three schools, with the same days. Name each file after its school right away: the file itself does not say which school it is. Keep them in a private folder, never in a repository.
2. Write the check:

   ```
   cd crm
   node --experimental-strip-types scripts/gymdesk-bookings-copy.ts \
     --waunakee <private>/waunakee.csv --eastmad <private>/eastmad.csv \
     --verona <private>/verona.csv --deforest <private>/deforest.csv \
     --from <first day> --through <last day> --out <private>/copy
   ```

   The screen shows how many lines each file has. Compare that with the number GymDesk shows.
3. Paste all of `check.sql` into the Supabase SQL editor and run it. It cannot change anything. Read the table it gives back.
4. If there is a STOP line, solve it first. If everything is right, copy the code from the first line and run the same command again with `--code <code>`. It writes `apply.sql` and `undo.sql`.
5. Paste all of `apply.sql` and run it. All of it is saved, or nothing. If anybody booked or canceled since the check, it stops and gives the new code. Run the check again then.
6. Run `check.sql` once more. "New", "Booked again" and "Canceled" must all be 0.
7. Go through the LOOK lines. A line number is the line in that school's file, where the first line is the header.
8. Open two or three classes in the CRM and compare them with GymDesk. For Verona, use the new time.
9. Delete the folder when GymDesk is closed.

Do it once before GymDesk booking is closed, and once right after. The files must be less than 12 hours old.

## What it does with each line

| In GymDesk | In the CRM |
|---|---|
| New | Added to the class with the same day, time and name. The source is `gymdesk_import`. |
| Verona, from January 2, 2027 | Added to the class of the same day, kind and level at its new time. When two fit, a person decides. |
| Copied before, still there | Left alone. |
| Copied before, gone from the file | Canceled, unless it was used or changed in the CRM. |
| Canceled by this tool before, booked again | The same booking is put back. |
| Canceled in the CRM, still in GymDesk | Left alone, and listed. |
| First classes and trials | Left out. Use "Bring in GymDesk bookings" in Settings. |
| Private lessons, camps, tests, events | Left out, and counted. |

- A booking made in the CRM is never changed.
- Nobody is booked twice in one class, or in two classes at one time.
- The East Madison class 1862281 is never used. 1862277 is the one that stays.
- The student is found by GymDesk member number, the same way as in the full import.
- Somebody who booked every week has one line for each date in GymDesk's file, and one booking for each date here.
- GymDesk already gave the spot, so a full class still gets the booking, and it is listed as fuller than its limit.
- A spot that opens is not given to the next person waiting. It is listed, and staff decide.

## If it stops

- "most of these students belong to another school": two files are mixed up.
- "copied bookings are gone from the file": the list was not downloaded whole, or the days are wrong. If GymDesk really shows them as canceled, add `--many-canceled` to both commands.
- "The check said ... and it is ... now": somebody booked in between. Check again.

## Taking it back

Run `undo.sql`. It cancels what `apply.sql` added and puts back what it canceled. Classes that have started, and seats somebody used since, stay as they are. Run `check.sql` afterwards to see where things are.
