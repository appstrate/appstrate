// SPDX-License-Identifier: Apache-2.0

/**
 * Container e2e — the closed sandbox network next to its open twin, with the real sidecar and `pi`
 * runner images. Closed is what the platform sends under `SANDBOX_EGRESS=closed`: no `network`, an
 * empty egress policy, so the sidecar hands the runner its deny-all egress listener. Open is
 * `network: "proxy"`, the runner's forward proxy. Every probe runs in the runner through the
 * sandbox's own `bash` tool.
 *
 * The witness is a DESTINATION: a container on the sidecar's egress network, at an address the
 * SSRF floor counts as public (the egress network is created on a TEST-NET subnet), logging the
 * first line of every connection it accepts. Open, the runner's requests and tunnels reach it;
 * closed, the same probes leave nothing in its log, and every refusal is judged by its shape
 * (status, `Proxy-Status`, curl's exit code), never by a timeout. A container routed on the egress
 * network reaches it, so its silence is the sandbox's, not a dead address.
 *
 * Gated like the other container e2e suites (`TEST_DOCKER=1` locally, always in CI), same images
 * (`SIDECAR_E2E_IMAGE`, `RUNNER_IMAGE_PI`). Nothing here needs the engine to reach the Internet.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { createMcpHttpClient, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import { docker, dumpContainerLogs, resolveContainerE2eGate } from "./helpers/container-e2e.ts";
import { startSandboxContainers, type SandboxContainers } from "./helpers/sandbox-container.ts";

const IMAGES = {
  sidecar: process.env.SIDECAR_E2E_IMAGE ?? "appstrate-sidecar:latest",
  runner: process.env.RUNNER_IMAGE_PI ?? "appstrate-mcp-runner-pi:latest",
};
const { run: RUN } = resolveContainerE2eGate(
  "sandbox-egress-closed-docker.e2e",
  Object.values(IMAGES),
);
const RESOURCES = { memoryBytes: 536_870_912, nanoCpus: 1_500_000_000 };

type EgressGrant = Pick<IntegrationSpawnSpec, "network" | "egress">;
const CLOSED: EgressGrant = {
  egress: { authorizedUris: [], declaredUris: [], allowAllUris: false },
};
const OPEN: EgressGrant = { network: "proxy" };

/** Logs the first line of each connection on :80 and answers it 200. */
const WITNESS_SCRIPT = `
Bun.listen({ hostname: "0.0.0.0", port: 80, socket: { data(socket, data) {
  console.log("seen " + data.toString("latin1").split("\\r\\n")[0]);
  socket.end("HTTP/1.1 200 OK\\r\\nContent-Length: 7\\r\\nConnection: close\\r\\n\\r\\nwitness");
} } });
console.log("ready");
`;

interface Witness {
  ip: string;
  /** The first line of every connection it accepted, in order. */
  seen(): string[];
}

/** A sandbox (its egress network on `subnet`), the witness at `.200` of it, and an MCP client. */
async function bootSandbox(
  grant: EgressGrant,
  subnet: string,
  sidecarEnv: (witnessIp: string) => Record<string, string> = () => ({}),
) {
  const ip = subnet.replace(/\.0\/24$/, ".200");
  const sandbox = await startSandboxContainers({
    images: IMAGES,
    resources: RESOURCES,
    egressGrant: grant,
    egressSubnet: subnet,
    sidecarEnv: sidecarEnv(ip),
  });
  const witnessName = `${sandbox.sidecar}-witness`;
  const started = docker([
    "run",
    "-d",
    "--name",
    witnessName,
    "--label",
    sandbox.label,
    "--network",
    sandbox.egressNetwork,
    "--ip",
    ip,
    "--sysctl",
    "net.ipv4.ip_unprivileged_port_start=0",
    IMAGES.runner,
    "-e",
    WITNESS_SCRIPT,
  ]);
  expect(started.status, started.stderr).toBe(0);
  const lines = () => dumpContainerLogs(witnessName).split("\n");
  for (let i = 0; i < 50 && !lines().includes("ready"); i++) await Bun.sleep(200);
  expect(lines(), "witness not ready").toContain("ready");
  const witness: Witness = {
    ip,
    seen: () => lines().flatMap((l) => (l.startsWith("seen ") ? [l.slice(5)] : [])),
  };

  const client = await createMcpHttpClient(`${sandbox.base}/mcp`, {
    era: "modern",
    extraHeaders: sandbox.auth,
  });
  const bash = async (command: string) => {
    const result = await client.callTool({ name: "sandbox__bash", arguments: { command } });
    return (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
  };
  return { sandbox, client, bash, witness };
}

/** The sidecar's log lines with this `msg`, parsed. */
function sidecarEvents(sandbox: SandboxContainers, msg: string): Array<Record<string, unknown>> {
  return dumpContainerLogs(sandbox.sidecar)
    .split("\n")
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return parsed.msg === msg ? [parsed] : [];
      } catch {
        return [];
      }
    });
}

/** A name under a public domain that no resolver answers for, unique to this run. */
const probeHost = `probe-${crypto.randomUUID().slice(0, 8)}.example.com`;

/** `curl` through the runner's proxy env: the status line and headers of the proxy's answer. */
const curlHead = (url: string) =>
  `curl -sS -o /dev/null -D - --max-time 10 ${url} 2>/dev/null; echo "exit=$?"`;
/** A tunnel (`-p`: CONNECT, then the request inside) through the runner's proxy env. */
const curlTunnel = (url: string) =>
  `curl -sv -p -o /dev/null --max-time 10 -w 'connect=%{http_connect}\\n' ${url} 2>&1; echo "exit=$?"`;
/** Around the proxy, straight to `url`. */
const curlDirect = (url: string, flags = "") =>
  `curl ${flags} --noproxy '*' -sS -o /dev/null --max-time 10 ${url}; echo "exit=$?"`;

/** `curl` from a container routed on the sandbox's egress network: the HTTP status it got. */
function routedControl(sandbox: SandboxContainers, url: string): string {
  const res = docker([
    "run",
    "--rm",
    "--label",
    sandbox.label,
    "--network",
    sandbox.egressNetwork,
    "--entrypoint",
    "curl",
    IMAGES.runner,
    "-sS",
    "-o",
    "/dev/null",
    "-w",
    "%{http_code}",
    "--max-time",
    "10",
    url,
  ]);
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim();
}

const DENIED = /^proxy-status: appstrate-sidecar; error=http_request_denied\r?$/im;

describe.skipIf(!RUN)("closed sandbox network (docker): nothing leaves", () => {
  let sandbox: SandboxContainers;
  let client: AppstrateMcpClient | undefined;
  let bash: (command: string) => Promise<string>;
  let witness: Witness;

  beforeAll(async () => {
    ({ sandbox, client, bash, witness } = await bootSandbox(CLOSED, "192.0.2.0/24"));
  }, 120_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    sandbox?.remove();
  }, 60_000);

  it("refuses an HTTP request by policy, before the witness sees it", async () => {
    const out = await bash(curlHead(`http://${witness.ip}/closed-http`));
    expect(out).toMatch(/^HTTP\/1\.1 403 /m);
    expect(out).toMatch(DENIED);
    expect(out).toContain("exit=0");
    expect(witness.seen()).toEqual([]);
    expect(sidecarEvents(sandbox, "integration egress event")).toContainEqual(
      expect.objectContaining({
        kind: "tunnel-refused",
        target: `${witness.ip}:80`,
        reason: "not-authorized",
      }),
    );
  });

  it("refuses a CONNECT tunnel by policy, before the witness sees it", async () => {
    const out = await bash(curlTunnel(`http://${witness.ip}/closed-tunnel`));
    expect(out).toMatch(/^< HTTP\/1\.1 403 /m);
    expect(out.replace(/^< /gm, "")).toMatch(DENIED);
    expect(out).toContain("connect=403");
    // 56: curl's "CONNECT tunnel failed", the proxy's answer — not 28, a timeout.
    expect(out).toContain("exit=56");
    expect(witness.seen()).toEqual([]);
  });

  it("cannot reach the witness around the proxy, which a routed container reaches", async () => {
    // 7: no route from the internal run network (connect fails at once), never a timeout.
    expect(await bash(curlDirect(`http://${witness.ip}/closed-direct`))).toContain("exit=7");
    expect(witness.seen()).toEqual([]);

    expect(routedControl(sandbox, `http://${witness.ip}/direct-control`)).toBe("200");
    expect(witness.seen()).toEqual(["GET /direct-control HTTP/1.1"]);
  }, 60_000);

  it("has no IPv6 route: a v6 literal fails at connect", async () => {
    expect(await bash(curlDirect("http://[2001:db8::1]/closed-v6", "-6"))).toContain("exit=7");
  });

  it("resolves an external name to the sidecar alone: its address for A, nothing for AAAA", async () => {
    const sidecarIp = docker([
      "inspect",
      sandbox.sidecar,
      "--format",
      `{{(index .NetworkSettings.Networks "${sandbox.runNetwork}").IPAddress}}`,
    ]).stdout.trim();
    expect(sidecarIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    // A recursive resolver never answers a run-network address, nor anything for the probe name.
    for (const name of [probeHost, "example.com"]) {
      const a = await bash(`getent ahostsv4 ${name} | awk '{print $1}' | sort -u`);
      expect(a.trim(), name).toBe(sidecarIp);
      const aaaa = await bash(
        `bun -e 'require("node:dns").promises.resolve6("${name}").then((a) => console.log("aaaa=" + a.join(",")), (e) => console.log("error=" + e.code))'`,
      );
      expect(aaaa.trim(), name).toMatch(/^error=/);
    }
  });

  it("lands a name reached directly on the transparent plane, which lets nothing out", async () => {
    // The plane reads `Host`: allowed, it would splice to the witness.
    const out = await bash(
      curlDirect(`http://${probeHost}/closed-plane`, `-H 'Host: ${witness.ip}'`),
    );
    // Refused on arrival (empty reply or reset), not a timeout.
    expect(out).toMatch(/exit=(52|56)/);
    expect(witness.seen().filter((l) => l.includes("/closed-"))).toEqual([]);
  });
});

describe.skipIf(!RUN)("closed sandbox network under an upstream PROXY_URL (docker)", () => {
  let sandbox: SandboxContainers;
  let client: AppstrateMcpClient | undefined;
  let bash: (command: string) => Promise<string>;
  let witness: Witness;

  beforeAll(async () => {
    // The witness is the upstream proxy too: anything chained to it would be in its log.
    ({ sandbox, client, bash, witness } = await bootSandbox(CLOSED, "198.51.100.0/24", (ip) => ({
      PROXY_URL: `http://${ip}:80`,
    })));
  }, 120_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    sandbox?.remove();
  }, 60_000);

  it("neither chains nor dials: the witness, upstream and destination, sees nothing", async () => {
    const http = await bash(curlHead(`http://${witness.ip}/closed-http`));
    expect(http).toMatch(/^HTTP\/1\.1 403 /m);
    expect(http).toMatch(DENIED);
    const tunnel = await bash(curlTunnel(`http://${probeHost}/closed-tunnel`));
    expect(tunnel).toContain("connect=403");
    expect(witness.seen()).toEqual([]);
  });
});

describe.skipIf(!RUN)("open sandbox network (docker): the same probes reach the witness", () => {
  let sandbox: SandboxContainers;
  let client: AppstrateMcpClient | undefined;
  let bash: (command: string) => Promise<string>;
  let witness: Witness;

  beforeAll(async () => {
    ({ sandbox, client, bash, witness } = await bootSandbox(OPEN, "203.0.113.0/24"));
  }, 120_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    sandbox?.remove();
  }, 60_000);

  it("forwards the HTTP request to the witness and logs where it went", async () => {
    const out = await bash(curlHead(`http://${witness.ip}/open-http`));
    expect(out).toMatch(/^HTTP\/1\.1 200 /m);
    expect(out).not.toMatch(/proxy-status/i);
    expect(witness.seen()).toContain("GET /open-http HTTP/1.1");
    expect(sidecarEvents(sandbox, "forward proxy event")).toContainEqual(
      expect.objectContaining({ kind: "request-forwarded", target: `${witness.ip}:80` }),
    );
  });

  it("opens the CONNECT tunnel to the witness and logs where it went", async () => {
    const out = await bash(curlTunnel(`http://${witness.ip}/open-tunnel`));
    expect(out).toContain("connect=200");
    expect(witness.seen()).toContain("GET /open-tunnel HTTP/1.1");
    expect(sidecarEvents(sandbox, "forward proxy event")).toContainEqual(
      expect.objectContaining({ kind: "tunnel-opened", target: `${witness.ip}:80` }),
    );
  });
});
