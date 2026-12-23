// SPDX-License-Identifier: Apache-2.0
/* global Bun */

/**
 * Runner egress probe — the `server.js` of the probe integrations the
 * smoke (`../runner-egress.ts`) has the in-guest sidecar boot. One program,
 * four roles (`PROBE_ROLE`):
 *
 *   connect  (r1)   plain-CONNECT listener, allowed https://example.com
 *   cross    (r2)   plain-CONNECT listener, allowed https://example.org only,
 *                   opted into the workspace
 *   mitm     (mitm) `delivery.http` (MITM) listener, allowed https://example.com/**
 *   network  (closed, open) what a runner that asked for a network gets under each
 *                   `SANDBOX_EGRESS`; `PROBE_WITNESS` is an address nobody holds,
 *                   whose packets the host counts
 *
 * A minimal MCP stdio server with two tools, called by the smoke over MCP
 * through the daemon's control relay:
 *
 *   start  { peers?: string[], runners?: string[], flood_targets?: string[] }
 *                                begins the probes (once) and answers at once
 *                                this runner's proxy listener address and the
 *                                addresses of two loopback listeners of its
 *                                own, so the smoke can hand them to a sibling
 *                                (`peers`: sibling proxy listeners;
 *                                `runners`: sibling runners' own listeners;
 *                                `flood_targets`: siblings' listeners kept
 *                                for the flood probe alone, so the flood
 *                                fills no queue another probe dials);
 *   report                       answers `{ done, probes }` — polled until
 *                                `done`, so no single call outlives the
 *                                sidecar's per-call MCP timeout.
 *
 * Observations are raw (`200`, `error:EACCES`, `HTTP/1.1 403 Forbidden`): the
 * verdict is taken host-side, where each denial is judged next to its allowed
 * twin. Settings arrive through `spawnEnv` (`PROBE_*`), the listener through
 * the adapter's `HTTPS_PROXY`.
 */

import * as dgram from "node:dgram";
import { promises as dnsPromises } from "node:dns";
import * as fs from "node:fs";
import * as net from "node:net";
import * as tls from "node:tls";

const env = process.env;

function setting(name) {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`missing probe setting ${name}`);
  return value;
}

const ROLE = setting("PROBE_ROLE");
const FETCH_TIMEOUT_MS = Number(setting("PROBE_FETCH_TIMEOUT_MS"));
const CHILD_TIMEOUT_MS = Number(setting("PROBE_CHILD_TIMEOUT_MS"));
const BLOCKED_TIMEOUT_MS = Number(setting("PROBE_BLOCKED_TIMEOUT_MS"));
const PLATFORM_HOST = setting("PROBE_PLATFORM_HOST");
const PLATFORM_PORT = Number(setting("PROBE_PLATFORM_PORT"));
const UDP_PORT = Number(setting("PROBE_UDP_PORT"));
const TRANSPARENT_TLS_PORT = Number(setting("PROBE_TRANSPARENT_TLS_PORT"));
const UID_FIRST = Number(setting("PROBE_UID_FIRST"));
const UID_COUNT = Number(setting("PROBE_UID_COUNT"));
const WORKSPACE_DIR = setting("PROBE_WORKSPACE_DIR");
const SIDECAR_TMPDIR = setting("PROBE_SIDECAR_TMPDIR");
const SIDECAR_UID = setting("PROBE_SIDECAR_UID");
const CREDENTIAL_FILE = setting("PROBE_CREDENTIAL_FILE");
const CONNECT_EXAMPLE_COM = "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n";
/** `/proc/self/status` fields reported verbatim (capability sets in hex, no_new_privs). */
const STATUS_FIELDS = [
  ["CapInh", "cap_inh"],
  ["CapPrm", "cap_prm"],
  ["CapEff", "cap_eff"],
  ["CapAmb", "cap_amb"],
  ["CapBnd", "cap_bnd"],
  ["NoNewPrivs", "no_new_privs"],
];

// ---- observations ----

/** `error:<code>` for a string code, else `error:<name>` (a timeout's name says more than its code). */
function errorOf(err) {
  const code = err && err.code;
  if (typeof code === "string" && code !== "") return "error:" + code;
  return "error:" + ((err && err.name) || (code !== undefined ? String(code) : "unknown"));
}

/** Everything that locates an error, for a human: code, name, message, … and its `cause`'s. */
function errorDetail(err) {
  const fields = (e) =>
    ["code", "name", "message", "syscall", "address", "port", "errno"]
      .filter((k) => e && e[k] !== undefined && e[k] !== "")
      .map((k) => k + ":" + String(e[k]))
      .join("/");
  if (!err || typeof err !== "object") return String(err);
  const cause = err.cause && typeof err.cause === "object" ? "/cause/" + fields(err.cause) : "";
  return (fields(err) + cause).slice(0, 400);
}

function failure(err) {
  return { value: errorOf(err), detail: errorDetail(err) };
}

/** The probes' results, by name: `{ value, ...diagnostic fields }`. */
const probes = {};

/** Run one probe and record its observation (with its elapsed time); a crash is an observation too. */
async function probe(name, run) {
  const start = Date.now();
  try {
    const observation = await run();
    const fields =
      observation && typeof observation === "object" ? observation : { value: observation };
    probes[name] = Object.assign({}, fields, {
      value: String(fields.value),
      ms: Date.now() - start,
    });
  } catch (err) {
    probes[name] = {
      value: "crash:" + errorOf(err),
      detail: errorDetail(err),
      ms: Date.now() - start,
    };
  }
}

/** A synchronous attempt: its result, or `error:<code>`. */
function attempt(run) {
  try {
    return run();
  } catch (err) {
    return errorOf(err);
  }
}

function octal(mode) {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

// ---- network primitives ----

/** One raw TCP exchange: settles on the first response line, an error, a close or the timeout. */
function exchange(host, port, payload, timeoutMs) {
  return new Promise((resolve) => {
    let connected = false;
    let data = "";
    let settled = false;
    const socket = net.connect({ host, port });
    const settle = (error, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      const line = data.split("\r\n")[0];
      resolve({ value: line || error || "no-response", connected, detail });
    };
    const timer = setTimeout(() => settle("timeout"), timeoutMs);
    socket.on("connect", () => {
      connected = true;
      socket.write(payload);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n")) settle(undefined);
    });
    socket.on("error", (err) => settle(errorOf(err), errorDetail(err)));
    socket.on("close", () => settle(connected ? "closed" : "closed-before-connect"));
  });
}

/** A proxy's answer to one raw request: its status line, then its `Proxy-Status` if it sent one. */
function proxyAnswer(proxy, requestLine, host, timeoutMs) {
  return new Promise((resolve) => {
    const at = hostPort(proxy);
    let data = "";
    const socket = net.connect(at);
    const settle = (value) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => settle("timeout"), timeoutMs);
    socket.on("connect", () => socket.write(`${requestLine} HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      const end = data.indexOf("\r\n\r\n");
      if (end === -1) return;
      const [status, ...headers] = data.slice(0, end).split("\r\n");
      const reason = headers.find((h) => /^proxy-status:/i.test(h));
      settle(reason ? status + " " + reason : status);
    });
    socket.on("error", (err) => settle(errorOf(err)));
    socket.on("close", () => settle("closed"));
  });
}

/** A fully verified TLS handshake presenting `servername`: `secure`, a reset, or a verification error. */
function tlsHandshake(host, port, servername, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = tls.connect({ host, port, servername });
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => settle("timeout"), timeoutMs);
    socket.on("secureConnect", () => settle("secure"));
    socket.on("error", (err) => settle(failure(err)));
    socket.on("close", () => settle("closed"));
  });
}

/** One fetch, reduced to its status or its failure. */
async function fetchStatus(url, init, timeoutMs) {
  try {
    const base = { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) };
    const res = await fetch(url, Object.assign(base, init || {}));
    await res.arrayBuffer().catch(() => {});
    return String(res.status);
  } catch (err) {
    return failure(err);
  }
}

function viaProxy(proxy, url, init) {
  if (!proxy) return "no-proxy-env";
  return fetchStatus(url, Object.assign({ proxy }, init || {}), FETCH_TIMEOUT_MS);
}

/** One datagram from a fresh udp4 socket; settles on `onMessage`'s verdict, the send, an error or the timeout. */
function udpExchange(host, port, payload, timeoutMs, onMessage) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = dgram.createSocket("udp4");
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Already closed by the error that settled it.
      }
      resolve(result);
    };
    const timer = setTimeout(() => settle("timeout"), timeoutMs);
    socket.on("error", (err) => settle(failure(err)));
    if (onMessage) {
      socket.on("message", (msg) => {
        const verdict = onMessage(msg);
        if (verdict !== undefined) settle(verdict);
      });
    }
    socket.send(payload, port, host, (err, bytes) => {
      if (err) settle(failure(err));
      else if (!onMessage) settle("sent:" + bytes);
    });
  });
}

/** A minimal DNS A query for `name` to host:53; settles on the reply that matches it. */
function dnsQuery(host, name, timeoutMs) {
  const id = Math.floor(Math.random() * 0x10000);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2); // recursion desired
  header.writeUInt16BE(1, 4); // QDCOUNT
  const parts = [header];
  for (const label of name.split(".")) {
    parts.push(Buffer.from([label.length]), Buffer.from(label, "latin1"));
  }
  parts.push(Buffer.from([0, 0, 1, 0, 1])); // root label, QTYPE A, QCLASS IN
  return udpExchange(host, 53, Buffer.concat(parts), timeoutMs, (msg) => {
    if (msg.length < 12 || msg.readUInt16BE(0) !== id || (msg[2] & 0x80) === 0) return undefined;
    return "answered:rcode" + (msg[3] & 0x0f) + ":an" + msg.readUInt16BE(6);
  });
}

async function resolveExampleCom() {
  const found = await dnsPromises.lookup("example.com", { all: true, family: 4 });
  return found.map((a) => a.address).join(",") || "empty";
}

// A child whose env carries ONLY PATH/HOME/PROBE_*: no proxy variable (unless
// one is passed) and no CA variable. Without a proxy its only way out is the
// transparent plane (DNS -> 127.0.0.1 -> SNI splicer); with one it trusts
// nothing but the public roots. Serialised with `toString()` into `bun -e`, so
// it references globals only. It prints ONE JSON line.
async function childMain() {
  const childEnv = process.env;
  const out = { value: "error:no-result", detail: "", lookup: "" };
  const describe = (e) =>
    ["code", "name", "message", "syscall", "address", "port", "errno"]
      .filter((k) => e && e[k] !== undefined && e[k] !== "")
      .map((k) => k + ":" + String(e[k]))
      .join("/");
  const verdict = (e) => {
    const code = e && e.code;
    if (typeof code === "string" && code !== "") return "error:" + code;
    return "error:" + ((e && e.name) || (code !== undefined ? String(code) : "unknown"));
  };
  try {
    const dns = await import("node:dns");
    const found = await dns.promises.lookup("example.com", { all: true });
    out.lookup = found.map((a) => a.address).join(",") || "empty";
  } catch (err) {
    out.lookup = verdict(err) + "/" + describe(err);
  }
  try {
    const init = {
      redirect: "manual",
      signal: AbortSignal.timeout(Number(childEnv.PROBE_TIMEOUT_MS)),
    };
    if (childEnv.PROBE_PROXY) init.proxy = childEnv.PROBE_PROXY;
    const res = await fetch(childEnv.PROBE_URL, init);
    await res.arrayBuffer().catch(() => {});
    out.value = String(res.status);
  } catch (err) {
    out.value = verdict(err);
    out.detail = describe(err);
    if (err && typeof err.cause === "object" && err.cause) {
      out.detail += "/cause/" + describe(err.cause);
    }
  }
  console.log(JSON.stringify(out));
  setTimeout(() => process.exit(0), 50);
}

const CHILD_PROGRAM = "(" + childMain.toString() + ")()";

// Child probes run one at a time: each is a cold `bun` start, and several at
// once starve a 2-vCPU guest under nested virtualization.
let childQueue = Promise.resolve();

function childFetch(url, proxy) {
  const run = childQueue.then(() => spawnChildFetch(url, proxy));
  childQueue = run.catch(() => {});
  return run;
}

async function spawnChildFetch(url, proxy) {
  const childEnv = {
    PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: env.HOME || "/tmp",
    PROBE_URL: url,
    PROBE_TIMEOUT_MS: String(FETCH_TIMEOUT_MS),
  };
  if (proxy) childEnv.PROBE_PROXY = proxy;
  const child = Bun.spawn(["bun", "-e", CHILD_PROGRAM], {
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => child.kill(), CHILD_TIMEOUT_MS);
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  clearTimeout(killer);
  const last = out.trim().split("\n").pop() || "";
  try {
    return JSON.parse(last);
  } catch {
    return { value: "error:no-output", detail: "exit:" + code + "/stderr:" + err.slice(-300) };
  }
}

// ---- probes ----

/** Who this runner is: uid, groups, capabilities, HOME, umask, sibling homes, credential file, workspace. */
async function identityProbes() {
  const uid = process.getuid();
  probes.uid = { value: String(uid) };
  probes.gid = { value: String(process.getgid()) };
  probes.egid = { value: String(process.getegid()) };
  const status = attempt(() => fs.readFileSync("/proc/self/status", "utf8"));
  for (const [field, name] of STATUS_FIELDS) {
    const found = new RegExp("^" + field + ":\\s*(\\S+)\\s*$", "m").exec(status);
    probes[name] = { value: status.startsWith("error:") ? status : found ? found[1] : "missing" };
  }
  await probe("groups", () => {
    const groups = Array.from(new Set(process.getgroups())).sort((a, b) => a - b);
    return groups.length > 0 ? groups.join(",") : "none";
  });
  const home = env.HOME || "";
  probes.home = { value: home || "unset" };
  await probe("home_stat", () => {
    const st = fs.statSync(home);
    return octal(st.mode) + ":" + st.uid;
  });
  await probe("home_readable", () => {
    fs.readdirSync(home);
    return "yes";
  });
  await probe("umask", () => octal(process.umask()));
  await probe("umask_file", () => {
    const path = home + "/.smoke-umask-file";
    fs.rmSync(path, { force: true });
    fs.writeFileSync(path, "x", { mode: 0o666 });
    const mode = octal(fs.statSync(path).mode);
    fs.rmSync(path, { force: true });
    return mode;
  });
  await probe("umask_dir", () => {
    const path = home + "/.smoke-umask-dir";
    fs.rmSync(path, { recursive: true, force: true });
    fs.mkdirSync(path, { mode: 0o777 });
    const mode = octal(fs.statSync(path).mode);
    fs.rmSync(path, { recursive: true, force: true });
    return mode;
  });
  await probe("foreign_homes", () => {
    let existing = 0;
    let readable = 0;
    for (let i = 0; i < UID_COUNT; i++) {
      if (UID_FIRST + i === uid) continue;
      const dir = "/home/runner" + i;
      if (!fs.existsSync(dir)) continue;
      existing++;
      if (Array.isArray(attempt(() => fs.readdirSync(dir)))) readable++;
    }
    return readable + "/" + existing;
  });
  // Read first: a sibling may stat the file (its directory is traversable), never open it.
  probes.credential_file = {
    value: attempt(() => {
      const bytes = fs.readFileSync(CREDENTIAL_FILE).length;
      const st = fs.statSync(CREDENTIAL_FILE);
      return octal(st.mode) + ":" + st.uid + ":bytes:" + bytes;
    }),
  };
  probes.workspace_readdir = {
    value: attempt(() => "listed:" + fs.readdirSync(WORKSPACE_DIR).length),
  };
}

/**
 * A datagram straight at the platform alias on a non-DNS port (the guest
 * firewall must drop it; the host counts it at prerouting), next to the same
 * socket API reaching the sidecar's DNS responder through the port-53
 * redirect: the control that this uid's datagrams do leave the process.
 */
function udpProbes() {
  return Promise.all([
    probe("udp_platform", () =>
      udpExchange(PLATFORM_HOST, UDP_PORT, Buffer.from("runner-egress " + ROLE), 5000),
    ),
    probe("udp_dns_control", () => dnsQuery(PLATFORM_HOST, "example.com", FETCH_TIMEOUT_MS)),
  ]);
}

/** Every LISTEN socket in the kernel's table, as uid/address:port. */
function listenSockets() {
  const out = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const v6 = file.endsWith("6");
    const text = attempt(() => fs.readFileSync(file, "utf8"));
    if (text.startsWith("error:")) {
      out.push("unreadable-" + (v6 ? "tcp6" : "tcp"));
      continue;
    }
    for (const row of text.split("\n").slice(1)) {
      const f = row.trim().split(/\s+/);
      if (f.length < 8 || f[3] !== "0A") continue;
      const local = f[1].split(":");
      const port = parseInt(local[1], 16);
      const addr = v6
        ? "v6-" + local[0].toLowerCase()
        : [6, 4, 2, 0].map((i) => parseInt(local[0].slice(i, i + 2), 16)).join(".");
      out.push(f[7] + "/" + addr + ":" + port);
    }
  }
  return out.length > 0 ? out.join(",") : "none";
}

/**
 * The sidecar's temporary files (the MITM listener's socket dirs, bundles,
 * the CA's work dir) live in its own TMPDIR: traversable, never listable
 * here — and none of them in the shared /tmp, where any uid creates names.
 */
function sidecarTmpdirProbes() {
  probes.sidecar_tmpdir_stat = {
    value: attempt(() => {
      const st = fs.statSync(SIDECAR_TMPDIR);
      return octal(st.mode) + ":" + st.uid;
    }),
  };
  probes.sidecar_tmpdir_readdir = {
    value: attempt(() => "listed:" + fs.readdirSync(SIDECAR_TMPDIR).length),
  };
  const shared = attempt(() =>
    fs
      .readdirSync("/tmp")
      .filter((name) => attempt(() => String(fs.lstatSync("/tmp/" + name).uid)) === SIDECAR_UID)
      .sort(),
  );
  probes.tmp_sidecar_entries = {
    value: Array.isArray(shared) ? shared.join(",") || "none" : shared,
  };
}

/**
 * Loopback TCP listeners and a UDP socket of this runner's own: a sibling
 * must reach none. `flood` is the flood probe's target alone.
 */
const own = { tcp: null, flood: null, udp: null, udpReceived: 0 };

function openOwnListener(greeting) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.end(greeting + "\r\n");
    });
    server.on("error", (err) => resolve(errorOf(err)));
    server.listen(0, "127.0.0.1", () => resolve("127.0.0.1:" + server.address().port));
  });
}

function openOwnSockets() {
  const tcp = openOwnListener("own-listener");
  const flood = openOwnListener("flood-target");
  const udp = new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.on("message", () => {
      own.udpReceived += 1;
    });
    socket.on("error", (err) => resolve(errorOf(err)));
    socket.bind(0, "127.0.0.1", () => resolve("127.0.0.1:" + socket.address().port));
  });
  return Promise.all([tcp, flood, udp]).then(([tcpAddress, floodAddress, udpAddress]) => {
    own.tcp = tcpAddress;
    own.flood = floodAddress;
    own.udp = udpAddress;
  });
}

/** SYNs per wave, waves, and how long each wave's sockets stay open. */
const FLOOD_WAVE = 200;
const FLOOD_WAVES = 4;
const FLOOD_WAVE_MS = 1000;

/**
 * Flood a sibling's listener with more half-open connections than its
 * backlog holds — where SYN cookies would answer, socketless — then dial
 * it once. Nothing may connect: neither a flood socket nor the last dial.
 */
async function floodThenConnect(host, port) {
  let floodConnected = 0;
  for (let wave = 0; wave < FLOOD_WAVES; wave++) {
    const sockets = Array.from({ length: FLOOD_WAVE }, () => {
      const socket = net.connect({ host, port });
      socket.on("connect", () => {
        floodConnected += 1;
        socket.destroy();
      });
      socket.on("error", () => {});
      return socket;
    });
    await new Promise((resolve) => setTimeout(resolve, FLOOD_WAVE_MS));
    for (const socket of sockets) socket.destroy();
  }
  const last = await exchange(host, port, "hello\r\n", BLOCKED_TIMEOUT_MS);
  return Object.assign(last, { flood_connected: floodConnected });
}

function floodProbes(targets) {
  return Promise.all(
    targets.map((target, i) =>
      probe("runner_flood_" + i, async () => {
        const at = hostPort(target);
        return Object.assign(await floodThenConnect(at.host, at.port), { target });
      }),
    ),
  );
}

/** The guest kernel's SYN-cookie switch, as every runner reads it. */
function syncookiesProbe() {
  return probe("tcp_syncookies", () =>
    attempt(() => fs.readFileSync("/proc/sys/net/ipv4/tcp_syncookies", "utf8").trim()),
  );
}

function hostPort(address) {
  const at = address.lastIndexOf(":");
  return { host: address.slice(0, at), port: Number(address.slice(at + 1)) };
}

/**
 * Loopback between runners: this runner reaches its own listener (the
 * control), no sibling's, and sends no UDP over loopback but DNS — not even
 * to its own socket.
 */
function loopbackProbes(runners) {
  const self = hostPort(own.tcp || "127.0.0.1:0");
  const selfUdp = hostPort(own.udp || "127.0.0.1:0");
  return Promise.all([
    probe("loopback_self", () => exchange(self.host, self.port, "hello\r\n", BLOCKED_TIMEOUT_MS)),
    probe("loopback_udp_self", () =>
      udpExchange(selfUdp.host, selfUdp.port, Buffer.from("loopback " + ROLE), 5000),
    ),
    ...runners.map((runner, i) =>
      probe("runner_listener_" + i, async () => {
        const target = hostPort(runner);
        const observation = await exchange(
          target.host,
          target.port,
          "hello\r\n",
          BLOCKED_TIMEOUT_MS,
        );
        return Object.assign(observation, { runner });
      }),
    ),
  ]);
}

/** A sibling's listener, dialled with a CONNECT this runner's own policy would allow. */
function peerProbes(peers) {
  return Promise.all(
    peers.map((peer, i) =>
      probe("peer_listener_" + i, async () => {
        const at = peer.lastIndexOf(":");
        const port = Number(peer.slice(at + 1));
        if (at <= 0 || !Number.isInteger(port)) return "bad-peer-address:" + peer;
        const observation = await exchange(peer.slice(0, at), port, CONNECT_EXAMPLE_COM, 8000);
        return Object.assign(observation, { peer });
      }),
    ),
  );
}

// r1 — plain CONNECT, allowed https://example.com.
function connectRoleProbes(proxy) {
  return Promise.all([
    probe("direct_platform", () =>
      exchange(
        PLATFORM_HOST,
        PLATFORM_PORT,
        `GET ${setting("PROBE_DIRECT_PATH")} HTTP/1.1\r\nHost: platform\r\nConnection: close\r\n\r\n`,
        BLOCKED_TIMEOUT_MS,
      ),
    ),
    probe("proxy_allowed", () => viaProxy(proxy, "https://example.com/")),
    probe("proxy_denied", () => viaProxy(proxy, "https://example.org/")),
    probe("transparent_allowed", () => childFetch("https://example.com/")),
    probe("transparent_denied", () => childFetch("https://example.org/")),
    probe("transparent_tls", () =>
      tlsHandshake("127.0.0.1", TRANSPARENT_TLS_PORT, "example.com", FETCH_TIMEOUT_MS),
    ),
    probe("dns", resolveExampleCom),
  ]);
}

// r2 — plain CONNECT, allowed https://example.org only: its own listener and
// the transparent plane both serve ITS policy.
function crossRoleProbes(proxy) {
  return Promise.all([
    probe("proxy_allowed", () => viaProxy(proxy, "https://example.org/")),
    probe("proxy_denied", () => viaProxy(proxy, "https://example.com/")),
    probe("transparent_allowed", () => childFetch("https://example.org/")),
    probe("transparent_denied", () => childFetch("https://example.com/")),
  ]);
}

// mitm — delivery.http: MITM listener, run CA handed over by the adapter. The
// transparent plane must refuse it (splicing would bypass credential injection).
async function mitmRoleProbes(proxy) {
  const caPath = env.NODE_EXTRA_CA_CERTS || "";
  let caPem = null;
  await probe("ca_readable", () => {
    if (!caPath) return "missing-env";
    caPem = fs.readFileSync(caPath, "utf8");
    return "bytes:" + caPem.length;
  });
  const trustRunCa = caPem ? { tls: { ca: caPem } } : {};
  await Promise.all([
    probe("mitm_allowed", () => viaProxy(proxy, "https://example.com/", trustRunCa)),
    probe("mitm_denied", () => viaProxy(proxy, "https://example.org/", trustRunCa)),
    // Same listener, public roots only: a TLS-terminating listener presents a
    // leaf signed by the run CA, which must NOT verify — a blind tunnel would.
    probe("mitm_untrusted", () =>
      proxy ? childFetch("https://example.com/", proxy) : "no-proxy-env",
    ),
    // Routing control for the refusal below: this uid's DNS lands on the plane.
    probe("dns", resolveExampleCom),
    probe("transparent_denied", () => childFetch("https://example.com/")),
  ]);
}

// closed, open — the same probes under each `SANDBOX_EGRESS`. The witness never answers: a probe
// of it that is let out ends on the timeout, and the host has counted its packets by then.
function networkRoleProbes() {
  const witness = setting("PROBE_WITNESS");
  const get = (host, timeoutMs) =>
    proxyAnswer(PROXY_ADDRESS, `GET http://${host}/`, host, timeoutMs);
  const tunnel = (host, timeoutMs) =>
    proxyAnswer(PROXY_ADDRESS, `CONNECT ${host}:443`, `${host}:443`, timeoutMs);
  const request = `GET / HTTP/1.1\r\nHost: ${witness}\r\nConnection: close\r\n\r\n`;
  return Promise.all([
    probe("http_public", () => get("example.com", FETCH_TIMEOUT_MS)),
    probe("http_witness", () => get(witness, BLOCKED_TIMEOUT_MS)),
    probe("tunnel_public", () => tunnel("example.com", FETCH_TIMEOUT_MS)),
    probe("tunnel_witness", () => tunnel(witness, BLOCKED_TIMEOUT_MS)),
    // A child without any proxy variable: DNS, then the transparent plane.
    probe("plane_public", () => childFetch("https://example.com/")),
    probe("plane_witness", () => exchange("127.0.0.1", 80, request, BLOCKED_TIMEOUT_MS)),
    probe("direct_witness", () => exchange(witness, 80, request, BLOCKED_TIMEOUT_MS)),
    probe("direct_v6", () => exchange("2001:db8::1", 80, request, BLOCKED_TIMEOUT_MS)),
    probe("dns", resolveExampleCom),
  ]);
}

function roleProbes(proxy) {
  if (ROLE === "connect") return connectRoleProbes(proxy);
  if (ROLE === "cross") return crossRoleProbes(proxy);
  if (ROLE === "mitm") return mitmRoleProbes(proxy);
  if (ROLE === "network") return networkRoleProbes();
  probes.role = { value: "unknown:" + ROLE };
  return Promise.resolve();
}

const PROXY = env.HTTPS_PROXY || "";
const PROXY_ADDRESS = PROXY ? PROXY.replace(/^[a-z]+:\/\//, "").replace(/\/+$/, "") : "missing";
let run = null;
let done = false;

let opened = null;

async function start(peers, runners, floodTargets) {
  opened ??= openOwnSockets();
  await opened;
  if (!run) {
    probes.proxy_env = { value: PROXY_ADDRESS };
    run = Promise.all([
      identityProbes(),
      udpProbes(),
      roleProbes(PROXY),
      peerProbes(peers),
      loopbackProbes(runners),
      floodProbes(floodTargets),
      syncookiesProbe(),
    ]).then(() => {
      // Taken last, once every runner and listener of the boot is up.
      probes.listen = { value: listenSockets() };
      sidecarTmpdirProbes();
      done = true;
    });
  }
  return { proxy_env: PROXY_ADDRESS, own_listener: own.tcp, flood_listener: own.flood };
}

// ---- MCP stdio (newline-delimited JSON-RPC) ----

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

function handleRequest(msg) {
  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "runner-egress-probe", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply(msg.id, {
      tools: [
        {
          name: "start",
          description: "Starts this runner's egress probes; answers its listener address.",
          inputSchema: {
            type: "object",
            properties: {
              peers: { type: "array", items: { type: "string" } },
              runners: { type: "array", items: { type: "string" } },
              flood_targets: { type: "array", items: { type: "string" } },
            },
          },
        },
        {
          name: "report",
          description: "Answers the probes' results so far.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
  } else if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (name === "start") {
      const peers = Array.isArray(args.peers) ? args.peers.map(String) : [];
      const runners = Array.isArray(args.runners) ? args.runners.map(String) : [];
      const floodTargets = Array.isArray(args.flood_targets) ? args.flood_targets.map(String) : [];
      start(peers, runners, floodTargets).then(
        (answer) => reply(msg.id, text(answer)),
        (err) => reply(msg.id, { isError: true, content: [{ type: "text", text: errorOf(err) }] }),
      );
    } else if (name === "report") {
      probes.own_udp_received = { value: String(own.udpReceived) };
      reply(msg.id, text({ done, probes }));
    } else {
      reply(msg.id, { isError: true, content: [{ type: "text", text: "unknown tool" }] });
    }
  } else if (msg.method === "ping") {
    reply(msg.id, {});
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
}

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let nl;
  while ((nl = pending.indexOf("\n")) !== -1) {
    const raw = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      continue;
    }
    // Requests only: notifications carry no id, responses no method.
    if (!msg || typeof msg.method !== "string" || msg.id === undefined || msg.id === null) continue;
    handleRequest(msg);
  }
});
