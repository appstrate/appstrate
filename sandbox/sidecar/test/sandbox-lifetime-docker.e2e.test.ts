// SPDX-License-Identifier: Apache-2.0

/**
 * Container e2e — a sandbox whose platform never stops it does not outlive the lifetime it was
 * given: at `SIDECAR_MAX_LIFETIME_SECONDS` the sidecar stops its runner and exits, which leaves
 * only what the backend's orphan sweep reclaims (exited containers, the never-started holder once
 * no container of its run is running), and then nothing holds the run's network or volume.
 *
 * The sweep's own predicate (`isReclaimableContainer`, `apps/api/src/services/docker.ts`) is not
 * importable from here; the suite checks the states it reclaims and removes exactly those, scoped
 * to this sandbox's run id. Gated like the other container e2e suites; images as in
 * `sandbox-runner-docker.e2e.test.ts`.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { docker, resolveContainerE2eGate } from "./helpers/container-e2e.ts";
import { startSandboxContainers, type SandboxContainers } from "./helpers/sandbox-container.ts";

const IMAGES = {
  sidecar: process.env.SIDECAR_E2E_IMAGE ?? "appstrate-sidecar:latest",
  runner: process.env.RUNNER_IMAGE_PI ?? "appstrate-mcp-runner-pi:latest",
};
const { run: RUN } = resolveContainerE2eGate("sandbox-lifetime-docker.e2e", Object.values(IMAGES));
const LIFETIME_SECONDS = 8;

let sandbox: SandboxContainers | undefined;

function containersOfRun(runId: string): Array<{ id: string; state: string; adapter: string }> {
  const out = docker([
    "ps",
    "-a",
    "--filter",
    `label=appstrate.run=${runId}`,
    "--format",
    '{{.ID}} {{.State}} {{.Label "appstrate.adapter"}}',
  ]).stdout.trim();
  return out
    ? out.split("\n").map((line) => {
        const [id, state, adapter] = line.split(" ");
        return { id: id!, state: state!, adapter: adapter ?? "" };
      })
    : [];
}

describe.skipIf(!RUN)("sandbox lifetime (docker)", () => {
  afterAll(() => sandbox?.remove(), 60_000);

  it("stops at its lifetime with nobody stopping it, leaving only what the orphan sweep reclaims", async () => {
    const startedAt = performance.now();
    sandbox = await startSandboxContainers({
      images: IMAGES,
      resources: { memoryBytes: 268_435_456, nanoCpus: 1_000_000_000 },
      maxLifetimeSeconds: LIFETIME_SECONDS,
    });
    const { runId, sidecar, holder, runNetwork, volume, base, auth } = sandbox;
    const runner = () => containersOfRun(runId).filter((c) => c.adapter === "integration");
    expect(runner().map((c) => c.state)).toEqual(["running"]);
    expect((await fetch(`${base}/health`, { headers: auth })).ok).toBe(true);

    const sidecarState = () =>
      docker([
        "inspect",
        sidecar,
        "--format",
        "{{.State.Status}} {{.State.ExitCode}}",
      ]).stdout.trim();
    while (sidecarState().startsWith("running") && performance.now() - startedAt < 60_000) {
      await Bun.sleep(250);
    }
    const elapsedSeconds = (performance.now() - startedAt) / 1000;
    expect(sidecarState()).toBe("exited 0");
    // Not before its lifetime (counted from the sidecar's boot, after this test's start).
    expect(elapsedSeconds).toBeGreaterThanOrEqual(LIFETIME_SECONDS);
    expect(docker(["logs", sidecar]).stdout + docker(["logs", sidecar]).stderr).toContain(
      "Sidecar reached its lifetime",
    );
    // The runner went with it (`--rm`): gone, or exited on its way out.
    for (let i = 0; i < 40 && runner().some((c) => c.state === "running"); i++)
      await Bun.sleep(250);
    expect(runner().filter((c) => c.state === "running")).toEqual([]);

    // The sweep, scoped to this run: nothing of it runs any more, so every container is either
    // exited (reclaimed) or the never-started holder (reclaimed once no container of its run runs).
    const left = containersOfRun(runId);
    expect(left.filter((c) => !["exited", "dead", "created"].includes(c.state))).toEqual([]);
    expect(
      left
        .filter((c) => c.state === "created")
        .map((c) => docker(["inspect", c.id, "--format", "{{.Name}}"]).stdout.trim()),
    ).toEqual(left.some((c) => c.state === "created") ? [`/${holder}`] : []);
    if (left.length > 0) expect(docker(["rm", ...left.map((c) => c.id)]).status).toBe(0);

    // Nothing holds the run's network or its volume: both go without force.
    expect(docker(["network", "rm", runNetwork]).status).toBe(0);
    expect(docker(["volume", "rm", volume]).status).toBe(0);
    expect(containersOfRun(runId)).toEqual([]);
  }, 120_000);
});
