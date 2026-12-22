// SPDX-License-Identifier: Apache-2.0

/**
 * The guest has one role: the sidecar. These tests pin what the supervisor
 * starts and as whom — the sidecar on its own uid, outside the runner pool,
 * with exactly the `workspace` group — and that nothing in the guest
 * sources or the rootfs build starts an agent.
 */

import { describe, it, expect } from "bun:test";
import { dirname, join } from "node:path";
import { SIDECAR_SIGTERM_GRACE_SECONDS } from "@appstrate/core/sidecar-types";
import {
  setprivArgs,
  sidecarLaunch,
  SIDECAR_DIRS,
  SIDECAR_STOP_GRACE_MS,
} from "../../guest/supervisor.ts";
import {
  GUEST_RUNNER_UID_COUNT,
  GUEST_RUNNER_UID_FIRST,
  GUEST_RUNNER_UIDS,
  GUEST_SIDECAR_UID,
  GUEST_WORKSPACE_GID,
} from "../../guest/firewall.ts";
import { STOP_GRACE_SECONDS } from "../../orchestrator.ts";
import type { GuestConfig } from "../../guest/guest-config.ts";

const MODULE_DIR = join(import.meta.dir, "..", "..");
const read = (...path: string[]) => Bun.file(join(MODULE_DIR, ...path)).text();

const CONFIG: GuestConfig = {
  sandbox_id: "run_1",
  credentials: { source: "inline" },
  network: { platform_ip: "10.231.255.1", platform_port: 3000, host_ip: "10.231.0.1" },
  sidecar: { env: { PORT: "8080", RUN_TOKEN: "t" } },
};

describe("guest supervisor", () => {
  it("drops the sidecar to its own uid with exactly the workspace group", () => {
    const { argv } = sidecarLaunch(CONFIG);
    expect(argv[0]).toBe("setpriv");
    expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["/usr/local/bin/sidecar"]);
    expect(argv).toEqual([
      "setpriv",
      "--reuid",
      GUEST_SIDECAR_UID,
      "--regid",
      GUEST_SIDECAR_UID,
      "--groups",
      GUEST_WORKSPACE_GID,
      "--inh-caps",
      "+net_bind_service,+kill",
      "--ambient-caps",
      "+net_bind_service,+kill",
      "--",
      "/usr/local/bin/sidecar",
    ]);
  });

  it("keeps the sidecar's uid outside the runner pool", () => {
    const uid = Number(GUEST_SIDECAR_UID);
    expect(
      uid < GUEST_RUNNER_UID_FIRST || uid >= GUEST_RUNNER_UID_FIRST + GUEST_RUNNER_UID_COUNT,
    ).toBe(true);
  });

  it("hands the sidecar its launch env plus the runner wrapper, pool and Python venvs", () => {
    expect(sidecarLaunch(CONFIG).env).toEqual({
      PORT: "8080",
      RUN_TOKEN: "t",
      APPSTRATE_RUNNER_EXEC: "/usr/local/bin/appstrate-runner-exec",
      APPSTRATE_RUNNER_UIDS: GUEST_RUNNER_UIDS,
      APPSTRATE_RUNNER_VENVS: "/opt/agent-venvs",
      HOME: "/run/appstrate-sidecar/home",
      TMPDIR: "/run/appstrate-sidecar/tmp",
    });
  });

  it("gives the sidecar a private HOME and a traverse-only TMPDIR, never the shared /tmp", () => {
    const launch = sidecarLaunch(CONFIG);
    expect(launch.cwd).toBe("/run/appstrate-sidecar/home");
    expect(launch.env.HOME).toBe("/run/appstrate-sidecar/home");
    expect(launch.env.TMPDIR).toBe("/run/appstrate-sidecar/tmp");
    expect(SIDECAR_DIRS).toEqual([
      { path: "/run/appstrate-sidecar/home", mode: 0o700 },
      { path: "/run/appstrate-sidecar/tmp", mode: 0o711 },
      { path: "/run/secrets", mode: 0o711 },
    ]);
    for (const { path } of SIDECAR_DIRS) expect(path).not.toStartWith("/tmp");
  });

  // `/run` is root's: without this directory the sidecar cannot write the key where the SSH server
  // reads it.
  it("lets the sidecar write the credential file @appstrate/ssh declares", async () => {
    const root = join(MODULE_DIR, "..", "..", "..", "..", "..");
    const glob = new Bun.Glob("scripts/system-packages/integration-ssh-*/manifest.json");
    const declared: string[] = [];
    for await (const path of glob.scan(root)) {
      const manifest = await Bun.file(join(root, path)).json();
      declared.push(...Object.keys(manifest.auths.primary.delivery.files));
    }
    const dirs: string[] = SIDECAR_DIRS.map((dir) => dir.path);
    expect(declared).not.toBeEmpty();
    for (const path of declared) expect(dirs).toContain(dirname(path));
  });

  it("sets the shared-/tmp protections before anything but PID 1 runs, failing closed", async () => {
    const init = await read("guest", "init.sh");
    expect(init).toContain(
      "for setting in protected_symlinks=1 protected_hardlinks=1 protected_regular=2 protected_fifos=2; do",
    );
    const loop = init.slice(init.indexOf("for setting in protected_symlinks"));
    expect(loop.slice(0, loop.indexOf("done"))).toContain("vm_exit");
    expect(init.indexOf("for setting in protected_symlinks")).toBeLessThan(
      init.indexOf("/usr/local/bin/bun run /runtime/guest/supervisor.js"),
    );
  });

  it("turns SYN cookies off before the supervisor runs, failing closed", async () => {
    const init = await read("guest", "init.sh");
    const block = init.slice(init.indexOf("if ! echo 0 > /proc/sys/net/ipv4/tcp_syncookies; then"));
    expect(block).not.toBe(init);
    expect(block.slice(0, block.indexOf("fi"))).toContain("vm_exit");
    expect(init.indexOf("tcp_syncookies")).toBeLessThan(
      init.indexOf("/usr/local/bin/bun run /runtime/guest/supervisor.js"),
    );
  });

  it("links /dev/fd and the standard streams once /proc and /dev are mounted, never halting the boot", async () => {
    const init = await read("guest", "init.sh");
    const start = init.indexOf("for link in fd=fd stdin=fd/0 stdout=fd/1 stderr=fd/2; do");
    expect(start).toBeGreaterThan(init.indexOf("mount -t proc "));
    expect(start).toBeGreaterThan(init.indexOf("mount -t devtmpfs"));
    const loop = init.slice(start, init.indexOf("done", start));
    expect(loop).toContain("|| log");
    expect(loop).not.toContain("vm_exit");
  });

  it("strips setuid, setgid and file capabilities from the rootfs, failing the build on error, and asserts the result", async () => {
    const dockerfile = await read("scripts", "Dockerfile.rootfs");
    const strip =
      "RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + \\\n && python3 /tmp/file-caps.py strip\n";
    expect(dockerfile).toContain(strip);
    // No swallowed failure anywhere in the image.
    expect(dockerfile).not.toContain("|| true");
    expect(dockerfile).not.toContain("2>/dev/null");
    const wrapper = dockerfile.indexOf("chmod 4750 /usr/local/bin/appstrate-runner-exec");
    const selfTest = dockerfile.indexOf(
      'RUN test "$(find / -xdev -perm /6000 -type f)" = /usr/local/bin/appstrate-runner-exec \\\n' +
        " && python3 /tmp/file-caps.py check",
    );
    expect(dockerfile.indexOf(strip)).toBeLessThan(wrapper);
    expect(selfTest).toBeGreaterThan(wrapper);
  });

  it("clears every supplementary group when none is given", () => {
    expect(setprivArgs("1234", [], [])).toEqual([
      "--reuid",
      "1234",
      "--regid",
      "1234",
      "--clear-groups",
    ]);
  });

  it("gives the sidecar a stop grace above its drain and below the host's", () => {
    expect(SIDECAR_STOP_GRACE_MS).toBeGreaterThan(SIDECAR_SIGTERM_GRACE_SECONDS * 1000);
    // The guest also needs time to power off after the sidecar is gone.
    expect(STOP_GRACE_SECONDS * 1000).toBeGreaterThanOrEqual(SIDECAR_STOP_GRACE_MS + 2000);
  });

  it("starts no agent: no agent user, entrypoint or env anywhere in the guest or its rootfs", async () => {
    const sources = await Promise.all([
      read("guest", "supervisor.ts"),
      read("guest", "init.sh"),
      read("guest", "guest-config.ts"),
      read("guest", "firewall.ts"),
      read("scripts", "Dockerfile.rootfs"),
      read("scripts", "build-rootfs.sh"),
    ]);
    for (const source of sources) {
      expect(source).not.toMatch(
        /agent_env|agent\.env|launcher\.js|entrypoint\.js|\bpi workspace\b|GUEST_AGENT/,
      );
    }
  });
});
