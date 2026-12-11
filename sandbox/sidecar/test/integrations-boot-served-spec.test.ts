// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar runs local MCP servers only: the platform serves a remote or a
 * serverless (`none`) source, and every `api_call`, itself, and strips
 * `apiCalls` from what it sends here. A spec outside that contract fails boot
 * for its own integration, with the reason, instead of being silently ignored;
 * the specs beside it boot as usual.
 */

import { describe, expect, it } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { bootIntegrations } from "../integrations-boot.ts";
import { IntegrationReadiness } from "../integrations-readiness.ts";
import { noCallReporter } from "./helpers/call-journal.ts";
import {
  RUNNER_BUNDLE,
  registerInProcessRunnerAdapter,
  withAdapter,
} from "./helpers/in-process-runner-adapter.ts";

const ADAPTER_ID = registerInProcessRunnerAdapter();

function localSpec(integrationId: string, namespace: string): IntegrationSpawnSpec {
  return {
    integrationId,
    namespace,
    connection: { id: `conn-${namespace}`, label: namespace, accountId: null },
    sourceKind: "local",
    manifest: {
      name: integrationId,
      version: "1.0.0",
      server: { type: "bun", entry_point: "./server.ts" },
    },
    spawnEnv: {},
  } as IntegrationSpawnSpec;
}

const remote = {
  ...localSpec("@vendor/remote", "remote"),
  sourceKind: "remote",
  manifest: {
    name: "@vendor/remote",
    version: "1.0.0",
    server: { url: "https://mcp.example.test/mcp", transport: "streamable-http" },
  },
} as unknown as IntegrationSpawnSpec;

const serverless = {
  ...localSpec("@vendor/serverless", "serverless"),
  sourceKind: "none",
  manifest: { name: "@vendor/serverless", version: "1.0.0" },
} as IntegrationSpawnSpec;

const withApiCalls = {
  ...localSpec("@vendor/api", "api"),
  apiCalls: [{ authKey: "main", toolName: "api_call", authorizedUris: ["https://api.test/**"] }],
} as IntegrationSpawnSpec;

const noServer = {
  ...localSpec("@vendor/serverless-local", "noserver"),
  manifest: { name: "@vendor/serverless-local", version: "1.0.0" },
} as IntegrationSpawnSpec;

const healthy = localSpec("@vendor/local", "local");

describe("bootIntegrations — a spec the sidecar does not serve", () => {
  it("fails that integration's boot with the reason, and boots the others", async () => {
    const specs = [remote, serverless, withApiCalls, noServer, healthy];
    const calls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      calls.push(url.pathname);
      return url.pathname.startsWith("/internal/integration-bundle/")
        ? new Response(RUNNER_BUNDLE, { status: 200 })
        : new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const readiness = new IntegrationReadiness(specs);
    const result = await withAdapter(ADAPTER_ID, () =>
      bootIntegrations(specs, {
        platformApiUrl: "http://platform.local",
        runToken: "run-token",
        callReporter: noCallReporter,
        fetchFn,
        readiness,
      }),
    );
    try {
      const expected = [
        {
          integrationId: "@vendor/remote",
          connectionLabel: "remote",
          error:
            'integration @vendor/remote: a "remote" source is served by the platform, never by the sidecar, which runs local MCP servers only',
        },
        {
          integrationId: "@vendor/serverless",
          connectionLabel: "serverless",
          error:
            'integration @vendor/serverless: a "none" source is served by the platform, never by the sidecar, which runs local MCP servers only',
        },
        {
          integrationId: "@vendor/api",
          connectionLabel: "api",
          error:
            "integration @vendor/api: the spec carries apiCalls; api_call is served by the platform, never by the sidecar",
        },
        {
          integrationId: "@vendor/serverless-local",
          connectionLabel: "noserver",
          error:
            "integration @vendor/serverless-local: the local spec has no manifest.server to spawn",
        },
      ];
      expect(result.failed).toEqual(expected);
      expect(result.report.ok).toBe(false);
      expect(readiness.report().integrations.map((entry) => [entry.state, entry.error])).toEqual([
        ...expected.map((entry) => ["failed", entry.error]),
        ["ready", undefined],
      ]);
      // None of the refused specs reached the platform: only the served one fetched its runner.
      expect(calls).toEqual(["/internal/integration-bundle/@vendor/local"]);
      expect(result.spawned.map((entry) => entry.integrationId)).toEqual(["@vendor/local"]);
      expect(result.tools.map((tool) => tool.descriptor.name)).toEqual(["local__echo"]);
    } finally {
      await result.shutdown();
    }
  });
});
