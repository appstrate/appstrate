// SPDX-License-Identifier: Apache-2.0

/**
 * The way to a database only an SSH server reaches: one `ssh -W` per database
 * connection, whose stdin and stdout ARE that connection. No port and no socket
 * is forwarded, so nothing listens for the tunnel, in the runner or on the server.
 *
 * The SSH session itself is OpenSSH's to manage: the first `ssh` leaves a master
 * behind (`ControlMaster=auto`), later ones are channels on it, and a master that
 * died is replaced by the next call. A new SSH login per statement would trip a
 * server that limits them (`ufw limit`, fail2ban).
 *
 * The server's host key is pinned, the key is the only way in, and the SSH
 * connection leaves through the sidecar's CONNECT listener like everything else
 * (`proxy-connect.ts`, run as a program).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { ConfigError } from "./common.ts";

export interface SshServer {
  host: string;
  port: number;
  user: string;
  /** `<type> <base64>`, pinned: there is no trust on first use. */
  hostKey: string;
  keyPath: string;
  /** The sidecar's CONNECT listener, the only way out. */
  proxyUrl: string;
}

/** One connection to the database, whatever carries it. */
export interface Upstream {
  input: Writable;
  output: Readable;
  /** Resolves when it ended: with the reason when it failed, null otherwise. */
  ended: Promise<Error | null>;
  destroy(): void;
}

/** ssh gives up on a server that does not complete the exchange, in seconds. */
const SSH_CONNECT_TIMEOUT_S = 15;
/** An idle master leaves after this long; the process takes it down when it exits. */
const SSH_PERSIST_S = 300;

const HOST_KEY_RE = /^(ssh-ed25519|ssh-rsa) [A-Za-z0-9+/]+=*$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/** The tunnel's fields as the manifest delivers them; undefined on a direct connection. */
export function sshServerFromEnv(
  env: NodeJS.ProcessEnv,
  hostRe: RegExp,
  proxyUrl: string,
): SshServer | undefined {
  const host = env.SQL_SSH_HOST?.trim();
  if (host === undefined) return undefined;
  if (!hostRe.test(host)) throw new ConfigError("SQL_SSH_HOST is not a host name or IPv4 address");
  const port = Number(env.SQL_SSH_PORT?.trim());
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ConfigError(`SQL_SSH_PORT must be a TCP port (got: ${env.SQL_SSH_PORT})`);
  }
  const user = env.SQL_SSH_USER?.trim() ?? "";
  if (!USER_RE.test(user)) throw new ConfigError("SQL_SSH_USER is not a Unix account name");
  const hostKey = env.SQL_SSH_HOST_KEY?.trim() ?? "";
  if (!HOST_KEY_RE.test(hostKey)) {
    throw new ConfigError("SQL_SSH_HOST_KEY must be `<type> <base64>`, ssh-ed25519 or ssh-rsa");
  }
  const keyPath = env.SQL_SSH_KEY_PATH?.trim() ?? "";
  if (keyPath === "") throw new ConfigError("SQL_SSH_KEY_PATH is required");
  return { host, port, user, hostKey, keyPath, proxyUrl };
}

/** ssh percent-expands paths and ProxyCommand; a literal `%` is `%%`. */
const literal = (s: string) => s.replaceAll("%", "%%");
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

const files = (dir: string) => ({
  knownHosts: join(dir, "known_hosts"),
  control: join(dir, "cm"),
  log: join(dir, "ssh.log"),
});

/** `-F /dev/null` drops any configuration of the image: this table is the whole policy. */
export function sshArgs(ssh: SshServer, dir: string, ...action: string[]): string[] {
  const { knownHosts, control, log } = files(dir);
  const helper = join(dirname(fileURLToPath(import.meta.url)), "proxy-connect.ts");
  const options = {
    BatchMode: "yes",
    StrictHostKeyChecking: "yes",
    UserKnownHostsFile: literal(knownHosts),
    GlobalKnownHostsFile: "/dev/null",
    IdentitiesOnly: "yes",
    IdentityAgent: "none",
    IdentityFile: literal(ssh.keyPath),
    PreferredAuthentications: "publickey",
    ForwardAgent: "no",
    ForwardX11: "no",
    ConnectTimeout: String(SSH_CONNECT_TIMEOUT_S),
    // A server gone silent is dropped in 15 s, before the session's own ceiling blames the database.
    ServerAliveInterval: "5",
    ServerAliveCountMax: "3",
    // INFO, not ERROR: why the server did not open the channel is said at that level.
    LogLevel: "INFO",
    ControlMaster: "auto",
    ControlPath: literal(control),
    ControlPersist: `${SSH_PERSIST_S}s`,
    // No `exec`: ssh adds its own.
    ProxyCommand: `bun ${shellQuote(literal(helper))} %h %p 2>>${shellQuote(literal(log))}`,
  };
  return [
    "-F",
    "/dev/null",
    // The master alone hears why the server opened no channel, and it has left the terminal.
    "-E",
    log,
    ...Object.entries(options).flatMap(([k, v]) => ["-o", `${k}=${v}`]),
    "-p",
    String(ssh.port),
    ...action,
    // Without the `--`, a value starting with `-` would be read as an option.
    "--",
    `${ssh.user}@${ssh.host}`,
  ];
}

/** What ssh and the helper said, as the agent is told: which of the three hops failed, and why. */
export function tunnelReason(said: string, ssh: SshServer, target: string): string {
  const server = `${ssh.host}:${ssh.port}`;
  if (/CONNECT refused by proxy/.test(said)) {
    return `address refused by the platform: name not found, private or not allowed address (SSH server ${server})`;
  }
  if (/CONNECT dial failed/.test(said)) return "the platform's egress proxy is unreachable";
  if (/closed by the proxy without a response/.test(said)) {
    return `host unreachable: the SSH server ${server} did not answer through the platform's egress`;
  }
  const missing = /^\S*sh: .*not found/m.exec(said)?.[0];
  if (missing) {
    return `the SSH client could not start in this runner, and ${server} was not contacted: ${missing}`;
  }
  if (/HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key is known/.test(said)) {
    return `the SSH server ${server} did not present the key pinned on the connection, so nothing was sent to it: either it was reinstalled (read its key on the server itself, then create the connection again), or something else answers in its place`;
  }
  if (/Permission denied/.test(said)) {
    return `the SSH server ${server} refused Appstrate's key for the account ${ssh.user}: run the install block shown with the connection on that server, as root, and check that the account is not locked`;
  }
  if (/administratively prohibited/.test(said)) {
    return `the SSH server ${server} forbids the tunnel to ${target}: the installed key opens it only to the address and port of the connection as typed (localhost and 127.0.0.1 differ), and sshd must allow forwarding there (AllowTcpForwarding, PermitOpen)`;
  }
  if (/open failed|forwarding failed|open refused/.test(said)) {
    return `database unreachable from the SSH server: ${ssh.host} could not connect to ${target}`;
  }
  if (/timed out|Connection closed|Connection reset|banner/.test(said)) {
    return `host unreachable: ${server} did not complete the SSH exchange`;
  }
  return `the SSH tunnel through ${server} failed: ${said.trim().split(/\r?\n/).at(-1) || "ssh said nothing"}`;
}

let current: { ssh: SshServer; dir: string } | null = null;

/** Writes the pinned key once per process, and takes the master down with it. */
function prepare(ssh: SshServer, dir: string): void {
  if (current && JSON.stringify(current.ssh) === JSON.stringify(ssh)) return;
  // A master outlives the checks it was opened with: never reused for other fields.
  if (current) closeSshMaster(current.ssh, current.dir);
  else {
    // Before the handler that removes `dir`, and with it the socket this command talks to.
    process.prependListener("exit", () => current && closeSshMaster(current.ssh, current.dir));
  }
  current = { ssh, dir };
  const name = ssh.port === 22 ? ssh.host : `[${ssh.host}]:${ssh.port}`;
  writeFileSync(files(dir).knownHosts, `${name} ${ssh.hostKey}\n`, { mode: 0o600 });
}

function closeSshMaster(ssh: SshServer, dir: string): void {
  spawnSync("ssh", sshArgs(ssh, dir, "-O", "exit"), { stdio: "ignore", timeout: 1_000 });
}

/** A connection to `host:port` as the SSH server reaches it. `dir` is private to this process. */
export function openThroughSsh(ssh: SshServer, host: string, port: number, dir: string): Upstream {
  prepare(ssh, dir);
  const target = `${host}:${port}`;
  const { log } = files(dir);
  // The master keeps the file open: read from here on, never emptied.
  const before = existsSync(log) ? statSync(log).size : 0;
  const child = spawn("ssh", sshArgs(ssh, dir, "-W", target), {
    stdio: ["pipe", "pipe", "ignore"],
    // The helper reads the way out from its environment.
    // ssh runs that helper with $SHELL: named, so every machine reads the command alike.
    env: { ...process.env, SHELL: "/bin/sh", HTTPS_PROXY: ssh.proxyUrl },
  });
  // A write to an ssh that just left: its exit says why.
  child.stdin.on("error", () => {});
  let dropped = false;
  const ended = new Promise<Error | null>((resolve) => {
    child.once("error", (err: NodeJS.ErrnoException) =>
      resolve(
        new Error(
          err.code === "ENOENT"
            ? "the SSH client is missing from this runner: a connection through an SSH tunnel cannot be opened here"
            : `the SSH client did not start: ${err.message}`,
        ),
      ),
    );
    child.once("close", (code) => {
      if (dropped || code === 0) return resolve(null);
      const said = existsSync(log) ? readFileSync(log).subarray(before).toString("utf8") : "";
      resolve(new Error(tunnelReason(said, ssh, target)));
    });
  });
  return {
    input: child.stdin,
    output: child.stdout,
    ended,
    destroy() {
      dropped = true;
      child.kill();
    },
  };
}
