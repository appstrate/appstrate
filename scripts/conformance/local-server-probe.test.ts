// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { loadClassified } from "./load.ts";
import { PROBE_TIMEOUT_MS, probeLocalServer } from "./local-server-probe.ts";
import { checkMcpLocalParity, declaredTools, probeOptions } from "./mcp-local-parity.ts";

const encode = (text: string) => new TextEncoder().encode(text);

describe("the local server probe", () => {
  it("fails at once, naming the package, when the server imports one its archive lacks", async () => {
    const absent = "@appstrate-conformance-absent/never-published";
    const probe = await probeLocalServer(
      { "server/index.ts": encode(`import "${absent}";\n`) },
      "server/index.ts",
    );
    expect(probe.ok).toBe(false);
    expect(probe.reason).toContain(absent);
    expect(probe.durationMs!).toBeLessThan(PROBE_TIMEOUT_MS / 2);
  });

  it("probes the sandbox with the runner's SDK: its seven tools are declared and exposed", async () => {
    const { packages } = await loadClassified(join(import.meta.dir, "../../system-packages"));
    const { entry } = packages.find((p) => p.entry.packageId === "@appstrate/sandbox")!;
    expect(probeOptions(entry.manifest)).toEqual({ runnerSdk: true, workspace: true });
    expect(declaredTools(entry.manifest)).toHaveLength(7);
    const findings = await checkMcpLocalParity(entry);
    expect(findings).toEqual([
      expect.objectContaining({
        severity: "info",
        message: "parity ok — 7 tools declared and exposed",
      }),
    ]);
    // Nothing of the probe stays under the repo.
    const cache = join(import.meta.dir, "../../node_modules/.cache");
    expect(
      (await readdir(cache)).filter((d) => d.startsWith("appstrate-conformance-probe-")),
    ).toEqual([]);
  });
});
