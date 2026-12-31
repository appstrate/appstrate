// SPDX-License-Identifier: Apache-2.0

/**
 * Import FIRST in a script that builds the OpenAPI document.
 *
 * Importing the API and its modules has two effects the document has no use
 * for, settled here before they happen. Values already in the environment are
 * left alone.
 *
 * - `@appstrate/env` validates its required secrets. Missing ones get an inert
 *   placeholder, so the script runs from a bare checkout (CI, a new worktree,
 *   docs/web) without an `.env`.
 * - `@appstrate/db` opens the embedded database (PGlite) when `DATABASE_URL` is
 *   unset. It gets a throwaway directory: the default one, `./data/pglite`, is
 *   the developer's, and a second process on it corrupts it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

if (!process.env.DATABASE_URL && !process.env.PGLITE_DATA_DIR) {
  const scratchDb = mkdtempSync(join(tmpdir(), "appstrate-openapi-"));
  process.env.PGLITE_DATA_DIR = scratchDb;
  process.on("exit", () => rmSync(scratchDb, { recursive: true, force: true }));
}
