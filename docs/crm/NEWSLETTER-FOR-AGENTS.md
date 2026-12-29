# Newsletters for an agent

This page is for an agent (Grok, Claude or another model) that writes a newsletter in the CRM with a bot key. It is also for the person who sets the key up.

An agent sends a newsletter as a list of **blocks**. The CRM checks it, writes it as an ordinary draft in the newsletter studio, and a person can open that same draft, change it and send it. What the agent reads back is the draft as it is then, whatever the person changed.

A machine-readable copy of the shape is in [api/newsletter-doc.schema.json](api/newsletter-doc.schema.json).

## What must be on

| Switch in `crm_feature_flags` | What it opens | Starts |
|---|---|---|
| `bot_access` | Bot keys and every `/v1/bot/` route | already there |
| `newsletter_studio` | The newsletter studio | already there |
| `newsletter_bot` | The routes on this page | **off** |
| `newsletter_bot_send` | A bot key may ask for a newsletter to go to families. An owner approves each one in the studio before anything is sent | **off** |

The owner turns a switch on with `update crm_feature_flags set enabled = true where key = 'newsletter_bot';`

## What the key needs

An owner makes the key in Settings, Bot access. No key exists until they do.

| Action on the key | What it allows |
|---|---|
| `messages.draft` | List, read, write and change its own newsletters, upload pictures, preview |
| `newsletter.test` | Send one test copy to the person who made the key |
| `newsletter.send` | Ask for a newsletter to go to families. Refused while `newsletter_bot_send` is off. An owner approves each one |

Every route on this page needs `messages.draft`. The test and the send need their own action as well.

The key also names its schools. A key writes only for those schools. A key with LVLUP schools writes LVLUP newsletters, a key with Go Ninja schools writes Go Ninja newsletters, and one newsletter is never for both sides.

Every request carries `Authorization: Bearer lvlupbot_...`. Every action is written to `crm_bot_audit` under the key's name.

## The steps

1. `GET /v1/bot/newsletters/about` says what this key may do and what the limits are.
2. Upload each picture with `PUT /v1/bot/newsletters/images`. Keep the `imageId` from each answer.
3. `POST /v1/bot/newsletters` with the subject and the blocks. The answer holds the `id`.
4. `POST /v1/bot/newsletters/{id}/preview` gives the email in HTML and plain text, how many people would get it, and `advice`.
5. Fix what the advice says with `PATCH /v1/bot/newsletters/{id}`, and preview again.
6. `POST /v1/bot/newsletters/{id}/test` sends one copy to the owner of the key.
7. Tell the person that the draft is ready. They open Messages, Newsletters, and send it. If the owner turned on `newsletter_bot_send` and the key has `newsletter.send`, the agent can ask for it to be sent instead (see "Send to families"). An owner still has to approve it there.

## The shape

```
{
  "version": 1,
  "brand": "lvlup" or "goninja",
  "subject": "plain words, emoji allowed",
  "preheader": "plain words, optional",
  "audience": { ... },
  "blocks": [ ... ]
}
```

| Field | Rules |
|---|---|
| `version` | Always `1`. Required on every write |
| `brand` | `lvlup` or `goninja`. May be left out when the key has schools on one side only |
| `subject` | Required for a new newsletter. Plain words, up to 200 characters. No tags, no `{first}`. About 40 characters show on a phone |
| `preheader` | The gray line an inbox shows after the subject. Plain words, up to 150 characters, about 90 show. No `{first}` |
| `audience` | Who it is for. See below. May be left out |
| `blocks` | From top to bottom. 1 to 80 |

An unknown field is a problem, not ignored. That way a typing mistake is found.

### Blocks

| `type` | Fields | Notes |
|---|---|---|
| `banner` | `imageId`, `alt`, `link` | A picture as wide as the email. Only as the first block. `alt` is required |
| `heading` | `text`, `level`, `align`, `font` | `level` is 1, 2 or 3. 1 is the biggest and is the default |
| `text` | `text`, `align`, `font` | One paragraph. Use `<br>` for a line break inside it, and a new block for a new paragraph |
| `list` | `items`, `style`, `font` | `style` is `bullet` (default) or `number`. 1 to 30 items |
| `image` | `imageId`, `alt`, `width`, `align`, `link` | `width` in pixels, 40 to 600, default 480. `align` default `center`. `alt` is required |
| `button` | `label`, `url`, `align` | `label` is plain words, up to 60 characters. `url` starts with `https://` |
| `divider` | none | A thin gray line |
| `spacer` | `size` | A gap. 8 to 64 pixels, default 24 |
| `html` | `html` | A part a person made in the studio that is not one of the kinds above. See "Parts a person made" |

`align` is `left`, `center` or `right`. `font` is one of `system`, `arial`, `georgia`, `times`, `trebuchet`, `verdana`, `mono`. Leave `font` out for the normal font. These are fonts every phone and computer already has. Web fonts do not work in email and are refused.

### Words inside a block

`text` in a heading or a text block, and each item of a list, may hold these tags and no others:

| Tag | Use |
|---|---|
| `<b>` or `<strong>` | Bold |
| `<i>` or `<em>` | Italic |
| `<u>` | Underline |
| `<a href="https://...">` | A link. `href` only, and it starts with `https://` |
| `<br>` | A line break |
| `<span style="font-family:georgia">` | A font for a few words. Any of the seven font names |

Tags must be closed in order. `&` and `<` as plain characters are fine: `Tips & tricks`, `2 < 3`.

Emoji are fine anywhere, in the subject and the preview line too. Skin tones, families and flags are kept whole.

Name tags are filled in for each reader: `{first}`, `{last}`, `{family_last}`. They work in blocks only. Any other word in curly braces is refused.

A phone number, or a link that calls or texts, is refused anywhere in a newsletter.

### Audience

```
{
  "locationIds": ["verona"],
  "includeMembers": true,
  "includeLeads": false,
  "presets": ["active_taekwondo"],
  "programs": [],
  "ranks": [],
  "groupIds": [],
  "leadStatuses": ["new", "booked", "showed", "no_show"]
}
```

- `locationIds`: schools of this key, on the side of the newsletter. The ids are `waunakee`, `eastmad`, `verona`, `deforest`, `goninjaW`, `goninjaV`. Left out, it is every school of the key on that side.
- `includeMembers`: every active member of those schools.
- `includeLeads`: leads of those schools, with the `leadStatuses` named.
- `presets`: `active_taekwondo`, `athlete_development`, `competition_team`, `black_belts`.
- `programs`, `ranks`, `groupIds`: narrower lists. `GET /v1/bot/newsletters/audience/options?locationIds=verona` names what there is.
- A bot cannot pick single people. `memberIds` and `leadIds` are refused.

With no `audience` on a new LVLUP newsletter it is the Active Taekwondo students of the key's schools. On a new Go Ninja newsletter it is nobody yet, and a person picks.

In an update, leave `audience` out to keep it as it is. A person may have changed it.

## Two examples

Both are invented. The picture ids stand for ids that an upload answered with.

A camp announcement with a banner:

```json
{
  "version": 1,
  "brand": "lvlup",
  "subject": "Spring break camp is open 🥋",
  "preheader": "Three days of kicks, games and new friends. Spots are limited.",
  "audience": { "locationIds": ["verona"], "includeMembers": true },
  "blocks": [
    { "type": "banner", "imageId": "3f2b9a64-1c0e-4d7a-9b55-0a1e6c2d4f10", "alt": "Students in white uniforms kicking pads in a bright gym" },
    { "type": "heading", "level": 1, "text": "Spring break camp is back" },
    { "type": "text", "text": "Hi {first}, camp runs <b>March 29 to 31</b>, 9 am to 3 pm. It is open to every belt." },
    { "type": "list", "style": "bullet", "items": ["Board breaking and games 🎯", "Lunch and a camp shirt are included", "Friends who do not train yet are welcome"] },
    { "type": "button", "label": "Save a spot", "url": "https://example.com/spring-camp", "align": "center" },
    { "type": "divider" },
    { "type": "text", "text": "Questions? Reply to this email and we will help.", "align": "center", "font": "georgia" }
  ]
}
```

A short note with one small picture and no banner:

```json
{
  "version": 1,
  "brand": "goninja",
  "subject": "Open gym this Saturday 🎉",
  "preheader": "Two hours on the course. Bring a friend.",
  "audience": { "locationIds": ["goninjaW"], "includeMembers": true, "includeLeads": true },
  "blocks": [
    { "type": "heading", "level": 2, "text": "Open gym, Saturday 1 to 3 pm", "align": "center" },
    { "type": "image", "imageId": "8d41c7e2-5a39-4f0b-8c1d-7e2f9b3a6c55", "alt": "A child swinging across the rings", "width": 320, "align": "center" },
    { "type": "text", "text": "Hi {first} 👋 The whole course is open. <i>Grip socks are a good idea.</i>" },
    { "type": "list", "style": "number", "items": ["Sign in at the desk", "Warm up with a coach", "Run the course as often as you like"] },
    { "type": "spacer", "size": 16 },
    { "type": "button", "label": "See the schedule", "url": "https://example.com/open-gym" }
  ]
}
```

## Routes

All paths start with `/v1/bot/newsletters`. Bodies and answers are JSON, except the picture upload.

| Route | Needs | What it does |
|---|---|---|
| `GET /about` | `messages.draft` | What this key may do, the block kinds, fonts and limits. Works while `newsletter_bot` is off and says `"on": false` |
| `GET /audience/options?locationIds=` | `messages.draft` | Programs, ranks and saved groups an audience can name |
| `GET ` (no more path) | `messages.draft` | This key's newsletters: `id`, `brand`, `subject`, `status`, `updatedAt` |
| `POST ` (no more path) | `messages.draft` | A new newsletter from the shape above. Answers `{ "newsletter": { ... }, "sent": false }` |
| `GET /{id}` | `messages.draft` | One newsletter as blocks, with `status` and `canEdit`. `sendRequest` says where an ask to send it stands, or is `null` |
| `PATCH /{id}` | `messages.draft` | Change it. Send `version` and only what changes: `subject`, `preheader`, `brand`, `audience`, or the whole list of `blocks` |
| `PUT /images` | `messages.draft` | Upload one picture. The body is the file itself. `Content-Type` is `image/jpeg`, `image/png` or `image/webp`. Up to 2 MB. Answers `{ "imageId", "width", "height", "advice" }` |
| `POST /{id}/preview` | `messages.draft` | The email as it will be sent |
| `POST /{id}/test` | `newsletter.test` | One test copy to the owner of the key |
| `POST /{id}/send` | `newsletter.send` and the switch | Ask for it to go to families. Refused today. It never sends by itself |

A key sees only the newsletters it made. One made by a person or by another key answers `404`.

`status` is `draft`, `scheduled`, `sending`, `sent` or `attention`. Only a `draft` can be changed. Once a person schedules or sends it, `canEdit` is false.

### Preview

The answer holds:

- `subject`, `preheader`, `html` and `text`. This is the email a mail program gets, filled in for a made-up reader called Alex Example.
- `images`: each picture travels inside the email and is named `cid:...` in the HTML. To show the HTML in a browser, swap each `cid:` for the picture you uploaded.
- `recipientCount` and `familyCount`: how many would get it now.
- `held`: how many would not, by reason. `opted_out` said no to newsletters. `no_contact` has no email. `same_contact` shares an email that already gets one copy.
- `advice`: short sentences on what would make it look better.
- `previewHash`: a mark of exactly what was previewed. A send must name it.

No name, email or id of a family is in a preview.

### Test

The test goes to the email address of the person who made the key. A bot cannot name another address. The subject starts with `[Test]`. The newsletter stays a draft.

### Send to families

**Off.** While `newsletter_bot_send` is off the answer is `403 bot_cannot_send`: "A bot cannot send a newsletter to families. Nothing was sent. A person opens it in the newsletter studio and sends it."

A bot key never sends a newsletter to families by itself. If the owner turns the switch on, this call **asks**. Nothing goes out until an owner opens the newsletter in the studio and approves it there.

The ask needs all of this:

- the action `newsletter.send` on the key,
- `"confirm": true`,
- `"previewHash"` from a preview of the newsletter exactly as it is now,
- `"recipientCount"` equal to the number of people the audience has at that moment.

The answer is `202`:

```json
{
  "queued": false,
  "waitingForApproval": true,
  "requestId": "…",
  "recipientCount": 212,
  "sentToFamilies": false,
  "message": "Nothing was sent. An owner has to approve this exact newsletter in the newsletter studio. If it is changed before that, ask again. GET this newsletter to see where the ask stands."
}
```

The same ask sent again, by a retry, is the same ask. Tell the person that the newsletter waits for an owner.

`GET /{id}` then carries `sendRequest`: `{ "state", "askedAt", "recipientCount", "message" }`.

| `state` | Meaning |
|---|---|
| `waiting` | An owner has not answered. Nothing was sent |
| `approved` | An owner approved it, and it was sent the studio's usual way. `status` is `sending` or `sent` |
| `declined` | An owner said no. Nothing was sent. Do not ask again unless a person says so |
| `changed` | The newsletter was changed after the ask, by the bot or by a person. The ask no longer fits it. Preview again and ask again |
| `closed` | A person scheduled or sent it from the studio themselves |

The approval is for the exact newsletter that was asked about: its side, subject, preview line, blocks, pictures and audience. Any change after the ask needs a new ask and a new approval. No route lets a bot key approve: on the owner's route a key gets `403 bot_cannot_approve`.

An approved newsletter goes through the same path as a person pressing Send: people who unsubscribed are held, each school sends from its own address, emails go out 40 at a time, and the send shows in the studio history under the key's name. A bot cannot schedule.

## Pictures

- JPEG, PNG or WebP, up to 2 MB each. The CRM removes the camera's notes, such as where the photo was taken.
- **Banner:** upload it **1200 pixels wide and 400 to 500 high** (about 3 to 1). It is shown 600 wide, so 1200 keeps it sharp on a phone or a laptop with a sharp screen. Under 600 wide it is stretched and looks soft. Keep it under 300 KB when you can. Use JPEG for a photo.
- Words inside a banner picture should be large, in the middle, and few. On a phone the banner is about 350 wide. Never put the only copy of a date or a price in a picture: some readers see no pictures. Say it in the text too.
- **Other pictures:** upload at twice the width you will show. For `"width": 300`, upload 600 wide.
- `alt` says what the picture shows, in a few words. It is read aloud to people who cannot see it, and shown when pictures are off.
- A picture is named by its `imageId`. An address on another website is refused.
- Every picture is sent inside the email. One banner and one or two more pictures is plenty. Gmail cuts an email short when it gets heavy.

## What looks good here

The CRM adds the logo on top, the school's address and the unsubscribe link at the bottom, a white page and a 600 pixel column. Do not add your own.

- Start with a banner or a level 1 heading. Not both a banner with words in it and a heading that repeats them.
- One idea for each newsletter. One button, with a verb on it: "Save a spot", "See the schedule".
- Short paragraphs, two or three sentences. Use a list for three or more things.
- Bold for the one fact a reader must not miss, such as a date. Not whole paragraphs.
- One font for the whole newsletter. A second one at most, for headings.
- Use `{first}` once, near the top.
- Emoji: one in the subject is friendly. A row of them looks like an advertisement.
- Write the preview line. Without it an inbox shows the first words of the newsletter.
- Under 250 words is read. The first screen matters most.
- Center a heading or a button if you like. Leave paragraphs on the left.
- Write "you" and "we". For a person whose pronouns you do not know, write "they".

## Parts a person made

A person can do things in the studio that the blocks do not cover, such as a table, colored words or a list inside a list. When you read the newsletter, such a part is an `html` block.

- Send an `html` block back exactly as you read it, and it is kept as it is.
- You may move it or leave it out.
- Do not write new `html` blocks when one of the other kinds will do. New HTML is cleaned by the same strict rules as the studio: no scripts, no styles from elsewhere, no forms, and only pictures that were uploaded here.

Reading a newsletter and sending the same blocks back changes nothing in it.

## Limits

| What | Limit |
|---|---|
| Blocks | 80 |
| Subject | 200 characters |
| Preview line | 150 characters |
| A heading | 200 characters |
| A text block | 5,000 characters |
| List items | 30, each up to 1,000 characters |
| Words on a button | 60 characters |
| `alt` | 200 characters |
| Picture width | 40 to 600 pixels |
| Picture file | 2 MB. JPEG, PNG or WebP |
| The whole newsletter | 120,000 characters of HTML |
| One request | 1 MB of JSON |
| Newsletters listed | The 50 changed most recently |
| One key in 24 hours | 40 pictures, 30 new newsletters, 20 tests, 2 approved sends to families, 6 asks to send |

## When something is refused

Every refusal is JSON: `{ "error": { "code": "...", "message": "..." } }`.

When the newsletter itself has problems the code is `bad_newsletter` and there is a list. Each entry says where and what to do:

```json
{
  "error": {
    "code": "bad_newsletter",
    "message": "The newsletter has 2 problems. Fix each one and send it again.",
    "problems": [
      { "at": "blocks[1].width", "problem": "\"width\" is a whole number of pixels from 40 to 600. The email is 600 wide. For a picture as wide as the email, use a banner block." },
      { "at": "blocks[3].text", "problem": "<b> is never closed. Add </b> after the words it is for." }
    ]
  }
}
```

Nothing is saved when there is a problem. Fix every entry and send the whole request again.

| Status | Code | Meaning |
|---|---|---|
| 400 | `bad_newsletter` | See `problems` |
| 400 | `bad_type`, `too_large` | The picture is not a JPEG, PNG or WebP, or is over 2 MB |
| 400 | `phone_not_accepted` | A phone number is in the newsletter |
| 400 | `confirm_required` | A send without `"confirm": true` |
| 400 | `empty_audience` | Nobody in the audience can get the newsletter |
| 401 | `unauthorized` | The key is wrong, expired or revoked |
| 403 | `bot_scope` | The key does not have the action this route needs |
| 403 | `bot_cannot_send` | Sending to families is off |
| 403 | `bot_cannot_approve` | A bot key tried to approve a send. Only an owner does that, in the studio |
| 404 | `not_found` | No newsletter of this key has that id, or a school is not one of the key's |
| 409 | `bot_access_off`, `newsletter_studio_off`, `newsletter_bot_off` | A switch is off |
| 409 | `not_editable` | A person scheduled or sent it |
| 409 | `delivery_off` | Email delivery is off, so no test was sent |
| 409 | `no_test_address` | The key's owner has no address to test with |
| 409 | `preview_required` | Preview the newsletter as it is now, then send its `previewHash` |
| 409 | `audience_changed` | `recipientCount` is not the number of people now |
| 409 | `already_sent` | It was sent or scheduled already |
| 429 | `bot_day_limit` | The key did this as often as it may in 24 hours. The message says which limit |
| 413 | `body_too_large` | The request is over 1 MB, or a picture over 10 MB |

## For the owner

1. Apply `crm/migrations/292_newsletter_agents.sql`. It adds three switches, all off, and one empty text column. It can run twice.
2. Turn on `newsletter_bot` when you want an agent to write drafts. `bot_access` and `newsletter_studio` must be on too.
3. In Settings, Bot access, make a key. Pick its schools. Tick "Prepare message drafts". Tick "Send a newsletter test to the person who made the key" if you want test copies in your own inbox.
4. Give the agent the key and this page.
5. Its drafts show in Messages, Newsletters, for an admin. Open one, finish it and send it yourself.

`newsletter_bot_send` is for a bot that asks you to send. Decided Dec 29, 2026: a bot may send a newsletter to families only with the owner's approval tap. With the switch on and "Ask to send a newsletter to families" ticked on the key:

1. The bot previews its newsletter and asks. Nothing is sent.
2. In Messages, Newsletters, the draft says "a bot asks to send this". Open it. A box at the top says which key asked, when, and how many addresses it goes to now.
3. Read the newsletter. **Approve and send** asks once more on the page, then sends that exact newsletter. **No, do not send** says no.
4. If anything in the newsletter was changed after the bot asked, by you, by someone else or by the bot, the box says so and cannot be approved. Send it yourself with Send, or have the bot ask again.

Only an owner of every school sees the box and can approve. A school lead, an owner login kept to some schools, and a bot key cannot. Every ask, yes and no is on record (`crm_bot_audit`: `bot_newsletter_send_asked`, `bot_newsletter_send`; `audit_log`: `newsletter_bot_send_approved`, `newsletter_bot_send_declined`). No new SQL file is needed for this: the switch from 292 is the only one.

`newsletter_rich_editor` is a separate switch. It gives people the new tools in the studio: drag a corner of a picture, Banner, underline, fonts, numbered lists, emoji and the preview line. A bot's draft looks the same either way.
