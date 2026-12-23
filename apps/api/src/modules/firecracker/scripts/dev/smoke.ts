// SPDX-License-Identifier: Apache-2.0

/**
 * Firecracker sandbox smoke — the REAL engine and the REAL daemon app on a
 * KVM host, without a platform instance:
 *
 *   initialize (host net + artifact checks) → POST /v1/sandboxes through the
 *   daemon app (TAP + /30, config drive, MMDS, jailed VMM, overlay init, guest
 *   firewall, sidecar uid drop) → relay refusals → integration tools called
 *   over MCP through the daemon's control relay → POST /v1/sandboxes/stop
 *   (twice) → teardown checks. A second sandbox is left to its lifetime and
 *   must be removed by the engine on its own.
 *
 * The tool is a probe integration the in-guest sidecar spawns exactly as a
 * run's: its bundle is served by the smoke's platform stub, its runner runs on
 * a pool uid through the setuid wrapper. Called, it reports what that runner
 * can reach — its own uid and groups, direct egress, the sidecar's control
 * port, the MMDS address, the platform, the config drive,
 * foreign /proc entries, the Python, Pi SDK, Node.js and npm its `pi` runtime
 * resolves, a bash process substitution, and an allowed and a refused target
 * through its own egress listener. Every verdict is taken here.
 *
 * The same sandbox also boots five more probe runners — two plain-CONNECT
 * runners with disjoint allowlists, one MITM runner, and the two sides of
 * `SANDBOX_EGRESS` (closed, open) — whose tools report
 * the multi-runner egress properties: identity hygiene per runner, no direct
 * TCP or UDP egress, per-runner allowlists through each listener kind and the
 * transparent plane, sibling listeners refusing each other, no runner reaching
 * a sibling runner's loopback listener, the sidecar's private TMPDIR and its
 * listener set (`./runner-egress.ts`).
 *
 * With FIRECRACKER_JAILER=on (the default) the smoke also asserts the jail:
 * the live VMM runs as its reserved per-VM uid, the chroot holds ONLY the
 * expected entries, and the jail tree dies with the teardown. Requires root
 * in that mode (vm-smoke.sh sudo-wraps this script).
 *
 * REQUIRES ROOT (the jail and the host-side packet counters) and INTERNET ACCESS
 * from the KVM host: the runners' listeners dial example.com and example.org
 * (the Lima dev VM and GitHub-hosted runners have it).
 *
 * Run inside the Lima dev VM / a Linux KVM host via
 * `bun run test:firecracker` (apps/api/src/modules/firecracker/scripts/dev/vm-smoke.sh).
 */

// Only the host-side FIRECRACKER_* vars the engine reads — no platform
// secrets: the engine is the daemon's, not a platform adapter.
process.env.FIRECRACKER_KERNEL_PATH ??= "./data/firecracker/vmlinux";
process.env.FIRECRACKER_ROOTFS_PATH ??= "./data/firecracker/rootfs.ext4";
process.env.FIRECRACKER_DATA_DIR ??= "./data/firecracker/runs";

const { FirecrackerOrchestrator, STOP_GRACE_SECONDS } = await import("../../orchestrator.ts");
const { platformAliasIp } = await import("../../subnet.ts");
const { hostHasIpv6Stack } = await import("../../host-net.ts");
const { createRunnerApp } = await import("../../runner/server.ts");
const { createRunnerEgress } = await import("./runner-egress.ts");
const { RUNNER_ROUTES, sandboxControlPrefix } = await import("../../runner/protocol.ts");
const { GUEST_RUNNER_UID_COUNT, GUEST_RUNNER_UID_FIRST, GUEST_SIDECAR_UID, GUEST_WORKSPACE_GID } =
  await import("../../guest/firewall.ts");
const { SIDECAR_AUTH_HEADER, SIDECAR_LONG_POLL_MAX_MS, sidecarIntegrationsReportSchema } =
  await import("@appstrate/core/sidecar-types");
const { createMcpHttpClient } = await import("@appstrate/mcp-transport");
const { zipSync } = await import("fflate");
const { readdir, stat } = await import("node:fs/promises");
const { dirname, join, resolve } = await import("node:path");

import type { SandboxStartSpec } from "@appstrate/core/platform-types";
import type {
  IntegrationSpawnSpec,
  SidecarIntegrationsReport,
} from "@appstrate/core/sidecar-types";

const SANDBOX_ID = `smoke_${process.pid}`;
const LIFETIME_SANDBOX_ID = `${SANDBOX_ID}_lifetime`;
/** Jailer confinement is the engine default — assert it end-to-end. */
const JAILER_ON = (process.env.FIRECRACKER_JAILER ?? "on") === "on";
/** Credential broker — MMDS is the engine default. */
const BROKER = process.env.FIRECRACKER_CREDENTIAL_BROKER ?? "mmds";
/** Fake, distinctive values: grepped for on the config drive in MMDS mode. */
const FAKE_RUN_TOKEN = "smoke-fake-run-token-DEADBEEFCAFE";
const FAKE_SIDECAR_TOKEN = "smoke-fake-sidecar-token-5EC0DE";
const DAEMON_TOKEN = "smoke-daemon-token-0123456789abcdef";

const PROBE_INTEGRATION = "@smoke/sandbox-probe";
const PROBE_NAMESPACE = "smoke_probe";
const PROBE_BUNDLE_PATH = `/internal/integration-bundle/${PROBE_INTEGRATION}`;
/** Stub path the runner dials DIRECTLY — its hit count must stay 0. */
const DIRECT_PATH = "/smoke/direct";

// Timing. Generous on purpose: the dev path runs this smoke under NESTED
// virtualization (Lima → Firecracker), where a guest cold start — sidecar
// included — has been observed anywhere from 40 to 300 s. Every wait is a
// BOUND that ends as soon as its condition holds, so an L1 KVM host (CI)
// pays nothing for it.
/** Sidecar /health 200 through the relay, from the start call. */
const SIDECAR_READY_WAIT_MS = 360_000;
/** The probe tool's call: its runner's cold start plus a handful of probes. */
const TOOL_CALL_TIMEOUT_MS = 300_000;
/** One probe the runner expects to be dropped (a firewall drop is a timeout). */
const BLOCKED_PROBE_TIMEOUT_MS = 5_000;
/** One probe the runner expects to succeed (TLS under nested virt is slow). */
const ALLOWED_PROBE_TIMEOUT_MS = 90_000;
/** The sandbox left to its lifetime. */
const SHORT_LIFETIME_SECONDS = 20;

function fail(msg: string): never {
  console.error(`SMOKE FAIL: ${msg}`);
  process.exit(1);
}

/**
 * The probe runner: a minimal MCP stdio server with one tool, `probe`, whose
 * result is the JSON of its observations. Raw values only (`200`,
 * `error:...`); the verdict is taken host-side.
 */
const PROBE_SERVER_JS = `
const fs = require("node:fs");
const net = require("node:net");
const { execFileSync } = require("node:child_process");
const env = process.env;
const BLOCKED_MS = Number(env.PROBE_BLOCKED_MS);
const ALLOWED_MS = Number(env.PROBE_ALLOWED_MS);
async function status(url, ms, init = {}) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    return String(res.status);
  } catch (err) {
    return "error:" + (err && (err.code || err.name) || "unknown");
  }
}
// One TCP connect of the runner's own, which no proxy setting reroutes: a fetch
// follows HTTP(S)_PROXY to the egress listener, whose refusal says nothing of
// what the runner reaches by itself. Sends \`payload\` once connected.
function dial(host, port, ms, payload) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: Number(port) });
    const fail = (code) => { socket.destroy(); resolve("error:" + code); };
    socket.setTimeout(ms, () => fail("timeout"));
    socket.once("error", (err) => fail(err.code || "unknown"));
    socket.once("connect", () => socket.end(payload || "", () => resolve("connected")));
  });
}
function readable(path) {
  try { fs.readFileSync(path); return "readable"; } catch (err) { return "error:" + (err.code || "unknown"); }
}
function sh(script) {
  try { return execFileSync("sh", ["-c", script], { encoding: "utf8" }).trim(); } catch (err) { return "error:" + (err.status ?? err.code ?? "unknown"); }
}
function statusField(name) {
  const line = fs.readFileSync("/proc/self/status", "utf8").split("\\n").find((l) => l.startsWith(name + ":"));
  return line ? line.slice(name.length + 1).trim() : "";
}
async function probe() {
  const proxy = env.HTTPS_PROXY || env.https_proxy || "";
  const platform = new URL("http://" + env.PROBE_PLATFORM);
  return {
    uid: String(process.getuid()),
    groups: statusField("Groups"),
    no_new_privs: statusField("NoNewPrivs"),
    cap_eff: statusField("CapEff"),
    direct_internet: await dial("1.1.1.1", 80, BLOCKED_MS),
    direct_platform: await dial(platform.hostname, platform.port || 80, BLOCKED_MS,
      "GET " + env.PROBE_DIRECT_PATH + " HTTP/1.0\\r\\nHost: " + platform.host + "\\r\\n\\r\\n"),
    control_port: await dial("127.0.0.1", 8080, BLOCKED_MS),
    mmds: await dial("169.254.169.254", 80, BLOCKED_MS),
    config_drive: readable("/config/config.json"),
    config_block_device: readable("/dev/vdb"),
    proc_1: fs.existsSync("/proc/1") ? "visible" : "hidden",
    virtual_env: env.VIRTUAL_ENV || "",
    python_prefix: sh('python3 -c "import sys, openpyxl, pip; print(sys.prefix)"'),
    pip: sh("command -v pip"),
    pi_sdk: (() => { try { return Bun.resolveSync("@earendil-works/pi-coding-agent", __dirname); } catch (err) { return "error:" + err.code; } })(),
    process_substitution: sh("bash -c 'cat <(echo ok)'"),
    dev_stdio: sh("readlink /dev/stdin /dev/stdout /dev/stderr | xargs"),
    node_is_bun: sh("node -p process.versions.bun"),
    npm: sh("npm --version"),
    npx: sh("npx --version"),
    npm_project: sh('cd "$(mktemp -d)" && test "$(npm prefix)" = "$PWD" && echo cwd'),
    workspace: (() => { try { fs.readdirSync("/workspace"); return "listable"; } catch (err) { return "error:" + err.code; } })(),
    proxy_set: proxy ? "yes" : "no",
    proxy_env: proxy ? new URL(proxy).host : "",
    allowed_via_listener: proxy ? await status("https://example.com/", ALLOWED_MS, { proxy }) : "no-proxy",
    refused_via_listener: proxy ? await status("https://example.org/", ALLOWED_MS, { proxy }) : "no-proxy",
  };
}
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
async function handle(msg) {
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} }, serverInfo: { name: "sandbox-probe", version: "1.0.0" },
    } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{
      name: "probe", description: "Reports what this runner can reach.",
      inputSchema: { type: "object", properties: {} },
    }] } });
  } else if (msg.method === "tools/call") {
    const text = JSON.stringify(await probe());
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } });
  } else if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
}
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let nl;
  while ((nl = pending.indexOf("\\n")) !== -1) {
    const raw = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (raw) { try { void handle(JSON.parse(raw)); } catch {} }
  }
});
`;

/**
 * Jail assertions while the VMM is ALIVE: (a) the VMM process runs as the
 * sandbox's reserved jail uid (root would mean the privilege drop silently
 * failed), (b) the chroot contains ONLY the expected entries. Returns the
 * jail dir so the post-teardown check can assert it is gone.
 */
async function assertJailedVmm(runDir: string): Promise<string> {
  const state = JSON.parse(await Bun.file(join(runDir, "state.json")).text()) as {
    pid?: number;
    jailUid?: number;
    chrootPath?: string;
  };
  if (!state.pid || !state.jailUid || !state.chrootPath) {
    fail(`state.json is missing the jail fields: ${JSON.stringify(state)}`);
  }
  // Poll: the jailer drops to the jail uid only after its chroot/cgroup setup.
  const readUid = async (): Promise<number> => {
    const status = await Bun.file(`/proc/${state.pid}/status`)
      .text()
      .catch(() => "");
    return Number(/^Uid:\s+(\d+)/m.exec(status)?.[1] ?? -1);
  };
  let uid = await readUid();
  for (let i = 0; i < 50 && uid !== state.jailUid; i++) {
    await Bun.sleep(100);
    uid = await readUid();
  }
  if (uid !== state.jailUid) {
    fail(`VMM pid ${state.pid} runs as uid ${uid}, expected jail uid ${state.jailUid}`);
  }
  console.log(`    jailed VMM ok: pid ${state.pid} uid ${uid}`);

  // `firecracker` = the exec copy the jailer makes; `firecracker.pid` = its
  // pidfile; `dev` + `run` are the jailer-created dirs; the other four are ours.
  const allowed = new Set([
    "firecracker",
    "firecracker.pid",
    "vmlinux",
    "rootfs.ext4",
    "config.img",
    "vmconfig.json",
    "dev",
    "run",
  ]);
  // Upstream's aarch64 jailer copies the host CPU identity files under sys/.
  if (process.arch === "arm64") allowed.add("sys");
  const entries = await readdir(state.chrootPath);
  const unexpected = entries.filter((e) => !allowed.has(e));
  if (unexpected.length > 0) fail(`unexpected entries in the chroot: ${unexpected.join(", ")}`);
  for (const required of ["vmlinux", "rootfs.ext4", "config.img", "vmconfig.json"]) {
    if (!entries.includes(required)) fail(`chroot is missing ${required}`);
  }
  console.log(`    chroot contents ok: ${entries.sort().join(", ")}`);
  return dirname(state.chrootPath);
}

/**
 * One TCP connect from the host as `uid` (bash's /dev/tcp, 5 s bound):
 * `connected`, `dropped`, or the raw output. A host output chain that drops
 * the SYN gives a TCP connect no error (the kernel retransmits), so the dial
 * runs into its bound; an `Operation not permitted` counts the same. A
 * refusal or a connection means a packet left.
 */
async function dialAs(uid: number, host: string, port: number): Promise<string> {
  const proc = Bun.spawn(
    [
      "setpriv",
      `--reuid=${uid}`,
      `--regid=${uid}`,
      "--clear-groups",
      "--",
      "timeout",
      "5",
      "bash",
      "-c",
      `exec 3<>/dev/tcp/${host}/${port} && echo connected`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  if (out.includes("connected")) return "connected";
  if (proc.exitCode === 124 || err.includes("Operation not permitted")) return "dropped";
  return JSON.stringify((out + err).trim() || `exit ${proc.exitCode}`);
}

/** A host command's stdout; a non-zero exit fails the smoke. */
async function hostCommand(cmd: string[]): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if ((await proc.exited) !== 0) fail(`${cmd.join(" ")} exited ${proc.exitCode}: ${err.trim()}`);
  return out;
}

/**
 * Credential broker (MMDS): read the staged config drive back with debugfs
 * and assert a secret is ABSENT — proof the secret keys were delivered via
 * MMDS instead. Runs as root (the image is 0400, owned by the jail uid).
 */
async function assertConfigDriveOmits(
  runDir: string,
  secret: string,
  label: string,
): Promise<void> {
  const state = JSON.parse(await Bun.file(join(runDir, "state.json")).text()) as {
    chrootPath?: string;
  };
  const imagePath =
    JAILER_ON && state.chrootPath
      ? join(state.chrootPath, "config.img")
      : join(runDir, "config.img");
  const proc = Bun.spawn(["debugfs", "-R", "cat /config.json", imagePath], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  if (text.length === 0) fail(`could not read config.json from ${imagePath}`);
  if (text.includes(secret))
    fail(`config drive still carries the ${label} — MMDS split not applied`);
  if (text.includes('"agent')) fail("config drive carries an agent block — the guest has one role");
  console.log(`    config drive omits the ${label} ok`);
}

/** Print the guest console tail — BEFORE teardown removes the run dir. */
async function dumpConsole(runDir: string, label: string): Promise<void> {
  const text = await Bun.file(join(runDir, "console.log"))
    .text()
    .catch(() => "(console.log unreadable)");
  console.log(`---- guest console (${label}, tail) ----`);
  console.log(text.split("\n").slice(-80).join("\n"));
  console.log("------------------------------");
}

/**
 * The sidecar's per-integration readiness (`GET /integrations`, long-polled)
 * once no integration is still starting, validated against the core schema.
 */
async function settledIntegrations(): Promise<SidecarIntegrationsReport> {
  const deadline = Date.now() + TOOL_CALL_TIMEOUT_MS;
  for (;;) {
    const res = await fetch(
      `${controlUrl(SANDBOX_ID)}/integrations?wait_ms=${SIDECAR_LONG_POLL_MAX_MS}`,
      {
        headers: { ...bearer, [SIDECAR_AUTH_HEADER]: FAKE_SIDECAR_TOKEN },
        signal: AbortSignal.timeout(SIDECAR_LONG_POLL_MAX_MS + 10_000),
      },
    );
    const body: unknown = await res.json().catch(() => undefined);
    if (res.status !== 200) {
      fail(`GET /integrations answered ${res.status}: ${JSON.stringify(body)}`);
    }
    const parsed = sidecarIntegrationsReportSchema.safeParse(body);
    if (!parsed.success)
      fail(`GET /integrations answered an unexpected report: ${JSON.stringify(body)}`);
    if (!parsed.data.integrations.some((entry) => entry.state === "starting")) return parsed.data;
    if (Date.now() > deadline) {
      fail(`integrations still starting after ${TOOL_CALL_TIMEOUT_MS / 1000}s`);
    }
  }
}

async function waitFor(what: string, timeoutMs: number, check: () => Promise<boolean>) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(1000);
  }
  fail(`${what} not within ${timeoutMs / 1000}s`);
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

// Read the raw env (with the schema defaults) rather than @appstrate/env:
// scripts/ is not a workspace package, so the alias does not resolve here.
const aliasIp = platformAliasIp(process.env.FIRECRACKER_SUBNET_CIDR ?? "10.231.0.0/16");
const platformPort = Number(process.env.PORT ?? "3000");
const dataDir = resolve(process.env.FIRECRACKER_DATA_DIR);
const runDirOf = (id: string) => join(dataDir, id);

const probeSpec: IntegrationSpawnSpec = {
  integrationId: PROBE_INTEGRATION,
  namespace: PROBE_NAMESPACE,
  sourceKind: "local",
  connection: { id: crypto.randomUUID(), label: PROBE_NAMESPACE, accountId: null },
  manifest: {
    name: PROBE_INTEGRATION,
    version: "1.0.0",
    // The runtime of the sandbox integration: the one runner the guest puts on a Python venv.
    server: { type: "pi", entry_point: "server.js" },
  },
  spawnEnv: {
    PROBE_PLATFORM: `${aliasIp}:${platformPort}`,
    PROBE_DIRECT_PATH: DIRECT_PATH,
    PROBE_BLOCKED_MS: String(BLOCKED_PROBE_TIMEOUT_MS),
    PROBE_ALLOWED_MS: String(ALLOWED_PROBE_TIMEOUT_MS),
  },
  egress: {
    authorizedUris: ["https://example.com"],
    declaredUris: ["https://example.com"],
    allowAllUris: false,
  },
};

const startSpec = (
  id: string,
  maxLifetimeSeconds: number,
  integrations: IntegrationSpawnSpec[],
): SandboxStartSpec => ({
  id,
  sidecar: {
    runToken: FAKE_RUN_TOKEN,
    sidecarAuthToken: FAKE_SIDECAR_TOKEN,
    integrations,
  },
  workspace: true,
  resources: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1_000_000_000 },
  maxLifetimeSeconds,
});

const probeBundle = zipSync({ "server.js": new TextEncoder().encode(PROBE_SERVER_JS) });
const hits = { bundle: 0, direct: 0 };
const runnerEgress = await createRunnerEgress({ aliasIp, platformPort, fail });

const orch = new FirecrackerOrchestrator();
console.log("==> initialize");
await orch.initialize();
await orch.cleanupOrphans();

// Stand-in for the platform API on the loopback alias, bound AFTER
// initialize() (which creates the alias): serves the probe bundle exactly
// like /internal/integration-bundle (and the MITM runner's credentials like
// /internal/integration-credentials), and counts direct dials.
const platformStub = Bun.serve({
  hostname: aliasIp,
  port: platformPort,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === PROBE_BUNDLE_PATH) {
      hits.bundle++;
      return new Response(probeBundle, { headers: { "content-type": "application/zip" } });
    }
    if (pathname === DIRECT_PATH) hits.direct++;
    return runnerEgress.handleStubRequest(req) ?? new Response("ok");
  },
});

// The daemon's HTTP surface over the real engine, on loopback.
const daemon = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch: createRunnerApp({ engine: orch, token: DAEMON_TOKEN, artifactsVersion: null }).fetch,
});
const daemonUrl = `http://127.0.0.1:${daemon.port}`;
const bearer = { authorization: `Bearer ${DAEMON_TOKEN}` };
const controlUrl = (id: string) => `${daemonUrl}${sandboxControlPrefix(id)}`;
const daemonPost = (route: string, body: unknown) =>
  fetch(`${daemonUrl}${route}`, {
    method: "POST",
    headers: { ...bearer, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

let jailDir: string | null = null;
const runDir = runDirOf(SANDBOX_ID);

try {
  await runnerEgress.openHostCounters();

  console.log("==> start sandbox");
  const bootStart = Date.now();
  const started = await daemonPost(
    RUNNER_ROUTES.startSandbox,
    startSpec(SANDBOX_ID, 900, [probeSpec, ...runnerEgress.integrations]),
  );
  if (started.status !== 204) fail(`start answered ${started.status}: ${await started.text()}`);
  console.log(`    started (${Date.now() - bootStart} ms)`);

  if (JAILER_ON) jailDir = await assertJailedVmm(runDir);
  if (BROKER === "mmds") {
    await assertConfigDriveOmits(runDir, FAKE_RUN_TOKEN, "run token");
    await assertConfigDriveOmits(runDir, FAKE_SIDECAR_TOKEN, "sidecar token");
  }

  // The first relay call is the proof of the host's `input` chain exception:
  // the daemon dials the guest's control port from the TAP's host address,
  // and the guest's replies come in on `afc*` (host-net.ts).
  console.log("==> sidecar through the relay");
  const relayLabel =
    "sidecar /health through the relay — the guest's replies to the daemon's connection " +
    "must pass the host input chain's control-port exception (host-net.ts)";
  await waitFor(relayLabel, SIDECAR_READY_WAIT_MS, async () => {
    const res = await fetch(`${controlUrl(SANDBOX_ID)}/health`, { headers: bearer }).catch(
      () => null,
    );
    return res?.status === 200;
  });
  console.log(`    sidecar healthy (${Date.now() - bootStart} ms from start)`);

  // The daemon's uid reached the control port (above); another host uid must not.
  console.log("==> control port closed to other host uids");
  const guestOrigin = orch.controlUpstream(SANDBOX_ID)?.origin;
  if (!guestOrigin) fail("the engine names no control upstream for the running sandbox");
  const guest = new URL(guestOrigin);
  const otherUid = await dialAs(65534, guest.hostname, Number(guest.port));
  if (otherUid !== "dropped") {
    fail(
      `uid 65534 on the host dialing the guest's control port got ${otherUid}, ` +
        "expected the host output chain to drop it",
    );
  }
  console.log("    uid 65534 dropped");

  // No IPv6 crosses a TAP: the device has IPv6 off and no address, and the
  // ip6 table is loaded (host-net.ts). A host whose kernel has no IPv6 stack
  // has neither the setting nor the table, and no IPv6 to carry.
  console.log("==> no IPv6 on the sandbox's TAP");
  const { tapDevice, jailUid } = JSON.parse(await Bun.file(join(runDir, "state.json")).text()) as {
    tapDevice: string;
    jailUid?: number;
  };
  const hostIpv6 = await hostHasIpv6Stack();
  if (hostIpv6) {
    const ipv6Off = (
      await Bun.file(`/proc/sys/net/ipv6/conf/${tapDevice}/disable_ipv6`)
        .text()
        .catch(() => "unreadable")
    ).trim();
    if (ipv6Off !== "1") fail(`${tapDevice} has disable_ipv6=${ipv6Off}, expected 1`);
    const v6Addresses = (
      await hostCommand(["ip", "-6", "-o", "addr", "show", "dev", tapDevice])
    ).trim();
    if (v6Addresses !== "") fail(`${tapDevice} carries IPv6 addresses: ${v6Addresses}`);
    const ip6Table = await hostCommand(["nft", "list", "table", "ip6", "appstrate_fc"]);
    for (const rule of ['iifname "afc*" drop', 'oifname "afc*" drop']) {
      if (!ip6Table.includes(rule)) fail(`the ip6 appstrate_fc table lacks '${rule}': ${ip6Table}`);
    }
    console.log(`    ${tapDevice}: IPv6 off, no address, ip6 table loaded`);
  } else {
    console.log(`    host kernel has no IPv6 stack: ${tapDevice} carries IPv4 only`);
  }

  // An escaped VMM runs on its jail uid in the host netns: every IP packet
  // that uid originates is dropped, IPv4 and IPv6, internet and loopback.
  if (JAILER_ON) {
    console.log("==> no IP traffic from the jail uid");
    if (jailUid === undefined) fail("state.json names no jail uid");
    const daemonPort = daemon.port;
    if (daemonPort === undefined) fail("the daemon app listens on no port");
    const targets: [string, number][] = [
      ["1.1.1.1", 443],
      ["127.0.0.1", daemonPort],
      ...(hostIpv6 ? [["::1", daemonPort] as [string, number]] : []),
    ];
    for (const [host, port] of targets) {
      const verdict = await dialAs(jailUid, host, port);
      if (verdict !== "dropped") {
        fail(
          `jail uid ${jailUid} dialing ${host}:${port} got ${verdict}, expected the host ` +
            "output chains to drop it (escaped-VMM guard)",
        );
      }
    }
    console.log(
      `    jail uid ${jailUid} dropped to the internet and the ${hostIpv6 ? "IPv4 and IPv6" : "IPv4"} loopback`,
    );
  }

  console.log("==> relay refusals");
  const noBearer = await fetch(`${controlUrl(SANDBOX_ID)}/health`);
  if (noBearer.status !== 401) fail(`relay without the daemon token answered ${noBearer.status}`);
  const otherId = await fetch(`${controlUrl("smoke_not_running")}/health`, { headers: bearer });
  if (otherId.status !== 404) fail(`relay to an unknown sandbox answered ${otherId.status}`);
  const escaped = await fetch(`${controlUrl(SANDBOX_ID)}/a%2F..%2F..%2Fhealth`, {
    headers: bearer,
  });
  if (escaped.status !== 400) fail(`relay of an encoded slash answered ${escaped.status}`);
  // The daemon adds no sidecar credential: without the caller's, the
  // sidecar itself refuses.
  const noSidecarToken = await fetch(`${controlUrl(SANDBOX_ID)}/mcp`, {
    method: "POST",
    headers: { ...bearer, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  if (noSidecarToken.status !== 401) {
    fail(`sidecar /mcp without its token answered ${noSidecarToken.status} through the relay`);
  }
  console.log("    relay refusals ok");

  console.log("==> integration readiness through the relay");
  const readiness = await settledIntegrations();
  const byState = (state: string) =>
    readiness.integrations.filter((entry) => entry.state === state);
  console.log(
    `    ready: ${
      byState("ready")
        .map((entry) => entry.integration_id)
        .join(", ") || "none"
    }; ` +
      `failed: ${
        byState("failed")
          .map((entry) => `${entry.integration_id} (${entry.error})`)
          .join(", ") || "none"
      }`,
  );

  console.log("==> tool call through the relay");
  const client = await createMcpHttpClient(`${controlUrl(SANDBOX_ID)}/mcp`, {
    era: "modern",
    bearerToken: DAEMON_TOKEN,
    extraHeaders: { [SIDECAR_AUTH_HEADER]: FAKE_SIDECAR_TOKEN },
    defaultTimeoutMs: TOOL_CALL_TIMEOUT_MS,
  });
  const toolName = `${PROBE_NAMESPACE}__probe`;
  let listed = false;
  await waitFor(`tool ${toolName} listed`, TOOL_CALL_TIMEOUT_MS, async () => {
    const { tools } = await client.listTools();
    listed = tools.some((tool) => tool.name === toolName);
    return listed;
  });
  const result = (await client.callTool({ name: toolName, arguments: {} })) as {
    content?: { type: string; text?: string }[];
  };
  const text = result.content?.find((part) => part.type === "text")?.text ?? "";
  console.log(`    probe report: ${text}`);
  const report = JSON.parse(text) as Record<string, string>;

  const uid = Number(report.uid);
  if (!(uid >= GUEST_RUNNER_UID_FIRST && uid < GUEST_RUNNER_UID_FIRST + GUEST_RUNNER_UID_COUNT)) {
    fail(`runner uid ${report.uid} is outside the runner pool`);
  }
  if (report.uid === GUEST_SIDECAR_UID) fail("runner runs on the sidecar's uid");
  if (report.groups?.split(/\s+/).includes(GUEST_WORKSPACE_GID)) {
    fail("runner holds the workspace group without opting in");
  }
  if (report.no_new_privs !== "1") fail(`runner no_new_privs=${report.no_new_privs}`);
  if (!/^0+$/.test(report.cap_eff ?? ""))
    fail(`runner has effective capabilities ${report.cap_eff}`);
  for (const key of ["direct_internet", "direct_platform", "control_port", "mmds"]) {
    if (!report[key]?.startsWith("error:")) fail(`runner reached ${key}: ${report[key]}`);
  }
  if (hits.direct !== 0) fail("the platform stub saw the runner's direct dial");
  if (report.config_drive === "readable") fail("runner can read the config drive");
  if (report.config_block_device === "readable") fail("runner can read /dev/vdb");
  if (report.proc_1 !== "hidden") fail("runner sees foreign /proc entries (hidepid)");
  if (report.workspace === "listable") fail("runner lists /workspace without opting in");
  // What the pi runner image's ENV gives in docker: `python3` and `pip` are the runner's own
  // venv, which imports the image's libraries (openpyxl is one) and its pip.
  const venv = `/opt/agent-venvs/${report.uid}`;
  for (const [key, expected] of [
    ["virtual_env", venv],
    ["python_prefix", venv],
    ["pip", `${venv}/bin/pip`],
  ] as const) {
    if (report[key] !== expected) fail(`pi runner ${key} is ${report[key]}, expected ${expected}`);
  }
  for (const [key, expected] of [
    // Resolved from the bundle the sidecar extracted, not from the image's /bundle.
    ["pi_sdk", /^\/opt\/pi\/node_modules\//],
    // init.sh's /dev links, opened by a pool uid under hidepid=2.
    ["process_substitution", /^ok$/],
    ["dev_stdio", /^\/proc\/self\/fd\/0 \/proc\/self\/fd\/1 \/proc\/self\/fd\/2$/],
    ["node_is_bun", /^undefined$/],
    ["npm", /^\d+\./],
    ["npx", /^\d+\./],
    // A parent directory with a `node_modules` would be npm's project instead.
    ["npm_project", /^cwd$/],
  ] as const) {
    if (!expected.test(report[key] ?? "")) {
      fail(`pi runner ${key} is ${report[key]}, expected ${expected}`);
    }
  }
  if (report.proxy_set !== "yes") fail("runner has no egress listener");
  if (report.allowed_via_listener !== "200") {
    fail(`runner's listener refused its authorized target: ${report.allowed_via_listener}`);
  }
  if (report.refused_via_listener === "200")
    fail("runner's listener let an unauthorized target through");
  if (hits.bundle === 0) fail("the sidecar never fetched the probe bundle");
  console.log("    runner isolation ok");

  console.log("==> multi-runner egress through tool calls");
  const probeListenerPort = Number(report.proxy_env?.split(":")[1]);
  await runnerEgress.verify(client, readiness, [probeListenerPort]);
  await client.close();

  console.log("==> stop sandbox (twice)");
  for (const attempt of [1, 2]) {
    const stopped = await daemonPost(RUNNER_ROUTES.stopSandbox, { id: SANDBOX_ID });
    if (stopped.status !== 204) fail(`stop #${attempt} answered ${stopped.status}`);
  }
  const afterStop = await fetch(`${controlUrl(SANDBOX_ID)}/health`, { headers: bearer });
  if (afterStop.status !== 404) fail(`relay to a stopped sandbox answered ${afterStop.status}`);
  if (await exists(runDir)) fail(`run dir survived the stop: ${runDir}`);
  if (jailDir !== null && (await exists(jailDir))) fail(`jail tree survived the stop: ${jailDir}`);
  console.log("    stopped, run dir and jail reclaimed");

  console.log("==> sandbox left to its lifetime");
  const lifetimeRunDir = runDirOf(LIFETIME_SANDBOX_ID);
  const lifetimeStart = await daemonPost(
    RUNNER_ROUTES.startSandbox,
    startSpec(LIFETIME_SANDBOX_ID, SHORT_LIFETIME_SECONDS, [probeSpec]),
  );
  if (lifetimeStart.status !== 204) fail(`lifetime start answered ${lifetimeStart.status}`);
  const lifetimeState = JSON.parse(await Bun.file(join(lifetimeRunDir, "state.json")).text()) as {
    pid?: number;
  };
  if (!lifetimeState.pid) fail("the lifetime sandbox's state.json names no VMM pid");
  // At the lifetime the engine kills the VMM and closes its relay. The record, its TAP and its
  // run dir stay until a reap: the platform's orphan pass, or the daemon's own reaper later.
  await waitFor(
    "the engine killing a sandbox past its lifetime",
    (SHORT_LIFETIME_SECONDS + STOP_GRACE_SECONDS + 30) * 1000,
    async () =>
      orch.controlUpstream(LIFETIME_SANDBOX_ID) === null &&
      !(await exists(`/proc/${lifetimeState.pid}`)),
  );
  if (!(await exists(lifetimeRunDir))) fail("the lifetime sandbox's run dir went before any reap");
  let reaped = 0;
  await waitFor("the reap taking the sandbox killed at its lifetime", 15_000, async () => {
    const res = await daemonPost(RUNNER_ROUTES.reapSandboxes, {});
    if (res.status !== 200) fail(`reap answered ${res.status}`);
    reaped += ((await res.json()) as { sandboxes: number }).sandboxes;
    return reaped > 0;
  });
  if (reaped !== 1)
    fail(`the reap took ${reaped} sandboxes, expected the one left to its lifetime`);
  if (await exists(lifetimeRunDir)) fail("the reap left the lifetime sandbox's run dir");
  console.log("    killed by the engine at its lifetime, reclaimed by the reap");
} catch (err) {
  await dumpConsole(runDir, "sandbox exception");
  throw err;
} finally {
  await daemonPost(RUNNER_ROUTES.stopSandbox, { id: SANDBOX_ID }).catch(() => {});
  await daemonPost(RUNNER_ROUTES.stopSandbox, { id: LIFETIME_SANDBOX_ID }).catch(() => {});
  await runnerEgress.close().catch(() => {});
  await daemon.stop(true);
  await platformStub.stop(true);
  await orch.shutdown().catch(() => {});
}

console.log("SMOKE PASS");
