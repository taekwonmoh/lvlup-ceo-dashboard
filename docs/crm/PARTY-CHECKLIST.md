# Go Ninja party playbook checklist

Staff hosts a birthday party from the party page in the CRM. The checklist is the same 24 steps as the old Go Ninja party playbook, saved on that booking.

## Switch

`PARTY_CHECKLIST_ENABLED` lives in `crm_feature_flags.party_checklist`. It starts off. A missing row is off. The Worker does not get a new binding for it.

`crm_feature_flags.party_checklist_slack` also starts off. The CRM has no party Slack post path, so a completion never posts, even if that row is turned on.

## Who

Any staff login with a grant for Go Ninja Waunakee or Go Ninja Verona, including an instructor. A login for another school is told the party was not found.

The server writes the signed-in staff name and time. A name typed on the page is ignored.

## Steps

Step 4 reads: Pull up the party in the CRM — Pull up the party in the CRM, Go Ninja, Parties.

Step 22, Last Party of the Day Tasks, is required only when **Last party of the day** is on.

The party also keeps tip amount, incident or injury report, supplies running low, and a note on each step.

Group photos are not stored yet. Staff can skip the photo. Slack is not posted.

## Database

Migration `320_party_checklist.sql` adds `party_checklist_runs` and `party_checklist_steps`. Apply it by hand to the test database first. Do not run it on production from this change.
