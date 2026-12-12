# Events: one writer, one read path

Parents on lvlupma.com still see events that the HQ dashboard writes to the Firebase project `va-dashboard-bf7ca` at `/ceo/events`. The CRM stores its own events in Supabase and already serves one event at `GET /v1/public/events/{slug}`.

## Read path for the members site

The members site should read the list from the CRM:

`GET /v1/public/events`

While `EVENTS_PUBLIC_LIST_ENABLED` is `0` (the default), that call returns `{ enabled: false, events: [], source: "crm" }` and does not replace the old calendar.

When the flag is `1`, the body is published CRM rows only:

- `id`, `slug`, `name`, `brand` (`lvlup` or `goninja`)
- `locationId` (canonical school id)
- `eventType`, `startsOn`, `endsOn`
- `publicUrl` (`https://lvlupma.com/events/{slug}` or `https://goninja.net/events/{slug}`)

A single event stays `GET /v1/public/events/{slug}`. Booking stays the existing public book route and still does not charge while its own flag is off.

The members site change itself is in the website repo. This repo does not edit that site. Until that site calls the list above, leave `EVENTS_CRM_WRITER` false in `index.html` so the dashboard keeps writing the calendar parents already read.

## Writer

`EVENTS_CRM_WRITER` in `index.html` defaults to false. When it is true, `addEvent` and the event REST writes (`evtRestSet` / `evtRestDelete` on an `events` path) stop. Staff edit events in the CRM. The old Firebase project is no longer the writer.

Turn the public list on, point the members site at it, confirm a camp shows there, then set `EVENTS_CRM_WRITER` true. Do not flip the writer first.

Nothing in this change calls Firebase, Storage, or the members site.
