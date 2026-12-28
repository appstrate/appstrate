// SPDX-License-Identifier: Apache-2.0

/**
 * The guest firewall tells a runner's DNS lookup from the sidecar's when both
 * leave from one source port, on a real kernel: the generated ruleset in a
 * network namespace, no microVM and no KVM.
 *
 * In the guest the two share a source address and a resolver, so the source
 * port alone makes their flows different, and the kernel hands a freed port
 * out again while conntrack still holds the flow that used it. Left to chance
 * that is rare; here both lookups are given the same port.
 *
 * Requires root (namespaces, nftables, the two uids):
 *   sudo env "PATH=$PATH" bun run apps/api/src/modules/firecracker/scripts/dev/guest-dns-netns.ts
 */

import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildGuestFirewallScript,
  GUEST_RUNNER_UID_FIRST,
  GUEST_SIDECAR_UID,
} from "../../guest/firewall.ts";
import { createHostExec } from "../../host-net.ts";

const GUEST_NS = `fcdns-guest-${process.pid}`;
const RESOLVER_NS = `fcdns-resolver-${process.pid}`;
const HOST_IP = "10.231.0.5";
const GUEST_IP = "10.231.0.6";
/** The guest's first resolver (init.sh), held by the resolver namespace. */
const RESOLVER = "1.1.1.1";
/** What the resolver answers, and what the sidecar's responder does. */
const PUBLIC_ANSWER = "93.184.215.14";
const PLANE_ANSWER = "127.0.0.1";
const RUNNER_UID = String(GUEST_RUNNER_UID_FIRST);

const RESPONDER_MODULE = resolve(
  import.meta.dir,
  "../../../../../../../sandbox/sidecar/integration-dns-responder.ts",
);

const { run } = createHostExec();

/** The sidecar's own responder, in `ns`. `stop` answers every name it was asked. */
async function startResponder(ns: string, host: string, answerIpv4: string) {
  const code = `
    const { createIntegrationDnsResponder } = await import(${JSON.stringify(RESPONDER_MODULE)});
    await createIntegrationDnsResponder({
      host: ${JSON.stringify(host)},
      answerIpv4: ${JSON.stringify(answerIpv4)},
      onEvent: (event) => console.log(event.name),
    }).ready;
    console.log("ready");`;
  const child = Bun.spawn(["ip", "netns", "exec", ns, process.execPath, "-e", code], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const names: string[] = [];
  const ready = Promise.withResolvers<void>();
  const drained = (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of child.stdout) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "ready") ready.resolve();
        else names.push(line);
      }
    }
    ready.reject(new Error(`the responder on ${host} exited`));
  })();
  await ready.promise;
  const stop = async () => {
    child.kill();
    await drained;
    return names;
  };
  return { stop };
}

/** Runs in the client process: one A query from a fixed source port, its answer on stdout. */
async function lookupMain() {
  const dgram = await import("node:dgram");
  const { LOOKUP_PORT, LOOKUP_NAME = "", LOOKUP_RESOLVER } = process.env;
  const header = Buffer.from([0x42, 0x42, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  const labels = LOOKUP_NAME.split(".").map((l) => Buffer.from([l.length, ...Buffer.from(l)]));
  const socket = dgram.createSocket("udp4");
  const settle = (answer: string) => {
    console.log(answer);
    process.exit(0);
  };
  setTimeout(() => settle("timeout"), 3000);
  socket.on("error", (err: NodeJS.ErrnoException) => settle(`error:${err.code}`));
  socket.on("message", (msg) => settle([...msg.subarray(-4)].join(".")));
  socket.bind(Number(LOOKUP_PORT), () =>
    socket.connect(53, LOOKUP_RESOLVER, () =>
      socket.send(Buffer.concat([header, ...labels, Buffer.from([0, 0, 1, 0, 1])])),
    ),
  );
}

async function main(): Promise<string[]> {
  const failures: string[] = [];
  // The checkout and bun itself may sit under a home no other uid can enter.
  const dir = await mkdtemp(join(tmpdir(), "fcdns-"));
  const responders: { stop: () => Promise<string[]> }[] = [];
  try {
    const bun = join(dir, "bun");
    await copyFile(process.execPath, bun);
    await chmod(dir, 0o755);
    await chmod(bun, 0o755);

    const inGuest = (...cmd: string[]) => run(["ip", "-n", GUEST_NS, ...cmd]);
    const inResolver = (...cmd: string[]) => run(["ip", "-n", RESOLVER_NS, ...cmd]);
    await run(["ip", "netns", "add", GUEST_NS]);
    await run(["ip", "netns", "add", RESOLVER_NS]);
    await inGuest(..."link add eth0 type veth peer name up0 netns".split(" "), RESOLVER_NS);
    await inGuest("addr", "add", `${GUEST_IP}/30`, "dev", "eth0");
    await inGuest("link", "set", "eth0", "up");
    await inGuest("link", "set", "lo", "up");
    await inResolver("addr", "add", `${HOST_IP}/30`, "dev", "up0");
    await inResolver("addr", "add", `${RESOLVER}/32`, "dev", "lo");
    await inResolver("link", "set", "up0", "up");
    await inResolver("link", "set", "lo", "up");
    await inGuest("route", "add", "default", "via", HOST_IP);
    await run(["ip", "netns", "exec", GUEST_NS, "nft", "-f", "-"], {
      stdin: buildGuestFirewallScript({
        platform_ip: HOST_IP,
        platform_port: 3000,
        host_ip: HOST_IP,
      }),
    });

    const resolver = await startResponder(RESOLVER_NS, RESOLVER, PUBLIC_ANSWER);
    responders.push(resolver);
    responders.push(await startResponder(GUEST_NS, PLANE_ANSWER, PLANE_ANSWER));

    const lookup = async (who: "runner" | "sidecar", port: number) => {
      const uid = who === "runner" ? RUNNER_UID : GUEST_SIDECAR_UID;
      const out = await run([
        ...["ip", "netns", "exec", GUEST_NS],
        ...["setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups"],
        ...["env", "-i", `HOME=${dir}`, `LOOKUP_PORT=${port}`, `LOOKUP_NAME=${who}.example.com`],
        ...[`LOOKUP_RESOLVER=${RESOLVER}`, bun, "-e", `(${lookupMain.toString()})()`],
      ]);
      const answer = out.trim();
      const expected = who === "runner" ? PLANE_ANSWER : PUBLIC_ANSWER;
      console.log(`    ${who} from port ${port}: ${answer}`);
      if (answer !== expected) {
        failures.push(`the ${who}'s lookup from port ${port} got ${answer}, expected ${expected}`);
      }
    };

    console.log("==> each on a port of its own");
    await lookup("runner", 40000);
    await lookup("sidecar", 40001);
    console.log("==> the sidecar on the port a runner has just used");
    await lookup("runner", 40002);
    await lookup("sidecar", 40002);
    console.log("==> a runner on the port the sidecar has just used");
    await lookup("sidecar", 40003);
    await lookup("runner", 40003);

    const reached = (await resolver.stop()).join(" ");
    if (reached.includes("runner") || !reached.includes("sidecar")) {
      failures.push(`the resolver was asked for "${reached}", expected the sidecar's lookups only`);
    }
  } finally {
    for (const responder of responders) await responder.stop();
    for (const ns of [GUEST_NS, RESOLVER_NS]) await run(["ip", "netns", "del", ns]).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
  return failures;
}

const failures = await main();
for (const failure of failures) console.error(`GUEST DNS FAIL: ${failure}`);
if (failures.length === 0) console.log("the runners' DNS and the sidecar's stay apart");
process.exit(failures.length === 0 ? 0 : 1);
