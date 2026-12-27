# Staff access and Google sign-in

The CRM Admin → Settings → **Staff access** screen is the place to add or edit a staff login. Each person has their own switches. A preset only fills those switches.

Presets:

| Preset | Switches on |
|---|---|
| Owner | All, including settings. No school checked means every school. |
| Manager | Revenue, billing, payroll, reports, pro shop, events, messaging. Settings stays off until someone turns it on. |
| Instructor | None. Check-in and the roster stay available. Schools still limit what they see. |
| Front desk | Billing and refunds, pro shop, events editing, messaging. Revenue, payroll, reports, and settings stay off. |

`firebase_role` stays `admin` or `staff`. A preset does not invent a new members-site role.

## How the switches are enforced

The Worker does not hold a Firebase Admin key and does not mint claims.

1. It verifies the Google ID token the same way it does today.
2. While `CRM_PARKED` is exactly `1`, an allowlisted verified email is still an admin **before** any staff lookup. That test-copy behavior is unchanged.
3. While `STAFF_ACCESS_LOOKUP_ENABLED` is `0` (the default), a signed `crm` claim is still the authority.
4. When that flag is `1`, a `staff_users` row for the verified email replaces the claim. The row’s switches are on the actor. The same email is still looked up as a guardian or member, and those `familyIds` stay on the actor so a staff parent can use the Members Portal. Routes then refuse the call when the switch is off:
   - Revenue and financials, including `assertFinance`
   - Billing and refunds
   - Payroll
   - Reports
   - Pro shop and POS
   - Event edits (`PATCH`/`POST` under `/v1/events/admin`). Viewing an event stays open.
   - Messaging and automation writes
   - Admin settings, including this screen
5. Schools on the row limit `canSeeLocation`. An owner with an empty school list still sees every school. A checked school limits them, including an owner.
6. A deactivated row is not a staff login. A Google account with no row is not staff.

Writes on this screen stay behind `ADMIN_SETTINGS_WRITE_ENABLED=0`. Turning lookup on does not turn writes on.

Google sign-in on the desk uses project `lvlup-members-app`. The button is on the sign-in card. The popup stays off until `CRM_GOOGLE_SIGNIN_ENABLED` is set true in the page, or a localhost preview adds `?googleSignIn=1`. Login security is Google’s own 2-step. This app does not email a code.

An optional blocking function can mirror a coarse `crm` claim from the same switches. The Worker still enforces the row. Do not put a service account in the Worker.

## What Mike approves before this is live

- Apply `crm/migrations/140_staff_access_toggles.sql` to the CRM database he chooses. Do not apply it to production Supabase as part of this change.
- Set the Worker var `STAFF_ACCESS_LOOKUP_ENABLED` to `1` only after that migration is applied.
- Set `ADMIN_SETTINGS_WRITE_ENABLED` to `1` only when this screen should save.
- Turn on `CRM_GOOGLE_SIGNIN_ENABLED` in the staff page when Google sign-in should open the account picker.
- Deploy the Worker. This change does not deploy it.
- Google’s own 2-step, if required, is a Workspace setting. No app code sends a login code.

The Classic dashboard link on the school bar stays through January 2027 and opens `/classic.html#home`. `/?classic=1#home` still reaches that page.
