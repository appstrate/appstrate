// SPDX-License-Identifier: Apache-2.0

// @run-tests docker — its last suite installs the key on real sshd builds.

/**
 * The SQL integration's `tunnel` auth: the platform mints the key the runner
 * opens its SSH tunnel with, and hands the user the block that installs it on
 * the SSH server, restricted to forwarding to the database's address and port.
 *
 * Pinned here through the same calls the connect routes make
 * (`provisionCredentials`, then `handoffStepsFor` on the bundle it persists):
 * which fields are refused before anything is minted, when a reconnect keeps the
 * key already installed and when it mints a new one, and that the blocks are
 * derived from the stored bundle alone. What the installed key can and cannot
 * do is pinned at the end, against real sshd builds in docker.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintPublicKey, publicKeyFromOpenSshPrivateKey } from "../../src/lib/openssh-key.ts";
import {
  handoffStepsFor,
  provisionCredentials,
  readProvisioning,
} from "../../src/services/connect/provisioning.ts";
import {
  _setSystemPackagesForTesting,
  type SystemPackageEntry,
} from "../../src/services/system-packages.ts";

const SQL_ID = "@appstrate/sql";
const TUNNEL = "tunnel";

/** Provisioning answers only for a loaded system package: this file loads its own id. */
let restoreRegistry: () => void;
beforeAll(() => {
  restoreRegistry = _setSystemPackagesForTesting(
    new Map([[SQL_ID, { packageId: SQL_ID } as SystemPackageEntry]]),
  );
});
afterAll(() => restoreRegistry());

const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPBj/sOdBfKkpuneRA7h6SaW8fRXZly/zo3c50YJVhE9";

/** What the form submits; the database is an address only the SSH server reaches. */
const base = {
  engine: "mysql",
  ssh_host: "bastion.example.test",
  ssh_port: "22",
  ssh_user: "appstrate",
  ssh_host_key: HOST_KEY,
  host: "127.0.0.1",
  port: "3306",
  database: "shop",
  username: "reader",
  password: "a-test-password",
};

const mint = (fields: Record<string, unknown>, existing: Record<string, unknown> | null = null) =>
  provisionCredentials(SQL_ID, TUNNEL, fields, existing) as Promise<Record<string, string>>;

const stepsOf = (credentials: Record<string, unknown>) =>
  handoffStepsFor(SQL_ID, TUNNEL, credentials);

/** The block to run now, and the one kept for the teardown: found by role, not by index. */
function shellOf(credentials: Record<string, unknown>, deferred: boolean): string {
  const step = stepsOf(credentials).find((s) => s.kind === "command" && !!s.deferred === deferred);
  if (!step || step.kind !== "command") throw new Error("no such step");
  return step.shell;
}

describe("the tunnel auth is provisioned", () => {
  it("mints the private key, and nothing else, for the tunnel auth only", () => {
    expect(readProvisioning(SQL_ID, TUNNEL)?.provides).toEqual([
      "private_key",
      "previous_ssh_user",
      "previous_public_key",
    ]);
    expect(readProvisioning(SQL_ID, "direct")).toBeNull();
  });

  it("stores the key with the fields the blocks are rendered from, and no field it was not given", async () => {
    const minted = await mint({ ...base });
    expect(publicKeyFromOpenSshPrivateKey(minted.private_key!)).toMatch(/^ssh-ed25519 /);
    expect(minted).toEqual({
      private_key: minted.private_key!,
      ssh_host: "bastion.example.test",
      ssh_port: "22",
      ssh_user: "appstrate",
      host: "127.0.0.1",
      port: "3306",
      ssh_host_key: HOST_KEY,
      // Always written, so a submitted value never survives into the bundle.
      previous_ssh_user: "",
      previous_public_key: "",
    });
  });
});

describe("the tunnel's fields, refused before anything is minted", () => {
  it.each(["127.0.0.1", "10.1.2.3", "169.254.169.254", "localhost"])(
    "refuses %s as the SSH server, which the runner could not reach",
    async (ssh_host) => {
      await expect(mint({ ...base, ssh_host })).rejects.toThrow(/runs cannot reach this host/);
    },
  );

  it.each(["127.0.0.1", "10.0.0.5", "db.internal", "localhost"])(
    "accepts %s as the database, which only the SSH server reaches",
    async (host) => {
      expect((await mint({ ...base, host })).host).toBe(host);
    },
  );

  it.each([
    '127.0.0.1",command="sh',
    "db host",
    "db.example.test:3306",
    "::1",
    "-db",
    "db'",
    "$(id)",
    "",
  ])("refuses %p as the database's host, written into the key's options", async (host) => {
    await expect(mint({ ...base, host })).rejects.toThrow(/`host`/);
  });

  it.each(["0", "65536", "033", "3306,", "33 06", "", "abc"])(
    "refuses %p as the database's port",
    async (port) => {
      await expect(mint({ ...base, port })).rejects.toThrow(/`port`/);
    },
  );

  it.each(["root; rm -rf /", "App", "$(whoami)", "a b"])(
    "refuses %p as the SSH account",
    async (ssh_user) => {
      await expect(mint({ ...base, ssh_user })).rejects.toThrow(
        /`ssh_user` must be a Unix account name/,
      );
    },
  );

  it("refuses an SSH port out of range, and a missing host key", async () => {
    await expect(mint({ ...base, ssh_port: "70000" })).rejects.toThrow(
      /`ssh_port` must be a number between 1 and 65535/,
    );
    const { ssh_host_key: _dropped, ...noHostKey } = base;
    await expect(mint(noHostKey)).rejects.toThrow(/`ssh_host_key` is required/);
  });
});

describe("the tunnel's handoff", () => {
  it("installs, shows the pinned fingerprint, and keeps the removal block for later", async () => {
    const steps = stepsOf(await mint({ ...base }));
    expect(steps.map((s) => [s.id, s.kind === "command" && !!s.deferred])).toEqual([
      ["sql_tunnel_install", false],
      ["ssh_host_fingerprint", false],
      ["ssh_revoke", true],
    ]);
  });

  it("restricts the key to the database's address and port, exactly as typed", async () => {
    const minted = await mint({ ...base, host: "db.internal", port: "5432" });
    const install = shellOf(minted, false);
    const publicKey = publicKeyFromOpenSshPrivateKey(minted.private_key!);
    expect(install).toContain(
      `restrict,port-forwarding,permitopen="db.internal:5432",permitlisten="NONE:1",command="/bin/false" ${publicKey} appstrate`,
    );
  });

  it("says a reconnect that moves the key mints a new one, and to remove the old one first", async () => {
    const install = stepsOf(await mint({ ...base })).find((s) => s.id === "sql_tunnel_install");
    expect(install?.note).toMatch(/new key/);
    expect(install?.note).toMatch(/remove/);
  });

  it.each([
    ["a database host with a quote", { host: '127.0.0.1"' }],
    ["a database port that is not one", { port: "3306;id" }],
    ["an account that is not one", { ssh_user: "root;id" }],
    ["no host key", { ssh_host_key: "" }],
    ["no key", { private_key: "" }],
  ])("renders nothing from a stored bundle with %s", async (_label, tampered) => {
    // The stored bundle is untrusted at render time: never a block built around it.
    expect(stepsOf({ ...(await mint({ ...base })), ...tampered })).toEqual([]);
  });
});

/**
 * A reconnect keeps the installed key when it names the same SSH server,
 * account, database address and port: the line already on the server is the
 * one that works. Any of those changed and the installed line would forward
 * to the wrong place, or sit on another account: a new key, and a new block.
 */
describe("the tunnel's key on reconnect", () => {
  it("reuses the stored key when nothing it was installed for changed", async () => {
    const first = await mint({ ...base });
    const again = await mint({ ...base, password: "another-test-password" }, first);
    expect(again.private_key).toBe(first.private_key);
  });

  it.each([
    ["SSH account", { ssh_user: "deploy" }],
    ["database's address", { host: "10.0.0.5" }],
    ["database's port", { port: "3307" }],
    ["SSH port", { ssh_port: "2222" }],
  ])("mints a new key when the %s changes", async (_label, moved) => {
    const first = await mint({ ...base });
    const res = await mint({ ...base, ...moved }, first);
    expect(res.private_key).not.toBe(first.private_key);
    expect(shellOf(res, false)).not.toContain(publicKeyFromOpenSshPrivateKey(first.private_key!));
  });

  it("says a new key was generated, and gives the block that removes the previous one", async () => {
    const first = await mint({ ...base });
    const previous = publicKeyFromOpenSshPrivateKey(first.private_key!);
    const res = await mint({ ...base, host: "10.0.0.5" }, first);
    const steps = stepsOf(res);
    expect(steps.map((s) => [s.id, s.kind === "command" && !!s.deferred])).toEqual([
      ["sql_tunnel_install", false],
      ["ssh_host_fingerprint", false],
      ["sql_tunnel_previous_key", false],
      ["sql_tunnel_revoke_previous", false],
      ["ssh_revoke", true],
    ]);
    const shown = steps.find((s) => s.id === "sql_tunnel_previous_key");
    expect(shown?.kind === "value" ? shown.value : null).toBe(fingerprintPublicKey(previous));
    const removal = steps.find((s) => s.id === "sql_tunnel_revoke_previous");
    const shell = removal?.kind === "command" ? removal.shell : "";
    expect(shell).toContain(`su -s /bin/sh appstrate <<'APPSTRATE_SSH'`);
    expect(shell).toContain(`grep -vF '${previous.split(" ")[1]}'`);
  });

  it("removes the previous key as the account it was installed on", async () => {
    const first = await mint({ ...base });
    const res = await mint({ ...base, ssh_user: "deploy" }, first);
    const removal = stepsOf(res).find((s) => s.id === "sql_tunnel_revoke_previous");
    expect(removal?.kind === "command" ? removal.shell : "").toContain(
      `su -s /bin/sh appstrate <<'APPSTRATE_SSH'`,
    );
  });

  it("says nothing of a previous key when the reconnect keeps the key", async () => {
    const first = await mint({ ...base });
    const again = await mint({ ...base, password: "another-test-password" }, first);
    expect(stepsOf(again).map((s) => s.id)).toEqual([
      "sql_tunnel_install",
      "ssh_host_fingerprint",
      "ssh_revoke",
    ]);
  });

  it("drops a previous key a client submitted, and one tampered with in the bundle", async () => {
    const planted = {
      previous_ssh_user: "appstrate",
      previous_public_key: publicKeyFromOpenSshPrivateKey((await mint({ ...base })).private_key!),
    };
    const created = await mint({ ...base, ...planted });
    expect(created.previous_public_key).toBe("");
    const first = await mint({ ...base });
    const moved = await mint({ ...base, port: "3307" }, first);
    for (const tampered of [
      { previous_ssh_user: "root;id" },
      { previous_public_key: "ssh-ed25519 AAAA'; rm -rf /" },
    ]) {
      const ids = stepsOf({ ...moved, ...tampered }).map((s) => s.id);
      expect(ids).not.toContain("sql_tunnel_revoke_previous");
      expect(ids).toContain("sql_tunnel_install");
    }
  });
});

describe("the tunnel's install block, before it touches anything", () => {
  /** Runs the block with `bin` at the head of PATH, standing in for the server's commands. */
  async function runInstall(
    bin: Record<string, string>,
  ): Promise<{ code: number; stderr: string }> {
    const dir = await mkdtemp(join(tmpdir(), "sql-tunnel-bin-"));
    const account = {
      id: "echo 995",
      getent: 'echo "appstrate:x:995:995::/home/appstrate:/usr/sbin/nologin"',
    };
    for (const [name, body] of Object.entries({ ...account, ...bin })) {
      await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const proc = Bun.spawn(["sh", "-c", shellOf(await mint({ ...base }), false)], {
      env: { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    return { code, stderr };
  }

  it("refuses an sshd older than OpenSSH 7.8, which rejects permitlisten", async () => {
    const marker = join(await mkdtemp(join(tmpdir(), "sql-tunnel-su-")), "su-ran");
    const run = await runInstall({
      // As an sshd that does not know -V answers: its usage text, on stderr, failing.
      sshd: "echo 'sshd: illegal option -- V' >&2; echo 'OpenSSH_7.7p1, OpenSSL 1.1' >&2; exit 1",
      su: `touch ${marker}`,
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("OpenSSH 7.7 is older than 7.8");
    expect(existsSync(marker)).toBe(false);
  });

  /**
   * An sshd of OpenSSH 10.4 or later: `-T` names directives in mixed case.
   * `config` is what `-T` prints.
   */
  function sshd104(config: readonly string[]): string {
    return [
      'case "$*" in',
      '  *-V*) echo "OpenSSH_10.6p2, OpenSSL 3.5.9" >&2; exit 1 ;;',
      "esac",
      "cat <<'CONFIG'",
      ...config,
      "CONFIG",
    ].join("\n");
  }

  const CLOSED_104 = [
    "AllowTcpForwarding local",
    "AllowStreamLocalForwarding no",
    "DisableForwarding no",
    "PermitTunnel no",
    "PermitOpen any",
    "PermitListen any",
    "AuthorizedKeysFile .ssh/authorized_keys",
  ];

  it("reads an sshd that names its directives in mixed case, as OpenSSH 10.4 does", async () => {
    const marker = join(await mkdtemp(join(tmpdir(), "sql-tunnel-su-")), "su-ran");
    const run = await runInstall({
      sshd: sshd104([...CLOSED_104, "ForceCommand none"]),
      su: `cat >/dev/null; touch ${marker}`,
    });
    expect(run.stderr).not.toContain("The key was not installed");
    expect(run.code).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  it("names a ForceCommand an sshd of OpenSSH 10.4 or later reports in mixed case", async () => {
    const marker = join(await mkdtemp(join(tmpdir(), "sql-tunnel-su-")), "su-ran");
    const run = await runInstall({
      sshd: sshd104([...CLOSED_104, "ForceCommand /usr/bin/x"]),
      su: `cat >/dev/null; touch ${marker}`,
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("ForceCommand /usr/bin/x");
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ["/bin/sh", "/bin/sh"],
    ["a shell it cannot read", ""],
  ])("refuses an account with a login shell: %s", async (_label, shell) => {
    const marker = join(await mkdtemp(join(tmpdir(), "sql-tunnel-su-")), "su-ran");
    const run = await runInstall({
      getent: `echo "appstrate:x:995:995::/home/appstrate:${shell}"`,
      sshd: sshd104([...CLOSED_104, "ForceCommand none"]),
      su: `cat >/dev/null; touch ${marker}`,
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`appstrate has a login shell (${shell || "unknown"})`);
    expect(run.stderr).toContain("usermod -s ");
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses an account that does not exist, and says how to create it", async () => {
    const marker = join(await mkdtemp(join(tmpdir(), "sql-tunnel-su-")), "su-ran");
    const run = await runInstall({
      id: "exit 1",
      sshd: sshd104([...CLOSED_104, "ForceCommand none"]),
      su: `cat >/dev/null; touch ${marker}`,
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("the account appstrate does not exist. Create it");
    expect(existsSync(marker)).toBe(false);
  });

  it("warns when sshd does not read ~/.ssh/authorized_keys, where the key goes", async () => {
    const marker = join(await mkdtemp(join(tmpdir(), "sql-tunnel-su-")), "su-ran");
    const config = CLOSED_104.map((line) =>
      line.startsWith("AuthorizedKeysFile") ? "AuthorizedKeysFile /etc/ssh/keys/%u" : line,
    );
    const run = await runInstall({
      sshd: sshd104([...config, "ForceCommand none"]),
      su: `cat >/dev/null; touch ${marker}`,
    });
    expect(run.code).toBe(0);
    expect(run.stderr).toContain(
      "appstrate: WARNING: sshd does not read ~/.ssh/authorized_keys (AuthorizedKeysFile /etc/ssh/keys/%u)",
    );
  });

  it("refuses when sshd's configuration for the account cannot be read", async () => {
    const marker = join(await mkdtemp(join(tmpdir(), "sql-tunnel-su-")), "su-ran");
    const run = await runInstall({
      sshd: 'case "$1" in -V) echo "OpenSSH_9.6p1" >&2; exit 1 ;; *) exit 255 ;; esac',
      su: `touch ${marker}`,
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("could not read the configuration sshd applies to appstrate");
    expect(existsSync(marker)).toBe(false);
  });
});

// ─────────────────────── the install block, against a real sshd ───────────────────────

/**
 * What the block promises can only be checked against OpenSSH itself: the key
 * it installs forwards to the database's address and port and to nothing else,
 * runs no command and listens on no TCP port, on a stock sshd too, and the block
 * refuses an account with a shell and an sshd that would let the key run something. Each image below runs a throwaway
 * sshd in docker, built from a stock distribution; the block is pasted as root,
 * then every use is tried with the minted key from the host's ssh client. Socat
 * listeners stand in for the database, another port and a Unix socket.
 *
 * Gated like the other docker suites: `TEST_DOCKER=1` locally, always on in CI;
 * skipped when docker is not running. The images are built on first use (the
 * distribution's own OpenSSH package) and the containers are removed after.
 */
const dockerWanted = process.env.TEST_DOCKER === "1" || process.env.CI === "true";
const dockerEnabled =
  dockerWanted &&
  Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
if (dockerWanted && !dockerEnabled) {
  console.warn("sql tunnel: docker is not running, the sshd block is skipped");
}

/**
 * [title, base image, the OpenSSH release it ships, whether its sshd runs with
 * PAM]. A release ending in `+` is a floor: edge moves.
 */
const SSHD_IMAGES = [
  // From OpenSSH 10.4, `sshd -T` names its directives in mixed case.
  ["OpenSSH 10.4 or later (Alpine edge, no PAM)", "alpine:edge", "10.4+", false],
  ["OpenSSH 10.3 (Alpine 3.24, no PAM)", "alpine:3.24", "10.3", false],
  ["OpenSSH 9.2 (Debian 12, PAM)", "debian:bookworm-slim", "9.2", true],
  // The oldest release within reach above the 7.8 floor the block sets.
  ["OpenSSH 7.9 (Alpine 3.9, no PAM)", "alpine:3.9", "7.9", false],
] as const;

const DOCKERFILE = [
  "ARG BASE",
  "FROM ${BASE}",
  "RUN if command -v apk >/dev/null; then apk add --no-cache openssh-server openssh-keygen socat; \\",
  "    else apt-get update && apt-get install -y --no-install-recommends openssh-server socat \\",
  "    && rm -rf /var/lib/apt/lists/*; fi",
  "",
].join("\n");

/**
 * The container's own start: host keys, three accounts (a shell, none, none
 * with a locked password), the stand-ins, then nothing: sshd is started by the
 * test, once it has written the configuration under test.
 */
const SETUP = [
  "set -e",
  "ssh-keygen -A >/dev/null 2>&1",
  "mkdir -p /run/sshd",
  "nologin=$(command -v nologin)",
  'if command -v useradd >/dev/null; then add() { useradd -m -s "$2" "$1"; };',
  'else add() { adduser -D -s "$2" "$1"; }; fi',
  'add shelled /bin/sh; add noshell "$nologin"; add locked "$nologin"',
  "printf 'shelled:*\\nnoshell:*\\nlocked:!\\n' | chpasswd -e",
  "socat TCP-LISTEN:5432,bind=127.0.0.1,fork,reuseaddr SYSTEM:'echo DATABASE' &",
  "socat TCP-LISTEN:5433,bind=127.0.0.1,fork,reuseaddr SYSTEM:'echo OTHER' &",
  "socat UNIX-LISTEN:/tmp/db.sock,fork,mode=777 SYSTEM:'echo UNIX' &",
  "touch /tmp/ready",
  "exec tail -f /dev/null",
].join("\n");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string[], opts: { stdin?: string; timeout?: number } = {}): Run {
  const res = Bun.spawnSync(cmd, {
    stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin),
    stdout: "pipe",
    stderr: "pipe",
    ...(opts.timeout ? { timeout: opts.timeout } : {}),
  });
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
}

function must(cmd: string[], opts: { stdin?: string; timeout?: number } = {}): string {
  const res = run(cmd, opts);
  if (res.code !== 0) throw new Error(`${cmd.join(" ")} failed (${res.code}): ${res.stderr}`);
  return res.stdout;
}

/** An sshd configuration: global lines, then Match blocks. */
interface SshdVariant {
  global?: readonly string[];
  match?: readonly string[];
}

/** What a distribution ships, as far as forwarding goes: sshd's own defaults. */
const STOCK: SshdVariant = {};

/** As the block recommends: closed to what the key's options cannot close. */
const CLOSED: SshdVariant = {
  global: ["AllowTcpForwarding local", "AllowStreamLocalForwarding no"],
};

describe.skipIf(!dockerEnabled).each(SSHD_IMAGES.map((c) => [c[0], c] as const))(
  "the tunnel's install block against %s",
  (_title, [, image, release, pam]) => {
    const tag = `appstrate-test-sql-tunnel-sshd:${image.replace(/[^a-z0-9.]+/g, "-")}`;
    const name = `appstrate-sql-tunnel-test-${process.pid}-${image.replace(/[^a-z0-9]+/g, "-")}`;
    let port = 0;
    let hostKey = "";
    let dir = "";
    /** The server's host key, pinned for the client as the runner pins it. */
    let knownHosts = "";
    /** The server's fingerprint, as its own ssh-keygen reads it. */
    let fingerprint = "";
    /** Lines this sshd accepts beyond the shared ones (PAM, no penalties on refusals). */
    let extra: string[] = [];

    const inContainer = (script: string, opts: { stdin?: string } = {}) =>
      run(
        ["docker", "exec", ...(opts.stdin === undefined ? [] : ["-i"]), name, "sh", "-c", script],
        opts,
      );
    const exists = (path: string) => inContainer(`test -e ${path}`).code === 0;

    /** Writes the configuration, restarts sshd on it, and waits until it answers. */
    function configure(variant: SshdVariant): void {
      const config = [
        "Port 22",
        "HostKey /etc/ssh/ssh_host_ed25519_key",
        "AuthorizedKeysFile .ssh/authorized_keys",
        "PasswordAuthentication no",
        "PidFile /tmp/sshd.pid",
        "Subsystem sftp internal-sftp",
        ...extra,
        ...(variant.global ?? []),
        ...(variant.match ?? []),
        "",
      ].join("\n");
      const restart = [
        "set -e",
        "cat > /etc/ssh/sshd_config",
        "$(command -v sshd) -t",
        'if [ -f /tmp/sshd.pid ]; then pid=$(cat /tmp/sshd.pid); kill "$pid";',
        '  i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt 50 ]; do i=$((i+1)); sleep 0.1; done; fi',
        "$(command -v sshd) -E /tmp/sshd.log",
      ].join("\n");
      const res = inContainer(restart, { stdin: config });
      if (res.code !== 0) throw new Error(`sshd did not take the configuration: ${res.stderr}`);
      for (let i = 0; i < 50; i++) {
        if (run(["ssh-keyscan", "-T", "2", "-p", String(port), "127.0.0.1"]).stdout.trim()) return;
        Bun.sleepSync(100);
      }
      throw new Error(`sshd did not answer: ${inContainer("cat /tmp/sshd.log").stdout}`);
    }

    /** The minted bundle for `user`, its key written where the client reads it. */
    async function provision(user: string, database = { host: "127.0.0.1", port: "5432" }) {
      const minted = await mint({ ...base, ssh_user: user, ssh_host_key: hostKey, ...database });
      const keyFile = join(dir, `${user}-${minted.port}.key`);
      await writeFile(keyFile, minted.private_key!, { mode: 0o600 });
      return { minted, keyFile };
    }

    /** Pastes a block into a root shell on the server. */
    const paste = (block: string) => inContainer(block);

    /** The host's ssh client, with this key only and none of the user's configuration. */
    function ssh(
      keyFile: string,
      user: string,
      args: readonly string[],
      opts: { stdin?: string; timeout?: number; command?: string } = {},
    ): Run {
      return run(
        [
          "ssh",
          "-F",
          "/dev/null",
          "-i",
          keyFile,
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "IdentityAgent=none",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          `UserKnownHostsFile=${knownHosts}`,
          "-o",
          "LogLevel=ERROR",
          "-o",
          "ConnectTimeout=5",
          "-p",
          String(port),
          ...args,
          `${user}@127.0.0.1`,
          ...(opts.command === undefined ? [] : [opts.command]),
        ],
        { stdin: opts.stdin ?? "", timeout: opts.timeout ?? 15_000 },
      );
    }

    /** What a forward to `target` returned: the stand-in's word, or nothing. */
    const forward = (keyFile: string, user: string, target: string) =>
      ssh(keyFile, user, ["-W", target]);

    /** Whether sshd let the key listen: refused, ssh exits 255 at once; accepted, it holds. */
    const listens = (keyFile: string, user: string, spec: string) =>
      ssh(keyFile, user, ["-N", "-o", "ExitOnForwardFailure=yes", "-R", spec], {
        timeout: 4_000,
      }).code !== 255;

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "sql-tunnel-sshd-"));
      must(["docker", "build", "-q", "-t", tag, "--build-arg", `BASE=${image}`, "-"], {
        stdin: DOCKERFILE,
        timeout: 600_000,
      });
      must([
        "docker",
        "run",
        "-d",
        "--rm",
        // An init as PID 1 reaps the sshd a restart stops, which would otherwise stay a zombie.
        "--init",
        "--name",
        name,
        "-p",
        "127.0.0.1::22",
        tag,
        "sh",
        "-c",
        SETUP,
      ]);
      for (let i = 0; i < 100 && !exists("/tmp/ready"); i++) Bun.sleepSync(100);
      port = Number(must(["docker", "port", name, "22"]).split("\n")[0]!.split(":").at(-1));
      hostKey = inContainer("cat /etc/ssh/ssh_host_ed25519_key.pub")
        .stdout.split(" ")
        .slice(0, 2)
        .join(" ");
      fingerprint = inContainer("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub").stdout.split(
        " ",
      )[1]!;
      knownHosts = join(dir, "known_hosts");
      await writeFile(knownHosts, `[127.0.0.1]:${port} ${hostKey}\n`);
      // What this build accepts: PAM where the distribution configures it, and no
      // penalty for the refusals below (OpenSSH 9.8 and later penalise them).
      const accepts = (line: string) =>
        inContainer(`$(command -v sshd) -t -o '${line}'`).code === 0;
      extra = [
        ...(pam ? ["UsePAM yes"] : []),
        ...(accepts("PerSourcePenalties=no") ? ["PerSourcePenalties no"] : []),
      ];
    }, 900_000);

    afterAll(async () => {
      run(["docker", "rm", "-f", name]);
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    beforeEach(() => {
      inContainer("rm -f /home/*/.ssh/authorized_keys /tmp/ran* /tmp/listened.sock");
    });

    it(`runs OpenSSH ${release}`, () => {
      const said = inContainer("$(command -v sshd) -V 2>&1; true").stdout;
      if (!release.endsWith("+")) {
        expect(said).toContain(`OpenSSH_${release}`);
        return;
      }
      const [major, minor] = (/OpenSSH_(\d+)\.(\d+)/.exec(said) ?? []).slice(1).map(Number);
      const [floorMajor, floorMinor] = release.slice(0, -1).split(".").map(Number);
      expect(major! * 100 + minor!).toBeGreaterThanOrEqual(floorMajor! * 100 + floorMinor!);
    });

    it("installs the key, which forwards to the database's address and port and nowhere else", async () => {
      configure(STOCK);
      const { minted, keyFile } = await provision("noshell");
      const install = paste(shellOf(minted, false));
      expect(install.code).toBe(0);
      // The fingerprint the block prints is the one the handoff pinned.
      const pinned = stepsOf(minted).find((s) => s.id === "ssh_host_fingerprint");
      expect(pinned?.kind === "value" ? pinned.value : null).toBe(fingerprint);
      expect(install.stdout).toContain(`fingerprint of this host:\n  ${fingerprint}\n`);

      expect(forward(keyFile, "noshell", "127.0.0.1:5432").stdout).toBe("DATABASE\n");
      // Another port, and the same database under another name, are other addresses.
      expect(forward(keyFile, "noshell", "127.0.0.1:5433").stdout).toBe("");
      expect(forward(keyFile, "noshell", "localhost:5432").stdout).toBe("");
      // A Unix socket of the server is not reached either.
      expect(forward(keyFile, "noshell", "/tmp/db.sock").stdout).toBe("");
    }, 60_000);

    it("runs no command, no shell, no pty and no subsystem", async () => {
      configure(STOCK);
      const { minted, keyFile } = await provision("noshell");
      expect(paste(shellOf(minted, false)).code).toBe(0);

      const command = ssh(keyFile, "noshell", [], { command: "echo ran > /tmp/ran-command" });
      expect(command.code).not.toBe(0);
      const shell = ssh(keyFile, "noshell", ["-tt"], {
        stdin: "echo ran > /tmp/ran-shell\nexit\n",
      });
      expect(shell.stderr).toContain("PTY allocation request failed");
      const sftp = run(
        [
          "sftp",
          "-F",
          "/dev/null",
          "-i",
          keyFile,
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "IdentityAgent=none",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          `UserKnownHostsFile=${knownHosts}`,
          "-P",
          String(port),
          "-b",
          "-",
          "noshell@127.0.0.1",
        ],
        { stdin: "put /dev/null /tmp/ran-sftp\n", timeout: 15_000 },
      );
      expect(sftp.code).not.toBe(0);
      expect(exists("/tmp/ran-command")).toBe(false);
      expect(exists("/tmp/ran-shell")).toBe(false);
      expect(exists("/tmp/ran-sftp")).toBe(false);
    }, 60_000);

    it.each([
      ["a stock sshd", STOCK],
      ["the recommended settings", CLOSED],
    ] as const)(
      "listens on no TCP port of the server: %s",
      async (_label, variant) => {
        configure(variant);
        const { minted, keyFile } = await provision("noshell");
        expect(paste(shellOf(minted, false)).code).toBe(0);

        for (const spec of [
          "40000:127.0.0.1:5432",
          "127.0.0.1:40001:127.0.0.1:5432",
          "0.0.0.0:40002:127.0.0.1:5432",
          // The entry permitlisten names, in either case: sshd lowercases what it is asked.
          "NONE:1:127.0.0.1:5432",
          "none:1:127.0.0.1:5432",
          "0:127.0.0.1:5432",
        ]) {
          expect({ spec, listens: listens(keyFile, "noshell", spec) }).toEqual({
            spec,
            listens: false,
          });
        }
      },
      90_000,
    );

    it("creates no Unix socket on the server with the recommended settings", async () => {
      configure(CLOSED);
      const { minted, keyFile } = await provision("noshell");
      expect(paste(shellOf(minted, false)).code).toBe(0);
      expect(listens(keyFile, "noshell", "/tmp/listened.sock:127.0.0.1:5432")).toBe(false);
      expect(exists("/tmp/listened.sock")).toBe(false);
    }, 60_000);

    it("refuses an account with a login shell, and says how to take it away", async () => {
      configure(CLOSED);
      const { minted, keyFile } = await provision("shelled");
      const install = paste(shellOf(minted, false));
      expect(install.code).toBe(1);
      expect(install.stderr).toContain("shelled has a login shell (/bin/sh)");
      expect(forward(keyFile, "shelled", "127.0.0.1:5432").stderr).toContain("Permission denied");
    }, 60_000);

    it("refuses an account that does not exist, with a command that creates it", async () => {
      configure(STOCK);
      const { minted, keyFile } = await provision("fresh");
      const install = paste(shellOf(minted, false));
      expect(install.code).toBe(1);
      const create = /^ {4}((?:useradd|adduser) .*)$/m.exec(install.stderr)?.[1];
      expect(create).toBeDefined();
      expect(paste(create!).code).toBe(0);
      expect(paste(shellOf(minted, false)).code).toBe(0);
      // Without PAM, a new account's locked password is refused: the block says so, with the fix.
      if (!pam) expect(paste("echo 'fresh:*' | chpasswd -e").code).toBe(0);
      expect(forward(keyFile, "fresh", "127.0.0.1:5432").stdout).toBe("DATABASE\n");
    }, 60_000);

    it(
      pam
        ? "says nothing of a locked password, which an sshd with PAM accepts"
        : "warns that an sshd without PAM refuses a locked password",
      async () => {
        configure(CLOSED);
        const { minted, keyFile } = await provision("locked");
        const install = paste(shellOf(minted, false));
        expect(install.code).toBe(0);
        if (pam) {
          expect(install.stderr).not.toContain("is locked");
          expect(forward(keyFile, "locked", "127.0.0.1:5432").stdout).toBe("DATABASE\n");
        } else {
          expect(install.stderr).toContain("appstrate: the password of locked is locked.");
        }
      },
      60_000,
    );

    it("removes the key with the removal block", async () => {
      configure(CLOSED);
      const { minted, keyFile } = await provision("noshell");
      expect(paste(shellOf(minted, false)).code).toBe(0);
      expect(forward(keyFile, "noshell", "127.0.0.1:5432").stdout).toBe("DATABASE\n");
      expect(paste(shellOf(minted, true)).code).toBe(0);
      expect(forward(keyFile, "noshell", "127.0.0.1:5432").stderr).toContain("Permission denied");
    }, 60_000);

    it.each([
      ["AllowStreamLocalForwarding left open", STOCK, true],
      ["AllowStreamLocalForwarding no", CLOSED, false],
    ] as const)(
      "recommends closing Unix sockets, once installed: %s",
      async (_label, variant, said) => {
        configure(variant);
        const { minted, keyFile } = await provision("noshell");
        const install = paste(shellOf(minted, false));
        expect(install.code).toBe(0);
        expect(install.stderr.includes("        AllowStreamLocalForwarding no\n")).toBe(said);
        expect(forward(keyFile, "noshell", "127.0.0.1:5432").stdout).toBe("DATABASE\n");
      },
      60_000,
    );

    it.each(["yes", "point-to-point", "ethernet"])(
      "refuses to install on an sshd that lets the key open a tunnel device: PermitTunnel %s",
      async (value) => {
        // No key option closes `ssh -w`: only PermitTunnel does.
        configure({ global: [...(CLOSED.global ?? []), `PermitTunnel ${value}`] });
        const { minted, keyFile } = await provision("noshell");
        const install = paste(shellOf(minted, false));
        expect(install.code).toBe(1);
        expect(install.stderr).toContain("PermitTunnel");
        expect(install.stderr).toContain("        PermitTunnel no\n");
        expect(forward(keyFile, "noshell", "127.0.0.1:5432").stderr).toContain("Permission denied");
      },
      60_000,
    );

    it("names the Match blocks it cannot judge, and only those", async () => {
      configure({
        match: [
          "Match Address 10.0.0.0/8",
          "  X11Forwarding no",
          "Match LocalPort 2222",
          "  X11Forwarding no",
          "Match User shelled",
          "  ForceCommand internal-sftp",
        ],
      });
      const { minted } = await provision("noshell");
      const install = paste(shellOf(minted, false));
      expect(install.code).toBe(0);
      expect(install.stderr).toContain("WARNING: these blocks of the sshd configuration depend on");
      expect(install.stderr).toContain("    Match Address 10.0.0.0/8\n");
      expect(install.stderr).toContain("    Match LocalPort 2222\n");
      expect(install.stderr).not.toContain("    Match User shelled");
    }, 60_000);

    it("installs when the only Match block names another account", async () => {
      configure({
        global: CLOSED.global,
        match: ["Match User locked", "  ForceCommand internal-sftp"],
      });
      const { minted, keyFile } = await provision("noshell");
      expect(paste(shellOf(minted, false)).code).toBe(0);
      expect(forward(keyFile, "noshell", "127.0.0.1:5432").stdout).toBe("DATABASE\n");
    }, 60_000);

    it("runs nothing for a client that sets variables, on an sshd that accepts them all", async () => {
      configure({ global: ["AcceptEnv *"] });
      const { minted, keyFile } = await provision("noshell");
      expect(paste(shellOf(minted, false)).code).toBe(0);
      ssh(keyFile, "noshell", ["-o", "SetEnv=BASH_ENV=/tmp/x ENV=/tmp/x"], { command: "echo ran" });
      expect(forward(keyFile, "noshell", "127.0.0.1:5432").stdout).toBe("DATABASE\n");
    }, 60_000);

    it("refuses to install on an sshd that forces a command on the account", async () => {
      // A ForceCommand runs in place of the key's command="/bin/false".
      configure({
        global: CLOSED.global,
        match: ["Match User noshell", "  ForceCommand touch /tmp/ran-forced"],
      });
      const { minted, keyFile } = await provision("noshell");
      const install = paste(shellOf(minted, false));
      expect(install.code).toBe(1);
      expect(install.stderr).toContain("ForceCommand touch /tmp/ran-forced");
      expect(forward(keyFile, "noshell", "127.0.0.1:5432").stderr).toContain("Permission denied");
      expect(exists("/tmp/ran-forced")).toBe(false);
    }, 60_000);

    it.each([
      ["AllowTcpForwarding no", ["AllowTcpForwarding no", "AllowStreamLocalForwarding no"]],
      [
        "AllowTcpForwarding remote",
        ["AllowTcpForwarding remote", "PermitListen none", "AllowStreamLocalForwarding no"],
      ],
      ["DisableForwarding yes", ["DisableForwarding yes", "AllowStreamLocalForwarding no"]],
      [
        "PermitOpen 127.0.0.1:5433",
        ["PermitOpen 127.0.0.1:5433", "AllowTcpForwarding local", "AllowStreamLocalForwarding no"],
      ],
    ] as const)(
      "installs with a warning on an sshd that forbids the forwarding: %s",
      async (label, global) => {
        configure({ global });
        const { minted, keyFile } = await provision("noshell");
        const install = paste(shellOf(minted, false));
        expect(install.code).toBe(0);
        expect(install.stderr).toContain(
          `appstrate: WARNING: sshd forbids noshell to forward to 127.0.0.1:5432 (${label}`,
        );
        expect(forward(keyFile, "noshell", "127.0.0.1:5432").stdout).toBe("");
      },
      60_000,
    );
  },
);
