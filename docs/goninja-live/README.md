# goninja.net booking page: the medical notes box

The booking page that is live on goninja.net today, with one change: an optional
"Dietary restrictions, medications, or other medical notes" box for each child. Nothing else on the
page changes: the call and text numbers, the fonts, the look, and every other word stay as they are live.

Nothing here is published by merging. Somebody uploads two files by hand.

| Upload to goninja.net | From | Changed from live |
|---|---|---|
| `/js/camp-book.js` | `camp-book.js` in this folder, the whole file | The medical notes box, kept with the rest of an unfinished form, and sent as `care.medicalNotes` for each child. |
| `/book-camp.html` | the file that is live today, with the one line in `book-camp.html.patch` changed | `camp-book.js?v=6` becomes `?v=7`, so browsers fetch the new script. |

`camp-book.js` here is the script goninja.net serves today plus the box. To see every changed line,
compare it with the live script.

The whole `book-camp.html` is not in this folder. It has the links people press to call or text, and
the check that runs on every pull request here refuses new links of that kind. The page needs them,
so the one changed line is here instead, and the rest of the file stays the live one.

Do not upload anything else. `_headers`, `_redirects`, `js/camp-common.js`, the styles, and the private
booking page (`camp-spot`) stay as they are live. The live `_headers` and `_redirects` have rules for
`/P/*` and `/H/*` in capitals, for party links typed from a printed invitation, and they must stay.

Order: the database file `crm/migrations/309_gn_camp_medical_notes.sql` first, then the Worker, then
these two files. A Worker from before this change ignores `medicalNotes`, so a note typed on the new
page would be lost without anybody seeing an error.

The private booking page does not have the box yet. A family changes its notes by texting or calling,
and staff change them on the child.
