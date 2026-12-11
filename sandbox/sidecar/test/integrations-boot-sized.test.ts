// SPDX-License-Identifier: Apache-2.0

/**
 * The run's size goes to one runner: a boot plan marking more than one spec `sized` is refused
 * whole, before any runner is spawned, with an error naming the specs.
 */

import { describe, expect, it } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { bootIntegrations } from "../integrations-boot.ts";
import { noCallReporter } from "./helpers/call-journal.ts";

function sizedSpec(integrationId: string): IntegrationSpawnSpec {
  return {
    integrationId,
    namespace: integrationId.split("/")[1]!,
    sourceKind: "local",
    manifest: {
      name: integrationId,
      version: "1.0.0",
      server: { type: "pi", entry_point: "x.ts" },
    },
    spawnEnv: {},
    toolAllowlist: [],
    sized: true,
  } as IntegrationSpawnSpec;
}

describe("bootIntegrations — the sized runner", () => {
  it("refuses a plan with more than one sized spec, naming them, before preparing any runner", async () => {
    let prepared = false;
    const boot = bootIntegrations(
      [sizedSpec("@a/one"), sizedSpec("@a/two")],
      { platformApiUrl: "http://platform.invalid", runToken: "rt", callReporter: noCallReporter },
      undefined,
      () => {
        prepared = true;
      },
    );
    await expect(boot).rejects.toThrow(
      "boot plan marks 2 specs sized (@a/one, @a/two): the run's size goes to one runner",
    );
    expect(prepared).toBe(false);
  });
});
