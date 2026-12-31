// SPDX-License-Identifier: Apache-2.0

/**
 * Import FIRST in a script that builds the OpenAPI document.
 *
 * `@appstrate/env` validates its required secrets the moment the API's logger
 * is imported, although building the document reads none of them. Missing ones
 * get an inert placeholder, so the script runs from a bare checkout (CI, a new
 * worktree, docs/web) without an `.env`; values already in the environment are
 * left alone.
 */
const PLACEHOLDER_SECRETS: Record<string, string> = {
  BETTER_AUTH_SECRET: "openapi-build-placeholder",
  UPLOAD_SIGNING_SECRET: "openapi-build-placeholder",
  RUN_TOKEN_SECRET: "openapi-build-placeholder",
  CONNECT_SESSION_SECRET: "openapi-build-placeholder",
  CONNECTION_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
};

for (const [name, value] of Object.entries(PLACEHOLDER_SECRETS)) {
  process.env[name] ??= value;
}
