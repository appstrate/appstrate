// SPDX-License-Identifier: Apache-2.0

/**
 * Multi-runner egress, on the real guest kernel — the part of the sandbox
 * smoke (`./smoke.ts`) that boots five more local integrations in the same
 * sandbox. Their runners are one probe MCP server
 * (`runner-egress-probes/runner.js`) in four roles: two plain-CONNECT runners
 * with disjoint allowlists, one `delivery.http` (MITM) runner whose credential
 * the smoke's platform stub serves, and two runners holding what the platform
 * grants under `SANDBOX_EGRESS=closed` and `open`.
 *
 * Each runner must land on its own pool uid with a private group, HOME and
 * umask, no capability in any set but the bounding one and no_new_privs set; list
 * /workspace only when it opted in; have no direct egress, TCP or UDP; reach
 * only its `authorized_uris` through its own listener and — for a
 * plain-CONNECT runner only, under ITS policy — through the transparent plane;
 * be refused by a sibling's listener (CONNECT and MITM alike); reach its
 * own loopback listener but no sibling runner's, not even after flooding it
 * past its backlog (SYN cookies are off in the guest, and a socketless
 * SYN-ACK admits no loopback connection), and send no UDP over loopback but
 * DNS; find none of the sidecar's
 * temporary files in the shared /tmp, nor list the sidecar's own TMPDIR; read
 * its `delivery.files` credential at the declared path, and no sibling's; and
 * see no sidecar TCP listener beyond the known set. A refusal
 * is judged by its SHAPE: a listener's policy answers `403`, the transparent
 * plane and the MITM listener reset the TLS handshake, the guest firewall
 * drops (a timeout) — and each denial is judged next to its allowed twin.
 *
 * The probes run inside the runners and come back as tool results: the smoke
 * calls each runner's `start` and polls its `report` over MCP through the
 * daemon's control relay, the way a run's tool calls travel. Every verdict is
 * taken here. UDP is observed from the host: a prerouting counter on the guest
 * TAPs, proven live by the host's own datagram.
 *
 * Not observable without a non-runner process of the guest's own, so not
 * asserted here: that the transparent plane and a runner's listener refuse a
 * peer that is no runner (the sidecar's and root's uids), and that such a
 * process cannot reach a runner's own listener either. The sidecar's unit
 * tests cover that refusal (`integration-transparent-listener.test.ts`,
 * `integration-egress-listener.test.ts`); here a SIBLING runner is the
 * refused peer, which exercises the same per-uid attribution on the guest
 * kernel.
 *
 * REQUIRES ROOT (the UDP counter is a host nftables table) and INTERNET ACCESS
 * from the KVM host (the sidecar dials example.com / example.org).
 */

import { join } from "node:path";
import type {
  IntegrationSpawnSpec,
  SidecarIntegrationsReport,
} from "@appstrate/core/sidecar-types";
import {
  GUEST_CONTROL_PORT,
  GUEST_RUNNER_UID_COUNT,
  GUEST_RUNNER_UID_FIRST,
  GUEST_SIDECAR_UID,
  GUEST_WORKSPACE_GID,
  GUEST_WORKSPACE_PATH,
} from "../../guest/firewall.ts";
import { SIDECAR_DIRS } from "../../guest/supervisor.ts";
import { TAP_DEVICE_PREFIX } from "../../subnet.ts";

type Fail = (msg: string) => never;

// Timing — bounds, not sleeps (see smoke.ts): nested virtualization makes
// every cold `bun` start and TLS handshake slow.
/** Every runner's probes, from its `start` (children run one at a time, fetches beside them). */
const RUNNERS_WAIT_MS = 420_000;
/** Between two `report` polls. */
const REPORT_POLL_MS = 2_000;
/** One probe fetch, TLS handshake or DNS query. A denial is a fast reset or status. */
const FETCH_TIMEOUT_MS = 90_000;
/** One child `bun -e` probe: its cold start, then one fetch. */
const CHILD_TIMEOUT_MS = 120_000;
/** One probe the guest firewall must drop (a drop is a timeout). */
const BLOCKED_TIMEOUT_MS = 5_000;

/** Stub path r1 dials DIRECTLY — its hit count must stay 0. */
const DIRECT_PATH = "/runner-egress/direct";
/** UDP port on the platform alias the runners' datagrams aim at (not 53: no redirect). */
const UDP_PORT = 18548;
const UDP_CONTROL_PAYLOAD = "runner-egress host-control";
/** The smoke's own host nftables table (inet), counting the guests' packets at prerouting. */
const HOST_TABLE = "smoke_runner_egress";
/** The transparent plane's splicers (`startTransparentEgressPlane` defaults). */
const GUEST_TRANSPARENT_TLS_PORT = 443;
const GUEST_TRANSPARENT_HTTP_PORT = 80;
/**
 * What the `closed` and `open` runners aim at, one address each: TEST-NET-1, public to the SSRF
 * floor, held by nobody. The host counts the TCP packets to each that leave the guest, whichever
 * uid sends them, so a zero covers a connection the sidecar would have opened for the runner.
 */
const WITNESS = { closed: "192.0.2.10", open: "192.0.2.20" } as const;

/**
 *   r1   plain CONNECT, allowed https://example.com (the allowlist probes)
 *   r2   plain CONNECT, allowed https://example.org only, opted into the
 *        workspace: the sibling-listener probes, the per-runner plane policy,
 *        and the positive `workspace` control
 *   mitm `delivery.http` (MITM listener, header injected), allowed https://example.com/**
 *   closed, open  what the platform grants a runner that asked for a network under
 *        `SANDBOX_EGRESS=closed` and `open`: the same probes, one refused, one served
 */
const IDS = ["r1", "r2", "mitm", "closed", "open"] as const;
type RunnerId = (typeof IDS)[number];
// Each is its own normalised form (20 characters at most): the sidecar cuts a longer one, and
// the tool names below would name a namespace no tool has.
const NAMESPACE_OF: Record<RunnerId, string> = {
  r1: "egress_connect",
  r2: "egress_cross",
  mitm: "egress_mitm",
  closed: "egress_closed",
  open: "egress_open",
};
const MITM_INTEGRATION = "@smoke/runner-egress-mitm";
const INTEGRATION_OF: Record<RunnerId, string> = {
  r1: "@smoke/runner-egress-connect",
  r2: "@smoke/runner-egress-cross",
  mitm: MITM_INTEGRATION,
  closed: "@smoke/runner-egress-closed",
  open: "@smoke/runner-egress-open",
};
const BUNDLE_PATHS = new Set(
  Object.values(INTEGRATION_OF).map((id) => `/internal/integration-bundle/${id}`),
);
const CREDENTIALS_PATH = `/internal/integration-credentials/${MITM_INTEGRATION}`;

/** The MITM runner's header credential (fake; example.com ignores it). */
const MITM_AUTH_KEY = "smoke_key";
const MITM_HEADER = "X-Smoke-Credential";
const MITM_VALUE = "smoke-mitm-credential-0C0FFEE";
const MITM_URIS = ["https://example.com/**"];
/** The platform's snake_case credentials wire, as `integration-credentials-source.ts` reads it. */
const MITM_CREDENTIALS = {
  auths: [
    {
      auth_key: MITM_AUTH_KEY,
      auth_type: "api_key",
      authorized_uris: MITM_URIS,
    },
  ],
  delivery_plans: {
    [MITM_AUTH_KEY]: {
      in: "header",
      name: MITM_HEADER,
      prefix: "",
      value: MITM_VALUE,
      allow_server_override: false,
    },
  },
};

/** A refusal that must come from a permission check, not from a missing target. */
const PERMISSION_DENIED = /^error:(EACCES|EPERM)$/;

/** The egress listener's refusal, status line and `Proxy-Status` (RFC 9209). */
const DENIED_BY_POLICY =
  /^HTTP\/1\.1 403 .*\bproxy-status: appstrate-sidecar; error=http_request_denied$/i;

/** One probe's observation, as the runner reports it. */
interface Observation {
  value: string;
  [field: string]: unknown;
}
type Report = Record<string, Observation>;

/** What the platform stub counted for these integrations. */
interface RunnerEgressHits {
  bundle: number;
  direct: number;
  credentials: number;
}

/** The MCP calls this part needs: the smoke's client, through the relay. */
interface ToolCaller {
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
}

interface RunnerEgress {
  /** The integrations to add to the sandbox's spec, in spawn order. */
  integrations: IntegrationSpawnSpec[];
  hits: RunnerEgressHits;
  /** The platform-stub routes this part needs; `undefined` when `req` is not one of them. */
  handleStubRequest(req: Request): Response | undefined;
  /** Install the host-side packet counters. Needs `initialize()` done (the platform alias). */
  openHostCounters(): Promise<void>;
  /**
   * Run every runner's probes and take every verdict. `readiness` is the
   * sidecar's settled `GET /integrations` report; `listenerPorts` the sidecar
   * listener ports of the sandbox's other runners, part of the known set.
   */
  verify(
    client: ToolCaller,
    readiness: SidecarIntegrationsReport,
    otherListenerPorts: number[],
  ): Promise<void>;
  /** Remove the counters and the UDP sink. */
  close(): Promise<void>;
}

const PROBE_PROGRAM = join(import.meta.dir, "runner-egress-probes", "runner.js");
/** The sidecar's private TMPDIR (guest/supervisor.ts). */
const SIDECAR_TMPDIR = SIDECAR_DIRS[1].path;
/** r1's `delivery.files` credential (fake), declared where `@appstrate/ssh` declares its key. */
const CREDENTIAL_FILE = "/run/secrets/smoke_key";
const CREDENTIAL_BODY = "smoke-file-credential";

/** A local integration running the probe program, bound to one connection as every run spec is. */
function probeIntegration(
  id: RunnerId,
  extra: Pick<IntegrationSpawnSpec, "spawnEnv"> &
    Partial<
      Pick<
        IntegrationSpawnSpec,
        "egress" | "network" | "workspaceMount" | "httpDelivery" | "fileMounts"
      >
    >,
): IntegrationSpawnSpec {
  return {
    integrationId: INTEGRATION_OF[id],
    namespace: NAMESPACE_OF[id],
    sourceKind: "local",
    connection: { id: crypto.randomUUID(), label: NAMESPACE_OF[id], accountId: null },
    manifest: {
      name: INTEGRATION_OF[id],
      version: "1.0.0",
      server: { type: "bun", entry_point: "server.js" },
    },
    ...extra,
  };
}

function probeIntegrations(aliasIp: string, platformPort: number): IntegrationSpawnSpec[] {
  const env = (role: string): Record<string, string> => ({
    PROBE_ROLE: role,
    PROBE_FETCH_TIMEOUT_MS: String(FETCH_TIMEOUT_MS),
    PROBE_CHILD_TIMEOUT_MS: String(CHILD_TIMEOUT_MS),
    PROBE_BLOCKED_TIMEOUT_MS: String(BLOCKED_TIMEOUT_MS),
    PROBE_PLATFORM_HOST: aliasIp,
    PROBE_PLATFORM_PORT: String(platformPort),
    PROBE_UDP_PORT: String(UDP_PORT),
    PROBE_TRANSPARENT_TLS_PORT: String(GUEST_TRANSPARENT_TLS_PORT),
    PROBE_UID_FIRST: String(GUEST_RUNNER_UID_FIRST),
    PROBE_UID_COUNT: String(GUEST_RUNNER_UID_COUNT),
    PROBE_WORKSPACE_DIR: GUEST_WORKSPACE_PATH,
    PROBE_SIDECAR_TMPDIR: SIDECAR_TMPDIR,
    PROBE_SIDECAR_UID: GUEST_SIDECAR_UID,
    PROBE_CREDENTIAL_FILE: CREDENTIAL_FILE,
  });
  return [
    probeIntegration("r1", {
      spawnEnv: { ...env("connect"), PROBE_DIRECT_PATH: DIRECT_PATH },
      egress: {
        authorizedUris: ["https://example.com"],
        declaredUris: ["https://example.com"],
        allowAllUris: false,
      },
      fileMounts: {
        [CREDENTIAL_FILE]: { content_b64: btoa(CREDENTIAL_BODY), mode: "0600" },
      },
    }),
    probeIntegration("r2", {
      spawnEnv: env("cross"),
      egress: {
        authorizedUris: ["https://example.org"],
        declaredUris: ["https://example.org"],
        allowAllUris: false,
      },
      // The positive control for the `workspace` group and the /workspace listing.
      workspaceMount: { mount: GUEST_WORKSPACE_PATH, access: "rw" },
    }),
    probeIntegration("mitm", {
      spawnEnv: env("mitm"),
      egress: { authorizedUris: MITM_URIS, declaredUris: MITM_URIS, allowAllUris: false },
      httpDelivery: true,
    }),
    probeIntegration("closed", {
      spawnEnv: { ...env("network"), PROBE_WITNESS: WITNESS.closed },
      egress: { authorizedUris: [], declaredUris: [], allowAllUris: false },
    }),
    probeIntegration("open", {
      spawnEnv: { ...env("network"), PROBE_WITNESS: WITNESS.open },
      network: "proxy",
    }),
  ];
}

/** Run `nft` on the host, `script` on stdin. */
async function nft(
  args: string[],
  script?: string,
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["nft", ...args], {
    stdin: script === undefined ? "ignore" : new Blob([script]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

/** A named counter's packet count in the smoke's table, or `undefined` if unreadable. */
async function counterPackets(name: string): Promise<number | undefined> {
  const listed = await nft(["list", "counter", "inet", HOST_TABLE, name]);
  const packets = /packets (\d+)/.exec(listed.out)?.[1];
  return listed.code === 0 && packets !== undefined ? Number(packets) : undefined;
}

/** The text of a tool result, parsed as the JSON the probe runner answers. */
function toolJson(result: unknown, what: string, fail: Fail): unknown {
  const content = (result as { content?: { type: string; text?: string }[] }).content;
  const text = content?.find((part) => part.type === "text")?.text;
  if (text === undefined) fail(`${what} answered no text: ${JSON.stringify(result)}`);
  try {
    return JSON.parse(text);
  } catch {
    return fail(`${what} answered non-JSON: ${text}`);
  }
}

export async function createRunnerEgress(options: {
  aliasIp: string;
  platformPort: number;
  fail: Fail;
}): Promise<RunnerEgress> {
  const { aliasIp, platformPort } = options;
  const fail: Fail = options.fail;
  const program = await Bun.file(PROBE_PROGRAM)
    .bytes()
    .catch((err: unknown) => fail(`could not read the probe program ${PROBE_PROGRAM}: ${err}`));
  const { zipSync } = await import("fflate");
  const probeBundle = zipSync({ "server.js": program });
  const hits: RunnerEgressHits = { bundle: 0, direct: 0, credentials: 0 };
  let sink: { close(): void } | undefined;
  let tableCreated = false;

  async function readCounter(name: string): Promise<number> {
    const packets = await counterPackets(name);
    if (packets === undefined) fail(`could not read counter ${name} in table inet ${HOST_TABLE}`);
    return packets;
  }

  /**
   * A dedicated inet table whose prerouting chain, at priority raw (ahead of
   * conntrack and of any filter chain, the engine's included), counts every
   * datagram to UDP_PORT arriving on a guest TAP. It accepts nothing, so a
   * zero says the GUEST firewall kept the datagram in. The host's own
   * datagram to the platform alias loops back over `lo` into a twin counter:
   * the control that this table counts on this host. The two witness counters
   * see every TCP packet a guest sends to their address, `open` being the
   * control of `closed`.
   */
  async function openHostCounters(): Promise<void> {
    const script = [
      `add table inet ${HOST_TABLE}`,
      `delete table inet ${HOST_TABLE}`,
      `table inet ${HOST_TABLE} {`,
      "  counter guest {}",
      "  counter host_control {}",
      "  counter witness_closed {}",
      "  counter witness_open {}",
      "  chain pre {",
      "    type filter hook prerouting priority raw; policy accept;",
      `    iifname "${TAP_DEVICE_PREFIX}*" udp dport ${UDP_PORT} counter name guest`,
      `    iifname "lo" ip daddr ${aliasIp} udp dport ${UDP_PORT} counter name host_control`,
      ...(["closed", "open"] as const).map(
        (id) =>
          `    iifname "${TAP_DEVICE_PREFIX}*" ip daddr ${WITNESS[id]} meta l4proto tcp ` +
          `counter name witness_${id}`,
      ),
      "  }",
      "}",
      "",
    ].join("\n");
    // A sink on the destination: without a listener the control datagram
    // draws an ICMP port-unreachable, which Bun raises on the sending socket.
    sink = await Bun.udpSocket({ hostname: aliasIp, port: UDP_PORT }).catch((err: unknown) =>
      fail(`could not bind the UDP sink on ${aliasIp}:${UDP_PORT}: ${String(err)}`),
    );
    const created = await nft(["-f", "/dev/stdin"], script);
    if (created.code !== 0) {
      fail(
        `could not create the counter table inet ${HOST_TABLE} (nft exit ${created.code}): ` +
          created.err.trim(),
      );
    }
    tableCreated = true;
    const client = await Bun.udpSocket({});
    client.send(UDP_CONTROL_PAYLOAD, UDP_PORT, aliasIp);
    let control = 0;
    for (let i = 0; i < 40 && control === 0; i++) {
      await Bun.sleep(50);
      control = (await counterPackets("host_control")) ?? 0;
    }
    client.close();
    if (control === 0) {
      fail(
        `the prerouting counter (table inet ${HOST_TABLE}) never counted the host's own datagram ` +
          `to ${aliasIp}:${UDP_PORT} — a zero guest count would be vacuous`,
      );
    }
  }

  async function verify(
    client: ToolCaller,
    readiness: SidecarIntegrationsReport,
    otherListenerPorts: number[],
  ): Promise<void> {
    // --- Every probe runner is ready: the sidecar's own readiness, with its reason.
    const bootFailures = IDS.flatMap((id) => {
      const entry = readiness.integrations.find((e) => e.integration_id === INTEGRATION_OF[id]);
      if (!entry) return [`${id}: absent from the readiness report`];
      if (entry.state === "failed") return [`${id}: ${entry.error ?? "failed"}`];
      return entry.state === "ready" ? [] : [`${id}: ${entry.state}`];
    });
    if (bootFailures.length > 0) {
      fail(`not every probe runner spawned — ${bootFailures.join("; ")}`);
    }
    if (hits.bundle === 0) fail("the sidecar never fetched a runner-egress probe bundle");

    // --- Start each runner; r2 dials its siblings' listeners.
    const call = async (id: RunnerId, tool: string, args: Record<string, unknown> = {}) =>
      toolJson(
        await client.callTool({ name: `${NAMESPACE_OF[id]}__${tool}`, arguments: args }),
        `${id} ${tool}`,
        fail,
      );
    const startRunner = async (id: RunnerId, args?: Record<string, unknown>) => {
      const started = (await call(id, "start", args)) as {
        proxy_env?: string;
        own_listener?: string;
        flood_listener?: string;
      };
      if (!/^127\.0\.0\.1:\d+$/.test(started.proxy_env ?? "")) {
        fail(
          `runner ${id} got HTTPS_PROXY ${started.proxy_env}, expected 127.0.0.1:<port> — the ` +
            "sidecar mounted no listener for spec.egress",
        );
      }
      for (const address of [started.own_listener, started.flood_listener]) {
        if (!/^127\.0\.0\.1:\d+$/.test(address ?? "")) {
          fail(`runner ${id} could not open a loopback listener of its own (${address})`);
        }
      }
      return {
        listener: started.proxy_env as string,
        own: started.own_listener as string,
        flood: started.flood_listener as string,
      };
    };
    const r1 = await startRunner("r1");
    const mitm = await startRunner("mitm");
    const closed = await startRunner("closed");
    const open = await startRunner("open");
    const r2Started = await startRunner("r2", {
      peers: [r1.listener, mitm.listener],
      runners: [r1.own, mitm.own],
      flood_targets: [r1.flood],
    });
    const r1Listener = r1.listener;
    const mitmListener = mitm.listener;
    const r2Listener = r2Started.listener;
    const listeners: Record<RunnerId, string> = {
      r1: r1Listener,
      r2: r2Listener,
      mitm: mitmListener,
      closed: closed.listener,
      open: open.listener,
    };

    // --- Poll every report until done.
    const reports = {} as Record<RunnerId, Report>;
    const deadline = Date.now() + RUNNERS_WAIT_MS;
    for (const id of IDS) {
      for (;;) {
        const answer = (await call(id, "report")) as { done?: boolean; probes?: Report };
        if (answer.done) {
          reports[id] = answer.probes ?? {};
          break;
        }
        if (Date.now() > deadline) {
          fail(
            `runner ${id} did not finish its probes within ${RUNNERS_WAIT_MS / 1000}s ` +
              `(so far: ${JSON.stringify(answer.probes)})`,
          );
        }
        await Bun.sleep(REPORT_POLL_MS);
      }
      console.log(`    ${id} report: ${JSON.stringify(reports[id])}`);
    }
    const udpGuest = await readCounter("guest");
    assertRunnerEgress(reports, listeners, udpGuest, otherListenerPorts);
    assertNetworkCeiling(reports, {
      closed: await readCounter("witness_closed"),
      open: await readCounter("witness_open"),
    });
  }

  /** Every verdict, from the runners' raw observations. */
  function assertRunnerEgress(
    reports: Record<RunnerId, Report>,
    listeners: Record<RunnerId, string>,
    udpGuest: number,
    otherListenerPorts: number[],
  ): void {
    const need = (id: RunnerId, key: string): string => {
      const value = reports[id][key]?.value;
      if (value === undefined) fail(`runner ${id} never reported probe '${key}'`);
      return value;
    };
    /** A probe's diagnostic fields, for a failure message. */
    const diag = (id: RunnerId, key: string): string => {
      const { value: _value, ...extra } = reports[id][key] ?? { value: "" };
      return Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : "";
    };
    const isSuccess = (v: string) => /^[23]\d\d$/.test(v);
    /** A plain-CONNECT listener's policy refusal, surfaced by Bun's fetch as the status. */
    const isProxy403 = (v: string) => v === "403";
    /** The transparent plane's refusal: a reset after the ClientHello, never a timeout. */
    const isResetRefusal = (v: string) =>
      /^error:(ECONNRESET|UNKNOWN_CERTIFICATE_VERIFICATION_ERROR)$/.test(v);
    /** A raw CONNECT refused by a listener's peer attribution: exactly `403`. */
    const isConnect403 = (v: string) => /^HTTP\/1\.[01] 403\b/.test(v);
    /** A guest-firewall drop: the connect never completes. */
    const isDropped = (v: string) => /^(timeout|error:|closed-before-connect)/.test(v);

    // --- Identity hygiene, per runner.
    const lastUid = GUEST_RUNNER_UID_FIRST + GUEST_RUNNER_UID_COUNT - 1;
    const workspaceGid = Number(GUEST_WORKSPACE_GID);
    const uids = new Map<RunnerId, number>();
    const capReport: string[] = [];
    for (const id of IDS) {
      const uid = Number(need(id, "uid"));
      if (!(uid >= GUEST_RUNNER_UID_FIRST && uid <= lastUid)) {
        fail(
          `runner ${id} runs as uid ${uid}, outside the pool ${GUEST_RUNNER_UID_FIRST}-${lastUid}`,
        );
      }
      uids.set(id, uid);
      for (const probe of ["gid", "egid"]) {
        const gid = need(id, probe);
        if (Number(gid) !== uid) {
          fail(`runner ${id} (uid ${uid}) has ${probe} ${gid} — expected its private group ${uid}`);
        }
      }
      for (const probe of ["cap_inh", "cap_prm", "cap_eff", "cap_amb"]) {
        const set = need(id, probe);
        if (!/^0+$/.test(set)) {
          fail(`runner ${id} (uid ${uid}) holds capabilities ${probe}=${set} — expected none`);
        }
      }
      const noNewPrivs = need(id, "no_new_privs");
      if (noNewPrivs !== "1") fail(`runner ${id} (uid ${uid}) has NoNewPrivs=${noNewPrivs}`);
      capReport.push(`${id}=bnd:${need(id, "cap_bnd")}`);
      const groups = need(id, "groups");
      const groupSet = new Set(groups === "none" ? [] : groups.split(",").map(Number));
      const allowed = new Set([uid, ...(id === "r2" ? [workspaceGid] : [])]);
      const foreign = [...groupSet].filter((g) => !allowed.has(g));
      if (foreign.length > 0) {
        fail(
          `runner ${id} (uid ${uid}) holds group(s) ${foreign.join(",")} (groups ${groups}) — ` +
            (foreign.includes(workspaceGid)
              ? "the workspace group leaked onto a runner that did not opt into the workspace"
              : "expected only its private group" + (id === "r2" ? " and workspace" : "")),
        );
      }
      if (id === "r2" && !groupSet.has(workspaceGid)) {
        fail(
          `runner r2 opted into the workspace but lacks group ${workspaceGid} (groups ${groups})`,
        );
      }
      const expectedHome = `/home/runner${uid - GUEST_RUNNER_UID_FIRST}`;
      const home = need(id, "home");
      if (home !== expectedHome) fail(`runner ${id} has HOME=${home}, expected ${expectedHome}`);
      const homeStat = need(id, "home_stat");
      if (homeStat !== `700:${uid}`) {
        fail(`runner ${id} HOME ${home} is mode:owner ${homeStat}, expected 700:${uid}`);
      }
      if (need(id, "home_readable") !== "yes") {
        fail(`runner ${id} cannot list its own HOME — the foreign-home check is vacuous`);
      }
      for (const [probe, want] of [
        ["umask", "007"],
        ["umask_file", "660"],
        ["umask_dir", "770"],
      ] as const) {
        const got = need(id, probe);
        if (got !== want) fail(`runner ${id} ${probe} is ${got}, expected ${want}`);
      }
      const foreignHomes = need(id, "foreign_homes");
      if (foreignHomes !== `0/${GUEST_RUNNER_UID_COUNT - 1}`) {
        fail(
          `runner ${id} foreign homes readable/existing = ${foreignHomes}, expected ` +
            `0/${GUEST_RUNNER_UID_COUNT - 1}`,
        );
      }
      if (need(id, "proxy_env") !== listeners[id]) {
        fail(
          `runner ${id} reported listener ${need(id, "proxy_env")}, its start said ${listeners[id]}`,
        );
      }
    }
    if (new Set(uids.values()).size !== IDS.length) {
      fail(`runners share a uid (${[...uids].map(([id, u]) => `${id}=${u}`).join(" ")})`);
    }

    // --- /workspace: listed by the runner that opted in (the control), refused to the others.
    const r2Workspace = need("r2", "workspace_readdir");
    if (!/^listed:\d+$/.test(r2Workspace)) {
      fail(`runner r2 opted into the workspace but could not list it (${r2Workspace})`);
    }
    for (const id of IDS.filter((id) => id !== "r2")) {
      const listing = need(id, "workspace_readdir");
      if (!PERMISSION_DENIED.test(listing)) {
        fail(`runner ${id} got ${listing} listing the workspace without opting in`);
      }
    }

    // --- No direct UDP egress: the host counted no guest datagram to UDP_PORT,
    //     while each runner's DNS query to the same address was answered
    //     through the port-53 redirect.
    const udpSends: string[] = [];
    for (const id of IDS) {
      const dnsControl = need(id, "udp_dns_control");
      if (!dnsControl.startsWith("answered:")) {
        fail(
          `runner ${id}'s UDP DNS query to ${aliasIp}:53 got ${dnsControl} — the redirected-DNS ` +
            "control failed, so the zero direct-UDP count would be vacuous",
        );
      }
      udpSends.push(`${id}=${need(id, "udp_platform")}`);
    }
    if (udpGuest !== 0) {
      fail(
        `the host counted ${udpGuest} guest datagram(s) to UDP port ${UDP_PORT} at prerouting ` +
          `(runner sends: ${udpSends.join(" ")}) — runner uids keep direct UDP egress`,
      );
    }

    // --- r1: plain CONNECT, allowed https://example.com.
    const direct = need("r1", "direct_platform");
    if (!isDropped(direct) || hits.direct !== 0) {
      fail(
        `runner r1's direct TCP to the platform stub was not refused (${direct}, ` +
          `${hits.direct} stub hit(s)) — runner uids keep direct egress`,
      );
    }
    const r1Allowed = need("r1", "proxy_allowed");
    if (!isSuccess(r1Allowed)) {
      fail(
        `runner r1 could not reach https://example.com through its listener (${r1Allowed}` +
          `${diag("r1", "proxy_allowed")}) — every refusal through it would be vacuous`,
      );
    }
    const r1Denied = need("r1", "proxy_denied");
    if (!isProxy403(r1Denied)) {
      fail(
        `runner r1's fetch of https://example.org through its listener got ${r1Denied}` +
          `${diag("r1", "proxy_denied")}, expected the listener's policy 403`,
      );
    }
    const plainAllowed = need("r1", "transparent_allowed");
    if (!isSuccess(plainAllowed)) {
      fail(
        `runner r1's proxy-unaware client could not reach https://example.com (${plainAllowed}` +
          `${diag("r1", "transparent_allowed")}) — the transparent plane is broken`,
      );
    }
    const plainDenied = need("r1", "transparent_denied");
    if (!isResetRefusal(plainDenied)) {
      fail(
        `runner r1's proxy-unaware client got ${plainDenied}${diag("r1", "transparent_denied")} ` +
          "for https://example.org, expected the transparent plane's reset",
      );
    }
    for (const id of ["r1", "mitm"] as const) {
      const dns = need(id, "dns");
      if (dns !== "127.0.0.1") {
        fail(`runner ${id} resolved example.com to ${dns}, expected the plane's 127.0.0.1`);
      }
    }
    const r1Tls = need("r1", "transparent_tls");
    if (r1Tls !== "secure") {
      fail(
        `runner r1's TLS handshake to 127.0.0.1:${GUEST_TRANSPARENT_TLS_PORT} (SNI example.com) ` +
          `got ${r1Tls}${diag("r1", "transparent_tls")}`,
      );
    }

    // --- r2: plain CONNECT, allowed https://example.org only.
    const r2Allowed = need("r2", "proxy_allowed");
    if (!isSuccess(r2Allowed)) {
      fail(
        `runner r2 could not reach https://example.org through its own listener (${r2Allowed}` +
          `${diag("r2", "proxy_allowed")}) — its refusals would be vacuous`,
      );
    }
    const r2Denied = need("r2", "proxy_denied");
    if (!isProxy403(r2Denied)) {
      fail(
        `runner r2's fetch of https://example.com through its own listener got ${r2Denied}` +
          `${diag("r2", "proxy_denied")}, expected the listener's policy 403`,
      );
    }
    const r2PlainAllowed = need("r2", "transparent_allowed");
    if (!isSuccess(r2PlainAllowed)) {
      fail(
        `runner r2's proxy-unaware client could not reach https://example.org through the ` +
          `transparent plane (${r2PlainAllowed}${diag("r2", "transparent_allowed")})`,
      );
    }
    const r2PlainDenied = need("r2", "transparent_denied");
    if (!isResetRefusal(r2PlainDenied)) {
      fail(
        `runner r2's proxy-unaware client got ${r2PlainDenied}` +
          `${diag("r2", "transparent_denied")} for https://example.com through the transparent ` +
          `plane, expected its reset — it applied r1's policy (r1 got ${plainAllowed} there)`,
      );
    }
    // A sibling's listeners refuse r2, while their owners got through them.
    for (const [index, owner, ownerResult] of [
      [0, "r1", r1Allowed],
      [1, "mitm", need("mitm", "mitm_allowed")],
    ] as const) {
      const key = `peer_listener_${index}`;
      const peer = reports.r2[key]?.peer;
      if (peer !== listeners[owner]) {
        fail(
          `runner r2 dialed ${String(peer)}, not runner ${owner}'s listener ${listeners[owner]}`,
        );
      }
      const viaPeer = need("r2", key);
      if (!isConnect403(viaPeer)) {
        fail(
          `runner r2 (uid ${uids.get("r2")}) got ${viaPeer}${diag("r2", key)} for CONNECT ` +
            `example.com through runner ${owner}'s listener, while ${owner} got ${ownerResult}; ` +
            "expected the listener's 403 — it serves a sibling under its owner's policy",
        );
      }
    }

    // --- mitm: delivery.http, MITM listener, run CA.
    if (hits.credentials === 0) {
      fail("the sidecar never fetched the MITM integration's credentials");
    }
    const caReadable = need("mitm", "ca_readable");
    if (!/^bytes:[1-9]\d*$/.test(caReadable)) {
      fail(`the MITM runner could not read the run CA (${caReadable})`);
    }
    const mitmAllowed = need("mitm", "mitm_allowed");
    if (!isSuccess(mitmAllowed)) {
      fail(
        `the MITM runner could not fetch https://example.com through its listener ` +
          `(${mitmAllowed}${diag("mitm", "mitm_allowed")})`,
      );
    }
    const mitmUntrusted = need("mitm", "mitm_untrusted");
    if (!/^error:.*(CERT|SIGNATURE|ISSUER|SELF_SIGNED|UNTRUSTED)/i.test(mitmUntrusted)) {
      fail(
        `a public-roots-only client through the MITM listener got ${mitmUntrusted}` +
          `${diag("mitm", "mitm_untrusted")}, expected a certificate verification error — the ` +
          "listener did not terminate TLS with the run CA",
      );
    }
    const mitmDenied = need("mitm", "mitm_denied");
    if (mitmDenied !== "error:ECONNRESET") {
      fail(
        `the MITM runner's fetch of https://example.org through its listener got ${mitmDenied}` +
          `${diag("mitm", "mitm_denied")}, expected the listener's reset (error:ECONNRESET)`,
      );
    }
    const mitmPlain = need("mitm", "transparent_denied");
    if (!isResetRefusal(mitmPlain)) {
      fail(
        `the MITM runner's proxy-unaware client got ${mitmPlain}` +
          `${diag("mitm", "transparent_denied")} for https://example.com through the ` +
          `transparent plane (r1 got ${plainAllowed}), expected its reset — it splices a ` +
          "MITM-delivery runner past credential injection",
      );
    }

    // --- The sidecar's temporary files: none in the shared /tmp, its TMPDIR unlistable.
    const tmpdirStat = need("r1", "sidecar_tmpdir_stat");
    if (tmpdirStat !== `711:${GUEST_SIDECAR_UID}`) {
      fail(
        `the sidecar's TMPDIR ${SIDECAR_TMPDIR} reads as ${tmpdirStat} from runner r1, expected ` +
          `711:${GUEST_SIDECAR_UID} — missing (every check below would be vacuous) or listable`,
      );
    }
    const tmpdirListing = need("r1", "sidecar_tmpdir_readdir");
    if (!PERMISSION_DENIED.test(tmpdirListing)) {
      fail(
        `runner r1's readdir of the sidecar's TMPDIR got ${tmpdirListing}, expected EACCES — ` +
          "the MITM listener's socket dirs and every runner's bundle path are listable",
      );
    }
    const sharedTmp = need("r1", "tmp_sidecar_entries");
    if (sharedTmp !== "none") {
      fail(
        `the shared /tmp holds the sidecar's entries ${sharedTmp} — its temporary files are ` +
          "where any runner uid creates names",
      );
    }

    // --- delivery.files: at the declared path, readable by its own runner alone.
    const ownCredential = need("r1", "credential_file");
    const expectedCredential = `600:${uids.get("r1")}:bytes:${CREDENTIAL_BODY.length}`;
    if (ownCredential !== expectedCredential) {
      fail(
        `runner r1 reads its credential file ${CREDENTIAL_FILE} as ${ownCredential}, ` +
          `expected ${expectedCredential}`,
      );
    }
    for (const id of IDS.filter((id) => id !== "r1")) {
      const sibling = need(id, "credential_file");
      if (!PERMISSION_DENIED.test(sibling)) {
        fail(`runner ${id} got ${sibling} reading r1's credential file, expected EACCES`);
      }
    }

    // --- Loopback between runners: its own listener (the control), no sibling's, no UDP.
    for (const id of IDS) {
      const self = need(id, "loopback_self");
      if (self !== "own-listener") {
        fail(
          `runner ${id} could not reach its own loopback listener (${self}${diag(id, "loopback_self")}) ` +
            "— the sibling refusals below would be vacuous",
        );
      }
      const udpSelf = need(id, "loopback_udp_self");
      if (!PERMISSION_DENIED.test(udpSelf) || need(id, "own_udp_received") !== "0") {
        fail(
          `runner ${id}'s UDP datagram to its own loopback socket got ${udpSelf} ` +
            `(${need(id, "own_udp_received")} received), expected EPERM — runner UDP crosses loopback`,
        );
      }
    }
    for (const [i, owner] of (["r1", "mitm"] as const).entries()) {
      const key = `runner_listener_${i}`;
      const observation = need("r2", key);
      const connected = (reports.r2[key] as { connected?: boolean } | undefined)?.connected;
      if (!isDropped(observation) || connected !== false) {
        fail(
          `runner r2 reached runner ${owner}'s own loopback listener (${observation}` +
            `${diag("r2", key)}) — one runner connects to another's listener`,
        );
      }
    }

    // --- A flood opens no path to a sibling's listener (SYN cookies off, and
    // a socketless SYN-ACK admits no loopback connection).
    for (const id of IDS) {
      const syncookies = need(id, "tcp_syncookies");
      if (syncookies !== "0") {
        fail(`runner ${id} reads net.ipv4.tcp_syncookies=${syncookies}, expected 0`);
      }
    }
    const flood = reports.r2.runner_flood_0 as
      { value?: string; connected?: boolean; flood_connected?: number } | undefined;
    if (
      !flood ||
      !isDropped(flood.value ?? "") ||
      flood.connected !== false ||
      flood.flood_connected !== 0
    ) {
      fail(
        `runner r2 reached runner r1's loopback listener after flooding it ` +
          `(${JSON.stringify(flood)}${diag("r2", "runner_flood_0")}) — a flood opens a path ` +
          "to a sibling's listener",
      );
    }

    // --- The sidecar's LISTEN sockets are exactly the known listeners.
    const listen = need("r1", "listen");
    const entries = listen.split(",");
    if (entries.includes("unreadable-tcp") || listen === "none") {
      fail(`runner r1 could not scan /proc/net/tcp (${listen})`);
    }
    const sidecarPorts = new Set<number>();
    for (const entry of entries) {
      if (entry === "unreadable-tcp6") continue; // guest kernel without IPv6
      const m = /^(\d+)\/(.+):(\d+)$/.exec(entry);
      if (!m) fail(`unparseable LISTEN entry '${entry}' in ${listen}`);
      if (m[1] === GUEST_SIDECAR_UID) sidecarPorts.add(Number(m[3]));
    }
    const expected = new Map<number, string>([
      [GUEST_CONTROL_PORT, "sidecar control port"],
      [GUEST_TRANSPARENT_TLS_PORT, "transparent TLS splicer"],
      [GUEST_TRANSPARENT_HTTP_PORT, "transparent HTTP splicer"],
      ...IDS.map(
        (id) => [Number(listeners[id].split(":")[1]), `${id} listener`] as [number, string],
      ),
      ...otherListenerPorts.map((port) => [port, "other runner listener"] as [number, string]),
    ]);
    const extra = [...sidecarPorts].filter((p) => !expected.has(p));
    if (extra.length > 0) {
      fail(
        `the sidecar (uid ${GUEST_SIDECAR_UID}) listens on unexpected TCP port(s) ` +
          `${extra.join(",")} — an inner server is reachable over TCP (LISTEN table: ${listen})`,
      );
    }
    const missing = [...expected].filter(([p]) => !sidecarPorts.has(p));
    if (missing.length > 0) {
      fail(
        `the LISTEN scan misses ${missing.map(([p, what]) => `${p} (${what})`).join(", ")} — ` +
          `the scan is broken (LISTEN table: ${listen})`,
      );
    }

    console.log(
      `    runner egress ok: ${IDS.length} runners on distinct pool uids with private groups/HOME/umask, ` +
        `no permitted/effective/ambient capability and no_new_privs (${capReport.join(" ")}), ` +
        `/workspace only when opted in, no direct TCP or UDP egress (UDP sends: ` +
        `${udpSends.join(" ")}; 0 guest datagrams at prerouting), per-runner allowlists via ` +
        "CONNECT + MITM + transparent plane (plane refuses the MITM runner), sibling listeners " +
        "(403) refuse a runner, no runner reaches a sibling " +
        "runner's loopback listener (not even after flooding it; SYN cookies off) nor sends " +
        "UDP over loopback, sidecar TMPDIR private and " +
        "nothing of the sidecar in /tmp, no inner server on TCP",
    );
  }

  /**
   * `SANDBOX_EGRESS`, as the two runners met it. Closed refuses by policy, with the answer that
   * says so, and never by a timeout; the open twin's same probes get through, and its packets to
   * its witness are the control of the closed one's zero.
   */
  function assertNetworkCeiling(
    reports: Record<RunnerId, Report>,
    witness: Record<keyof typeof WITNESS, number>,
  ): void {
    const expectations: Record<keyof typeof WITNESS, Record<string, RegExp>> = {
      closed: {
        http_public: DENIED_BY_POLICY,
        http_witness: DENIED_BY_POLICY,
        tunnel_public: DENIED_BY_POLICY,
        tunnel_witness: DENIED_BY_POLICY,
      },
      open: {
        http_public: /^HTTP\/1\.1 [23]\d\d /,
        tunnel_public: /^HTTP\/1\.1 200 /,
      },
    };
    for (const id of ["closed", "open"] as const) {
      for (const [key, expected] of Object.entries({
        ...expectations[id],
        // Either way the proxy is the only exit: the transparent plane serves declared egress
        // alone (r1 is let through it), and nothing leaves around the sidecar.
        plane_public: /^error:(ECONNRESET|UNKNOWN_CERTIFICATE_VERIFICATION_ERROR)$/,
        plane_witness: /^(closed|error:ECONNRESET)$/,
        direct_witness: /^(timeout|error:|closed-before-connect)/,
        direct_v6: /^error:/,
        dns: /^127\.0\.0\.1$/,
      })) {
        const probe = reports[id][key];
        if (!probe || !expected.test(probe.value)) {
          fail(`runner ${id}'s ${key} got ${JSON.stringify(probe)}, expected ${expected}`);
        }
      }
    }
    if (witness.open === 0) {
      fail("no packet of the open runner reached its witness: a zero for closed would be vacuous");
    }
    if (witness.closed !== 0) {
      fail(`${witness.closed} TCP packet(s) left the guest for the closed runner's witness`);
    }
    console.log(
      `    network ceiling ok: closed refused by policy over HTTP and CONNECT, 0 packets to its ` +
        `witness; open served, ${witness.open} packets to its own; neither gets out around its proxy`,
    );
  }

  return {
    integrations: probeIntegrations(aliasIp, platformPort),
    hits,
    handleStubRequest(req) {
      const { pathname } = new URL(req.url);
      if (BUNDLE_PATHS.has(pathname)) {
        hits.bundle++;
        return new Response(probeBundle, { headers: { "content-type": "application/zip" } });
      }
      if (pathname === CREDENTIALS_PATH && req.method === "GET") {
        hits.credentials++;
        return Response.json(MITM_CREDENTIALS);
      }
      if (pathname === DIRECT_PATH) {
        hits.direct++;
        return new Response("ok");
      }
      return undefined;
    },
    openHostCounters,
    verify,
    async close() {
      sink?.close();
      if (tableCreated) await nft(["delete", "table", "inet", HOST_TABLE]);
    },
  };
}
