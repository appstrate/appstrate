// SPDX-License-Identifier: Apache-2.0

/**
 * Integration boot prepares its connections concurrently and registers them
 * in spec order.
 *
 * Booting them one after the other made the boot cost the SUM of every
 * connection, so an agent with enough of them outlasted the sidecar's `/mcp`
 * wait on every run. Three properties are pinned here, each against the
 * bundle fetch — the first thing every local runner's preparation awaits:
 *
 *   - preparation overlaps: several connections are in flight at once;
 *   - it is bounded: never more than the boot's concurrency limit;
 *   - registration does NOT follow completion order: the namespace a
 *     connection gets, and its place in the report, depend on the spec order
 *     alone, so a run's tool names do not change with network timing.
 *
 * Every runner is an in-process MCP server with one `echo` tool, so nothing
 * is spawned.
 */

import { describe, expect, it } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { noCallReporter } from "./helpers/call-journal.ts";
import {
  RUNNER_BUNDLE,
  registerInProcessRunnerAdapter,
  withAdapter,
} from "./helpers/in-process-runner-adapter.ts";
import { bootIntegrations } from "../integrations-boot.ts";

const BOOT_CONCURRENCY = 8;
const ADAPTER_ID = registerInProcessRunnerAdapter();

function localSpec(integrationId: string, namespace: string): IntegrationSpawnSpec {
  return {
    integrationId,
    namespace,
    connection: { id: `conn-${namespace}`, label: integrationId, accountId: null },
    sourceKind: "local",
    manifest: {
      name: integrationId,
      version: "1.0.0",
      server: { type: "bun", entry_point: "./server.ts" },
    },
    spawnEnv: {},
  } as IntegrationSpawnSpec;
}

/**
 * A platform whose bundle answer is released by the test. `release` receives
 * the integration ids currently waiting and returns the ones to answer.
 */
function gatedPlatform(release: (waiting: readonly string[]) => readonly string[]) {
  const waiting = new Map<string, () => void>();
  let maxInFlight = 0;
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const prefix = "/internal/integration-bundle/";
    if (!url.pathname.startsWith(prefix)) {
      return new Response(JSON.stringify({ detail: `unexpected: ${url}` }), { status: 404 });
    }
    const integrationId = decodeURIComponent(url.pathname.slice(prefix.length));
    await new Promise<void>((resolve) => {
      waiting.set(integrationId, resolve);
      maxInFlight = Math.max(maxInFlight, waiting.size);
      // Decide on a later tick: every connection the boot starts in this
      // pass has then had the chance to arrive.
      setTimeout(() => {
        for (const id of release([...waiting.keys()])) {
          waiting.get(id)?.();
          waiting.delete(id);
        }
      }, 0);
    });
    return new Response(RUNNER_BUNDLE, { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, maxInFlight: () => maxInFlight };
}

function boot(specs: IntegrationSpawnSpec[], fetchFn: typeof fetch) {
  return withAdapter(ADAPTER_ID, () =>
    bootIntegrations(specs, {
      platformApiUrl: "http://platform.local",
      runToken: "run-token",
      fetchFn,
      callReporter: noCallReporter,
    }),
  );
}

describe("integration boot — concurrent preparation, ordered registration", () => {
  it("prepares connections at once: none is answered until all of them wait", async () => {
    const ids = ["@t/drive-a", "@t/drive-b", "@t/drive-c"];
    // Answers nobody until every connection is waiting. A boot that prepared
    // them one after the other would never get its first answer.
    const platform = gatedPlatform((waiting) => (waiting.length === ids.length ? waiting : []));
    const result = await boot(
      ids.map((id, i) => localSpec(id, `drive_${i}`)),
      platform.fetchFn,
    );
    try {
      expect(result.report.ok).toBe(true);
      expect(result.spawned.map((entry) => entry.integrationId)).toEqual(ids);
    } finally {
      await result.shutdown();
    }
  });

  it("never prepares more connections at once than its limit", async () => {
    const ids = Array.from({ length: BOOT_CONCURRENCY * 2 + 3 }, (_, i) => `@t/drive-${i}`);
    // Answers a full wave, or the last, shorter one.
    let answered = 0;
    const platform = gatedPlatform((waiting) => {
      const lastWave = ids.length - answered <= waiting.length;
      if (waiting.length < BOOT_CONCURRENCY && !lastWave) return [];
      answered += waiting.length;
      return waiting;
    });
    const result = await boot(
      ids.map((id, i) => localSpec(id, `drive_${i}`)),
      platform.fetchFn,
    );
    try {
      expect(result.report.ok).toBe(true);
      expect(result.spawned).toHaveLength(ids.length);
      expect(platform.maxInFlight()).toBe(BOOT_CONCURRENCY);
    } finally {
      await result.shutdown();
    }
  });

  it("registers in spec order, whichever connection answers first", async () => {
    // Two packages whose namespaces normalise to the same slug: the first to
    // REGISTER keeps it, the other is suffixed `_2`. The second spec's
    // bundle is answered first, the first spec's only afterwards.
    const first = localSpec("@scope/drive", "@scope/drive");
    const second = localSpec("@other/drive", "scope_drive");
    const order: string[] = [];
    const platform = gatedPlatform((waiting) => {
      if (waiting.length === 2) {
        order.push("@other/drive");
        return ["@other/drive"];
      }
      if (order.length === 1 && waiting.includes("@scope/drive")) {
        order.push("@scope/drive");
        return ["@scope/drive"];
      }
      return [];
    });
    const result = await boot([first, second], platform.fetchFn);
    try {
      expect(order).toEqual(["@other/drive", "@scope/drive"]);
      expect(result.report.ok).toBe(true);
      expect(result.tools.map((tool) => tool.descriptor.name)).toEqual([
        "scope_drive__echo",
        "scope_drive_2__echo",
      ]);
      expect(result.spawned.map((entry) => entry.integrationId)).toEqual([
        "@scope/drive",
        "@other/drive",
      ]);
      const ready = result.report.breadcrumbs
        .map((crumb) => crumb.message)
        .filter((message) => message.endsWith(" · ready"));
      expect(ready.map((message) => message.split(" ")[0])).toEqual([
        "@scope/drive",
        "@other/drive",
      ]);
    } finally {
      await result.shutdown();
    }
  });
});
