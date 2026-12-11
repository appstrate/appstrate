// SPDX-License-Identifier: Apache-2.0

/**
 * Boot-contract coverage: a DECLARED integration that ends boot with zero
 * callable tools must fail the run, not warn.
 *
 * Reproduces the shape that motivated the gate: an agent declared
 * `dependencies.integrations["@scope/x"]` but its
 * `integrations_configuration["@scope/x"]` entry selected none of the tools
 * the runner advertises, so the integration "booted" with an empty surface,
 * warning into the run log only.
 *
 * The boot-level tests assert the boot report: `ok: false` + a `failed[]`
 * entry. `assertIntegrationExposesTools`, the gate itself, is pinned below them.
 */

import { describe, expect, it } from "bun:test";
import { noCallReporter } from "./helpers/call-journal.ts";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { assertIntegrationExposesTools, bootIntegrations } from "../integrations-boot.ts";
import {
  RUNNER_BUNDLE,
  registerInProcessRunnerAdapter,
  withAdapter,
} from "./helpers/in-process-runner-adapter.ts";

const CONN_A = { id: "conn-a", label: "work", accountId: null };

const INTEGRATION_ID = "@quiz-room/google-business-profile";

/** Runners serving one `echo` tool. */
const ECHO_ADAPTER = registerInProcessRunnerAdapter();
/** Runners advertising no tool at all. */
const EMPTY_ADAPTER = registerInProcessRunnerAdapter([]);

/** Platform stub serving the runner's archive. */
const platformFetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input.toString();
  if (url.includes(`/internal/integration-bundle/${INTEGRATION_ID}`)) {
    return new Response(RUNNER_BUNDLE, { status: 200 });
  }
  return new Response(JSON.stringify({ detail: `unexpected platform call: ${url}` }), {
    status: 404,
  });
}) as unknown as typeof fetch;

function localSpec(toolAllowlist?: string[]): IntegrationSpawnSpec {
  return {
    integrationId: INTEGRATION_ID,
    namespace: "gbp",
    connection: CONN_A,
    sourceKind: "local",
    manifest: {
      name: INTEGRATION_ID,
      version: "1.0.0",
      server: { type: "bun", entry_point: "./server.ts" },
    },
    spawnEnv: {},
    ...(toolAllowlist ? { toolAllowlist } : {}),
  } as IntegrationSpawnSpec;
}

/**
 * Declared integration whose config selected no tool at all: an explicit
 * (empty) allowlist, as the spawn resolver emits for every non-wildcard
 * selection.
 */
const zeroToolSpec = () => localSpec([]);

/**
 * The AFPS §4.4 wildcard: the author selected EVERY upstream tool
 * (`tools: "*"` → `toolAllowlist` omitted). Booted against a runner that
 * advertises nothing, the agent's `tools` key is not the thing to fix.
 */
const wildcardSpec = () => localSpec();

/** Same integration, with `echo` actually selected. */
const healthySpec = () => localSpec(["echo"]);

function boot(spec: IntegrationSpawnSpec, adapterId = ECHO_ADAPTER) {
  return withAdapter(adapterId, () =>
    bootIntegrations([spec], {
      platformApiUrl: "http://platform.local",
      runToken: "run-token",
      callReporter: noCallReporter,
      fetchFn: platformFetch,
    }),
  );
}

describe("bootIntegrations — zero callable tools is a boot failure", () => {
  it("fails the boot report when a declared integration exposes nothing", async () => {
    const result = await boot(zeroToolSpec());
    try {
      expect(result.report.ok).toBe(false);
      expect(result.report.declaredConnections).toBe(1);
      expect(result.spawned).toEqual([]);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]!.integrationId).toBe(INTEGRATION_ID);
      // Actionable: names what is missing AND the manifest key to fix.
      expect(result.failed[0]!.error).toContain("nothing callable");
      expect(result.failed[0]!.error).toContain(
        `integrations_configuration["${INTEGRATION_ID}"].tools`,
      );
      expect(result.tools).toEqual([]);
    } finally {
      await result.shutdown();
    }
  });

  it("reports the failure on exactly one breadcrumb, with no 'ready' one", async () => {
    const result = await boot(zeroToolSpec());
    try {
      const crumbs = result.report.breadcrumbs.filter((b) => b.message.includes(INTEGRATION_ID));
      // The gate runs before the "ready" breadcrumb, so the failure path's
      // `error` crumb is the only one, and it carries the full actionable
      // sentence. Two crumbs would print the same sentence twice in the run log.
      expect(crumbs).toHaveLength(1);
      expect(crumbs[0]!.level).toBe("error");
      expect(crumbs[0]!.message).toContain(`integrations_configuration["${INTEGRATION_ID}"].tools`);
      expect(crumbs[0]!.data).toMatchObject({ kind: "local" });
    } finally {
      await result.shutdown();
    }
  });

  it("blames the integration, not the agent's tools key, under the wildcard", async () => {
    // Under `tools: "*"` the author already selected everything; pointing them
    // at `integrations_configuration[id].tools` would send them to fix the one
    // field that is already correct.
    const result = await boot(wildcardSpec(), EMPTY_ADAPTER);
    try {
      expect(result.report.ok).toBe(false);
      expect(result.failed).toHaveLength(1);
      const error = result.failed[0]!.error;
      expect(error).toContain('tools: "*"');
      expect(error).toContain("advertised no tool");
      expect(error).toContain("hidden_tools");
      expect(error).not.toContain(`Check integrations_configuration["${INTEGRATION_ID}"].tools`);
    } finally {
      await result.shutdown();
    }
  });

  it("still reports ok for a healthy integration (no regression)", async () => {
    const result = await boot(healthySpec());
    try {
      expect(result.report.ok).toBe(true);
      expect(result.failed).toEqual([]);
      expect(result.spawned).toHaveLength(1);
      expect(result.spawned[0]!.toolCount).toBe(1);
      expect(result.tools.map((t) => t.descriptor.name)).toEqual(["gbp__echo"]);
    } finally {
      await result.shutdown();
    }
  });
});

describe("assertIntegrationExposesTools", () => {
  it("throws for an integration with 0 tools, naming the manifest key", () => {
    expect(() => assertIntegrationExposesTools(zeroToolSpec(), 0)).toThrow(
      `integrations_configuration["${INTEGRATION_ID}"].tools`,
    );
    expect(() => assertIntegrationExposesTools(zeroToolSpec(), 0)).toThrow("nothing callable");
  });

  it("does not throw when each selected tool is unavailable: the run is degraded, not misconfigured", () => {
    expect(() =>
      assertIntegrationExposesTools(zeroToolSpec(), 0, [{ name: "x", reason: "blocked_in_space" }]),
    ).not.toThrow();
  });

  it("does not throw when at least one tool was registered", () => {
    expect(() => assertIntegrationExposesTools(healthySpec(), 1)).not.toThrow();
    expect(() => assertIntegrationExposesTools(healthySpec(), 3)).not.toThrow();
  });
});
