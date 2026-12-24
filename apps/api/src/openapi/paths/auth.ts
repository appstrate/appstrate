// SPDX-License-Identifier: Apache-2.0

import { problemContent } from "../responses.ts";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@appstrate/db/password-policy";

/**
 * Better Auth answers `sign-up/email` and `sign-in/email` itself: its errors are
 * `application/json` `{ code, message }`, not the platform's ProblemDetail.
 */
const betterAuthError = {
  "application/json": {
    schema: {
      type: "object",
      properties: { code: { type: "string" }, message: { type: "string" } },
    },
  },
} as const;

/** Better Auth's own limiter answers every route it serves, before the handler. */
const betterAuthRateLimited = {
  description:
    "Too many attempts from this client IP (Better Auth's own rate limit, keyed on the platform-resolved client address).",
  content: betterAuthError,
} as const;

export const authPaths = {
  "/api/auth/sign-up/email": {
    post: {
      operationId: "signUpEmail",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Auth"],
      summary: "Create account",
      description:
        "Creates an account and sets the session cookie. When the instance verifies e-mail addresses (SMTP configured), no session is opened yet: `token` is null and the account signs in once its address is verified.",
      security: [],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["email", "password", "name"],
              properties: {
                email: { type: "string", format: "email" },
                password: {
                  type: "string",
                  minLength: MIN_PASSWORD_LENGTH,
                  maxLength: MAX_PASSWORD_LENGTH,
                },
                name: { type: "string" },
                callbackURL: {
                  type: "string",
                  description:
                    "Where the verification link lands once the address is verified (email verification enabled only). A path on this instance, or a URL on a trusted origin. Defaults to `/`.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Account created, session cookie set",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  user: { $ref: "#/components/schemas/User" },
                  token: { type: ["string", "null"] },
                },
              },
              example: {
                user: {
                  id: "usr_abc123",
                  email: "alice@example.com",
                  name: "Alice Martin",
                },
                token: "sess_...",
              },
            },
          },
        },
        "400": { description: "Validation error", content: betterAuthError },
        "403": {
          description:
            "Sign-up blocked by the platform signup gate: signups disabled, email domain not in the allowlist, or an invitation is required; `code` names the reason.",
          content: betterAuthError,
        },
        "422": {
          description:
            "The address cannot be registered (`USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`). Answered only when e-mail verification is off; with it on, the response is a 200 with `token: null` whether or not the address was free.",
          content: betterAuthError,
        },
        "429": betterAuthRateLimited,
      },
    },
  },
  "/api/auth/sign-in/email": {
    post: {
      operationId: "signInEmail",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Auth"],
      summary: "Log in",
      description: "Signs in with e-mail and password, and sets the session cookie.",
      security: [],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["email", "password"],
              properties: {
                email: { type: "string", format: "email" },
                password: { type: "string" },
                callbackURL: {
                  type: "string",
                  description:
                    "Where the verification link lands when the account's address is not verified yet and this call re-sends it. When set, the 200 response answers `redirect: true` with this value as `url`.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Logged in, session cookie set",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  // Better Auth's sign-in response carries a `redirect` flag
                  // (post-login redirect signalling) alongside user + token.
                  redirect: { type: "boolean" },
                  url: { type: "string" },
                  user: { $ref: "#/components/schemas/User" },
                  token: { type: ["string", "null"] },
                },
              },
              example: {
                redirect: false,
                user: {
                  id: "usr_abc123",
                  email: "alice@example.com",
                  name: "Alice Martin",
                },
                token: "sess_...",
              },
            },
          },
        },
        "401": { description: "Invalid credentials", content: betterAuthError },
        "403": {
          description:
            "The account's email address is not verified (`code: EMAIL_NOT_VERIFIED`, email verification enabled only). A fresh verification email was sent.",
          content: betterAuthError,
        },
        "429": betterAuthRateLimited,
      },
    },
  },
  "/api/auth/sign-out": {
    post: {
      operationId: "signOut",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Auth"],
      summary: "Log out",
      description:
        "Ends the session of the cookie and clears it. A request without a session cookie is answered 200 too.",
      security: [],
      requestBody: {
        required: false,
        description: "Nothing is read of it: the official client sends `{}`.",
        content: { "application/json": { schema: { type: "object" } } },
      },
      responses: {
        "200": {
          description: "Logged out",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  success: { type: "boolean" },
                },
              },
            },
          },
        },
        "403": {
          description:
            "The request carries the session cookie from an origin that is neither `APP_URL` nor in `TRUSTED_ORIGINS` (`code: INVALID_ORIGIN`).",
          content: betterAuthError,
        },
        "429": betterAuthRateLimited,
      },
    },
  },
  "/api/auth/bootstrap/redeem": {
    post: {
      operationId: "redeemBootstrapToken",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Auth"],
      summary: "Claim ownership of an unattended install",
      description:
        "Redeem the one-time `AUTH_BOOTSTRAP_TOKEN`, which the installer writes for an invitation-only instance, and become its first owner. Creates the user, the organization, its default space and the hello-world agent, and sets the session cookie. The token is dead once any organization exists.",
      security: [],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["token", "email", "password", "name"],
              properties: {
                token: {
                  type: "string",
                  minLength: 1,
                  maxLength: 128,
                  description: "Bootstrap token from the install banner / .env.",
                },
                email: { type: "string", format: "email" },
                // BOTH bounds are shared: this endpoint sets the same
                // credential `sign-up/email` does, so a ceiling of its own was
                // a second source of truth (it said 256 while Better Auth
                // enforced 128).
                password: {
                  type: "string",
                  minLength: MIN_PASSWORD_LENGTH,
                  maxLength: MAX_PASSWORD_LENGTH,
                },
                name: { type: "string", minLength: 1, maxLength: 120 },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Ownership claimed, session cookie set",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  user: { $ref: "#/components/schemas/User" },
                  token: {
                    type: ["string", "null"],
                    description:
                      "Session token (auto sign-in); session cookie also set via Set-Cookie",
                  },
                  bootstrap: {
                    type: "object",
                    properties: {
                      orgId: { type: "string" },
                      org_slug: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "Invalid body, or account creation refused by the auth provider (`bootstrap_signup_rejected`).",
        },
        "401": {
          description: "Wrong token (`bootstrap_token_invalid`).",
          content: problemContent,
        },
        "403": {
          description:
            "Email rejected: it is not the address named in AUTH_BOOTSTRAP_OWNER_EMAIL (`bootstrap_owner_email_mismatch`), or account creation refused it, with the refusal's own code — `signup_domain_not_allowed` when AUTH_ALLOWED_SIGNUP_DOMAINS excludes it (the bootstrap-token bypass is scoped to AUTH_DISABLE_SIGNUP; the allowlist still applies, except to the address named in AUTH_BOOTSTRAP_OWNER_EMAIL), a module's sign-up refusal code, or `bootstrap_signup_rejected` when the refusal carries none.",
          content: problemContent,
        },
        "409": {
          description:
            "An account with that email already exists (`bootstrap_user_exists`), or another redemption is in progress on this instance (`bootstrap_redeem_in_progress`).",
          content: problemContent,
        },
        "410": {
          description:
            "No token can be redeemed (`bootstrap_token_unavailable`): none is configured, or the instance is already claimed.",
          content: problemContent,
        },
        "422": {
          description: "The password policy refused the password (`bootstrap_signup_rejected`).",
          content: problemContent,
        },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description:
            "Rate-limited (5 redeem attempts per minute per source IP) — defense against brute-force on misconfigured short tokens.",
        },
        "500": {
          $ref: "#/components/responses/InternalServerError",
          description:
            "Account or organization creation failed (`bootstrap_signup_failed`, `bootstrap_user_lookup_failed`, `bootstrap_org_failed`).",
        },
      },
    },
  },
  "/api/auth/get-session": {
    get: {
      operationId: "getSession",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Auth"],
      security: [],
      summary: "Get current session",
      description: "Returns the current session and user info.",
      responses: {
        "200": {
          description: "Session info, or `null` when there is no active session.",
          content: {
            "application/json": {
              schema: {
                // Better Auth returns the literal `null` body (200) when no
                // session is active, otherwise the {user, session} envelope.
                type: ["object", "null"],
                properties: {
                  user: { anyOf: [{ $ref: "#/components/schemas/User" }, { type: "null" }] },
                  session: { type: ["object", "null"] },
                },
              },
            },
          },
        },
        "429": betterAuthRateLimited,
      },
    },
  },
} as const;
