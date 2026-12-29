# OIDC Module

This module makes Appstrate an OAuth 2.1 / OpenID Connect authorization server. Applications use it to sign in the end-users of a space, or the members of an organization, and receive Bearer JWTs the API accepts. The `appstrate` CLI and MCP clients sign in through it too.

| You want to                                  | Read                                                                                                           |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Add "Sign in with Appstrate" to an app       | [Enabling OAuth for a space](#enabling-oauth-for-a-space), [Satellite example](#satellite-integration-example) |
| Sign in an admin dashboard at instance level | [Instance-level satellite clients](#instance-level-satellite-clients-via-oidc_instance_clients)                |
| Find a route, its permission or its limit    | [Routes](#routes), [Rate limits](#rate-limits)                                                                 |
| Understand who a token stands for            | [Audience isolation](#audience-isolation-userrealm), [Auth strategy](#auth-strategy-contributed)               |
| Run it in production                         | [Production deployment checklist](#production-deployment-checklist)                                            |

The user-facing guide is [Embedded sign-in](https://docs.appstrate.com/features/embedded-sign-in).

## Purpose

An embedding app delegates end-user authentication to Appstrate with the Authorization Code + PKCE flow. The access token is an ES256-signed JWT carrying `sub` (Better Auth user id), `end_user_id` and `space_id`, accepted as `Authorization: Bearer ey…` on core routes. The auth strategy sets `endUser`, so core's strict end-user run-visibility filter applies.

## Tables

The tables are defined in the core schema (`packages/db/src/schema/`), like every module's.

| Table                    | Purpose                                                                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jwks`                   | ES256 keypair storage for the Better Auth `jwt` plugin (see [Security notes](#security-notes)).                                                       |
| `oauth_clients`          | Registered OAuth clients: a `level` plus the org or space it is pinned to. SHA-256-hashed `client_secret` at rest.                                    |
| `oauth_access_tokens`    | Access-token tracking table used by `@better-auth/oauth-provider` at token exchange + introspection time.                                             |
| `oauth_refresh_tokens`   | Refresh-token tracking table used by `@better-auth/oauth-provider` for `grant_type=refresh_token`.                                                    |
| `oauth_consents`         | Per-user consent grants written by `/api/auth/oauth2/consent` on accept.                                                                              |
| `oidc_end_user_profiles` | Shadow table linking `end_users.id` ↔ Better Auth `user.id` + `active` / `suspended` status                                                           |
| `space_smtp_configs`     | Per-space SMTP credentials for `level=space` OIDC flows (verification, magic-link, reset-password). Password AES-256-GCM encrypted.                   |
| `space_social_providers` | Per-space Google/GitHub OAuth App credentials for `level=space` OIDC flows. Client secret AES-256-GCM encrypted. Composite PK `(space_id, provider)`. |

The core `end_users` table is NEVER modified by this module — all OIDC-specific fields live on the shadow table. Core runs filtering continues to strict-filter by `end_users.id` alone.

### The `oidc_end_user_profiles` shadow table

Core's `end_users` table has zero OIDC vocabulary by design (no `authUserId`, no `emailVerified`, no OIDC status). Every OIDC-specific field the module needs to track about an end-user lives on this shadow table, keyed by `end_user_id`:

```
oidc_end_user_profiles
  end_user_id     text PK / FK → end_users.id
  auth_user_id    text? FK → user.id (Better Auth)   -- nullable: API-created end-users have no auth identity yet
  status          enum("active", "suspended")
  email_verified  boolean                              -- tracks whether the auth identity verified the email
  created_at      timestamp
  updated_at      timestamp
```

### Three-step link-or-create (`resolveOrCreateEndUser`)

When an end-user authenticates via the OIDC flow, the module resolves the space-scoped `end_users` row in three ordered steps:

1. **Linked** — INNER JOIN `end_users ⋈ oidc_end_user_profiles` on `auth_user_id` + `spaceId`. If a profile already links this Better Auth identity to an end-user in this space, return it. Single SELECT, idempotent.
2. **Adopt by verified email** — If the auth identity's email is **strictly** verified (`emailVerified === true`), look for an API-created `end_users` row in this space with the same email and no profile row yet (or a profile row with `auth_user_id IS NULL`). If found, link it via `linkProfileAtomic()` (upsert with `WHERE auth_user_id IS NULL`, so only one caller wins the race; the loser falls back to step 1 on the next call).
3. **Create fresh** — Gated by the client's `allowSignup` policy. When `false` (secure-by-default), throws `SpaceSignupClosedError` and the token mint fails with an OAuth `access_denied` — admins must pre-create the end-user via `POST /api/end-users` first. When `true`, inserts a new `end_users` row + companion `oidc_end_user_profiles` row in a single `db.transaction()` so the shadow row can never be missing. On unique-index violation (another concurrent sign-in committed first), retry from step 1.

### `UnverifiedEmailConflictError`

Thrown in step 2 when an `end_users` row with the same email already exists in the space **and** the authenticating identity has not strictly verified the email address. Rather than silently create a duplicate or adopt the row (either would enable account takeover when SMTP verification is disabled), the module refuses and propagates the error all the way up to the access-token claim extension in `auth/plugins.ts` → the plugin's `/oauth2/consent` endpoint → the module's consent handler, which catches it and renders an FR error page asking the user to verify their email before logging in. Unverified-email attempts therefore fail loudly at the edge, never at a later scoped request.

### `SpaceSignupClosedError`

Thrown in step 3 when the client's `allowSignup` is `false` and no existing `end_users` row can be linked/adopted. Same propagation path as `UnverifiedEmailConflictError`: bubbles up through the access-token claim extension and is caught by the consent handler to render an FR "contact your administrator" page. Mirrors the Auth0 "Disable Sign-Ups" / Keycloak "User Registration: off" / Okta JIT-off posture — secure-by-default for every new space client; opt in explicitly by setting `allowSignup: true` at create/update time when JIT provisioning is desired.

## Audience isolation (`user.realm`)

Appstrate shares a single Better Auth `user` table across audiences — platform operators (dashboard signup, org invitations, `level: "instance"` + `level: "org"` clients) AND end-users of third-party spaces (`level: "space"` clients). Without a discriminator, a BA cookie session minted via the OIDC end-user flow would be indistinguishable from a platform session at the middleware layer — one logged-in end-user of space A would also have access to `/api/orgs`, `/api/agents`, etc. on the Appstrate platform itself.

The `user.realm` column (declared in `packages/db/src/schema/auth.ts`, created by `packages/db/drizzle/0000_init.sql`) tags every BA row with its intended audience:

- `"platform"` — dashboard users, org members, instance/org-level OIDC clients. Default for any signup whose transaction is bound to no `space`-level client.
- `"end_user:<spaceId>"` — end-user of the named space. Assigned by the OIDC module's realm resolver (`services/oidc-realm-resolver.ts`) during `user.create.before` when the in-flight signup's transaction is bound to a `space`-level client.

### Assignment — BA `user.create.before` hook

The module's `init()` installs the resolver via `setRealmResolver()` in `packages/db/src/auth.ts`. At user creation time, BA calls the hook with the request headers; the resolver:

1. Resolves the OAuth client the signup's transaction is bound to (`resolvePendingClientBinding`, same plumbing as `oidcBeforeSignupGuard`): the OAuth `state` on the social callback, the token binding on magic-link verify, the server-written `oidc_pending_client` header on the in-process register and magic-link paths.
2. Looks up the client's signup policy via `loadClientSignupPolicy`.
3. Returns `"end_user:<spaceId>"` when the client is `level: "space"`, `"platform"` for no binding or an org/instance client, and refuses (`oidc_realm_unresolved`) an incoherent binding or an unknown client.

The resulting realm is written into `user.realm` before the row is inserted. Production flows never need to update `realm` after creation — the audience is fixed at signup.

### Enforcement — two guards in defense-in-depth

1. **Request-time realm guard** (`middleware/realm-guard.ts`, wired in `lib/auth-pipeline.ts`). Runs after BA's cookie-session auth. For cookie sessions (`authMethod === "session"`), the pipeline reads `user.realm` via one indexed PK lookup and sets it on `c.sessionRealm`. The guard then rejects any cookie session whose realm is not `"platform"` when the request targets platform routes — except `/api/auth/*` (BA's own endpoints for sign-out, email change, etc.). The OIDC entry pages under `/api/oauth/*` are public paths and never reach the guard; the OAuth client administration (`/api/oauth/clients*`, `/api/oauth/scopes`) does, and is refused like any platform route. Returns 403 `problem+json`. The same question is asked where the pipeline is not in the way: by both writers of `organization_members` (`isPlatformAccount`, `@appstrate/db/provision-org`: `provisionMember` answers `403 not_a_platform_account` on an invitation accept or an OIDC auto-join), by the SSE cookie branch (`routes/realtime.ts`), and by Better Auth's magic-link verify and social callback, which neither sign in nor link an identity to an account outside the transaction's realm (`assertSignInAudience`, `packages/db/src/auth.ts`). Better Auth's ID-token sign-in (`POST /api/auth/sign-in/social` with `idToken`) is not covered: no hosted page or dashboard flow uses it.

2. **Token-mint realm guard** (`auth/plugins.ts::assertUserRealm`). Runs inside each claim builder (`buildInstanceLevelClaims`, `buildOrgLevelClaims`, `buildSpaceLevelClaims`) at `/oauth2/token` exchange:
   - Instance + org builders require `realm === "platform"` — end-user sessions cannot mint dashboard tokens.
   - Space builder requires `realm === "end_user:<spaceId>"` with an exact match against the client's `referencedSpaceId` — a platform admin cannot mint an end-user token for their own space, and an end-user of space A cannot mint a token for space B.

   Mismatches throw RFC 6749 `access_denied` with a short description, so satellites render a clean "use an account provisioned for this audience" page instead of a generic 500.

Non-cookie auth methods (Bearer API key, OIDC JWT auth strategies) are untouched by the request-time guard — API keys carry their own `spaceId` scope and JWTs set `endUser` context explicitly.

### Design trade-off — single user table, global unique email

`user.email` stays globally unique, not composite `(email, realm)`. Consequence: **one email can only exist in one realm**. A platform admin cannot be an end-user of their own space without signing up with a different email, and an end-user of space A cannot become an end-user of space B with the same email. This matches the Clerk / Auth0 / Keycloak "separate user pool per audience" posture, implemented at the space layer rather than via multiple tables. The alternative (composite unique) would require patching BA's email-based sign-in lookup to be realm-aware, which Better Auth's adapter does not support.

### Test coverage

`test/integration/routes/realm-isolation.test.ts` covers the default-platform assignment, platform session accepted on `/api/orgs`, end-user session rejected with 403 on `/api/orgs`, end-user session accepted on the `/api/oauth/*` entry pages and refused on the client administration, on an invitation accept, on an org-level auto-join and on the SSE cookie branch, session-realm denormalization, plus two token-mint cross-audience rejections (platform user → space client, end-user of space A → space B client). The happy-path space-level flow is covered end-to-end in `test/integration/services/oauth-flows.test.ts`.

## Feature flag

```ts
features: {
  oidc: true;
}
```

The SPA reads `useAppConfig().features.oidc` to show the OAuth client screens.

## Public paths (auth bypass)

`publicPaths` in `index.ts` lists them:

- the hosted pages under `/api/oauth/`: `login`, `register`, `consent`, `logout`, `magic-link`, `magic-link/confirm`, `forgot-password`, `reset-password`;
- their two scripts, `assets/social-sign-in.js` and `assets/login-expiry.js`;
- the device-flow pages `/activate`, `/activate/approve` and `/activate/deny`;
- `/.well-known/openid-configuration` and `/.well-known/oauth-authorization-server`.

The end-user-facing HTML pages (login, register, consent, magic-link, forgot/reset-password, logout) are anonymous — they validate `client_id` against the `oauth_clients` registry before rendering. Any unknown or disabled client id returns 404 before the HTML is assembled. The `/.well-known/openid-configuration` and `/.well-known/oauth-authorization-server` endpoints are served at the HTTP origin root (RFC 5785 / RFC 8414 compliant) — the module router is mounted at `/`, not `/api`, so the module can register any path its routes need. Real-world OIDC client libraries look for discovery at this exact location without applying any path-insertion rules.

## Routing scope

The OIDC admin endpoints (`/api/oauth/clients*`, `/api/oauth/scopes`) are **org-scoped** and gated by the `X-Org-Id` header (same as any other org-scoped core route). They do NOT require `X-Space-Id`: clients are created against a specific `referencedOrgId` (org-level clients) or `referencedSpaceId` (space-level clients) passed in the request body, so the binding is explicit per-call. The OIDC routes are therefore not space-scoped.

End-user-facing routes under `/api/oauth/*` resolve the target space from the `client_id` query parameter, not from a header.

## Routes

| Method           | Path                                         | Permission             | Purpose                                                                                                                                                                                          |
| ---------------- | -------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST             | `/api/oauth/clients`                         | `oauth-clients:write`  | Register a new org- or space-level client. Body requires `level` + `referencedOrgId` or `referencedSpaceId`. Returns plaintext `clientSecret` once.                                              |
| GET              | `/api/oauth/clients`                         | `oauth-clients:read`   | List every client visible to the current org (org-level pinned to the org + space-level pinned to any space the org owns).                                                                       |
| GET              | `/api/oauth/scopes`                          | `oauth-clients:read`   | List the OAuth scopes advertised by this instance (`getAppstrateScopes()`: every scope some client may register). `?level=org\|space`: what a client of that level may register.                 |
| GET              | `/api/oauth/clients/:clientId`               | `oauth-clients:read`   | Get one client (secret hidden).                                                                                                                                                                  |
| PATCH            | `/api/oauth/clients/:clientId`               | `oauth-clients:write`  | Update `redirectUris`, `postLogoutRedirectUris`, `scopes`, `disabled`, `isFirstParty`, `allowSignup`, `signupRole`, `signupSpaceAssignments`. Client `level` and pinned reference are immutable. |
| DELETE           | `/api/oauth/clients/:clientId`               | `oauth-clients:delete` | Delete a client.                                                                                                                                                                                 |
| POST             | `/api/oauth/clients/:clientId/rotate`        | `oauth-clients:write`  | Issue a fresh plaintext secret.                                                                                                                                                                  |
| GET              | `/api/oauth/login`                           | public                 | Server-rendered login form. Validates `client_id`, loads space branding, issues a one-shot CSRF token paired with an httpOnly `oidc_csrf` cookie.                                                |
| POST             | `/api/oauth/login`                           | public                 | Verifies CSRF, calls `auth.api.signInEmail`, redirects to `/api/auth/oauth2/authorize` on success (preserving the signed query string). Per-email limit 5/15 min.                                |
| GET              | `/api/oauth/register`                        | public                 | Server-rendered sign-up form (only available when the client's `allowSignup` policy permits it). Same CSRF contract as login.                                                                    |
| POST             | `/api/oauth/register`                        | public                 | Creates the Better Auth user, fires verification email if SMTP is configured, then forwards to authorize.                                                                                        |
| GET              | `/api/oauth/magic-link`                      | public                 | Server-rendered magic-link request form (enter email → receive one-time sign-in link).                                                                                                           |
| GET, POST        | `/api/oauth/magic-link/confirm`              | public                 | Confirmation step of an emailed magic link: the click on the page is what signs in.                                                                                                              |
| POST             | `/api/oauth/magic-link`                      | public                 | Issues a signed magic-link token, emails it via the `oidc-magic-link` template.                                                                                                                  |
| GET              | `/api/oauth/forgot-password`                 | public                 | Server-rendered "enter your email" form.                                                                                                                                                         |
| POST             | `/api/oauth/forgot-password`                 | public                 | Emails a password-reset token via the `oidc-reset-password` template. Always returns 200 (no user enumeration).                                                                                  |
| GET              | `/api/oauth/reset-password`                  | public                 | Server-rendered new-password form, gated on a valid reset token.                                                                                                                                 |
| POST             | `/api/oauth/reset-password`                  | public                 | Validates the reset token, updates the Better Auth password, redirects to login.                                                                                                                 |
| GET              | `/api/oauth/consent`                         | public                 | Server-rendered consent form with space branding + scope descriptions + CSRF token.                                                                                                              |
| POST             | `/api/oauth/consent`                         | public                 | Verifies CSRF, calls `auth.api.oauth2Consent` (accept/deny), forwards the plugin's redirect response.                                                                                            |
| GET              | `/api/oauth/logout`                          | public                 | Clears the Better Auth session cookie and redirects to one of the client's registered `postLogoutRedirectUris` (OIDC RP-Initiated Logout).                                                       |
| GET              | `/api/oauth/assets/social-sign-in.js`        | public                 | Static JS asset served by the login/register pages to bootstrap provider-specific social sign-in flows.                                                                                          |
| GET              | `/api/oauth/assets/login-expiry.js`          | public                 | Static JS asset of the login pages.                                                                                                                                                              |
| GET, POST        | `/activate`                                  | public                 | Device-flow page where the user enters the code `appstrate login` shows.                                                                                                                         |
| POST             | `/activate/approve`, `/activate/deny`        | public                 | Approve or deny the device. CSRF-checked.                                                                                                                                                        |
| GET              | `/.well-known/openid-configuration`          | public                 | RFC-compliant OIDC discovery document at the HTTP origin root. Proxies `auth.api.getOpenIdConfig`.                                                                                               |
| GET              | `/.well-known/oauth-authorization-server`    | public                 | RFC 8414 authorization server metadata at the HTTP origin root. Proxies `auth.api.getOAuthServerConfig`. Both documents are also served with the `/api/auth` suffix.                             |
| GET, PUT, DELETE | `/api/spaces/:id/smtp-config`                | `space-settings:write` | The space's SMTP server for its sign-in emails.                                                                                                                                                  |
| POST             | `/api/spaces/:id/smtp-config/test`           | `space-settings:write` | Send a test email.                                                                                                                                                                               |
| GET, PUT, DELETE | `/api/spaces/:id/social-providers/:provider` | `space-settings:write` | The space's Google or GitHub OAuth App.                                                                                                                                                          |

Better Auth plugins serve the protocol endpoints, not this module's router: `/api/auth/oauth2/authorize`, `token`, `userinfo`, `introspect` and `revoke`, `/api/auth/jwks`, `/api/auth/device/code`, and the CLI's `/api/auth/cli/token` and `/api/auth/cli/revoke`. They follow RFC 6749, 7009, 7662, 8414 and 8628, and `openapi/paths.ts` documents them. See [Better Auth plugins contributed](#better-auth-plugins-contributed).

`oauth-clients` and `access-grants` are RBAC resources this module contributes through `permissionsContribution()` (`index.ts`).

### Access grants — CLI sessions and MCP client grants

An **access grant** is something a person has let act for them outside the browser. There are two kinds, each kept in its own storage and read through one shape (`services/access-grants.ts`):

| Kind                           | What it is and where it lives                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CLI session** (`crf_…`)      | A refresh-token family of `cli_refresh_tokens`, behind `appstrate login` (RFC 8628 device flow, `auth/cli-plugin.ts`). It acts in every org of its owner.      |
| **MCP client grant** (`mcg_…`) | One per (user, OAuth client, MCP endpoint), `services/mcp-grants.ts`. Tokens in `oauth_refresh_tokens` / `oauth_access_tokens`, state in `oauth_grant_states`. |

A CLI session's head row carries the device metadata (`device_name`, `user_agent`, `created_ip`, `last_used_ip`, `last_used_at`), captured at issuance only, so the row stays a stable identity for the device.

For an MCP grant:

- `oauth_grant_states` holds the revocation watermark, the last issuance (`last_issued_at`) and the last use (`last_used_at`, `last_used_ip`).
- The access token is a JWT verified without a database read. So the `oidc-jwt` strategy checks the watermark on every request bound to an MCP resource, and refuses a JWT issued at or before it: a revocation takes effect on the client's next request, not at token expiry.
- The grant is listed while it holds a live refresh token, or while an access token issued without one may still be valid (one hour). A grant whose org or space is gone is not listed.
- `read_only` says that no live authorization carries `mcp:invoke`, read from the scopes of the refresh tokens. It is `null` for a CLI session, and for a grant with no refresh token: the scopes of an access token issued alone are not recorded.

`accessGrantsPlugin` hooks `/oauth2/token`, where those tokens are issued. Before the request it notes when the authority it presents was established: the code's issuance (`verification.created_at`, found by the code's digest, which is why `storeTokens` is set explicitly to the provider's default) or, for a refresh, the request's start. After the tokens are minted, `admitMcpTokenIssuance` records the issuance and refuses the response with `invalid_grant` when the grant's watermark is at or after that instant: a code given before a revocation, or a refresh that read its token before the revocation deleted it. Issuance, member exit, password change and grant revocation take the same per-user transaction lock before writing OAuth rows. Issuance also withdraws every resource revoked since the authorization from the returned refresh token, including resources other than the JWT audience.

Ending an MCP grant withdraws its endpoint from its tokens and from the user's consent to the client (reconnecting shows the consent screen again), and raises the watermark. One authorization may cover several endpoints (the client listed several `resource`s at `/oauth2/authorize`; each token request then picks one), so a row still covering another endpoint keeps it, and only a row left with none is deleted. Refresh tokens are deleted, never marked revoked: Better Auth takes a revoked refresh token presented again for a stolen one and drops every refresh token of the (client, user) pair, ending the client's grants on other endpoints.

A client that revokes its own refresh token at `/oauth2/revoke` gets it deleted once Better Auth has marked it (`auth/access-grants-plugin.ts`). Refreshing with it again is then a plain refusal, never a family teardown.

- The endpoint searches all token types whatever the client's hint, and keeps the errors for a malformed request.
- A revoke of an invalid token, that one included, answers 200 (RFC 7009 §2.2). The plugin does it: Better Auth's own intended 200 never matches, since it tests `error.name === "BAD_REQUEST"` while its `APIError.name` is `"APIError"`.
- A token Better Auth rotated out is treated as stolen once the 30 s window (`refreshTokenReuseInterval`, `auth/plugins.ts`) has passed. That is upstream's reuse detection; its (client, user) scope is better-auth/better-auth#12154 (fix proposed in #12159).
- Within the window, where MCP clients present one refresh token twice, a matching second presentation after the rotation committed gets the rotation's response again. A truly concurrent one (the replay is stored only once the response is built) or a mismatched one gets `invalid_grant`.

Three triggers of that teardown remain upstream's: `/oauth2/revoke` of a rotated-out token (Better Auth checks `revoked` first), a concurrent refresh between Better Auth's mark at `/oauth2/revoke` and the plugin's delete, and the refresh tokens without `offline_access` that Better Auth marks at sign-out (`applyBackchannelLogoutPlan`).

| Method | Path                                      | Auth                | Permission             | Purpose                                                                                                                                                                                        |
| ------ | ----------------------------------------- | ------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/auth/access-grants`                 | session only        | —                      | The caller's grants, both kinds. Backs Account › Authorized apps, and the caller's own list on Settings › Me here › Connect an app.                                                            |
| POST   | `/api/auth/access-grants/revoke`          | session only        | —                      | End one grant by `{ id }`. CLI reason: `user_revoked`.                                                                                                                                         |
| POST   | `/api/auth/access-grants/revoke-all`      | session only        | —                      | End every grant of the caller. CLI reason: `user_revoked_all`.                                                                                                                                 |
| GET    | `/api/orgs/:orgId/access-grants`          | session, user token | `access-grants:read`   | The grants reaching `orgId` held by its current members: their CLI sessions, and their MCP grants on the org's endpoint or a space the admin can see (another member's personal space is not). |
| DELETE | `/api/orgs/:orgId/access-grants/:grantId` | session, user token | `access-grants:delete` | End one. A CLI session of a member who also belongs to another org is refused (404, `revocable: false` in the list): it serves orgs outside this admin's reach.                                |

The personal routes are Better Auth endpoints, so **only a browser session reaches them** — a leaked API key, or an agent acting through an MCP client, cannot list a person's devices or sign them all out. The org-scoped admin routes are gated by the `access-grants: read | delete` resource the module contributes: granted to owner and admin, and neither API-key-grantable nor end-user-grantable, so an API key never holds it. An MCP grant's revocation is written to its org's audit log (`oauth_grant.revoked`).

A password change or reset revokes every family of the account too (reason `password_changed`), along with its OAuth refresh and access tokens and its device codes, approved or not, and raises the watermark of each of its MCP grants, so an MCP access token already issued is refused from its next request (consents stay): `services/credential-change.ts`, installed at `init()` through `setCredentialChangeHook` and called by core's `endOtherAccessAfterCredentialChange` (`packages/db/src/credential-change.ts`) once the other Better Auth sessions have ended.

## Auth strategy contributed

A single strategy (`oidc-jwt`, `auth/strategy.ts`) matching `Authorization: Bearer ey…` (fast-path rejection on any other prefix). It verifies the JWT against the instance's own key set, refuses a token whose client is unknown, disabled or of another level than its `actor_type`, and dispatches on that claim: `user` (instance client), `dashboard_user` (org client) or `end_user` (space client). For an end-user it looks up the row via `lookupEndUser`, maps OAuth scopes to core RBAC permissions, and emits a full `AuthResolution` with `endUser` in context. Core's strict run-visibility filter then scopes everything to the end-user automatically — no core edit, no RBAC bypass.

An end-user token is refused when:

- the `sub` claim is missing
- the `end_user_id` / `space_id` claims are missing
- the end-user does not exist
- the profile is not `active`
- the `space_id` claim mismatches the end-user's real space (cross-space confusion guard)
- the Better Auth user behind `sub` was deleted

## Better Auth plugins contributed

`betterAuthPlugins()` returns the list built in `auth/plugins.ts`, where each entry says why it is there: the module's own `oidcGuardsPlugin`, `socialOverridePlugin`, `cliTokenPlugin` and `accessGrantsPlugin`, and Better Auth's `jwt`, `bearer`, `deviceAuthorization`, `oauthProvider` and `cimd`. The two that make the authorization server:

- **`jwt`**: configured with ES256 keypair. Populates the module's `jwks` table and serves `/api/auth/jwks` automatically. Required by `@better-auth/oauth-provider` (it throws `jwt_config` at token mint time otherwise).
- **`oauthProvider`**: OAuth 2.1 authorization server. Wires `/api/auth/oauth2/authorize`, `/token`, `/userinfo`, `/revoke`, `/introspect`, plus `/api/auth/.well-known/openid-configuration`. Reads and writes the `oauth_clients`, `oauth_access_tokens`, `oauth_refresh_tokens`, and `oauth_consents` tables — which live in the **core schema** (`packages/db/src/schema/oidc.ts`) and are resolved by the Better Auth Drizzle adapter from the barrel at boot.

Plugin configuration highlights:

- `loginPage: "/api/oauth/login"` + `consentPage: "/api/oauth/consent"` — Better Auth redirects unauthenticated authorize attempts here with a signed query string, and the module's POST handlers orchestrate the rest.
- `scopes` — every scope some client may register (`getAppstrateScopes()`, `auth/scopes.ts`), which discovery advertises. What a given client may register is the catalogue of its kind, next to it in the same file. The OIDC module uses core `Permission` strings directly as OAuth scope values — there is no translation layer: the scope `agents:run` grants the `agents:run` permission verbatim. Permissions no API key can hold remain unrequestable.
- `storeClientSecret` — custom `hash` + `verify` functions matching the module's `oauth-admin` service (SHA-256 hex) so secrets created by the admin API verify correctly at token exchange.
- `extensions[].claims.accessToken` — the access-token claim extension. On every access token mint (including refresh), calls `resolveOrCreateEndUser()` with the Better Auth user + the resolved client's `referencedSpaceId`, then injects `end_user_id`, `space_id` and `org_id` as claims. Registered as an extension rather than through the plugin's `customAccessTokenClaims` hook because an extension is handed the resolved `oauth_clients` row, so the level dispatch reads a platform column instead of the provider-owned `metadata` JSON a registration body may set. The OIDC auth strategy then picks these up from the Bearer JWT and sets `endUser` context for every subsequent core request. `UnverifiedEmailConflictError` propagates as a token-issuance failure so unverified-email attempts fail loudly instead of silently taking over an existing row.
- `customUserInfoClaims` — surfaces the same identity claims on the `/userinfo` endpoint so satellites can read them without decoding the JWT.

## Services

| Service                                                                                                            | Purpose                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resolveOrCreateEndUser`                                                                                           | Three-step link-or-create: already-linked → verified-email adopt → fresh insert + profile row. Throws `UnverifiedEmailConflictError` when an unverified email would silently take over an existing row.                                                                                                                                                                                    |
| `lookupEndUser`                                                                                                    | LEFT-JOIN read used by the auth strategy to resolve `end_user_id` → `{ spaceId, orgId, email, name, status }`.                                                                                                                                                                                                                                                                             |
| `verifyEndUserAccessToken`                                                                                         | Pure ES256 JWT verification via `jose` + remote JWKS. Issuer/audience/expiry/signature checks, never throws — returns `null` on any failure.                                                                                                                                                                                                                                               |
| `scopesToPermissions`                                                                                              | OAuth scope → core `Permission` set filter, polymorphic on `actor_type`. Identity scopes (`openid`/`profile`/`email`/`offline_access`) drop silently; on an end-user token the values in `getEndUserAllowedScopes()` (e.g. `agents:run`, `runs:read`) pass through verbatim; on a dashboard token the ceiling is the subject's live org role. Everything else is dropped with a debug log. |
| `listClientsForOrgAndApps` / `getClient` / `createClient` / `updateClient` / `deleteClient` / `rotateClientSecret` | OAuth client CRUD (`oauth-admin.ts`, direct DB). Client secrets generated as 32 random bytes base64url-encoded, hashed SHA-256 at rest.                                                                                                                                                                                                                                                    |

## Pages

`pages/html.ts` provides a zero-dependency XSS-safe tagged template. Every dynamic value interpolated into `html\`…\``is escaped unless wrapped in a`RawHtml` instance — making it impossible to inject raw HTML by accident.

`pages/login.ts` and `pages/consent.ts` render the public-facing forms. Login accepts an optional `error` banner + prefilled `email`; consent shows French-localized descriptions for the identity scopes (`openid`/`profile`/`email`/`offline_access`) and for every scope in the vocabulary, and falls back to the raw scope name (escaped) for anything else. `test/unit/oauth-scope-labels.test.ts` fails when a vocabulary entry has no description.

### Per-space branding

Both pages accept a `branding: ResolvedSpaceBranding` prop, loaded at request time via `services/branding.ts → resolveSpaceBranding(spaceId)`. The helper reads `spaces.settings.branding` and validates it against the module-owned `SpaceBrandingSchema` (a `.strict()` Zod object). `spaces.settings` is returned verbatim by the spaces routes, so the stored keys are wire keys — snake_case (CASING_CONVENTIONS 4g). Stored shape:

```ts
{
  name?: string;           // Display name (defaults to spaces.name)
  logo_url?: string;       // Header logo — must be a public https:// URL (SSRF-blocked hosts rejected)
  primary_color?: string;  // Hex #RRGGBB, defaults to #4f46e5
  accent_color?: string;   // Hex #RRGGBB, defaults to primary_color, then #4338ca
  support_email?: string;
  from_name?: string;      // Email sender display name (defaults to name, then spaces.name)
}
```

Validation happens at resolve time and never throws: a missing, malformed, or unknown-key branding object (e.g. a camelCase `logoUrl`) is rejected as a whole, logged at `warn`, and replaced with the defaults above. The resolved `ResolvedSpaceBranding` passed to the pages is an internal TS type (camelCase, every field populated). The shell header, button colors, and `<title>` tags all reflect it.

## Which scopes a client may register, and when an edit applies

| Client                      | Acts for    | Catalogue (`auth/scopes.ts`), on top of the identity scopes                                                                                                |
| --------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org`, `instance`           | a member    | what an API key can hold, less `oauth-clients:*` (it could widen its own registration) and `spaces:write` (its routes take a person's own credential only) |
| `space`                     | an end-user | what an end-user can hold, less `llm-proxy:call` (the LLM proxy takes no end-user token). `scopesToPermissions` keeps the same list                        |
| self-registered (DCR, CIMD) | a member    | `mcp:read`, `mcp:invoke`                                                                                                                                   |

A scope is a ceiling, never a grant: a member's token is capped by their live role. The token of an `instance` client is the exception. Outside an MCP resource it is the person themselves, with every right they hold (`resolveInstanceUser`): its scopes describe what the app asks for and restrict nothing, which the consent page says.

An edit to `scopes` decides the next authorization:

- **Tokens already issued** keep their scopes until they expire. A refresh token that holds a scope removed since is refused with `invalid_scope`: the person signs in again.
- **A request that names no `scope`** takes every scope of the client.
- **A scope added to a client that asks for consent** shows the consent screen again to each person, since their stored consent lacks it.
- **A scope added to a first-party client** (`skipConsent`) is granted without a word at the next authorization that requests it. With a live session, that is a redirect with nothing on screen. The client form says so next to the setting.

## Enabling OAuth for a space

**Admin UI:** with the space selected, **Space › End users** in the Studio sidebar, **SSO** tab, "New client". Captures the name + redirect URIs; displays `clientId` + `clientSecret` exactly once. Subsequent operations (rotate secret, disable, delete, update URIs) happen through the same tab.

**Headless:** `POST /api/oauth/clients` with an admin API key carrying `oauth-clients:write` and the `X-Org-Id` header set. The body is a discriminated union on `level`:

```jsonc
// space-level client (end-users of an embedded app)
{
  "level": "space",
  "name": "Mobile app",
  "redirectUris": ["https://mobile.example.com/callback"],
  "referencedSpaceId": "spc_…",
  "scopes": ["openid", "profile", "email", "offline_access", "runs:read"],
  "isFirstParty": false,
  "allowSignup": false
}

// org-level client (dashboard users of a specific org)
{
  "level": "org",
  "name": "Admin dashboard",
  "redirectUris": ["https://admin.example.com/callback"],
  "postLogoutRedirectUris": ["https://admin.example.com"],
  "referencedOrgId": "org_…",
  "scopes": ["openid", "profile", "email", "offline_access"],
  "allowSignup": false,
  "signupRole": "member"
}
```

The plaintext `clientSecret` is returned exactly once on create and on `POST /:clientId/rotate`.

Organization clients may configure `signupSpaceAssignments`, an array of `{ "spaceId": "spc_…", "preset_role": "viewer" }` or `{ "spaceId": "spc_…", "custom_role_id": "srl_…" }`. References must belong to the client's organization. Guest signup requires at least one assignment (even with signup disabled), admins require an empty list, and members may have explicit grants. Other client levels cannot set these org grants.

The first org signup applies membership and space grants in one transaction. An assignment whose space or custom role was deleted rejects new signup with a configuration error and leaves no partial membership; repair the client's assignment list in the admin UI. Existing members authenticate with their current memberships and receive no repeat grants, even if the configured policy is stale.

`oauth-clients:write` is full organization-level client administration, including redirects, secrets and signup policy. It is intentionally available to admin-created API keys for headless administration. A key's space pin does not narrow this organization-level permission.

## Instance-level satellite clients via `OIDC_INSTANCE_CLIENTS`

Instance-level clients power **satellite apps that share the Appstrate login at the instance level** — typically an admin dashboard, a second-party web app, or any trusted confidential client that needs to let a user pick their org at runtime (via `X-Org-Id`, same contract as the platform SPA). These clients are intentionally NOT exposable through an HTTP admin endpoint: a compromised owner account could otherwise mint an arbitrary satellite and exfiltrate tokens. The only creation path is declarative, via the `OIDC_INSTANCE_CLIENTS` env var, reconciled at boot by `services/instance-client-sync.ts`.

### Format

```sh
export OIDC_INSTANCE_CLIENTS='[
  {
    "clientId": "admin-dashboard",
    "clientSecret": "'$(openssl rand -base64 32)'",
    "name": "Admin Dashboard",
    "redirectUris": ["https://admin.example.com/auth/callback"],
    "postLogoutRedirectUris": ["https://admin.example.com"],
    "scopes": ["openid", "profile", "email", "offline_access"],
    "skipConsent": false
  }
]'
```

| Field                    | Required | Notes                                                                                                                                                                                                                                                                                                                |
| ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clientId`               | yes      | Operator-chosen stable identifier (`^[a-zA-Z0-9_-]+$`, 3–100 chars). Cannot start with `oauth_` — that prefix is reserved for the auto-provisioned platform client.                                                                                                                                                  |
| `clientSecret`           | yes      | Operator-supplied, minimum 32 chars. Hashed SHA-256 at rest — plaintext lives only in memory for the duration of the hash call and is NEVER logged.                                                                                                                                                                  |
| `name`                   | yes      | Human-readable name shown on the consent screen (when `skipConsent: false`).                                                                                                                                                                                                                                         |
| `redirectUris`           | yes      | At least one. Validated by `services/redirect-uri.ts → isValidRedirectUri` — `http://` only for loopback hosts (`localhost` + `.localhost` subdomains, `127.0.0.0/8`, `::1` — RFC 8252 §7.3, any environment, same `isLoopbackHost` predicate the DCR path applies), `https://` (non-SSRF host) for everything else. |
| `postLogoutRedirectUris` | no       | Defaults to `[]`.                                                                                                                                                                                                                                                                                                    |
| `scopes`                 | no       | Defaults to `["openid", "profile", "email", "offline_access"]`. Must be a subset of `getClientScopes(level)`: for a **space-level** client, what an end-user token can carry, since a scope it could never carry is refused rather than dropped at mint. Invalid scopes are rejected at the service validation step. |
| `skipConsent`            | no       | Defaults to `false`. Set to `true` for trusted first-party satellites to skip the consent screen.                                                                                                                                                                                                                    |

### Sync policy — create-only + fail-on-drift

At each boot, the sync:

1. Parses the JSON (strict Zod). Parse error → **boot fails** with a diagnosable message.
2. Rejects duplicate `clientId` values inside the declaration → **boot fails**.
3. For each entry:
   - **Not in DB** → INSERT via `createInstanceClientFromEnv` (level=instance, type=web, `client_secret_basic`, `requirePKCE: true`).
   - **In DB as instance client, every managed field matches** → no-op.
   - **In DB as instance client, any field differs** (`name`, `redirectUris`, `postLogoutRedirectUris`, `scopes`, `skipConsent`, secret hash) → **boot fails** with the list of divergent fields.
   - **In DB at a different level (org / space)** → **boot fails** with a collision error.
4. Rows present in DB as instance clients but absent from the declaration → logged at `warn` level, left untouched. The operator owns deletion.
5. The auto-provisioned platform client (clientId prefixed `oauth_`) is whitelisted from orphan warnings — it is never part of the env declaration.

### Changing a satellite after creation

Any change to `redirectUris`, `postLogoutRedirectUris`, `scopes`, `name`, `skipConsent`, or `clientSecret` in the env **will fail boot on the next restart**. This is deliberate — a silent update to `redirectUris` in prod would invalidate every in-flight satellite session without any operator awareness. To legitimately change a field:

```sql
DELETE FROM oauth_clients WHERE client_id = 'admin-dashboard';
```

…then edit the env and restart. All active sessions for that client are invalidated, which is the correct loud behavior for a production change.

### Auto-provisioned platform client — `APP_URL` reconciliation

The platform SPA client (auto-provisioned by `ensureInstanceClient()`, `clientId` prefixed `oauth_`) follows a **different** policy than env-declared satellites: its `redirectUris` / `postLogoutRedirectUris` are silently reconciled against `APP_URL` on every boot. Same `client_id`, so outstanding tokens and live sessions remain valid. A `warn` log is emitted when an update actually happens.

Why different: satellite URIs are operator-owned and drift must be loud; the platform client's URIs are entirely derived from `APP_URL` and have no operator-owned degree of freedom, so letting the DB diverge only produces breakage (the dashboard loops on `/api/auth/oauth2/authorize` and hits the per-IP rate limit). Changing `APP_URL` + restart is the supported path for domain moves and for fixing a placeholder URL set on first boot.

### Token shape

Tokens minted for env-provisioned instance clients carry `actor_type: "user"` and no `org_id` claim. Satellites resolve the current org per-request via the `X-Org-Id` header — identical to the platform dashboard SPA. See `auth/strategy.ts → resolveInstanceUser` (`deferOrgResolution: true`).

### Flow for a satellite admin dashboard

1. Satellite backend hits `/.well-known/openid-configuration` to discover endpoints.
2. Standard PKCE authorization-code flow against `/api/auth/oauth2/authorize` with `client_id=admin-dashboard`, `redirect_uri=<env-registered>`, `resource=<APPSTRATE_URL>` (RFC 8707 — required by `oidcGuardsPlugin`), `scope=openid profile email offline_access`.
3. Exchange code at `/api/auth/oauth2/token` with `client_secret` from env.
4. Receive JWT access token. Call `GET /api/orgs` with `Authorization: Bearer <token>` → list of orgs the user belongs to. Satellite displays an org picker.
5. Subsequent calls include `X-Org-Id: <selected>` — core resolves the org and role per-request via the `X-Org-Id` middleware.

### Public / native clients (CLI, desktop)

A public client is one whose `token_endpoint_auth_method` is `"none"` — that is the whole definition; there is no separate flag and no stored `type`. Its application type lives in `application_type` (`"web"` | `"native"`), which the provider reads at registration to decide which redirect URIs it accepts (`validateClientRedirectUri`).

- **How they are created**: `services/ensure-cli-client.ts` provisions the CLI's client (`applicationType: "native"`, `tokenEndpointAuthMethod: "none"`, no secret); `services/instance-client-sync.ts` reconciles env-declared and auto-provisioned clients through the same `createClient` shape. On the Dynamic Client Registration path, the guards plugin's `before` hook (`auth/guards.ts`) defaults an unspecified `application_type` to `"native"` — MCP clients register a loopback redirect and declare no application type, and `"web"` would refuse every one of them.
- **PKCE is mandatory** for them: `isPKCERequired` returns "pkce is required for public clients" whenever `token_endpoint_auth_method` is `"none"`, whatever the client's own `require_pkce` says.
- **Loopback ports are flexible** (RFC 8252 §7.3): the provider matches the requested redirect against the registered ones through `stripLoopbackRedirectPort`, so a client registered on `http://127.0.0.1/callback` matches `http://127.0.0.1:63785/callback` at runtime. It port-flexes `http:` loopback IP literals and the bare name `localhost`, and nothing else. Our registration gate (`services/redirect-uri.ts`, `isLoopbackHost`) is deliberately wider — it also admits `*.localhost` subdomains — so a `tenant.localhost` redirect registers but is matched port-exactly.

## Self-service client registration (DCR / CIMD)

Generic MCP clients onboard with no operator step, either by posting an RFC 7591 body to `/api/auth/oauth2/register` (DCR) or by identifying with a `client_id` URL that serves a Client ID Metadata Document (CIMD). Both paths land on `auth/plugins.ts` and are bounded by `getSelfServiceScopes()` — identity scopes plus `mcp:read` and `mcp:invoke`, by name: what another module grants to end-users never reaches a client anyone can register. Any other scope (`agents:run`, `llm-proxy:call`, …) is refused with `invalid_scope` at registration. Every such client is stamped `level = "instance"`, `self_service = true` by `markClientSelfService`, which is what confines its tokens to exactly one protected-resource audience at mint.

### Registration-time `scope` is advisory

A `scope` declared at registration is **validated** against the ceiling and then **discarded**: `persistOAuthClientRegistration` writes the whole ceiling to the row, so a client that publishes `scope: "openid"` is still able to request `mcp:invoke` at `/authorize`. This is Better Auth's documented contract — the persisted set is an operator-approved _capability_ set that a later user authorization steps up within, and a registration request "is not an authorization grant".

The module keeps that behaviour rather than intersecting the declaration back in, for one reason: the declaration is client-controlled. A registrant that wanted the whole ceiling would simply declare it (DCR re-registers; CIMD edits its own document), so narrowing buys no confinement — while it would break every MCP client that publishes a minimal `scope` and then requests what the protected-resource metadata advertises. What actually bounds a self-service client is the ceiling itself, the single-audience rule at `/oauth2/token`, the consent screen, and the caller's live org role.

Corollary: `markClientSelfService` writes `level` and `self_service` and nothing else. A scope backfill there would hand the client control of the ceiling `/authorize` enforces; it must not exist.

### What the consent screen promises

What the listed scopes limit depends on the token:

- **`org` and `space` clients**: the list is a ceiling. An `org` token's claim is intersected with the live role, a `space` token gets exactly the claim.
- **A token bound to an MCP resource** (the only kind a self-registered client can obtain): its two scopes bind (`docs/architecture/RBAC_PERMISSIONS_SPEC.md` §7.3). The page says "lecture seule" for `mcp:read` alone and names the user's role with `mcp:invoke` as well; without `mcp:read`, the token serves no MCP request and the page says nothing. A token bound to a space resource (`/api/mcp/o/:org/s/:space`) is also held to the API-key scope allowlist, so organization-only permissions stay out of its reach.
- **Any other `instance` token** (CLI, dashboard SPA, an operator's client): it carries `actor_type: "user"` and no `scopeCeiling`, so the request is served with whatever the user's live role allows. The page says that the list does not restrict it.

A self-registered client chooses its own name, so the page also shows what it cannot choose freely: the host the authorization code goes to, the host serving its metadata document (CIMD), and a warning when the code goes to a program of the user's device (a loopback redirect or a private-use scheme). Hosts are shown in their ASCII form.

Everything on the page is read from the query `/oauth2/authorize` validated and signed. `isSignedAuthorizationRequest` (`auth/api.ts`) checks the signature and its expiry before anything is rendered or approved; any other query gets an error page.

## Security notes

- **Signing keys**: ES256, stored in `jwks`. The module configures no rotation interval; how to replace a key is under `BETTER_AUTH_SECRETS` in [`docs/ENV.md`](../../../../../docs/ENV.md). `services/enduser-token.ts` verifies through `verifyJwsAccessToken`, which caches the key set for 300 seconds and reads it again when a token's `kid` is not in it, so a new key is picked up without a restart. A client that caches the JWKS document itself should do the same.
- **Client secret hashing**: secrets are stored as 64-char hex SHA-256 hashes; the plaintext is returned exactly once on create and rotate. No "show secret" UI — lose it and rotate.
- **Unverified email guard**: `resolveOrCreateEndUser` throws `UnverifiedEmailConflictError` when an auth identity with an unverified email clashes with an existing `end_users` row in the same space. This prevents silent account takeover via SMTP verification being disabled or an auth provider reporting `emailVerified: false`.
- **Client pin**: a client row carries `level` and the matching reference, `referenced_org_id` or `referenced_space_id` (neither for an instance client), immutable after creation. The auth strategy double-checks that an end-user's space equals the token's `space_id` on every request.
- **Admin bypass is not shipped**: core runs filtering is strict, with no hook. Embedding apps that want an "admin sees all runs" view authenticate admins via API key (no `endUser` in context), not via an OIDC JWT. See `apps/api/src/modules/README.md` for the end-user run-visibility contract.
- **Production guards plugin** (`auth/guards.ts`): a small Better Auth plugin mounted before `@better-auth/oauth-provider` that uses `hooks.before` on `/oauth2/token` to enforce RFC 8707 resource indicators, and rate-limits the endpoints that have no upstream rule — the device-flow and CLI-token routes — via the shared `rate-limiter-flexible` backend. The `/oauth2/*` endpoints themselves are limited per IP by the oauth-provider's own `rateLimit` config (`auth/plugins.ts`): token 20/min, authorize 30/min, introspect 60/min, revoke 30/min, register 5/min, enforced by Better Auth against the same shared limiter. The login POST also has a per-email limit of 5 attempts / 15 min. Rejections surface as `better-call` `APIError` → OAuth2-shaped 400/429 bodies.

## Per-space social auth

For `level=space` OIDC clients, Google/GitHub sign-in routes through the **tenant's** OAuth App — not the platform's. The tenant controls branding on the consent screen and audit/revocation. The request asks for the provider's default scopes plus the stored `scopes`. When a tenant hasn't configured credentials for a provider, that provider's button is hidden on the tenant's login/register pages, and a sign-in naming it anyway is refused with `social_provider_not_configured` — no fallback to the instance's OAuth App, whether through the env getters or through a provider registered at instance level only (Microsoft). No identity of a space is ever issued through the instance's OAuth App. Two requests naming a space client still run on it, because neither serves the space: an `idToken` sign-in or link (it has no transaction, so the sign-in audience check in `packages/db/src/auth.ts` lets it create, open or link platform accounts only, and answers `403 signup_disabled` for an account of a space) and an authorize destination whose client does not resolve (the callback's realm resolution and audience check refuse it).

**Storage**: `space_social_providers` keyed on `(space_id, provider)` with `client_id` + AES-256-GCM-encrypted `client_secret_encrypted` + optional `scopes[]`. ON DELETE CASCADE with `spaces`.

**Runtime wiring**:

- `services/social.ts` — resolver with a 60 s in-memory cache. Invalidated on every upsert/delete so admin changes are visible within one request.
- `services/ba-social-override-plugin.ts` — a Better Auth plugin whose `before` hook matches `/sign-in/social`, `/link-social` and `/callback/:id`. It decides which OIDC client the transaction serves from its destination — `body.callbackURL` on the outbound leg, the stored state's `callbackURL` on the callback (read without consuming it) — through `analyzeOAuthCallbackURL`, the authority the realm resolver and the sign-in audience check use. No browser cookie plays a part: the browser can withhold it and a second tab can overwrite it. For a `level=space` client it resolves the space's creds for the requested provider and calls `enterSocialOverride()`. A provider Better Auth registers that the space has no readable row for is refused: a JSON `403` on the outbound leg, a redirect to the transaction's `errorURL` with `?error=social_provider_not_configured` on the callback (shown by the login page's banner). The callback's redirect also covers a state replayed on another provider's callback, and falls back to Better Auth's own error page (`${baseURL}/error`) when the sign-in named none. A secret under a missing key answers `503 encryption_key_unavailable`, on either leg. An authorize destination without a resolvable client and an `idToken` sign-in get no override (see above). A destination other than the authorize endpoint (dashboard sign-in, account linking) and org/instance clients stay on the env creds.
- `packages/db/src/auth.ts` — the `socialProviders.{google,github}.{clientId,clientSecret}` entries are **getters** that first consult `getSocialOverride()` and fall back to env. This relies on Better Auth's provider factories (`@better-auth/core/social-providers/{google,github}.mjs`) reading `options.clientId` / `options.clientSecret` lazily via property access inside `createAuthorizationURL` / `validateAuthorizationCode` rather than destructuring at init time — verified against BA 1.7.31. The override lives in a mutable scope the HTTP mount installs per request (`runWithSocialOverrideScope`, `lib/auth-pipeline.ts`): the hook sets it after `await`s, where an `AsyncLocalStorage.enterWith` would not reach the endpoint's continuation.
- `loadPageContext` in `routes.ts` populates `ctx.socialProviders` per client: `space` → resolver result for Google and GitHub, Microsoft never (it is platform-level only); `org`/`instance` → env presence (`envSocialProviders`). The pages render a button only for those providers; hiding a button is not an access control (see the plugin's own comment).

**Tenant setup**:

1. Register a Google OAuth App at <https://console.cloud.google.com/apis/credentials> (or a GitHub OAuth App at <https://github.com/settings/developers>).
2. Set the authorized redirect URI to `{APP_URL}/api/auth/callback/google` (or `.../github`). This URL is shared across all tenants — each tenant's OAuth App must register it.
3. `PUT /api/spaces/{id}/social-providers/{google|github}` with `{ "client_id": "…", "client_secret": "…", "scopes": ["https://www.googleapis.com/auth/calendar.readonly"] }` (`scopes` optional, added to the provider's defaults).
4. The provider's button appears on the next login-page render (resolver cache: ≤60s).

**Testing**: `services/social.ts` exposes `_setSocialSpy` so E2E tests can assert which per-space row a given request resolved against — mirrors `_setSmtpSpy` in `services/smtp.ts`. Both throw unless `NODE_ENV === "test"`.

## Rate limits

Per minute and per client IP, unless the row says otherwise.

| Route                                                 | Limit                               |
| ----------------------------------------------------- | ----------------------------------- |
| `/api/auth/oauth2/token`, `authorize`                 | 20, 30                              |
| `/api/auth/oauth2/introspect`, `revoke`, `register`   | 60, 30, 5                           |
| `/api/auth/device/code`                               | 10                                  |
| `/api/auth/cli/token`, `cli/revoke`                   | 30, 30                              |
| `/api/auth/device/approve`, `deny`                    | 10; 5 failed attempts retire a code |
| `/activate`, and `/activate/approve`, `deny`          | 30; 5 per 15 minutes                |
| Login, consent pages                                  | 60                                  |
| Magic link, forgot and reset password (`GET`, `POST`) | 60, 20                              |
| Register (`GET`, `POST`), logout                      | 30, 20; 30                          |
| Login `POST`, per email                               | 5 per 15 minutes                    |

A device code expires after 10 minutes, and the CLI polls every 2 seconds.

## Production deployment checklist

Before exposing the module to external satellites:

- **`APP_URL` must match the public issuer**: the seeded `oauth_resources` identifiers derive from `env.APP_URL` (both `APP_URL` and `APP_URL/api/auth`). Satellites will use one of these as their `resource=` value — a mismatch causes `invalid_target` at token exchange.
- **Rate-limit backend must be Redis** in multi-instance deployments: the guards plugin uses `getRateLimiterFactory()` which falls back to in-memory when `REDIS_URL` is unset. In-memory limits are per-instance and trivially bypassed by round-robin. Every Redis-backed limiter carries an in-memory insurance budget of the same size (`infra/rate-limit/redis-rate-limit.ts`), so a Redis outage degrades each limit to a per-process budget for the length of it rather than refusing or 500ing every call.
- **Audit log shipping**: the consent POST handler emits `logger.info("oidc: consent decision", { audit: true, ... })` on every accept/deny. Route `module=oidc audit=true` log lines to your SIEM / compliance storage for the full decision trail (RGPD proof-of-consent).
- **JWKS caching**: tell satellite authors to fetch the key set again when a token's `kid` is unknown, rather than cache it for a fixed long time.
- **`resource` parameter is required**: `/oauth2/token` rejects `authorization_code` / `refresh_token` grants that carry no `resource=` parameter (RFC 8707), and holds a self-service (DCR / CIMD) client to exactly one protected-resource identifier, never the platform audience. Whether a requested identifier EXISTS is the authorization server's own call — it resolves each one against `oauth_resources` and answers `invalid_target` for an identifier it has no row for. See the satellite integration example below for the correct shape.
- **`TRUST_PROXY` must match the deployment topology**: every rate limiter on these routes keys on the client IP the platform resolved, read via `lib/client-ip.ts` → `getClientIpFromRequest()`. That helper returns `X-Forwarded-For` when `TRUST_PROXY` is `"true"` or a positive integer, otherwise it falls back to the socket peer. If `TRUST_PROXY` is enabled but any hop between the public internet and the app does not strip untrusted XFF, an attacker can spoof the header and mint a fresh bucket per request. Nothing downstream compensates: set `TRUST_PROXY` to the hop count of your topology. `"false"` is right only when nothing proxies the instance, and `@appstrate/env` refuses it in production behind a non-loopback `APP_URL`.

### Per-space secret encryption — rotation SOP

`space_smtp_configs.pass_encrypted` and `space_social_providers.client_secret_encrypted` are AES-256-GCM encrypted via `@appstrate/connect`. Each ciphertext is a self-describing envelope (`v1:<kid>:<base64>`): the embedded key id (`kid`) drives decryption against the connect keyring, so per-space secrets rotate exactly like every other credential on the platform — no parallel version column, no module-specific SOP.

To rotate `CONNECTION_ENCRYPTION_KEY` (both columns included): [`docs/ENV.md` § "Rotating `CONNECTION_ENCRYPTION_KEY`"](../../../../../docs/ENV.md#rotating-connection_encryption_key). A row whose kid is no longer in the keyring (or whose ciphertext is corrupt) fails decryption; the resolver logs it and treats the row as "not configured" — it never falls through to instance-level env credentials.

The resolved SMTP and social configurations are kept 60 seconds per replica in `createCache` instances (`@appstrate/core/cache`). An admin `PUT`/`DELETE` drops the entry on every replica over the platform's cache bus; a lost broadcast is bounded by that TTL. A missing configuration is never cached, so a freshly saved one applies at once.

## Satellite integration example

A minimal "Login with Appstrate" flow from a satellite app (PKCE + authorization code grant):

```ts
// 1. Generate PKCE verifier + challenge on the satellite backend.
const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
const challenge = base64url(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
);
const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
// Store `verifier` + `state` in a short-lived session cookie.

// 2. Redirect the user to Appstrate's authorize endpoint.
const authorizeUrl =
  `${APPSTRATE_URL}/api/auth/oauth2/authorize?` +
  new URLSearchParams({
    response_type: "code",
    client_id: APPSTRATE_CLIENT_ID,
    redirect_uri: "https://satellite.example.com/callback",
    scope: "openid profile email offline_access runs:read agents:run",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
// res.redirect(authorizeUrl);

// 3. Callback handler exchanges the code for tokens.
//    IMPORTANT: `resource=<APPSTRATE_URL>` is REQUIRED for the plugin
//    to issue a JWT access token (RFC 8707 resource indicator). Without
//    it, `@better-auth/oauth-provider` mints an opaque token that the
//    module's `Bearer ey…` auth strategy cannot match — all scoped
//    requests would 401. The AS is seeded with both `APPSTRATE_URL` and
//    `APPSTRATE_URL/api/auth` as protected resources.
const body = new URLSearchParams({
  grant_type: "authorization_code",
  code, // from ?code= on the callback URL
  redirect_uri: "https://satellite.example.com/callback",
  client_id: APPSTRATE_CLIENT_ID,
  client_secret: APPSTRATE_CLIENT_SECRET,
  code_verifier: verifier,
  resource: APPSTRATE_URL, // REQUIRED — drives JWT vs opaque issuance
});
const tokenRes = await fetch(`${APPSTRATE_URL}/api/auth/oauth2/token`, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body,
});
const { access_token, refresh_token } = await tokenRes.json();

// 4. Call Appstrate APIs as the end-user.
const runs = await fetch(`${APPSTRATE_URL}/api/runs`, {
  headers: { Authorization: `Bearer ${access_token}` },
}).then((r) => r.json());
// Core's strict end-user visibility filter scopes the result to this user.
```

Discovery is available at `${APPSTRATE_URL}/.well-known/openid-configuration` for clients that auto-configure.
