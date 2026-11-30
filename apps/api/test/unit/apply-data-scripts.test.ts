// SPDX-License-Identifier: Apache-2.0

// The `appstrate-data-scripts` entry's switch, run as the compose service runs it. The applying
// path itself is `applyPendingDataScripts` (pending-data-scripts.test.ts).

import { describe, it, expect } from "bun:test";
import { resolve } from "node:path";

const ENTRY = resolve(import.meta.dir, "../../src/apply-data-scripts.ts");

async function runEntry(value: string | undefined): Promise<{ code: number; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env["MIGRATIONS_DATA_SCRIPTS"];
  if (value !== undefined) env["MIGRATIONS_DATA_SCRIPTS"] = value;
  const proc = Bun.spawn([process.execPath, ENTRY], { env, stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  return { code, stderr };
}

describe("apply-data-scripts entry", () => {
  it("exits 0 at once when MIGRATIONS_DATA_SCRIPTS is unset or empty (production)", async () => {
    expect((await runEntry(undefined)).code).toBe(0);
    expect((await runEntry("")).code).toBe(0);
  });

  it("fails on any value other than `apply-disposable-data`", async () => {
    const { code, stderr } = await runEntry("yes");
    expect(code).toBe(1);
    expect(stderr).toContain(
      "MIGRATIONS_DATA_SCRIPTS must be unset or `apply-disposable-data`, got `yes`",
    );
  });
});
