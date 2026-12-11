// SPDX-License-Identifier: Apache-2.0

/**
 * Per-integration readiness (`GET /integrations?wait_ms=`): a local integration that boots is
 * `ready` with the tools it exposes and the fingerprint of each listed definition, one whose
 * bundle cannot be fetched is `failed` with its error, and neither hides the other. The route
 * holds its answer while a spec is still starting, up to `wait_ms`.
 *
 * The local server is the bun-toolkit fixture on the hermetic process adapter, as in
 * `integrations-boot-bun-toolkit-e2e.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { zipArtifact } from "@appstrate/core/zip";
import {
  OBSERVED_TOOLS_MAX_BYTES,
  OBSERVED_TOOLS_MAX_COUNT,
  SIDECAR_AUTH_HEADER,
  type IntegrationSpawnSpec,
} from "@appstrate/core/sidecar-types";
import { toolDefinitionFingerprint } from "@appstrate/mcp-transport";
import { bootIntegrations } from "../integrations-boot.ts";
import { IntegrationReadiness } from "../integrations-readiness.ts";
import { createApp } from "../app.ts";
import { noCallReporter } from "./helpers/call-journal.ts";
import { HERMETIC_PROCESS_ADAPTER_ID } from "./helpers/hermetic-process-adapter.ts";
import { installPassthroughRunnerExec } from "./helpers/runner-exec.ts";

const FIXTURE_DIR = path.join(import.meta.dir, "fixtures/bun-toolkit");
const TOKEN = "readiness-test-token";

function localSpec(integrationId: string, namespace: string): IntegrationSpawnSpec {
  return {
    integrationId,
    namespace,
    connection: { id: `conn-${namespace}`, label: "default", accountId: null },
    sourceKind: "local",
    manifest: {
      name: integrationId,
      version: "1.0.0",
      server: { type: "bun", entry_point: "./server.ts" },
    },
    spawnEnv: {},
    toolAllowlist: ["hash", "uuid"],
  };
}

/** Serves the fixture's archive for `@e2e/good` and a 404 for any other bundle. */
const platformFetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input.toString();
  if (
    url.includes("/internal/integration-bundle/") &&
    decodeURIComponent(url).includes("@e2e/good")
  ) {
    return new Response(
      zipArtifact({
        "manifest.json": new Uint8Array(readFileSync(path.join(FIXTURE_DIR, "manifest.json"))),
        "server.ts": new Uint8Array(readFileSync(path.join(FIXTURE_DIR, "server.ts"))),
      }),
      { status: 200 },
    );
  }
  return new Response(JSON.stringify({ detail: "no such bundle" }), { status: 404 });
}) as unknown as typeof fetch;

describe("IntegrationReadiness", () => {
  it("starts every spec `starting`, and `settled` returns at wait_ms while one still is", async () => {
    const readiness = new IntegrationReadiness([localSpec("@e2e/a", "a")]);
    expect(readiness.report().integrations[0]).toMatchObject({ state: "starting" });
    const started = Date.now();
    await readiness.settled(50);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(readiness.report().integrations[0]!.state).toBe("starting");
  });

  it("a whole-boot failure fails only the specs still starting", () => {
    const readiness = new IntegrationReadiness([
      localSpec("@e2e/a", "a"),
      localSpec("@e2e/b", "b"),
    ]);
    readiness.failed(0, "own error");
    readiness.bootFailed("boot raised");
    expect(readiness.report().integrations.map((e) => [e.state, e.error])).toEqual([
      ["failed", "own error"],
      ["failed", "boot raised"],
    ]);
  });
});

describe("IntegrationReadiness — the bounds the platform reads the report with", () => {
  const descriptor = (name: string, padding = 0) => ({
    name,
    inputSchema: { type: "object" as const },
    ...(padding > 0 ? { padding: "x".repeat(padding) } : {}),
  });
  const readyWith = (tools: ReturnType<typeof descriptor>[]) => {
    const readiness = new IntegrationReadiness([localSpec("@e2e/a", "a")]);
    readiness.ready(
      0,
      "a",
      tools.map((d) => ({ descriptor: d, originalName: d.name })),
      tools,
      [{ name: "gone", reason: "not_listed" }],
    );
    return readiness;
  };
  const entryOf = (readiness: IntegrationReadiness) => readiness.report().integrations[0]!;
  const toolsBytes = (readiness: IntegrationReadiness) =>
    new TextEncoder().encode(JSON.stringify(entryOf(readiness).tools)).byteLength;

  it("keeps the first OBSERVED_TOOLS_MAX_COUNT tools and names the rest listing_too_large", () => {
    const names = Array.from({ length: 600 }, (_, i) => `t${i}`);
    const readiness = readyWith(names.map((name) => descriptor(name)));
    const entry = entryOf(readiness);
    expect(entry.tools!.map((t) => t.descriptor.name)).toEqual(
      names.slice(0, OBSERVED_TOOLS_MAX_COUNT),
    );
    expect(entry.unavailable_tools).toEqual([
      { name: "gone", reason: "not_listed" },
      ...names.slice(OBSERVED_TOOLS_MAX_COUNT).map((name) => ({
        name,
        reason: "listing_too_large" as const,
      })),
    ]);
  });

  it("keeps exactly OBSERVED_TOOLS_MAX_COUNT tools whole", () => {
    const names = Array.from({ length: OBSERVED_TOOLS_MAX_COUNT }, (_, i) => `t${i}`);
    const entry = entryOf(readyWith(names.map((name) => descriptor(name))));
    expect(entry.tools).toHaveLength(OBSERVED_TOOLS_MAX_COUNT);
    expect(entry.unavailable_tools).toEqual([{ name: "gone", reason: "not_listed" }]);
  });

  it("keeps the tools whose descriptors fit OBSERVED_TOOLS_MAX_BYTES, and names a descriptor larger than the whole budget", () => {
    const big = 400 * 1024;
    const readiness = readyWith([
      descriptor("huge", 2 * 1024 * 1024),
      ...Array.from({ length: 5 }, (_, i) => descriptor(`big${i}`, big)),
      descriptor("small"),
    ]);
    const entry = entryOf(readiness);
    expect(entry.tools!.map((t) => t.descriptor.name)).toEqual(["big0", "big1", "small"]);
    expect(entry.unavailable_tools!.filter((u) => u.reason === "listing_too_large")).toEqual(
      ["huge", "big2", "big3", "big4"].map((name) => ({
        name,
        reason: "listing_too_large" as const,
      })),
    );
    expect(toolsBytes(readiness)).toBeLessThanOrEqual(OBSERVED_TOOLS_MAX_BYTES);
  });

  it("bounds the descriptors the host finally serves, which may have grown", () => {
    const readiness = readyWith([descriptor("one", 600 * 1024), descriptor("two", 300 * 1024)]);
    expect(entryOf(readiness).tools).toHaveLength(2);
    readiness.finalize([
      { descriptor: descriptor("one", 600 * 1024), handler: async () => ({ content: [] }) },
      { descriptor: descriptor("two", 500 * 1024), handler: async () => ({ content: [] }) },
    ]);
    expect(entryOf(readiness).tools!.map((t) => t.descriptor.name)).toEqual(["one"]);
    expect(entryOf(readiness).unavailable_tools).toContainEqual({
      name: "two",
      reason: "listing_too_large",
    });
    expect(toolsBytes(readiness)).toBeLessThanOrEqual(OBSERVED_TOOLS_MAX_BYTES);
  });
});

describe("GET /integrations — one ready, one failed", () => {
  it("reports each integration on its own: tools and fingerprints for the ready one, the error for the failed one", async () => {
    const prevAdapter = process.env.INTEGRATION_RUNTIME_ADAPTER;
    process.env.INTEGRATION_RUNTIME_ADAPTER = HERMETIC_PROCESS_ADAPTER_ID;
    const runnerExec = await installPassthroughRunnerExec();
    const specs = [localSpec("@e2e/missing", "missing"), localSpec("@e2e/good", "good")];
    const readiness = new IntegrationReadiness(specs);
    const app = createApp({
      config: { platformApiUrl: "http://platform.local", runToken: "rt", sidecarAuthToken: TOKEN },
      integrationsReadiness: () => readiness,
    });
    const get = (query: string) =>
      app.request(`/integrations${query}`, { headers: { [SIDECAR_AUTH_HEADER]: TOKEN } });

    let boot: Awaited<ReturnType<typeof bootIntegrations>> | null = null;
    try {
      // Asked while booting, with a wait: the answer comes once both settled.
      const pending = get("?wait_ms=20000");
      boot = await bootIntegrations(specs, {
        platformApiUrl: "http://platform.local",
        runToken: "rt",
        callReporter: noCallReporter,
        fetchFn: platformFetch,
        readiness,
      });
      const res = await pending;
      expect(res.status).toBe(200);
      const { integrations } = (await res.json()) as {
        integrations: Array<Record<string, unknown>>;
      };
      expect(integrations).toHaveLength(2);

      const [missing, good] = integrations as [Record<string, unknown>, Record<string, unknown>];
      expect(missing).toMatchObject({
        integration_id: "@e2e/missing",
        namespace: "missing",
        connection_label: "default",
        state: "failed",
      });
      expect(typeof missing.error).toBe("string");
      expect(missing.tools).toBeUndefined();

      expect(good).toMatchObject({
        integration_id: "@e2e/good",
        namespace: "good",
        state: "ready",
      });
      const tools = good.tools as Array<{ descriptor: { name: string }; fingerprint: string }>;
      expect(tools.map((t) => t.descriptor.name).sort()).toEqual(["good__hash", "good__uuid"]);
      // The fingerprint is the platform catalog's, over the definition the server listed.
      const served = boot.tools.find((t) => t.descriptor.name === "good__hash")!;
      expect(tools.find((t) => t.descriptor.name === "good__hash")!.fingerprint).toBe(
        toolDefinitionFingerprint({
          ...served.descriptor,
          name: "hash",
          _meta: undefined,
        } as never),
      );
    } finally {
      if (boot) await boot.shutdown();
      await runnerExec.restore();
      if (prevAdapter === undefined) delete process.env.INTEGRATION_RUNTIME_ADAPTER;
      else process.env.INTEGRATION_RUNTIME_ADAPTER = prevAdapter;
    }
  }, 30_000);

  it("refuses a wait_ms that is not a whole number, and answers an empty list without integrations", async () => {
    const app = createApp({
      config: { platformApiUrl: "http://platform.local", runToken: "rt", sidecarAuthToken: TOKEN },
    });
    const headers = { [SIDECAR_AUTH_HEADER]: TOKEN };
    expect((await app.request("/integrations?wait_ms=-1", { headers })).status).toBe(400);
    expect((await app.request("/integrations?wait_ms=1.5", { headers })).status).toBe(400);
    const empty = await app.request("/integrations", { headers });
    expect(await empty.json()).toEqual({ integrations: [] });
  });

  it("answers 503 boot_failed when the specs could not be read at all", async () => {
    const app = createApp({
      config: { platformApiUrl: "http://platform.local", runToken: "rt", sidecarAuthToken: TOKEN },
      integrationsReadiness: () => ({ error: "SIDECAR_INTEGRATIONS_JSON malformed" }),
    });
    const res = await app.request("/integrations", { headers: { [SIDECAR_AUTH_HEADER]: TOKEN } });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "boot_failed" });
  });
});
