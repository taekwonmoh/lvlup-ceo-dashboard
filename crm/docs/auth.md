# CRM Worker — Production Auth Posture

**Status: this file documents behavior that now ships in code.** The `inf-auth`
change wired real Firebase ID-token verification into the live Worker request path,
hard-locked the local/sandbox-token escape hatch behind `CRM_ALLOW_LOCAL_TOKENS`, and
confirmed every sensitive route authorizes on the server from the verified identity.
It provisions nothing and sets no secret — the owner still configures Firebase (see
[§ What the owner configures](#what-the-owner-configures-in-firebase)).

Env/secret placement is **not** repeated here — it lives in
[`secrets-and-env.md`](secrets-and-env.md). The prod deploy sequence and smoke test
live in [`deploy-runbook.md`](deploy-runbook.md). This file is the *auth model*.

---

## 1. The gap this closed

Before this change, the Worker's single auth entry point (`actorFrom` in
`worker/src/routes.ts`) threw `401` unconditionally whenever `CRM_ALLOW_LOCAL_TOKENS`
was not `"1"`. Production runs with `CRM_ALLOW_LOCAL_TOKENS=0`, so **nobody could
authenticate at all**, and `verifyFirebaseIdToken` (`src/firebase-auth.ts`) — which
does correct RS256 + `aud`/`iss`/`exp`/`email_verified` checks — was called by *no
live code path*. Nothing fetched Google's signing certs, so a real Firebase token
could not have been verified even if the path had existed.

Now, with local tokens off, the Worker verifies the bearer as a Firebase ID token
end-to-end against Google's public certs and maps its signed claims to an actor.

---

## 2. How a request is authenticated

```
Authorization: Bearer <token>
        │
        ▼
actorFrom(authorization, tokenSecret, allowLocalTokens, verifyFirebase)   (worker/src/routes.ts)
        │
        ├─ CRM_ALLOW_LOCAL_TOKENS=1  (dev / preview ONLY)
        │     └─ verifyToken(token, CRM_TOKEN_SECRET)   → local HMAC session (src/auth.ts)
        │
        └─ CRM_ALLOW_LOCAL_TOKENS=0  (production default)
              └─ verifyFirebase(token)                  → real Firebase ID token
                    ├─ firebaseTokenKid(token): must be a 3-part RS256 JWT, else 401 (no network)
                    ├─ certProvider.getCerts(kid)       → Google x509 certs, cached (see §3)
                    ├─ verifyFirebaseIdToken(...)        → RS256 sig + aud/iss/exp/email_verified
                    └─ firebaseActor(claims)             → Actor from signed custom claims (§4)
                          └─ lookupParentByEmail(verified email) attaches familyIds
                             Staff and admin keep their role and schools.
```

The two modes never overlap. A local HMAC token is `payload.sig` (two parts) and is
not a valid Firebase JWT, so when the flag is off it is rejected **before any network
fetch** — a forged or leaked local token can never be accepted in production. A
Firebase RS256 JWT is likewise never accepted by the HMAC path. If the flag is off
and no verifier is wired (e.g. `FIREBASE_PROJECT_ID` unset), every protected request
is denied.

**Audience / issuer.** `verifyFirebaseIdToken` requires `aud === FIREBASE_PROJECT_ID`
and `iss === https://securetoken.google.com/<FIREBASE_PROJECT_ID>` (`lvlup-members-app`
— the same Firebase project as the staff dashboard), rejects a token with
`email_verified === false` or no `email`, and enforces `exp`. These are checked
*after* the RS256 signature verifies against the matching cert.

---

## 3. Firebase signing certs (fetch + cache)

`worker/src/firebase-certs.ts` adds the piece that was missing:

- **Fetch.** `createGoogleCertProvider` GETs Google's public x509 certs from
  `https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com`.
  This endpoint returns **X.509 certificates**, not raw public keys, so the provider
  extracts each certificate's SubjectPublicKeyInfo and hands `verifyFirebaseIdToken`
  an SPKI public-key PEM (`spkiPemFromX509`, a dependency-free DER walk — works
  identically in workerd and Node). Only Google's **public** certs are fetched; no
  secret or service-account credential is involved.
- **Cache.** Certs are cached **in-isolate** (one cache per Worker isolate, reused
  across the requests it serves) with a lifetime taken from the response
  `Cache-Control: max-age`. The cache is a plain closure variable — no KV, no secret,
  nothing persisted to disk.
- **Refetch.** A `kid` the cache does not know (key rotation) forces exactly one
  refetch before the token is rejected; an expired cache refetches on the next use.
- **Resilience.** If a refetch fails (network blip, Google 5xx) and certs are already
  cached, the last good certs are served rather than locking every user out; with no
  cache yet, sign-in returns `503 auth_unavailable`.

Tests inject a static cert provider / stubbed `fetch`, so the suite is network-free
(`test/firebase-auth.test.ts`).

---

## 4. Role / scope model, and where it is enforced

The verified token yields an **`Actor`** (`src/auth.ts`): `role`
(`admin|staff|guardian|member`), `email`, `locationIds`, `canFinance`, and a
`platformRole` (`owner|school_lead|front_desk|coach|ops|family`, `src/scope.ts`).

**Role and scope come only from Google-signed custom claims on the token** — never
from any request body or query field. The Worker holds no Firebase admin credential
and does not read the Realtime DB; the signed token *is* the identity record.
`firebaseActor` (`src/firebase-identity.ts`) reads a single nested custom claim:

```jsonc
// Firebase custom claims on a staff user:
"crm": {
  "role": "admin" | "staff",                 // REQUIRED for any staff access
  "platformRole": "owner" | "school_lead" | "front_desk" | "coach" | "ops",  // optional
  "schools": ["waunakee", "verona"],         // canonical loc ids; omit/empty = all (admin/owner)
  "finance": true                            // optional; unlocks finance/GymDesk. admins always pass
}
```

Mapping rules (all validated server-side):
- `role` must be exactly `"admin"` or `"staff"`; anything else (or a missing `crm`
  claim) yields a **most-restrictive** actor — `role: "member"`, no schools, no
  finance, empty `familyIds`, `memberId: null` — so a random signed-in Google
  account is authenticated but passes **no** staff gate.
- **Parked test copy only.** When `CRM_PARKED` is exactly `"1"`, a
  signature-verified token whose `email_verified` claim is boolean `true` and
  whose email is in `CRM_PARKED_ALLOWLIST` is an admin on that copy, even with
  no `crm` claim. The Worker does not write Firebase. Any other value of
  `CRM_PARKED`, including unset, does not grant this. Everyone else on a
  parked copy is still refused.
- After the staff claim or `staff_users` row is applied, the verified email is
  looked up in `guardians` (primary and secondary) and `members`. A guardian
  row with no staff role becomes `role: "guardian"` with that household's
  `familyIds`. A staff or admin login keeps that role, schools, and switches,
  and still receives those `familyIds` so the Members Portal can show only
  their own children. One matching member row also sets `memberId`. No matching
  row leaves `familyIds` empty. Parents do not need a custom claim, and this
  lookup does not write Firebase.
- `GET /v1/members` from Staff CRM (`scope=staff`, or Origin/Referer
  `staff.lvlupma.com`) returns the staff roster, including All Schools with no
  `locationId`. The same path from the Members Portal returns only the
  caller's `familyIds` members when that login is a parent.
- `platformRole` is honored only if it is a known non-`family` platform role, else it
  is derived (`admin → owner`, `staff → school_lead`).
- `schools` entries are filtered to the six canonical ids
  (`waunakee, eastmad, verona, deforest, goninjaW, goninjaV`); unknown ids are
  dropped. A `staff` login is confined to its listed schools; `admin` sees all by role.
- `finance` unlocks finance routes only when it is boolean `true`; `admin` always
  passes `assertFinance` regardless.

**Server-side enforcement (audited, not just client gating).** Every protected branch
in `worker/src/routes.ts` and every handler it calls authorizes from this `actor`:
`assertStaff` / `assertFinance` (`src/auth.ts`), `canSeeLocation` / `canSeeFamily`,
`scopeAllowed` (`src/financials.ts`), and `platformRoleOf(actor)` / `actor.canFinance`
(`src/platform-api.ts`, `src/comms-routes.ts`, `src/growth-routes.ts`,
`src/qbo-export-routes.ts`, `src/profile-routes.ts`). Spot-checked sensitive surfaces:

| Surface | Server-side gate |
|---|---|
| `GET /v1/financials/summary`, `…/reports/*` | `assertFinance(actor)` + `scopeAllowed(actor, scope)` → 403 outside the login's schools |
| `GET /v1/members?locationId=` and `/v1/members/:id` | `assertStaff` + `canSeeLocation` / `canSeeFamily`; a member sees only its own record |
| Finance writes in `platform-api.ts` (e.g. charge attempt, payment profiles) | `role !== 'owner' && !actor.canFinance → 403` |
| QuickBooks export (`qbo-export-routes.ts`) | `assertFinance(actor)` |
| Promo create / imports / schedule / tasks | `assertStaff(actor)` |
| Reports scoped to schools (`scheduled-tuition`) | results filtered to `actor.locationIds`; a cross-school request → 403 |

No route trusts a client-supplied `role`, `canFinance`, or scope for an authorization
decision. The two places that read a role/location *from the request* use them as
data under an existing actor gate, not as authority: `replaceLocationAccess`
(`billing-wave2.ts`, `requireStaff` first, then validates the posted school ids as a
membership's allowed-schools list) and the productivity planner's `?role=` (a
recommendation parameter under `assertStaff`). Both were reviewed and left as-is.

---

## 5. What the owner configures in Firebase

Nothing in this repo provisions Firebase. For production sign-in to work:

1. **Keep `FIREBASE_PROJECT_ID = lvlup-members-app`** in `worker/wrangler.jsonc`
   `vars` (public identifier, already present). The staff dashboard and this CRM
   share one Firebase project, so the same Google sign-in issues tokens for both.
2. **Keep `CRM_ALLOW_LOCAL_TOKENS = 0`** in production `vars`. `1` disables Firebase
   verification and lets anyone mint a session — dev/preview only.
3. **Grant staff access by setting the `crm` custom claim** on each staff user, with
   the Firebase Admin SDK (run once from a trusted environment, not from the Worker):
   ```js
   // role/platformRole/schools/finance per §4; mirror the dashboard's staff/{email} tier
   await admin.auth().setCustomUserClaims(uid, {
     crm: { role: 'staff', platformRole: 'school_lead', schools: ['waunakee'], finance: false },
   });
   ```
   The user must obtain a fresh ID token (re-sign-in or token refresh) for a new claim
   to take effect. A user with **no** `crm` claim is not a staff login. If that
   verified email is a guardian or member in the CRM, family access comes from
   the directory lookup above. This repo does not set custom claims.
4. **No Worker secret is required for auth.** Verification uses only Google's public
   certs. There is no Firebase service-account key in the Worker; if one is ever
   introduced it becomes a `wrangler secret put` value and must never be committed
   (see `secrets-and-env.md` § (b) and § Firebase config).

**Smoke test** (`deploy-runbook.md` § 3): `GET /v1/me` with no bearer → `401`
(route live, auth enforced). With a valid staff ID token → `200` and the actor JSON.

---

## 6. Safety notes

- No feature flag is changed by this work; `CRM_ALLOW_LOCAL_TOKENS` stays `0` and
  `FIREBASE_PROJECT_ID` stays `lvlup-members-app` in `vars`.
- The Worker fetching Google's **public** certs at runtime is expected and carries no
  secret.
- Tokens and secrets are never logged. Auth failures surface the generic
  `Sign in required.` / `auth_unavailable` messages and pass through the existing
  response redaction (`secrets-and-env.md` § No-leak audit).
