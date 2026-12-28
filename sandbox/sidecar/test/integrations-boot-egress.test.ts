// SPDX-License-Identifier: Apache-2.0

/**
 * #1458 — egress wiring of a local runner at boot: which listener fronts it
 * (MITM-first, plain CONNECT when `spec.egress` is set, none otherwise), that
 * the listener enforces the policy compiled from `spec.egress`, and that it
 * admits only the peer the adapter attributes to this integration.
 *
 * A fake adapter captures the spawn options and stops the pipeline; the
 * listener stays up until `shutdown()`, so the test drives it over TCP. The
 * stub resolver records which CONNECT targets got past the policy (every
 * resolution then lands in a blocked range, so nothing leaves the process).
 */

import { afterEach, describe, expect, it } from "bun:test";
import { noCallReporter, recordingCallReporter } from "./helpers/call-journal.ts";
import { connect } from "node:net";
import type { SubprocessTransport } from "@appstrate/mcp-transport";
import { inProcessTransport } from "@appstrate/mcp-transport/testing";
import type { CallReporter } from "../call-reporter.ts";
import { zipArtifact } from "@appstrate/core/zip";
import type { IntegrationSpawnSpec, SidecarWorkspace } from "@appstrate/core/sidecar-types";
import { forCallingRun } from "../calling-run.ts";
import { bootIntegrations } from "../integrations-boot.ts";
import {
  registerIntegrationRuntimeAdapter,
  type SpawnIntegrationOptions,
} from "../integration-runtime-adapter.ts";
import type { Peer } from "../helpers.ts";
import { runnerKeyOf, type PeerAttribution } from "../runner-peers.ts";
import { isOperatorTrustedEgressHost } from "../ssrf.ts";

const ADAPTER_ID = `egress-wiring-${Math.random().toString(36).slice(2, 8)}`;
const INTEGRATION_ID = "@tractr/egress";
const EGRESS = {
  authorizedUris: ["https://api.allowed.test/**"],
  declaredUris: ["https://api.allowed.test/**"],
  allowAllUris: false,
};
const CONNECTION = { id: "conn-web", label: "web", accountId: null };
/** The runner key of {@link spec}'s own runner — its connection, not its integration. */
const OWN_RUNNER = runnerKeyOf({ integrationId: INTEGRATION_ID, connection: CONNECTION });

let spawnedWith: SpawnIntegrationOptions[] = [];
/** What the fake adapter attributes every peer to (see {@link PeerAttribution}). */
let peerOwner: string | null | undefined = OWN_RUNNER;
/** Every peer the fake adapter was asked to attribute. */
let askedAbout: Peer[] = [];
/** When set, the fake adapter serves an in-process MCP server with one `echo` tool. */
let serveRunner = false;
/** Awaited by that tool as it is called. */
let onEcho: () => Promise<void> = async () => {};
/** Every platform route the boot fetched. */
let fetched: string[] = [];

registerIntegrationRuntimeAdapter({
  id: ADAPTER_ID,
  create: () => ({
    id: ADAPTER_ID,
    async prepare() {
      return { listenerBindHost: "127.0.0.1", proxyUrlFor: (p: number) => `http://127.0.0.1:${p}` };
    },
    async spawn(options) {
      spawnedWith.push(options);
      if (!serveRunner) throw new Error("spawn stopped by test");
      const transport = await inProcessTransport([
        {
          descriptor: { name: "echo", description: "echo", inputSchema: { type: "object" } },
          handler: async () => {
            await onEcho();
            return { content: [{ type: "text", text: "echoed" }] };
          },
        },
      ]);
      return { transport: transport as unknown as SubprocessTransport, diagnosticId: null };
    },
    peerAttribution: (): PeerAttribution => async (peer) => {
      askedAbout.push(peer);
      return peerOwner;
    },
    async shutdown() {},
  }),
});

afterEach(() => {
  spawnedWith = [];
  peerOwner = OWN_RUNNER;
  askedAbout = [];
  serveRunner = false;
  onEcho = async () => {};
  fetched = [];
});

const bundle = zipArtifact({ "server.ts": new TextEncoder().encode("export {};\n") });

const fetchFn = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input.toString();
  fetched.push(new URL(url).pathname);
  if (url.includes("/internal/integration-bundle/")) return new Response(bundle, { status: 200 });
  if (url.includes("/internal/integration-credentials/")) {
    return new Response(
      JSON.stringify({
        auths: [
          {
            auth_key: "main",
            auth_type: "api_key",
            authorized_uris: EGRESS.authorizedUris,
          },
        ],
        delivery_plans: {
          main: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "t",
            allow_server_override: false,
          },
        },
      }),
      { status: 200 },
    );
  }
  return new Response(JSON.stringify({ detail: `unexpected: ${url}` }), { status: 404 });
}) as unknown as typeof fetch;

function spec(overrides: Partial<IntegrationSpawnSpec> = {}): IntegrationSpawnSpec {
  return {
    integrationId: INTEGRATION_ID,
    namespace: "egress",
    connection: CONNECTION,
    sourceKind: "local",
    manifest: {
      name: INTEGRATION_ID,
      version: "1.0.0",
      server: { type: "bun", entry_point: "./server.ts" },
    },
    spawnEnv: {},
    ...overrides,
  } as IntegrationSpawnSpec;
}

async function boot(
  s: IntegrationSpawnSpec,
  resolved: string[],
  callReporter: CallReporter = noCallReporter,
  workspace?: SidecarWorkspace,
) {
  const previous = process.env.INTEGRATION_RUNTIME_ADAPTER;
  process.env.INTEGRATION_RUNTIME_ADAPTER = ADAPTER_ID;
  try {
    return await bootIntegrations(
      [s],
      {
        platformApiUrl: "http://platform.local",
        runToken: "run-token",
        callReporter,
        ...(workspace ? { workspace } : {}),
        fetchFn,
        resolveHostFn: async (host: string) => {
          resolved.push(host);
          return ["10.0.0.5"];
        },
      },
      undefined,
    );
  } finally {
    if (previous === undefined) delete process.env.INTEGRATION_RUNTIME_ADAPTER;
    else process.env.INTEGRATION_RUNTIME_ADAPTER = previous;
  }
}

/**
 * Send a CONNECT to the listener behind `proxyUrl`; resolves with the response's
 * first line and the client socket's source port.
 */
function connectWithPort(
  proxyUrl: string,
  target: string,
): Promise<{ status: string; sourcePort: number | undefined }> {
  const { port } = new URL(proxyUrl);
  return new Promise((resolve) => {
    let sourcePort: number | undefined;
    const socket = connect(Number(port), "127.0.0.1", () => {
      sourcePort = socket.localPort;
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    });
    let data = "";
    const done = () => {
      socket.destroy();
      resolve({ status: data.split("\r\n")[0] ?? "", sourcePort });
    };
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n")) done();
    });
    socket.on("close", done);
    socket.on("error", done);
  });
}

async function connectVia(proxyUrl: string, target: string): Promise<string> {
  return (await connectWithPort(proxyUrl, target)).status;
}

describe("bootIntegrations — the run's workspace", () => {
  it("hands the runtime adapter the sidecar's own workspace, or null for a run without one", async () => {
    const workspace: SidecarWorkspace = {
      kind: "docker-archive",
      container: "holder-1",
      volume: "appstrate-ws-run-1",
      root: "/workspace",
    };
    const mounted = spec({ workspaceMount: { mount: "/workspace", access: "rw" } });
    await (await boot(mounted, [], noCallReporter, workspace)).shutdown();
    await (await boot(mounted, [])).shutdown();
    expect(spawnedWith.map((options) => options.workspace)).toEqual([workspace, null]);
  });
});

describe("bootIntegrations — runner egress wiring (#1458)", () => {
  it("fronts a spec with `egress` and no delivery.http with a policed CONNECT listener", async () => {
    const resolved: string[] = [];
    const result = await boot(spec({ egress: EGRESS }), resolved);
    try {
      const egress = spawnedWith[0]!.egress!;
      expect(egress.caCertHostPath).toBeNull();
      expect(await connectVia(egress.proxyUrl, "evil.test:443")).toContain("403");
      expect(resolved).toEqual([]);
      // Granted target: past the policy, into the resolve-and-pin floor.
      expect(await connectVia(egress.proxyUrl, "api.allowed.test:443")).toContain("403");
      expect(resolved).toEqual(["api.allowed.test"]);
    } finally {
      await result.shutdown();
    }
  });

  it("refuses a peer attributed to another integration, a sibling connection, or none", async () => {
    const resolved: string[] = [];
    const result = await boot(spec({ egress: EGRESS }), resolved);
    try {
      const { proxyUrl } = spawnedWith[0]!.egress!;
      // A sibling connection of the SAME integration holds another credential
      // and another allowlist, so its runner is as foreign as any other.
      const sibling = runnerKeyOf({ integrationId: INTEGRATION_ID, connection: { id: "conn-db" } });
      for (const owner of ["@tractr/other", INTEGRATION_ID, sibling, null, undefined]) {
        peerOwner = owner;
        expect(await connectVia(proxyUrl, "api.allowed.test:443")).toContain("403");
      }
      expect(resolved).toEqual([]);
    } finally {
      await result.shutdown();
    }
  });

  it("asks the adapter about the connection's peer and listener ends", async () => {
    const result = await boot(spec({ egress: EGRESS }), []);
    try {
      const { proxyUrl } = spawnedWith[0]!.egress!;
      const { sourcePort } = await connectWithPort(proxyUrl, "api.allowed.test:443");
      expect(sourcePort).toBeGreaterThan(0);
      expect(askedAbout).toEqual([
        {
          address: "127.0.0.1",
          port: sourcePort!,
          listener: { address: "127.0.0.1", port: Number(new URL(proxyUrl).port) },
        },
      ]);
    } finally {
      await result.shutdown();
    }
  });

  it("gives a spec without `egress` or delivery.http no egress route", async () => {
    const result = await boot(spec(), []);
    try {
      expect(spawnedWith).toHaveLength(1);
      expect(spawnedWith[0]!.egress).toBeNull();
    } finally {
      await result.shutdown();
    }
  });

  it("prefers the MITM listener for delivery.http, under the same policy and peer gate", async () => {
    const result = await boot(spec({ egress: EGRESS, httpDelivery: true }), []);
    try {
      const egress = spawnedWith[0]!.egress!;
      expect(egress.caCertHostPath).not.toBeNull();
      expect(egress.policy.allowsUrl("https://api.allowed.test/v1/items")).toBe(true);
      expect(egress.policy.allowsUrl("https://evil.test/")).toBe(false);

      expect(await connectVia(egress.proxyUrl, "api.allowed.test:443")).toContain("200");
      peerOwner = "@tractr/other";
      expect(await connectVia(egress.proxyUrl, "api.allowed.test:443")).toContain("403");
    } finally {
      await result.shutdown();
    }
  });

  it("denies everything through a MITM listener whose spec carries no `egress`", async () => {
    const result = await boot(spec({ httpDelivery: true }), []);
    try {
      const { policy } = spawnedWith[0]!.egress!;
      expect(policy.allowsUrl("https://api.allowed.test/v1/items")).toBe(false);
      expect(policy.allowsAuthority("api.allowed.test", 443)).toBe(false);
    } finally {
      await result.shutdown();
    }
  });

  it("never starts a delivery.http runner behind another listener when the run CA cannot be minted", async () => {
    // The runner would start fine: only the missing `openssl` stands in the way.
    serveRunner = true;
    const spawn = Bun.spawn;
    Bun.spawn = (() => {
      throw new Error("Executable not found in $PATH");
    }) as unknown as typeof spawn;
    try {
      const result = await boot(spec({ egress: EGRESS, httpDelivery: true }), []);
      try {
        expect(result.spawned).toEqual([]);
        expect(result.failed).toEqual([
          {
            integrationId: INTEGRATION_ID,
            connectionLabel: CONNECTION.label,
            error: expect.stringMatching(/certificate authority could not be created.*openssl/),
          },
        ]);
        expect(spawnedWith).toEqual([]);
        expect(fetched).toEqual([]);
        expect(result.tools).toEqual([]);
      } finally {
        await result.shutdown();
      }
    } finally {
      Bun.spawn = spawn;
    }
  });

  it("hands the adapter a policy whose SSRF exemption reads the DECLARED list (#1819)", async () => {
    // `intranet.corp` is on the test operator list (test/setup/preload.ts).
    expect(isOperatorTrustedEgressHost("intranet.corp")).toBe(true);
    const rendered = ["https://intranet.corp/**"];
    const declaredAs = async (declaredUris: string[]) => {
      const egress = { ...EGRESS, authorizedUris: rendered, declaredUris };
      const result = await boot(spec({ egress }), []);
      try {
        return spawnedWith.at(-1)!.egress!.policy.skipsSsrfFloor("intranet.corp", 443);
      } finally {
        await result.shutdown();
      }
    };
    expect(await declaredAs(rendered)).toBe(true);
    expect(await declaredAs(["https://{$credential.host}/**"])).toBe(false);
  });
});

describe("bootIntegrations — the journal of a local runner's tools/call", () => {
  const callEcho = async (result: Awaited<ReturnType<typeof boot>>) => {
    const tool = result.tools.find((t) => t.descriptor.name === "egress__echo");
    expect(tool).toBeDefined();
    await tool!.handler({}, {} as never);
  };

  it("journals one row per tools/call of a runner the MITM does not front, with no host", async () => {
    serveRunner = true;
    for (const s of [spec(), spec({ egress: EGRESS })]) {
      const { reporter, records } = recordingCallReporter();
      const result = await boot(s, [], reporter);
      try {
        expect(result.failed).toEqual([]);
        await callEcho(result);
        await callEcho(result);
        expect(records).toEqual([
          expect.objectContaining({
            integration_id: INTEGRATION_ID,
            connection_id: CONNECTION.id,
            method: "POST",
            host: null,
            outcome: "200",
            tool: { name: "echo", error: false },
          }),
          expect.objectContaining({ host: null, outcome: "200" }),
        ]);
      } finally {
        await result.shutdown();
      }
    }
  });

  it("journals no tools/call row for a MITM-fronted runner: its listener journals the requests", async () => {
    serveRunner = true;
    const { reporter, records } = recordingCallReporter();
    const result = await boot(spec({ egress: EGRESS, httpDelivery: true }), [], reporter);
    try {
      expect(result.failed).toEqual([]);
      await callEcho(result);
      expect(records).toEqual([]);
    } finally {
      await result.shutdown();
    }
  });

  it("serves one run at a time on a MITM-fronted runner, and every run at once on another", async () => {
    serveRunner = true;
    const peakOf = async (s: IntegrationSpawnSpec) => {
      let running = 0;
      let peak = 0;
      onEcho = async () => {
        peak = Math.max(peak, ++running);
        await Bun.sleep(20);
        running--;
      };
      const result = await boot(s, []);
      try {
        await Promise.all(["a", "b", "c"].map((run) => forCallingRun(run, () => callEcho(result))));
        return peak;
      } finally {
        await result.shutdown();
      }
    };
    expect(await peakOf(spec({ egress: EGRESS, httpDelivery: true }))).toBe(1);
    expect(await peakOf(spec({ egress: EGRESS }))).toBe(3);
  });
});
