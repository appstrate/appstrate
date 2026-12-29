// SPDX-License-Identifier: Apache-2.0

// @run-tests docker — starts PostgreSQL servers on the engine.

/**
 * `@appstrate/sql` against real PostgreSQL servers, through the sidecar's own
 * egress listener and the policy it compiles from the manifest. One departure
 * from production: docker publishes the servers on loopback, which the SSRF
 * floor refuses, so the listener lets 127.0.0.1 through and nothing else.
 *
 * Runs with `TEST_DOCKER=1`, and always in CI.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, TLSSocket } from "node:tls";
import { renderCredentialTemplate } from "@appstrate/afps-shared/credential-template";
import { isBlockedHost } from "../../sandbox/sidecar/helpers.ts";
import { createIntegrationEgressListener } from "../../sandbox/sidecar/integration-egress-listener.ts";
import type { MitmListenerHandle } from "../../sandbox/sidecar/integration-mitm-listener.ts";
import { compileRunnerEgressPolicy } from "../../sandbox/sidecar/ssrf.ts";
import { dockerTestsEnabled } from "../../test/setup/services.ts";
import { vendoredPgPath } from "../vendor-pg.ts";

const PACKAGE = join(vendoredPgPath(), "../../..");
const { callTool } = await import(join(PACKAGE, "server/index.ts"));
const manifest = await Bun.file(join(PACKAGE, "manifest.json")).json();

/** The name the server's certificate is issued to; the listener's resolver maps it to loopback. */
const NAME = "db.sql-test.example";
const OTHER_NAME = "other.sql-test.example";
const PASSWORD = "test-only-password";

function run(cmd: string[], input?: string): string {
  const done = Bun.spawnSync(cmd, input === undefined ? {} : { stdin: Buffer.from(input) });
  if (!done.success) throw new Error(`${cmd.slice(0, 4).join(" ")}: ${done.stderr}`);
  return done.stdout.toString().trim();
}

const FIXTURE = `
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE TABLE items (id int PRIMARY KEY, name text, price numeric(10,2), big bigint, at timestamptz, day date, raw bytea, doc jsonb, tags text[]);
INSERT INTO items SELECT n, 'item-' || n, n * 1.5, 9007199254740993, timestamptz '2024-01-02 03:04:05+00', '2024-01-02', '\\x00ff', '{"id": 9007199254740993}', ARRAY['a', NULL] FROM generate_series(1, 1200) n;
CREATE TABLE notes (id serial PRIMARY KEY, body text);
CREATE SEQUENCE counter;
CREATE FUNCTION add_note() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO notes (body) VALUES ('definer') RETURNING 1 $$;
CREATE SCHEMA sales; CREATE TABLE sales.orders (id int); INSERT INTO sales.orders VALUES (7);
-- An operator and a function that would mislead the account check on the database's own search_path.
CREATE FUNCTION public.starts_with(text, text) RETURNS boolean LANGUAGE sql AS 'SELECT false';
CREATE ROLE reader LOGIN PASSWORD '${PASSWORD}';
GRANT USAGE ON SCHEMA public, sales TO reader; GRANT SELECT ON items, notes, sales.orders TO reader; GRANT USAGE ON SEQUENCE counter TO reader;
ALTER ROLE reader SET search_path = sales, public;
CREATE ROLE writer LOGIN PASSWORD '${PASSWORD}';
GRANT SELECT, INSERT, DELETE ON items, notes TO writer; GRANT USAGE ON SEQUENCE notes_id_seq TO writer;
CREATE ROLE admins SUPERUSER; CREATE ROLE sneaky LOGIN NOINHERIT PASSWORD '${PASSWORD}'; GRANT admins TO sneaky;
CREATE ROLE filers; GRANT pg_read_server_files TO filers; CREATE ROLE filer LOGIN PASSWORD '${PASSWORD}'; GRANT filers TO filer;
`;

describe.skipIf(!dockerTestsEnabled).each(["14", "17"])("PostgreSQL %s", (series) => {
  const container = `sql-mcp-test-${series}-${process.pid}`;
  const work = mkdtempSync(join(tmpdir(), "sql-mcp-"));
  const listeners: MitmListenerHandle[] = [];
  let port: number;
  let env: Record<string, string>;

  const psql = (sql: string, database = "shop") =>
    run(
      ["docker", "exec", "-i", container, "psql", "-U", "postgres", "-d", database, "-qAt"].concat(
        "-v",
        "ON_ERROR_STOP=1",
      ),
      sql,
    );

  /** What the platform delivers for a connection to `host:port`, behind the sidecar's listener. */
  async function connection(over: { host?: string; port?: number } = {}) {
    const host = over.host ?? NAME;
    const target = { host, port: String(over.port ?? port) };
    const declared: string[] = manifest.auths.direct.authorized_uris;
    const listener = createIntegrationEgressListener({
      host: "127.0.0.1",
      egressPolicy: compileRunnerEgressPolicy({
        authorizedUris: declared.map((uri) => renderCredentialTemplate(uri, target)),
        declaredUris: declared,
        allowAllUris: false,
      }),
      isBlockedHostFn: (h) => h !== "127.0.0.1" && isBlockedHost(h),
      resolveHostFn: async (h) => {
        if (h === "unknown.example") throw new Error("ENOTFOUND");
        return h === "private.example" ? ["10.1.2.3"] : ["127.0.0.1"];
      },
      isPeerAllowed: async () => true,
    });
    await listener.ready;
    listeners.push(listener);
    return {
      SQL_HOST: target.host,
      SQL_PORT: target.port,
      SQL_DATABASE: "shop",
      SQL_USER: "reader",
      SQL_PASSWORD_PATH: join(work, "password"),
      SQL_CA_PATH: join(work, "ca.crt"),
      HTTPS_PROXY: listener.proxyUrl(),
    };
  }

  const call = async (sql: string, over: Record<string, string> = {}, signal?: AbortSignal) => {
    const reply = await callTool(sql, { ...env, ...over }, signal);
    return JSON.parse(reply.content[0].text);
  };
  /** Statements an account still runs, as the superuser sees them. */
  const active = (user: string) =>
    Number(
      psql(`SELECT count(*) FROM pg_stat_activity WHERE usename = '${user}' AND state = 'active'`),
    );
  const sessions = (user: string) =>
    Number(psql(`SELECT count(*) FROM pg_stat_activity WHERE usename = '${user}'`));
  const until = async (done: () => boolean, ms: number) => {
    const end = Date.now() + ms;
    while (!done() && Date.now() < end) await Bun.sleep(100);
    return done();
  };

  beforeAll(async () => {
    const ssl = (args: string) => run(["sh", "-c", `cd '${work}' && openssl ${args}`]);
    for (const ca of ["ca", "wrong-ca"]) {
      ssl(
        `req -x509 -newkey rsa:2048 -nodes -keyout ${ca}.key -days 2 -subj /CN=${ca} -out ${ca}.crt`,
      );
    }
    writeFileSync(join(work, "san"), `subjectAltName=DNS:${NAME},IP:127.0.0.1`);
    ssl(`req -newkey rsa:2048 -nodes -keyout server.key -subj /CN=${NAME} -out server.csr`);
    ssl(
      "x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile san -out server.crt",
    );
    writeFileSync(join(work, "password"), PASSWORD);
    chmodSync(work, 0o755);
    chmodSync(join(work, "server.key"), 0o644);
    const start =
      "install -o postgres -m 600 /certs/server.key /tmp/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/certs/server.crt -c ssl_key_file=/tmp/server.key -c shared_buffers=16MB";
    run(
      ["docker", "run", "-d", "--rm", "--name", container, "-p", "127.0.0.1::5432"].concat(
        ["-e", `POSTGRES_PASSWORD=${PASSWORD}`, "-v", `${work}:/certs:ro`, "--entrypoint", "sh"],
        [`postgres:${series}-alpine`, "-c", start],
      ),
    );
    // The image's first start listens on its socket only: TCP answers once the server is the real one.
    const ready = () =>
      Bun.spawnSync(["docker", "exec", container, "pg_isready", "-h", "127.0.0.1"]).success;
    if (!(await until(ready, 90_000))) throw new Error("PostgreSQL did not start");
    port = Number(run(["docker", "port", container, "5432"]).split(":").at(-1));
    psql("CREATE DATABASE shop", "postgres");
    psql(FIXTURE);
    env = await connection();
  }, 120_000);

  afterAll(async () => {
    Bun.spawnSync(["docker", "rm", "-f", container]);
    await Promise.all(listeners.map((l) => l.close().catch(() => {})));
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  it("reads in TLS, every value as the server holds it", async () => {
    const reply = await call("SELECT * FROM items ORDER BY id LIMIT 1");
    expect(reply).toEqual({
      engine: "postgresql",
      version: expect.stringMatching(new RegExp(`^${series}\\.`)),
      columns: ["id", "name", "price", "big", "at", "day", "raw", "doc", "tags"],
      rows: [
        [
          1,
          "item-1",
          "1.50",
          "9007199254740993",
          "2024-01-02 03:04:05+00",
          "2024-01-02",
          { base64: "AP8=", bytes: 2 },
          '{"id": 9007199254740993}',
          "{a,NULL}",
        ],
      ],
      row_count: 1,
      truncated: false,
    });
    const tls = await call("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
    expect(tls.rows).toEqual([[true]]);
  }, 30_000);

  it("keeps both of two columns that share a name, and the columns of an empty result", async () => {
    expect(await call("SELECT 1 AS a, 2 AS a")).toMatchObject({
      columns: ["a", "a"],
      rows: [[1, 2]],
    });
    expect(await call("SELECT id FROM items WHERE false")).toMatchObject({
      columns: ["id"],
      rows: [],
    });
  }, 30_000);

  it("runs every form of read, on the account's own search_path", async () => {
    expect((await call("SELECT id FROM orders")).rows).toEqual([[7]]);
    expect((await call("SHOW search_path")).rows).toEqual([["sales, public"]]);
    expect((await call("TABLE orders;")).rows).toEqual([[7]]);
    expect((await call("VALUES (1, 'a')")).columns).toEqual(["column1", "column2"]);
    expect((await call("(SELECT 1) UNION ALL (SELECT 2) -- end")).row_count).toBe(2);
    expect((await call("WITH c AS (SELECT 3 AS v) SELECT v FROM c")).rows).toEqual([[3]]);
    expect((await call("EXPLAIN ANALYZE SELECT 1")).columns).toEqual(["QUERY PLAN"]);
  }, 30_000);

  it("has the server stop at the row limit", async () => {
    const started = Date.now();
    // 1200³ rows: only a limit the server applies answers in seconds.
    const reply = await call("SELECT a.id FROM items a, items b, items c");
    expect(reply).toMatchObject({ row_count: 500, truncated: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it("writes nothing, even through an account that can", async () => {
    const asWriter = { SQL_USER: "writer" };
    for (const sql of [
      "WITH d AS (DELETE FROM notes RETURNING 1) SELECT * FROM d",
      "WITH d AS (INSERT INTO notes (body) VALUES ('x') RETURNING 1) SELECT * FROM d",
      "SELECT add_note()",
      "SELECT nextval('notes_id_seq')",
      "SELECT * INTO copied FROM notes",
      "SELECT * FROM notes FOR UPDATE",
      "SELECT * FROM items FOR SHARE",
      "SELECT 1; INSERT INTO notes (body) VALUES ('x')",
      "SELECT 1; COMMIT",
      "SHOW search_path; INSERT INTO notes (body) VALUES ('x')",
    ]) {
      const reply = await call(sql, asWriter);
      expect({ sql, error: typeof reply.error }).toEqual({ sql, error: "string" });
    }
    // PostgreSQL 14 and 15 let a read-only transaction make a large object: the rollback removes it.
    await call("SELECT lo_create(0)", asWriter);
    expect(psql("SELECT count(*) FROM pg_largeobject_metadata")).toBe("0");
    expect(psql("SELECT count(*) FROM notes")).toBe("0");
    expect((await call("SELECT 1", asWriter)).warnings).toEqual([
      expect.stringContaining("can also write (DELETE, INSERT)"),
    ]);
  }, 60_000);

  it("warns about a right to write the account only has through a role it can take", async () => {
    psql(
      `CREATE ROLE editors; GRANT INSERT ON notes TO editors; CREATE ROLE aside LOGIN NOINHERIT PASSWORD '${PASSWORD}'; GRANT editors TO aside`,
    );
    const { warnings } = await call("SELECT 1", { SQL_USER: "aside" });
    expect(warnings).toEqual([expect.stringContaining("can also write (INSERT)")]);
    // A right on one column is one too; a table nobody holds a right on is none.
    psql(
      `CREATE ROLE clerk LOGIN PASSWORD '${PASSWORD}'; GRANT UPDATE (body) ON notes TO clerk; CREATE TABLE sealed (id int); REVOKE ALL ON sealed FROM postgres`,
    );
    expect((await call("SELECT 1", { SQL_USER: "clerk" })).warnings).toEqual([
      expect.stringContaining("can also write (UPDATE)"),
    ]);
  }, 30_000);

  it("opens four sessions at once, no more, and gives them back", async () => {
    const sleeps = Array.from({ length: 4 }, () => call("SELECT pg_sleep(1)"));
    const fifth = await call("SELECT 1");
    expect(fifth.reason).toContain("4 statements already run");
    for (const reply of await Promise.all(sleeps)) expect(reply.row_count).toBe(1);
    expect((await call("SELECT 1")).rows).toEqual([[1]]);
  }, 30_000);

  it("refuses an account that reaches past the database, however it got there", async () => {
    const refusal = async (user: string) => (await call("SELECT 1", { SQL_USER: user })).reason;
    expect(await refusal("postgres")).toContain("superuser");
    expect(await refusal("sneaky")).toContain("superuser");
    expect(await refusal("filer")).toContain("member of pg_read_server_files");
    // A superuser whose sessions start as a plain role is one still.
    psql(
      `CREATE ROLE masked SUPERUSER LOGIN PASSWORD '${PASSWORD}'; ALTER ROLE masked SET role = 'filers'; CREATE ROLE peeker LOGIN PASSWORD '${PASSWORD}'; GRANT EXECUTE ON FUNCTION pg_read_file(text) TO peeker`,
    );
    expect(await refusal("masked")).toContain("superuser");
    expect(await refusal("peeker")).toContain("can run pg_read_file(text)");
  }, 30_000);

  it("refuses an account that can call dblink, not one its schema is closed to", async () => {
    const refusal = async (user: string) => (await call("SELECT 1", { SQL_USER: user })).reason;
    psql(
      `CREATE ROLE toolers; CREATE ROLE borrower LOGIN NOINHERIT PASSWORD '${PASSWORD}'; GRANT toolers TO borrower`,
    );
    // The extension grants its functions to PUBLIC, and so does the public schema its names.
    psql("CREATE EXTENSION dblink");
    try {
      expect(await refusal("reader")).toContain("functions of dblink");
      psql(
        "DROP EXTENSION dblink; CREATE SCHEMA tools; CREATE EXTENSION dblink SCHEMA tools; GRANT USAGE ON SCHEMA tools TO toolers",
      );
      expect((await call("SELECT 1")).rows).toEqual([[1]]);
      expect((await call("SELECT tools.dblink_get_connections()")).error).toContain(
        "permission denied for schema tools",
      );
      expect(await refusal("borrower")).toContain("functions of dblink");
    } finally {
      psql("DROP EXTENSION IF EXISTS dblink; DROP SCHEMA IF EXISTS tools");
    }
  }, 30_000);

  it("refuses a certificate of another authority or another name", async () => {
    const wrongCa = await call("SELECT 1", { SQL_CA_PATH: join(work, "wrong-ca.crt") });
    expect(wrongCa.error).toContain("certificate was refused");
    const publicOnly = await call("SELECT 1", { SQL_CA_PATH: "" });
    expect(publicOnly.error).toContain("certificate was refused");
    const wrongName = await call("SELECT 1", await connection({ host: OTHER_NAME }));
    expect(wrongName.error).toContain("certificate was refused");
    // An address is checked against the certificate too.
    expect((await call("SELECT 1", await connection({ host: "127.0.0.1" }))).rows).toEqual([[1]]);
  }, 30_000);

  it("sends nothing past the first question to a server that says it has no TLS", async () => {
    const received: Buffer[] = [];
    const fake: Server = createServer((s) => {
      s.on("data", (b) => {
        received.push(Buffer.from(b));
        s.write("N");
      });
      s.on("error", () => {});
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    try {
      const at = (fake.address() as { port: number }).port;
      const reply = await call("SELECT 1", await connection({ port: at }));
      expect(reply.error).toContain("does not support SSL");
      expect(Buffer.concat(received).toString("hex")).toBe("0000000804d2162f");
    } finally {
      fake.close();
    }
  }, 30_000);

  const flood = (tls: TLSSocket) => {
    const notice = Buffer.alloc(65_000, "A");
    notice.write("N", 0);
    notice.writeUInt32BE(notice.length - 1, 1);
    notice.write("M", 5);
    notice.fill(0, notice.length - 2);
    const send = () => {
      while (!tls.destroyed && tls.write(notice));
    };
    tls.on("drain", send);
    send();
  };
  // Alone in its packet: the client would find the missing end in the bytes that follow.
  const emptyNotice = (tls: TLSSocket) => {
    tls.write(Buffer.from("4e00000004", "hex"));
    setTimeout(() => tls.end(), 200);
  };
  it.each([
    ["floods before it lets anyone in", flood, "more than 4 MiB"],
    ["sends a notice with no end", emptyNotice, "could not open a session"],
  ])(
    "answers for a server that %s, and stays responsive",
    async (_, attack, answer) => {
      const secureContext = createSecureContext({
        key: readFileSync(join(work, "server.key")),
        cert: readFileSync(join(work, "server.crt")),
      });
      const hostile: Server = createServer((s) => {
        s.on("error", () => {});
        s.once("data", () => {
          s.pause();
          s.write("S");
          const tls = new TLSSocket(s, { isServer: true, secureContext });
          tls.on("error", () => {});
          tls.once("data", () => attack(tls));
        });
      });
      await new Promise<void>((resolve) => hostile.listen(0, "127.0.0.1", resolve));
      try {
        const at = (hostile.address() as { port: number }).port;
        const child = Bun.spawn(["bun", manifest.source.server.entry_point], {
          cwd: PACKAGE,
          env: { PATH: process.env.PATH!, ...(await connection({ port: at })) },
          stdin: "pipe",
          stdout: "pipe",
        });
        const params = { name: "sql_query", arguments: { sql: "SELECT 1" } };
        const replies = child.stdout.getReader();
        const ask = async (message: object) => {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
          child.stdin.flush();
          return new TextDecoder().decode((await replies.read()).value);
        };
        try {
          expect(await ask({ id: 1, method: "tools/call", params })).toContain(answer);
          await Bun.sleep(200);
          expect(await ask({ id: 2, method: "ping" })).toContain('"id":2');
        } finally {
          child.kill(9);
        }
      } finally {
        hostile.close();
      }
    },
    15_000,
  );

  it("cannot leave for another address than the connection's", async () => {
    const elsewhere = { SQL_PORT: "1" };
    expect((await call("SELECT 1", elsewhere)).error).toContain("CONNECT refused by proxy");
    const internal = await call("SELECT 1", await connection({ host: "private.example" }));
    expect(internal.error).toContain("private.example is, or resolves to, an internal address");
  }, 30_000);

  it("says that the host has no address, not that a proxy refused it", async () => {
    const { error } = await call("SELECT 1", await connection({ host: "unknown.example" }));
    expect(error).toContain("unknown.example does not resolve to an address");
    expect(error).not.toContain("proxy");
  }, 30_000);

  it("reports the server's own errors, a wrong password included, without the password", async () => {
    expect((await call("SELECT nope FROM items")).error).toContain('column "nope" does not exist');
    writeFileSync(join(work, "wrong-password"), "not-the-password");
    const reply = await call("SELECT 1", { SQL_PASSWORD_PATH: join(work, "wrong-password") });
    expect(reply.error).toContain("password authentication failed");
    expect(reply.error).not.toContain("not-the-password");
  }, 30_000);

  it("gives up on a result past 4 MiB", async () => {
    const reply = await call("SELECT repeat('x', 1000000) FROM items");
    expect(reply.error).toContain("more than 4 MiB");
    expect(await until(() => sessions("reader") === 0, 5_000)).toBe(true);
  }, 30_000);

  it("stops the statement on the server when the call is cancelled", async () => {
    const controller = new AbortController();
    const calling = callTool("SELECT pg_sleep(25)", env, controller.signal).catch(
      (err: Error) => err.constructor.name,
    );
    expect(await until(() => active("reader") === 1, 10_000)).toBe(true);
    controller.abort();
    expect(await calling).toBe("Cancelled");
    expect(await until(() => active("reader") === 0, 5_000)).toBe(true);
  }, 30_000);

  it("ends every session, politely when it can", async () => {
    await call("SELECT 1");
    await call("SELECT nope");
    expect(await until(() => sessions("reader") === 0, 5_000)).toBe(true);
  }, 30_000);

  it("answers over stdio, several calls at once, as the runner starts it", async () => {
    const child = Bun.spawn(["bun", manifest.source.server.entry_point], {
      cwd: PACKAGE,
      env: { PATH: process.env.PATH!, ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    for (const id of [1, 2, 3]) {
      // U+2028 ends a line for some readers, and is plain text in JSON.
      const params = { name: "sql_query", arguments: { sql: `SELECT ${id} -- \u2028` } };
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params })}\n`,
      );
    }
    child.stdin.flush();
    const seen = new Map<number, string>();
    let text = "";
    for await (const chunk of child.stdout) {
      text += new TextDecoder().decode(chunk);
      if (text.split("\n").length > 3) break;
    }
    for (const line of text.trim().split("\n")) {
      const { id, result } = JSON.parse(line);
      seen.set(id, JSON.stringify(JSON.parse(result.content[0].text).rows));
    }
    expect([...seen].sort()).toEqual([
      [1, "[[1]]"],
      [2, "[[2]]"],
      [3, "[[3]]"],
    ]);
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
  }, 30_000);

  // The 30 s limit itself, on one release: the wait is the test.
  it.skipIf(series !== "17")(
    "stops a statement at 30 s",
    async () => {
      const started = Date.now();
      const reply = await call("SELECT pg_sleep(60)");
      expect(Date.now() - started).toBeLessThan(35_000);
      expect(reply.error).toContain("statement timeout");
      expect(await until(() => active("reader") === 0, 5_000)).toBe(true);
    },
    60_000,
  );

  it("leaves no protocol error in the server's log", () => {
    const { stderr } = Bun.spawnSync(["docker", "logs", container]);
    expect(stderr.toString()).not.toMatch(/invalid message|protocol violation|bind message/i);
    expect(readFileSync(join(work, "password"), "utf8")).toBe(PASSWORD);
  });
});
