# Free class booking: release steps

Branch `claude/crm-free-class-live`. Everything starts off. Nothing reaches a family until an owner turns a school on and picks a message.
Migrations 186 (split payments) and 189 (funnel) are not in this release. Do not run them.

Do not deploy between 4:30 and 7:30 AM Chicago. Never run a GymDesk class load for Verona. Do not edit a weekly class at Verona with "all future days" before January 2.

## A. Before

1. Merge this branch into what is live. If main moved since `2229799`, run the whole test suite again after the merge.
2. Take a Supabase backup. Write down the Worker version that is live now, and the commit of the live pages.
3. Run `1-look-before.sql` (read only) and keep the answers.
   - Part b: every real first class must say "keeps the mark". Write down any that says "LOSES THE MARK". A school lead marks it again in Schedule after step 11.
   - Part d: the canceled column must add up to 415, and nothing may still be running. If not, stop and find out why.

## B. Database (safe while the old Worker is live)

Each file is one transaction. Stop at the first error. An error saves nothing from that file.

4. `migrations/187_intro_credit.sql`, then `insert into schema_migrations (name) values ('187_intro_credit.sql') on conflict do nothing;`. It starts off at every school.
5. `2-stop-if-too-many-doubles.sql`. It must say OK.
6. `migrations/188_free_class_booking.sql`, then its row in `schema_migrations` the same way.
7. `3-check-after-188.sql`. It must say OK. Compare its list with Schedule.
8. `4-verona-first-classes.sql`. It must say 12 weekly first classes and 414 classes, and list 12 rows for January 4 to 9. Running it again changes nothing.

## C. Website, Worker, pages, in this order

9. Website branch for the free class page. A visitor sees no change while every school is off. `/my-class` has to work before a message is turned on.
10. Worker. No new variable, secret, or binding. In the production config the timers stay `"crons": ["0 12 * * *", "*/5 * * * *"]`. If the six in the morning release goes along, `"0 11 * * *"` is added to those two. The 5 minute timer checks students in and sends free class messages. It never starts billing.
11. CRM pages.

## D. Check, with every school still off

- `GET /v1/public/first-classes/schools` on the production Worker answers `{"on":[]}`.
- `lvlupma.com/book` still shows GymDesk for all four schools.
- CRM, Today: "First classes today" opens. Settings, Free classes: each LVLUP school says Off with a short list of what is left.
- The Worker log has no `auto_checkin` or `first_class_messages` line with `failed`.
- The next morning: the daily jobs ran once, as before.

## E. Turning on all four schools in one evening (owner)

Do steps 12 to 16 for Waunakee, East Madison, Verona, and DeForest, then 17 to 19 once.

12. GymDesk: take first class booking off the public page and the widget. Stop its automations for new bookings.
13. GymDesk: export the coming bookings and the leads.
14. CRM, Settings, Free classes: press "Bring them in", choose both files, "Check the list", then press Add. Nobody gets a message. Then press "I closed it".
    At Verona a booking at an old time goes on the first class of that day that fits the child, and "Call them" is on Today. When nothing fits, the family is on Today to be called.
15. Press "Turn on". Pick "Booking confirmation, email". Without it the CRM asks for a separate yes. Only the four approved messages can be picked.
16. Press "Turn on booking".
17. After a minute open `lvlupma.com/book?location=waunakee`, `east-madison`, `verona`, and `deforest`. The times must be the ones in Schedule.
18. Export and bring in the GymDesk bookings once more for each school, for anybody who booked there in between. Doing it twice adds nobody twice.
19. Book one class with a made-up name and the owner's own email and phone. See it on Today, change it from the private link, then press Not real.
20. Same evening or the next morning: make the calls on Today, Verona first. Families whose time changed do not know it yet.

The $100 same-day credit is separate: CRM, Settings, Memberships, "Same-day intro credit", one switch for each school.
The reminder text and the missed class text also need timed messages to be on for the whole CRM.

## F. Going back

- One school: Settings, Free classes, "Turn off booking". It lists the families to add in GymDesk by hand. Their private links keep working. Open booking in GymDesk again.
- All of it: turn off the four schools, then put back the old pages, the old Worker version, and the old website, in that order. Leave the database as it is. The old Worker runs with it. Private links stop working with the old Worker, so call the families who are booked.
- Only Verona's new classes: `4-undo-verona-first-classes.sql`. It stops when a family is booked in one.
- Migration 188 takes the first class mark off classes that are not first classes. To put the old marks back, use the backup.
