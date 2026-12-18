// SPDX-License-Identifier: Apache-2.0

/**
 * A shipped compose file never falls back to a sandbox backend the operator did not name:
 * `SANDBOX_ADAPTER` is passed through bare, or (the Coolify-driven `deploy/` file) arrives
 * through `env_file`. The installer names the backend in `.env` instead, on the tiers that have
 * Docker (`test/install/secrets.test.ts`).
 */

import { describe, it, expect } from "bun:test";
import path from "node:path";

const REPO = path.resolve(import.meta.dir, "../../..");

/** Every compose file an operator or the installer runs, with how it receives the variable. */
const SHIPPED: ReadonlyArray<{ file: string; passthrough: boolean }> = [
  { file: "docker-compose.yml", passthrough: true },
  { file: "examples/self-hosting/docker-compose.yml", passthrough: true },
  { file: "examples/self-hosting/docker-compose.tier1.yml", passthrough: true },
  { file: "examples/self-hosting/docker-compose.tier2.yml", passthrough: true },
  { file: "examples/self-hosting/docker-compose.tier3.yml", passthrough: true },
  { file: "deploy/docker-compose.yml", passthrough: false },
];

/** The non-comment lines of a compose file that set `SANDBOX_ADAPTER`. */
function settingLines(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("#") && /\bSANDBOX_ADAPTER\s*[=:]/.test(line));
}

describe("shipped compose files — SANDBOX_ADAPTER", () => {
  for (const { file, passthrough } of SHIPPED) {
    it(`${file} names no backend of its own`, async () => {
      const lines = settingLines(await Bun.file(path.join(REPO, file)).text());
      expect(lines).toEqual(passthrough ? ["- SANDBOX_ADAPTER=${SANDBOX_ADAPTER}"] : []);
    });
  }

  it("refuses a fallback or a pinned value (the check discriminates)", () => {
    expect(settingLines("      - SANDBOX_ADAPTER=${SANDBOX_ADAPTER:-docker}")).not.toEqual([
      "- SANDBOX_ADAPTER=${SANDBOX_ADAPTER}",
    ]);
    expect(settingLines("      SANDBOX_ADAPTER: docker")).toEqual(["SANDBOX_ADAPTER: docker"]);
    expect(settingLines("# SANDBOX_ADAPTER=docker")).toEqual([]);
  });
});
