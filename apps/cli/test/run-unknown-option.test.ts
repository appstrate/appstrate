// SPDX-License-Identifier: Apache-2.0

/**
 * `appstrate run` refuses a flag it does not declare before anything runs.
 *
 * A run cannot choose its egress route: the instance operator sets it
 * (`PROXY_URL`, #2666). `--proxy` is therefore no option of `run`, and
 * commander must reject it rather than let it pass as an argument. `cli.ts`
 * parses `process.argv` at import, so this is observed from a child process.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./helpers/isolated-process.ts";

describe("appstrate run — undeclared option", () => {
  let home: string;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "appstrate-cli-run-unknown-option-"));
  });
  afterAll(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("refuses --proxy with commander's unknown-option error, before any network call", async () => {
    for (const args of [
      ["run", "@acme/agent", "--proxy", "px_1"],
      ["run", "@acme/agent", "--proxy=px_1"],
      ["run", "./bundle.afps", "--proxy", "px_1"],
    ]) {
      const out = await runCli(home, ...args);
      expect(out.exitCode).toBe(1);
      expect(out.stderr).toMatch(/^error: unknown option '--proxy/);
      expect(out.stdout).toBe("");
    }
  });
});
