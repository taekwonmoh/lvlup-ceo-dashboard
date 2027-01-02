# Members-area API contract

For the next pull request in `taekwonmoh/lvlupma-website`. This repo does not change that site.

Base URL in development: `http://127.0.0.1:8787` from `npm start` inside `crm/`. Production is a separate Worker, `lvlup-crm-api-prod`, with its own Hyperdrive config. It is not deployed by this repository, and the sandbox Worker `lvlup-crm-api` is not repointed at the production database. Every route takes `Authorization: Bearer` with the same role token the dashboard will use. Until Firebase verification is wired, local tokens are HMAC tokens from `crm/src/auth.ts` (`admin`, `staff`, `guardian`, `member`).

Guardian tokens see only their `familyIds`. A member token sees only their own member id and cannot read promo administration, tasks, or the staff schedule. A staff or admin login that is also a parent keeps Staff CRM access and still receives those `familyIds`. `GET /v1/members` from the Members Portal returns only that household. Staff CRM sends `scope=staff` (All Schools omits `locationId`; a single school adds `locationId`) and still receives the staff roster. A family with children at two schools is one family and two memberships. The members UI should switch the selected member in memory and call the member endpoints again. It should not sign the parent out. LVLUP schools (`waunakee`, `verona`, `eastmad`, `deforest`) never return Go Ninja level names such as Recruit.

## Calls the members pages make

| Screen today | Call | What to show |
|---|---|---|
| Sign-in home, child switcher | `GET /v1/me` then `GET /v1/families/{familyId}` | Guardian email, each child, each child’s `locationId`. Switching children does not change the token. |
| Belt / rank | `GET /v1/members` and `GET /v1/members/{memberId}` | Name, school, plan, plus `beltRank` / `rankName` (Taekwondo belt), and `legacyLevel` / `collarLevel` when the student is Legacy. Missing rank data is `null`, never a default White belt. `GET /v1/members/{memberId}/rank` uses the same fallback when `member_belt_status` is empty. |
| Book a class | `GET /v1/sessions?locationId&from&to` | Sessions generated from class templates inside open hours. Until a school cuts over, keep the GymDesk link. |
| Class calendar | `GET /v1/family/schedule?from&to` | `sessions` are the classes a family can book, each with `instructor` and `locationId`. A student sees every class at their own school. When staff have granted another school, the sessions that grant covers are listed too, and `eligibleMemberIds` names that student. `canceled` lists the classes the school called off, with `title`, `startsAt`, and `reason`. On `GET /v1/family/reservations`, a seat freed that way has `classCanceled: true` and `cancelReason`. At a school that limits classes by membership, `classWeeks` and each session’s `access` say how many are left and why a class is closed: [CLASS-LIMITS.md](CLASS-LIMITS.md). Home-school booking is unchanged. A grant can name class templates and a weekly cap (Monday–Sunday, America/Chicago) that counts only bookings under that grant. |
| Class roster | `GET /v1/family/schedule/{sessionId}/roster` | Who is booked, checked in, or waitlisted for a class at the signed-in family's home school. Family sessions see `First L.` names plus `isOwnFamily`. No emails, phones, ATA numbers, or other families' member ids. A family with no linked member at that school gets 403. |
| Event roster | `GET /v1/family/events/{eventId}/roster` | Who is registered or waitlisted for an event the family can already open on the Events tab. Family sessions see `First L.` names (or `Guest` for a website-signup placeholder), `own_family`, `status`, and `rank_label` when the member has one. Cancelled rows stay off. No ids, emails, phones, ATA numbers, or GymDesk ids. Staff and admin see full names, `kind`, and `home_location_id`. A family that cannot see the event gets 403 or 404. |
| Book an event | `GET /v1/events?locationId` then `POST /v1/quotes` | Published events only. A LVLUP `locationId` also returns Go Ninja Waunakee and Go Ninja Verona Summer Camps and Parents' Night Out when `showInLvlupMemberPortal` is true. Staff can pass `filter=portal` (or `filter=cross-brand`) for that set, or `filter=school`. The booking body is `eventId`, `title`, `locationId`, `brand`, `eventType`, `startsAt`, `listPriceCents`, `dueCents`, `discountCents`, `spotsLeft`. Member and non-member prices differ. A full or unpublished event has `available: false`. Belt tests stay at `$0`. |
| Events tab | `GET /v1/family/events` optional `?memberId=` | Upcoming published events for that member’s home school, plus `allSchools` events of the same brand. Hidden-from-students, unpublished, past, birthday-party, and private-lesson rows stay off the list. Each row keeps `id`, `slug`, `title`, `name`, `brand`, `locationId`, `allSchools`, `eventType`, `date`, `endDate`, `time`, `endTime`, `blurb`, prices, and capacity, and also returns `photoUrl`, `description`, `endsOn`, and `publicUrl` (`https://lvlupma.com/events/{slug}` or the Go Ninja host). The `events` table has no separate registration-link column. Open `GET /v1/family/events/{eventId}/roster` for the privacy-safe attendee list. |
| Price on a clinic, tournament prep, or event | `POST /v1/quotes` | Body below. Show `dueCents` next to `listPriceCents` before the parent confirms. |
| Confirm a booking with a code | `POST /v1/sessions/{sessionId}/bookings` with the code, then `POST /v1/promo-redemptions` | Redemption is stored against the booking. `chargeId` stays null until a real charge exists. This backbone does not charge. A past-due family or a family with no usable card at that school returns 409 `past_due` or `no_payment_method`. See [REGISTRATION-ELIGIBILITY.md](REGISTRATION-ELIGIBILITY.md). |
| Hold or cancel | `POST /v1/public/hold-cancel` when `HOLD_CANCEL_CRM_ENABLED` is on. Until then the page keeps `POST /api/hold-cancel` and Firebase. | The CRM is the system of record. Match is school + email + student name. A matched flex or monthly cancel is scheduled through the paid-through day and the next bill is cleared. Other cancels and every hold stay in staff review. Holds are approved or declined on `POST /v1/hold-cancel-requests/{id}/decision`. Staff undo a form cancel on `POST /v1/hold-cancel-requests/{id}/withdraw` while the paid period is open. The hold fee and any refund stay off. |
| Payment methods | `GET /v1/me/payment-methods`, `GET /v1/me/payment-methods/accept-config?school=`, `POST /v1/me/payment-methods`, `POST /v1/me/payment-methods/{id}/default`, `PATCH /v1/me/payment-methods/{id}`, `POST /v1/me/payment-methods/{id}/remove` | Guardians only. A new card is an Accept.js opaque token plus `schoolId` and the typed `expMonth` and `expYear`, vaulted in that school's merchant account. Brand, last four and expiry date come back, never a card number. Removing keeps the row and stops every charge path from using it. The last method on autopay cannot be removed (409 `autopay_needs_method`). `needsDate` in the answer to a new card is the id of a card already on file that still has an old date: open Edit on it and show `message`. Nothing here charges. |
| View as family | `POST /v1/desk/view-as` `{memberId}` (staff), `POST /v1/view-as/end` | Returns a members-site link that works for 15 minutes. The token reads as that parent and is refused every write. |
| Payment history | `GET /v1/invoices?membershipId` | Guardians see their own invoices. Shadow drafts are staff-only. |
| Refer a Friend | `POST /v1/me/referral`, then `GET /v1/me/referral` and `GET /v1/me/referral/rewards` | The family’s code, `https://lvlupma.com/book?ref=CODE`, each friend’s status, and bonus months (`earned`, `pending`, `applied`). A family with no referrals gets an empty list. No other family’s ids. `sent` and `charged` are false. |
| Profile photo and gallery | `POST /v1/me/photos/upload-url`, then `PUT` the signed path, `POST /v1/me/photos`, `PUT /v1/me/members/{memberId}/avatar` | See [MEMBER-PHOTOS.md](MEMBER-PHOTOS.md). Signed URLs expire in 15 minutes. Minors stay private. |
| Scrapbook | `GET /v1/me/members/{memberId}/journey` | Rank, belt test, tournament, event, and certificate rows, plus custom entries. Attach photos with `POST /v1/me/journey/{id}/photos`. |

`POST /v1/quotes` body:

```json
{
  "listPriceCents": 5000,
  "on": "2026-11-21",
  "locationId": "waunakee",
  "brand": "lvlup",
  "eventType": "clinic",
  "buyer": "member",
  "familyId": "…",
  "memberId": "…",
  "codes": ["CLINIC10"]
}
```

`buyer` is `member` (active membership), `new_customer` (no membership yet), or `lead`. A members-only code returns 422 for a lead. A new-customer code returns 422 for a member. Two codes return 422 when either one has `stacks: false`. A code scoped to a school, a brand, an event type, an event, or a session returns 422 on anything else. The response is `{ listPriceCents, discountCents, dueCents, applied: [{ code, discountCents, priceAfterCents }] }`.

Show the discounted price on the booking step before confirm. If the quote fails, leave the list price and the error string. Do not invent a discount in the page.

## What the members site should not call yet

- `/v1/tasks` and `/v1/staff-schedule` are staff-only. The public site does not read the task sheet or the staff scheduler.
- `/v1/charges/preview` is finance staff. It returns the Authorize.net body and `submitted: false`.
- `/v1/imports/gymdesk` is the fixture importer for staff.

## What lvlupma.com/hold-cancel must send

The companion website PR should keep posting the form to its own `/api/hold-cancel` until that function is switched. When it switches, the Pages Function (not the browser) posts to the CRM Worker:

`POST /v1/public/hold-cancel`

No staff token. `HOLD_CANCEL_CRM_ENABLED` must be `1` on that Worker. The CRM rate-limits by IP and by email.

```json
{
  "name": "Alex Sample",
  "email": "parent@example.com",
  "location": "Waunakee",
  "rank": "Beginner",
  "actions": ["Cancellation"],
  "actionOther": "",
  "reasonHold": "",
  "reasonHoldDetail": "",
  "holdStart": "",
  "reasonCancel": "Moving away",
  "reasonCancelDetail": "",
  "acknowledged": true,
  "agreementVersion": "2026-11-07-notice-clock",
  "feedback": ""
}
```

| Field | Required | Notes |
|---|---|---|
| `name` | yes | Student name. Used with school and email to match. |
| `email` | yes | Family email. |
| `location` | yes | `Waunakee`, `Verona`, `East Madison`, or `DeForest`. CRM ids `waunakee`, `verona`, `eastmad`, `deforest` are also accepted. |
| `actions` | yes | One or more of `1 Cycle Hold`, `1 Month Hold`, `Cancellation`. |
| `reasonHold` | for a hold | Hold reason. |
| `holdStart` | for a hold | `YYYY-MM-DD`, today or later. |
| `reasonCancel` | for a cancel | Cancel reason. |
| `acknowledged` | yes | Must be true. |
| `agreementVersion` | no | Stored on the request. |
| `feedback`, `rank`, `reasonHoldDetail`, `reasonCancelDetail`, `actionOther` | no | Stored or folded into the reason. |

Do not send a phone number, a card number, or a membership id from the public form. The CRM looks the student up. The answer is `{ ok, persisted, duplicate, processed, lastDay }` where `processed` is `cancelled` or `review`. It does not return another family's ids.

A CRM-shaped body still works: `kind` (`hold` or `cancel`), `locationId`, `reason`, and for a hold `holdStart` plus optional `holdEnd`.

## Auth the website already has

Parents sign in with a Firebase email link (`members-auth.js`). The later website PR should send that ID token. This backbone’s local server still expects its own HMAC token so the tests do not need Firebase. The claim shape to map is: email, role `guardian` or `member`, `familyIds`, optional `memberId`.
