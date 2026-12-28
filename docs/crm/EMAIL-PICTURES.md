# Pictures in the emails staff write

Staff can put pictures inside a regular email: New Message, a reply in a conversation, a message from a member's profile, and an email to an event or belt test roster (`src/event-messages.ts`, with its own switch). The switch is `crm_feature_flags.email_pictures`. It starts **off**, and while it is off every composer and every email is exactly as before. Email only. A text cannot have pictures.

## How it works

The message stays one piece of text. A picture in it is a short mark:

    [picture:<id>:<width>:<short description>]

- `ui/email-pictures.js` lays a box with real pictures over the message box. The textarea stays in the page and keeps the text with the marks. So a draft, a redraw, a retry, and "the same words are the same message" keep the pictures without anything new.
- `src/email-pictures.ts` turns the marks into an email. The plain text gets `[Picture: description]`, and the HTML gets the picture as a `cid:` attachment. An email with no mark is plain text only, as before.
- Pictures are stored in the newsletter's table (`newsletter_studio_images`, `in_message = true`) and use the newsletter's cleaning and `cid:` code. The newsletter does not open them.

## Limits, checked on the server

| What | Limit |
|---|---|
| Kinds | JPEG, PNG, WebP. No GIF. HEIC only where the browser itself can open it (Safari on an iPhone, iPad, or Mac) |
| One picture | 2 MB. The composer first makes it 1200 pixels or smaller |
| One email | 6 pictures, 5 MB together. Gmail takes 25 MB |

The browser turns a phone picture the right way up and draws it again, which leaves out where it was taken. The server also removes that information, and a second picture hidden in the same file, from any file it gets. A file that is not ready after 30 seconds, or not uploaded after 60, is refused with words, so it cannot block Send.

## Who can open a picture

`GET /v1/messages/pictures/<id>` answers the person who added it. With `?in=<message>` it answers staff who may see that message, and only when the picture is in it. Everyone else gets "not found". There is no public address. Families see the picture inside their own email.

## Use it from another composer

Page: put `data-pictures="<draft>"` on the message box while Email is chosen, and call `CrmEmailPictures.mount()` after each draw (`staff.js` already does).

    <textarea id="em-body" data-pictures="roster-3">...</textarea>

`<draft>` names the message being written. Use a new one for each new message and for each conversation: a picture still on its way for the old one is then not put in the new one.

Server: ask for the pictures before anybody is sent anything, then make each email from the words with the names filled in.

    const pictures = await picturesFor(pool, actor.email, channel, body); // null when there are none
    const mail = pictures && emailWithPictures(textWithNames, pictures);   // text, html, attachments, pictured

Give `mail` to `deliverOutbound` in `renderedOverride`, with `sendOnce: true`. `pictured` is kept in the send log, so history can show the pictures. The roster is the example to copy.

## Release

1. Apply `crm/migrations/259_event_roster_messages.sql`, then `crm/migrations/261_email_pictures.sql`, **before** the Worker. They only add things, they can run twice, and the old Worker works with them. Never undo 261 while this Worker is live.
2. Deploy the Worker and the pages.
3. Turn on `email_pictures` when the owner says so. That also brings the newsletter row in an email conversation (see NEWSLETTER-STUDIO.md).

If the Worker is live before 261 by mistake, a "no" to newsletters is still answered and kept: on the parent, as a form does. It then counts for all their emails. An address that is on file for no parent has nowhere to be kept, as today.

Undo is `crm/migrations/undo/261_email_pictures.sql`. It stops without changing anything when a picture is stored or somebody said no to newsletters. To stop pictures, turn the switch off.
