// SPDX-License-Identifier: Apache-2.0

/**
 * A sandbox as the Docker sandbox backend lays it out, for the container e2e suites: the run's
 * internal network, a workspace volume and its holder (created by the platform's own
 * `createWorkspaceHolder`: the empty image, never started, read-only, no network), and the sidecar
 * container on an egress network of its own, joined to the run network as `sidecar`, with the
 * engine socket, its control port published on 127.0.0.1, and the platform's memory limit (no
 * swap). A mock platform on the host serves the `@appstrate/sandbox` archive. Every resource
 * carries the suite's own label or `appstrate.run=<runId>` like the backend's.
 *
 * The holder is created through the platform's Docker client and everything else through the
 * `docker` CLI: both must reach the same engine. Run these suites at `TEST_TIER=0`, which leaves
 * the client on the local socket; at any other tier the root preload points it at the test
 * stack's DinD.
 */

import { expect } from "bun:test";
import { join } from "node:path";
import {
  SIDECAR_AUTH_HEADER,
  SIDECAR_WORKSPACE_PIN_PATH,
  type IntegrationSpawnSpec,
} from "@appstrate/core/sidecar-types";
import { docker, dumpContainerLogs } from "./container-e2e.ts";
import { createWorkspaceHolder } from "../../../../apps/api/src/services/docker.ts";

export const SANDBOX_TOOLS = ["bash", "read", "write", "edit", "grep", "find", "ls"];

const ARCHIVE = join(import.meta.dir, "../../../../system-packages/integration-sandbox-1.0.2.afps");

export interface SandboxImages {
  sidecar: string;
  runner: string;
}

/** The sidecar container's memory limit, swap included: the platform's `SIDECAR_MEMORY_BYTES`. */
const SIDECAR_MEMORY_LIMIT = "256m";

export interface SandboxContainers {
  runId: string;
  label: string;
  sidecar: string;
  /** The holder's container name. */
  holder: string;
  runNetwork: string;
  egressNetwork: string;
  volume: string;
  /** The sidecar's control URL on the host. */
  base: string;
  /** The header carrying the sidecar token. */
  auth: Record<string, string>;
  runToken: string;
  authToken: string;
  platformPort: number;
  /** Remove every container, network and volume of the sandbox; stop the mock platform. */
  remove(): void;
}

function ok(args: string[]): string {
  const res = docker(args);
  expect(res.status, `${args.join(" ")}\n${res.stderr}`).toBe(0);
  return res.stdout.trim();
}

/** Start the sandbox and wait until its integration reports `ready`. */
export async function startSandboxContainers(options: {
  images: SandboxImages;
  resources: { memoryBytes: number; nanoCpus: number };
  /** `SIDECAR_MAX_LIFETIME_SECONDS`; absent = none. */
  maxLifetimeSeconds?: number;
  /** A tmpfs workspace of this many bytes, as a sized production workspace; absent = a disk volume. */
  workspaceBytes?: number;
  /** Integrations booted after the sandbox (served the same archive); the sandbox stays first. */
  extraSpecs?: IntegrationSpawnSpec[];
  /** What the platform grants the sandbox's network; absent = `{ network: "proxy" }`. */
  egressGrant?: Pick<IntegrationSpawnSpec, "network" | "egress">;
  /** The sidecar's egress network subnet (`docker network create --subnet`); absent = the engine's pick. */
  egressSubnet?: string;
  /** Extra sidecar environment. */
  sidecarEnv?: Record<string, string>;
}): Promise<SandboxContainers> {
  const archive = await Bun.file(ARCHIVE).bytes();
  const platform = Bun.serve({
    port: 0,
    // Every interface: on a Linux engine the sidecar reaches the host through the
    // `host.docker.internal:host-gateway` address, which a loopback-only bind does not answer.
    hostname: "0.0.0.0",
    fetch: (req) =>
      new URL(req.url).pathname.startsWith("/internal/integration-bundle/")
        ? new Response(archive)
        : new Response(null, { status: 204 }),
  });
  const stamp = `${process.pid}-${Date.now()}`;
  const runId = `run_sbx_e2e_${stamp}`;
  const tag = `sbx-e2e-${stamp}`;
  const label = `dev.appstrate.test=${tag}`;
  const runLabel = `appstrate.run=${runId}`;
  // Test values, not credentials: suites check them absent from the runner's environment.
  const runToken = `run-token-${crypto.randomUUID()}`;
  const authToken = `sidecar-auth-${crypto.randomUUID()}`;
  const names = {
    runNetwork: `appstrate-exec-${runId}`,
    egressNetwork: `${tag}-egress`,
    volume: `${tag}-ws`,
    sidecar: `${tag}-sidecar`,
  };
  let holder: string;
  const remove = () => {
    for (const filter of [runLabel, label]) {
      const ids = docker(["ps", "-aq", "--filter", `label=${filter}`]).stdout.trim();
      if (ids) docker(["rm", "-f", ...ids.split("\n")]);
    }
    docker(["network", "rm", names.runNetwork, names.egressNetwork]);
    docker(["volume", "rm", "-f", names.volume]);
    platform.stop(true);
  };

  const spec: IntegrationSpawnSpec = {
    integrationId: "@appstrate/sandbox",
    namespace: "sandbox",
    sourceKind: "local",
    manifest: {
      name: "@appstrate/sandbox",
      version: "1.0.0",
      server: { type: "pi", entry_point: "server/index.ts" },
    },
    spawnEnv: {},
    toolAllowlist: SANDBOX_TOOLS,
    workspaceMount: { mount: "/workspace", access: "rw" },
    ...(options.egressGrant ?? { network: "proxy" }),
    sized: true,
  };
  const env: Record<string, string> = {
    PLATFORM_API_URL: `http://host.docker.internal:${platform.port}`,
    RUN_TOKEN: runToken,
    PORT: "8080",
    SIDECAR_AUTH_TOKEN: authToken,
    RUN_ID: runId,
    INTEGRATION_RUNTIME_ADAPTER: "docker",
    RUNNER_IMAGE_PI: options.images.runner,
    INTEGRATIONS_TO_SPAWN_JSON: JSON.stringify([spec, ...(options.extraSpecs ?? [])]),
    WORKSPACE_HANDLE_JSON: JSON.stringify({ kind: "volume", name: names.volume }),
    SIDECAR_RUNNER_RESOURCES_JSON: JSON.stringify(options.resources),
    SIDECAR_NAMESPACES: "given",
    ...(options.maxLifetimeSeconds !== undefined
      ? { SIDECAR_MAX_LIFETIME_SECONDS: String(options.maxLifetimeSeconds) }
      : {}),
    ...options.sidecarEnv,
  };

  try {
    ok(["network", "create", "--internal", "--label", label, names.runNetwork]);
    ok([
      "network",
      "create",
      "--label",
      label,
      ...(options.egressSubnet ? ["--subnet", options.egressSubnet] : []),
      names.egressNetwork,
    ]);
    ok([
      "volume",
      "create",
      "--label",
      label,
      ...(options.workspaceBytes !== undefined
        ? [
            "--opt",
            "type=tmpfs",
            "--opt",
            "device=tmpfs",
            "--opt",
            `o=size=${options.workspaceBytes}`,
          ]
        : []),
      names.volume,
    ]);
    const holderId = await createWorkspaceHolder(runId, names.volume, "/workspace");
    holder = ok(["inspect", holderId, "--format", "{{.Name}}"]).replace(/^\//, "");
    env.SIDECAR_WORKSPACE_JSON = JSON.stringify({
      kind: "docker-archive",
      container: holder,
      volume: names.volume,
      root: "/workspace",
    });
    ok([
      "create",
      "--name",
      names.sidecar,
      "--label",
      label,
      "--label",
      runLabel,
      "--network",
      names.egressNetwork,
      "--add-host",
      "host.docker.internal:host-gateway",
      "-p",
      "127.0.0.1::8080",
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      // As in production: the sidecar keeps the workspace volume mounted, read-only, for its life.
      "-v",
      `${names.volume}:${SIDECAR_WORKSPACE_PIN_PATH}:ro`,
      // As in production (`createContainer`, apps/api/src/services/docker.ts): root for the socket,
      // with no capability, so a directory the runner made private stays closed to it.
      "--user",
      "0:0",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--sysctl",
      "net.ipv4.ip_unprivileged_port_start=0",
      "--memory",
      SIDECAR_MEMORY_LIMIT,
      "--memory-swap",
      SIDECAR_MEMORY_LIMIT,
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      options.images.sidecar,
    ]);
    ok(["network", "connect", "--alias", "sidecar", names.runNetwork, names.sidecar]);
    ok(["start", names.sidecar]);
    const port = ok(["port", names.sidecar, "8080/tcp"]).split("\n")[0]!.split(":").pop();
    const base = `http://127.0.0.1:${port}`;
    const auth = { [SIDECAR_AUTH_HEADER]: authToken };

    for (let i = 0; i < 100; i++) {
      const health = await fetch(`${base}/health`).catch(() => null);
      if (health?.ok) break;
      await Bun.sleep(200);
    }
    const ready = await fetch(`${base}/integrations?wait_ms=30000`, { headers: auth });
    const report = (await ready.json()) as { integrations: Array<{ state: string }> };
    expect(
      report.integrations[0]?.state,
      `${JSON.stringify(report)}\n${dumpContainerLogs(names.sidecar)}`,
    ).toBe("ready");
    return {
      runId,
      label,
      ...names,
      holder,
      base,
      auth,
      runToken,
      authToken,
      platformPort: platform.port!,
      remove,
    };
  } catch (err) {
    remove();
    throw err;
  }
}
