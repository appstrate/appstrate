// SPDX-License-Identifier: Apache-2.0

/**
 * Container e2e — the closed sandbox network (`network: "closed"`, an instance under
 * `SANDBOX_EGRESS=integrations`) next to its open twin (`network: "proxy"`), with the real sidecar
 * and `pi` runner images. Every probe runs in the runner through the sandbox's own `bash` tool.
 *
 * The witness is a local HTTP proxy the test controls, set as the sidecar's upstream `PROXY_URL`:
 * whatever the runner's forward proxy lets out goes through it, so it counts every request that
 * left. Open, it sees the runner's request and tunnel; closed, it sees nothing, and every refusal
 * is judged by its shape (status, `X-Appstrate-Refusal`, curl's exit code), never by a timeout.
 * A direct connection and the runner's DNS answers are judged against a control container on the
 * sidecar's routed network: it reaches the witness's address, and its resolver gives example.com a
 * public address and the probe name none.
 *
 * Gated like the other container e2e suites (`TEST_DOCKER=1` locally, always in CI), same images
 * (`SIDECAR_E2E_IMAGE`, `RUNNER_IMAGE_PI`). The DNS control needs the engine to reach the Internet.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { createMcpHttpClient, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import { docker, resolveContainerE2eGate } from "./helpers/container-e2e.ts";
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

interface Witness {
  port: number;
  /** Every request line it received, CONNECT included: `METHOD target`. */
  seen: string[];
  stop(): void;
}

/** An HTTP proxy that answers every request 200 and accepts every tunnel, recording each. */
async function startWitness(): Promise<Witness> {
  const seen: string[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("witness");
  });
  server.on("connect", (req: IncomingMessage, socket: Socket) => {
    seen.push(`CONNECT ${req.url}`);
    // Accepted, then closed: the tunnel's existence is what the open control asserts.
    socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  // Every interface: the sidecar reaches the host through `host.docker.internal:host-gateway`.
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("witness not bound");
  return { port: address.port, seen, stop: () => server.close() };
}

/** Boot one sandbox whose forward proxy chains to `witness`, and its MCP client. */
async function bootSandbox(network: "proxy" | "closed", witness: Witness) {
  const sandbox = await startSandboxContainers({
    images: IMAGES,
    resources: RESOURCES,
    network,
    sidecarEnv: { PROXY_URL: `http://host.docker.internal:${witness.port}` },
  });
  const client = await createMcpHttpClient(`${sandbox.base}/mcp`, {
    era: "modern",
    extraHeaders: sandbox.auth,
  });
  const bash = async (command: string) => {
    const result = await client.callTool({ name: "sandbox__bash", arguments: { command } });
    return (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
  };
  return { sandbox, client, bash };
}

/** A name under a public domain that no resolver answers for, unique to this run. */
const probeHost = `probe-${crypto.randomUUID().slice(0, 8)}.example.com`;

/** `curl` through the runner's proxy env: the status line and headers of the proxy's answer. */
const curlHead = (url: string) =>
  `curl -sS -o /dev/null -D - --max-time 10 ${url} 2>/dev/null; echo "exit=$?"`;
/** A tunnel through the runner's proxy env: the CONNECT answer as curl reports it. */
const curlTunnel = (url: string) =>
  `curl -sv -o /dev/null --max-time 10 -w 'connect=%{http_connect}\\n' ${url} 2>&1; echo "exit=$?"`;

/**
 * A throwaway container on the sidecar's routed network running `script`. Asynchronous: the
 * witness lives in this process, and a blocking spawn would keep it from answering.
 */
async function routedControl(sandbox: SandboxContainers, script: string): Promise<string> {
  const proc = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "--label",
      sandbox.label,
      "--network",
      sandbox.egressNetwork,
      "--entrypoint",
      "sh",
      IMAGES.runner,
      "-c",
      script,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(await proc.exited, err).toBe(0);
  return out.trim();
}

/** The IPv4 address `name` maps to in `container`'s `/etc/hosts`. */
function hostsEntry(container: string, name: string): string {
  const hosts = docker(["exec", container, "cat", "/etc/hosts"]).stdout;
  const line = hosts.split("\n").find((l) => l.trim().split(/\s+/).slice(1).includes(name));
  const ip = line?.trim().split(/\s+/)[0] ?? "";
  expect(ip, hosts).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  return ip;
}

describe.skipIf(!RUN)("closed sandbox network (docker): nothing leaves", () => {
  let witness: Witness;
  let sandbox: SandboxContainers;
  let client: AppstrateMcpClient | undefined;
  let bash: (command: string) => Promise<string>;
  /** Requests the witness received for this suite's probe name. */
  const leaked = () => witness.seen.filter((line) => line.includes(probeHost));

  beforeAll(async () => {
    witness = await startWitness();
    ({ sandbox, client, bash } = await bootSandbox("closed", witness));
  }, 120_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    sandbox?.remove();
    witness?.stop();
  }, 60_000);

  it("refuses an HTTP request by policy: 403 egress_policy, the witness sees nothing", async () => {
    const out = await bash(curlHead(`http://${probeHost}/closed-http`));
    expect(out).toMatch(/^HTTP\/1\.1 403 /m);
    expect(out).toMatch(/^x-appstrate-refusal: egress_policy\r?$/im);
    expect(out).toContain("exit=0");
    expect(leaked()).toEqual([]);
  });

  it("refuses a CONNECT tunnel by policy: 403 egress_policy, the witness sees nothing", async () => {
    const out = await bash(curlTunnel(`https://${probeHost}/closed-https`));
    expect(out).toMatch(/^< HTTP\/1\.1 403 /m);
    expect(out).toMatch(/^< x-appstrate-refusal: egress_policy\r?$/im);
    expect(out).toContain("connect=403");
    // 56: curl's "CONNECT tunnel failed", the proxy's answer — not 28, a timeout.
    expect(out).toContain("exit=56");
    expect(leaked()).toEqual([]);
  });

  it("cannot reach the witness's address around the proxy, which a routed container reaches", async () => {
    const witnessIp = hostsEntry(sandbox.sidecar, "host.docker.internal");
    const direct = await bash(
      `curl --noproxy '*' -sS -o /dev/null --max-time 10 http://${witnessIp}:${witness.port}/${probeHost}/direct; echo "exit=$?"`,
    );
    // 7: no route from the internal run network (connect fails at once), never a timeout.
    expect(direct).toContain("exit=7");
    expect(leaked()).toEqual([]);

    // The address is live: from a network with a route out, the same request lands.
    const control = await routedControl(
      sandbox,
      `curl -sS -o /dev/null -w '%{http_code}' --max-time 10 http://${witnessIp}:${witness.port}/direct-control`,
    );
    expect(control).toBe("200");
    expect(witness.seen).toContain("GET /direct-control");
  }, 60_000);

  it("resolves an external name to the sidecar itself, never through a recursive resolver", async () => {
    const sidecarIp = docker([
      "inspect",
      sandbox.sidecar,
      "--format",
      `{{(index .NetworkSettings.Networks "${sandbox.runNetwork}").IPAddress}}`,
    ]).stdout.trim();
    expect(sidecarIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    // A name no real resolver answers for, and one that has a public address: both are the sidecar.
    for (const name of [probeHost, "example.com"]) {
      const out = await bash(`getent ahostsv4 ${name} | awk '{print $1}' | sort -u`);
      expect(out.trim(), name).toBe(sidecarIp);
    }

    // The control: a recursive resolver gives example.com a public address and the probe name
    // none, so an address for the probe name can only be the responder's own answer.
    const resolved = (name: string) =>
      routedControl(sandbox, `getent ahostsv4 ${name} | awk '{print $1}' | sort -u`);
    const publicAddresses = (await resolved("example.com")).split("\n").filter(Boolean);
    expect(publicAddresses.length).toBeGreaterThan(0);
    expect(publicAddresses).not.toContain(sidecarIp);
    expect(await resolved(probeHost)).toBe("");
  }, 60_000);

  it("reaching the name directly lands on the sidecar's transparent plane, which lets nothing out", async () => {
    const out = await bash(
      `curl --noproxy '*' -sS -o /dev/null --max-time 10 http://${probeHost}/closed-direct-name; echo "exit=$?"`,
    );
    // Refused on arrival (empty reply or reset), not a timeout.
    expect(out).toMatch(/exit=(52|56)/);
    expect(leaked()).toEqual([]);
  });
});

describe.skipIf(!RUN)("open sandbox network (docker): the same probes reach the witness", () => {
  let witness: Witness;
  let sandbox: SandboxContainers;
  let client: AppstrateMcpClient | undefined;
  let bash: (command: string) => Promise<string>;

  beforeAll(async () => {
    witness = await startWitness();
    ({ sandbox, client, bash } = await bootSandbox("proxy", witness));
  }, 120_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    sandbox?.remove();
    witness?.stop();
  }, 60_000);

  it("forwards the HTTP request to the witness", async () => {
    const out = await bash(curlHead(`http://${probeHost}/open-http`));
    expect(out).toMatch(/^HTTP\/1\.1 200 /m);
    expect(out).not.toMatch(/x-appstrate-refusal/i);
    expect(witness.seen).toContain(`GET http://${probeHost}/open-http`);
  });

  it("opens the CONNECT tunnel through the witness", async () => {
    const out = await bash(curlTunnel(`https://${probeHost}/open-https`));
    expect(out).toContain("connect=200");
    expect(witness.seen).toContain(`CONNECT ${probeHost}:443`);
  });
});
