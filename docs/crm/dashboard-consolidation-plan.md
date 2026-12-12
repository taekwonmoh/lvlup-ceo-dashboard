# One staff app: HQ dashboard into the CRM

**Planning only.** Written 12 December 2026 from the code on `cursor/staff-crm-usability-6fed` (pull request #339, not merged). No production Firebase, Firestore, Storage, GymDesk, or Supabase data was read or written. This document changes no code, config, flag, migration, or deploy.

Mike’s direction: the CRM replaces the staff dashboard and becomes the all-in-one place staff work.

Two apps exist today.

| App | Where | Backend |
|---|---|---|
| HQ dashboard | [staff.lvlupma.com](https://staff.lvlupma.com) (`index.html`, GitHub Pages, `CNAME`) | Firebase project `lvlup-members-app`. Realtime Database under `ceo/` plus root `staff`, `finance`, `students`, and `feedback*`. Events still use a second project, `va-dashboard-bf7ca`. Google sign-in. |
| CRM staff desk | `crm/preview/staff.html`, API in `crm/worker` | Supabase for school data. The Worker already verifies Firebase ID tokens from `lvlup-members-app` and reads a `crm` custom claim. See [crm/docs/auth.md](../../crm/docs/auth.md). |

GymDesk cutover is **31 December 2026** in this plan. [ROADMAP.md](ROADMAP.md) still says GymDesk is unused after 18 January 2027. Those two dates need one answer from Mike (decision 1 below).

The CRM already covers the GymDesk job: roster, billing, check-in, classes, the pro shop, waivers, messages, and leads. The HQ dashboard is a different job: the Monday meeting, task sheets, the staff clock, and the pages parents still see. Folding that in is a second project that can start now and does not have to finish on the billing day.

## Gap summary

55 HQ surfaces were inventoried from `index.html` and the listeners in `attachDataListeners`. Each is mapped below.

| CRM status | Count | Meaning |
|---|---|---|
| Already exists | 2 | A staff person can do this job in the CRM. |
| Partially exists | 23 | A related screen or table exists. The HQ behavior is not covered. |
| Missing | 22 | No staff screen for this job. |
| Retire | 8 | Drop once GymDesk is gone, or the nav already dropped it. |

The largest holes:

1. **A sign-in that grants access by itself.** The Worker can verify a Google token. Nothing on the desk shows “Sign in with Google,” and nothing sets the `crm` claim except a manual Admin SDK script.
2. **One staff list.** Team Access writes Realtime Database `staff/{email}`. CRM Admin → Staff access reads Supabase `staff_users` and its buttons are disabled (`ADMIN_SETTINGS_WRITE_ENABLED` stays `0`). The two lists do not update each other, and neither writes the claim.
3. **The Monday-meeting tools:** the weekly agenda, the instructor scorecard as a ritual, the annual tracker, and the monthly revenue plan.
4. **The live task sheets and the unsigned clock kiosk.** The CRM can import a snapshot. It does not run the checklists or the shared `#clock` iPad.
5. **What parents still read from the old databases:** events (second Firebase project), progress reports, and hold or upgrade requests that the website posts into `ceo/`.

## How to read the map

Roles are the dashboard tiers on `staff/{emailKey}` (`emailKey` is the lowercase email with `.` replaced by `,`):

| Tier | Who | What they open |
|---|---|---|
| `admin` | Owners | Everything, plus Team Access. Finance is on because `role` is `admin`. |
| `lead` | School leads | Home with the weekly agenda, ops, members, growth, training. Shift edits follow `schools` or `ceo/timeclock/schedulers`. Timesheets and payroll stay hidden. |
| `ops` | Ops | Same as a lead for ops and members. Growth only when `access.growth` or `access.finance` is true. Timesheets and payroll are on. |
| `frontdesk` | Front desk | Home without the agenda, own checklist when `empId` is set, schedule is read-only, no photos, no holds, no applications, no growth. |

`role` on that record stays `admin` or `staff`. That is what the members-site rules check. `dashRole` is only the dashboard tier. The CRM claim uses a different vocabulary: `platformRole` of `owner`, `school_lead`, `front_desk`, `coach`, or `ops` (`crm/src/firebase-identity.ts`).

Code for the gate is `dashCan` and `dashSectionAllowed` in `index.html`. Data paths below are Realtime Database unless noted. `fbRef` prefixes `ceo/`.

---

## 1. Inventory and where it lands in the CRM

### Shell and access

| HQ surface | Code | Data | Who | CRM |
|---|---|---|---|---|
| Google sign-in | `dashSignIn`, `auth.onAuthStateChanged` | Firebase Auth, then `staff/{emailKey}` | Every manager page | **Partial.** `verifyFirebaseIdToken` and `firebaseActor` in the Worker. `crm/preview/staff.html` has no Google button. Production with `CRM_ALLOW_LOCAL_TOKENS=0` only accepts a Firebase token that already carries `crm`. |
| Team Access | `renderTeamAccessModal`, header “Access” | Root `staff/` | Admin | **Partial.** Admin → Settings → Staff access (`adminStaffTab` in `crm/ui/staff.js`, `GET /v1/admin/staff` in `crm/src/admin-settings.ts`). Add, edit, and deactivate are disabled. Writes, when the flag is on, update Supabase only. They do not update `staff/{email}` and do not set the claim. |
| Dashboard tier | `resolveDashRole`, `DASH_KNOWN_SEATS` | `dashRole`, with a fallback for a few known emails and for `role === admin` | All staff | **Partial.** `staff_users.dash_role` is the same four values. The token the Worker trusts is `platformRole`, not `dashRole`. A save in one place does not refresh the other. |
| Finance flag | `staffCanFinance` | `role === admin` or `access.finance === true` | Admin, and staff Mike marks | **Exists** as a flag: `crm.finance` on the token and `staff_users.can_finance`. It unlocks CRM finance routes. The GymDesk page it unlocks on the dashboard retires. |
| School list | `dashSchoolsFrom`, `teamToggleSchool` | `schools.{locId}: true` | Leads, and anyone scoped | **Exists.** `staff_location_grants` and `crm.schools`. Canonical ids only: `waunakee`, `eastmad`, `verona`, `deforest`, `goninjaW`, `goninjaV`. |
| Ops growth flag | `dashCan('growth')` | `access.growth` or `access.finance` | Ops | **Missing.** An ops login with neither flag is front-desk-like on Growth. The CRM has no matching claim, so an ops token would see owner charts. |
| Checklist seat | `empId`, `dashTasksLocked` | `empId` on the staff row | Front desk with a seat | **Missing** on the claim and on the staff card. The CRM task import knows `seat_id` and `clock_staff_id` as separate ideas (`docs/crm/STAFF-OPS.md`). |
| Shared-device PIN | `gateLock`, `renderAccessGate` | Local gate, not Firebase Auth | Anyone who locks the laptop | **Missing.** The clock PIN is a different lock (`ceo/timeclock/pins`) and stays with the kiosk. |

### Home

| HQ surface | Code | Data | Who | CRM |
|---|---|---|---|---|
| Teaching home | `renderHomePage`, `MAT_CHATS`, `MAT_STORIES`, `renderClassPlaybook` | `ceo/cycles`, `ceo/matStory`, `ceo/classPlaybook`, plus scripts baked into `index.html` | Everyone | **Missing.** The CRM curriculum catalog is videos (`crm/src/curriculum-catalog.ts`). It is not the cycle hero, mat chat, 60-second story, or class playbook. |
| Pulse chips | `renderPulseBar` | Roster stoplight, events this week, today’s task counts | Everyone, front desk sees only their seat | **Partial.** Today leads with revenue, students, and attrition (`crm/ui/staff.js`). It does not count checklist completion or “students at risk” from the feedback roster. |
| Weekly agenda (L10) | `renderL10Page` | `ceo/l10/{week}`: intro, headlines, IDS topics, to-dos | Admin, lead, ops. Hidden from front desk | **Missing.** |
| Team wall | `renderWallPage` | `ceo/wall` | Code only. No nav button calls it | **Missing.** Treat as unused unless Mike says the feed still matters. |

### Ops

| HQ surface | Code | Data | Who | CRM |
|---|---|---|---|---|
| Task sheets | `renderTasksPage`, `EMP_DAILY`, `dailyTasksForDate` | Lists are code. Completions are `ceo/tasks/emp/{seat}/…`. Photos in Storage `taskPhotos/`. Hashes in `ceo/tasks/photoHashes`. Clock gate in `ceo/tasks/clockGate` | Everyone. Front desk is locked to `empId` | **Partial.** My Shift uses a shorter pool (`crm/ui/task-pool-data.js`). `crm/src/tasks.ts` `completionsFromFirebase` and `POST /v1/tasks/import` load a fixture. Nothing writes the live sheet, the proof rules, the burst review, or the next-morning backfill. |
| Task history | `renderHistorySection` | Same task nodes, loaded per day | Leads and ops. Front desk has no History tab | **Missing.** |
| Bonus weeks | Bonus tracker inside `renderTasksPage` | `ceo/tasks/emp/{seat}/weekly_signoff` | Instructors with a bonus | **Missing.** |
| Events calendar | `renderEventsPage`, `addEvent` | REST on `https://va-dashboard-bf7ca-default-rtdb.firebaseio.com/ceo/events`. Photos in Storage `events/` | Everyone | **Partial.** CRM events, belt-test events, camps, and parties live in Supabase and in `crm/ui/staff.js` Events. Public pages exist behind flags ([EVENT-LINKS.md](EVENT-LINKS.md)). The members site still reads the old database. A new CRM event does not show on lvlupma.com until that read moves. |
| Testing prep | `renderTestingPrepPage`, `TESTING_STEPS` | `ceo/testingPrep` | Everyone | **Partial.** People → Testing events runs a test day (`crm` belt-testing). The belt-inventory and roster-printing checklist does not. |
| Staff master schedule | `renderTcSchedule` and the shift modals | `ceo/timeclock/schedule`, `schedulePublished`, `timeoff`, `staff` | Leads edit their schools. Ops edit all. Front desk reads | **Partial.** CRM Schedule is the **class** calendar (`crm/src/schedule-booking.ts`). `crm/src/schedule.ts` can import a staff-shift snapshot and flag time off. The manager grid, publish, and “add a shift anyway” are not the live desk. |
| Clock kiosk | `#clock`, `renderClockKiosk` | `ceo/timeclock/entries`, `pins`, `config` (geofence). Unsigned on purpose | Part-timers on a shared iPad | **Missing** as a replacement. My Shift can punch in a signed-in preview. The kiosk must keep writing Firebase until a new unsigned page exists. |
| Timesheets and payroll | `renderTcTimesheet`, `renderTcPayroll` | Punches on `ceo/timeclock/entries` | Ops and admin | **Partial.** `crm/migrations/086_payroll.sql` and a payroll preview on Billing. Pay in the dashboard is punched minutes. The CRM preview can export a dry-run CSV. It is not the paycheck run. |
| Time off and PTO bank | `renderTcTimeoff`, `renderTcPto` | `ceo/timeclock/timeoff`, `ceo/timeclock/pto` | Requests: staff. Approve: lead and ops | **Partial.** The import shape is documented in [STAFF-OPS.md](STAFF-OPS.md). The approval card, the hatched schedule block, and the annual day bank are not in the desk. |
| Shift trades | `renderTcTrades` | `ceo/timeclock/trades` | People who can edit shifts | **Missing.** |
| Holiday overrides and who may edit | `renderTcHolidayAdmin`, `renderTcSchedulers`, `renderTcSetup` | `ceo/timeclock/holidays`, `schedulers/{emailKey}`, staff roster fields `schedAll` / `schedLocs` | Admin | **Missing.** |
| Slack when a week is published | `tcPublish` posts to the webhooks server | Staff `slackId` / `slackReminders` on `ceo/timeclock/staff`. The server is not in this repo | Admin publishing a week | **Missing.** The kiosk banner is the part that already works without Slack. |
| Supply reorder list | `renderInventoryPage` | `ceo/inventory` | Everyone. Also written by program applications on the website | **Missing.** Pro Shop stock (`crm/src/pos-stock.ts`) is retail on the shelf, not the “we need to order this” list. |
| Facility photos | `renderPhotosGallery` | `ceo/taskPhotoFeed` and Storage | Admin, lead, ops. Hidden from front desk | **Partial.** CRM has member photos ([MEMBER-PHOTOS.md](MEMBER-PHOTOS.md)) and a content queue. It does not browse task-proof photos by brand. |

### Members

| HQ surface | Code | Data | Who | CRM |
|---|---|---|---|---|
| Students, stoplight, cycle notes | `renderFeedbackPage` | Root `feedbackRoster`, `feedbackRosterMeta`, `feedbackTracking/all`. A GymDesk members CSV can refresh the roster | Everyone | **Partial.** The CRM member record, notes, and retention views are the long-term home. They do not run the monthly stoplight or the “save to portal” report. |
| Progress reports | `callReportProxy`, `showReportModal` | `config/reportProxyUrl` and `config/webhookSecret`, then `POST {proxy}/generate-report` on a server outside this repo. Saving writes root `students` and `feedback` | Instructors | **Missing.** |
| Absence watchlist | `renderWatchListPage` | `ceo/watchlist` (7-day and 14-day, contacted, resolved) | Everyone | **Partial.** People → Retention and roster alerts (`crm/src/retention-report.ts`, `crm/src/roster-alerts.ts`) can see who stopped attending once check-ins are real. The contacted / resolved board is not that report. |
| Holds and cancellations | `renderHoldsPage` | `ceo/cancellationRequests`, posted by lvlupma.com `/api/hold-cancel` | Lead, ops, admin. Hidden from front desk | **Partial.** CRM holds, scheduled cancels, and People → Cancels can change a membership. The public form still lands in Firebase, and the dashboard still says no balance is loaded from GymDesk. |
| Program applications | `renderApplicationsPage` | `ceo/applications`, posted by the website | Lead, ops, admin | **Partial.** The CRM pipeline can book a trial and convert a lead. The application checklist (uniforms, weapons, “charge in GymDesk”) and the copy-for-the-association-portal step are not there. After cutover those GymDesk steps retire; the checklist itself does not. |
| First 5 shirts | `renderFirstFivePage` | `ceo/firstFive`, completed from the members site | Everyone | **Missing.** |
| Review follow-up | `renderReviewsPage` | `ceo/reviews` (reply, thank-you, low-score recovery) | Everyone | **Partial.** CRM review requests and People → Reviews (`crm/src/review-requests.ts`, migration `078`) ask a family for a public review. They do not log a review that already happened or track the thank-you. |
| Incidents | `renderIncidentsPage` | `ceo/incidents`. The kiosk can file one too | Everyone, including the kiosk | **Partial.** A member drawer can file an incident (`POST /v1/incidents`, migration `088`). There is no school-wide queue and the unsigned kiosk cannot call it. |

### Growth

| HQ surface | Code | Data | Who | CRM |
|---|---|---|---|---|
| Instructor scorecard | `renderScorecardPage`, `renderMonthlyScorecard`, `renderWeeklyScorecard` | `ceo/scMonthly`, `ceo/scWeekly`, `ceo/scGoals`, `ceo/membership`, `ceo/cancellations` | Admin and lead. Ops only with growth or finance | **Partial.** Today’s vital stats and People → Metrics (`crm/ui/growth.js`) can show revenue, headcount, attrition, and ARM from CRM billing. They are not the per-school board instructors fill before the Monday meeting, and Go Ninja’s fill-rate columns are not that board. |
| Nightly count wizard | `renderScWizard`, `renderInstructorDaily` | `ceo/scorecardDaily/{loc}/{YYYY-MM}/{day}` | Instructors | **Missing.** Several of those counts become check-ins and invoices after cutover. The wizard can go away only after Mike trusts the derived numbers (decision 6). |
| GymDesk member CSV into the scorecard | `kpiImportGymdesk` | Writes `ceo/membership/{loc}/2026/{month}` `total` and `newMem`, and links out to lvlupma.com roster import | Whoever updates counts | **Retire** when the CRM roster is the count. |
| Annual tracker | `renderGoalsPage`, `goalTrackerModel` | `ceo/goals/2026` including `vacationOverride`, plus earned revenue from `finance/gymdesk`, then `finance/plannerBaseline`, then `ceo/financials` / `ceo/scorecardDaily` | Growth roles | **Partial.** CRM financial reports exist (`crm/src/reports.ts`, `assertFinance`). The vacation target, the month override, and “this month versus the goal so far” are not a page. |
| Monthly plan | `renderMonthlyGoalsPage` | `ceo/monthlyGoals/{loc}/{YYYY-MM}`. Billing baseline from `finance/plannerBaseline` or, for finance users, `finance/gymdesk` | Growth roles | **Missing.** The CRM knows collected tuition. It does not have the worksheet: gap beyond billing, planned events, intros, close rate, attrition goal. |
| Year financials grid | `renderFinancialsPage` | `ceo/financials/{loc}/2026`, `ceo/kpis/2026` | Growth roles | **Partial.** Same reports as above, plus QuickBooks export that stays dry-run ([QUICKBOOKS.md](QUICKBOOKS.md)). The 2026 goal / this year / last year grid is hand-entered and not ported. |
| GymDesk revenue page | `renderGymdeskFinancePage` | Root `finance/gymdesk`, pushed by `scripts/push_gymdesk_data.mjs` | `canFinance` only | **Retire** as a GymDesk picture. Replace with CRM invoices. `GET /v1/finance/snapshot` is the sketched substitute ([WEBSITE-HANDOFF.md](WEBSITE-HANDOFF.md)); the flag stays off. DeForest in that snapshot is gross before the building split, and MyStudio is absent. The CRM page has to label that the same way until the split is a real line. |
| Marketing hub | `renderMarketingPage`, `renderBufferHub` | `ceo/contentSubmissions`, Storage `taskPhotos/content/` and `contentSubmissions/`. Buffer is an external link | Growth roles. Brand filter follows the viewer’s seat | **Partial.** CRM social queue (People → social in `crm/ui/staff.js`) can hold a caption for approval. Buffer stays the publisher until someone moves posting. |
| Ad creative lab | `renderAdCreative` | `ceo/adCreative` | Growth roles | **Missing.** CRM ads leads (`docs/crm/ads-leads.md`) are inbound leads, not the creative test board. |
| Rocks | `renderRocksPage`, `seedIfEmpty` | `ceo/rocks` | Nav already sends Rocks to the scorecard | **Retire** unless someone still opens the data. |
| Scale and leadership PIN tools | `renderAcqPage`, `renderLeadershipPage` | `ceo/leadership/*` including a Homebase paste | Nav already redirects both away | **Retire.** Homebase paste goes with them unless payroll still starts in Homebase (decision 7). |

### Training

| HQ surface | Code | Data | Who | CRM |
|---|---|---|---|---|
| Team handbook | `renderHandbookCard` | Static `assets/team-handbook.pdf` | Everyone | **Missing** as a link in the desk. The PDF can be linked without a rewrite. |
| Forms and pages | `renderLinksCard`, `STAFF_LINKS` | Static list of lvlupma.com URLs | Everyone | **Partial.** [WEBSITE-HANDOFF.md](WEBSITE-HANDOFF.md) is the engineer list. The desk has no “copy this link for a family” card. |
| Playbooks | `renderPlaybooksTab` | Large constants in `index.html`. Role filter defaults to Lead Instructor or Front Desk | Everyone | **Missing.** |
| GymDesk course | `renderDevelopmentPage` when `devTab === gymdesk` | `ceo/development/gymdesk` quizzes | Everyone | **Retire** after cutover. The instructor-course tab beside it can move with the playbooks if Mike still uses it. |

### Automations and other systems

| HQ surface | Code | Data | Who | CRM |
|---|---|---|---|---|
| Slack shift reminders | Setup copy in `renderTcSetup` | `slackReminders` on the clock roster. Job is not in this repo | Admin toggles it | **Missing.** Leave the toggles stored until a CRM notice exists, or turn them off with the old publisher. |
| Nightly GymDesk finance push | `scripts/push_gymdesk_data.mjs` | Writes `finance/gymdesk` and `finance/plannerBaseline`. Aggregates only | A bot, about 7 AM and 10 PM Chicago | **Retire** after the CRM snapshot matches a closed month. Do not delete the historical nodes on day one. |
| Roster import code | Linked from the scorecard; enforced on the website | Root `config/rosterCode` | Front desk, until the CRM is the roster | **Retire** with the GymDesk CSV path. |
| CRM preview tab | Header “CRM preview”, `crmRenderPage` | Sample data inside the dashboard | Staff, when the preview flag is on | **Retire** when the CRM is the front door. The sample embed must not become the live desk. |
| Members-site event read | Not in this repo. The writer is `evtRestSet` | `va-dashboard-bf7ca` `/ceo/events` | Parents | **Partial.** See the data section. This is the sharpest live-data risk in the consolidation. |
| Feedback published to the members app | `feedbackPublishMonthly` (students keyed by an email shape, third key style on `students/`) | Root `students`, `feedback` | Instructors publishing a report | **Missing.** [CURRENT-STATE.md](CURRENT-STATE.md) already warns that these keys differ from imported roster keys. |

The CRM also has work the dashboard never had: card-on-file billing, the pro shop register, waivers, two-way messages, journey automations, parties, referrals, QuickBooks export, and the Milo concierge. Those stay. They are not gaps in this map. Their send and charge flags stay off until the cutover runbooks say otherwise.

---

## 2. One sign-in and one staff list

### What happens when someone clicks Sign in with Google

The desk gets a **Sign in with Google** button that uses Firebase Auth on project `lvlup-members-app`, the same project as the dashboard (`GoogleAuthProvider`, account picker, verified email required). The browser sends that ID token as `Authorization: Bearer` to the Worker. The Worker already checks the Google signature, audience, issuer, expiry, and `email_verified`, then reads the `crm` claim. A verified Google user with no claim is signed in and is not staff.

The Worker must stay unable to mint claims. It has no Firebase Admin credential, and this plan does not give it one.

### Who sets the claim

A **Firebase Auth blocking function** (`beforeSignIn`) in project `lvlup-members-app` is the setter. It runs inside Google’s sign-in, not in the browser and not in the Worker. For the email on the token it reads `staff/{emailKey}` and writes:

```json
{
  "crm": {
    "role": "admin or staff",
    "platformRole": "owner, school_lead, ops, or front_desk",
    "schools": ["waunakee"],
    "finance": false
  }
}
```

Mapping at sign-in:

| Staff record | `crm.role` | `platformRole` | Schools | Finance |
|---|---|---|---|---|
| `role: admin` or `dashRole: admin` | `admin` | `owner` | All (omit the list) | Always true |
| `dashRole: lead` | `staff` | `school_lead` | `schools` | `access.finance === true` |
| `dashRole: ops` | `staff` | `ops` | All, matching today’s ops shift scope | `access.finance === true` |
| `dashRole: frontdesk` or missing | `staff` | `front_desk` | `schools`, or none | `access.finance === true` |
| No row, or `access.dashboard` is not true (and not admin) | No `crm` claim | — | — | — |

`role` written back to `staff/` stays `admin` or `staff` only, so the members-site rules keep working.

The function is safe because the browser cannot pass a role into it. It may only read the staff row for the email Google just verified. Deploy it from the same Firebase project the website already deploys (`../lvlupma-website`), so this repo never holds a service-account key.

If a blocking function cannot read Realtime Database in this project, the fallback is one HTTPS function, `syncStaffClaim`. It checks that the caller’s current token is an admin, then sets the claim for the target user. The public Worker still does not get the key. Either way there is a single privileged setter, and a developer laptop script is no longer how access is granted.

Claims stick to the token until refresh. After an access change, the function revokes that user’s refresh tokens, and the desk calls `getIdToken(true)` for the person who is signed in. The UI says “they need to sign in again.”

### The one screen that adds a person

CRM **Admin → Settings → Staff access** becomes the only editor. Team Access on the old dashboard becomes a link to it, then goes away.

Saving a person does three things, in one action, through the privileged function:

1. Upsert Supabase `staff_users` (`email`, `name`, `firebase_role`, `dash_role`, `can_finance`, `active`, `home_location_id`) and `staff_location_grants`.
2. Upsert Realtime Database `staff/{emailKey}` with `role`, `dashRole`, `name`, `schools`, `access.dashboard`, `access.finance`, and `empId` when we still have checklists there.
3. Set the `crm` claim on that Firebase Auth user (create the user if they have never signed in; the claim waits for the first sign-in).

`ADMIN_SETTINGS_WRITE_ENABLED` stays `0` until Mike turns writes on in a later change. This plan does not flip it. Development uses sample staff or a non-production Supabase. It does not call the function against production.

`access.growth` and `empId` are not on `staff_users` today. Add them only if decisions 4 and 5 keep those ideas. `coach` exists in the CRM and has no dashboard tier. Migration does not assign `coach`.

### Moving the people who already have access

Do this once, from an export Mike runs (or a dry-run he approves). This agent does not export production.

For each `staff/{emailKey}`:

- Rebuild the email by turning commas back into dots.
- Copy `name`, `role`, `dashRole`, `schools`, `access.finance`, `access.dashboard`, `empId`.
- Skip a row whose `access.dashboard` is false and whose `role` is not `admin`. Mark `active: false` if we keep the row for history.
- Insert `staff_users` and grants. Store `firebase_uid` on first sign-in, not in the export.
- Leave the Realtime Database row in place. The members site and the old dashboard still read it until they are switched.

Known-email fallbacks in `DASH_KNOWN_SEATS` are a safety net for rows that never got a `dashRole`. The export should write the explicit `dashRole` so the fallback can die.

### Staff 2FA

The dashboard has no app-level second factor. Google’s own 2-step verification, if the Workspace admin requires it, already sits in front of the Google button.

The CRM has a message kind `staff_2fa` (`crm/src/outbound-templates.ts`). It will email a code only to the signed-in staff address, it will not text a code except to an allowlist, and the code is not written to the message log. Nothing yet asks for that code before the desk opens. Parent enroll codes and the sandbox one-time code are different flows and must not be reused as staff 2FA.

Proposed gate, if Mike wants one beyond Google:

1. Google sign-in succeeds and the claim says staff.
2. The desk asks for a 6-character code.
3. The Worker emails it with `staff_2fa` and stores only a hash, with a short expiry and a small attempt cap, in Supabase.
4. The desk stays on the code screen until the hash matches.

Email delivery stays off until the outbound cutover. Do not turn `EMAIL_DELIVERY_ENABLED` on to build this. A preview can show the code screen against a fixture. SMS waits until a staff mobile is stored on purpose. This plan does not collect phone numbers.

### The URL

`staff.lvlupma.com` stays the hostname (`CNAME`). The CRM becomes what that host opens. Parents stay on lvlupma.com.

Later (not in this change), `index.html` becomes a router:

| Request | Result |
|---|---|
| `#clock` | The unsigned kiosk, unchanged. No Google redirect. |
| `#home`, `#tasks`, `#events`, `#feedback`, and the other section hashes | The CRM desk on the closest page: Today, My Shift, Events, Members. |
| A tool that is not ported yet | The classic page, same sign-in, behind a clear “classic” control, so a Monday-meeting bookmark still opens the agenda. |
| `/crm/preview/staff.html` | Keeps working, then becomes the same app the root loads. |
| Sample preview mode | Stays available for development. It is not what production opens. |

GitHub Pages cannot do this with a server redirect. The router is a few lines in the page itself. Old hashes must not 404, and `#clock` must not start requiring Google. That constraint is already in `CLAUDE.md`: kiosk paths stay open without auth.

---

## 3. Data: what moves, what is read, what stays

Production is not written while this is being built. Imports in development use fixtures already in `crm/fixtures/`. A later job that copies live data runs only after Mike approves it, against a copy first, and it does not delete the source.

| Data | Today | Plan | Risk if we are careless |
|---|---|---|---|
| `staff/{email}` | Source of truth for both sites | Keep writing it until the members site can read Supabase. The new screen writes it and Supabase together | A CRM-only edit locks someone out of lvlupma.com, or the reverse. A bad claim makes every desk call 403. |
| `crm` custom claim | Set by hand, if at all | Blocking function, from the staff row | Putting the Admin SDK in the Worker, or letting the browser choose a role. |
| `ceo/timeclock/*` | Live clock, schedule, PTO | **Stay** until the kiosk is replaced. CRM reads a snapshot. It does not become the writer early | A CRM save that overwrites a punch or a published week. The kiosk is unsigned; do not hang a sign-in rule on these paths. |
| `ceo/tasks/**`, Storage `taskPhotos/` | Live checklists | **Read adapter** first (`completionsFromFirebase` already maps the shape). Switch the writer only after a week of imports matches the screen | Losing proof photos, or double-counting a day that exists in both places. |
| Events on `va-dashboard-bf7ca` | What the dashboard writes and the members site shows | **Stay the publisher** until lvlupma.com reads CRM public events. Then one backfill, then stop writing the old project | Two calendars. A parent sees a camp the desk deleted, or a new camp never appears. Confirm which project the live members site reads before any copy. [CURRENT-STATE.md](CURRENT-STATE.md) already flags this split. |
| `finance/gymdesk`, `finance/plannerBaseline` | Bot snapshots | **Read-only history** after the CRM snapshot matches. Annual tracker reads CRM earned revenue first | Deleting history, or treating a partial month’s pending bills as collected. DeForest gross versus the building split. |
| `ceo/financials`, `ceo/kpis`, `ceo/goals`, `ceo/scorecard*`, `ceo/scWeekly`, `ceo/scMonthly`, `ceo/membership`, `ceo/monthlyGoals` | Hand entry and imports | Goals and overrides **move** when those pages are built. Counts **retire** once CRM billing is trusted. Keep 2026 rows as history | Rebuilding a hand-entered goal from a formula and changing the Monday numbers. |
| `ceo/l10`, `ceo/rocks`, `ceo/wall`, `ceo/adCreative`, `ceo/development` | Meeting and training notes | **Stay** until each page is ported. Rocks and the GymDesk course can be left behind | None, if we only read. |
| `ceo/cancellationRequests`, `ceo/applications`, `ceo/firstFive`, `ceo/reviews`, `ceo/watchlist`, `ceo/incidents`, `ceo/inventory` | Staff queues, some filled by the website | **Read** in the CRM, then point the website forms at the CRM in a website change. Do not fork the queue | A request filed on lvlupma.com that staff never see because they only open the CRM. |
| Root `students`, `families`, `feedback*` | Members app and the feedback publisher | **Stay** for the members app. The CRM roster is a different database. Link by a deliberate crosswalk, not by copying the feedback key | Treating three different student key styles as one person, or publishing a report onto the wrong row. |
| `config/rosterCode`, `config/reportProxyUrl`, `config/webhookSecret` | Website gate and the report server | Roster code retires with the CSV import. The report settings stay until reports are replaced. Rotate the shared secret when that server is touched. Do not copy it into git | Leaving a code fallback in the page as the real secret. |
| Supabase school data | CRM | Already the system of record for the new billing work. This consolidation reads Firebase; it does not bulk-load production into Supabase | A dev machine pointed at the production Supabase URL. |

Firestore is not the dashboard store. The live staff data is Realtime Database. Do not plan a Firestore migration for these nodes.

Storage (`events/`, `taskPhotos/`) stays world-writable for the current upload rules until each uploader moves. Tightening those rules before the kiosk and the task sheet move will break photo tasks. Rules are generated in the website repo, not here.

---

## 4. Build order

Sizes are scope, not a calendar. **Small** is one screen on patterns that already exist. **Medium** is a screen plus an API and a careful read of live data. **Large** is identity, money figures, or a new writer that can damage production if it is wrong.

Nothing in the must-have list is a license to write production during development. Each item ships dark: flags off, fixtures in dev, production copy only when Mike asks.

### Must-have before 31 December 2026

These are what “staff open one site, and GymDesk is no longer the books” requires. They are not the whole HQ port.

| Item | Size | Depends on | Done when |
|---|---|---|---|
| Sign in with Google on the desk, blocking function sets `crm` from `staff/{email}` | Large | Firebase project already shared. Function deployed only when Mike approves | A current staff Google account opens the desk. A stranger’s Google account does not. The Worker still has no Admin SDK key. |
| Staff access screen is the only editor and writes Supabase, `staff/`, and the claim together | Medium | Sign-in function. `ADMIN_SETTINGS_WRITE_ENABLED` stays 0 until that approval | Adding a person once lets them into the CRM and, until the members site moves, into the old rules. |
| One-time copy of existing `staff/` rows into `staff_users` | Small | The editor’s columns. An export Mike runs | Every person who can open the dashboard today can open the CRM, with the same schools and finance flag. |
| `staff.lvlupma.com` opens the CRM. `#clock` stays the kiosk. Unported tools stay one click away on the classic page | Medium | Sign-in | A bookmark to the agenda still opens the agenda. The iPad clock does not ask for Google. |
| Owner revenue and headcount read CRM invoices, not the GymDesk bot | Large | Billing cutover itself, which is separate work already in this repo | Today’s vital stats and a finance snapshot match a closed month. The bot can stop. Historical `finance/gymdesk` stays. |
| Events parents see do not fork | Medium | A confirmation of which Firebase project the members site reads. Website change is in `lvlupma-website` | A camp added for January is visible on the members site, from one writer. |
| Staff 2FA, only if Mike chooses an app code on day one | Medium | Sign-in. Email sending stays a separate go-live switch | Admin and finance (or everyone, per decision 3) cannot open the desk on a stolen Google session without the emailed code. |

The class schedule, roster, check-in, pro shop, holds engine, and waivers are already in the CRM. They are part of the GymDesk flip, not new dashboard work. Their flags stay off until the cutover runbook.

### Can follow in January

| Item | Size | Depends on | Notes |
|---|---|---|---|
| Task sheets read live Firebase, then become the writer | Large | Kiosk clock still in Firebase if the clock gate stays | Definitions stay in code until someone edits them in the product. Port proof, burst review, and history with the sheet. |
| Staff schedule, time off, and payroll read punches | Large | Decision 7 if Homebase is still the payroll start | Kiosk moves last. |
| Weekly agenda | Medium | Scorecard and events links can point at classic pages at first | Front desk stays unable to see it. |
| Instructor scorecard from CRM counts, plus the few numbers that stay typed | Medium | Billing and check-ins trusted | Retire the GymDesk CSV import in the same change. |
| Annual tracker and monthly plan | Large | Finance snapshot | Keep vacation overrides. Do not recompute 2026 by hand. |
| Website hold and application forms post to the CRM | Medium | Website repo | Until then the CRM shows the Firebase queue read-only. |
| Watchlist from attendance | Small | Check-ins | Keep contacted / resolved. |
| Facility photos | Small | Task photo read adapter | Front desk still does not get the gallery. |
| Handbook link, forms card, playbooks | Medium | None | Content move. The GymDesk course is not part of it. |
| Progress reports | Medium | Member crosswalk | The outside report server can stay until the text is generated in the CRM. |
| Marketing queue as the path to Buffer | Small | Content submissions read | Buffer itself can stay. |

### Nice to have

| Item | Size | Notes |
|---|---|---|
| Team wall | Small | Only if people still post. |
| Bonus-week tracker | Small | After task sign-off is real. |
| Shift trades | Small | After the staff schedule is the writer. |
| First 5 shirt queue | Small | Read `ceo/firstFive` first. |
| Ad creative lab | Small | Independent of ads leads. |
| Teaching home (mat chat, story, playbook) | Medium | High sentimental value, not required to run a shift or close the books. |
| Nightly wizard | Small | Skip if derived counts replace it. |
| App-level 2FA for every login, if day one only covered admin and finance | Small | Same email path. |

### Explicitly not required for the flip

Rocks, the GymDesk training course, the scale PIN tool, the leadership PIN tool, the in-dashboard sample CRM tab, the roster code, and the GymDesk revenue page as a live feed.

---

## 5. Open decisions for Mike

1. **Is 31 December the day the old dashboard turns off, or the day GymDesk turns off?** The books can move on the 31st while the Monday agenda, task sheets, and clock stay on the classic pages into January. That is the safer reading of this plan. Say if you want the classic pages gone on the 31st instead. [ROADMAP.md](ROADMAP.md) also names 18 January 2027. One date should win.

2. **Where should new staff be added between now and the new screen?** Until the blocking function is deployed, Team Access is still the live list. This plan does not turn CRM staff writes on.

3. **Is Google’s own 2-step enough?** If the Google Workspace already forces a second step, the desk can rely on that. If you also want a code emailed by our app, say whether that is every staff login or only owners and finance.

4. **Should an ops login see revenue by default?** Today they need `access.growth` or `access.finance`. The CRM has no growth flag. We can add one, or let ops see the same growth pages a school lead sees.

5. **Do front desk logins stay locked to one checklist?** Today `empId` does that. The CRM My Shift list is not those seats yet. We can keep the lock when the sheets move, or let front desk open any checklist at their school.

6. **Which Monday numbers must stay hand-typed** after billing is in the CRM? Trials, new members, cancels, and revenue can be calculated. Fill rates, upgrades, and the vacation override may still be typed. Say which ones you still want a box for.

7. **Does anyone still start payroll in Homebase?** The Homebase paste is on a screen the nav no longer opens. If Homebase is done, we retire it. If it is still how hours get approved, January payroll has to include that paste or replace it.

8. **Who confirms the live events database?** The dashboard writes `va-dashboard-bf7ca`. The rest of the staff data is `lvlup-members-app`. Before events move, someone checks the members site and says which project it reads. This plan does not guess.

9. **DeForest revenue.** The GymDesk page treats that school’s figure as gross before the building split, and it does not include MyStudio. Should the CRM show the same gross, or a net figure you define?

10. **Classic pages.** Are you comfortable with a “classic” button on the new desk through January, or should unported tools be hidden as soon as the CRM is the front door?

---

## 6. What this document does not do

It does not merge pull request #339. It does not deploy the Worker, flip a flag, apply a migration, set a custom claim, or call Firebase, GymDesk, or Supabase. The next change, after you answer the decisions you care about, is the sign-in button and the blocking function, still dark until you approve the production step.
