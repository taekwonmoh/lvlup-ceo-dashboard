# Newsletter studio

The CRM can write a branded newsletter with images in the body, pick an audience, preview it, and send or schedule it. The switch is `crm_feature_flags.newsletter_studio`. It starts **off**. While it is off, Messages does not show Newsletters, and `/v1/newsletters` answers `newsletter_studio_off`.

This change does not send a real email, does not apply the migration to a live database, and does not add a Worker binding.

## What staff can do

- Write with headings, bold, italic, lists, links, buttons, and `{first}` / `{last}` / `{family_last}`.
- Upload a JPEG, PNG, or WebP from a computer or phone, or drop or paste an image into the body. Resize, align, set alt text, and make the image a link.
- Start from the LVLUP or Go Ninja starter, save a template, or duplicate a past draft.
- Choose one or more schools, members, leads, a saved group, and program or rank when that data is on file.
- See the recipient count. Families that share an email get one copy. A school lead only sees their schools.
- Preview desktop and phone, send a test to the signed-in staff email, and confirm before a real send.
- Send now or schedule in America/Chicago. A scheduled newsletter can be edited or canceled.
- Read sent history, including failures. Opens and clicks show when Resend reports `email.opened` or `email.clicked`.

Delivered mail embeds images as `cid:` attachments so Gmail and Apple Mail can show them without opening a staff URL. Logos are the existing transparent PNG files.

Unsubscribe uses the existing `/v1/unsubscribe` link and `List-Unsubscribe` headers. A bounce or complaint is stored on the suppression list. The same `sendId` and address is not sent twice.

## Overlap with pull request 425

Pull request 425 adds a smaller HTML newsletter at `POST /v1/messages/newsletter`, behind `html_newsletter`. That path still asks staff to paste HTML and member ids. This studio is a separate switch, separate tables, and `/v1/newsletters`. The plain-text `POST /v1/messages/send` path is unchanged.

Best merge order: merge 425 first, then this pull request, then re-apply migration 250 if 242 ran after 250. Migration 250 keeps `waiver_easy_sign` and the 425 flag keys. If this pull request merges first, update 425's migration 242 so it keeps `newsletter_studio` on the key check.

A bot from 425 with `messages.draft` can create a draft here. It cannot send or schedule.

## Release

Do not merge or deploy from this pull request.

1. Apply `crm/migrations/250_newsletter_studio.sql` to the CRM database only. Safe to run again.
2. Deploy the Worker. Do not add a variable or binding.
3. Leave `newsletter_studio` off until the owner has seen the pictures and turns it on.
4. Email delivery still needs `EMAIL_DELIVERY_ENABLED=1`. Test mode still uses the allowlist.
5. Point the Resend webhook at `/v1/webhooks/resend-inbound` if opens and clicks should appear. Bounces already use that route.

Undo is `crm/migrations/undo/250_newsletter_studio.sql`, and only when no draft or send is stored.
