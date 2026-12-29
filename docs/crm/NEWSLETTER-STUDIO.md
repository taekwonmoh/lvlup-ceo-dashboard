# Newsletter studio

The CRM can write a branded newsletter with images in the body, pick an audience, preview it, and send or schedule it. The switch is `crm_feature_flags.newsletter_studio`. It starts **off**. While it is off, Messages does not show Newsletters, and `/v1/newsletters` answers `newsletter_studio_off`.

This change does not send a real email, does not apply the migration to a live database, and does not add a Worker binding.

## What staff can do

- Write with headings, bold, italic, lists, links, buttons, and `{first}` / `{last}` / `{family_last}`.
- Upload a JPEG, PNG, or WebP from a computer or phone, or drop or paste an image into the body. Resize, align, set alt text, and make the image a link.
- Start from the LVLUP or Go Ninja starter, save a template, or duplicate a past draft.
- Choose one or more schools by name, a built-in audience, members, leads, a saved group, and program or rank when that data is on file.
- A saved group or a built-in audience is the list. All active members are added only when staff also check that box.
- Built-in audiences, with no saved group required: Active Taekwondo students (`plans.program = taekwondo`), Athlete Development (`plans.tier = adp`, program `leadership`, or plan access `athlete_development`), Competition Team (plan access `competition_team`), and black belts (current rank is a degree black belt). Competition Team is uncertain when a school stored the team only as an add-on name and never wrote plan access. Red/Black is not counted as a black belt. Mini Tigers and Tigers are not Active Taekwondo students.
- Lead statuses default to new, booked, showed, and no show. Enrolled and cold stay out unless staff check them.
- See the recipient summary before sending or scheduling. Families that share an email get one copy. A school lead only sees their schools.
- Preview desktop and phone, send a test to the signed-in staff email, and confirm before a real send.
- Send now or schedule in America/Chicago. A scheduled newsletter is locked. Staff can change the time, or cancel the schedule and then edit.
- Read sent history, including failures. Opens and clicks show when Resend reports `email.opened` or `email.clicked`.

Delivered mail embeds images as `cid:` attachments so Gmail and Apple Mail can show them without opening a staff URL. The browser preview uses the same pictures as data URLs, because a mail client address cannot load in the page. The LVLUP header is the official Martial Arts wordmark from the website, kept transparent and colored so it reads on white. PNG and WebP uploads keep transparency.

The same `sendId` and address is not sent twice. Delivery sends up to 40 addresses at a time and keeps going for a short time budget, on an immediate send and on the 5-minute timer. A send interrupted mid-batch is retried with the same idempotency key. An unclear provider result is stored as `uncertain` and shown in sent history.

## Who gets no newsletters

- Every newsletter has a link to stop, in the page and in the plain text, and the headers behind the "Unsubscribe" button in Gmail and Apple Mail (`List-Unsubscribe`, `List-Unsubscribe-Post`). That button works with one press. The link opens a page with one Unsubscribe button, because mail apps and virus scanners open links by themselves.
- A stop is about one address. The other parent, and the other address of the same parent, keep their newsletters.
- The link in a preview goes nowhere, and what is kept in the history says `[their own link]`, so staff cannot stop a family by pressing it.
- The link goes to the CRM Worker's own address, a constant in `src/unsubscribe.ts`. It does not depend on the website or on `CRM_PUBLIC_BASE_URL`. To show lvlupma.com instead, first make sure `https://lvlupma.com/v1/unsubscribe` works, then change that constant. Links in old emails keep working.
- A send or a test is refused (`unsubscribe_required`) when the link cannot be signed, which happens only when `CRM_TOKEN_SECRET` is missing.
- The list is `newsletter_optouts` (migration 261). It is read again right before each email, so a "no" that comes after a newsletter is scheduled counts.

| What happens | Newsletters | Everything else from the CRM |
|---|---|---|
| The page behind the link, or the "Unsubscribe" button | stop | still goes out |
| An email to us that plainly asks to stop, such as "Please take me off this list" | stop | still goes out. Staff see the message as always |
| Staff press Turn off in the conversation | stop | still goes out |
| "Spam" pressed on any of our emails | stop | the CRM still sends it, but see Resend below. The desk gets a task |
| Resend held an email because the address is on its own list | no change | the CRM still sends it, but see Resend below. The desk gets a task for a receipt or a payment notice. The address is never marked as dead for this, because a working address is on that list after a "spam" press |
| The mailbox does not exist (permanent bounce) | stop | stops, as before. A wrong address cannot get a tuition notice. The desk gets a task to call and save an address that works |

"Newsletters" here is also the follow-up after a free class and any other marketing. A booking confirmation, a class reminder, a class change, an event sign-up email, a receipt, and a tuition notice are the family's own: only a mailbox that does not exist holds them back. Every link and header the CRM makes stops marketing only. A link from before that stops "everything" still works, and does not hold back those either.

While `email_pictures` or `newsletter_studio` is on, staff see it in the email conversation: "Newsletters stopped", why, and **Turn back on**. With both off the conversation is as before, and the address of that button answers "not found". `html_newsletter` does not count: it was on before this row existed. When a parent said no on a form, it counts for all their addresses, so it is turned back on from the conversation with their main email. An email that could also mean a class or a membership ("please take us off the list", after a question about a waitlist) does not stop anything. Staff read it and press Turn off when that is what the family meant.

The reply is only read when school replies reach the CRM through Resend (`INBOUND_EMAIL_DOMAIN` and `RESEND_WEBHOOK_SECRET`). Otherwise it reaches the school inbox only.

### Resend's own list

After a "spam" press or a permanent bounce, Resend puts the address on its own suppression list and holds back **every** email to it, tuition notices too. The CRM does not take an address off that list. When it happens the CRM gives the desk a task, and the email shows "Not delivered. Held by our mail service." An owner then:

1. Signs in to Resend and opens Suppressions.
2. Finds the address and removes it.

Resend can also do this from another program (`DELETE https://api.resend.com/suppressions/{id or email}`), so the CRM could do it after the owner decides that it should. It is not built. Somebody who presses "spam" twice can make our emails to everybody land in spam more often, so it is the owner's choice.

If the person presses "spam" again, the address goes back on the list. Gmail does not tell Resend about every "spam" press. In Resend, Webhooks, the endpoint `/v1/webhooks/resend-inbound` needs `email.complained`, `email.bounced`, and `email.suppressed` ticked.

## Editor tools behind `newsletter_rich_editor`

Migration 292 adds the switch `newsletter_rich_editor`. It starts **off**, and the studio is as before. While it is on, the editor also has:

- **Corner handles.** Press a picture to choose it, then drag any corner with a mouse or a finger. The shape is kept and the picture is never wider than the email (600 pixels) or narrower than 40. A "Width in pixels" box does the same from the keyboard, and "Full width" fills the column. The email carries the width as `width="…"` for Outlook and as `width:…px;max-width:100%;height:auto` for Gmail and Apple Mail, so a phone shrinks it.
- **Banner.** One press uploads a picture, puts it at the very top as wide as the email, and asks for the words that describe it. A second banner replaces the first.
- **Underline**, next to bold and italic. Cmd or Ctrl with B, I, U and K (link) work from the keyboard.
- **Fonts.** Seven that every device already has: System, Arial, Georgia, Times, Trebuchet, Verdana, Monospace. A font goes on the marked words, or on the whole paragraph when nothing is marked. No web fonts: mail programs do not load them.
- **Numbered lists**, and spacing on bullet and numbered lists that Gmail, Apple Mail and Outlook draw the same way.
- **Emoji**, from a small row or the keyboard. They are kept whole in the body, the subject and the preview line, the ones made of several marks too (skin tones, families, flags).
- **Preview line.** The gray words an inbox shows after the subject. It is saved in `newsletter_studio_drafts.preheader` and is in the email only when one was written.

The cleaner (`src/newsletter-sanitize.ts`) lets one more thing through: `font-family`, and only when it is exactly one of those seven lists of fonts. Everything it refused before, it still refuses.

A newsletter saved before this is not rewritten when it is opened with the tools on. `test/newsletter-old-drafts.test.ts` holds what seven old drafts look like saved, previewed and sent, and fails if one of them changes.

Turn it on with `update crm_feature_flags set enabled = true where key = 'newsletter_rich_editor';`. Undo is `crm/migrations/undo/292_newsletter_agents.sql`. It stops while one of the three switches of 292 is on, or while a newsletter has a preview line.

## A bot that writes newsletters

[NEWSLETTER-FOR-AGENTS.md](NEWSLETTER-FOR-AGENTS.md) is the guide for an agent with a bot key. It sends blocks to `/v1/bot/newsletters`, behind the switch `newsletter_bot`, and the result is an ordinary draft in this studio. A third switch, `newsletter_bot_send`, lets a bot ask for its newsletter to be sent. It is off. A bot never sends to families by itself: an owner opens the newsletter here and approves it, and a newsletter that was changed after the bot asked cannot be approved.

## Overlap with pull request 425

Pull request 425 adds a smaller HTML newsletter at `POST /v1/messages/newsletter`, behind `html_newsletter`. That path still asks staff to paste HTML and member ids. This studio is a separate switch, separate tables, and `/v1/newsletters`. The plain-text `POST /v1/messages/send` path is unchanged.

Safe release order: apply pull request 425 migrations, then pull request 426 migration 243, then this migration 250, then deploy the Worker. Migration 250 rebuilds the feature-flag check from every key already allowed or stored, plus `newsletter_studio`, so it does not drop `first_class_followups` or the 425 keys. If 242 or 243 is applied after 250, re-apply 250. The Worker can deploy before 250: a bounce webhook still records the bounce if the studio tables are not there yet.

A bot from 425 with `messages.draft` can create a draft here, save it, and preview it. It cannot send, schedule, send a test, upload an image, copy a draft, or read the send history. Its preview holds counts and the reason each held contact was held, filled in with a made-up person: no name, email, record id, or unsubscribe link of a family. Each bot action is written to `crm_bot_audit` as `bot_newsletter_...`, and the credential's last-used time is updated. A bot's draft can name only the bot's own schools.

## Release

Do not merge or deploy from this pull request.

1. Apply `crm/migrations/250_newsletter_studio.sql` to the CRM database only. Safe to run again.
2. Deploy the Worker. Do not add a variable or binding.
3. Leave `newsletter_studio` off until the owner has seen the pictures and turns it on.
4. Email delivery still needs `EMAIL_DELIVERY_ENABLED=1`. Test mode still uses the allowlist.
5. Point the Resend webhook at `/v1/webhooks/resend-inbound` if opens and clicks should appear. Bounces already use that route.

Migration 261 has to be in before the Worker, and stays in while the Worker is live.

Undo is `crm/migrations/undo/250_newsletter_studio.sql`, and only when no draft or send is stored.
