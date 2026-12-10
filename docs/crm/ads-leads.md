# Ads leads (Meta and Google)

LVLUP Martial Arts (Waunakee, Verona, East Madison, DeForest) and Go Ninja (Waunakee, Verona) can take ad leads into the CRM members pipeline. This is not deployed. Do not apply `crm/migrations/133_ads_leads.sql` to Supabase project `xxyndswrierztzdbjvrd`. Do not turn the flags on in production until Mike says so. Do not merge this pull request — Mike approves merges.

Schools stay `waunakee`, `eastmad`, `verona`, `deforest`, `goninjaW`, `goninjaV`. East Madison is `eastmad`.

The lead lands on the existing Leads column (`pipeline_status = new` from migration 059). A later trial uses the existing book-trial path. Enrollment uses the existing convert path. Source values are `meta_ad` and `google_ad`, which already match the `src_meta_ad` and `src_google_ad` automation workflows. Email still goes through the Resend adapter, and only when `AUTOMATION_DELIVERY_ENABLED` is also `1`.

## Flags

Every flag ships as `"0"` in `crm/worker/wrangler.jsonc` and in `wrangler.production.jsonc.example`.

| Flag | What it allows |
|---|---|
| `ADS_INTAKE_ENABLED` | Write the lead, the intake log, the private raw payload, and click attribution. |
| `META_GRAPH_FETCH_ENABLED` | Call the Graph API to read a leadgen id. Off, the webhook stores `awaiting_fetch` and makes no network call. |
| `ADS_SLACK_ENABLED` | Post a short Slack alert (school, source, campaign). No email address and no phone number. |
| `ADS_CONVERSIONS_ENABLED` | Queue Meta and Google conversion rows when a lead is created, a trial is booked, or a trial is enrolled. |
| `META_CAPI_ENABLED` | Send queued Meta Conversions API events. |
| `GOOGLE_ADS_UPLOAD_ENABLED` | Send queued Google Ads click and enhanced conversions. |
| `ADS_SETTINGS_WRITE_ENABLED` | Admin save of per-school pixel, page, customer, and conversion-action ids. |
| `ADS_AUTOMATION_ENROLL_ENABLED` | Enroll the existing `new_lead` workflow for `meta_ad` or `google_ad`. |
| `FB_LEADS_ENABLED` | Unchanged. The older staff `POST /v1/leads/facebook` path and the inline field-data webhook path. |

`MEMBERS_PIPELINE_WRITE_ENABLED` is still the gate for staff book-trial and convert. Ad intake does not turn that on.

## Secrets Mike provides

Set these with `wrangler secret put` on the sandbox worker. Do not put them in `wrangler.jsonc`, in this repo, or in the settings table.

| Secret | Use |
|---|---|
| `FB_APP_SECRET` | Meta `X-Hub-Signature-256` check. Without it, `GET/POST /v1/webhooks/facebook` is 404. |
| `FB_WEBHOOK_VERIFY_TOKEN` | Meta webhook GET handshake. |
| `META_PAGE_ACCESS_TOKEN` | Graph read of a leadgen id. One page token. |
| `META_PAGE_TOKENS` | Optional JSON object of page id to page token, when one token does not cover every page. |
| `META_CAPI_ACCESS_TOKEN` | Conversions API bearer token. |
| `GOOGLE_ADS_WEBHOOK_KEY` | The `google_key` on a Google Ads lead form webhook. Without it the route is 404. |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | Google Ads API developer token. |
| `GOOGLE_ADS_ACCESS_TOKEN` | Google Ads API bearer token for uploadClickConversions. |
| `ADS_INTAKE_TOKEN` | Header `x-ads-intake-token` for Zapier or a website form. |
| `SLACK_ADS_WEBHOOK_SECRET` | Slack incoming webhook URL. |
| `RESEND_API_KEY` | Already used by the email adapter. Ads do not add a second key. |

Optional non-secret: `GOOGLE_ADS_LOGIN_CUSTOMER_ID` when the upload goes through an MCC. Leave it unset until that account exists.

Per-school ids (pixel / dataset id, Meta page id, Google customer id, lead / trial / enroll conversion action ids, enrollment value in cents) are admin settings at `PUT /v1/ads/settings`. They are not secrets. The write stays off until `ADS_SETTINGS_WRITE_ENABLED=1`.

## Routes

| Method | Path | Auth |
|---|---|---|
| GET | `/v1/webhooks/facebook` | `hub.verify_token` must match `FB_WEBHOOK_VERIFY_TOKEN`. Echoes `hub.challenge`. |
| POST | `/v1/webhooks/facebook` | `X-Hub-Signature-256` over the raw body with `FB_APP_SECRET`. |
| POST | `/v1/webhooks/google-ads` | Body `google_key` must match `GOOGLE_ADS_WEBHOOK_KEY`. |
| POST | `/v1/integrations/ads/intake` | Header `x-ads-intake-token`, or a staff session. |
| GET | `/v1/ads/report` | Staff. Counts only: leads, trials booked, showed, enrolled, by source and campaign, per school. |
| GET / PUT | `/v1/ads/settings` | GET is staff. PUT is admin and gated. |
| POST | `/v1/ads/conversions/flush` | Admin. Sends due queue rows when the platform flag is `1`. Otherwise the row stays pending and nothing is called. |

## Parked production Worker

Production runs with `CRM_PARKED=1`. These three paths still answer while parked, and only these three:

- `GET` and `POST /v1/webhooks/facebook`
- `POST /v1/webhooks/google-ads`
- `POST /v1/integrations/ads/intake`

They keep their own gates. With no `FB_APP_SECRET`, the Facebook webhook is 404. With no `GOOGLE_ADS_WEBHOOK_KEY`, the Google webhook is 404. Intake without the header or a staff session is 401. With a valid token and `ADS_INTAKE_ENABLED` off, intake returns `{ disabled: true }` and writes nothing. A wrong key or signature is still 401. Staff ads routes (`/v1/ads/report`, settings, flush) and every other path stay on the parked allowlist.

Dedupe is email or phone (last 10 digits) inside one school. The same Meta leadgen id or Google lead id is stored once in `ad_intake_log`. The raw JSON is in `ad_lead_payloads`, which staff routes do not return. Click ids (`gclid`, `gbraid`, `wbraid`, `fbclid`, `fbc`, `fbp`) and `utm_*` are on `lead_ad_attribution` and copied onto `leads.utm`.

Website trial booking (`POST /v1/public/trials`) and website enroll (`POST /v1/public/enroll`) store those same fields from the JSON body (`utm`, top-level click ids, `_fbp`, `_fbc`). The public join page does too. No new outbound call is added on that path.

## Meta app and webhook

Use a **test** Meta app and a **test** Facebook page. Do not subscribe the live LVLUP page until the sandbox worker has been checked.

1. In the Meta app, add the Webhooks product and the `leadgen` field for the test page.
2. Callback URL: `https://<sandbox-worker>/v1/webhooks/facebook`.
3. Verify token: the same string as `FB_WEBHOOK_VERIFY_TOKEN`.
4. App secret: `FB_APP_SECRET`.
5. Page token: `META_PAGE_ACCESS_TOKEN` (or one entry in `META_PAGE_TOKENS` keyed by the test page id). The token needs `leads_retrieval` and `pages_manage_ads` / `pages_show_list` as Meta requires for lead access.
6. Put the test page id on the school row (`metaPageId`) if the form does not include a school. The LVLUP instant form asks which school; accepted labels include Waunakee, East Madison, Verona, DeForest, Go Ninja Waunakee, and Go Ninja Verona.
7. Leave `META_GRAPH_FETCH_ENABLED` at `0` until a signed test delivery is acknowledged. Then set it to `1` on the sandbox only. With the flag at `0` the worker still answers Meta and does not call Graph.
8. Conversions API: dataset / pixel id on the school row, token in `META_CAPI_ACCESS_TOKEN`, `ADS_CONVERSIONS_ENABLED=1` to queue, `META_CAPI_ENABLED=1` to send. Events are Lead (new ad lead), Schedule (trial booked), and Purchase plus Subscribe (enrolled, with the cents value on the school row). `event_id` is stable per lead and event so Meta dedupes. `action_source` is `system_generated` for an ad form and `website` for a site booking. Email and phone are SHA-256 hashes.

## Google Ads lead form webhook

1. In Google Ads, open the lead form asset and set the webhook URL to `https://<sandbox-worker>/v1/webhooks/google-ads` and the webhook key to `GOOGLE_ADS_WEBHOOK_KEY`.
2. Include a school question whose answer is one of the six school names above.
3. `ADS_INTAKE_ENABLED=1` on the sandbox writes the lead. The key is checked first. A wrong key is 401 and writes nothing.
4. Offline conversions: customer id and conversion action ids on the school row. `GOOGLE_ADS_DEVELOPER_TOKEN` and `GOOGLE_ADS_ACCESS_TOKEN` stay in secrets. `GOOGLE_ADS_UPLOAD_ENABLED=1` uploads `gclid` / `gbraid` / `wbraid` and a hashed email. A row with neither a click id nor an email hash is marked skipped and is not sent.
5. Flush with `POST /v1/ads/conversions/flush` as an admin. A failed send stays `retry` and is tried again on the next flush, up to 5 attempts.

## Repoint the Zapier Meta-to-GymDesk zap

Do not edit the live zap from this repo. When Mike is ready, change that zap's destination off GymDesk and onto the CRM:

- URL: `POST https://<sandbox-worker>/v1/integrations/ads/intake`
- Header: `x-ads-intake-token: <ADS_INTAKE_TOKEN>`
- JSON body: `school`, `guardianName` (or `name`), `email`, `phone`, `childName`, `externalId` (the Meta lead id), `campaign`, `campaignId`, `adsetId`, `adId`, `formId`, plus any `utm_*`, `gclid`, `fbclid`, `fbc`, `fbp`.

Leave the zap off, or pointed at a test form, until `ADS_INTAKE_ENABLED=1` on the sandbox. The route returns `{ persisted: false, disabled: true }` while the flag is `0`, including for a valid token. Staff can also post the same JSON with a staff session and no zap.

## Test plan (Meta Lead Ads Testing Tool, test page only)

1. Confirm every flag above is still `"0"` on the worker you are about to hit. Do not use the production worker or the production Supabase project.
2. Create or reuse a Meta **test** page. Do not use the live LVLUP or Go Ninja page.
3. In the app's Lead Ads Testing Tool, send a test lead to that page. Include school = Waunakee and an `@example.test` email.
4. With `META_GRAPH_FETCH_ENABLED=0`, the webhook returns 200, `ad_intake_log.status` is `awaiting_fetch`, and no Graph request appears in the worker logs.
5. Set `ADS_INTAKE_ENABLED=1` and `META_GRAPH_FETCH_ENABLED=1` on the sandbox. Send the test lead again (new leadgen id). The Leads column shows the person with a Meta badge. A second delivery of the same leadgen id does not create a second lead. The same email at the same school updates the existing lead.
6. Book a trial on that lead (staff pipeline, `MEMBERS_PIPELINE_WRITE_ENABLED=1` on the sandbox only). With `ADS_CONVERSIONS_ENABLED=1`, a Schedule row is queued. With `META_CAPI_ENABLED` still `0`, flush reports the row held and does not call Meta.
7. Google: post a fixture body with `google_key` to `/v1/webhooks/google-ads`. A wrong key is 401. The right key with the intake flag off writes nothing.
8. Open the Ads report in the staff app. It lists leads, trials booked, showed (`trial_attended` or enrolled), and enrolled, by source and campaign, for each school in scope.

Sample UI figures are not live counts. Live counts come from `GET /v1/ads/report`.
