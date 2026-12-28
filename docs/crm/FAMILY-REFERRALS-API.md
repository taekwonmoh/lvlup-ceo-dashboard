# Family referral links: what the CRM offers the website

CRM branch `claude/family-referrals` (from `claude/crm-release-5`). Nothing is live.
One switch, `family_referrals`, saved in the CRM database. It is off. Only an owner can turn it on, in the CRM.
There is no Worker setting and no website setting for it.

## Rules for the website

| Rule | |
|---|---|
| Off | Every address below answers `404 {"error":{"code":"not_found","message":"Not found."}}`. Show nothing. Never write "coming soon". |
| Go Ninja only families | Same 404. |
| Wording | Show `title`, `text`, and each friend's `text` as sent. Do not build your own. |
| Other people | The CRM never sends a friend's name, age, school, program, or price. Do not ask for them. |
| Errors | `{"error":{"code","message"}}`. `message` is written for the family. Show it as is. |
| Money | Nothing here charges, credits, or refunds. |

## 1. Is it on? (public, no sign-in)

`GET /v1/public/referral-link`

- On: `200 {"on":true}`
- Off: the 404 above.

It never takes a code and never says whether a code is good, so nobody can use it to look families up.

## 2. The link `https://lvlupma.com/r/CODE` (website middleware)

The website owns this address. The CRM is not asked about the code.

1. A code is letters and digits. Read it without regard to case, `^[A-Za-z0-9]{6,16}$`, then make it capitals. Anything else: go to `/book` with no cookie.
2. Set `lv_ref=CODE; Path=/; Max-Age=7776000; HttpOnly; Secure; SameSite=Lax` (90 days). The last link opened wins.
3. `302` to `/book?ref=CODE`. Keep any `utm_` values. `Cache-Control: no-store`.
4. While the switch is off, `/r/CODE` should act as an address that does not exist (the site's usual 404) and set no cookie. Ask address 1, and keep the answer for up to 5 minutes. If the CRM does not answer, treat it as off.
5. The QR code opens `HTTPS://LVLUPMA.COM/R/CODE`, so match `/r/` and `/R/`.

`/book?ref=CODE` works today and stays as it is.

## 3. Passing the code on

The code goes to the CRM with the form. The name of the field is already fixed by each address:

| Website file | CRM address | Field |
|---|---|---|
| `functions/api/first-class.js` | the free class booking it already calls | `referral` in the tracking values it already passes (`TAGS`) |
| `functions/api/crm-public.js` | `POST /v1/public/trials` | `referralCode` |
| `functions/api/crm-public.js` | `POST /v1/public/enroll` | `referralCode` |
| `functions/api/crm-public.js` | `POST /v1/public/enroll/member` (join form) | `referralCode` |
| the online checkout proxy | `POST /v1/public/enroll/checkout` and `/v1/public/enroll/complete` | `referralCode` |

- Use the form's own value first. If it is empty, use the `lv_ref` cookie.
- The cookie is HttpOnly, so only the function can read it. Do not send it back to the page.
- A wrong, old, or already used code never stops a booking or an enrollment. The CRM saves the booking and says nothing about the code: the answer is the same for a good code, a wrong one, and the family's own. `POST /v1/public/trials` and `POST /v1/public/enroll` no longer send a `referral` field. Do not show a code error.
- Once a family has booked, a later link does not change who sent them. Only staff can.
- While the switch is off, do not read the cookie.

## 4. The family's own card (signed-in member page)

Call through the member proxy, `/api/crm-member/...`. The proxy must allow `POST` for this one address.

### `GET /v1/me/referral-link`

Never makes a code.

```json
{
  "on": true,
  "title": "Give a friend a free class",
  "text": "When a new student joins LVLUP with your link and their first tuition payment goes through, your next tuition payment is free.",
  "payments": 1,
  "canMake": true,
  "link": null,
  "friends": []
}
```

After the family pressed the button:

```json
{
  "on": true,
  "title": "Give a friend a free class",
  "text": "When a new student joins LVLUP with your link and their first tuition payment goes through, your next two tuition payments are free.",
  "payments": 2,
  "canMake": true,
  "link": {
    "code": "ABCDEFGH",
    "url": "https://lvlupma.com/r/ABCDEFGH",
    "show": "lvlupma.com/r/ABCDEFGH",
    "qr": "HTTPS://LVLUPMA.COM/R/ABCDEFGH"
  },
  "friends": [
    { "id": "0f0e…", "step": "placed", "text": "Your tuition on March 1 is free", "on": "2027-03-01" },
    { "id": "51c2…", "step": "booked", "text": "A friend booked a free class", "on": "2027-02-11" }
  ]
}
```

| Field | |
|---|---|
| `payments` | How many tuition payments one new student is worth to this family now: 1 monthly or every 4 weeks, 2 every 2 weeks, 4 every week. `text` already says it. If the family changes how it pays, free payments that are not used yet are worked out again. It is also 1 for a family that pays every 6 months or every year, but then only one month of that payment is free, not all of it. So never write "free payment" from this number. Show `text`. |
| `canMake` | `false` when staff look at the page as the family. Hide **Get my link**. |
| `link` | `null` until the family presses **Get my link**. |
| `link.qr` | What the QR code holds. Capitals keep the code small. Draw it with `members/crm-preview/qr-svg.js`. |
| `friends` | Newest first, 50 at most. |

For a family that pays every 6 months or every year, `text` is: "When a new student joins LVLUP with your link and their first tuition payment goes through, one month of your tuition is free. It comes off your next tuition payment." The website shows it as sent, so it needs no change.

**Who gets the card.** A parent on the account. A student who signs in as themselves gets it only when nobody else is the parent: no parent on the account has an email to sign in with, or the parent on it has the same first and last name as the student. Any other student login gets the 404, because the card says when tuition is due, and that is for parents, like the billing pages. Staff can make and print the link for anybody on the student's profile.

### `POST /v1/me/referral-link`

Body `{}`. Answers `200` with the same body as GET and `link` filled in. Pressing twice gives the same link.
Staff looking at the page as the family get `403`.

### Steps and words

| `step` | `text` |
|---|---|
| `booked` | A friend booked a free class |
| `joined` | A friend joined |
| `earned` | Your free payment is on the way / Your 2 free payments are on the way. Every 6 months or every year: Your free month is on the way |
| `placed` | Your tuition on March 1 is free / Your tuition on March 1 and March 15 is free. Every 6 months or every year: $200 comes off your tuition on March 1 |
| `used` | Used on March 1 / Used on March 1 and March 15 |
| `none` | No reward for this one. Questions? Ask your school. |

The card never says that a friend's payment failed or was refunded.
A referral that staff still have to look at shows as `joined`.
If the email belongs to a family that already had an LVLUP membership, the line stays `booked` for good, the same as for a friend who never enrolls. So nobody can use their link to find out who is a member.

Where two parents each pay a part, both see the same link and the same steps, and no amount: every 6 months or every year it says "Part of your tuition on March 1 is free". A parent who pays nothing of the free payment only sees "Your family earned a free payment", without its day. The free payment is the whole bill's, so neither one is charged for it. Each one gets an email of their own.

The card is for parents. Somebody a parent gave a sign-in to gets `404`, as while the switch is off.

### The card

Buttons, in this order: **Get my link** (only when `link` is `null` and `canMake`), then **Copy**, **Share**, **Show QR code**.
**Share** uses the phone's own share sheet with `url` only.

## 5. The free payment on the family's bill

It is an ordinary tuition credit for the whole payment, so the pages that already show credits need no change to add up:

- Every 6 months or every year: the credit is one month of the bill, and the rest is still charged.
- `GET /v1/me/payment-methods`, in `upcoming.lines[]`: that payment has `kind: "covered"`, `creditCents` equal to the price, nothing to pay, no card fee, and `creditLabel: "Referral: free payment"`. `creditLabel` is `null` on other payments. (There is no separate address for upcoming payments.)
- Billing history: one line, "Referral: free payment", on the day it was used.

## 6. Leave out

- `GET`/`POST /v1/me/referral` and `/v1/me/referral/rewards` are the old bonus-month pages. Stop calling them and remove "Bonus months earned" and "Buddy passes".
- The "Holiday Referral Contest" (`/holiday-referral`, `functions/api/holiday-referral.js`) is separate and does not change. It does not use this link or this cookie.

## 7. Order of release

1. CRM database change 256. 2. CRM Worker. 3. Website. 4. An owner turns the switch on.
The website can go out while the switch is off: it shows nothing.
