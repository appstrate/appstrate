// SPDX-License-Identifier: Apache-2.0

/**
 * Regression guard (#1871): a default Gmail connection — an auth's `required_scopes` plus the
 * scopes the integration's `default_tools` require — requests identity and read access only. A
 * write scope there would make every connection, a read-only agent's included, able to write;
 * write access is declared by the agents that need it. Reads the source manifests, located by
 * name (a version bump renames the directory); lives in `scripts/test/` for the reason
 * `github-git-mcp.test.ts` gives.
 */

import { describe, it, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConnectionScopes, type IntegrationManifest } from "@appstrate/core/integration";

const SOURCES = join(import.meta.dir, "..", "system-packages");
const WRITE_SCOPES = ["send", "compose", "modify", "insert"].map(
  (s) => `https://www.googleapis.com/auth/gmail.${s}`,
);
const FULL_MAILBOX = "https://mail.google.com/";
const DEFAULT_CONNECTION = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.readonly",
];

function manifestOf(prefix: RegExp): IntegrationManifest {
  const dirs = readdirSync(SOURCES).filter((d) => prefix.test(d));
  if (dirs.length !== 1) throw new Error(`expected one source for ${prefix}, got [${dirs}]`);
  return JSON.parse(
    readFileSync(join(SOURCES, dirs[0]!, "manifest.json"), "utf8"),
  ) as IntegrationManifest;
}

describe("a default Gmail connection requests read access and no write access", () => {
  for (const [name, prefix] of [
    ["@appstrate/gmail", /^integration-gmail-\d+\.\d+\.\d+$/],
    ["@appstrate/gmail-mcp", /^integration-gmail-mcp-\d+\.\d+\.\d+$/],
  ] as const) {
    it(name, () => {
      const manifest = manifestOf(prefix);
      const scopes = Object.keys(manifest.auths ?? {}).flatMap((authKey) =>
        defaultConnectionScopes(manifest, authKey, []),
      );
      expect([...scopes].sort()).toEqual([...DEFAULT_CONNECTION].sort());
      for (const write of [...WRITE_SCOPES, FULL_MAILBOX]) expect(scopes).not.toContain(write);
    });
  }
});
