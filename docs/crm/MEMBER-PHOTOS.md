# Member photos and the digital scrapbook

Sandbox contract for the members site (`lvlupma-website` `members/crm-preview/`, a separate pull request) and the staff CRM preview. Nothing here is deployed. Do not apply the migration to Supabase project `xxyndswrierztzdbjvrd` or `belfzlyvgjheudxhviyt`. `BILLING_CHARGES_ENABLED`, `AUTOMATION_DELIVERY_ENABLED`, `PUSH_DELIVERY_ENABLED`, and `WEBHOOK_DELIVERY_ENABLED` stay `0`.

Local base URL: `http://127.0.0.1:8787` from `npm start` inside `crm/`. Every route takes `Authorization: Bearer` with the HMAC role token from `crm/src/auth.ts` until Firebase verification is wired. A guardian token may upload for every member in `familyIds`. A member token may upload only for `memberId`. Staff read the school they can see. Staff do not upload on these routes.

Signed read and upload URLs are relative `/v1/...` paths. They expire in 15 minutes (`expiresInSeconds: 900`). They are not public object URLs. Responses do not contain `https://` storage hosts or `/object/public/`.

## What already existed

Wave 1 stores one private path on `members.photo_storage_path` and signs a staff link at `POST` and `GET /v1/members/{id}/photo`. That route is unchanged. It does not accept image bytes, create a bucket, strip EXIF, or moderate a gallery. There was no household consent field and no scrapbook table.

## Storage

Migration `crm/migrations/021_member_photos_journey.sql` (Supabase copy `crm/supabase/migrations/20261128000021_member_photos_journey.sql`).

| Bucket | Use | Public |
|---|---|---|
| `member-avatars` | Profile photo for the account holder or a child | false |
| `member-photos` | Gallery moments | false |

`photo_buckets` records the same contract (10 MB, jpeg / png / heic / heif / webp). When the Supabase `storage` schema exists, the migration inserts those two private buckets and adds no anon or authenticated policy. Bytes in this build are stored in `member_photo_blobs` after EXIF removal. That table is the sandbox object store. Do not commit its bytes.

Images only. Long edge over 1600 pixels returns `422 resize_required` so the client resizes first (and should bake orientation into the pixels, because the EXIF segment is removed). A stored image whose long edge is already 480 pixels or less is also the thumbnail. Larger images return `thumbUrl: null`. GPS left in a file the server cannot clean returns `422 gps_not_stripped`.

## Privacy

A member is a minor when `birth_date` is null or they are under 18. Age 18 on the birthday is an adult (`public.member_is_minor`).

Minor photos stay `audience: "household"` (household + staff). They are never `public: true`.

`families.photo_consent` defaults to false. A guardian or admin sets it with `PUT /v1/me/photo-consent`. Turning it off clears `featured` on that household. Staff can feature an approved photo only while consent is on. An adult featured photo is `audience: "recap"` and `public: true`, which means it may be used in a staff recap. The file URL is still the signed Worker path. A minor featured photo stays `public: false`.

Hidden and deleted photos are left out of `GET /v1/me/photos`. Staff see them on `GET /v1/photos?status=hidden` or `status=deleted`. Approve, hide, delete, feature, and unfeature each write `audit_log`.

New tables have row level security. New functions set `search_path`. There is no anon policy.

## Household photo routes

`POST /v1/me/photos/upload-url`

```json
{ "memberId": "uuid", "purpose": "moment", "contentType": "image/jpeg", "byteSize": 12000 }
```

`purpose` is `moment` or `avatar`. `201`:

```json
{
  "uploadId": "uuid",
  "uploadUrl": "/v1/me/photos/uploads/{uploadId}?exp=…&sig=…",
  "method": "PUT",
  "headers": { "content-type": "image/jpeg" },
  "expiresAt": "2026-11-28T16:30:00.000Z",
  "expiresInSeconds": 900,
  "maxBytes": 10485760,
  "maxEdge": 1600,
  "thumbMaxEdge": 480,
  "allowedTypes": ["image/jpeg", "image/png", "image/heic", "image/webp"],
  "bucket": "member-photos",
  "storagePath": "{familyId}/{memberId}/{uploadId}"
}
```

Avatar grants use bucket `member-avatars` and storage path `{familyId}/{memberId}/avatar`.

`PUT` the raw bytes to `uploadUrl` with the same `Content-Type` and `Authorization`. `200` returns `uploadId`, `storagePath`, `bucket`, `contentType`, `byteSize`, `width`, `height`, `exifStripped: true`, `thumb`. A second PUT to the same link is `409 already_uploaded`. A bad or expired signature is `401 bad_signature`.

`POST /v1/me/photos` saves a moment after the upload:

```json
{
  "uploadId": "uuid",
  "memberId": "uuid",
  "caption": "Class practice",
  "contextType": "class",
  "sessionId": "uuid"
}
```

`contextType` is `event`, `tournament`, `belt_test`, or `class` when the photo is tagged. Omit `contextType`, send `null`, an empty string, or `"moment"` to save an untagged Scrapbook photo. Untagged saves do not need `eventId`, `sessionId`, or `testingEventId`, and the stored `contextType` is `null`. `event` and `tournament` require `eventId` (a tournament must be `event_type = tournament`). `class` requires `sessionId`. `belt_test` requires `testingEventId` or `eventId`. Caption is optional, at most 280 characters. `201` is the photo object below. New rows are `moderationStatus: "pending"`. Migration `crm/migrations/162_member_photos_untagged.sql` allows a null `context_type`. Apply that migration to CRM PROD before deploying the Worker that accepts untagged saves.

`GET /v1/me/photos` lists the caller’s household. `GET /v1/me/photos?memberId=` limits to one member. Hidden and deleted rows are omitted.

`DELETE /v1/me/photos/{id}` soft-deletes a household photo. `200` `{ "id", "deleted": true }`.

`GET /v1/me/photos/file?bucket=&path=&exp=&sig=` returns the image bytes. `Content-Type` is the stored image type. `Cache-Control` is `private, no-store`. The caller must still be allowed to see that member.

Photo object:

```json
{
  "id": "uuid",
  "memberId": "uuid",
  "familyId": "uuid",
  "locationId": "waunakee",
  "memberName": "Riley Sample",
  "contextType": "class",
  "eventId": null,
  "sessionId": "uuid",
  "testingEventId": null,
  "caption": "Class practice",
  "contentType": "image/jpeg",
  "byteSize": 12000,
  "width": 48,
  "height": 48,
  "exifStripped": true,
  "minor": true,
  "householdConsent": false,
  "moderationStatus": "pending",
  "featured": false,
  "audience": "household",
  "public": false,
  "url": "/v1/me/photos/file?…",
  "thumbUrl": "/v1/me/photos/file?…",
  "expiresAt": "2026-11-28T16:30:00.000Z",
  "expiresInSeconds": 900,
  "createdAt": "2026-11-28T16:15:00.000Z"
}
```

`thumbUrl` is null when the server could not use the same object as a thumbnail.

## Avatars

`PUT /v1/me/members/{memberId}/avatar` with `{ "uploadId" }` from an `avatar` grant. `200`:

```json
{
  "memberId": "uuid",
  "contentType": "image/jpeg",
  "byteSize": 8000,
  "width": 48,
  "height": 48,
  "exifStripped": true,
  "viewUrl": "/v1/me/photos/file?…",
  "thumbUrl": "/v1/me/photos/file?…",
  "expiresAt": "2026-11-28T16:30:00.000Z",
  "expiresInSeconds": 900,
  "minor": true,
  "audience": "household",
  "public": false
}
```

This also writes `members.photo_storage_path`, so the older staff photo link still points at the same private path.

`GET /v1/me/members/{memberId}/avatar` returns the same shape. `404 no_avatar` when there is no photo. Staff who can see the school may read it. Guardians and the member may read it. Another household gets `404`.

## Consent

`GET /v1/me/photo-consent?familyId=` and `PUT /v1/me/photo-consent`.

```json
{ "familyId": "uuid", "consent": true }
```

`200` `{ "familyId", "consent", "consentedAt" }`. Guardian, or admin. A child member token is `403`. One family on the token can omit `familyId`.

## Staff moderation

`GET /v1/photos?locationId=waunakee&status=pending`

`status` is `pending` (default), `approved`, `hidden`, `deleted`, `featured`, or `all`. Staff only see their schools. A school outside their scope returns an empty list.

`POST /v1/photos/{id}/moderation`

```json
{ "action": "approve" }
```

`action` is `approve`, `hide`, `delete`, `feature`, or `unfeature`. `feature` on a photo that is not approved is `409 not_approved`. `feature` without household consent is `409 consent_required`. The response is the photo object. Each action writes `audit_log` with `entity_type` `member_photo`.

## Digital scrapbook

`journey_milestones` rows are `start`, `rank_promotion`, `belt_test`, `tournament`, `event`, `certificate`, or `custom`.

`GET /v1/me/members/{memberId}/journey` refreshes generated rows, then returns the timeline. Generated rows come from:

| Type | Source |
|---|---|
| `start` | Earliest membership `started_on`, or the member `created_at` date |
| `rank_promotion` | `member_rank_events` |
| `belt_test` | `testing_registrations` with status `passed`, `not_passed`, or `no_show` |
| `tournament` | `event_registrations` on an event whose type is `tournament` |
| `belt_test` | A registered `belt_test` event, in addition to the testing result |
| `event` | Other registered event attendance (not cancelled, not waitlisted) |
| `certificate` | `certificate_jobs` |

Calling GET twice does not duplicate a generated row. The timeline is `audience: "household"` and `public: false` for minors and adults. Photos on a milestone follow the photo rules above.

```json
{
  "memberId": "uuid",
  "minor": true,
  "audience": "household",
  "public": false,
  "householdConsent": false,
  "avatar": {
    "viewUrl": "/v1/me/photos/file?…",
    "thumbUrl": "/v1/me/photos/file?…",
    "expiresAt": "2026-11-28T16:30:00.000Z",
    "expiresInSeconds": 900,
    "width": 48,
    "height": 48,
    "public": false,
    "audience": "household"
  },
  "milestones": [
    {
      "id": "uuid",
      "memberId": "uuid",
      "type": "belt_test",
      "date": "2025-06-16",
      "locationId": "waunakee",
      "title": "Belt test",
      "result": "Passed",
      "rankId": null,
      "rankName": null,
      "canonicalRankId": null,
      "stripeName": null,
      "notes": null,
      "source": "testing_registrations",
      "generated": true,
      "minor": true,
      "audience": "household",
      "public": false,
      "photos": []
    }
  ]
}
```

`avatar` is null until a profile photo exists.

`POST /v1/me/journey` creates a custom entry. Body:

```json
{
  "memberId": "uuid",
  "type": "custom",
  "date": "2026-08-01",
  "title": "First camp weekend",
  "locationId": "waunakee",
  "result": null,
  "notes": "Forms division",
  "rankId": null
}
```

`type` other than `custom` is `400 custom_only`. `201` is the milestone, including `id`.

`POST /v1/me/journey/{id}` is the same create with a client-chosen milestone id. If `memberId` is omitted, `{id}` is the member id and the server assigns the milestone id.

`PATCH /v1/me/journey/{id}` updates a custom entry (`title`, `date`, `locationId`, `result`, `notes`, `rankId`). A generated row accepts only `result` and `notes`. Changing its title or date is `400 generated_milestone`.

`DELETE /v1/me/journey/{id}` soft-deletes a custom entry. A generated row is `409 generated_milestone`.

`POST /v1/me/journey/{id}/photos` with `{ "photoId" }` attaches a photo of the same member. Hidden or deleted photos are `404`. A photo of someone else is `409 photo_member_mismatch`.

`DELETE /v1/me/journey/{id}/photos/{photoId}` detaches it. `200` `{ "id", "photoId", "detached": true }`.

Staff who can see the school may `GET` the journey. Writes stay with the household.

## Staff preview

`crm/preview/staff.html` → Members & Leads → Photos. The school selector filters the queue. Avatars (generated SVG placeholders, not real photos) show on the member list, the profile drawer, and quick check-in. The drawer includes a sample scrapbook. Approve, hide, delete, and feature run in the preview. Feature stays disabled until the photo is approved and the sample household consent flag is on.
