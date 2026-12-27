# The Go Ninja side of the CRM

A switch at the logo: LVLUP, Go Ninja, or Both. The Go Ninja side is red and black, has its own short menu, and shows only Go Ninja children, families, and messages. Everything is **off** until somebody turns it on.

| Page | What staff do there |
|---|---|
| Today | See who comes, today's party, what needs a look, and what is next |
| After School | Waunakee only. Check a child in, then say who picked the child up |
| Camps | Camp weeks and no-school days. Change the number of spots, add or take off a child, check in, picked up, print |
| Parent Night Out | The same, for one night |
| Parties, Messages, Shop, Billing, Failed payments | Today's pages, for Go Ninja only |

**Number of spots.** Every date starts at 40. Any Go Ninja login presses the number, types a new one, and presses Save. A number lower than the kids signed up removes nobody and closes sign-up. Each change keeps who, from, to, and when. If two people change it at the same time, the second one sees the first change and nothing is lost.

**The name and the time of a date.** A manager or an owner opens the date and presses "Change the name or time". It counts for every day of that date.

**Money on this side.** Check-in, pick-up, and the lists are for every staff login at the location. The weekly tuition, the next bill, and a declined card on After School, and "Paid?" on a camp or a night, show only to a login that has payments at that Go Ninja location (the staff access screen, payments per school). Without it the desk still adds a child: the sign-up starts as not paid yet, and there is no Paid box. Such a login cannot write how something was paid.

**Who may not pick up.** That name is never shown as somebody who can, and nobody with that name gets past it.

- **Somebody who is not on file.** While anybody may NOT pick up a child, everybody who is not a parent on file or on the pickup list needs a photo ID first. The page says: "Somebody may NOT pick up Avery. Look at this person's photo ID first." Staff type the name that is on the ID and tick "I looked at the photo ID." The parent's yes is still needed too. If the ID has the name that may not pick up, the pickup stops. The CRM keeps the name on the ID, who saved it, and when. A name on another entry that may be the same child counts too.
- **"Dad", "Grandpa", or "Mike" on file.** That does not say who it is, so while anybody may NOT pick up the child it approves nobody. The page asks for the photo ID, the name on it, and the parent's yes. Write first and last names on the pickup list and this stops. A name that can also be a word, like Marc Parent or Mike Cousin, needs the photo ID but no yes from the parent.
- **Put on file today.** A person who was added or renamed today, on the pickup list or as a parent, needs the photo ID today. From the next day the list is enough. A night that ends after midnight counts as one day. The pickup window shows who put the name on file and when. Names from before this was kept show nothing.
- **Who may add a name.** While anybody may NOT pick up the child, only a front desk, lead, manager, or owner login can add or rename a person on the pickup list. An instructor login can still change a phone number or take a name off. The same holds for pickup names saved on the student's page.
- **Another name in the box** clears both ticks. Each person needs their own look at the ID and their own yes.
- **A parent on file, or somebody on the pickup list since an earlier day, with a first and a last name.** They need no ID, except when their name is close to one that may not pick up: a short name, one wrong letter, or the same last name. Then staff look at a photo ID and say it is another person. The page does not notice every other way to write a name, so look at the names on the pickup list when you put somebody on "May NOT pick up".
- **What the CRM cannot do.** It cannot see the ID. It believes the name staff type.
- **A child with nobody on "May NOT pick up"** has no extra step.

**One child, two entries.** When two entries have the same name, each one shows the allergies and the "may NOT pick up" names of the other. That is also so when the other entry is at a location this login does not have: the page then shows only the allergies and those names, and only a login with both locations can put the two together. "Same child?" puts them together, or says they are two children. "Two children" can be taken back in Edit. Putting together cannot be undone on the page: it keeps both parents, and both can pick up.

**Who can stop somebody at the door.** "May NOT pick up" takes a first and a last name. "Dad" is not taken, because it stops nobody. Nor is "Father of Avery", "Older brother", "Papa Joe", "Mother in law", "White truck", "Court order", "Pat E.", or the child's own name with "parent". That goes in "Other note", which is on every list and on the paper. A name with a word that often tells who somebody is, like Marc Parent or The Nguyen, is asked about once: "Is this the person's full name?" Press Yes and it is saved. The page knows many such words, not all of them, so look at the name before you save it.

**Picked up, and back the same day.** Press "Came back". The first visit stays on the line. A pickup of a child who was taken off the list cannot be undone. Add the child again first, then press Undo.

**After School days.** Every child comes every school day, so no days on file means Monday to Friday. Days are only chosen for a child who comes on fewer.

**A camp day.** On a no-school day or in a camp week in Waunakee, Today starts with that camp, how many are signed up, and a button to its list. There is no After School that day, so nobody "comes today". If a child comes anyway, After School has a button for it.

**After midnight.** A child who came to Parent Night Out can still be picked up after midnight, for 12 hours after check-in. Today and the list keep that night on top until the last child is gone. A child who is still here cannot be taken off the list.

**A student who left.** An allergy on that page still warns when a child with the same name comes back.

**Two iPads.** The lists are read again every 30 seconds while they are on the screen, and before printing. The paper says when the list was read.

**Find** opens the list a child is on: After School, a camp, a night, or a party. It checks nobody in.

**Not in this build:** booking and paying online, Movement Academy, one calendar, Book again, and opening the side to all staff. "Paid?" on a list is a note. It never charges a card. No page here sends a message by itself.

## Merge first

1. The parties release (`claude/crm-ninja-booking`, pull request 415, migrations 198 and 210 to 212). It is in this branch. It must be live before this branch is merged or deployed.
2. The branches that are not on `main` yet (better-base, better-find, better-numbers, better-register, better-family-pay, free-class-live) come after this one. Several of them change the same menu, Today, and Find code in `crm/ui/staff.js`. Give every changed page file a new version tag then, and put the same tag in `test/live-desk.test.ts` and `test/live-roster-search.test.ts`.
3. `claude/crm-owner-rules` and the walls between the brands (see "Never yet") before any login that is not an owner gets the side.

Not needed first: belt tests, cycles, and the GymDesk class bookings copy.

## Release order

Nobody sees a change after steps 1 to 3.

1. **Database.** Back up. Run migrations 220, 221, 222, and 223. They only add tables and can run twice. File 232 adds the named-login list and can run twice. It names nobody.
2. **Worker.** No new setting is needed.
3. **Pages.**
4. Sign in as an owner and as a front desk login. Both must look like today.
5. **Turn on for the owners** (below) and look at After School and Today.
6. **Load the camp lists** from GymDesk with new files. The steps are in `GN-BRING-OVER.md`. Compare each count with GymDesk before saving.
7. **Turn on camps** at each location (below).
8. Print one list and check it against GymDesk.

The camp lists must be live and checked **by Jan 11, 2027**. The first no-school day is Jan 18. Print the Jan 18 list from GymDesk before the account closes, whatever happens here.

## Turn on

**The side, for the owners.** Run in the database:

```sql
insert into crm_sides (open_to, updated_by) values ('owners', 'your name')
on conflict (only_row) do update
  set open_to = excluded.open_to, updated_by = excluded.updated_by, updated_at = now();
```

Reload the CRM. A small arrow appears at the logo. Everybody else sees no change.

**One login, while the switch stays with the owners.** After database file 232, an owner can name a login by its exact sign-in email. That login gets the sides of its own locations, never Both, and no new right. `open_to` stays `owners`. Do not set `staff`.

Who has the switch now (read only):

```sql
select open_to, also_logins from crm_sides;
```

Add one login:

```sql
begin;
set local role crm_owner;
update crm_sides
   set also_logins = (
         select coalesce(array_agg(email order by email), '{}')
           from (select distinct unnest(also_logins || array['someone@example.com']::text[]) as email) named
       ),
       updated_by = 'your name',
       updated_at = now();
commit;
```

Remove one login:

```sql
begin;
set local role crm_owner;
update crm_sides
   set also_logins = array_remove(also_logins, 'someone@example.com'),
       updated_by = 'your name',
       updated_at = now();
commit;
```

Name only somebody who may already see both brands' details of a family. A sibling at any of the login's schools is enough to open that family (`crm/src/family-scope.ts` lines 12–26). Contacts of the whole family then come back (`crm/src/profiles.ts` lines 232–246). Naming does not add a school, so it does not widen that. Before the walls between the brands are live, do not name a login that cannot already see both.

**Camps and Parent Night Out, one location at a time.** There is no button for this. Run it once for `goninjaW` and once for `goninjaV`:

```sql
insert into gn_settings (location_id, camps_on, updated_by) values ('goninjaW', true, 'your name')
on conflict (location_id) do update
  set camps_on = excluded.camps_on, updated_by = excluded.updated_by, updated_at = now();
```

An owner's sign-in can do the same with `PUT /v1/goninja/switches` and `{ "locationId": "goninjaW", "camps": true }`. That way it also goes in the history.

Until then Camps and Parent Night Out are not in the menu, and Today says: "Camps, no-school days and Parent Night Out are not in the CRM yet. Look in GymDesk."

**Load and check the camp lists first.** The words on Today go away when camps are on, so an empty list would look like nobody signed up.

## Turn off

- **Everything:** `update crm_sides set open_to = 'off', updated_by = 'your name', updated_at = now();` On the next page load everyone is on today's CRM. The lists stay in the database.
- **Camps at one location:** the same command with `false` in place of `true`.
- **Undo the tables:** only when nothing real was saved. Turn everything off, then run the files in `crm/migrations/undo/` in this order: 232, 223, 222, 221, 220. 232 stops while a login is still named. Each of the others stops and changes nothing if there are dates, children, or pickups in it. If it stops, leave the tables. They do no harm while the side is off.

## Never yet: `open_to = 'staff'`

The database accepts `staff`, but do not set it. A family with a child at each brand still shows its LVLUP details in a few older places (message history, statements, contacts, payments on the student page). Those need the walls first. The owners must also say who works at Go Ninja.

## How it was checked

`test/gn-worker-db.test.ts` runs the whole path from sign-in to answer. `gn-spots-db`, `gn-visits-db`, `gn-bring-over-db`, `brand-side*`, and `after-school-db` check the database rules. `gn-pages` and `side-ui` check the pages. How the page files fit together is in `crm/ui/HOOKS-side.md`.

## Open questions

- When do Parent Night Out (Feb 13, Apr 10, Apr 30, and Aug 7, 2027, at both locations) and the no-school days end, and when does Parent Night Out start? The dates are made without those times. A manager sets them on each date.
- When does a no-school day end? It is empty now.
- Does Verona have no-school days? None are on file.
- Allergies and pickup people are not in the GymDesk camp file. Staff ask each camp family and type them in before Jan 18.
