// SPDX-License-Identifier: Apache-2.0

// @run-tests docker — starts an SSH server and databases on the engine.

/**
 * `@appstrate/sql` through an SSH tunnel, end to end and with nothing faked on
 * the path: the platform mints the key and hands out the install block, the
 * block is pasted into a real, stock sshd, and the server queries MySQL,
 * MariaDB and PostgreSQL through it and through the sidecar's own egress
 * listener, whose policy is compiled from the manifest. The databases publish
 * no port the runner is told about: only the SSH server's name is allowed out.
 *
 * What the key can and cannot do on the server is pinned next to the block, in
 * `apps/api/test/unit/connect-provisioning-sql-tunnel.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCredentialTemplate } from "@appstrate/afps-shared/credential-template";
import {
  handoffStepsFor,
  provisionCredentials,
} from "../../apps/api/src/services/connect/provisioning.ts";
import {
  _setSystemPackagesForTesting,
  type SystemPackageEntry,
} from "../../apps/api/src/services/system-packages.ts";
import { isBlockedHost } from "../../sandbox/sidecar/helpers.ts";
import { createIntegrationEgressListener } from "../../sandbox/sidecar/integration-egress-listener.ts";
import type { MitmListenerHandle } from "../../sandbox/sidecar/integration-mitm-listener.ts";
import { compileRunnerEgressPolicy } from "../../sandbox/sidecar/ssrf.ts";
import { generateCerts, NAME, run } from "./fixtures/sql-mcp/docker.ts";

const PACKAGE = join(import.meta.dir, "../system-packages/integration-sql-1.0.0");
const server = await import(join(PACKAGE, "server/index.ts"));
const { handleRequest, queryTool } = server;
const loadConfig = (env: Env) => server.loadConfig(env, Bun.version);
const { sshArgs, tunnelReason } = await import(join(PACKAGE, "server/ssh-tunnel.ts"));
const auth = JSON.parse(readFileSync(join(PACKAGE, "manifest.json"), "utf8")).auths.tunnel as {
  authorized_uris: string[];
  delivery: {
    env: Record<string, { value: string }>;
    files: Record<string, { value: string }>;
  };
};

type Env = Record<string, string | undefined>;
type Fields = Record<string, string>;

const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const FIELDS: Fields = {
  engine: "mysql",
  ssh_host: "bastion.sql-test.example",
  ssh_port: "22",
  ssh_user: "appstrate-db",
  ssh_host_key: HOST_KEY,
  host: "127.0.0.1",
  port: "3306",
  database: "shop",
  username: "reader",
  password: "a-test-password",
  private_key: "not a key\n",
};

/** Delivers a connection as the platform does: the env and the files of the manifest, no other. */
function deliver(fields: Fields, dir: string, proxy = "http://192.0.2.1:9"): Env {
  const env: Env = { HTTPS_PROXY: proxy };
  const paths = new Map<string, string>();
  const seq = Bun.hash(JSON.stringify(fields)).toString(36);
  for (const [path, { value }] of Object.entries(auth.delivery.files)) {
    const rendered = renderCredentialTemplate(value, fields);
    const local = join(dir, `${seq}-${path.split("/").at(-1)}`);
    paths.set(path, local);
    if (rendered) writeFileSync(local, rendered, { mode: 0o600 });
  }
  for (const [name, { value }] of Object.entries(auth.delivery.env)) {
    const rendered = renderCredentialTemplate(value, fields);
    env[name] = paths.get(rendered) ?? rendered;
  }
  return env;
}

let work: string;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "sql-mcp-tunnel-"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("a tunnel connection's configuration", () => {
  it("asks for TLS up to the database only when a name or an authority is given", () => {
    const tls = (over: Fields) => loadConfig(deliver({ ...FIELDS, ...over }, work)).tls;
    expect(tls({})).toBeNull();
    expect(tls({ tls_server_name: NAME })).toEqual({ serverName: NAME, ca: undefined });
    const ca = "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n";
    expect(tls({ ca_certificate: ca })).toMatchObject({ serverName: "127.0.0.1" });
  });

  it("never turns TLS off on a direct connection", () => {
    const env = deliver(FIELDS, work);
    for (const name of Object.keys(env)) if (name.startsWith("SQL_SSH")) delete env[name];
    expect(loadConfig(env).tls).toEqual({ serverName: "127.0.0.1", ca: undefined });
  });

  it.each([
    ["ssh_host", "-oProxyCommand=touch /tmp/x"],
    ["ssh_port", "0"],
    ["ssh_user", "-l root"],
    ["ssh_host_key", `${HOST_KEY}\nother.example ${HOST_KEY}`],
    ["ssh_host_key", ""],
  ])("refuses a bad %s before anything runs: %s", (field, value) => {
    expect(() => loadConfig(deliver({ ...FIELDS, [field]: value }, work))).toThrow(
      `SQL_${field.toUpperCase()}`,
    );
  });

  it("pins the server's key, offers one key only, and puts the host after `--`", () => {
    const { ssh } = loadConfig(deliver(FIELDS, work));
    const args = sshArgs(ssh, "/tmp/50%/d", "-W", "127.0.0.1:3306") as string[];
    expect(args.slice(0, 2)).toEqual(["-F", "/dev/null"]);
    expect(args.slice(-4)).toEqual([
      "-W",
      "127.0.0.1:3306",
      "--",
      "appstrate-db@bastion.sql-test.example",
    ]);
    for (const option of [
      "StrictHostKeyChecking=yes",
      "UserKnownHostsFile=/tmp/50%%/d/known_hosts",
      "GlobalKnownHostsFile=/dev/null",
      "BatchMode=yes",
      "IdentitiesOnly=yes",
      "IdentityAgent=none",
    ]) {
      expect(args).toContain(option);
    }
    // No `exec`: ssh adds its own, and a shell refuses two.
    expect(args.find((a) => a.startsWith("ProxyCommand="))).toMatch(
      /^ProxyCommand=bun '[^']*\/proxy-connect\.ts' %h %p 2>>'\/tmp\/50%%\/d\/ssh\.log'$/,
    );
  });

  it("says the helper did not start, and accuses no server, when the runner's shell says so", () => {
    const { ssh } = loadConfig(deliver(FIELDS, work));
    const said =
      "Warning: something ssh says first\n/bin/sh: line 0: bun: not found\nkex_exchange_identification: Connection closed by remote host\n";
    expect(tunnelReason(said, ssh, "db:3306")).toBe(
      "the SSH client could not start in this runner, and bastion.sql-test.example:22 was not contacted: /bin/sh: line 0: bun: not found",
    );
  });

  it("shows the last line of what ssh said when it does not know it", () => {
    const { ssh } = loadConfig(deliver(FIELDS, work));
    expect(tunnelReason("one\nsomething new\n", ssh, "db:3306")).toBe(
      "the SSH tunnel through bastion.sql-test.example:22 failed: something new",
    );
  });
});

const dockerWanted = process.env.TEST_DOCKER === "1" || process.env.CI === "true";
const dockerEnabled =
  dockerWanted && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

const COMPOSE = [
  "docker",
  "compose",
  "-p",
  "appstrate-sql-mcp-tunnel-test",
  "-f",
  join(import.meta.dir, "fixtures/sql-mcp/compose.yml"),
];
const RUNNER_IMAGE = "appstrate-test-sql-runner";
const SERVICES = ["bastion", "mysql-plain", "mariadb-plain", "pg-plain", "pg14-tls"];
const ENGINES = [
  ["mysql", "mysql-plain", "3306"],
  ["mariadb", "mariadb-plain", "3306"],
  ["postgresql", "pg-plain", "5432"],
] as const;

describe.skipIf(!dockerEnabled)("a database reached through a stock sshd", () => {
  let certs: string;
  let listener: MitmListenerHandle;
  let restoreRegistry: () => void;
  /** The connection's SSH fields, as read on the server. */
  let bastion: Fields;
  const compose = (...args: string[]) => run([...COMPOSE, ...args], { SQL_MCP_CERTS: certs });
  const onBastion = (script: string) => compose("exec", "-T", "bastion", "sh", "-c", script);

  /** Mints the connection's key and pastes the block on the server, as the person does. */
  async function connect(over: Fields, install = true): Promise<Fields> {
    const { private_key: _, ...typed } = { ...FIELDS, ...bastion, ...over };
    const provisioned = await provisionCredentials("@appstrate/sql", "tunnel", typed, null);
    const minted = { ...typed, ...provisioned } as Fields;
    const step = handoffStepsFor("@appstrate/sql", "tunnel", minted).find(
      (s) => s.kind === "command" && !s.deferred,
    );
    if (step?.kind !== "command") throw new Error("no install block");
    if (install) onBastion(step.shell);
    return minted;
  }

  const query = async (fields: Fields, sql = "SELECT 40 + 2 AS answer", name = "sql_query") => {
    const res = (await handleRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { sql } },
      },
      { env: deliver(fields, work, listener.proxyUrl()), writeTool: name === "sql_execute" },
    )) as { result: { content: Array<{ text: string }> } };
    const body = JSON.parse(res.result.content[0]!.text) as Record<string, unknown>;
    return { rows: body.rows, error: String(body.error ?? body.reason ?? "") };
  };

  beforeAll(async () => {
    restoreRegistry = _setSystemPackagesForTesting(
      new Map([["@appstrate/sql", { packageId: "@appstrate/sql" } as SystemPackageEntry]]),
    );
    certs = mkdtempSync(join(tmpdir(), "sql-mcp-tunnel-certs-"));
    generateCerts(certs);
    compose("up", "-d", "--build", "--wait", ...SERVICES);
    const port = compose("port", "bastion", "22").trim().split(":").at(-1)!;
    // The block runs as on any server: a dedicated account without a shell, its password unusable
    // but not locked (this sshd has no PAM).
    onBastion(
      "adduser -D -s /sbin/nologin appstrate-db && echo 'appstrate-db:*' | chpasswd -e 2>&1",
    );
    bastion = {
      ssh_port: port,
      ssh_host_key: onBastion("awk '{print $1\" \"$2}' /etc/ssh/ssh_host_ed25519_key.pub").trim(),
    };
    const reader = (engine: string) =>
      engine === "postgresql"
        ? "CREATE ROLE reader LOGIN PASSWORD 'a-test-password'; CREATE ROLE writer LOGIN PASSWORD 'a-test-password'"
        : "CREATE USER reader@'%' IDENTIFIED BY 'a-test-password'; CREATE USER writer@'%' IDENTIFIED BY 'a-test-password'; CREATE DATABASE shop; CREATE TABLE shop.notes (body text); GRANT SELECT ON shop.* TO reader@'%'; GRANT SELECT, INSERT ON shop.* TO writer@'%'";
    const psql = (service: string) => {
      for (const sql of ["CREATE DATABASE shop", reader("postgresql")]) {
        compose("exec", "-T", service, "psql", "-U", "postgres", "-c", sql);
      }
      const notes = "CREATE TABLE notes (body text); GRANT SELECT, INSERT ON notes TO writer";
      compose("exec", "-T", service, "psql", "-U", "postgres", "-d", "shop", "-c", notes);
    };
    compose(
      "exec",
      "-T",
      "mysql-plain",
      "mysql",
      "-uroot",
      "-proot-test-pass",
      "-e",
      reader("mysql"),
    );
    compose(
      "exec",
      "-T",
      "mariadb-plain",
      "mariadb",
      "-uroot",
      "-proot-test-pass",
      "--skip-ssl",
      "-e",
      reader("mariadb"),
    );
    psql("pg-plain");
    psql("pg14-tls");
    const allowed = { ...FIELDS, ...bastion };
    listener = createIntegrationEgressListener({
      host: "127.0.0.1",
      egressPolicy: compileRunnerEgressPolicy({
        authorizedUris: auth.authorized_uris.map((t) => renderCredentialTemplate(t, allowed)),
        declaredUris: auth.authorized_uris,
        allowAllUris: false,
      }),
      // Docker publishes the SSH server on loopback; every other address meets the real floor.
      isBlockedHostFn: (h) => h !== "127.0.0.1" && isBlockedHost(h),
      resolveHostFn: async (h) => {
        if (h !== FIELDS.ssh_host) throw new Error(`getaddrinfo ENOTFOUND ${h}`);
        return ["127.0.0.1"];
      },
      isPeerAllowed: async () => true,
    });
    await listener.ready;
  }, 300_000);

  afterAll(async () => {
    restoreRegistry?.();
    spawnSync("docker", ["image", "rm", "-f", RUNNER_IMAGE], { stdio: "ignore" });
    if (certs) {
      spawnSync(COMPOSE[0]!, [...COMPOSE.slice(1), "down", "-v", "--rmi", "local"], {
        env: { ...process.env, SQL_MCP_CERTS: certs },
      });
      rmSync(certs, { recursive: true, force: true });
    }
    // Last: Bun 1.5 waits for the open tunnels, which end with the SSH server.
    await listener?.close();
  }, 60_000);

  it.each(ENGINES)(
    "reads %s, which has no TLS and no port open to the runner",
    async (engine, host, port) => {
      const fields = await connect({ engine, host, port });
      expect(await query(fields)).toEqual({ rows: [[42]], error: "" });
      // The next statements are channels on the same SSH session: no login each time.
      const logins = () => compose("logs", "bastion").split("Accepted publickey").length;
      const before = logins();
      expect(await query(fields)).toEqual({ rows: [[42]], error: "" });
      expect(logins()).toBe(before);
    },
    60_000,
  );

  it.each(ENGINES)(
    "writes to %s with the write tool",
    async (engine, host, port) => {
      const fields = await connect({ engine, host, port, username: "writer" });
      const insert = "INSERT INTO notes (body) VALUES ('through the tunnel')";
      expect((await query(fields, insert, "sql_execute")).error).toBe("");
      expect((await query(fields, "SELECT body FROM notes")).rows).toEqual([
        ["through the tunnel"],
      ]);
    },
    60_000,
  );

  it("reads through the tunnel from the image the platform runs the server in", async () => {
    const context = join(import.meta.dir, "../../sandbox/runners/bun");
    run(["docker", "build", "-q", "-t", RUNNER_IMAGE, context]);
    const fields = await connect({ engine: "postgresql", host: "pg-plain", port: "5432" });
    // Docker Desktop reaches the test's loopback by name, a Linux engine by sharing its network.
    const linux = process.platform === "linux";
    const proxy = listener.proxyUrl();
    const env = deliver(
      fields,
      work,
      linux ? proxy : proxy.replace("127.0.0.1", "host.docker.internal"),
    );
    // Written in the container, by the account that reads them.
    const files: Env = {
      KEY: readFileSync(env.SQL_SSH_KEY_PATH!, "utf8"),
      PASSWORD: fields.password,
    };
    Object.assign(env, { SQL_SSH_KEY_PATH: "/tmp/key", SQL_PASSWORD_PATH: "/tmp/password" });
    const names = Object.keys({ ...env, ...files }).flatMap((name) => ["-e", name]);
    const boot =
      'umask 077; printf %s "$KEY" >/tmp/key; printf %s "$PASSWORD" >/tmp/password; exec bun /bundle/server/index.ts';
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sql_query", arguments: { sql: "SELECT 42" } },
    };
    const child = Bun.spawn(
      ["docker", "run", "--rm", "-i", ...(linux ? ["--network", "host"] : []), ...names].concat([
        "-v",
        `${PACKAGE}:/bundle:ro`,
        "--entrypoint",
        "sh",
        RUNNER_IMAGE,
        "-c",
        boot,
      ]),
      {
        env: { ...process.env, ...env, ...files },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    child.stdin.write(`${JSON.stringify(call)}\n`);
    child.stdin.flush();
    // Open until the answer: closing it cancels the call.
    const { value } = await child.stdout.getReader().read();
    child.stdin.end();
    await child.exited;
    expect(new TextDecoder().decode(value)).toContain("[42]");
  }, 180_000);

  it("leaves no SSH session behind when the server's process ends", async () => {
    const fields = await connect({ engine: "postgresql", host: "pg-plain", port: "5432" });
    const sessions = () => Number(onBastion("ps | grep -c '[s]shd-session: appstrate-db' || true"));
    const before = sessions();
    const child = Bun.spawn(["bun", join(PACKAGE, "server/index.ts")], {
      env: { ...process.env, ...deliver(fields, work, listener.proxyUrl()) },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const params = { name: "sql_query", arguments: { sql: "SELECT 42" } };
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`,
    );
    child.stdin.flush();
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain("[42]");
    expect(sessions()).toBeGreaterThan(before);
    child.stdin.end();
    await child.exited;
    for (let i = 0; i < 20 && sessions() > before; i++) await Bun.sleep(100);
    expect(sessions()).toBe(before);
  }, 60_000);

  it("verifies the database's certificate inside the tunnel, against the name given", async () => {
    const ca = readFileSync(join(certs, "ca.crt"), "utf8");
    const pg = { engine: "postgresql", host: "pg14-tls", port: "5432", ca_certificate: ca };
    const fields = await connect({ ...pg, tls_server_name: NAME });
    const encrypted = "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()";
    expect(await query(fields, encrypted)).toEqual({ rows: [[true]], error: "" });
    expect((await query({ ...fields, tls_server_name: "other.example" })).error).toContain(
      "not valid for the name other.example",
    );
    const wrong = readFileSync(join(certs, "wrong-ca.crt"), "utf8");
    expect((await query({ ...fields, ca_certificate: wrong })).error).toContain("certificate");
  }, 60_000);

  it("never falls back to clear text when TLS is asked for", async () => {
    const fields = await connect({ engine: "postgresql", host: "pg-plain", port: "5432" });
    expect((await query({ ...fields, tls_server_name: NAME })).error).toContain(
      "does not offer TLS: this connection asks for it",
    );
  }, 60_000);

  it("says which hop failed, and why", async () => {
    const pg = { engine: "postgresql", host: "pg-plain", port: "5432" };
    const fields = await connect(pg);
    // Something else answers in the server's place.
    expect((await query({ ...fields, ssh_host_key: HOST_KEY })).error).toContain(
      "did not present the key pinned on the connection, so nothing was sent to it",
    );
    // The block was not pasted.
    expect((await query(await connect(pg, false))).error).toContain("refused Appstrate's key");
    // Another address than the key opens.
    expect((await query({ ...fields, host: "mysql-plain" })).error).toContain(
      "forbids the tunnel to mysql-plain:5432",
    );
    // Nothing listens there.
    expect((await query(await connect({ ...pg, port: "5999" }))).error).toContain(
      "database unreachable from the SSH server",
    );
    // An SSH server the policy does not allow.
    expect((await query({ ...fields, ssh_host: "internal.example" })).error).toContain(
      "address refused by the platform",
    );
  }, 90_000);

  it("stops a statement on the database when the call is cancelled", async () => {
    const fields = await connect({ engine: "postgresql", host: "pg-plain", port: "5432" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1_500);
    const outcome = await queryTool(
      { sql: "SELECT pg_sleep(20)" },
      { env: deliver(fields, work, listener.proxyUrl()), signal: controller.signal },
    ).then(
      () => "answered",
      (err: Error) => err.constructor.name,
    );
    expect(outcome).toBe("CallCancelled");
    const running = () =>
      compose(
        "exec",
        "-T",
        "pg-plain",
        "psql",
        "-U",
        "postgres",
        "-tAc",
        "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%pg_sleep(20)%' AND pid <> pg_backend_pid()",
      ).trim();
    for (let i = 0; i < 20 && running() !== "0"; i++) await Bun.sleep(100);
    expect(running()).toBe("0");
  }, 60_000);
});
