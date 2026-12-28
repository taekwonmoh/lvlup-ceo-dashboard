# Bringing Go Ninja camps over from GymDesk

`crm/scripts/gn-bring-over.ts` reads a GymDesk bookings file for one Go Ninja location and writes SQL that puts its camp weeks, no-school days, Parent Night Out dates, and the children on them in the CRM. It works offline. It never connects to a database, sends a message, or charges anything. What a family paid is a note on the list and is not CRM income.

It needs migrations 221 to 223, which are in production. It can run before the pages are on: nobody sees the lists until an owner turns the location on.

## The dates

- `--dates-only` makes the 2027 dates without a file: ten camp weeks, six no-school days, and four nights in Waunakee, and five camp weeks and four nights in Verona. Each starts at 40 spots. Staff change that number on the page.
- Camp opens at 7:45 AM. Pickup is 4:30 PM in Waunakee and 4:00 PM in Verona, as goninja.net says. The end of a no-school day is not written down anywhere, so it is empty.
- Parent Night Out is on Feb 13, Apr 10, Apr 30, and Aug 7, 2027, at both locations. When it starts and ends is not known yet, so both times are empty. A manager sets them on the date. Until a start time is set, the 24 hours of the refund rule count from the start of that day.

## Steps, for one location at a time

1. Export the upcoming bookings of the location from GymDesk, and its payments. Keep both in a private folder, never in a repository. Take new files right before loading.
2. Look first. Nothing is written:

   ```
   cd crm
   node --experimental-strip-types scripts/gn-bring-over.ts --location goninjaW \
     --csv <private>/bookings.csv --payments <private>/payments.csv --check-only
   ```

   The Dec 25, 2026 files give, in Waunakee, 11, 20, 17, 15, 16, and 17 children on the six no-school days, 73 on single camp weeks, and 5 passes. In Verona they give 9 on camp weeks and 1 pass.
3. Run it again with `--out <private>/waunakee` in place of `--check-only`. It writes `check.sql` and `problems.txt`.
4. Run `check.sql` with `psql -v ON_ERROR_STOP=1 -f check.sql`. It does everything, prints the counts for each date and a check code, and takes it all back. Compare the counts with GymDesk.
5. Run the tool again with `--code <check code>`. It writes `apply.sql`.
6. Run `apply.sql` the same way. If the file, the tool, or the lists in the CRM changed since the check, it stops and changes nothing. Then start again at step 3.
7. Go through `problems.txt` with the desk, then delete the folder.

## Rules

- A pass puts the child on every week of that summer.
- A child who is in GymDesk twice, with the same name and the same email or no email on one of them, is one child here. The same name with two different emails is kept apart and listed as a problem.
- Two names under one GymDesk number are two children, such as a brother and a sister. They are listed as a problem, so somebody looks. Mary next to Mary Ann and Mary Beth could be either one, so all three stay apart. The order of the rows changes nothing.
- Every GymDesk number of a child is remembered. A newer list that has only the second number still finds the child.
- A child who is on a list already, typed by hand with the same name and the same email or phone, is joined with the GymDesk line. Allergies, pickup people, and check-ins of both stay together. The counts say how many were joined.
- A child whose first name was corrected in GymDesk comes in as a new child, and the old entry stays with its allergies. The counts say how many ("a new name under an old GymDesk number"), and the page asks staff: "Same child?"
- Names are compared without accents, spaces, and middle names. Zoë Van Dyke and Zoe Vandyke are one name.
- A child who only has the same name as another child or student is not joined. The counts say how many, and the list asks staff: "Same child?"
- A child is linked to a student only when the name is the same and either the GymDesk number or a parent's email is too, and there is only one.
- GymDesk's file has no allergies, pickup people, waiver, age, or parent name. The list shows "Nothing on file" until staff ask.
- With `--payments`, the price that was paid is shown without the card fee. No payment, more than one, or money given back is marked "Please check" on the child's row.

## Running it again with a newer file

- The same file twice changes nothing.
- Two children under one GymDesk number stay two, also when only the middle or the last name is another one (Mary Ann and Mary Beth). A new last name is only taken over when no other child in the file can be that line, and when only one line fits. When two lines fit, the child comes in as a new one and the page asks about both.
- The number of spots is never changed. A child or a row that staff changed or took off is left alone.
- A child who is missing from the newer file is not taken off. The row says "Not in the newest GymDesk list."
- A date staff added by hand is used and not made twice. A canceled date gets no children.

Do not run `registrations-import.ts` for Go Ninja.
