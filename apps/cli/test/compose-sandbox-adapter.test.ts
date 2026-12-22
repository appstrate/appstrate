// SPDX-License-Identifier: Apache-2.0

/**
 * A shipped compose file never names a sandbox backend: `SANDBOX_ADAPTER` is the operator's
 * choice and arrives through `env_file`. The installer names the backend in `.env` instead, on
 * the tiers that have Docker (`test/install/secrets.test.ts`).
 */

import { describe, it, expect } from "bun:test";
import path from "node:path";

const REPO = path.resolve(import.meta.dir, "../../..");

/** Every compose file an operator or the installer runs. */
const SHIPPED = [
  "docker-compose.yml",
  "examples/self-hosting/docker-compose.yml",
  "examples/self-hosting/docker-compose.tier1.yml",
  "examples/self-hosting/docker-compose.tier2.yml",
  "examples/self-hosting/docker-compose.tier3.yml",
  "deploy/docker-compose.yml",
];

/** The non-comment lines of a compose file that set `SANDBOX_ADAPTER`. */
function settingLines(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("#") && /\bSANDBOX_ADAPTER\s*[=:]/.test(line));
}

describe("shipped compose files — SANDBOX_ADAPTER", () => {
  for (const file of SHIPPED) {
    it(`${file} names no backend of its own`, async () => {
      expect(settingLines(await Bun.file(path.join(REPO, file)).text())).toEqual([]);
    });
  }

  it("sees a fallback and a pinned value, not a comment (the check discriminates)", () => {
    expect(settingLines("      - SANDBOX_ADAPTER=${SANDBOX_ADAPTER:-docker}")).toHaveLength(1);
    expect(settingLines("      SANDBOX_ADAPTER: docker")).toHaveLength(1);
    expect(settingLines("# SANDBOX_ADAPTER=docker")).toEqual([]);
  });
});
