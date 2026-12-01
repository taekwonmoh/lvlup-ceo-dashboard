# Member and family profiles

Staff edit member and household records in this CRM before the **January 1, 2027** cutover, when GymDesk profile editing stops. The preview at `crm/preview/staff.html` and `crm/preview/member.html` uses sample names only. `PROFILE_EDIT_ENABLED` and `MEMBER_SELF_EDIT_ENABLED` stay off. Every API response is a dry run: `persisted` is false, `enabled` is false, and `charged` is false. Turning the environment flag on does not connect a database write.

Nothing in this feature deletes a person. Removing someone from a household sets `unlinked_at`. Merging households sets `archived_at` on the old household. The member row stays.

## What staff can edit

Edit mode is the pencil **Edit** button on a member, then **Save** or **Cancel**. The form is one column and is meant for a phone.

| Field | Notes |
|---|---|
| First name, last name, preferred name | First and last are required. |
| Date of birth | Age is computed. A future date, an impossible date, or a date before 1900 is rejected. |
| Gender | Optional. |
| Photo | The preview stores a sample image only. |
| Email | Checked when it is present. The parent on a new family must have one. |
| Address | Line, city, state, and a 5-digit postal code. A change updates the household address. |
| School | `waunakee`, `eastmad`, `verona`, `deforest`, `goninjaW`, `goninjaV`. |
| Brand | `LVLUP` or `GO NINJA`. |
| Program and rank | Free text on the profile. Rank history stays on rank events. |
| Belt size and uniform size | |
| Start date | A real date from 1990 through 2035. |
| Tags | Up to 12 short labels. |
| Medical and allergy notes | |
| Emergency contacts | Name and relationship. The phone column exists. This preview stores the sample value only. |
| Email opt-in and SMS opt-in | Flags. SMS opt-in is not a phone number and does not send a message. |
| Staff notes | Marked internal. Member and parent reads never include them. |

## Households

The household screen shows everyone who still belongs, the billing contact, guardians, which adults can pick up, and which adults get email. Children keep the household address and a guardian.

- **Add a family member** prefills the address and the guardian.
- **Link** attaches someone who is not in a household.
- **Move** takes someone from another household. A lead or owner does this.
- **Remove from household** asks for confirmation, then unlinks. The member stays on file.
- **Make billing contact** sets the adult who is the primary account holder. A lead or owner does this.
- **Merge** moves members into the household you are viewing and archives the other household. A lead or owner confirms it. Nothing is deleted.

Go Ninja sibling discounts recalculate from the children who share a program and a school. The quote uses `crm/lib/household-discounts.js`. Sample prices only. Nothing is charged.

## Add a family

Members has **+ Add family**. One pass collects a parent and one or more children. Before it saves, it looks for an existing person with the same email, or the same first and last name, or the same name and date of birth. A hit returns `possible match, open existing` and a button that opens that profile. It does not create a second row.

## Permissions

The preview role chips are **Lead / owner** and **Instructor**. The API uses the token.

| Action | Instructor (`coach`, `front_desk`, `ops`, or staff with no platform role) | Lead / owner (`school_lead`, `owner`, or `admin`) | Parent (`guardian`, `member`) |
|---|---|---|---|
| Contact info, medical notes, emergency contacts | Yes | Yes | Own household only |
| Staff notes | Yes | Yes | No |
| Name, date of birth, photo, school, brand, program, rank, sizes, start date, tags | No | Yes | No |
| Add a family or a family member | Yes | Yes | No |
| Guardians, pickup, and email flags | Yes | Yes | No |
| Billing contact, link, move, unlink, merge | No | Yes | No |

A parent token whose `familyIds` do not include that household gets 404.

## Audit

Every change writes a history row: who, when, the field, the old value, and the new value. Parent edits set `changedByParent`. Profile **History** shows them, including the words **changed by parent**. Staff-note rows are omitted from parent reads. Photo history stores “sample photo”, not the image. The audit table is append-only.

## Member app

More → **Family profile**, and the Family profile card on My family, let a parent edit the household email, address, email opt-in, SMS opt-in, emergency contacts, and the selected student’s medical notes. Save tells them staff will see a changed by parent entry. Staff notes are not on this screen.

## API

All of these require a staff, admin, or parent token. They do not take a database pool.

| Call | Body |
|---|---|
| `POST /v1/profile/edit` | `memberId`, `patch`, optional `contacts` |
| `GET /v1/profile/history?memberId=` | |
| `POST /v1/profile/household` | `op` of `quote`, `add-member`, `link`, `move`, `unlink`, `billing`, `adults`, `merge`, or `contacts` |
| `POST /v1/profile/family` | `parent`, `children` |

`unlink` and `merge` return `needs_confirm` until `confirm` is true. Health reports `profileEdit: "0"` and `memberSelfEdit: "0"`.

## Schema

`crm/migrations/026_profile_editing.sql` adds the profile columns, `household_memberships`, `profile_audit`, and `crm_feature_flags`. Both flags are inserted as false. Triggers reject deleting a household membership and updating or deleting an audit row. A lead or owner is required in the database trigger before a billing flag, a move, or an unlink. Do not apply this file to a live database.

## Preview

- Staff edit: `crm/preview/staff.html#member-profile`
- Household: `crm/preview/staff.html#member-household`
- Add a family: `crm/preview/staff.html#member-add`
- Parent: `crm/preview/member.html#family`

The sample household is Jordan, Riley, Avery, and Parker Sample. Sage and Remy Sample are the other household used for a move. Names, emails, and the word “sample” in the phone field are fictional.
