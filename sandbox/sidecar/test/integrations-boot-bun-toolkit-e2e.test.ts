// SPDX-License-Identifier: Apache-2.0

/**
 * Bun Toolkit reference local integration — REAL spawned bun MCP server e2e.
 *
 * Boots the `@appstrate/bun-toolkit` dev fixture (a complex, multi-tool,
 * zero-dependency Bun MCP server, a versioned test fixture under
 * `./fixtures/bun-toolkit/`) through the full `bootIntegrations` loop and
 * exercises its Bun-native tools. Proves a local-source integration whose
 * inline server runs end-to-end — including that the spawned process is
 * long-lived (bun:sqlite state survives across separate tool calls) and that it
 * genuinely runs on Bun (system_info).
 *
 * Runs on the process adapter (its hermetic test registration): bun servers spawn as host
 * subprocesses via the process adapter (`HOST_INTERPRETER_BY_TYPE["bun"]`), no
 * Docker. The spec is built directly (server-only: no credential, no MITM) so
 * the test needs neither a platform DB nor openssl.
 */

import { describe, it, expect } from "bun:test";
import { recordingCallReporter } from "./helpers/call-journal.ts";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { zipArtifact } from "@appstrate/core/zip";
import { validateManifest } from "@appstrate/core/validation";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { bootIntegrations } from "../integrations-boot.ts";
import { HERMETIC_PROCESS_ADAPTER_ID } from "./helpers/hermetic-process-adapter.ts";
import { installPassthroughRunnerExec } from "./helpers/runner-exec.ts";

const CONN_A = { id: "conn-a", label: "work", accountId: null };

const FIXTURE_DIR = path.join(import.meta.dir, "fixtures/bun-toolkit");
const INTEG_ID = "@appstrate/bun-toolkit";
const NAMESPACE = "buntoolkit";

/** The integration archive the sidecar fetches + spawns (manifest + server code). */
function integrationBundleBytes(): Uint8Array {
  return zipArtifact({
    "manifest.json": new Uint8Array(readFileSync(path.join(FIXTURE_DIR, "manifest.json"))),
    "server.ts": new Uint8Array(readFileSync(path.join(FIXTURE_DIR, "server.ts"))),
  });
}

function spec(): IntegrationSpawnSpec {
  return {
    integrationId: INTEG_ID,
    namespace: NAMESPACE,
    connection: CONN_A,
    sourceKind: "local",
    manifest: {
      name: INTEG_ID,
      version: "1.0.0",
      // The process adapter runs `.ts` under bun (`HOST_INTERPRETER_BY_TYPE["bun"]`).
      // The manifest declares `node`, but this synthetic
      // spec pins `bun` so the host subprocess runs the TypeScript entry directly.
      server: { type: "bun", entry_point: "./server.ts" },
    },
    spawnEnv: {},
    // Native-tool subset under test (fetch_echo needs creds + MITM).
    toolAllowlist: ["kv_set", "kv_get", "kv_list", "hash", "uuid", "system_info"],
  };
}

function makePlatformFetch(): typeof fetch {
  const bundle = integrationBundleBytes();
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/internal/integration-bundle/")) {
      return new Response(bundle, { status: 200 });
    }
    return new Response(JSON.stringify({ detail: `unexpected platform call: ${url}` }), {
      status: 404,
    });
  }) as unknown as typeof fetch;
}

async function call(
  boot: Awaited<ReturnType<typeof bootIntegrations>>,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const t = boot.tools.find((x) => x.descriptor.name === `${NAMESPACE}__${tool}`);
  expect(t).toBeDefined();
  const res = await t!.handler(args, {} as never);
  const text = (res.content?.[0] as { text?: string } | undefined)?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("@appstrate/bun-toolkit — complex bun integration (e2e)", () => {
  it("boots as a bun subprocess (process mode) and exercises Bun-native tools", async () => {
    const prevAdapter = process.env.INTEGRATION_RUNTIME_ADAPTER;
    process.env.INTEGRATION_RUNTIME_ADAPTER = HERMETIC_PROCESS_ADAPTER_ID;
    // The process adapter refuses a local runner it cannot drop privilege
    // for; this e2e wants the real bun subprocess, so it supplies the
    // wrapper the Firecracker guest supervisor supplies in production.
    const runnerExec = await installPassthroughRunnerExec();

    let boot: Awaited<ReturnType<typeof bootIntegrations>> | null = null;
    const { reporter, records } = recordingCallReporter();
    try {
      boot = await bootIntegrations([spec()], {
        platformApiUrl: "http://platform.local",
        runToken: "run-tok-toolkit",
        callReporter: reporter,
        fetchFn: makePlatformFetch(),
      });

      expect(boot.failed).toEqual([]);
      expect(boot.spawned.length).toBe(1);

      // Boot report: healthy (ok), one declared integration, and a per-phase
      // trail the agent relays into the run log — the runtime-adapter line
      // plus this integration's spawn/connect breadcrumb.
      expect(boot.report.ok).toBe(true);
      expect(boot.report.declaredConnections).toBe(1);
      expect(boot.report.adapter).toBe("process");
      const messages = boot.report.breadcrumbs.map((b) => b.message);
      expect(messages.some((m) => m.startsWith("runtime adapter: process"))).toBe(true);
      expect(messages.some((m) => m.includes(spec().integrationId) && m.includes("ready"))).toBe(
        true,
      );

      // The allowlisted native tools are exposed (and only those).
      const names = boot.tools.map((t) => t.descriptor.name).filter((n) => n.startsWith(NAMESPACE));
      expect(names).toContain(`${NAMESPACE}__kv_set`);
      expect(names).toContain(`${NAMESPACE}__system_info`);
      expect(names).not.toContain(`${NAMESPACE}__fetch_echo`); // not in allowlist

      // It genuinely runs on Bun.
      const info = await call(boot, "system_info", {});
      expect(info.runtime).toBe("bun");
      expect(typeof info.bunVersion).toBe("string");

      // bun:sqlite state persists across SEPARATE tool calls → proves a single
      // long-lived subprocess, not a stateless invocation.
      expect(await call(boot, "kv_get", { key: "alpha" })).toMatchObject({ value: null });
      await call(boot, "kv_set", { key: "alpha", value: "one" });
      await call(boot, "kv_set", { key: "beta", value: "two" });
      expect(await call(boot, "kv_get", { key: "alpha" })).toMatchObject({ value: "one" });
      expect(await call(boot, "kv_list", {})).toMatchObject({ count: 2 });

      // Bun.CryptoHasher — known sha256("hello").
      expect(await call(boot, "hash", { input: "hello", algorithm: "sha256" })).toMatchObject({
        hex: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      });

      const uuids = (await call(boot, "uuid", { count: 3 })).uuids as string[];
      expect(uuids).toHaveLength(3);

      // No MITM in front of this runner: one journal row per tools/call, none for the
      // handshake or the listing, with no host (the runner's upstream is not seen).
      expect(records).toHaveLength(8);
      for (const row of records) {
        expect(row).toMatchObject({
          integration_id: INTEG_ID,
          connection_id: CONN_A.id,
          method: "POST",
          host: null,
          outcome: "200",
        });
      }
    } finally {
      if (boot) await boot.shutdown();
      await runnerExec.restore();
      if (prevAdapter === undefined) delete process.env.INTEGRATION_RUNTIME_ADAPTER;
      else process.env.INTEGRATION_RUNTIME_ADAPTER = prevAdapter;
    }
  }, 30_000);
});

describe("@appstrate/bun-toolkit fixtures", () => {
  it("the integration manifest is a native AFPS local-source integration", () => {
    const raw = readFileSync(path.join(FIXTURE_DIR, "manifest.json"), "utf-8");
    const result = validateManifest(JSON.parse(raw));
    expect(result.valid).toBe(true);
    if (!result.valid) throw new Error(result.errors.join(", "));

    const m = result.manifest as unknown as {
      source: { kind: string; server?: { type: string; entry_point: string } };
      _meta?: Record<string, { auths?: Record<string, unknown> }>;
      auths: Record<
        string,
        { type: string; delivery: { http: { in: string; name: string; value: string } } }
      >;
      tools_policy: Record<string, { required_scopes?: Record<string, string[]> }>;
    };
    expect(m.source.kind).toBe("local");
    expect(m.source.server?.entry_point).toBe("./server.ts");
    // api_call is additive (vendor `_meta`) on a local source — the `primary`
    // auth is opted into the api_call tool the platform serves beside the
    // spawned MCP server.
    expect(m._meta?.["dev.appstrate/api"]?.auths).toHaveProperty("primary");
    expect(m.auths.primary!.type).toBe("api_key");
    expect(m.auths.primary!.delivery.http.name).toBe("X-Toolkit-Token");
    expect(m.auths.primary!.delivery.http.value).toBe("{$credential.api_key}");
    expect(m.tools_policy.fetch_echo!.required_scopes).toEqual({ primary: ["read"] });
  });
});
