# Message center

Staff CRM, **Messages**. Shows every text and email in and out, by school, and lets staff answer.

- **All messages**: newest first, filtered by school, text or email, and in or out. `GET /v1/messages/history`. Automatic messages show only what kind they were, because their text can hold a private link. Sign-in codes are left out.
- **Conversations**: one per phone or email at a school, not one per family. A reply goes only to the address that wrote, so parents in two homes do not see each other's messages. `src/conversations.ts`.
- **Unread**: shared by everyone at the school. Opening a conversation marks it read.
- **No school yet**: the sender is not on file. Owners see it and choose a school. Later messages follow.
- Replies follow the same rules as other staff messages: quiet hours, opt-outs, and the delivery switches.
- **Send anyway**: a text reply is refused from 9 PM to 8 AM. An owner sees **Send anyway** after that refusal, only for a number that texted that school in the last 24 hours and has not opted out. A second press on the page, which names who gets it, sends that one text now. The server checks the login and the last text again on that call (`afterHours: true` on the reply). Opt-outs, the delivery switches and test mode still apply. New Message, lists, events, automations and scheduled sends are never affected. The audit log (`staff_message_after_hours`) and the send log row (`afterHours`) keep who did it.

Migration `169_message_center.sql` must run before the API that uses it is deployed.

## Turn on incoming texts

In Twilio, open each Messaging Service (LVLUP and Go Ninja), then **Integration**, and set incoming messages to send a webhook (POST) to:

`https://lvlup-crm-api-prod.mike-moh.workers.dev/v1/webhooks/twilio-inbound`

A keyword counts as an opt-out only when it is the whole message ("Stop", "Cancel."), or STOP or UNSUBSCRIBE with a polite word ("stop please"). "Cancel his class today" is an ordinary message.

## Turn on incoming email

Off until both `INBOUND_EMAIL_DOMAIN` and `RESEND_WEBHOOK_SECRET` are set. Until then replies go only to the school's own inbox, as before.

1. In Resend, add a **subdomain** for receiving, such as `reply.lvlupma.com`, and add the MX record it shows. Do not change the MX record of the main domain. That is where the school inboxes get their mail.
2. In Resend, add a webhook for `email.received` to `https://lvlup-crm-api-prod.mike-moh.workers.dev/v1/webhooks/resend-inbound`.
3. Store its signing secret as `RESEND_WEBHOOK_SECRET`. `RESEND_API_KEY` must be a full-access key, because a sending-only key cannot read incoming mail.
4. Set `INBOUND_EMAIL_DOMAIN` to the subdomain.

After that, a reply goes to the school inbox and to the CRM. Email that staff write directly in Gmail does not appear here.
