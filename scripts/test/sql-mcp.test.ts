// SPDX-License-Identifier: Apache-2.0

// @run-tests docker — starts the databases on the engine.

/**
 * Tests for the `@appstrate/sql` system package server, called the way an
 * agent calls it: MCP `tools/call` requests, answered by the server's own
 * `handleRequest` / dispatcher, or by the server spawned over stdio.
 *
 * The first block needs nothing: the protocol surface, the manifest contract
 * and every refusal the read tool makes before it opens a connection (the
 * refusal must be the tool's own, not a database error).
 *
 * The second block runs against real throwaway MySQL 8 servers in docker (one
 * with TLS, a CA and certificate generated for the run, and one without), and
 * through the REAL egress listener of the sidecar
 * (`createIntegrationEgressListener`), with the egress policy the sidecar
 * compiles from the manifest's `authorized_uris`. The one departure from
 * production: docker publishes the databases on loopback, which the SSRF floor
 * refuses, so the listener's floor lets 127.0.0.1 through and stays the real
 * floor for every other address. The databases are started and removed by the
 * block itself. Gated like the other docker suites: `TEST_DOCKER=1` locally,
 * always on in CI; the block skips when docker is not running.
 * The tests that wait out a real delay run only with `SQL_MCP_WAIT_TESTS=1`.
 *
 * Lives in `scripts/test/` beside `ssh-mcp.test.ts`, for the same reasons:
 * it tests a SYSTEM PACKAGE, not the platform, and a test inside the package
 * directory would ship in the archive.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { SQL } from "bun";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderCredentialTemplate } from "@appstrate/afps-shared/credential-template";
import {
  createIntegrationEgressListener,
  type EgressListenerEvent,
} from "../../sandbox/sidecar/integration-egress-listener.ts";
import type { MitmListenerHandle } from "../../sandbox/sidecar/integration-mitm-listener.ts";
import { compileRunnerEgressPolicy } from "../../sandbox/sidecar/ssrf.ts";
import { isBlockedHost } from "../../sandbox/sidecar/helpers.ts";
import { generateCerts, NAME, run } from "./fixtures/sql-mcp/docker.ts";

// Resolved, not hard-coded: the source directory carries the package version.
const SOURCES = join(import.meta.dir, "..", "system-packages");
const serverDir = (await readdir(SOURCES))
  .filter((d) => d.startsWith("integration-sql-"))
  .sort()
  .at(-1);
if (!serverDir) throw new Error("no integration-sql-* source directory found");
const SERVER_ENTRY = join(SOURCES, serverDir, "server/index.ts");

const {
  handleRequest,
  createDispatcher,
  planStatement,
  planWrite,
  derivedStatement,
  queryTool,
  accountCheck,
  checkGrants,
  sessionRefusal,
  openSession,
  readableSqlMode,
  MAX_RECEIVED_BYTES,
  TOOLS,
  WRITE_TOOL,
  SERVER_VERSION,
  BUN_RANGE,
  TlsGate,
} = await import(SERVER_ENTRY);
const { sendStatement } = await import(join(SOURCES, serverDir, "server/common.ts"));
const { PgLogin } = await import(join(SOURCES, serverDir, "server/login-filter.ts"));
const pg = await import(join(SOURCES, serverDir, "server/postgresql.ts"));

interface Manifest {
  version: string;
  default_tools: string[];
  source: { server: { tools: Array<{ name: string; description: string }> } };
  auths: Record<
    string,
    {
      authorized_uris: string[];
      identity_claims: Record<string, string>;
      credentials: {
        schema: {
          required: string[];
          properties: Record<string, { enum?: string[]; default?: string; description?: string }>;
        };
      };
      delivery: { files: Record<string, unknown>; env: Record<string, { value: string }> };
    }
  >;
}
const manifest = (await Bun.file(join(SOURCES, serverDir, "manifest.json")).json()) as Manifest;

type Env = Record<string, string>;
interface ToolReply {
  isError: boolean;
  body: Record<string, unknown>;
}

let nextId = 1;
async function callTool(
  tool: "sql_query" | "sql_execute",
  sql: string,
  env: Env,
  extra: Record<string, unknown> = {},
): Promise<ToolReply> {
  const res = (await handleRequest(
    {
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name: tool, arguments: { sql } },
    },
    { env, ...extra },
  )) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return {
    isError: res.result.isError === true,
    body: JSON.parse(res.result.content[0]!.text) as Record<string, unknown>,
  };
}
const call = (sql: string, env: Env, extra: Record<string, unknown> = {}) =>
  callTool("sql_query", sql, env, extra);
/** The write tool, which the server runs only when asked to offer it. */
const execute = (sql: string, env: Env, extra: Record<string, unknown> = {}) =>
  callTool("sql_execute", sql, env, { writeTool: true, ...extra });

// Found by review, on a server in ANSI_QUOTES (verified on 8.4): the double
// quote opens an identifier, where a backslash escapes nothing, so what
// follows `ANSI_PREFIX` is code to MySQL and a string to a lexer that reads `"`
// as a string, with or without backslash escapes.
const ANSI_PREFIX = String.raw`SELECT 1 AS "\", '\'\"' AS s`;
const ANSI_PAYLOADS = [
  ", GET_LOCK('appstrate_probe', 0) AS l",
  " FROM items LIMIT 1 FOR SHARE",
  " ) AS z UNION SELECT 7, 8 INTO OUTFILE '/var/lib/mysql-files/r2.txt' FROM (SELECT 1",
];

/** A complete env that never reaches anything: refusals must come before any connection. */
function offlineEnv(dir: string): Env {
  const pw = join(dir, "pw");
  writeFileSync(pw, "offline-pass", { mode: 0o600 });
  return {
    SQL_ENGINE: "mysql",
    SQL_HOST: NAME,
    SQL_PORT: "3306",
    SQL_DATABASE: "shop",
    SQL_USER: "reader",
    SQL_PASSWORD_PATH: pw,
    SQL_CA_PATH: join(dir, "absent-ca.pem"),
    // Port 9 (discard) on a TEST-NET-1 address: any dial would fail, not refuse.
    HTTPS_PROXY: "http://192.0.2.1:9",
  };
}

/** The read tool's refusal of a SHOW outside the ones that describe the database. */
const SHOW_REFUSAL =
  /^this SHOW \(it starts with SHOW( [^)]+)?\) is not one the read tool runs: it runs only SHOW \[FULL\] TABLES, .*SHOW ERRORS, which describe the connection's database\. Read the rest from information_schema/;

/** The line SHOW GRANTS prints first for every account. */
const USAGE = "GRANT USAGE ON *.* TO `u`@`%`";

/** Reads of the server's sessions and of their statements' text, refused by both tools. */
const SERVER_SESSION_READS = [
  "SHOW PROCESSLIST",
  "show full processlist",
  "SELECT INFO FROM information_schema.PROCESSLIST",
  "SELECT * FROM `information_schema`.`processlist`",
  "TABLE performance_schema.processlist",
  "SELECT * FROM sys.processlist",
  "SELECT * FROM `sys`.`x$processlist`",
  "SELECT * FROM PROCESSLIST",
  "SELECT PROCESSLIST_INFO FROM performance_schema.threads",
  "SELECT SQL_TEXT FROM performance_schema.events_statements_current",
  "SELECT * FROM PERFORMANCE_SCHEMA.events_statements_history_long",
  "SELECT * FROM performance_schema . prepared_statements_instances",
  "SELECT * FROM sys.session",
  "SELECT * FROM `sys`.`x$session`",
  "SELECT * FROM sys.statement_analysis",
  "SELECT * FROM `sys`.`x$statement_analysis`",
  "SELECT trx_query FROM information_schema.INNODB_TRX",
  "SHOW ENGINE INNODB STATUS",
  "SELECT id FROM items WHERE id IN (SELECT ID FROM information_schema.processlist)",
  "SELECT * FROM performance_schema /* c */ . threads",
  'SELECT * FROM "performance_schema"."threads"',
  "SELECT * FROM performance_schema-- x\n.threads",
  "SHOW /* c */ ENGINE INNODB STATUS",
  "show engine performance_schema status",
  "(SHOW FULL PROCESSLIST)",
  "SELECT sys.format_statement('x')",
  "SELECT argument FROM mysql.general_log",
  "SELECT sql_text FROM `mysql`.`slow_log`",
  "EXPLAIN FOR CONNECTION 12",
  "EXPLAIN FORMAT=TREE FOR CONNECTION 12",
  "describe for connection 12",
  // MariaDB shows the plan of another session's running statement.
  "SHOW EXPLAIN FOR 12",
  "show explain format=json for 12",
  "SHOW ANALYZE FOR 12",
  "SHOW ANALYZE FORMAT=JSON FOR 12",
  "SHOW /* c */ EXPLAIN FOR 12",
];

/** Dynamic preparation, which would run a statement hidden in a string: refused by both tools. */
const DYNAMIC_PREPARATION = [
  "EXECUTE IMMEDIATE 'DELETE FROM notes'",
  "execute immediate concat('DELETE ', 'FROM notes')",
  "PREPARE s FROM 'DELETE FROM notes'",
  "EXECUTE s",
  "EXECUTE s USING @a",
  "DEALLOCATE PREPARE s",
  "DROP PREPARE s",
  "UPDATE notes SET body = 'x' WHERE execute = 1",
  "SELECT prepare FROM t",
];

/** The same words in strings, comments and quoted names: taken by both tools. */
const DYNAMIC_PREPARATION_WORDS = [
  "INSERT INTO notes (body) VALUES ('EXECUTE IMMEDIATE x')",
  "UPDATE notes SET `execute` = 1 -- prepare",
  "INSERT INTO notes (`prepare`) VALUES (1) /* DEALLOCATE */",
];

/** USE, which would change the database the next statement of the session reads: refused by both tools. */
const USE_STATEMENTS = ["USE mysql", "use `information_schema`", "/* c */ USE shop"];

/** Every executable comment, with and without a version, in any case: refused by both tools. */
const EXECUTABLE_COMMENTS = ["/*!", "/*!80000", "/*M!", "/*M!100100", "/*m!", "/*m!100100"];

/**
 * Names MySQL matches loosely (utf8mb3_general_ci: ſ and ß for s, ı for i, and
 * more), in a qualifier (any segment of a qualified name but the last), or
 * right after one of the server's own schemas: refused by both tools whatever
 * they name.
 */
const NON_ASCII_QUALIFIED = [
  "SELECT * FROM ſys.processlist",
  "SELECT * FROM ſys.x",
  "SELECT * FROM `ſys`.`processlist`",
  "SELECT * FROM ſys.session",
  "SELECT * FROM information_schema.PROCEſSLIST",
  "SELECT INFO FROM information_schema.processlıst",
  "SELECT INFO FROM INFORMATION_SCHEMA.processlıst",
  "SELECT INFO FROM `information_schema`.`PROCESSLİST`",
  "SELECT INFO FROM information_schema.PROCEßSLIST",
  "SELECT trx_query FROM information_schema.ınnodb_trx",
  "SELECT * FROM performance_ßchema.threads",
  "SELECT * FROM performance_schema . threadſ",
  "SELECT * FROM `mysql`.`usér`",
  "SELECT * FROM mysqł.user",
  "SELECT prénom.x FROM t",
  "SELECT * FROM shop.prénom.x",
  "SELECT * FROM `ſys` /* c */ . processlist",
  "SELECT * FROM ſys -- c\n.processlist",
  'SELECT * FROM "ſys"."processlist"',
  "SELECT * FROM `ſys``x`.t",
  "SELECT * FROM `ſys-x`.t",
];

/** Non-ASCII names in the last segment of a qualified name, or away from any dot: accepted by both tools. */
const NON_ASCII_UNQUALIFIED = [
  "SELECT 1 AS prénom",
  "SELECT prénom FROM clients",
  "SELECT `prénom` FROM clients",
  "SELECT name AS straße FROM items",
  "SELECT 'é.x'",
  'SELECT data->>"$.prénom" FROM t',
  "SELECT c.nom AS prénom FROM clients c",
  "SELECT c.prénom FROM clients c",
  "SELECT t.année FROM t",
  "SELECT `c`.`prénom` FROM clients c",
  "SELECT 1. prénom",
  "SELECT shop.clients.prénom FROM shop.clients",
];

/** What a refusal of a non-ASCII name next to a dot reads, for `tool`. */
const nonAsciiQualifiedRefusal = (tool: "read" | "write") =>
  new RegExp(
    `a non-ASCII character in a qualifier .* or in the name right after one of the server's own schemas .* is refused by the ${tool} tool`,
  );

/** Names close to those, in the user's own database. */
const NEAR_SESSION_NAMES = ["processlist_archive", "thread_sessions", "sys_log", "my_processlist"];

describe("protocol surface and manifest", () => {
  it("answers initialize and tools/list with no configuration at all", async () => {
    const init = (await handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" })) as {
      result: { serverInfo: { version: string } };
    };
    expect(init.result.serverInfo.version).toBe(SERVER_VERSION);
    const list = (await handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual(["sql_query"]);
  });

  it("carries the manifest's version and describes its tool as the manifest does", () => {
    expect(SERVER_VERSION).toBe(manifest.version);
    const byName = (ts: Array<{ name: string; description: string }>) =>
      Object.fromEntries(ts.map((t) => [t.name, t.description]));
    expect(byName(TOOLS)).toEqual(byName(manifest.source.server.tools));
  });

  it("grants the read tool alone by default", () => {
    expect(manifest.default_tools).toEqual(["sql_query"]);
  });

  it("offers no write tool: undeclared, unlisted and refused by name", async () => {
    expect(manifest.source.server.tools.map((t) => t.name)).toEqual(["sql_query"]);
    // The process the platform runs, with the switch's name everywhere a caller could put it.
    const child = Bun.spawn(["bun", SERVER_ENTRY], {
      env: { PATH: process.env.PATH ?? "", writeTool: "true" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const params = {
      name: "sql_execute",
      arguments: { sql: "DELETE FROM notes", writeTool: true },
      _meta: { writeTool: true },
    };
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params }) +
        "\n",
    );
    child.stdin.flush();
    const reader = child.stdout.getReader();
    let out = "";
    while (out.split("\n").length < 3) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    child.stdin.end();
    await child.exited;
    const [list, called] = out
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(["sql_query"]);
    expect(called.error).toEqual({ code: -32602, message: "Unknown tool: sql_execute" });
  });

  it("marks the write tool as one that writes, for the day it is offered", () => {
    const tool = WRITE_TOOL as { description: string; annotations: object };
    expect(tool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(tool.description).toMatch(/^WRITES to the connection's database/);
  });

  it("declares a direct auth: engine choice, mandatory port, the database host as identity", () => {
    expect(Object.keys(manifest.auths)).toEqual(["direct", "tunnel"]);
    const auth = manifest.auths.direct!;
    const { required, properties } = auth.credentials.schema;
    expect(properties.engine!.enum).toEqual(["mysql", "mariadb", "postgresql"]);
    // PostgreSQL's schema is optional: left empty, the server searches public.
    expect(required).not.toContain("schema");
    expect(auth.delivery.env.SQL_SCHEMA).toEqual({ value: "{$credential.schema}" });
    expect(required).toContain("port");
    expect(properties.port!.default).toBe("3306");
    expect(auth.identity_claims).toEqual({ account_id: "$.host" });
    expect(auth.authorized_uris).toEqual(["tcp://{$credential.host}:{$credential.port}"]);
    // D1: the form recommends a read-only database account.
    expect(properties.username!.description).toMatch(/lecture seule/);
    // The password and the CA travel as files; nothing secret goes to env.
    expect(Object.values(auth.delivery.files).map((f) => (f as { value: string }).value)).toEqual([
      "{$credential.password}",
      "{$credential.ca_certificate}",
    ]);
    expect(JSON.stringify(auth.delivery.env)).not.toContain("password}");
  });

  it("declares a tunnel auth: the SSH server is the identity and the only host the runner reaches", () => {
    const auth = manifest.auths.tunnel!;
    const { required, properties } = auth.credentials.schema;
    expect(auth.identity_claims).toEqual({ account_id: "$.ssh_host" });
    // Never the database's host: the SSH server reaches it, the runner does not.
    expect(auth.authorized_uris).toEqual(["ssh://{$credential.ssh_host}:{$credential.ssh_port}"]);
    expect([...required].sort()).toEqual(
      [
        "engine",
        "ssh_host",
        "ssh_port",
        "ssh_user",
        "ssh_host_key",
        "private_key",
        "host",
        "port",
        "database",
        "username",
        "password",
      ].sort(),
    );
    expect(properties.engine!.enum).toEqual(["mysql", "mariadb", "postgresql"]);
    expect(properties.ssh_port!.default).toBe("22");
    expect(properties.port!.default).toBe("3306");
    // The key and the password travel as files, the key under a path of this integration's
    // own, so an agent can hold the SSH integration and a database through a tunnel at once.
    expect(auth.delivery.files).toEqual({
      "/run/secrets/sql_password": { value: "{$credential.password}", mode: "0600" },
      "/run/secrets/sql_ssh_key": { value: "{$credential.private_key}", mode: "0600" },
      "/run/secrets/sql_ca.pem": { value: "{$credential.ca_certificate}", mode: "0600" },
    });
    expect(JSON.stringify(auth.delivery.env)).not.toMatch(/password}|private_key}/);
  });

  it("keeps each tool's description short enough to be read", () => {
    for (const t of TOOLS as Array<{ description: string }>) {
      expect(t.description.length).toBeLessThan(1500);
    }
  });

  it("says in its description that progress is reported every 15 s", () => {
    expect((TOOLS as Array<{ description: string }>)[0]!.description).toContain("every 15 s");
  });
});

/** The barriers before any connection are the same for both engines: each suite runs for each. */
const ENGINES = [["mysql"], ["mariadb"]] as const;

describe.each(ENGINES)("the session's sql_mode on %s, before the statement", (engine) => {
  const version = engine === "mysql" ? "8.4.13" : "11.4.14-MariaDB-ubu2404";
  /** A session that answers each query in turn, an Error being thrown. */
  const fakeSession = (...answers: Array<unknown[] | Error>) => {
    const sent: string[] = [];
    return {
      sent,
      unsafe: async (query: string) => {
        sent.push(query);
        const answer = answers.shift();
        if (answer === undefined) throw new Error(`unexpected query: ${query}`);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
  };
  const first = (sqlMode: string) => [
    {
      id: 7,
      version,
      charset: "utf8mb4",
      sql_mode: sqlMode,
      mariadb: engine === "mariadb" ? 1 : 0,
      series: engine === "mariadb" ? 1 : 0,
    },
  ];

  it.each([
    [
      "STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO",
      "STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO",
    ],
    ["", ""],
    [
      "REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ONLY_FULL_GROUP_BY,ANSI",
      "REAL_AS_FLOAT,ONLY_FULL_GROUP_BY",
    ],
    [
      "PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ORACLE,NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS,NO_AUTO_CREATE_USER,SIMULTANEOUS_ASSIGNMENT",
      "NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS,NO_AUTO_CREATE_USER,SIMULTANEOUS_ASSIGNMENT",
    ],
    [
      "PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,MSSQL,NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS",
      "NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS",
    ],
    [
      "DB2,POSTGRESQL,MAXDB,MYSQL323,MYSQL40,HIGH_NOT_PRECEDENCE,EMPTY_STRING_IS_NULL,NO_BACKSLASH_ESCAPES",
      "",
    ],
    [
      "STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION",
      "STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION",
    ],
  ])("keeps the client's flags and drops those that change the reading: %s", (mode, kept) => {
    expect(readableSqlMode(mode)).toBe(kept);
  });

  it("sets the session's sql_mode and reads it back before anything else runs", async () => {
    const session = fakeSession(
      first("ANSI_QUOTES,STRICT_TRANS_TABLES,PIPES_AS_CONCAT"),
      [],
      [{ sql_mode: "STRICT_TRANS_TABLES" }],
    );
    expect(await openSession(session, "read", engine)).toEqual({ connectionId: "7", version });
    // MariaDB runs its own executable comment, whatever version it names itself with.
    expect(session.sent[0]).toContain("/*M!100000 + 1 */ AS mariadb");
    // And the one for 11.4 only when it is 11.4 or later.
    expect(session.sent[0]).toContain("/*M!110400 + 1 */ AS series");
    expect(session.sent.slice(1)).toEqual([
      "SET SESSION sql_mode = 'STRICT_TRANS_TABLES'",
      "SELECT @@SESSION.sql_mode AS sql_mode",
    ]);
  });

  const sqlModeRefusal = /^the (read|write) tool reads statements in the server's standard mode/;
  it.each([
    ["the SET is refused", [first("ANSI_QUOTES"), new Error("Access denied"), [{ sql_mode: "" }]]],
    ["the reading back fails", [first("ANSI_QUOTES"), [], new Error("Lost connection")]],
    [
      "a flag stays",
      [
        first("ANSI_QUOTES,STRICT_TRANS_TABLES"),
        [],
        [{ sql_mode: "ANSI_QUOTES,STRICT_TRANS_TABLES" }],
      ],
    ],
    [
      "the value read back is not a list of flags",
      [first("ANSI_QUOTES"), [], [{ sql_mode: "x y" }]],
    ],
    [
      "the server's value is not a list of flags",
      [first("STRICT_TRANS_TABLES'; DROP TABLE t; --")],
    ],
  ] as const)("refuses the call when %s, and sends nothing past it", async (_why, answers) => {
    const session = fakeSession(...(answers as unknown as Array<unknown[] | Error>));
    await expect(openSession(session, "write", engine)).rejects.toThrow(sqlModeRefusal);
    expect(session.sent.some((q) => q.includes("DROP"))).toBe(false);
  });
});

/**
 * MariaDB's MSSQL mode reads `[…]` as a quoted name (verified on 11.4 and 11.8):
 * a quote inside one hides what follows from a reading that does not know it.
 */
const MSSQL_LOCK = "SELECT 1 AS [a'], GET_LOCK(CHAR(120), 0) AS l, 2 AS [']";
const MSSQL_LEAK =
  "SELECT 1 AS [a'], (SELECT GROUP_CONCAT(INFO) FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID()) AS leak, 2 AS [']";
const MSSQL_WRITE =
  "INSERT INTO notes (id, body) SELECT ID AS [a'], INFO FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND INFO IS NOT NULL -- '";
/** A server as the session's first query reads it: MariaDB answers its own executable comment. */
const server = (
  version: string,
  charset = "utf8mb4",
  mariadb = /mariadb/i.test(version),
  series = mariadb,
) => ({ version, charset, mariadb, series });

/** The refusal of the server's own schema, which holds its accounts and their password hashes. */
const ownSchemaRefusal = (engine: string, tool: string) =>
  new RegExp(
    `^${engine === "mysql" ? "MySQL" : "MariaDB"}'s own schema \\(mysql\\.\\) is refused by the ${tool} tool`,
  );
const bracketRefusal = (tool: string) =>
  new RegExp(`^\\[ and \\] outside quotes and comments are refused by the ${tool} tool`);

describe.each(ENGINES)("sql_query refusals on %s, before any connection", (engine) => {
  let dir: string;
  let env: Env;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sql-mcp-offline-"));
    env = { ...offlineEnv(dir), SQL_ENGINE: engine };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const refused = async (sql: string, reason: RegExp) => {
    const { isError, body } = await call(sql, env);
    expect(isError).toBe(true);
    expect(body.refused).toBe(true);
    expect(String(body.reason)).toMatch(reason);
  };

  it.each([MSSQL_LOCK, MSSQL_LEAK, "SELECT 1 AS [a]", "SELECT a] FROM t"])(
    "refuses a square bracket outside quotes, a quote under MariaDB's MSSQL mode: %s",
    async (sql) => {
      await refused(sql, bracketRefusal("read"));
    },
  );

  it.each([
    "SHOW CREATE USER root@'%'",
    "SHOW /* c */ CREATE USER CURRENT_USER",
    "show create user current_user()",
    "SHOW CREATE USER reader",
  ])("refuses SHOW CREATE USER, which prints password hashes: %s", async (sql) => {
    await refused(
      sql,
      /^SHOW CREATE USER is refused by the read tool: it prints the hash of an account's password/,
    );
  });

  it.each([
    "SELECT * FROM mysql.user",
    "SELECT User, Priv FROM mysql.global_priv",
    "SELECT authentication_string FROM `mysql`.`user`",
    "SELECT * FROM mysql . user",
    "SELECT * FROM MySQL/**/.db",
    "SELECT 1 FROM items WHERE EXISTS (SELECT 1 FROM mysql.global_priv)",
    "TABLE mysql.user",
    'SELECT * FROM "mysql"."user"',
  ])("refuses the server's own schema, mysql, which holds the password hashes: %s", async (sql) => {
    await refused(sql, ownSchemaRefusal(engine, "read"));
  });

  it.each([
    "SELECT 'mysql.user' AS a",
    "SELECT 1 AS a /* mysql.user */",
    "SELECT * FROM mysql_logs",
  ])("reads the name mysql elsewhere than before a dot: %s", (sql) => {
    expect(planStatement(sql, engine).text).toBe(sql);
  });

  it.each([
    "SELECT JSON_EXTRACT('[1, 2]', '$[0]') AS a",
    "SELECT 1 AS `[a]`",
    "SELECT 1 AS a -- [b]",
  ])("reads square brackets in strings, quoted names and comments: %s", (sql) => {
    expect(planStatement(sql, engine).text).toBe(sql);
  });

  const startsWithRefusal = (word: string) =>
    new RegExp(`^only read statements are accepted .*; this one starts with ${word}$`);
  const joinedRefusal = /^the statement's first word must be followed by a space/;
  const colonRefusal = /^a colon outside quotes and comments is refused by the read tool/;
  it.each([
    // A character joined to a keyword makes it another word to the server: a
    // name, and with a colon a label, which opens a compound statement.
    ["SHOWé: BEGIN NOT ATOMIC END", colonRefusal],
    ["SELECT a FROM t WHERE b = :x", colonRefusal],
    // An assignment changes the session, which a read never does.
    ["SELECT @n := @n + 1 AS n FROM t", /ROW_NUMBER\(\) or a derived table/],
    ["SELECT`a` FROM t", joinedRefusal],
    ["SELECT'a'", joinedRefusal],
    ["(SELECT`a` FROM t)", joinedRefusal],
    ["SELECTé 1", startsWithRefusal("SELECTé")],
    ["selecté 1", startsWithRefusal("SELECTé")],
    ["SELECT\u00a01", startsWithRefusal("SELECT\u00a01")],
    ["\u00a0SELECT 1", startsWithRefusal("\u00a0SELECT")],
    // ſ and ı are no ASCII letters, even where a case mapping turns them into one.
    ["ſELECT 1", startsWithRefusal("ſELECT")],
    ["SHOW\u00a0GRANTS", startsWithRefusal("SHOW\u00a0GRANTS")],
    ["WITH x AS (SELECT 1) SELECT`a` FROM x", joinedRefusal],
    ["WITH x AS (SELECT 1) SELECTé 1", /^a WITH must lead a SELECT, TABLE or VALUES/],
    ["WITH x AS (SELECT 1) (SELECT * FROM x)", /write its main SELECT without parentheses/],
  ] as const)(
    "refuses a first word joined to anything but a space or a parenthesis: %s",
    async (sql, reason) => {
      await refused(sql, reason);
    },
  );

  it.each([
    "SELECT '12:30'",
    "SELECT JSON_EXTRACT(doc, '$.a') FROM t",
    "SELECT(1)",
    "SELECT/* c: d */1",
    "SELECT 1 -- note: a comment",
    "(SELECT 1)",
    "SELECT `a:b` FROM t",
    "WITH x AS (SELECT 1 AS n)SELECT n FROM x",
    "WITH x AS (SELECT 1 AS n) SELECT n FROM x",
  ])("reads a statement whose colons sit in strings, comments or quoted names: %s", (sql) => {
    expect(planStatement(sql, engine).text).toBe(sql);
  });

  it.each(SERVER_SESSION_READS)("refuses a read of the server's sessions: %s", async (sql) => {
    await refused(sql, /the server's sessions .* are refused by the read tool/);
  });

  // Between WITH and the statement it leads, only common table expressions:
  // a word the reading does not place there could be what the server reads
  // as the statement.
  it.each([
    "WITH x AS (SELECT 1) SELECTé DELETE FROM notes",
    "WITH x AS (SELECT 1) y SELECT 1",
    "WITH x AS (SELECT 1), y SELECT 1",
    "WITH x AS (SELECT 1) AS (SELECT 2) SELECT 1",
    "WITH x (n) (m) AS (SELECT 1) SELECT 1",
    "WITH x AS SELECT 1",
    "WITH RECURSIVE RECURSIVE x AS (SELECT 1) SELECT 1",
  ])("refuses a WITH whose common table expressions hold another word: %s", async (sql) => {
    await refused(sql, /^a WITH must lead a SELECT, TABLE or VALUES/);
  });

  it.each([
    "WITH x AS (SELECT 1 AS n) UPDATE notes SET body = 'a' WHERE id IN (SELECT n FROM x)",
    "WITH x AS (SELECT 1 AS n) DELETE FROM notes WHERE id IN (SELECT n FROM x)",
  ])("refuses a WITH that leads a write: %s", async (sql) => {
    await refused(sql, /^this tool reads, and a WITH that leads (UPDATE|DELETE) writes$/);
  });

  it.each([
    "WITH RECURSIVE x (n, m) AS (SELECT 1, 2), y AS (SELECT 3) SELECT * FROM x, y",
    "WITH `x` AS (SELECT 1) , `y` (`n`) AS (SELECT 2) SELECT * FROM `x`, `y`",
    "with x as (select 1) select * from x",
    "WITH\nx\tAS\n(SELECT 1)\nSELECT * FROM x",
  ])(
    "reads a WITH whose common table expressions are names, column lists and bodies: %s",
    (sql) => {
      expect(planStatement(sql, engine).text).toBe(sql);
    },
  );

  it.each(NON_ASCII_QUALIFIED)("refuses a non-ASCII name in a qualifier: %s", async (sql) => {
    await refused(sql, nonAsciiQualifiedRefusal("read"));
  });

  it.each([...NON_ASCII_UNQUALIFIED, "EXPLAIN SELECT * FROM items"])(
    "reads a non-ASCII name in the last segment or away from any dot: %s",
    (sql) => {
      expect(planStatement(sql, engine).text).toContain(sql.split(" ")[1]!);
    },
  );

  it.each(["sys", "performance_schema", "information_schema", "mysql", "SYS"])(
    "refuses a connection whose database is the server's own: %s",
    async (database) => {
      const { body } = await call("SELECT 1", { ...env, SQL_DATABASE: database });
      expect(body.refused).toBe(true);
      expect(String(body.reason)).toBe(
        `the connection's database is ${database}, one of the server's own schemas: choose the application's database`,
      );
    },
  );

  it.each(NEAR_SESSION_NAMES)(
    "reads a table of the database with a close name: shop.%s",
    (name) => {
      expect(planStatement(`SELECT * FROM shop.${name}`, engine).kind).toBe("derived");
    },
  );

  it.each([
    "INSERT INTO items VALUES (1)",
    "UPDATE items SET name = 'x'",
    "DELETE FROM items",
    "REPLACE INTO items VALUES (1)",
    "DROP TABLE items",
    "CREATE TABLE x (a INT)",
    "ALTER TABLE items ADD c INT",
    "TRUNCATE items",
    "SET SESSION max_execution_time = 0",
    "CALL proc()",
    "DO SLEEP(1)",
    "HANDLER items OPEN",
    "LOAD DATA INFILE '/etc/passwd' INTO TABLE items",
    "GRANT ALL ON *.* TO x",
    "KILL 1",
    "LOCK TABLES items READ",
    "  -- a comment\n  # another\n  /* and a block */ delete from items",
  ])("refuses a statement that is not a read: %s", async (sql) => {
    await refused(sql, /only read statements are accepted/);
  });

  it.each(DYNAMIC_PREPARATION)("refuses dynamic preparation: %s", async (sql) => {
    await refused(
      sql,
      /dynamic preparation \(EXECUTE IMMEDIATE, PREPARE, EXECUTE, DEALLOCATE\) is refused by the read tool/,
    );
  });

  it.each(USE_STATEMENTS)("refuses USE in plain words: %s", async (sql) => {
    await refused(
      sql,
      /^USE is refused by the read tool: every call works on the connection's database/,
    );
  });

  it.each(EXECUTABLE_COMMENTS)(
    "refuses the executable comment %s, never read as a comment",
    async (opening) => {
      await refused(
        `SELECT 1 AS a ${opening} , 2 AS b */`,
        /executable comments .* refused by the read tool/,
      );
      await refused(
        `${opening} SELECT 1 */ SELECT 2`,
        /executable comments .* refused by the read tool/,
      );
    },
  );

  it("reads past a nested-looking comment the way MySQL does: a SHOW behind it is not the first keyword", async () => {
    // A lexer nesting comments (PostgreSQL's) would see SHOW first; MySQL ends
    // the comment at the first */ and runs the DELETE.
    await refused("/* /* */ DELETE FROM items */ SHOW TABLES", /starts with DELETE/);
  });

  it("does not take `--` without a following space for a comment", async () => {
    await refused("--x\nSELECT 1", /only read statements/);
  });

  it.each([
    "/*!50000 DROP TABLE items */ SELECT 1",
    "SELECT 1 /*! , (DELETE FROM items) */",
    "/*M! CREATE TABLE pwned (a INT) */ SELECT 1",
    "SELECT /*M!100000 1 */ 2",
    "SELECT /*+ MAX_EXECUTION_TIME(1000000) */ * FROM items",
    // TiDB's executable comment.
    "SELECT 1 AS a /*T! , GET_LOCK('x', 0) AS l */",
  ])("refuses executable comments and optimizer hints: %s", async (sql) => {
    await refused(sql, /executable comments .* optimizer hints/);
  });

  it.each([
    "EXPLAIN ANALYZE SELECT * FROM items",
    "explain analyse select 1",
    "EXPLAIN FORMAT=TREE ANALYZE SELECT 1",
    "DESCRIBE ANALYZE SELECT * FROM items",
    "DESC /* x */ ANALYZE SELECT 1",
    "EXPLAIN (ANALYZE) SELECT 1",
  ])("refuses EXPLAIN and DESCRIBE with ANALYZE: %s", async (sql) => {
    await refused(sql, /with ANALYZE run the statement/);
  });

  // SHOW runs only for the client's database described; everything else
  // SHOW reports (the server, its replication, accounts, programs) is refused.
  it.each([
    "SHOW TABLES",
    "SHOW FULL TABLES FROM shop LIKE 'i%'",
    "show full tables where Table_type = 'VIEW'",
    "SHOW COLUMNS FROM items",
    "SHOW FULL COLUMNS FROM items",
    "SHOW FIELDS IN items",
    "SHOW FULL FIELDS FROM items",
    "SHOW INDEX FROM items",
    "SHOW INDEXES FROM items",
    "SHOW KEYS IN items",
    "SHOW CREATE TABLE items",
    "SHOW CREATE VIEW v",
    "SHOW TABLE STATUS",
    "SHOW TABLE STATUS FROM shop LIKE 'items'",
    "SHOW DATABASES",
    "SHOW SCHEMAS LIKE 'shop'",
    "SHOW CHARACTER SET",
    "SHOW CHARSET LIKE 'utf8%'",
    "SHOW COLLATION WHERE Charset = 'utf8mb4'",
    "SHOW WARNINGS",
    "SHOW ERRORS LIMIT 1",
    "SHOW /* c */ FULL\nTABLES",
  ])("runs a SHOW that describes the database: %s", (sql) => {
    expect(planStatement(sql, engine).kind).toBe("listing");
  });

  it.each([
    "SHOW ALL SLAVES STATUS",
    "SHOW SLAVE 'c' STATUS",
    "SHOW SLAVE HOSTS",
    "SHOW REPLICAS",
    "SHOW VARIABLES",
    "SHOW GLOBAL STATUS",
    "SHOW PLUGINS",
    "SHOW CREATE PROCEDURE p",
    "SHOW TRIGGERS",
    "SHOW OPEN TABLES",
    "SHOW MASTER STATUS",
    "SHOW BINARY LOG STATUS",
    "SHOW BINARY LOGS",
    "SHOW MASTER LOGS",
    "SHOW REPLICA STATUS",
    "SHOW SLAVE STATUS",
    "SHOW BINLOG EVENTS",
    "show relaylog events in 'x'",
    "SHOW BINLOG STATUS",
    "SHOW PRIVILEGES",
    "SHOW PROCEDURE STATUS",
    "SHOW CREATE FUNCTION f",
    "SHOW CREATE TRIGGER t",
    "SHOW CREATE EVENT e",
    "SHOW CREATE DATABASE shop",
    "SHOW EVENTS",
    "SHOW PROFILE",
    "SHOW ENGINES",
    "SHOW COUNT(*) WARNINGS",
    "SHOW EXTENDED COLUMNS FROM items",
    "SHOW",
    "SHOW TABLESé",
    "SHOW CREATE TABLEé items",
    "SHOW CHARACTER\u00a0SET",
  ])("refuses any other SHOW, naming the ones it runs: %s", async (sql) => {
    await refused(sql, SHOW_REFUSAL);
  });

  it.each([
    "SHOW COLUMNS FROM user FROM mysql",
    "SHOW TABLE STATUS FROM mysql",
    "SHOW INDEX FROM global_priv IN mysql",
    "SHOW FULL TABLES IN performance_schema",
    "SHOW TABLES FROM sys",
    "SHOW TABLES FROM `mysql`",
    "SHOW TABLES FROM MySQL",
    "SHOW TABLES IN information_schema",
    "SHOW COLUMNS FROM t FROM Performance_Schema",
    // MySQL matches names loosely (ſ for s): a non-ASCII name may be one of them.
    "SHOW TABLES FROM ſys",
    "SHOW TABLES FROM `myſql`",
  ])("refuses a SHOW of one of the server's own schemas: %s", async (sql) => {
    await refused(sql, /^a SHOW of one of the server's own schemas/);
  });

  it.each([
    "SHOW TABLES FROM shop",
    "SHOW COLUMNS FROM items FROM shop",
    "SHOW INDEX FROM items IN `shop`",
    "SHOW TABLES WHERE Tables_in_shop IN ('mysql', 'sys')",
    "SHOW TABLES LIKE 'mysql%'",
  ])("runs a SHOW of the connection's own schema: %s", (sql) => {
    expect(planStatement(sql, engine).kind).toBe("listing");
  });

  it.each(["", "   ;  ", "/* only a comment */", "'SELECT 1'"])(
    "refuses a statement with no keyword: %j",
    async (sql) => {
      const { body } = await call(sql, env);
      expect(body.refused).toBe(true);
    },
  );

  it.each([
    "SELECT 1; SELECT 2",
    "SHOW TABLES; DROP TABLE victim",
    "SELECT 1) AS x; DROP TABLE victim; SELECT (1",
    "SELECT 1 FROM items; COMMIT; DROP TABLE items",
    "SELECT 1;/* c */DELETE FROM items",
    "SELECT 1 -- c\n; DELETE FROM items",
    "SELECT ';' AS a; DELETE FROM items",
  ])("refuses a second statement before it reaches the database: %s", async (sql) => {
    await refused(sql, /one statement per call/);
  });

  it.each([
    ["SELECT ';' AS a", "SELECT ';' AS a"],
    ['SELECT "x;y" AS a', 'SELECT "x;y" AS a'],
    ["SELECT `a;b` FROM items", "SELECT `a;b` FROM items"],
    ["SELECT 'it''s; fine' AS a", "SELECT 'it''s; fine' AS a"],
    ["SELECT 1 -- ; DROP TABLE victim", "SELECT 1 -- ; DROP TABLE victim"],
    ["SELECT 1 /* ; */ AS a", "SELECT 1 /* ; */ AS a"],
    ["SELECT 1 # ;", "SELECT 1 # ;"],
    ["SELECT 1;", "SELECT 1"],
    ["SELECT 1 ; ; -- end\n", "SELECT 1"],
    ["SHOW TABLES;\n", "SHOW TABLES"],
  ])(
    "takes a semicolon in a string, an identifier or a comment, or at the end: %s",
    (sql, sent) => {
      expect(planStatement(sql, engine).text).toBe(sent);
    },
  );

  // The derived table's envelope, left by a statement whose parentheses balance
  // (found by review): a `)` it did not open closes the envelope.
  it.each([
    "SELECT id FROM items) AS a UNION SELECT 7 INTO OUTFILE '/var/lib/mysql-files/pwned.txt' FROM (SELECT 1",
    "SELECT id FROM items) AS a UNION SELECT 7 INTO DUMPFILE '/var/lib/mysql-files/pwned2.txt' FROM (SELECT 1",
    "SELECT id FROM items) AS a UNION SELECT 7 FROM (SELECT 1",
    "SHOW TABLES WHERE 1) OR (1",
    "SELECT 1)",
    "SELECT (1",
  ])("refuses parentheses that do not balance: %s", async (sql) => {
    await refused(sql, /unbalanced parentheses/);
  });

  it.each([
    "SELECT 1 INTO @v",
    "SELECT 1 into @v",
    "SELECT 1 InTo @v",
    "SELECT id FROM items INTO OUTFILE '/var/lib/mysql-files/out.txt'",
    "SELECT id FROM items LIMIT 1 INTO DUMPFILE '/var/lib/mysql-files/out.bin'",
    // MySQL ends a number, a string or a parenthesis at a letter: each of these is INTO.
    "SELECT (1)INTO @v",
    "SELECT 1.5INTO OUTFILE '/var/lib/mysql-files/a.txt'",
    "SELECT 1e1INTO @v",
    "SELECT 'a'INTO OUTFILE '/var/lib/mysql-files/a.txt'",
    "SELECT 1 /* c */INTO @v",
    // `1INTO` is an identifier to MySQL; refused all the same, the prudent side.
    "SELECT 1INTO",
  ])("refuses INTO wherever it reads as the keyword: %s", async (sql) => {
    await refused(sql, /INTO \(a file, a variable\) is refused/);
  });

  it.each([
    "SELECT /*!50000 INTO OUTFILE '/var/lib/mysql-files/x.txt' */ 1",
    "SELECT 1 /*!INTO*/ @v",
  ])(
    "refuses INTO hidden in an executable comment, by the executable-comment rule: %s",
    async (sql) => {
      await refused(sql, /executable comments/);
    },
  );

  it.each([
    "SELECT * FROM items WHERE id = 1 FOR UPDATE",
    "SELECT * FROM items for share",
    "SELECT * FROM items FOR SHARE NOWAIT",
    "SELECT * FROM items FOR UPDATE SKIP LOCKED",
    "SELECT * FROM items FOR UPDATE OF items",
    "SELECT * FROM items LOCK IN SHARE MODE",
    "SELECT * FROM items FOR/* c */UPDATE",
    "SELECT * FROM items lock\nin share   mode",
    "SELECT GET_LOCK('cron', 0)",
    "SELECT get_lock ('cron', 0)",
    "SELECT RELEASE_LOCK('cron')",
    "SELECT RELEASE_ALL_LOCKS()",
    "SELECT IS_FREE_LOCK('cron')",
    "SELECT IS_USED_LOCK('cron')",
    "SHOW TABLES WHERE GET_LOCK('cron', 0)",
    "SELECT service_get_write_locks('app', 'cron', 30)",
    "SELECT VERSION_TOKENS_LOCK_EXCLUSIVE('t', 30)",
  ])("refuses locking reads and named locks: %s", async (sql) => {
    await refused(sql, /locking reads .* named locks/);
  });

  it.each([
    "SELECT `GET_LOCK`('cron', 0)",
    'SELECT "RELEASE_ALL_LOCKS"()',
    "SELECT `is_used_lock` ('cron')",
  ])("refuses a named lock called through a quoted name: %s", async (sql) => {
    await refused(sql, /locking reads .* named locks/);
  });

  it.each([
    // Found by review: MySQL takes DEL after `--` for a comment, which hid the rest of the line.
    "SELECT 1 AS a --\x7F '\n, GET_LOCK('app_cron_lock', 0) AS l -- '",
    "SELECT 1 AS a --\x7F '\n) AS x UNION SELECT 2 FROM (SELECT 1 -- '",
    "SELECT 5--é",
  ])("refuses `--` before a character whose reading depends on the server: %j", async (sql) => {
    await refused(sql, /put a space after `--`/);
  });

  it.each([
    "SELECT ')' AS p",
    "SELECT 1 AS a /* ) */",
    "SELECT 1 AS a -- )",
    "SELECT 1 AS a # )",
    "SELECT 1 AS `into`",
    "SELECT 'into' AS a",
    "SELECT 'FOR UPDATE' AS a, 'GET_LOCK(' AS b",
    "SELECT 1 AS `for update`",
    "SELECT id AS `get_lock` FROM items",
  ])("takes the same words or parentheses in a string, an identifier or a comment: %s", (sql) => {
    expect(planStatement(sql, engine).kind).toBe("derived");
  });

  it.each([
    ...ANSI_PAYLOADS.map((payload) => `${ANSI_PREFIX}${payload} -- "`),
    "SELECT 'a\\'; DROP TABLE victim; -- '",
    "SELECT name FROM items WHERE name LIKE 'item\\_%'",
    "SELECT 1 AS a -- \\",
  ])("refuses a backslash anywhere, and says how to do without: %s", async (sql) => {
    await refused(sql, /a backslash is refused anywhere in the statement/);
    const { body } = await call(sql, env);
    expect(String(body.reason)).toContain("ESCAPE '!'");
    expect(String(body.reason)).toContain("CHAR(92) or X'5C'");
  });

  it("takes LIKE with another escape character", () => {
    expect(
      planStatement("SELECT name FROM items WHERE name LIKE '%!_%' ESCAPE '!'", engine).kind,
    ).toBe("derived");
  });

  it.each([
    // MySQL 9 reads `$$'$$` as a string: GET_LOCK is then code, and `-- '` a comment.
    "SELECT $$'$$ AS a, GET_LOCK(1, 0) -- '",
    "SELECT $tag$'$tag$ AS a",
    "SELECT price$ FROM items",
  ])("refuses `$` outside quotes, which MySQL 9 may read as a string: %s", async (sql) => {
    await refused(sql, /`\$` outside a string or a quoted identifier is refused/);
  });

  it.each(["SELECT '$$' AS a", "SELECT 1 AS `a$`", 'SELECT 1 AS "$"', "SELECT 1 -- $$"])(
    "takes `$` in a string, a quoted identifier or a comment: %s",
    (sql) => {
      expect(planStatement(sql, engine).kind).toBe("derived");
    },
  );

  // Found by review: MySQL 8.4 takes the first `-` of `1.5e--` for the exponent's sign,
  // so the second opens no comment (verified on 8.4.13: `SELECT 1.5e-- 7 AS a, 2 AS b` is -7 | 2).
  it.each([
    "SELECT 1.5e-- 1 AS a, GET_LOCK('x', 0) AS l",
    "SELECT .5e-- 1 AS a) AS x, (SELECT 2 AS b",
    "SELECT 1.e-- 1 AS a INTO @v",
    "SELECT 1.5E-- 1 AS a FROM items FOR UPDATE",
    "SELECT 1.5e-- 1 AS a; SELECT 2",
    "SELECT 1.5.5e-- 1 AS a",
    "SELECT 1.5e'x' AS a",
    // After a number, the dot does not qualify a name (verified on 8.4.13).
    "SELECT 1e5.5e-- 1 AS a, 2 AS b",
    "SELECT 0x1.5e-- 1 AS a, 2 AS b",
  ])("refuses a decimal number whose exponent has no digit: %s", async (sql) => {
    await refused(sql, /a decimal number whose exponent has no digit/);
  });

  it.each([
    "SELECT 1.5e-3 AS a",
    "SELECT 1.5E+3 AS a",
    // A qualified name, which MySQL reads as one too (verified on 8.4.13).
    "SELECT t1.email FROM t1",
    "SELECT t12.5e FROM t12",
    "SELECT 1 AS a FROM t1 WHERE t1.e-- 1\n = 3",
  ])("takes a complete exponent and a qualified name: %s", (sql) => {
    expect(planStatement(sql, engine).kind).toBe("derived");
  });

  it.each([
    "SELECT \u017Fervice_get_write_locks('ns', 'n', 0)",
    "SELECT S\u00C9RVICE_GET_WRITE_LOCKS('ns', 'n', 0)",
    "SELECT `version_tokens_lock_exclus\u0131ve`('t', 30)",
    "SELECT service_get_write_loc\u212As('ns', 'n', 0)",
    "SELECT \"\u017Fervice_release_locks\" ('ns')",
  ])("refuses a function called by a name with a non-ASCII character: %s", async (sql) => {
    await refused(sql, /a function called by a name with a non-ASCII character/);
  });

  it.each([
    "SELECT 1 AS pr\u00E9nom",
    "SELECT '\u017Fervice_get_write_locks(' AS a",
    "SELECT n AS `\u00E9t\u00E9` FROM t",
  ])("takes non-ASCII outside a function name: %s", (sql) => {
    expect(planStatement(sql, engine).kind).toBe("derived");
  });

  it.each([
    "SELECT 1 AS a # \u0000\n, 2 AS b",
    "SELECT 1 AS `a\u0000b`",
    "SELECT 1 AS a\u0000, 2 AS b",
    "SELECT 1 AS a\u001B",
  ])("refuses control characters: %j", async (sql) => {
    await refused(sql, /control characters are refused/);
  });

  it("takes tab, line feed, vertical tab, form feed and carriage return", () => {
    expect(planStatement("SELECT\t1\n AS\u000Ba\u000C,\r\n2 AS b", engine).kind).toBe("derived");
  });

  it("refuses an unterminated quote", async () => {
    await refused("SELECT 'a", /unterminated ' quote/);
    await refused("SELECT `a", /unterminated ` quote/);
  });

  it("warns on a sort without LIMIT, whatever a comment or a string says", () => {
    const warned = (sql: string) => planStatement(sql, engine).warnings.length > 0;
    expect(warned("SELECT id FROM items ORDER BY id LIMIT 5")).toBe(false);
    expect(warned("SELECT id FROM items ORDER BY id -- limit 5")).toBe(true);
    expect(warned("SELECT id, 'limit' AS l FROM items ORDER BY id, 'limit'")).toBe(true);
    expect(warned("SELECT id FROM items")).toBe(false);
  });

  it("refuses an unterminated comment", async () => {
    await refused("/* SELECT 1", /unterminated/);
  });

  it("scrubs a password from an error and from the log, as is and as escaped in JSON", async () => {
    const password = 'p"ss\\word-' + crypto.randomUUID();
    const pw = join(dir, "pw-quoted");
    writeFileSync(pw, password, { mode: 0o600 });
    const logged: string[] = [];
    // A dependency that fails with the password in its message, as a driver could.
    const reply = await call(
      "SELECT 1",
      { ...env, SQL_PASSWORD_PATH: pw },
      {
        log: (line: string) => logged.push(line),
        onRelay: () => {
          throw new Error(`driver failed: password=${password} json=${JSON.stringify(password)}`);
        },
      },
    );
    const escaped = JSON.stringify(password).slice(1, -1);
    expect(reply.isError).toBe(true);
    expect(String(reply.body.error)).toContain("password=[redacted]");
    expect(String(reply.body.error)).toContain('json="[redacted]"');
    const log = logged.join("");
    expect(log).toContain("[redacted]");
    for (const text of [String(reply.body.error), JSON.stringify(reply.body), log]) {
      expect(text).not.toContain(password);
      expect(text).not.toContain(escaped);
    }
  });

  it("refuses, closed, an account whose privileges cannot be read", async () => {
    // SHOW GRANTS failing, injected.
    const failing = {
      unsafe: () => Promise.reject(Object.assign(new Error("denied"), { errno: 1142 })),
    };
    expect(
      await accountCheck(failing, "read", engine).then(
        () => "accepted",
        (e: Error) => e.message,
      ),
    ).toMatch(
      new RegExp(
        `privileges could not be read \\(SHOW GRANTS failed\\).*\\(${engine === "mysql" ? "MySQL" : "MariaDB"} error 1142: denied\\)$`,
      ),
    );
  });

  // checkGrants: the account check, from the lines of SHOW GRANTS (shared with the write tool).
  it.each([
    ["SHOW GRANTS failed", null, /could not be read \(SHOW GRANTS failed\)/],
    ["no line", [], /unreadable answer/],
    ["a line that is not a grant", [USAGE, 42], /unreadable answer/],
    ["a line that is not a grant", ["something else"], /unreadable answer/],
    [
      "FILE",
      [USAGE.replace("USAGE", "FILE"), "GRANT SELECT ON `shop`.* TO `u`@`%`"],
      /FILE privilege/,
    ],
    ["FILE among others", ["GRANT SELECT, FILE, PROCESS ON *.* TO `u`@`%`"], /FILE privilege/],
    [
      "ALL PRIVILEGES on *.*",
      ["GRANT ALL PRIVILEGES ON *.* TO `root`@`%` WITH GRANT OPTION"],
      /FILE privilege/,
    ],
    ["ALL on *.*", ["GRANT ALL ON *.* TO `root`@`%`"], /FILE privilege/],
  ])("refuses an account: %s", (_, grants, reason) => {
    const verdict = checkGrants(grants, "read", engine);
    expect(verdict.refusal).toMatch(reason);
    expect(verdict.refusal).toContain("SELECT and SHOW VIEW on the database, without FILE");
  });

  it.each([
    ["a reader", [USAGE, "GRANT SELECT, SHOW VIEW ON `shop`.* TO `u`@`%`"], undefined],
    ["a writer", [USAGE, "GRANT SELECT, UPDATE ON `shop`.* TO `u`@`%`"], ["UPDATE"]],
    [
      "ALL PRIVILEGES on one database",
      ["GRANT ALL PRIVILEGES ON `shop`.* TO `u`@`%`"],
      ["ALL PRIVILEGES"],
    ],
    ["a role granted", [USAGE, "GRANT `updater`@`%` TO `u`@`%`"], undefined],
    [
      "a partial revoke",
      ["GRANT SELECT ON *.* TO `u`@`%`", "REVOKE SELECT ON `mysql`.* FROM `u`@`%`"],
      undefined,
    ],
  ])("accepts an account without FILE: %s", (_, grants, privileges) => {
    const verdict = checkGrants(grants, "read", engine);
    expect(verdict.refusal).toBeUndefined();
    expect(verdict.warning?.privileges).toEqual(privileges);
    if (privileges) expect(verdict.warning?.code).toBe("account_not_read_only");
  });

  it.each([
    ["8.0.11-TiDB-v7.5.0", /this server is not MySQL/],
    ["11.4.2-MariaDB", /^this server is MariaDB: choose the MariaDB engine$/],
    ["5.5.5-10.11.6-MariaDB-0+deb12u1", /^this server is MariaDB: choose the MariaDB engine$/],
    ["9.1.0", /MySQL 9\.1\.0 is not a supported series/],
    ["5.7.44", /MySQL 5\.7\.44 is not a supported series/],
    ["8.1.0", /not a supported series/],
  ])("refuses a server other than MySQL 8.0 or 8.4: %s", (version, reason) => {
    expect(sessionRefusal(server(version), "read", "mysql")).toMatch(reason);
  });

  it("tells MariaDB by its executable comment, whatever version it names itself with", () => {
    // `mariadbd --version=8.4.3` changes VERSION(), not what the server runs.
    expect(sessionRefusal(server("8.4.3", "utf8mb4", true), "read", "mysql")).toBe(
      "this server is MariaDB: choose the MariaDB engine",
    );
    expect(sessionRefusal(server("8.4.3", "utf8mb4", true), "read", "mariadb")).toMatch(
      /^this MariaDB server names its version 8\.4\.3, which does not tell its series: the MariaDB engine reads MariaDB 11\.4 and later only/,
    );
    expect(sessionRefusal(server("11.4.14-MariaDB", "utf8mb4", false), "read", "mariadb")).toMatch(
      /^this server is not MariaDB/,
    );
  });

  it("refuses a MariaDB server older than 11.4 by its executable comment, whatever its version says", async () => {
    // MariaDB runs `/*M!110400 … */` from 11.4 on: 0 is an older server.
    expect(
      sessionRefusal(server("11.8.10-MariaDB", "utf8mb4", true, false), "read", "mariadb"),
    ).toMatch(
      /^this MariaDB server is older than 11\.4, whatever version it names itself with \(11\.8\.10-MariaDB\): the MariaDB engine reads MariaDB 11\.4 and later only$/,
    );
    const sent: string[] = [];
    const session = {
      unsafe: async (query: string) => {
        sent.push(query);
        return [
          {
            id: 7,
            version: "11.4.14-MariaDB",
            charset: "utf8mb4",
            sql_mode: "",
            mariadb: 1,
            series: 0,
          },
        ];
      },
    };
    await expect(openSession(session, "read", "mariadb")).rejects.toThrow(
      /^this MariaDB server is older than 11\.4/,
    );
    expect(sent).toHaveLength(1);
    // MySQL skips both comments.
    expect(sessionRefusal(server("8.4.13", "utf8mb4", false, false), "read", "mysql")).toBeNull();
  });

  it.each(["8.4.13", "8.0.36-0ubuntu0.22.04.1", "8.0.40-log"])(
    "accepts MySQL 8.0 and 8.4, with a distribution suffix: %s",
    (version) => {
      expect(sessionRefusal(server(version), "read", "mysql")).toBeNull();
    },
  );

  it("accepts the character sets the lexer covers, and refuses the others", () => {
    for (const charset of ["utf8mb4", "utf8mb3", "utf8", "latin1", "ascii"]) {
      expect(sessionRefusal(server("8.4.13", charset), "read", "mysql")).toBeNull();
    }
    for (const charset of ["gbk", "big5", "sjis", "cp932"]) {
      expect(sessionRefusal(server("8.4.13", charset), "read", "mysql")).toMatch(
        /character set .* cannot tell strings from code/,
      );
    }
  });

  it("refuses a password too short to be scrubbed from messages", async () => {
    const pw = join(dir, "pw-short");
    writeFileSync(pw, "abc", { mode: 0o600 });
    const { body } = await call("SELECT 1", { ...env, SQL_PASSWORD_PATH: pw });
    expect(body).toEqual({ refused: true, reason: "the password is shorter than 4 characters" });
  });

  it.each(["1.3.9", "1.5.0"])(
    "refuses to run on Bun %s, which it is not verified on",
    async (v) => {
      const { body } = await call("SELECT 1", env, { bunVersion: v });
      expect(body.refused).toBe(true);
      expect(String(body.reason)).toContain(`Bun ${BUN_RANGE} (found ${v})`);
    },
  );

  describe("the gate on a connection in TLS", () => {
    const record = (type: number, length: number) => {
      const header = Buffer.from([type, 3, type === 22 ? 1 : 3, 0, 0]);
      header.writeUInt16BE(length, 3);
      return Buffer.concat([header, Buffer.alloc(length, 0x7a)]);
    };
    const HELLO = record(22, 512);
    const TLS = Buffer.concat([HELLO, record(20, 1), record(23, 0), record(23, 16_384 + 256)]);
    const PG_REQUEST = Buffer.from("0000000804d2162f", "hex");
    const mysqlRequest = (flags: number) => {
      const packet = Buffer.alloc(36);
      packet.writeUIntLE(32, 0, 3);
      packet[3] = 1;
      packet.writeUInt32LE(flags, 4);
      return packet;
    };
    /** What leaves for the database when the client sends `bytes` in pieces of `size`. */
    const through = async (engine: string, bytes: Buffer, size: number) => {
      let refused = 0;
      const gate = new TlsGate(engine, () => refused++);
      const out: Buffer[] = [];
      gate.on("data", (chunk: Buffer) => out.push(chunk));
      const ended = new Promise((resolve) => gate.once("end", resolve));
      for (let i = 0; i < bytes.length; i += size) gate.write(bytes.subarray(i, i + size));
      gate.end();
      await ended;
      return { left: Buffer.concat(out).toString("hex"), refused };
    };
    const PG_STARTUP = Buffer.concat([
      Buffer.from("0000003900030000", "hex"),
      Buffer.from("user\0reader\0database\0shop\0\0"),
    ]);
    // A login packet whose length reads as the start of a TLS record: 0x16, 0x03.
    const MYSQL_LOGIN = Buffer.concat([Buffer.from([0x16, 0x03, 0, 2]), Buffer.alloc(0x316, 0x61)]);
    const SSL = 0x0800;

    for (const size of [1, 7, 4096]) {
      it.each([
        ["postgresql", PG_REQUEST],
        ["mysql", mysqlRequest(0x200 | SSL)],
        ["mariadb", mysqlRequest(0x200 | SSL)],
      ] as const)(`lets %s through once TLS starts, in pieces of ${size}`, async (engine, req) => {
        const bytes = Buffer.concat([req, TLS, record(21, 26)]);
        expect(await through(engine, bytes, size)).toEqual({
          left: bytes.toString("hex"),
          refused: 0,
        });
      });

      it.each([
        ["postgresql", "no request for TLS", Buffer.alloc(0), PG_STARTUP],
        ["postgresql", "the request, then clear text", PG_REQUEST, PG_STARTUP],
        ["postgresql", "TLS, then clear text", Buffer.concat([PG_REQUEST, TLS]), PG_STARTUP],
        ["mariadb", "TLS, then clear text", Buffer.concat([mysqlRequest(SSL), TLS]), MYSQL_LOGIN],
        ["postgresql", "a record that opens on data", PG_REQUEST, record(23, 16)],
        ["postgresql", "a record too long", PG_REQUEST, record(22, 18_433)],
        ["mysql", "a login without the TLS flag", Buffer.alloc(0), mysqlRequest(0x200)],
        ["mysql", "no request for TLS", Buffer.alloc(0), MYSQL_LOGIN],
        ["mariadb", "the request, then clear text", mysqlRequest(SSL), MYSQL_LOGIN],
      ] as const)(`stops %s at %s, in pieces of ${size}`, async (engine, _case, allowed, clear) => {
        expect(await through(engine, Buffer.concat([allowed, clear, clear]), size)).toEqual({
          left: allowed.toString("hex"),
          refused: 1,
        });
      });
    }
  });

  it("refuses an engine it does not support, and a missing egress route", async () => {
    const pg = await call("SELECT 1", { ...env, SQL_ENGINE: "postgres" });
    expect(String(pg.body.reason)).toMatch(/engine "postgres" is not supported/);
    const { HTTPS_PROXY: _, ...noProxy } = env;
    const direct = await call("SELECT 1", noProxy);
    expect(String(direct.body.reason)).toMatch(/never dials the database directly/);
  });
});

describe.each(ENGINES)("sql_execute refusals on %s, before any connection", (engine) => {
  let dir: string;
  let env: Env;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sql-mcp-offline-write-"));
    env = { ...offlineEnv(dir), SQL_ENGINE: engine };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const refused = async (sql: string, reason: RegExp) => {
    const { isError, body } = await execute(sql, env);
    expect({ sql, isError, refused: body.refused }).toEqual({ sql, isError: true, refused: true });
    expect(String(body.reason)).toMatch(reason);
  };

  it.each([
    "INSERT INTO notes (body) VALUES ('x'); DROP TABLE victim",
    "UPDATE notes SET body = ';'; DELETE FROM notes",
    "DELETE FROM notes WHERE id = 1 -- c\n; DROP TABLE victim",
    "INSERT INTO notes (body) VALUES ('x');/* c */DROP TABLE victim",
  ])("refuses a second statement: %s", async (sql) => {
    await refused(sql, /one statement per call/);
  });

  it.each([
    ["CREATE PROCEDURE p() BEGIN UPDATE notes SET body = 'a'; DELETE FROM notes; END", "PROCEDURE"],
    ["create procedure p() select 1", "PROCEDURE"],
    ["/* c */ CREATE DEFINER = `root`@`%` PROCEDURE p() SELECT 1", "PROCEDURE"],
    ["CREATE DEFINER = CURRENT_USER() FUNCTION f() RETURNS INT DETERMINISTIC RETURN 1", "FUNCTION"],
    ["CREATE AGGREGATE FUNCTION f RETURNS STRING SONAME 'f.so'", "FUNCTION"],
    [
      "CREATE DEFINER='u'@'h' TRIGGER t BEFORE INSERT ON notes FOR EACH ROW SET NEW.body = 'x'",
      "TRIGGER",
    ],
    ["CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO DELETE FROM notes", "EVENT"],
  ])("refuses to create a stored program, and says why: %s", async (sql, kind) => {
    await refused(
      sql,
      new RegExp(
        `does not create procedures, functions, triggers or events \\(CREATE ${kind}\\): ${
          engine === "mysql"
            ? "MySQL does not run it as a prepared statement, the only form this tool sends"
            : "its body holds statements this tool never reads"
        }`,
      ),
    );
  });

  it.each(["CALL add_note()", "call shop.add_note", "/* c */ CALL p(1, 'a')"])(
    "refuses CALL: %s",
    async (sql) => {
      await refused(sql, /CALL is refused by the write tool: a procedure runs several statements/);
    },
  );

  it.each([
    "ALTER USER CURRENT_USER() IDENTIFIED BY 'x'",
    "alter user 'u'@'%' ACCOUNT LOCK",
    "SET PASSWORD = 'x'",
    "SET PASSWORD FOR 'u'@'%' = 'x'",
    "CREATE USER 'u'@'%' IDENTIFIED BY 'x'",
    "DROP USER 'u'@'%'",
    "RENAME USER 'u'@'%' TO 'v'@'%'",
    "CREATE ROLE r",
    "DROP ROLE r",
    "GRANT SELECT ON shop.* TO 'u'@'%'",
    "REVOKE SELECT ON shop.* FROM 'u'@'%'",
    "SET DEFAULT ROLE ALL TO 'u'@'%'",
    "SET ROLE ALL",
  ])("refuses account management: %s", async (sql) => {
    await refused(sql, /account management .* is refused by the write tool/);
  });

  it.each([
    "UPDATE mysql.user SET authentication_string = '' WHERE user = 'u'",
    "UPDATE `mysql`.`user` SET plugin = 'x'",
    "INSERT INTO mysql . global_grants VALUES ('u', '%', 'SUPER', 'N')",
    "DELETE FROM MySQL.role_edges",
    "DELETE FROM mysql . user WHERE 1 = 0",
    "UPDATE notes JOIN `mysql`.db ON 1 = 1 SET body = 'x'",
    'UPDATE "mysql"."user" SET plugin = \'x\'',
  ])("refuses a statement that names MySQL's own schema: %s", async (sql) => {
    await refused(sql, ownSchemaRefusal(engine, "write"));
  });

  it.each([
    "CREATE DEFINER = root@localhost VIEW v AS SELECT 1",
    "CREATE OR REPLACE ALGORITHM = MERGE DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW v AS SELECT 1",
    "ALTER DEFINER = CURRENT_USER VIEW v AS SELECT 1",
    "create /* c */ definer\n= 'root'@'%' view v as select 1",
  ])("refuses a DEFINER clause: %s", async (sql) => {
    await refused(sql, /a DEFINER clause is refused by the write tool/);
  });

  it.each([
    ...SERVER_SESSION_READS,
    "UPDATE performance_schema.threads SET INSTRUMENTED = 'NO'",
    "INSERT INTO notes (body) SELECT INFO FROM information_schema.PROCESSLIST",
  ])("refuses the server's sessions: %s", async (sql) => {
    await refused(sql, /the server's sessions .* are refused by the write tool/);
  });

  it.each([
    ...NON_ASCII_QUALIFIED,
    "UPDATE `mysqł`.user SET plugin = 'x'",
    "UPDATE myſql.user SET plugin = 'x'",
    "UPDATE myßql.user SET plugin = 'x'",
    "INSERT INTO notes (body) SELECT INFO FROM information_schema.PROCEßSLIST",
  ])("refuses a non-ASCII name in a qualifier: %s", async (sql) => {
    await refused(sql, nonAsciiQualifiedRefusal("write"));
  });

  it.each([
    "INSERT INTO clients (prénom) VALUES ('x')",
    "UPDATE clients SET `prénom` = 'x'",
    'INSERT INTO notes (body) VALUES ("café. ok")',
    "UPDATE clients c SET c.prénom = 'x' WHERE c.id = 1",
    "INSERT INTO shop.clients (prénom) SELECT c.prénom FROM shop.clients c",
  ])("writes a non-ASCII name in the last segment or away from any dot: %s", (sql) => {
    expect(planWrite(sql, engine)).toBe(sql);
  });

  it.each(NEAR_SESSION_NAMES)(
    "writes a table of the database with a close name: shop.%s",
    (name) => {
      const sql = `INSERT INTO shop.${name} (id) VALUES (1)`;
      expect(planWrite(sql, engine)).toBe(sql);
    },
  );

  it.each([
    "ALTER PROCEDURE add_note SQL SECURITY DEFINER",
    "alter function f COMMENT 'x'",
    "ALTER EVENT e DISABLE",
  ])("refuses to alter a stored program: %s", async (sql) => {
    await refused(sql, /this tool does not alter procedures, functions or events \(ALTER [A-Z]+\)/);
  });

  it.each([
    "CREATE VIEW v AS SELECT 1",
    "CREATE SQL SECURITY DEFINER VIEW v AS SELECT 1",
    "INSERT INTO notes (body) VALUES ('DEFINER = root')",
    "UPDATE notes SET definer = 'x'",
  ])("takes a view without DEFINER, and the word elsewhere: %s", (sql) => {
    expect(planWrite(sql, engine)).toBe(sql);
  });

  it.each([
    "UPDATE mysql/**/.user SET plugin = 'x'",
    "UPDATE mysql\n.user SET plugin = 'x'",
    "UPDATE `mysql`/* c */.`user` SET plugin = 'x'",
  ])("refuses MySQL's own schema across comments and line breaks: %s", async (sql) => {
    await refused(sql, ownSchemaRefusal(engine, "write"));
  });

  it.each([
    "CREATE TABLE mysql_logs (id INT)",
    "INSERT INTO notes (body) VALUES ('mysql.user')",
    "INSERT INTO notes (body) VALUES ('x') /* mysql.user */",
    "UPDATE `mysql.user` SET v = 1",
    "INSERT INTO mysqlx.t VALUES (1)",
  ])("takes a statement that only mentions mysql: %s", (sql) => {
    expect(planWrite(sql, engine)).toBe(sql);
  });

  it.each([
    "KILL 42",
    "KILL QUERY 42",
    "kill connection 42",
    "FLUSH PRIVILEGES",
    "FLUSH TABLES WITH READ LOCK",
    "RESET MASTER",
    "PURGE BINARY LOGS BEFORE NOW()",
    "SHUTDOWN",
    "RESTART",
    "SET GLOBAL max_connections = 1",
    "SET PERSIST max_connections = 1",
    "SET PERSIST_ONLY max_connections = 1",
    "SET @@global.max_connections = 1",
    "SET @@persist.max_connections = 1",
    "SET @@PERSIST_ONLY.max_connections = 1",
    "SET /* c */ GLOBAL max_connections = 1",
    "SET @@global/**/.max_connections = 1",
    "SET @@`global`.max_connections = 1",
    "CACHE INDEX notes IN hot",
    "LOAD INDEX INTO CACHE notes",
    "SET @x = 1, GLOBAL max_connections = 1",
    "INSTALL PLUGIN p SONAME 'p.so'",
    "UNINSTALL COMPONENT 'file://c'",
    "CHANGE REPLICATION SOURCE TO SOURCE_HOST = 'h'",
    "CHANGE MASTER TO MASTER_HOST = 'h'",
    "START REPLICA",
    "STOP SLAVE",
    "START GROUP_REPLICATION",
    "LOCK TABLES notes WRITE",
    "UNLOCK TABLES",
    "LOCK INSTANCE FOR BACKUP",
    "UNLOCK INSTANCE",
    "ALTER INSTANCE ROTATE INNODB MASTER KEY",
    "CLONE LOCAL DATA DIRECTORY = '/tmp/c'",
    "BINLOG 'abc'",
  ])("refuses server administration: %s", async (sql) => {
    await refused(sql, /server administration .* is refused by the write tool/);
  });

  it.each(["ALTER TABLE notes ADD COLUMN killed INT", "UPDATE notes SET body = 'SET GLOBAL'"])(
    "keeps what it took before that looks like administration: %s",
    (sql) => {
      expect(planWrite(sql, engine)).toBe(sql);
    },
  );

  it.each(["CREATE TABLE users (id INT)", "DROP TABLE user_roles"])(
    "takes statements that only look like account management: %s",
    (sql) => {
      expect(planWrite(sql, engine)).toBe(sql);
    },
  );

  // The write tool runs these forms only; everything else is refused by its first words.
  it.each([
    "INSERT INTO notes (body) VALUES ('a')",
    "insert ignore into notes (body) values ('a')",
    "REPLACE INTO notes (id, body) VALUES (1, 'a')",
    "UPDATE notes SET body = 'a'",
    "DELETE FROM notes WHERE id = 1",
    "TRUNCATE notes",
    "TRUNCATE TABLE notes",
    "RENAME TABLE notes TO notes2",
    "CREATE TABLE t (a INT)",
    "CREATE TABLE IF NOT EXISTS t (a INT)",
    "CREATE TEMPORARY TABLE t (a INT)",
    "CREATE OR REPLACE TABLE t (a INT)",
    "CREATE OR REPLACE TEMPORARY TABLE t (a INT)",
    "CREATE TABLE t2 LIKE notes",
    "CREATE TABLE t2 AS SELECT * FROM notes",
    "CREATE INDEX i ON notes (body)",
    "CREATE UNIQUE INDEX i ON notes (body)",
    "CREATE FULLTEXT INDEX i ON notes (body)",
    "CREATE SPATIAL INDEX i ON places (pos)",
    "CREATE VIEW v AS SELECT 1",
    "CREATE OR REPLACE VIEW v AS SELECT 1",
    "CREATE ALGORITHM = MERGE VIEW v AS SELECT 1",
    "CREATE OR REPLACE ALGORITHM=TEMPTABLE SQL SECURITY INVOKER VIEW v AS SELECT 1",
    "ALTER TABLE notes ADD c INT",
    "ALTER IGNORE TABLE notes ADD c INT",
    "ALTER ONLINE TABLE notes ADD c INT",
    "DROP TABLE t",
    "DROP TABLE IF EXISTS t",
    "DROP TEMPORARY TABLE IF EXISTS t",
    "DROP TABLES t, u",
    "DROP INDEX i ON notes",
    "DROP VIEW IF EXISTS v",
    "/* c */ create/**/table t (a INT)",
  ])("runs a statement of the accepted forms: %s", (sql) => {
    expect(planWrite(sql, engine)).toBe(sql);
  });

  it.each([
    // MariaDB prepares a compound statement, which runs several (verified on 11.4).
    "BEGIN NOT ATOMIC END",
    "BEGIN NOT ATOMIC INSERT INTO notes (body) VALUES ('a') END",
    "begin",
    "IF 1 THEN DELETE FROM notes END IF",
    "CASE WHEN 1 THEN DELETE FROM notes END CASE",
    "LOOP LEAVE x END LOOP",
    "WHILE 1 DO DELETE FROM notes END WHILE",
    "REPEAT DELETE FROM notes UNTIL 1 END REPEAT",
    "FOR i IN 1..3 DO DELETE FROM notes END FOR",
    "DECLARE x INT",
    "SET @x = 1",
    "SET SESSION sql_mode = ''",
    "SET autocommit = 0",
    "SET @password = 'x'",
    "SET STATEMENT max_statement_time = 0 FOR UPDATE notes SET body = 'a'",
    "DO SLEEP(1)",
    "HANDLER notes OPEN",
    "LOAD DATA INFILE '/etc/passwd' INTO TABLE notes",
    "LOAD XML INFILE 'x' INTO TABLE notes",
    "START TRANSACTION",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT s",
    "XA START 'x'",
    "ANALYZE TABLE notes",
    "OPTIMIZE TABLE notes",
    "CHECK TABLE notes",
    "REPAIR TABLE notes",
    "CHECKSUM TABLE notes",
    "SIGNAL SQLSTATE '45000'",
    "CREATE DATABASE other",
    "CREATE SCHEMA other",
    "DROP DATABASE shop",
    "DROP SCHEMA shop",
    "ALTER DATABASE shop CHARACTER SET utf8mb4",
    "CREATE SEQUENCE s",
    "DROP SEQUENCE s",
    "ALTER SEQUENCE s RESTART",
    "CREATE OR REPLACE SEQUENCE s",
    "CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (HOST 'h')",
    "DROP SERVER s",
    "CREATE TABLESPACE ts ADD DATAFILE 'ts.ibd'",
    "CREATE LOGFILE GROUP g ADD UNDOFILE 'u'",
    "CREATE PACKAGE p AS FUNCTION f RETURN INT END",
    "DROP PROCEDURE IF EXISTS p",
    "DROP FUNCTION f",
    "DROP TRIGGER t",
    "DROP EVENT e",
    "CREATE OR REPLACE INDEX i ON notes (body)",
    "CREATE TEMPORARY VIEW v AS SELECT 1",
    "CREATE SPATIAL REFERENCE SYSTEM 4120 NAME 'x'",
    "IMPORT TABLE FROM 'x.sdi'",
    "HELP 'contents'",
  ])("refuses a statement outside the accepted forms: %s", async (sql) => {
    await refused(
      sql,
      /^this statement is not one the write tool runs \(it starts with [^)]+\): it runs INSERT, REPLACE, UPDATE, DELETE.* DROP VIEW\. Read with sql_query\.$/,
    );
  });

  it.each([
    "WITH x AS (SELECT 1 AS n) UPDATE notes, x SET body = 'w' WHERE notes.id = x.n",
    "WITH RECURSIVE x (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM x WHERE n < 3) DELETE FROM notes WHERE id IN (SELECT n FROM x)",
  ])("runs a WITH that leads an UPDATE or a DELETE on MySQL: %s", (sql) => {
    expect(planWrite(sql, "mysql")).toBe(sql);
  });

  it.each([
    "WITH x AS (SELECT 1) BEGIN NOT ATOMIC END",
    "WITH x AS (SELECT 1) INSERT INTO notes (body) VALUES ('a')",
    "WITH x AS (SELECT 1) DO 1",
    "WITH x AS (SELECT 1)",
  ])("refuses a WITH that leads no UPDATE or DELETE: %s", async (sql) => {
    await refused(sql, /not one the write tool runs|this tool writes, and [A-Z]+ reads/);
  });

  it.each([
    "WITH x AS (SELECT 1) SELECTé DELETE FROM notes",
    "WITH x AS (SELECT 1) y UPDATE notes SET body = 'a'",
    "WITH x AS (SELECT 1), y DELETE FROM notes",
    "WITH x AS (SELECT 1) AS (SELECT 2) DELETE FROM notes",
  ])("refuses a WITH whose common table expressions hold another word: %s", async (sql) => {
    await refused(sql, /^this statement is not one the write tool runs \(it starts with WITH\)/);
  });

  // Defence in depth: a table whose rows live on another server, which the
  // server reaches with the credentials the statement holds (FEDERATED,
  // CONNECT, SPIDER), and the server matches an engine's name loosely: MySQL
  // 8.4 reads FÉDÉRATED as FEDERATED, MariaDB 11.8 reads ı and ſ as i and s
  // (verified). Only local engines, named in ASCII letters, pass.
  it.each([
    "CREATE TABLE r (a INT) ENGINE = FEDERATED CONNECTION = 'mysql://u:p@h/db/t'",
    "CREATE TABLE r (a INT) ENGINE=FEDERATED",
    "CREATE TABLE r (a INT) ENGINE FEDERATED",
    "CREATE TABLE r (a INT) engine = federated",
    "CREATE TABLE r (a INT) ENGINE = `FEDERATED`",
    "CREATE TABLE r (a INT) ENGINE = 'FEDERATED'",
    "CREATE TABLE r (a INT) ENGINE /* c */ = CONNECT TABLE_TYPE = MYSQL",
    "CREATE TABLE r (a INT) ENGINE = SPIDER",
    "CREATE OR REPLACE TABLE r (a INT) ENGINE = CONNECT",
    "CREATE TABLE r (a INT) PARTITION BY HASH (a) (PARTITION p0 ENGINE = SPIDER)",
    "ALTER TABLE notes ENGINE = FEDERATED",
    "ALTER TABLE notes CONNECTION = 'mysql://u:p@h/db/t'",
    "ALTER TABLE notes CONNECTION 'mysql://u:p@h/db/t'",
    "CREATE TABLE r (a INT) CONNECTION='mysql://u:p@h/db/t'",
    'CREATE TABLE r (a INT) ENGINE=SPıDER COMMENT=\'wrapper "mysql", host "10.0.0.1", user "u", password "p"\'',
    "ALTER TABLE notes ENGINE ſpider",
    "CREATE TABLE r (a INT) PARTITION BY HASH (a) (PARTITION p0 ENGINE=SPıDER)",
    "CREATE TABLE r (a INT) PARTITION BY RANGE (a) SUBPARTITION BY HASH (a) (PARTITION p0 VALUES LESS THAN (10) (SUBPARTITION s0 ENGINE = SPıDER))",
    "CREATE TABLE r (a INT) ENGINE=FÉDÉRATED",
    "CREATE TABLE r (a INT) ENGINE=MÉMORY",
    "CREATE TABLE r (a INT) ENGINE=ınnodb",
    "CREATE TABLE r (a INT) ENGINE=`spider`",
    "CREATE TABLE r (a INT) ENGINE=`SPıDER`",
    "CREATE TABLE r (a INT) ENGINE='InnoDB'",
    "CREATE TABLE r (a INT) ENGINE=BLACKHOLE",
    "CREATE TABLE r (a INT) ENGINE",
    // A column named engine is the keyword to this reading: quote it.
    "CREATE TABLE r (engine VARCHAR(10))",
  ])("refuses an engine other than a local one named in ASCII, and CONNECTION: %s", async (sql) => {
    await refused(
      sql,
      /^a storage engine other than InnoDB, MyISAM, Aria, MEMORY, HEAP, CSV and ARCHIVE, named in ASCII letters, and a CONNECTION clause are refused by the write tool: /,
    );
  });

  it.each([
    "CREATE TABLE t (a INT) ENGINE = InnoDB",
    "CREATE TABLE t (a INT) ENGINE=InnoDB",
    "CREATE TABLE t (a INT) ENGINE = innodb",
    "CREATE TABLE t (a INT) ENGINE=`InnoDB`",
    "CREATE TABLE t (a INT) ENGINE MEMORY",
    "CREATE TABLE t (a INT) ENGINE=Aria",
    "CREATE TABLE t (a INT) ENGINE=MyISAM",
    "CREATE TABLE t (a INT) ENGINE=HEAP",
    "CREATE TABLE t (a INT) ENGINE=CSV",
    "CREATE TABLE t (a INT) ENGINE=ARCHIVE",
    "CREATE TABLE t (a INT) PARTITION BY HASH (a) (PARTITION p0 ENGINE = InnoDB)",
    "CREATE TABLE t (`engine` VARCHAR(10), connection VARCHAR(10))",
    "CREATE TABLE t (a INT) ENGINE_ATTRIBUTE = '{}'",
    "ALTER TABLE notes ADD connection INT",
    "ALTER TABLE notes ENGINE = InnoDB",
    "CREATE VIEW v AS SELECT engine FROM notes",
    "UPDATE notes SET body = 'ENGINE = FEDERATED CONNECTION = x'",
  ])(
    "runs a table kept on this server, and the words engine and connection as names: %s",
    (sql) => {
      expect(planWrite(sql, engine)).toBe(sql);
    },
  );

  it("runs a WITH whose common table expressions are quoted names and column lists", () => {
    const sql =
      "WITH `x` (`n`) AS (SELECT 1), y AS (SELECT 2) DELETE FROM notes WHERE id IN (SELECT n FROM `x`)";
    expect(planWrite(sql, "mysql")).toBe(sql);
  });

  // MySQL does not prepare ALTER VIEW (error 1295), MariaDB does not parse a
  // WITH that leads an UPDATE or a DELETE (error 1064): verified on MySQL 8.4,
  // MariaDB 11.4 and 11.8.
  const ALTER_VIEWS = [
    "ALTER VIEW v AS SELECT 2",
    "ALTER ALGORITHM = MERGE SQL SECURITY INVOKER VIEW v AS SELECT 2",
  ];
  const WITH_WRITES = [
    "WITH x AS (SELECT 1 AS n) UPDATE notes, x SET body = 'w' WHERE notes.id = x.n",
    "WITH x AS (SELECT 1 AS n) DELETE FROM notes WHERE id IN (SELECT n FROM x)",
  ];

  it.each(engine === "mysql" ? ALTER_VIEWS : WITH_WRITES)(
    "refuses a form the server does not run, with what to write instead: %s",
    async (sql) => {
      await refused(
        sql,
        engine === "mysql"
          ? /^ALTER VIEW is refused by the write tool on MySQL: MySQL does not run it as a prepared statement, the only form this tool sends .*: redefine the view with CREATE OR REPLACE VIEW$/
          : /^a WITH that leads an UPDATE or a DELETE is refused by the write tool on MariaDB, which does not accept that form: write the common table expression as a subquery or a derived table in the UPDATE or the DELETE$/,
      );
    },
  );

  it.each(engine === "mysql" ? WITH_WRITES : ALTER_VIEWS)(
    "runs the form this engine runs: %s",
    (sql) => {
      expect(planWrite(sql, engine)).toBe(sql);
    },
  );

  it("lists the forms this engine runs when it refuses a statement", async () => {
    const text = String((await execute("DO 1", env)).body.reason);
    const withWrites = "(a WITH may lead an UPDATE or a DELETE)";
    const alterView = "ALTER [ALGORITHM = …] [SQL SECURITY …] VIEW";
    if (engine === "mysql") {
      expect(text).toContain(withWrites);
      expect(text).not.toContain(alterView);
    } else {
      expect(text).not.toContain(withWrites);
      expect(text).toContain(alterView);
    }
  });

  it.each([
    // A keyword joined to a character MySQL and MariaDB read as part of a name
    // is another word to them: INSERTé is a name, and with a colon a label.
    "INSERTé INTO notes (body) VALUES ('a')",
    "TRUNCATEé notes",
    "CREATE TABLEé t (a INT)",
    "CREATE OR REPLACE VIEWé v AS SELECT 1",
    "ALTER TABLEé notes ADD c INT",
    "DROP TABLEé t",
    "DROP INDEXé i ON notes",
    "RENAME TABLEé t TO u",
    "DELETE`notes` WHERE id = 1",
    "UPDATE`notes` SET body = 'a'",
    "INSERT\u00a0INTO notes (body) VALUES ('a')",
    "CREATE\u00a0TABLE t (a INT)",
    "\u00a0INSERT INTO notes (body) VALUES ('a')",
    "WITH x AS (SELECT 1) UPDATEé notes SET body = 'w'",
    "WITH x AS (SELECT 1) DELETE`notes` WHERE id = 1",
    "WITH x AS (SELECT 1) SELECT*FROM notes FOR UPDATE",
  ])(
    "refuses a keyword of the accepted forms joined to anything but a space or a parenthesis: %s",
    async (sql) => {
      await refused(sql, /^this statement is not one the write tool runs|this tool writes, and/);
    },
  );

  it.each([MSSQL_WRITE, "UPDATE notes SET body = 'a' WHERE [id] = 1"])(
    "refuses a square bracket outside quotes, a quote under MariaDB's MSSQL mode: %s",
    async (sql) => {
      await refused(sql, bracketRefusal("write"));
    },
  );

  it.each([
    ["INSERTé INTO notes (body) VALUES ('a')", "INSERTé"],
    ["insertÉ INTO notes (body) VALUES ('a')", "INSERTÉ"],
    ["ınsert INTO notes (body) VALUES ('a')", "ıNSERT"],
  ])("names the first word as written when it refuses: %s", async (sql, word) => {
    await refused(
      sql,
      new RegExp(`^this statement is not one the write tool runs \\(it starts with ${word}\\)`),
    );
  });

  it.each([
    "INSERT INTO notes VALUES ('a:b')",
    "UPDATE notes SET body = '12:30'",
    "INSERT INTO notes(body) VALUES ('a')",
    "INSERT INTO notes (body) VALUES ('a') -- note: a comment",
    "INSERT/* c: d */INTO notes (body) VALUES ('a')",
    "CREATE TABLE t(a INT)",
    "WITH x AS (SELECT 1 AS n) DELETE FROM notes WHERE id IN (SELECT n FROM x)",
    "WITH x AS (SELECT 1 AS n)DELETE FROM notes WHERE id IN (SELECT n FROM x)",
  ])("runs a statement whose colons sit in strings or comments: %s", (sql) => {
    // MariaDB does not accept a WITH that leads a write.
    expect(planWrite(sql, sql.startsWith("WITH") ? "mysql" : engine)).toBe(sql);
  });

  it.each([
    // MariaDB reads `name:` as a label, which opens a compound statement.
    "lbl: BEGIN NOT ATOMIC END",
    "lbl : LOOP LEAVE lbl END LOOP",
    // TRUNCATE is no reserved word: as a label, it still opens a compound statement.
    "truncate: BEGIN NOT ATOMIC END",
    "TRUNCATE : LOOP LEAVE truncate END LOOP",
    "Rename: REPEAT DO 1 UNTIL 1 END REPEAT",
    "INSERTé: BEGIN NOT ATOMIC END",
    "`x`: BEGIN NOT ATOMIC END",
    "x : LOOP",
    "UPDATE t SET a = 1 WHERE b = :x",
    "UPDATE notes SET body = (SELECT @x := 'a')",
  ])("refuses a colon outside strings and comments: %s", async (sql) => {
    await refused(sql, /^a colon outside quotes and comments is refused by the write tool/);
  });

  it.each(DYNAMIC_PREPARATION)("refuses dynamic preparation: %s", async (sql) => {
    await refused(
      sql,
      /dynamic preparation \(EXECUTE IMMEDIATE, PREPARE, EXECUTE, DEALLOCATE\) is refused by the write tool/,
    );
  });

  it.each(DYNAMIC_PREPARATION_WORDS)(
    "takes the same words in strings, comments and quoted names: %s",
    (sql) => {
      expect(planWrite(sql, engine)).toBe(sql);
    },
  );

  it.each(USE_STATEMENTS)("refuses USE in plain words: %s", async (sql) => {
    await refused(
      sql,
      /^USE is refused by the write tool: every call works on the connection's database/,
    );
  });

  it.each(EXECUTABLE_COMMENTS)(
    "refuses the executable comment %s, never read as a comment",
    async (opening) => {
      await refused(
        `INSERT INTO notes (body) VALUES ('a') ${opening} , ('b') */`,
        /executable comments .* refused by the write tool/,
      );
      await refused(
        `${opening} DROP TABLE victim */ DELETE FROM notes`,
        /executable comments .* refused by the write tool/,
      );
    },
  );

  it.each([
    "CREATE TABLE t (a INT) DATA DIRECTORY = '/tmp'",
    "CREATE TABLE t (a INT) INDEX DIRECTORY='/tmp'",
    "create table t (a int) data/* c */directory '/tmp'",
    "CREATE TABLE t (a INT) ENGINE=MyISAM DATA\nDIRECTORY = '/tmp' INDEX DIRECTORY = '/tmp'",
    "CREATE TABLE t (a INT) PARTITION BY HASH(a) (PARTITION p0 DATA DIRECTORY = '/tmp')",
    "ALTER TABLE t PARTITION BY HASH(a) (PARTITION p0 INDEX DIRECTORY = '/tmp')",
  ])("refuses DATA DIRECTORY and INDEX DIRECTORY: %s", async (sql) => {
    await refused(sql, /DATA DIRECTORY and INDEX DIRECTORY are refused by the write tool/);
  });

  it.each([
    "CREATE TABLE data_directory (a INT)",
    "CREATE TABLE `data directory` (a INT)",
    "INSERT INTO notes (body) VALUES ('DATA DIRECTORY')",
    "CREATE TABLE t (a INT) -- DATA DIRECTORY = '/tmp'",
    "CREATE TABLE t (a INT)",
  ])("takes the words elsewhere, and a table without the clause: %s", (sql) => {
    expect(planWrite(sql, engine)).toBe(sql);
  });

  it.each([
    "SELECT * FROM notes",
    "(SELECT 1)",
    "TABLE notes",
    "VALUES ROW(1)",
    "SHOW TABLES",
    "EXPLAIN UPDATE notes SET body = 'x'",
    "DESCRIBE notes",
    "desc notes",
    "WITH x AS (SELECT 1 AS n) SELECT * FROM x",
    "WITH RECURSIVE x (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM x WHERE n < 3) TABLE x",
  ])("sends a read to sql_query: %s", async (sql) => {
    await refused(sql, /this tool writes, and [A-Z]+ reads: run it with sql_query/);
  });

  it.each([
    ["", /is empty/],
    ["  ;  ", /is empty/],
    ["/* only a comment */", /starts with no keyword/],
    ["'INSERT'", /starts with no keyword/],
  ])("refuses a statement with no keyword: %j", async (sql, reason) => {
    await refused(sql, reason);
  });

  it.each([
    [
      String.raw`INSERT INTO notes (body) VALUES ('a\'); DROP TABLE victim; -- ')`,
      /a backslash is refused anywhere/,
    ],
    ["INSERT INTO notes (body) VALUES ($$x$$)", /`\$` outside a string/],
    ["INSERT INTO notes (body) VALUES ('a')\x00", /control characters are refused/],
    [
      "/*!50000 DROP TABLE victim */ DELETE FROM notes",
      /executable comments .* refused by the write tool/,
    ],
    [
      "INSERT /*+ SET_VAR(foreign_key_checks = OFF) */ INTO notes (body) VALUES ('a')",
      /optimizer hints .* refused by the write tool/,
    ],
    ["UPDATE notes SET body = 1.5e-- 1\n WHERE id = 1", /exponent has no digit/],
    ["INSERT INTO notes (body) VALUES ('a", /unterminated ' quote/],
  ])("refuses a text MySQL could read otherwise: %s", async (sql, reason) => {
    await refused(sql, reason);
  });

  it.each([
    [
      "INSERT INTO notes (body) VALUES ('a;b'), (\"c;d\");",
      "INSERT INTO notes (body) VALUES ('a;b'), (\"c;d\")",
    ],
    [
      "UPDATE `odd;name` SET body = 'x' -- ; DROP TABLE victim",
      "UPDATE `odd;name` SET body = 'x' -- ; DROP TABLE victim",
    ],
    ["CREATE TABLE event (id INT PRIMARY KEY)", "CREATE TABLE event (id INT PRIMARY KEY)"],
    ["CREATE TABLE procedure_log (id INT)", "CREATE TABLE procedure_log (id INT)"],
    [
      "WITH x AS (SELECT 1 AS n) UPDATE notes, x SET body = 'w' WHERE notes.id = x.n",
      "WITH x AS (SELECT 1 AS n) UPDATE notes, x SET body = 'w' WHERE notes.id = x.n",
    ],
    [
      "WITH x AS (SELECT 1 AS n) DELETE FROM notes WHERE id IN (SELECT n FROM x)",
      "WITH x AS (SELECT 1 AS n) DELETE FROM notes WHERE id IN (SELECT n FROM x)",
    ],
    ["DROP TABLE made ; ", "DROP TABLE made"],
    [
      "INSERT INTO notes (body) SELECT body FROM notes",
      "INSERT INTO notes (body) SELECT body FROM notes",
    ],
  ])("takes writes, structure and semicolons in strings or comments: %s", (sql, sent) => {
    // MariaDB does not accept a WITH that leads a write.
    expect(planWrite(sql, sql.startsWith("WITH") ? "mysql" : engine)).toBe(sent);
  });

  it("words an account refusal for the write tool, and drops the read tool's warning", () => {
    expect(checkGrants(["GRANT SELECT, FILE ON *.* TO `u`@`%`"], "write", engine).refusal).toBe(
      "this database account has the FILE privilege: it can read and write files on the database server, which the write tool refuses. Use a dedicated account whose writes are limited to the database the agent works on (GRANT ... ON that_database.*), without FILE or PROCESS.",
    );
    expect(checkGrants(null, "write", engine).refusal).toMatch(
      /could not be read \(SHOW GRANTS failed\), and the write tool refuses an account it cannot check/,
    );
  });

  it.each([
    ["UPDATE on every database", [USAGE, "GRANT SELECT, UPDATE ON *.* TO `u`@`%`"], ["UPDATE"]],
    [
      "INSERT on MySQL's own schema",
      [
        USAGE,
        "GRANT SELECT, INSERT ON `shop`.* TO `u`@`%`",
        "GRANT INSERT ON `mysql`.* TO `u`@`%`",
      ],
      ["INSERT"],
    ],
    [
      "UPDATE on a table of MySQL's own schema",
      [USAGE, "GRANT UPDATE ON `mysql`.`user` TO `u`@`%`"],
      ["UPDATE"],
    ],
    [
      "a database pattern that matches MySQL's own schema",
      [USAGE, "GRANT DELETE ON `my%`.* TO `u`@`%`"],
      ["DELETE"],
    ],
    [
      "EXECUTE on a procedure of MySQL's own schema",
      [USAGE, "GRANT EXECUTE ON PROCEDURE `mysql`.`p` TO `u`@`%`"],
      ["EXECUTE"],
    ],
    [
      "a database pattern with a wildcard",
      [USAGE, "GRANT UPDATE ON `mysq_`.* TO `u`@`%`"],
      ["UPDATE"],
    ],
    [
      "UPDATE on every database, as SHOW GRANTS lists it for an active role",
      [
        USAGE,
        "GRANT SELECT ON `shop`.* TO `u`@`%`",
        "GRANT UPDATE ON *.* TO `u`@`%`",
        "GRANT `updater`@`%` TO `u`@`%`",
      ],
      ["UPDATE"],
    ],
  ])(
    "refuses for writing, and only warns for reading, an account that writes beyond one database: %s",
    (_, grants, privileges) => {
      const [reading, label] = engine === "mysql" ? ["", "MySQL"] : [", BINLOG MONITOR", "MariaDB"];
      expect(checkGrants(grants, "write", engine).refusal).toMatch(
        new RegExp(
          `^this database account can write beyond one database \\(.+\\): it holds a privilege on every database other than reading \\(SELECT, SHOW VIEW, SHOW DATABASES, REPLICATION CLIENT${reading}\\), or writes to ${label}'s own schema, where accounts and privileges are kept, which the write tool refuses\\. Use a dedicated account whose writes are limited to the database the agent works on \\(GRANT \\.\\.\\. ON that_database\\.\\*\\), without FILE or PROCESS\\.$`,
        ),
      );
      const read = checkGrants(grants, "read", engine);
      expect(read.refusal).toBeUndefined();
      expect(read.warning?.code).toBe("account_not_read_only");
      expect(read.warning?.privileges).toEqual(privileges);
    },
  );

  it.each([
    [
      "SET_ANY_DEFINER",
      ["GRANT SET_ANY_DEFINER ON *.* TO `u`@`%`", "GRANT ALL PRIVILEGES ON `shop`.* TO `u`@`%`"],
      "SET_ANY_DEFINER ON *.*",
    ],
    [
      "SYSTEM_VARIABLES_ADMIN",
      [USAGE, "GRANT SYSTEM_VARIABLES_ADMIN ON *.* TO `u`@`%`"],
      "SYSTEM_VARIABLES_ADMIN ON *.*",
    ],
    [
      "SELECT and SET_USER_ID",
      ["GRANT SELECT ON *.* TO `u`@`%`", "GRANT SET_USER_ID ON *.* TO `u`@`%`"],
      "SET_USER_ID ON *.*",
    ],
    ["RELOAD", ["GRANT RELOAD ON *.* TO `u`@`%`"], "RELOAD ON *.*"],
    [
      "a dynamic privilege listed without spaces",
      ["GRANT SELECT,SYSTEM_VARIABLES_ADMIN ON *.* TO `u`@`%`"],
      "SYSTEM_VARIABLES_ADMIN ON *.*",
    ],
    [
      "UPDATE of one column of mysql.user",
      [USAGE, "GRANT UPDATE (`authentication_string`) ON `mysql`.`user` TO `u`@`%`"],
      "UPDATE ON `mysql`.`user`",
    ],
  ])(
    "refuses for writing an account with a global privilege beyond reading: %s",
    (_, grants, named) => {
      const refusal = checkGrants(grants, "write", engine).refusal;
      expect(refusal).toMatch(/^this database account can write beyond one database \(/);
      expect(refusal).toContain(named);
      expect(checkGrants(grants, "read", engine).refusal).toBeUndefined();
    },
  );

  it.each([
    ["ALL on one database", [USAGE, "GRANT ALL PRIVILEGES ON `shop`.* TO `u`@`%`"]],
    [
      "writes on one database, reads everywhere",
      ["GRANT SELECT ON *.* TO `u`@`%`", "GRANT INSERT, UPDATE ON `shop`.* TO `u`@`%`"],
    ],
    [
      "a database pattern whose wildcard is escaped",
      [USAGE, "GRANT UPDATE ON `mysq\\_`.* TO `u`@`%`"],
    ],
    [
      "SELECT on every database, ALL on one",
      ["GRANT SELECT ON *.* TO `u`@`%`", "GRANT ALL PRIVILEGES ON `shop`.* TO `u`@`%`"],
    ],
    [
      "SELECT on every database WITH GRANT OPTION",
      ["GRANT SELECT ON *.* TO `u`@`%` WITH GRANT OPTION", "GRANT INSERT ON `shop`.* TO `u`@`%`"],
    ],
    ["PROXY", [USAGE, "GRANT PROXY ON ``@`` TO `u`@`%`", "GRANT INSERT ON `shop`.* TO `u`@`%`"]],
    [
      "a partial revoke and roles",
      [
        "GRANT SELECT ON *.* TO `u`@`%`",
        "GRANT INSERT ON `shop`.* TO `u`@`%`",
        "REVOKE SELECT ON `mysql`.* FROM `u`@`%`",
        "GRANT `r1`@`%`,`r2`@`%` TO `u`@`%`",
      ],
    ],
    [
      "SHOW DATABASES and REPLICATION CLIENT on every database",
      [
        "GRANT SHOW DATABASES, REPLICATION CLIENT ON *.* TO `u`@`%`",
        "GRANT INSERT ON `shop`.* TO `u`@`%`",
      ],
    ],
    [
      "a database whose name starts like MySQL's",
      [USAGE, "GRANT UPDATE ON `mysql_logs`.* TO `u`@`%`"],
    ],
    [
      "EXECUTE on one procedure",
      [USAGE, "GRANT EXECUTE ON PROCEDURE `shop`.`add_note` TO `u`@`%`"],
    ],
  ])("accepts for writing an account whose writes stay in one database: %s", (_, grants) => {
    expect(checkGrants(grants, "write", engine)).toEqual({ warning: expect.anything() });
  });

  it.each([
    ["PROCESS", ["GRANT PROCESS ON *.* TO `u`@`%`", "GRANT ALL PRIVILEGES ON `shop`.* TO `u`@`%`"]],
    [
      "PROCESS through an active role",
      [
        USAGE,
        "GRANT SELECT ON `shop`.* TO `u`@`%`",
        "GRANT PROCESS ON *.* TO `u`@`%`",
        "GRANT `watch`@`%` TO `u`@`%`",
      ],
    ],
  ])("refuses an account with %s, for reading as for writing", (_, grants) => {
    for (const tool of ["read", "write"] as const) {
      expect(checkGrants(grants, tool, engine).refusal).toBe(
        `this database account has the PROCESS privilege: it sees the statements every session of the server runs, with their values, which the ${tool} tool refuses. ${tool === "read" ? "Use a dedicated read-only account: SELECT and SHOW VIEW on the database, without FILE or PROCESS." : "Use a dedicated account whose writes are limited to the database the agent works on (GRANT ... ON that_database.*), without FILE or PROCESS."}`,
      );
    }
  });

  it("scrubs the password from an error and from the log", async () => {
    const password = 'w"ss\\word-' + crypto.randomUUID();
    const pw = join(dir, "pw-write");
    writeFileSync(pw, password, { mode: 0o600 });
    const logged: string[] = [];
    const reply = await execute(
      "INSERT INTO notes (body) VALUES ('x')",
      { ...env, SQL_PASSWORD_PATH: pw },
      {
        log: (line: string) => logged.push(line),
        onRelay: () => {
          throw new Error(`driver failed: password=${password} json=${JSON.stringify(password)}`);
        },
      },
    );
    expect(reply.isError).toBe(true);
    expect(String(reply.body.error)).toContain("password=[redacted]");
    const log = logged.join("");
    expect(log).toContain("tool=sql_execute");
    for (const text of [JSON.stringify(reply.body), log]) {
      expect(text).not.toContain(password);
      expect(text).not.toContain(JSON.stringify(password).slice(1, -1));
    }
  });
});

describe("the MariaDB engine, before any connection", () => {
  let dir: string;
  let env: Env;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sql-mcp-offline-mariadb-"));
    env = { ...offlineEnv(dir), SQL_ENGINE: "mariadb" };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(["TABLE items", "table `items` ORDER BY id LIMIT 5"])(
    "refuses TABLE, which MariaDB does not have, and says what to write: %s",
    async (sql) => {
      const { body } = await call(sql, env);
      expect(body).toEqual({
        refused: true,
        reason:
          "TABLE is MySQL's statement, which MariaDB does not have: write SELECT * FROM the table",
      });
      // MySQL has it.
      expect(planStatement(sql, "mysql").kind).toBe("derived");
    },
  );

  it.each(["SHOW GRANTS", "show grants for current_user()", "SHOW GRANTS FOR root@'%'"])(
    "refuses SHOW GRANTS, which prints the hash of the account's password: %s",
    async (sql) => {
      const { body } = await call(sql, env);
      expect(body.refused).toBe(true);
      expect(String(body.reason)).toMatch(
        /^SHOW GRANTS is refused by the read tool on MariaDB: it prints the hash of the account's password/,
      );
      // MySQL prints none (verified on 8.4, with SELECT on every database too), and
      // refuses it as any SHOW outside the ones that describe the database.
      expect(() => planStatement(sql, "mysql")).toThrow(SHOW_REFUSAL);
    },
  );

  it("keeps the SHOW statements that describe the database", () => {
    for (const sql of ["SHOW TABLES", "SHOW CREATE TABLE items", "SHOW INDEX FROM items"]) {
      expect(planStatement(sql, "mariadb").kind).toBe("listing");
    }
  });

  it.each([
    ["11.4.14-MariaDB-ubu2404", null],
    ["11.8.10-MariaDB-ubu2404", null],
    ["12.0.2-MariaDB", null],
    ["11.4.2-MariaDB-log", null],
    [
      "11.3.2-MariaDB",
      /^MariaDB 11\.3\.2-MariaDB is not a supported series: .* 11\.4 and later only$/,
    ],
    ["10.11.6-MariaDB-0+deb12u1", /not a supported series/],
    ["5.5.5-10.11.6-MariaDB", /not a supported series/],
    ["8.4.13", /^this server is not MariaDB \(8\.4\.13\): choose the MySQL engine$/],
    [
      "8.0.11-TiDB-v7.5.0",
      /^this server is not MariaDB .*: the MariaDB engine reads MariaDB 11\.4/,
    ],
  ] as const)("reads MariaDB 11.4 and later only: %s", (version, reason) => {
    const refusal = sessionRefusal(server(version), "read", "mariadb");
    if (reason === null) expect(refusal).toBeNull();
    else expect(refusal).toMatch(reason);
  });

  it("applies the same character sets as MySQL", () => {
    expect(sessionRefusal(server("11.4.14-MariaDB", "latin1"), "read", "mariadb")).toBeNull();
    expect(sessionRefusal(server("11.4.14-MariaDB", "gbk"), "read", "mariadb")).toMatch(
      /character set gbk/,
    );
  });

  // SHOW GRANTS as MariaDB 11.4 prints it (verified): the role's grants expanded, then PUBLIC's,
  // then the default role.
  const ROLED = [
    "GRANT `updater` TO `roled`@`%`",
    "GRANT USAGE ON *.* TO `roled`@`%` IDENTIFIED BY PASSWORD '*14548E7F3FD48497CC76F33149B0406F45C5A835'",
    "GRANT SELECT ON `shop`.* TO `roled`@`%`",
    "GRANT USAGE ON *.* TO `updater`",
    "GRANT UPDATE ON `shop`.* TO `updater`",
    "SET DEFAULT ROLE `updater` FOR `roled`@`%`",
  ];

  it("reads the default role's line, which only MariaDB prints", () => {
    expect(checkGrants(ROLED, "read", "mariadb")).toEqual({
      warning: expect.objectContaining({ privileges: ["UPDATE"] }),
    });
    expect(checkGrants(ROLED, "write", "mariadb")).toEqual({ warning: expect.anything() });
    // To MySQL's reading, a line it does not know: refused, as before.
    expect(checkGrants(ROLED, "read", "mysql").refusal).toMatch(/gave an unreadable answer/);
    // Only that line: anything else still fails closed.
    expect(checkGrants([...ROLED, "SET ROLE `updater`"], "read", "mariadb").refusal).toMatch(
      /gave an unreadable answer/,
    );
  });

  it("refuses FILE granted to PUBLIC, which every account holds", () => {
    const grants = [USAGE, "GRANT SELECT ON `shop`.* TO `u`@`%`", "GRANT FILE ON *.* TO PUBLIC"];
    for (const tool of ["read", "write"] as const) {
      expect(checkGrants(grants, tool, "mariadb").refusal).toMatch(/has the FILE privilege/);
    }
    const publicWrite = [USAGE, "GRANT INSERT ON `mysql`.* TO PUBLIC"];
    expect(checkGrants(publicWrite, "write", "mariadb").refusal).toMatch(
      /^this database account can write beyond one database \(INSERT ON `mysql`\.\*\): .* or writes to MariaDB's own schema/,
    );
  });

  it("accepts BINLOG MONITOR on every database for the write tool, MariaDB's REPLICATION CLIENT, and refuses SUPER's parts", () => {
    const grant = (privilege: string) => [
      `GRANT ${privilege} ON *.* TO \`u\`@\`%\` IDENTIFIED BY PASSWORD '*AE8B4223BCF6B419F858A1F422C17236C8996522'`,
      "GRANT SELECT, UPDATE ON `shop`.* TO `u`@`%`",
    ];
    expect(checkGrants(grant("BINLOG MONITOR"), "write", "mariadb")).toEqual({
      warning: expect.anything(),
    });
    for (const privilege of [
      "SET USER",
      "BINLOG ADMIN",
      "READ_ONLY ADMIN",
      "CONNECTION ADMIN",
      "FEDERATED ADMIN",
      "SLAVE MONITOR",
    ]) {
      expect(checkGrants(grant(privilege), "write", "mariadb").refusal).toStartWith(
        `this database account can write beyond one database (${privilege} ON *.*): it holds a privilege on every database other than reading (SELECT, SHOW VIEW, SHOW DATABASES, REPLICATION CLIENT, BINLOG MONITOR)`,
      );
    }
    // The read tool names SUPER's parts and DELETE HISTORY among the rights beyond reading.
    const warned = checkGrants(
      [USAGE, "GRANT SET USER ON *.* TO `u`@`%`", "GRANT DELETE HISTORY ON `shop`.* TO `u`@`%`"],
      "read",
      "mariadb",
    );
    expect(warned).toEqual({
      warning: expect.objectContaining({ privileges: ["DELETE HISTORY", "SET USER"] }),
    });
  });

  it("explains why it creates no stored program on MariaDB, which would prepare one", () => {
    expect(() => planWrite("CREATE PROCEDURE p() SELECT 1", "mariadb")).toThrow(
      "this tool does not create procedures, functions, triggers or events (CREATE PROCEDURE): its body holds statements this tool never reads, which run with no check of its own, and may run with its definer's rights. Ask the database administrator to create it.",
    );
  });
});

// ───────────────────────── PostgreSQL, before any connection ─────────────────────────

/** A PostgreSQL env that never reaches anything. */
const pgOfflineEnv = (dir: string): Env => ({
  ...offlineEnv(dir),
  SQL_ENGINE: "postgresql",
  SQL_PORT: "5432",
  SQL_DATABASE: "shop",
});

describe("the PostgreSQL engine's reading, before any connection", () => {
  let dir: string;
  let env: Env;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sql-mcp-offline-pg-"));
    env = pgOfflineEnv(dir);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const readRefused = (sql: string, reason: RegExp | string) =>
    expect(() => pg.planPgRead(sql)).toThrow(reason);
  const writeRefused = (sql: string, reason: RegExp | string) =>
    expect(() => pg.planPgWrite(sql)).toThrow(reason);

  it("dispatches the read tool to the PostgreSQL rules and refuses before any connection", async () => {
    // MySQL's rules would accept it (`$$` is refused there for another reason): the reply is PostgreSQL's.
    const { isError, body } = await call("SELECT pg_read_file('/etc/passwd')", env);
    expect(isError).toBe(true);
    expect(body.refused).toBe(true);
    expect(String(body.reason)).toMatch(/^pg_read_file\(\) is refused by the read tool/);
    // A backslash is no refusal on PostgreSQL, where standard_conforming_strings is on.
    expect(pg.planPgRead(String.raw`SELECT 'a\' AS s`)).toEqual({
      kind: "cursor",
      text: String.raw`SELECT 'a\' AS s`,
    });
  });

  it("dispatches the write tool to the PostgreSQL rules", async () => {
    const { body } = await execute("COPY items TO PROGRAM 'id'", env);
    expect(body.refused).toBe(true);
    expect(String(body.reason)).toMatch(
      /^this statement is not one the write tool runs \(it starts with COPY\): it runs INSERT, UPDATE, DELETE, MERGE/,
    );
  });

  it("refuses a schema name it cannot quote safely", async () => {
    for (const schema of ["a-b", 'x"; DROP', "1abc", "é"]) {
      const { isError, body } = await call("SELECT 1", { ...env, SQL_SCHEMA: schema });
      expect(isError).toBe(true);
      expect(String(body.reason)).toMatch(/^SQL_SCHEMA must be a bare schema name/);
    }
  });

  // Set as the search_path, it would let an unqualified name reach what the checks read qualified (cron.schedule).
  it.each([
    "cron",
    "net",
    "aws_s3",
    "aws_lambda",
    "information_schema",
    "pg_catalog",
    "pg_temp",
    "pg_toast",
    "Cron",
    "PG_x",
  ])("refuses a schema of the server or of an extension: %s", async (schema) => {
    const { isError, body } = await call("SELECT 1", { ...env, SQL_SCHEMA: schema });
    expect(isError).toBe(true);
    expect(String(body.reason)).toMatch(
      /^SQL_SCHEMA is .+, a schema of the server or of an extension .*: set the schema of the application's tables/,
    );
  });

  it.each([
    "SELECT 1",
    "select * from items where id = 1",
    "WITH c AS (SELECT 1 AS v) SELECT * FROM c",
    "WITH c AS MATERIALIZED (SELECT 1) SELECT * FROM c",
    "WITH c AS NOT MATERIALIZED (SELECT 1) TABLE c",
    "WITH RECURSIVE r(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT n FROM r",
    "TABLE items",
    "VALUES (1, 'a'), (2, 'b')",
    "(SELECT 1) UNION (SELECT 2)",
    "SELECT x::text, a[1:2], a[1] FROM t",
    "SELECT $$a;b$$ AS s",
    "SELECT $tag$ ' ; $$ $tag$ AS s",
    "SELECT a$b FROM t",
    "SELECT E'\\'; still a string' AS s",
    "SELECT U&'d\\0061t\\+000061' AS s",
    "SELECT U&'d!0061t' UESCAPE '!' AS s",
    "SELECT N'x', B'101', X'1F'",
    "SELECT /* outer /* inner ; */ still ; comment */ 1",
    "SELECT 1 -- ; DROP TABLE items",
    "SELECT 1;",
    "SELECT 1 ;  \n",
    'SELECT "pg catalog".x FROM t',
    "SELECT lower('A'), pg_sleep(0.1), currval('s'), lastval()",
    "SELECT * FROM pg_catalog.pg_settings",
    "SELECT * FROM information_schema.tables",
    "SELECT * FROM pg_stat_actıvity",
  ])("reads with a cursor: %s", (sql) => {
    expect(pg.planPgRead(sql).kind).toBe("cursor");
  });

  it.each([
    "EXPLAIN SELECT 1",
    "explain (format json) select * from t",
    "SHOW search_path",
    "SHOW app.setting",
  ])("reads SHOW of one setting and EXPLAIN without ANALYZE as they are: %s", (sql) => {
    expect(pg.planPgRead(sql).kind).toBe("listing");
  });

  it.each([
    ["SELECT 1; SELECT 2", "one statement per call"],
    ["SELECT E'\\''; SELECT 2", "one statement per call"],
    ["SELECT $$a$$; SELECT 2", "one statement per call"],
    ["SELECT /* /* */ 1; SELECT 2", "unterminated /* comment"],
    ["SELECT /* a", "unterminated /* comment"],
    ["SELECT 'a", "unterminated ' quote"],
    ["SELECT E'a\\'", "unterminated ' quote"],
    ['SELECT "a', 'unterminated " quote'],
    ["SELECT $a$ x $b$", "unterminated $a$ dollar-quoted string"],
    ["SELECT $1", "parameters ($1, $2 …) are refused"],
    ["SELECT $ 1", "a `$` that opens no dollar-quoted string"],
    ["SELECT foo'bar'", "a quote joined to a word (FOO'…)"],
    ["SELECT U&'a' FROM t WHERE x = Q'b'", "a quote joined to a word (Q'…)"],
    ['SELECT U&"d\\0061ta" FROM t', 'a Unicode-escaped name (U&"…") is refused'],
    ["SELECT 1\v", "control characters are refused"],
    ["SELECT 1\u0000", "control characters are refused"],
  ])("refuses what it cannot read alike on every server: %s", (sql, reason) => {
    readRefused(sql, reason);
    writeRefused(sql.replace(/^SELECT/, "INSERT INTO t SELECT"), reason);
  });

  // PostgreSQL joins '…' to a '…' after a blank holding a line break (`--` comments
  // included), in the first one's mode: E'a'\n'\' ' is one E string, `\'` a quote.
  it.each([
    "SELECT E'a'\n'\\' ' AS x, set_config($$appstrate.x$$, $$hidden$$, false) AS y -- '",
    "SELECT E'a'\n-- c\n'\\' ', pg_stat_get_activity(NULL) -- '",
    "SELECT E'a' -- c\n'\\' ' AS x",
    "SELECT e'a'\n'b'",
    "SELECT 'a'\n'b'",
    "SELECT 'a' 'b'",
    "SELECT 'a''b'\r'c'",
    "SELECT 'a'\f\n'b'",
    "SELECT 'a' -- c\r\n\t'b'",
    "SELECT 'a' /* c */ 'b'",
    "SELECT 'a'/* c\n /* d */ */\n'b'",
    "SELECT N'a'\n'b'",
    "SELECT B'0'\n'1'",
    "SELECT X'0'\n'1'",
    "SELECT U&'a'\n'b'",
    "SELECT $$a$$\n'b'",
    "SELECT $t$a$t$ -- c\n'b'",
  ])("refuses a string followed, after blanks and comments, by another quote: %j", (sql) => {
    const reason = "a string followed, after blanks and comments, by another quote is refused";
    readRefused(sql, reason);
    writeRefused(sql.replace(/^SELECT/, "INSERT INTO t SELECT"), reason);
  });

  it.each([
    "SELECT 'a', 'b'",
    "SELECT 'a' || 'b'",
    "SELECT 'a'\n|| 'b'",
    "SELECT 'a' AS \"x\"",
    "SELECT U&'d!0061t' UESCAPE '!' AS s",
    "SELECT $$a$$ || 'b'",
  ])("reads a string followed by anything but a quote: %j", (sql) => {
    expect(pg.planPgRead(sql).kind).toBe("cursor");
  });

  // PostgreSQL ends B'…' and X'…' at the first quote: '' does not stand for one there.
  it.each(["SELECT B'0''1'", "SELECT X'0''1'", "SELECT b''''", "SELECT x'1F''' AS y"])(
    "refuses a doubled quote inside a bit string: %j",
    (sql) => {
      const reason = "a doubled quote inside B'…' or X'…' is refused";
      readRefused(sql, reason);
      writeRefused(sql.replace(/^SELECT/, "INSERT INTO t SELECT"), reason);
    },
  );

  it.each(["SELECT '0''1'", "SELECT N'a''b'", "SELECT E'a''b'", "SELECT B'', X'1F'"])(
    "reads a doubled quote where PostgreSQL reads one: %j",
    (sql) => {
      expect(pg.planPgRead(sql).kind).toBe("cursor");
    },
  );

  it.each([
    "SELECT * FROM pg_stat_activity",
    "SELECT * FROM PG_STAT_ACTIVITY",
    'SELECT * FROM "pg_stat_activity"',
    "SELECT * FROM pg_catalog.pg_authid",
    "SELECT passwd FROM pg_shadow",
    "SELECT * FROM pg_user_mappings",
    "SELECT * FROM pg_hba_file_rules",
    "SELECT * FROM pg_file_settings",
    "SELECT query FROM pg_stat_statements",
    "SELECT * FROM pg_subscription",
    "SELECT * FROM pg_largeobject",
    "SELECT * FROM pg_statistic",
    "SELECT * FROM pg_show_all_file_settings()",
    "SELECT setconfig FROM pg_catalog.pg_db_role_setting",
  ])("refuses the relations that hold other sessions' statements or secrets: %s", (sql) => {
    readRefused(
      sql,
      /is refused by the read tool: it holds other sessions' statements, password hashes/,
    );
    writeRefused(`CREATE VIEW v AS ${sql}`, /is refused by the write tool: it holds/);
  });

  it.each([
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT pg_catalog.pg_read_binary_file ('/etc/passwd')",
    "SELECT \"pg_read_file\"('/etc/passwd')",
    "SELECT PG_LS_DIR('.')",
    "SELECT pg_stat_file('postgresql.conf')",
    "SELECT lo_import('/etc/passwd')",
    "SELECT lo_export(1, '/tmp/x')",
    "SELECT dblink('dbname=postgres', 'select 1')",
    "SELECT dblink_exec('dbname=postgres', 'insert into t values (1)')",
    "SELECT set_config('search_path', 'evil', false)",
    "SELECT set_config('standard_conforming_strings', 'off', true)",
    "SELECT pg_advisory_lock(1)",
    "SELECT pg_try_advisory_lock(1)",
    "SELECT pg_advisory_xact_lock(1)",
    "SELECT pg_cancel_backend(1)",
    "SELECT pg_terminate_backend(1)",
    "SELECT pg_reload_conf()",
    "SELECT pg_switch_wal()",
    "SELECT pg_notify('c', 'x')",
    "SELECT query_to_xml('select 1', true, true, '')",
    "SELECT table_to_xml('pg_stat_activity', true, false, '')",
    "SELECT schema_to_xml('pg_catalog', true, false, '')",
    "SELECT database_to_xml_and_xmlschema(true, false, '')",
    "SELECT table_to_xmlschema('pg_authid', true, false, '')",
    "SELECT * FROM ts_stat('select v from t')",
    "SELECT pg_stat_get_activity(NULL)",
    "SELECT pg_create_logical_replication_slot('s', 'p')",
    "SELECT * FROM crosstab('select 1') AS t(a text)",
    "SELECT * FROM crosstab3('select 1')",
    "SELECT * FROM connectby('t', 'id', 'p', '1', 0) AS t(id text, p text, l int)",
    "SELECT http_get('http://x')",
    "SELECT http(('GET', 'http://x', NULL, NULL, NULL)::http_request)",
    "SELECT pg_background_launch('select 1')",
  ])("refuses the functions that act outside the transaction or the database: %s", (sql) => {
    readRefused(
      sql,
      /\(\) is refused by the read tool: it acts outside the statement's transaction/,
    );
    writeRefused(`INSERT INTO t ${sql}`, /\(\) is refused by the write tool: it acts outside/);
  });

  // PostgreSQL calls a function of one composite argument by the attribute notation too:
  // (expr).http is http(expr). The extensions' names are refused as words, wherever they appear.
  it.each([
    "SELECT (row('GET','http://x',NULL,NULL,NULL)::http_request).http",
    "SELECT (r).http FROM reqs r",
    'SELECT (r)."http" FROM reqs r',
    "SELECT NULL::http_response",
    "SELECT ARRAY[]::http_header[]",
    "SELECT (t).http_put FROM t",
    "SELECT (r).http_head FROM r",
    "SELECT http_headers('a', 'b')",
    "SELECT http_set_curlopt('CURLOPT_TIMEOUT', '1')",
    "SELECT http_list_curlopt()",
    "SELECT http_reset_curlopt()",
    "SELECT 'GET'::http_method",
    // A false refusal, accepted: a column named like the extension's functions.
    "SELECT (t).dblink FROM t",
    "SELECT x.crosstab FROM x",
    "SELECT (s).pg_background_result FROM s",
    "SELECT * FROM t WHERE connectby IS NULL",
    // Not only a composite argument: on 17, ('/etc/hostname'::text).pg_read_file runs.
    "SELECT ('/etc/hostname'::text).pg_read_file",
    "SELECT (1::bigint).pg_advisory_lock",
    'SELECT (42)."pg_cancel_backend"',
    "SELECT (42).pg_terminate_backend",
    "SELECT ('select 1'::text).dblink",
    "SELECT ('/tmp/x'::text).lo_import",
    "SELECT (o).lo_unlink FROM objects",
    "SELECT ('select v from t'::text).ts_stat",
    "SELECT ('label'::text).pg_backup_start",
  ])("refuses the denied functions' names wherever they appear, a call or not: %s", (sql) => {
    readRefused(
      sql,
      /^\S+ is refused by the read tool: it acts outside the statement's transaction/,
    );
    writeRefused(`INSERT INTO t ${sql}`, /^\S+ is refused by the write tool: it acts outside/);
  });

  // pgsql-http's names only (http--1.7.sql): a column that starts like them stays a column.
  it.each([
    "SELECT http_status, count(*) FROM access_log GROUP BY 1",
    "SELECT * FROM http_logs",
    "SELECT https_only FROM sites",
    "SELECT httpx FROM t",
    'SELECT "httpx" FROM t',
    "SELECT content_type FROM files",
    // A local C function of pgsql-http, which sends no request.
    "SELECT urlencode('a b') AS q",
  ])(
    "reads a column named like pgsql-http, and its urlencode, which sends no request: %s",
    (sql) => {
      expect(pg.planPgRead(sql).kind).toBe("cursor");
      expect(pg.planPgWrite(`INSERT INTO t ${sql}`)).toBe(`INSERT INTO t ${sql}`);
    },
  );

  it("refuses the read tool's sequence functions as words, and keeps a column named lo_…", () => {
    readRefused("SELECT ('s'::regclass).nextval", /^nextval is refused by the read tool/);
    readRefused("SELECT ('x'::text).txid_status", /^txid_status is refused by the read tool/);
    expect(pg.planPgRead("SELECT lo_value, lo_limit FROM t").kind).toBe("cursor");
  });

  it.each([
    "SELECT cron.schedule('* * * * *', 'select 1')",
    "SELECT * FROM cron.job",
    'SELECT * FROM "cron"."job"',
    "SELECT aws_s3.query_export_to_s3('select 1', 'b')",
    "SELECT aws_lambda.invoke('f', '{}')",
    "SELECT net.http_post('http://x')",
    "SELECT net.worker_restart()",
    'SELECT "net"."worker_restart"()',
    "SELECT net.wake()",
    "SELECT * FROM net.http_request_queue",
    "SELECT * FROM net . _http_response",
  ])("refuses what extensions keep in their own schema to act outside the database: %s", (sql) => {
    readRefused(
      sql,
      /is refused by the read tool: it belongs to an extension that runs statements/,
    );
    writeRefused(
      `INSERT INTO t ${sql}`,
      /is refused by the write tool: it belongs to an extension/,
    );
  });

  it.each([
    ["SELECT nextval('s')", "nextval() is refused by the read tool"],
    ["SELECT setval('s', 1)", "setval() is refused by the read tool"],
    ["SELECT txid_current()", "txid_current() is refused by the read tool"],
    ["SELECT pg_current_xact_id()", "pg_current_xact_id() is refused by the read tool"],
    [
      "SELECT brin_summarize_new_values('i')",
      "brin_summarize_new_values() is refused by the read tool",
    ],
    ["SELECT brin_summarize_range('i', 0)", "brin_summarize_range() is refused by the read tool"],
    [
      "SELECT brin_desummarize_range('i', 0)",
      "brin_desummarize_range() is refused by the read tool",
    ],
    ["SELECT gin_clean_pending_list('i')", "gin_clean_pending_list() is refused by the read tool"],
    ["SELECT 1 INTO t", "INTO (SELECT … INTO creates a table) is refused"],
    ["SELECT * FROM t FOR UPDATE", "locking reads"],
    ["SELECT * FROM t FOR NO KEY UPDATE", "locking reads"],
    ["SELECT * FROM t FOR SHARE", "locking reads"],
    ["SELECT * FROM t FOR KEY SHARE", "locking reads"],
    ["EXPLAIN ANALYZE SELECT 1", "EXPLAIN with ANALYZE runs the statement"],
    ["EXPLAIN (ANALYSE, BUFFERS) SELECT 1", "EXPLAIN with ANALYZE runs the statement"],
    ['EXPLAIN ("analyze") SELECT 1', "EXPLAIN with ANALYZE runs the statement"],
    ["WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "a statement that writes (DELETE)"],
    ["WITH u AS (UPDATE t SET a = 1 RETURNING a) TABLE u", "a statement that writes (UPDATE)"],
    [
      "SELECT * FROM (WITH i AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM i) x",
      "a statement that writes (INSERT)",
    ],
    ["SHOW ALL", "SHOW runs here for one setting"],
    ["SHOW search_path, x", "SHOW runs here for one setting"],
    ["PREPARE p AS SELECT 1", "dynamic preparation"],
    ["SELECT 1 FROM t WHERE x = 1 AND EXECUTE", "dynamic preparation"],
    ["SELECT 1) UNION (SELECT 2", "unbalanced parentheses"],
    ["SET search_path = evil", "this one starts with SET"],
    ["RESET ALL", "this one starts with RESET"],
    ["COPY t TO PROGRAM 'id'", "this one starts with COPY"],
    ["DO $$BEGIN PERFORM 1; END$$", "this one starts with DO"],
    ["CALL p()", "this one starts with CALL"],
    ["LISTEN c", "this one starts with LISTEN"],
    ["INSERT INTO t VALUES (1)", "this one starts with INSERT"],
    ["WITH d AS (SELECT 1) DELETE FROM t", "a WITH that leads DELETE writes"],
    ["SELECTé 1", "this one starts with SELECTé"],
    ['SELECT"a" FROM t', "the statement's first word must be followed by a space"],
  ])("the read tool refuses %s", (sql, reason) => {
    readRefused(sql, reason);
  });

  it.each([
    "INSERT INTO t (a) VALUES (1)",
    "UPDATE t SET a = 2 WHERE id = 1",
    "DELETE FROM t WHERE id = 1",
    "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a",
    "WITH s AS (SELECT 1 AS id) INSERT INTO t SELECT id FROM s",
    "WITH s AS MATERIALIZED (SELECT 1 AS id) DELETE FROM t USING s WHERE t.id = s.id",
    "TRUNCATE t",
    "CREATE TABLE t (id int PRIMARY KEY)",
    "CREATE TEMP TABLE t (id int)",
    "CREATE UNLOGGED TABLE t (id int)",
    "CREATE TABLE t2 AS SELECT * FROM t",
    "CREATE UNIQUE INDEX i ON t (a)",
    "CREATE INDEX CONCURRENTLY i ON t (a)",
    "CREATE VIEW v AS SELECT 1",
    "CREATE TEMP VIEW v AS SELECT 1",
    "CREATE RECURSIVE VIEW v (n) AS VALUES (1)",
    "ALTER TABLE t RENAME TO u",
    "ALTER TABLE t ADD COLUMN b text",
    "ALTER TABLE t ALTER COLUMN b SET DEFAULT 'x'",
    "ALTER TABLE par ATTACH PARTITION par2 FOR VALUES IN (2)",
    'ALTER TABLE t ADD COLUMN "owner" text',
    "CREATE VIEW v WITH (check_option = local) AS SELECT 1",
    "ALTER INDEX i RENAME TO j",
    "ALTER VIEW v RENAME TO w",
    "DROP TABLE t",
    "DROP INDEX CONCURRENTLY i",
    "DROP VIEW IF EXISTS v",
  ])("the write tool runs %s", (sql) => {
    expect(pg.planPgWrite(sql)).toBe(sql);
  });

  it.each([
    "DO $$BEGIN DELETE FROM t; END$$",
    "CALL p()",
    "COPY t FROM PROGRAM 'id'",
    "COPY t TO '/tmp/x'",
    "COPY (SELECT 1) TO STDOUT",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    "CREATE OR REPLACE PROCEDURE p() LANGUAGE sql AS ''",
    "CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f()",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD NOTHING",
    "CREATE EVENT TRIGGER e ON ddl_command_start EXECUTE FUNCTION f()",
    "CREATE EXTENSION dblink",
    "CREATE SCHEMA s",
    "CREATE DATABASE d",
    "ALTER DATABASE d SET search_path = evil",
    "CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw",
    "CREATE FOREIGN TABLE f (a int) SERVER s",
    "CREATE FOREIGN DATA WRAPPER w",
    "CREATE MATERIALIZED VIEW m AS SELECT 1",
    "CREATE SEQUENCE s",
    "CREATE ROLE r",
    "CREATE USER u",
    "ALTER ROLE current_user SUPERUSER",
    "GRANT SELECT ON t TO PUBLIC",
    "REVOKE SELECT ON t FROM PUBLIC",
    "SET search_path = evil",
    "SET SESSION AUTHORIZATION postgres",
    "RESET ALL",
    "LISTEN c",
    "NOTIFY c",
    "LOAD 'auto_explain'",
    "VACUUM t",
    "CLUSTER t",
    "REINDEX TABLE t",
    "ALTER SYSTEM SET standard_conforming_strings = off",
    "LOCK TABLE t",
    "DEALLOCATE ALL",
    "SECURITY LABEL ON TABLE t IS 'x'",
  ])("the write tool refuses %s", (sql) => {
    expect(() => pg.planPgWrite(sql)).toThrow(Error);
  });

  it.each([
    ["INSERT INTO t VALUES (1) RETURNING id", "RETURNING is refused by the write tool"],
    ["DELETE FROM t RETURNING *", "RETURNING is refused by the write tool"],
    ["UPDATE pg_settings SET setting = 'off' WHERE name = 'x'", "pg_settings is refused"],
    ["CREATE TABLE t AS SELECT pg_read_file('/etc/passwd')", "pg_read_file() is refused"],
    [
      "CREATE OR REPLACE FUNCTION f() RETURNS int SECURITY DEFINER LANGUAGE sql AS 'SELECT 1'",
      "SECURITY DEFINER is refused",
    ],
    ["SELECT 1", "this tool writes, and SELECT reads"],
    ["WITH c AS (SELECT 1) SELECT * FROM c", "this tool writes, and SELECT reads"],
    ["EXPLAIN DELETE FROM t", "this tool writes, and EXPLAIN reads"],
    ["WITH c AS (SELECT 1) (DELETE FROM t)", "a WITH runs here only when it leads"],
    ["INSERTé INTO t VALUES (1)", "not one the write tool runs"],
  ])("the write tool refuses %s, and says why", (sql, reason) => {
    writeRefused(sql, reason);
  });

  it.each([
    ["ALTER TABLE audited DISABLE TRIGGER USER", "TRIGGER"],
    ["ALTER TABLE t ENABLE ALWAYS TRIGGER g", "TRIGGER"],
    ["ALTER TABLE t OWNER TO reader", "OWNER"],
    ["ALTER VIEW v OWNER TO CURRENT_USER", "OWNER"],
    ["ALTER TABLE t DISABLE RULE r", "RULE"],
    ["ALTER TABLE t ENABLE ROW LEVEL SECURITY", "ROW LEVEL SECURITY"],
    ["ALTER TABLE t DISABLE ROW LEVEL SECURITY", "ROW LEVEL SECURITY"],
    ["ALTER TABLE t FORCE ROW LEVEL SECURITY", "ROW LEVEL SECURITY"],
    ["ALTER TABLE t NO FORCE ROW  LEVEL\nSECURITY", "ROW  LEVEL\nSECURITY"],
    ["ALTER TABLE t ENABLE POLICY p", "POLICY"],
    ["ALTER TABLE t REPLICA IDENTITY FULL", "REPLICA IDENTITY"],
    ["ALTER TABLE t SET TABLESPACE ts", "TABLESPACE"],
    ["ALTER INDEX i SET TABLESPACE ts", "TABLESPACE"],
    ["ALTER VIEW v SET (security_invoker = true)", "security_invoker"],
    ["ALTER VIEW v RESET (security_barrier)", "security_barrier"],
    ['ALTER VIEW v SET ("security_barrier" = on)', "security_barrier"],
    ["ALTER VIEW v RESET (check_option)", "check_option"],
    ["ALTER VIEW v SET (check_option = local)", "check_option"],
    ["ALTER TABLE v RESET (check_option)", "check_option"],
    ['ALTER VIEW v SET ("check_option" = cascaded)', "check_option"],
    ["ALTER TABLE par DETACH PARTITION par1", "DETACH PARTITION"],
    ["ALTER TABLE par DETACH PARTITION par1 CONCURRENTLY", "DETACH PARTITION"],
    ["ALTER TABLE par DETACH PARTITION par1 FINALIZE", "DETACH PARTITION"],
    ["alter table par detach\npartition par1", "detach\npartition"],
    ["ALTER TABLE par DETACH/* x */PARTITION par1", `DETACH${" ".repeat(7)}PARTITION`],
  ])("the write tool refuses an ALTER that touches a protection: %j", (sql, word) => {
    writeRefused(
      sql,
      `${word} is refused in ALTER by the write tool: it changes who owns a table or a view, or what protects it`,
    );
  });

  it.each([
    "CREATE VIEW v WITH (security_invoker = true) AS SELECT 1",
    "CREATE OR REPLACE VIEW v WITH (security_barrier) AS SELECT 1",
    'CREATE VIEW v WITH ("security_invoker") AS SELECT 1',
  ])("the write tool refuses a view's security options: %j", (sql) => {
    writeRefused(sql, /^security_(?:invoker|barrier) is refused in CREATE VIEW by the write tool/);
  });

  it.each([
    "CREATE OR REPLACE VIEW v AS SELECT 1",
    "create or replace view v as select 1",
    "CREATE  OR\nREPLACE TEMP VIEW v AS SELECT 1",
    "CREATE OR REPLACE RECURSIVE VIEW v (n) AS VALUES (1)",
  ])(
    "the write tool refuses CREATE OR REPLACE VIEW, which drops the options of the view it replaces: %j",
    (sql) => {
      writeRefused(
        sql,
        /^CREATE OR REPLACE VIEW is refused by the write tool on PostgreSQL: .* DROP VIEW, then CREATE VIEW/,
      );
    },
  );

  it.each([
    "ALTER TABLE t DROP COLUMN tenant CASCADE",
    "alter table t drop column c cascade",
    "ALTER TABLE t DROP CONSTRAINT c /* x */ CASCADE",
    "ALTER TABLE t DROP COLUMN c\nCASCADE",
    "ALTER TABLE IF EXISTS ONLY t DROP COLUMN IF EXISTS c CASCADE",
    "ALTER TABLE t DROP COLUMN a CASCADE, ADD COLUMN b int",
    "DROP TABLE allowed CASCADE",
    "DROP TABLE IF EXISTS a, b CASCADE",
    "DROP VIEW v CASCADE",
    "DROP INDEX CONCURRENTLY i CASCADE",
    "TRUNCATE t CASCADE",
    "TRUNCATE TABLE ONLY t RESTART IDENTITY CASCADE",
    // A false refusal, accepted: a foreign key added by ALTER with ON DELETE CASCADE.
    "ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES t ON DELETE CASCADE",
  ])(
    "the write tool refuses CASCADE, which drops or empties what depends on the object: %j",
    (sql) => {
      writeRefused(
        sql,
        /^CASCADE is refused in ALTER, DROP and TRUNCATE by the write tool on PostgreSQL: .* RESTRICT/,
      );
    },
  );

  it.each([
    "DROP TABLE t RESTRICT",
    "ALTER TABLE t DROP COLUMN c",
    "TRUNCATE t RESTART IDENTITY",
    'ALTER TABLE t ADD COLUMN "cascade" int',
    "CREATE TABLE c (p int REFERENCES t ON DELETE CASCADE)",
    "INSERT INTO t (a) VALUES ('CASCADE')",
  ])("the write tool runs %j, which drops nothing that depends on it", (sql) => {
    expect(pg.planPgWrite(sql)).toBe(sql);
  });

  it("closes the cursor's envelope on a line of its own, after an end-of-line comment", () => {
    expect(pg.pgCursorStatement("SELECT 1 -- end")).toBe(
      "DECLARE appstrate_c SCROLL CURSOR FOR WITH appstrate_q AS MATERIALIZED (\nSELECT 1 -- end\n) SELECT * FROM appstrate_q",
    );
  });

  it("takes `$` into a name only when the name starts with a letter, `_` or a non-ASCII character", () => {
    // After digits alone, `$` opens a dollar-quoted string, on every release.
    expect(pg.pgCodeOf("SELECT 1$a$ ' $a$ AS x")).toBe(`SELECT 1${"?".repeat(9)} AS x`);
    expect(pg.pgCodeOf("SELECT 1.5$a$x$a$")).toBe(`SELECT 1.5${"?".repeat(7)}`);
    expect(() => pg.planPgRead("SELECT 1$1")).toThrow("parameters ($1, $2 …) are refused");
    for (const name of ["a1$b$", "_1$b$", "é$b$", "a$1"]) {
      expect(pg.pgCodeOf(`SELECT ${name} FROM t`)).toBe(`SELECT ${name} FROM t`);
    }
    // A number joined to letters: 14 reads `1` then the name `a$b$`, 15 and later refuse the
    // number, and a `$` read as a dollar quote would hide what follows. Refused.
    for (const sql of [
      "SELECT 1a$b$, pg_read_file('x') -- $b$",
      "SELECT 1e5$a$x$a$",
      "SELECT 0x1F$a$x$a$",
    ]) {
      expect(() => pg.planPgRead(sql)).toThrow("a `$` joined to a number written with letters");
    }
  });

  it("blanks comments and strings, and keeps a quoted name as code when asked", () => {
    expect(pg.pgCodeOf("SELECT /* a /* b */ c */ 'x''y', $$z$$ FROM \"T a\"")).toBe(
      `SELECT ${" ".repeat(17)} ${"?".repeat(6)}, ${"?".repeat(5)} FROM ${"?".repeat(5)}`,
    );
    expect(pg.pgCodeOf('SELECT "pg_read_file"(1)', true, "_")).toBe("SELECT  pg_read_file (1)");
  });
});

describe("the PostgreSQL engine's session, before any connection", () => {
  const PG = (num: number, banner = `PostgreSQL ${num / 10000}.1 on x86_64-pc-linux-gnu`) => ({
    versionNum: num,
    banner,
    cockroach: false,
    yugabyte: false,
  });

  it.each([
    [PG(140000), null],
    [PG(170012), null],
    [PG(130016), /^PostgreSQL 130016 \(server_version_num\) is older than 14/],
    [PG(140000, "CockroachDB CCL v23.1.0"), /^this server is CockroachDB/],
    [{ ...PG(140000), cockroach: true }, /^this server is CockroachDB/],
    [{ ...PG(150000), yugabyte: true }, /^this server is YugabyteDB/],
    [
      PG(
        80002,
        "PostgreSQL 8.0.2 on i686-pc-linux-gnu, compiled by GCC gcc (GCC) 3.4.2 20041017 (Red Hat 3.4.2-6.fc3), Redshift 1.0.77467",
      ),
      /^this server is not PostgreSQL/,
    ],
    [PG(160000, "EnterpriseDB 16.1"), /^this server is not PostgreSQL/],
  ] as const)(
    "reads PostgreSQL 14 and later only, by what the server evaluates: %j",
    (server, reason) => {
      const refusal = pg.pgServerRefusal(server);
      if (reason === null) expect(refusal).toBeNull();
      else expect(refusal).toMatch(reason);
    },
  );

  const account = (over: Record<string, unknown> = {}) => ({
    superuser: false,
    replication: false,
    bypassrls: false,
    createrole: false,
    createdb: false,
    catalog_path: true,
    predefined: [],
    writes: [],
    extensions: [],
    servers: [],
    languages: [],
    ...over,
  });

  it.each(["read", "write"] as const)(
    "refuses on the %s tool what reaches past the database",
    (tool) => {
      const refused = (a: unknown, reason: RegExp) =>
        expect((pg.checkPgAccount(a, tool) as { refusal: string }).refusal).toMatch(reason);
      refused(
        null,
        /could not be read \(pg_roles\), and the .* tool refuses a role it cannot check/,
      );
      refused(
        account({ superuser: true }),
        /^this role is a superuser, or can become one by SET ROLE to a role it is a member of/,
      );
      refused(
        account({ replication: true }),
        /^this role has the REPLICATION attribute, or can take it by SET ROLE/,
      );
      for (const role of [
        "pg_read_server_files",
        "pg_write_server_files",
        "pg_execute_server_program",
        "pg_signal_backend",
        "pg_read_all_data",
        "pg_write_all_data",
        "pg_monitor",
        "pg_read_all_stats",
        "pg_read_all_settings",
        "pg_stat_scan_tables",
        "pg_checkpoint",
        "pg_a_role_of_a_later_release",
      ]) {
        refused(
          account({ predefined: [role] }),
          new RegExp(`member, directly or through other roles, of ${role}:`),
        );
      }
      expect(
        pg.checkPgAccount(
          account({ predefined: ["pg_database_owner", "pg_use_reserved_connections"] }),
          tool,
        ),
      ).toEqual({ warning: null });
    },
  );

  it.each(["read", "write"] as const)(
    "refuses on the %s tool a role that can reach past the read-only transaction",
    (tool) => {
      const refused = (a: unknown, reason: RegExp) =>
        expect((pg.checkPgAccount(a, tool) as { refusal: string }).refusal).toMatch(reason);
      refused(
        account({ extensions: ["dblink"] }),
        /^this role can run functions of the dblink extension, .*REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA <the extension's schema> FROM PUBLIC/,
      );
      for (const extension of [
        "pg_background",
        "http",
        "pg_cron",
        "aws_s3",
        "aws_lambda",
        ...(tool === "write" ? ["pg_net"] : []),
      ]) {
        refused(
          account({ extensions: [extension] }),
          new RegExp(`^this role can run functions of the ${extension} extension`),
        );
      }
      refused(
        account({ servers: ["remote"] }),
        /^this role can use the foreign server remote, .*REVOKE USAGE ON FOREIGN SERVER/,
      );
      refused(
        account({ languages: ["plpython3u", "plperlu"] }),
        /^this role can run functions written in plpython3u, plperlu, untrusted languages/,
      );
    },
  );

  it("lets the read tool work beside pg_net, whose requests start with an INSERT", () => {
    expect(pg.checkPgAccount(account({ extensions: ["pg_net"] }), "read")).toEqual({
      warning: null,
    });
    const both = pg.checkPgAccount(account({ extensions: ["pg_net", "dblink"] }), "read");
    expect((both as { refusal: string }).refusal).toMatch(
      /^this role can run functions of the dblink extension/,
    );
  });

  it("refuses on the write tool BYPASSRLS, CREATEROLE and CREATEDB, and warns on the read tool", () => {
    const attrs = account({ bypassrls: true, createrole: true, createdb: true });
    expect((pg.checkPgAccount(attrs, "write") as { refusal: string }).refusal).toMatch(
      /^this role has BYPASSRLS, CREATEROLE, CREATEDB, itself or through a role it can SET ROLE to/,
    );
    expect(
      pg.checkPgAccount(account({ createdb: true, writes: ["INSERT", "CREATE"] }), "read"),
    ).toEqual({
      warning: expect.objectContaining({
        code: "account_not_read_only",
        privileges: ["INSERT", "CREATE", "CREATEDB"],
      }),
    });
    expect(pg.checkPgAccount(account({ writes: ["INSERT"] }), "write")).toEqual({ warning: null });
  });

  /** A session that answers each statement by its start, recording them. */
  const fakeSession = (answers: Record<string, unknown>) => {
    const sent: string[] = [];
    const conn = {
      unsafe: async (sql: string) => {
        sent.push(sql);
        if (sql.startsWith("SELECT pg_catalog.pg_backend_pid()")) return [answers.probe];
        if (sql.startsWith("SELECT\n  pg_catalog.current_setting('standard_conforming_strings')"))
          return [answers.readBack];
        if (sql.startsWith("WITH reach AS")) {
          if (answers.account instanceof Error) throw answers.account;
          return [answers.account];
        }
        return [];
      },
    };
    return { conn, sent };
  };
  const probe = {
    pid: 42,
    num: "170012",
    version: "17.12",
    banner: "PostgreSQL 17.12 on aarch64",
    cockroach: false,
    yugabyte: false,
  };
  const readBack = {
    standard_conforming_strings: true,
    client_encoding: true,
    search_path: true,
    pg_catalog_first: true,
    session_replication_role: true,
    transaction_read_only: true,
    statement_timeout: true,
    lock_timeout: true,
    idle_in_transaction_session_timeout: true,
    schema_exists: true,
    open_to_public: false,
  };

  it("sets the settings that change the reading, the schema then pg_temp (pg_catalog searched first), before the tool's own", async () => {
    const { conn, sent } = fakeSession({ probe, readBack, account: account() });
    const opened = await pg.openPgSession(conn, "read", pg.PG_READ_SET_UP, "Shop_1");
    expect(opened).toEqual({ connectionId: "42", version: "17.12", warnings: [] });
    expect(sent.slice(1, 6)).toEqual([
      "SET SESSION standard_conforming_strings = on",
      "SET SESSION client_encoding = 'UTF8'",
      "SET SESSION search_path = pg_catalog",
      "SET SESSION TimeZone = 'UTC'",
      "SET SESSION DateStyle = 'ISO, YMD'",
    ]);
    expect(sent.slice(6, 10)).toEqual([
      "BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY, NOT DEFERRABLE",
      "SET LOCAL statement_timeout = 30000",
      "SET LOCAL lock_timeout = 30000",
      "SET LOCAL idle_in_transaction_session_timeout = 30000",
    ]);
    // The account is checked on pg_catalog alone, then the client's schema is set.
    expect(sent[10]).toStartWith("WITH reach AS");
    expect(sent[11]).toBe('SET SESSION search_path = "Shop_1", pg_temp');
    expect(sent[12]).toContain("pg_catalog.format('%I, pg_temp', 'Shop_1')");
    // Its own queries name pg_catalog's functions: a client overload that matches better never runs.
    const own = sent.filter((q) => q.startsWith("SELECT") || q.startsWith("WITH"));
    expect(own).toHaveLength(3);
    for (const q of own) {
      expect(q.match(/(?<![.\w])[a-z_]+\(/g) ?? []).toEqual([]);
    }
    expect(sent[12]).toContain(
      "(pg_catalog.current_schemas(true))[1] OPERATOR(pg_catalog.=) 'pg_catalog' AS pg_catalog_first",
    );
  });

  it("checks the account on pg_catalog alone, read back, and reads the session back with pg_catalog's operators only", async () => {
    const { conn, sent } = fakeSession({ probe, readBack, account: account() });
    await pg.openPgSession(conn, "write", pg.PG_WRITE_SET_UP, "public");
    const accountAt = sent.findIndex((q) => q.startsWith("WITH reach AS"));
    expect(sent.lastIndexOf("SET SESSION search_path = pg_catalog", accountAt)).toBeGreaterThan(0);
    expect(sent.indexOf('SET SESSION search_path = "public", pg_temp')).toBeGreaterThan(accountAt);
    expect(sent[accountAt]).toContain(
      "pg_catalog.current_setting('search_path') = 'pg_catalog' AS catalog_path",
    );
    // After the client's search_path, an operator without an exact match in pg_catalog
    // (oid = regclass, oid = integer) would take the client's: every one is pg_catalog's.
    const back = sent.at(-1)!.replaceAll("OPERATOR(pg_catalog.=)", "");
    expect(back).toContain("0::pg_catalog.oid");
    expect(back).not.toMatch(/=|<>|<|>|\bIN\b|\bLIKE\b|\|\||\bANY\b/i);
    const astray = fakeSession({ probe, readBack, account: account({ catalog_path: false }) });
    await expect(pg.openPgSession(astray.conn, "read", [], "public")).rejects.toThrow(
      /could not be read \(pg_roles\)/,
    );
  });

  it.each(Object.keys(readBack).filter((k) => k !== "schema_exists" && k !== "open_to_public"))(
    "fails closed when %s does not read back as set",
    async (setting) => {
      const { conn } = fakeSession({
        probe,
        readBack: { ...readBack, [setting]: false },
        account: account(),
      });
      await expect(pg.openPgSession(conn, "read", pg.PG_READ_SET_UP, "public")).rejects.toThrow(
        `${setting} did not read back as set`,
      );
    },
  );

  it("refuses a schema that does not exist, and warns when every role may create in it", async () => {
    const missing = fakeSession({
      probe,
      readBack: { ...readBack, schema_exists: false },
      account: account(),
    });
    await expect(pg.openPgSession(missing.conn, "read", [], "nope")).rejects.toThrow(
      "the connection's schema nope does not exist in this database",
    );
    const open = fakeSession({
      probe,
      readBack: { ...readBack, open_to_public: true },
      account: account(),
    });
    const { warnings } = await pg.openPgSession(open.conn, "write", pg.PG_WRITE_SET_UP, "public");
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "schema_open_to_public",
        message: expect.stringMatching(/REVOKE CREATE ON SCHEMA public FROM PUBLIC/),
      }),
    ]);
  });

  it("cancels from a second session by pg_catalog's pg_cancel_backend, on a pid it checked", async () => {
    const sent: string[] = [];
    const killer = { unsafe: async (sql: string) => (sent.push(sql), [{ ok: true }]) };
    expect(await pg.cancelPgStatement(killer, "42")).toBe(true);
    expect(sent).toEqual(["SELECT pg_catalog.pg_cancel_backend(42) AS ok"]);
    expect(await pg.cancelPgStatement(killer, "42; DROP")).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("reads extensions, foreign servers and untrusted languages, and fails closed without them", async () => {
    const { conn, sent } = fakeSession({ probe, readBack, account: account() });
    await pg.openPgSession(conn, "read", [], "public");
    const query = sent.find((q) => q.startsWith("WITH reach AS"))!;
    for (const part of [
      "'dblink', 'pg_background', 'http', 'pg_net', 'pg_cron', 'aws_s3', 'aws_lambda'",
      "pg_catalog.pg_foreign_server",
      "pg_catalog.pg_user_mappings",
      "lanpltrusted",
      "pg_catalog.has_function_privilege",
      "pg_catalog.has_server_privilege",
    ]) {
      expect(query).toContain(part);
    }
    const partial = { ...account() } as Record<string, unknown>;
    delete partial.servers;
    const missing = fakeSession({ probe, readBack, account: partial });
    await expect(pg.openPgSession(missing.conn, "write", [], "public")).rejects.toThrow(
      /could not be read \(pg_roles\)/,
    );
  });

  it("reads the attributes and privileges of every role it can SET ROLE to, INHERIT or not", async () => {
    const { conn, sent } = fakeSession({ probe, readBack, account: account() });
    await pg.openPgSession(conn, "read", [], "public");
    const query = sent.find((q) => q.startsWith("WITH reach AS"))!;
    expect(query).toContain("pg_catalog.pg_has_role(current_user, b.oid, 'MEMBER')");
    for (const flag of [
      "rolsuper",
      "rolreplication",
      "rolbypassrls",
      "rolcreaterole",
      "rolcreatedb",
    ]) {
      expect(query).toContain(`EXISTS (SELECT 1 FROM reach WHERE ${flag})`);
    }
    expect(query).toContain("pg_catalog.has_function_privilege(x.oid, p.oid, 'EXECUTE')");
    expect(query).toContain("pg_catalog.has_server_privilege(x.oid, s.oid, 'USAGE')");
    expect(query).toContain("m.umuser IN (SELECT oid FROM reach)");
  });

  it("refuses an account it cannot read, and an older server, before any setting", async () => {
    const unreadable = fakeSession({ probe, readBack, account: new Error("permission denied") });
    await expect(pg.openPgSession(unreadable.conn, "read", [], "public")).rejects.toThrow(
      /could not be read \(pg_roles\)/,
    );
    const old = fakeSession({ probe: { ...probe, num: "130016" }, readBack, account: account() });
    await expect(pg.openPgSession(old.conn, "read", [], "public")).rejects.toThrow(/older than 14/);
    expect(old.sent).toHaveLength(1);
  });
});

// ─────────────────────────── the CONNECT tunnel ──────────────────────────

/**
 * A stand-in for the egress listener that reads a CONNECT request, then
 * closes the connection without a status line: what the sidecar does when it
 * cannot reach the target (refused, or past its 10 s upstream deadline).
 */
async function silentProxy(): Promise<{ url: string; requests: string[]; close: () => void }> {
  const requests: string[] = [];
  const server = createServer((socket) => {
    socket.once("data", (chunk) => {
      requests.push(chunk.toString("latin1"));
      socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, requests, close: () => server.close() };
}

describe("the CONNECT tunnel, against a proxy that closes it without a word", () => {
  it("dial rejects instead of waiting for an answer that never comes", async () => {
    const { dial } = await import(join(SOURCES, serverDir, "server/proxy-connect.ts"));
    const proxy = await silentProxy();
    try {
      const settled = await Promise.race([
        dial(proxy.url, NAME, 3306).then(
          () => "resolved",
          (err: Error) => err.message,
        ),
        Bun.sleep(2_000).then(() => "still waiting"),
      ]);
      expect(settled).toBe("CONNECT tunnel closed by the proxy without a response");
      expect(proxy.requests[0]).toStartWith(`CONNECT ${NAME}:3306 HTTP/1.1\r\n`);
    } finally {
      proxy.close();
    }
  });

  it.each(["mysql", "mariadb", "postgresql"])(
    "reports the host as unreachable on %s as soon as the tunnel closes",
    async (engine) => {
      const dir = mkdtempSync(join(tmpdir(), "sql-mcp-silent-proxy-"));
      const proxy = await silentProxy();
      try {
        const env = { ...offlineEnv(dir), SQL_ENGINE: engine, HTTPS_PROXY: proxy.url };
        const started = performance.now();
        const { isError, body } = await call("SELECT 1", env);
        expect({ isError, error: body.error }).toEqual({
          isError: true,
          error: `host unreachable: ${NAME}:3306 did not answer through the platform's egress`,
        });
        // The sidecar's own deadline closes the tunnel; nothing on this side adds another.
        expect(performance.now() - started).toBeLessThan(5_000);
      } finally {
        proxy.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

describe("a database client that would talk in clear", () => {
  it.each(["mysql", "mariadb", "postgresql"])("sends nothing to %s", async (engine) => {
    const dir = mkdtempSync(join(tmpdir(), "sql-mcp-clear-"));
    const reached: Buffer[] = [];
    // The listener, its tunnel open, and a database that never speaks first.
    const proxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        socket.on("data", (chunk: Buffer) => reached.push(chunk));
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const { port } = proxy.address() as { port: number };
    let rogue: Socket | undefined;
    try {
      const env = {
        ...offlineEnv(dir),
        SQL_ENGINE: engine,
        HTTPS_PROXY: `http://127.0.0.1:${port}`,
      };
      // On the relay's own socket, in Bun.SQL's place: no request for TLS, straight to the login.
      const onRelay = (path: string) => {
        rogue = connect(path, () => rogue!.write(Buffer.alloc(64, "reader-password ")));
        rogue.on("error", () => {});
      };
      const { isError, body } = await call("SELECT 1", env, { onRelay });
      expect({ isError, error: body.error }).toEqual({
        isError: true,
        error:
          "the database client did not use TLS, so the connection was cut before anything was sent in clear",
      });
      expect(Buffer.concat(reached).toString("latin1")).not.toContain("password");
    } finally {
      rogue?.destroy();
      proxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a tunnel to a database without TLS", () => {
  const PASSWORD = "offline-pass";
  const pg = (type: string, code: number, more = "") => {
    const body = Buffer.concat([Buffer.alloc(4), Buffer.from(more)]);
    body.writeUInt32BE(code);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(4 + body.length);
    return Buffer.concat([Buffer.from(type), length, body]);
  };
  const mysql = (sequence: number, payload: Buffer) => {
    const header = Buffer.from([0, 0, 0, sequence]);
    header.writeUIntLE(payload.length, 0, 3);
    return Buffer.concat([header, payload]);
  };
  const greeting = Buffer.concat([
    ...[Buffer.from("\x0a8.4.0\0\x01\0\0\0abcdefgh\0", "latin1")],
    ...[Buffer.from([0xff, 0xf7, 0xff, 2, 0, 0xff, 0xdf, 21]), Buffer.alloc(10)],
    ...[Buffer.from("ijklmnopqrst\0caching_sha2_password\0")],
  ]);
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = Buffer.from(`\x01${publicKey.export({ type: "spki", format: "pem" })}`);
  const denied = Buffer.from("\xff\x15\x04#28000Access denied", "latin1");
  const CLEAR = "asked for the password in clear, which only TLS would protect";

  // The whole way: the tool, Bun.SQL, the relay, an `ssh` that reaches a scripted server.
  it.each([
    ["postgresql", "asks for clear text", null, [pg("R", 3)], CLEAR],
    ["mysql", "asks for clear text", mysql(0, greeting), ["switch"], "does not support"],
    ["mysql", "asks for it whole", mysql(0, greeting), ["whole", "key", "denied"], "Access denied"],
    [
      "mariadb",
      "asks for it whole",
      mysql(0, greeting),
      ["whole", "key", "denied"],
      "Access denied",
    ],
  ] as const)(
    "gives %s no password in clear when it %s",
    async (engine, _case, hello, says, why) => {
      const dir = mkdtempSync(join(tmpdir(), "sql-mcp-login-"));
      const packets: Record<string, Buffer> = {
        switch: mysql(2, Buffer.from(`\xfemysql_clear_password\0${"n".repeat(20)}\0`, "latin1")),
        whole: mysql(2, Buffer.from([1, 4])),
        key: mysql(4, key),
        denied: mysql(6, denied),
      };
      const got: Buffer[] = [];
      const leaked = Promise.withResolvers<never>();
      leaked.promise.catch(() => {});
      const server = createServer((socket) => {
        socket.on("error", () => {});
        if (hello) socket.write(hello);
        let turn = 0;
        socket.on("data", (chunk: Buffer) => {
          got.push(chunk);
          if (Buffer.concat(got).includes(PASSWORD))
            leaked.reject(new Error("the password left in clear"));
          const next = says[turn++];
          if (next) socket.write(typeof next === "string" ? packets[next]! : next);
          else socket.end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      writeFileSync(
        join(dir, "ssh"),
        `#!${process.execPath}
const s = require("node:net").connect(${port}, "127.0.0.1");
process.stdin.pipe(s); s.pipe(process.stdout); s.on("close", () => process.exit(0));`,
        { mode: 0o755 },
      );
      const path = process.env.PATH;
      process.env.PATH = `${dir}:${path}`;
      try {
        const { isError, body } = await Promise.race([
          leaked.promise,
          call("SELECT 1", {
            ...offlineEnv(dir),
            SQL_ENGINE: engine,
            SQL_HOST: "127.0.0.1",
            SQL_SSH_HOST: "bastion.example",
            SQL_SSH_PORT: "22",
            SQL_SSH_USER: "tunnel",
            SQL_SSH_HOST_KEY: "ssh-ed25519 AAAA",
            SQL_SSH_KEY_PATH: "/dev/null",
          }),
        ]);
        expect(isError).toBe(true);
        expect(String(body.error)).toContain(why);
        expect(got.length).toBeGreaterThan(0);
      } finally {
        process.env.PATH = path;
        server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([1, 7, 4096])("lets other PostgreSQL logins through, in pieces of %i", async (size) => {
    const later = pg("R", 3, "a row that looks like a demand");
    for (const login of [
      [pg("R", 10, "SCRAM-SHA-256\0\0"), pg("R", 11, "r"), pg("R", 12, "v"), pg("R", 0), later],
      [pg("R", 5, "salt"), pg("R", 0), later],
      [pg("E", 0, "refused"), later],
    ]) {
      const refused: string[] = [];
      const filter = new PgLogin((why: string) => refused.push(why));
      const out: Buffer[] = [];
      filter.on("data", (chunk: Buffer) => out.push(chunk));
      const ended = new Promise((resolve) => filter.once("end", resolve));
      const bytes = Buffer.concat(login);
      for (let i = 0; i < bytes.length; i += size) filter.write(bytes.subarray(i, i + size));
      filter.end();
      await ended;
      expect(refused).toEqual([]);
      expect(Buffer.concat(out).toString("hex")).toBe(bytes.toString("hex"));
    }
  });
});

/**
 * A proxy that accepts the connection and then says nothing, and never closes
 * it. `open` counts the connections still open on its side.
 */
async function muteProxy(): Promise<{ url: string; open: () => number; close: () => void }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    // Read and drop the request: a paused socket never sees the client's end, nor closes.
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    open: () => sockets.size,
    close: () => {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

describe("the CONNECT tunnel, against a proxy that never answers nor closes", () => {
  it("dial gives up at the deadline it is given, and closes its socket", async () => {
    const { dial } = await import(join(SOURCES, serverDir, "server/proxy-connect.ts"));
    const proxy = await muteProxy();
    try {
      const started = performance.now();
      const settled = await Promise.race([
        dial(proxy.url, NAME, 3306, { timeoutMs: 300 }).then(
          () => "resolved",
          (err: Error) => err.message,
        ),
        Bun.sleep(3_000).then(() => "still waiting"),
      ]);
      expect(settled).toBe("CONNECT tunnel closed by the proxy without a response");
      expect(performance.now() - started).toBeLessThan(2_000);
      await Bun.sleep(100);
      expect(proxy.open()).toBe(0);
    } finally {
      proxy.close();
    }
  });

  it("reports the host as unreachable, and leaves no tunnel open behind it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sql-mcp-mute-proxy-"));
    const proxy = await muteProxy();
    try {
      const env = { ...offlineEnv(dir), HTTPS_PROXY: proxy.url };
      const started = performance.now();
      const { isError, body } = await call("SELECT 1", env);
      expect({ isError, error: body.error }).toEqual({
        isError: true,
        error: `host unreachable: ${NAME}:3306 did not answer through the platform's egress`,
      });
      expect(performance.now() - started).toBeLessThan(16_000);
      await Bun.sleep(100);
      expect(proxy.open()).toBe(0);
    } finally {
      proxy.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

// ───────────────────────────── docker block ─────────────────────────────

const dockerWanted = process.env.TEST_DOCKER === "1" || process.env.CI === "true";
const dockerEnabled =
  dockerWanted && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (dockerWanted && !dockerEnabled) {
  console.warn("sql-mcp: docker is not running, the MySQL block is skipped");
}

/**
 * The tests that wait out a real delay (the 30 s limit, a tunnel idle for 2 min), some 12 minutes in
 * all: too long for CI, so run them by hand when the server, its Bun range or the egress listener
 * changes. `SQL_MCP_WAIT_TESTS=1 TEST_DOCKER=1 TEST_TIER=0 bun test scripts/test/sql-mcp.test.ts`
 */
const waitTests = process.env.SQL_MCP_WAIT_TESTS === "1";

const COMPOSE_FILE = join(import.meta.dir, "fixtures/sql-mcp/compose.yml");
const PROJECT = process.env.SQL_MCP_TEST_PROJECT ?? "appstrate-sql-mcp-test";
const ROOT_PASSWORD = "root-test-pass";

/** What one engine's suite runs against, and what differs from one engine to the other. */
interface EngineCase {
  engine: "mysql" | "mariadb";
  label: "MySQL" | "MariaDB";
  title: string;
  /** Compose services: the TLS server, the one without TLS, MariaDB's own certificate. */
  tls: string;
  plain?: string;
  autocert?: string;
  /** MariaDB naming itself MySQL 8.4.3 (`--version`). */
  disguised?: string;
  version: RegExp;
  /** What does not depend on the engine (the platform's egress, a silent server, idle tunnels): run once. */
  platform: boolean;
  /** The tests that wait out the 30 s limit: one release of each engine. */
  slow: boolean;
  recursion: string;
  defaultRole: (role: string, user: string) => string;
  /** A privilege on every database other than reading, held without writing anywhere else. */
  globalPrivilege: string;
  values: string;
  timeLimit: { variable: string; value: unknown };
  /** MariaDB's own limit stops SHOW and writes too (max_statement_time): the KILL QUERY is not reached. */
  limitCoversAll: boolean;
  /** `1.5e-- 1`: MySQL reads `-` as the exponent's sign, so `--` opens no comment. */
  bareExponentRuns: boolean;
  /** A statement whose error echoes a value it computed. */
  /** `shown`: how many characters of the value the error keeps (MariaDB cuts an XPath at about 30). */
  echo: (hex: string) => { sql: string; errno: number; shown: number };
  /**
   * What the server does, past the tool, with a session table spelled with ı or ſ, and with
   * EXPLAIN FOR CONNECTION: MySQL and MariaDB 11.8 (uca1400 collations) match the letters
   * loosely, MariaDB 11.4 does not.
   */
  pastTheGuard: { dotless: string; longS: string; plan: string };
  /** Authentication plugins Bun's client does not speak, with the library that brings each. */
  unsupportedAuth: Array<{ plugin: string; soname: string }>;
}

const MYSQL_CASE: EngineCase = {
  engine: "mysql",
  label: "MySQL",
  title: "MySQL 8.4",
  tls: "mysql-tls",
  plain: "mysql-plain",
  version: /^8\.4\./,
  platform: true,
  slow: true,
  recursion: "SET SESSION cte_max_recursion_depth = 5000",
  defaultRole: (_role, user) => `SET DEFAULT ROLE ALL TO '${user}'@'%'`,
  globalPrivilege: "SYSTEM_VARIABLES_ADMIN",
  values: "VALUES ROW(1, 'a'), ROW(2, 'b')",
  timeLimit: { variable: "max_execution_time", value: 30000 },
  limitCoversAll: false,
  bareExponentRuns: true,
  echo: (hex) => ({ sql: `SELECT GTID_SUBSET(X'${hex}', '') AS g`, errno: 1772, shown: Infinity }),
  pastTheGuard: {
    dotless: "shows the marker",
    longS: "shows the marker",
    plan: "MySQL error 1295",
  },
  unsupportedAuth: [],
};

const MARIADB_CASE: Omit<EngineCase, "title" | "tls" | "version" | "pastTheGuard"> = {
  engine: "mariadb",
  label: "MariaDB",
  platform: false,
  slow: false,
  recursion: "SET SESSION max_recursive_iterations = 5000",
  defaultRole: (role, user) => `SET DEFAULT ROLE '${role}' FOR '${user}'@'%'`,
  globalPrivilege: "BINLOG ADMIN",
  values: "VALUES (1, 'a'), (2, 'b')",
  timeLimit: { variable: "max_statement_time", value: 30.25 },
  limitCoversAll: true,
  bareExponentRuns: false,
  // MariaDB has no GTID_SUBSET; its XPath error echoes the expression, cut.
  echo: (hex) => ({
    sql: `SELECT EXTRACTVALUE('<a/>', CONCAT('!', X'${hex}')) AS x`,
    errno: 1105,
    shown: 25,
  }),
  unsupportedAuth: [{ plugin: "ed25519", soname: "auth_ed25519" }],
};

const ENGINE_CASES: EngineCase[] = [
  MYSQL_CASE,
  {
    ...MARIADB_CASE,
    title: "MariaDB 11.4",
    tls: "mariadb-tls",
    plain: "mariadb-plain",
    autocert: "mariadb-autocert",
    disguised: "mariadb-disguised",
    version: /^11\.4\.\d+-MariaDB/,
    slow: true,
    pastTheGuard: { dotless: "MariaDB error 1109", longS: "MariaDB error 1109", plan: "runs" },
  },
  {
    ...MARIADB_CASE,
    title: "MariaDB 11.8",
    tls: "mariadb118-tls",
    version: /^11\.8\.\d+-MariaDB/,
    pastTheGuard: { dotless: "shows the marker", longS: "shows the marker", plan: "runs" },
    unsupportedAuth: [
      { plugin: "ed25519", soname: "auth_ed25519" },
      { plugin: "parsec", soname: "auth_parsec" },
    ],
  },
];

/** Resolution the listener's rebind guard sees in a docker suite: names below, nothing else. */
const DOCKER_DNS: Record<string, string[]> = {
  [NAME]: ["127.0.0.1"],
  "other-name.sql-test.example": ["127.0.0.1"],
  "private.sql-test.example": ["10.11.12.13"],
  "silent.sql-test.example": ["127.0.0.1"],
};

/**
 * What a docker suite shares, whatever the engine: the real egress listeners
 * and the helpers that read the tool's replies. `env()` is the suite's default
 * connection, set in its beforeAll; `settleMs` how long `settled` waits.
 */
function dockerSuite(env: () => Env, settleMs: number) {
  const listeners: MitmListenerHandle[] = [];
  const events: EgressListenerEvent[] = [];

  /** The real egress listener, with the policy the sidecar compiles for one connection. */
  async function egressFor(host: string, port: number): Promise<string> {
    const auth = manifest.auths.direct!;
    const listener = createIntegrationEgressListener({
      host: "127.0.0.1",
      egressPolicy: compileRunnerEgressPolicy({
        authorizedUris: auth.authorized_uris.map((t) =>
          renderCredentialTemplate(t, { host, port: String(port) }),
        ),
        declaredUris: auth.authorized_uris,
        allowAllUris: false,
      }),
      // Loopback is where docker publishes the databases; every other address meets the real floor.
      isBlockedHostFn: (h) => h !== "127.0.0.1" && isBlockedHost(h),
      resolveHostFn: async (h) => {
        const found = DOCKER_DNS[h];
        if (!found) throw new Error(`getaddrinfo ENOTFOUND ${h}`);
        return found;
      },
      isPeerAllowed: async () => true,
      onEvent: (e) => events.push(e),
    });
    await listener.ready;
    listeners.push(listener);
    return listener.proxyUrl();
  }

  const ok = async (sql: string, e: Env = env()) => {
    const reply = await call(sql, e);
    if (reply.isError)
      throw new Error(`unexpected error for ${sql}: ${JSON.stringify(reply.body)}`);
    return reply.body as {
      engine: string;
      version: string;
      columns: string[];
      rows: unknown[][];
      row_count: number;
      truncated: boolean;
      truncated_by?: string;
      values_cut?: boolean;
      warnings?: Array<{ code: string; message: string; privileges?: string[] }>;
    };
  };
  const failed = async (sql: string, e: Env = env(), tool = call) => {
    const reply = await tool(sql, e);
    expect(reply.isError).toBe(true);
    expect(reply.body.refused).toBeUndefined();
    return String(reply.body.error);
  };
  /** The tool refuses `sql`, for the reason given. */
  const refusedBy = async (sql: string, reason: RegExp | string, e: Env = env(), tool = call) => {
    const { isError, body } = await tool(sql, e);
    expect({ sql, isError, refused: body.refused }).toEqual({
      sql,
      isError: true,
      refused: true,
    });
    expect(String(body.reason)).toMatch(reason);
  };
  /** `count()` once it reaches 0, or after `ms`: for a connection still closing. */
  const settled = async (count: () => Promise<number>, ms = settleMs) => {
    const until = performance.now() + ms;
    let n = await count();
    while (n > 0 && performance.now() < until) {
      await Bun.sleep(50);
      n = await count();
    }
    return n;
  };
  return { listeners, events, egressFor, ok, failed, refusedBy, settled };
}

describe.skipIf(!dockerEnabled).each(ENGINE_CASES.map((c) => [c.title, c] as const))(
  "sql_query and sql_execute against %s, through the sidecar's CONNECT listener",
  (_title, spec) => {
    let certs: string;
    let work: string;
    let tlsPort: number;
    let plainPort: number;
    let autocertPort: number;
    let disguisedPort: number;
    let root: SQL;
    const readerPassword = `reader-${crypto.randomUUID()}`;
    const writerPassword = `writer-${crypto.randomUUID()}`;
    const filerPassword = `filer-${crypto.randomUUID()}`;
    const roledPassword = `roled-${crypto.randomUUID()}`;
    const fileroledPassword = `fileroled-${crypto.randomUUID()}`;
    const editorPassword = `editor-${crypto.randomUUID()}`;
    const lonelyPassword = `lonely-${crypto.randomUUID()}`;
    const widePassword = `wide-${crypto.randomUUID()}`;
    const sysvarPassword = `sysvar-${crypto.randomUUID()}`;
    const roleadmPassword = `roleadm-${crypto.randomUUID()}`;
    const watcherPassword = `watcher-${crypto.randomUUID()}`;
    const surveyorPassword = `surveyor-${crypto.randomUUID()}`;
    const tlsonlyPassword = `tlsonly-${crypto.randomUUID()}`;
    const { listeners, events, egressFor, ok, failed, refusedBy, settled } = dockerSuite(
      () => env,
      2000,
    );

    /** The env the sidecar would deliver for a connection to `host:port`, egress included. */
    async function connectionEnv(
      over: {
        host?: string;
        port?: number;
        ca?: string;
        egressHost?: string;
        egressPort?: number;
      } = {},
    ): Promise<Env> {
      const host = over.host ?? NAME;
      const port = over.port ?? tlsPort;
      return {
        SQL_ENGINE: spec.engine,
        SQL_HOST: host,
        SQL_PORT: String(port),
        SQL_DATABASE: "shop",
        SQL_USER: "reader",
        SQL_PASSWORD_PATH: join(work, "password"),
        SQL_CA_PATH: over.ca ?? join(certs, "ca.crt"),
        HTTPS_PROXY: await egressFor(over.egressHost ?? host, over.egressPort ?? port),
      };
    }

    let env: Env;
    /** `env` for another account of the fixture, whose password file is `<user>-password`. */
    const as = (
      user:
        | "writer"
        | "filer"
        | "roled"
        | "fileroled"
        | "editor"
        | "lonely"
        | "wide"
        | "sysvar"
        | "roleadm"
        | "watcher"
        | "surveyor"
        | "tlsonly",
    ): Env => ({
      ...env,
      SQL_USER: user,
      SQL_PASSWORD_PATH: join(work, `${user}-password`),
    });

    /** A client of the TLS server, past the tool: for the fixture and for controls. */
    const direct = async (username: string, password: string, database = "shop", port = tlsPort) =>
      new SQL({
        adapter: spec.engine,
        hostname: "127.0.0.1",
        port,
        username,
        password,
        database,
        max: 1,
        tls: {
          ca: await Bun.file(join(certs, "ca.crt")).text(),
          serverName: NAME,
          rejectUnauthorized: true,
        },
      });

    beforeAll(async () => {
      certs = mkdtempSync(join(tmpdir(), "sql-mcp-certs-"));
      work = mkdtempSync(join(tmpdir(), "sql-mcp-work-"));
      generateCerts(certs);
      writeFileSync(join(work, "password"), readerPassword, { mode: 0o600 });
      writeFileSync(join(work, "writer-password"), writerPassword, { mode: 0o600 });
      writeFileSync(join(work, "filer-password"), filerPassword, { mode: 0o600 });
      writeFileSync(join(work, "roled-password"), roledPassword, { mode: 0o600 });
      writeFileSync(join(work, "fileroled-password"), fileroledPassword, { mode: 0o600 });
      writeFileSync(join(work, "editor-password"), editorPassword, { mode: 0o600 });
      writeFileSync(join(work, "lonely-password"), lonelyPassword, { mode: 0o600 });
      writeFileSync(join(work, "wide-password"), widePassword, { mode: 0o600 });
      writeFileSync(join(work, "sysvar-password"), sysvarPassword, { mode: 0o600 });
      writeFileSync(join(work, "roleadm-password"), roleadmPassword, { mode: 0o600 });
      writeFileSync(join(work, "watcher-password"), watcherPassword, { mode: 0o600 });
      writeFileSync(join(work, "root-password"), ROOT_PASSWORD, { mode: 0o600 });
      writeFileSync(join(work, "surveyor-password"), surveyorPassword, { mode: 0o600 });
      writeFileSync(join(work, "tlsonly-password"), tlsonlyPassword, { mode: 0o600 });
      const compose = ["docker", "compose", "-p", PROJECT, "-f", COMPOSE_FILE];
      const services = [spec.tls, spec.plain, spec.autocert, spec.disguised].filter(
        (x): x is string => !!x,
      );
      run([...compose, "up", "-d", "--wait", ...services], { SQL_MCP_CERTS: certs });
      const port = (svc: string) =>
        Number(
          run([...compose, "port", svc, "3306"], { SQL_MCP_CERTS: certs })
            .trim()
            .split(":")
            .at(-1),
        );
      tlsPort = port(spec.tls);
      if (spec.plain) plainPort = port(spec.plain);
      if (spec.autocert) autocertPort = port(spec.autocert);
      if (spec.disguised) disguisedPort = port(spec.disguised);

      root = await direct("root", ROOT_PASSWORD, "mysql");
      for (const stmt of [
        "CREATE DATABASE shop",
        "CREATE TABLE shop.items (id INT PRIMARY KEY, name VARCHAR(40), price DECIMAL(10,2), big BIGINT, created DATETIME, blob_data BLOB, note MEDIUMTEXT)",
        spec.recursion,
        "INSERT INTO shop.items (id, name, price, big, created) WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 1200) SELECT n, CONCAT('item-', n), n * 1.5, 9007199254740993 + n, TIMESTAMP('2024-01-02 03:04:05') + INTERVAL n MINUTE FROM s",
        "UPDATE shop.items SET blob_data = REPEAT(X'DE', 4096), note = REPEAT('n', 20000) WHERE id = 1",
        "CREATE TABLE shop.small (id INT PRIMARY KEY, v VARCHAR(4))",
        "INSERT INTO shop.small VALUES (3, 'c'), (1, 'a'), (5, 'e'), (2, 'b'), (4, 'd')",
        `CREATE USER 'reader'@'%' IDENTIFIED BY '${readerPassword}'`,
        "GRANT SELECT ON shop.* TO 'reader'@'%'",
        // An account allowed to write: what the read-only transaction alone holds back.
        `CREATE USER 'writer'@'%' IDENTIFIED BY '${writerPassword}'`,
        "GRANT SELECT, UPDATE ON shop.* TO 'writer'@'%'",
        // A table the writer may drop: what a second statement would aim at.
        "CREATE TABLE shop.victim (id INT PRIMARY KEY)",
        "GRANT DROP ON shop.victim TO 'writer'@'%'",
        // An account that may write files on the database server.
        `CREATE USER 'filer'@'%' IDENTIFIED BY '${filerPassword}'`,
        "GRANT FILE ON *.* TO 'filer'@'%'",
        "GRANT SELECT ON shop.* TO 'filer'@'%'",
        // An account whose write privilege comes from a role active at login.
        "CREATE ROLE 'updater'",
        "GRANT UPDATE ON shop.* TO 'updater'",
        `CREATE USER 'roled'@'%' IDENTIFIED BY '${roledPassword}'`,
        "GRANT SELECT ON shop.* TO 'roled'@'%'",
        "GRANT 'updater' TO 'roled'@'%'",
        spec.defaultRole("updater", "roled"),
        // An account whose FILE privilege comes from a role active at login.
        "CREATE ROLE 'filerole'",
        "GRANT FILE ON *.* TO 'filerole'",
        `CREATE USER 'fileroled'@'%' IDENTIFIED BY '${fileroledPassword}'`,
        "GRANT SELECT ON shop.* TO 'fileroled'@'%'",
        "GRANT 'filerole' TO 'fileroled'@'%'",
        spec.defaultRole("filerole", "fileroled"),
        // The write tool's tables and account: one that may write data and structure, without FILE.
        "CREATE TABLE shop.notes (id INT AUTO_INCREMENT PRIMARY KEY, body VARCHAR(40))",
        "CREATE TABLE shop.slow (id INT PRIMARY KEY, v VARCHAR(10))",
        `CREATE USER 'editor'@'%' IDENTIFIED BY '${editorPassword}'`,
        "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, ALTER ON shop.* TO 'editor'@'%'",
        // FILE with the right to insert: what the write tool must refuse before the statement.
        "GRANT INSERT ON shop.notes TO 'filer'@'%'",
        // An account allowed one connection: the KILL's second connection is refused (error 1226).
        `CREATE USER 'lonely'@'%' IDENTIFIED BY '${lonelyPassword}' WITH MAX_USER_CONNECTIONS 1`,
        "GRANT SELECT, UPDATE ON shop.* TO 'lonely'@'%'",
        // An account that may update every database, MySQL's own tables included.
        `CREATE USER 'wide'@'%' IDENTIFIED BY '${widePassword}'`,
        "GRANT SELECT, UPDATE ON *.* TO 'wide'@'%'",
        // An account whose writes stay in shop, with a dynamic privilege on the server.
        `CREATE USER 'sysvar'@'%' IDENTIFIED BY '${sysvarPassword}'`,
        "GRANT SELECT, UPDATE ON shop.* TO 'sysvar'@'%'",
        `GRANT ${spec.globalPrivilege} ON *.* TO 'sysvar'@'%'`,
        // The same privilege, held through a default role.
        "CREATE ROLE 'sysvar_role'",
        `GRANT ${spec.globalPrivilege} ON *.* TO 'sysvar_role'`,
        `CREATE USER 'roleadm'@'%' IDENTIFIED BY '${roleadmPassword}'`,
        "GRANT SELECT, UPDATE ON shop.* TO 'roleadm'@'%'",
        "GRANT 'sysvar_role' TO 'roleadm'@'%'",
        spec.defaultRole("sysvar_role", "roleadm"),
        // An account that sees every session's statement.
        `CREATE USER 'watcher'@'%' IDENTIFIED BY '${watcherPassword}'`,
        "GRANT SELECT ON shop.* TO 'watcher'@'%'",
        "GRANT PROCESS ON *.* TO 'watcher'@'%'",
        // An account that may read every database, the server's own schema included.
        `CREATE USER 'surveyor'@'%' IDENTIFIED BY '${surveyorPassword}'`,
        "GRANT SELECT ON *.* TO 'surveyor'@'%'",
        // An account the server serves over TLS only.
        `CREATE USER 'tlsonly'@'%' IDENTIFIED BY '${tlsonlyPassword}' REQUIRE SSL`,
        "GRANT SELECT ON shop.* TO 'tlsonly'@'%'",
        // A procedure that writes, which the account may call outside the tool.
        "CREATE PROCEDURE shop.add_note() INSERT INTO shop.notes (body) VALUES ('called')",
        "GRANT EXECUTE ON PROCEDURE shop.add_note TO 'editor'@'%'",
        // A slow function running with its definer's (root's) rights: MySQL refuses the
        // caller's KILL QUERY while it runs (error 1095).
        "CREATE FUNCTION shop.slow_definer_fn() RETURNS VARCHAR(10) DETERMINISTIC SQL SECURITY DEFINER BEGIN DO SLEEP(40); RETURN 'd'; END",
        "GRANT EXECUTE ON FUNCTION shop.slow_definer_fn TO 'editor'@'%'",
        // A column named with a non-ASCII letter, read through an ASCII alias.
        "CREATE TABLE shop.clients (id INT PRIMARY KEY, prénom VARCHAR(20))",
        "INSERT INTO shop.clients VALUES (1, 'Zoé')",
      ]) {
        await root.unsafe(stmt);
      }
      env = await connectionEnv();
    }, 300_000);

    afterAll(async () => {
      await root?.close({ timeout: 1 }).catch(() => {});
      await Promise.all(listeners.map((l) => l.close().catch(() => {})));
      if (certs) {
        spawnSync("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "down", "-v"], {
          env: { ...process.env, SQL_MCP_CERTS: certs },
          stdio: "ignore",
        });
      }
      for (const d of [certs, work]) if (d) rmSync(d, { recursive: true, force: true });
    }, 120_000);

    /** How many server sessions match `where`, read in PROCESSLIST. */
    const processCount = async (where: string) =>
      Number(
        (
          await root.unsafe(
            `SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ${where}`,
          )
        )[0].n,
      );
    /** Statements of `reader` the server is still running: a session that is closing shows none. */
    const runningReaderQueries = () => processCount("USER = 'reader' AND INFO IS NOT NULL");

    it("reads through the CONNECT listener, in TLS end to end, and names the engine and its version", async () => {
      const before = events.length;
      const r = await ok("SELECT id, name FROM items ORDER BY id LIMIT 3");
      expect(r.engine).toBe(spec.engine);
      expect(r.version).toMatch(spec.version);
      expect(r.columns).toEqual(["id", "name"]);
      expect(r.rows).toEqual([
        [1, "item-1"],
        [2, "item-2"],
        [3, "item-3"],
      ]);
      expect(r.truncated).toBe(false);
      // A SELECT-only account: no warning.
      expect(r.warnings).toBeUndefined();
      expect(events.slice(before)).toContainEqual({
        kind: "tunnel-opened",
        target: `${NAME}:${tlsPort}`,
      });
      // TLS end to end: the server serves this account over TLS only (REQUIRE SSL).
      const tls = await ok("SELECT id FROM items ORDER BY id LIMIT 1", as("tlsonly"));
      expect(tls.rows).toEqual([[1]]);
    }, 30_000);

    it("keeps the relay on a Unix socket in a directory only this uid can enter", async () => {
      let path = "";
      const reply = await call("SELECT 1 AS one", env, { onRelay: (p: string) => (path = p) });
      expect(reply.isError).toBe(false);
      expect(path).not.toBe("");
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    }, 30_000);

    const victimExists = async () =>
      (await root.unsafe("SHOW TABLES FROM shop LIKE 'victim'")).length === 1;

    it("refuses a second statement before connecting, even for an account that could run it", async () => {
      for (const sql of [
        "SHOW TABLES; DROP TABLE victim",
        "SELECT 1) AS x; DROP TABLE victim; SELECT (1",
      ]) {
        await refusedBy(sql, /one statement per call/, as("writer"));
      }
      expect(await victimExists()).toBe(true);
    }, 30_000);

    it("sends the statement as a prepared statement, which MySQL runs alone", async () => {
      // Barrier two on its own, below barrier one, with an account that may drop the table.
      const conn = await root.reserve();
      try {
        // A Bun.SQL query runs when awaited through `then`; `expect().rejects` never starts it.
        // The control: the text protocol runs every statement of the text.
        const both = (await conn.unsafe("SELECT 1 AS a; SELECT 2 AS b")) as unknown[];
        expect(both).toHaveLength(2);
        // The listing path, sent as is.
        const listing = sendStatement(conn, "SHOW TABLES FROM shop; DROP TABLE shop.victim");
        expect(
          await listing.then(
            () => "ran",
            (e: { errno?: number }) => e.errno,
          ),
        ).toBe(1064);
        // The derived path: closing the envelope leaves a valid first statement under the text protocol.
        const derived = sendStatement(
          conn,
          derivedStatement("SELECT 1) AS x; DROP TABLE shop.victim; SELECT (1"),
        );
        expect(
          await derived.then(
            () => "ran",
            (e: { errno?: number }) => e.errno,
          ),
        ).toBe(1064);
      } finally {
        await conn.release();
      }
      expect(await victimExists()).toBe(true);
    }, 30_000);

    it("reads `--` then DEL, and a quoted function name, the way the lexer assumes", async () => {
      const conn = await root.reserve();
      try {
        // MySQL takes `--` then DEL for a comment: the rest of the line is gone.
        const del = (await sendStatement(conn, "SELECT 1 AS a --\x7F junk ) INTO\n")) as unknown[];
        expect(del).toEqual([{ a: 1 }]);
        // A quoted name still calls the built-in function.
        const quoted = await sendStatement(conn, "SELECT `IS_FREE_LOCK`('nobody') AS f");
        expect(Number(quoted[0]?.f)).toBe(1);
      } finally {
        await conn.release();
      }
    }, 30_000);

    it("cuts at 500 rows and says so, whatever limit the statement sets", async () => {
      for (const sql of [
        "SELECT id FROM items",
        "SELECT id FROM items LIMIT 100000",
        "SELECT id FROM items LIMIT 18446744073709551615",
        "(SELECT id FROM items) -- )",
        "SELECT id FROM items # LIMIT 5\n;",
        ...(spec.engine === "mysql" ? ["TABLE items"] : []),
        "WITH x AS (SELECT id FROM items) SELECT * FROM x;",
      ]) {
        const r = await ok(sql);
        expect({ sql, n: r.row_count, truncated: r.truncated, by: r.truncated_by }).toEqual({
          sql,
          n: 500,
          truncated: true,
          by: "rows",
        });
      }
      const exact = await ok("SELECT id FROM items LIMIT 500");
      expect([exact.row_count, exact.truncated]).toEqual([500, false]);
      const values = await ok(spec.values);
      expect(values.rows).toEqual([
        [1, "a"],
        [2, "b"],
      ]);
    }, 60_000);

    /** The files in the TLS server's secure_file_priv directory, read in the container. */
    const serverFiles = () =>
      run(
        [
          "docker",
          "compose",
          "-p",
          PROJECT,
          "-f",
          COMPOSE_FILE,
          "exec",
          "-T",
          spec.tls,
          "ls",
          "-A",
          "/var/lib/mysql-files",
        ],
        { SQL_MCP_CERTS: certs },
      )
        .split("\n")
        .filter(Boolean);

    it("refuses a statement that leaves the derived table with balanced parentheses, and writes no file", async () => {
      // The detection works: a file root writes there is seen.
      await root.unsafe("SELECT 'seen' INTO OUTFILE '/var/lib/mysql-files/control.txt'");
      expect(serverFiles()).toContain("control.txt");
      const payloads = [
        [
          "pwned.txt",
          "SELECT id FROM items) AS a UNION SELECT 7 INTO OUTFILE '/var/lib/mysql-files/pwned.txt' FROM (SELECT 1",
          /unbalanced parentheses/,
        ],
        [
          "pwned2.txt",
          "SELECT id FROM items) AS a UNION SELECT 7 INTO DUMPFILE '/var/lib/mysql-files/pwned2.txt' FROM (SELECT 1",
          /unbalanced parentheses/,
        ],
        [
          "pwned3.txt",
          "SELECT 7 INTO OUTFILE '/var/lib/mysql-files/pwned3.txt'",
          /INTO \(a file, a variable\) is refused/,
        ],
      ] as const;
      // The control: sent past barrier one by an account with FILE, the envelope's exit writes a
      // file on MySQL. MariaDB takes INTO only at the end of a statement: a syntax error there.
      const filer = await direct("filer", filerPassword);
      try {
        const conn = await filer.reserve();
        try {
          const sent = sendStatement(
            conn,
            derivedStatement(payloads[0][1].replace("pwned.txt", "pwned-control.txt")),
          ).then(
            () => "ran",
            (e: { errno?: number }) => e.errno,
          );
          expect(await sent).toBe(spec.engine === "mysql" ? "ran" : 1064);
        } finally {
          await conn.release();
        }
      } finally {
        await filer.close({ timeout: 1 }).catch(() => {});
      }
      if (spec.engine === "mysql") expect(serverFiles()).toContain("pwned-control.txt");
      // Through the tool, barrier one refuses each before any connection, whatever the account.
      for (const [, sql, reason] of payloads) await refusedBy(sql, reason, as("writer"));
      const files = serverFiles();
      expect(files).not.toContain("pwned.txt");
      expect(files).not.toContain("pwned2.txt");
      expect(files).not.toContain("pwned3.txt");
      const [{ a, b }] = await root.unsafe(
        "SELECT LOAD_FILE('/var/lib/mysql-files/pwned.txt') AS a, LOAD_FILE('/var/lib/mysql-files/pwned2.txt') AS b",
      );
      expect([a, b]).toEqual([null, null]);
    }, 30_000);

    it("runs the same words and parentheses when they sit in strings, identifiers or comments", async () => {
      expect((await ok("SELECT ')' AS p")).rows).toEqual([[")"]]);
      expect((await ok("SELECT 1 AS a /* ) */")).rows).toEqual([[1]]);
      expect((await ok("SELECT 1 AS a -- )")).rows).toEqual([[1]]);
      expect((await ok("SELECT 1 AS a # )")).rows).toEqual([[1]]);
      const into = await ok("SELECT 1 AS `into`, 'into' AS b");
      expect([into.columns, into.rows]).toEqual([["into", "b"], [[1, "into"]]]);
      // The envelope held: 500 rows, the database's limit.
      expect((await ok("SELECT id, ')' AS p FROM items -- )")).row_count).toBe(500);
    }, 30_000);

    it("asks for aliases when two columns share a name", async () => {
      const msg = await failed(
        "SELECT a.id, b.id FROM items a JOIN items b ON a.id = b.id LIMIT 1",
      );
      expect(msg).toMatch(new RegExp(`${spec.label} error 1060.*distinct alias`));
      // A long expression without an alias is read: MySQL 8.4 names the derived column itself.
      expect(
        (await ok(`SELECT CONCAT('${"x".repeat(70)}', id) FROM items LIMIT 1`)).row_count,
      ).toBe(1);
    }, 30_000);

    it("keeps the order of a sort with LIMIT, and warns when a sort has none", async () => {
      const limited = await ok("SELECT id FROM small ORDER BY id DESC LIMIT 5");
      expect(limited.rows).toEqual([[5], [4], [3], [2], [1]]);
      expect(limited.warnings).toBeUndefined();
      const unlimited = await ok("SELECT id FROM small ORDER BY id DESC");
      const kept = JSON.stringify(unlimited.rows) === JSON.stringify([[5], [4], [3], [2], [1]]);
      expect(kept || (unlimited.warnings ?? []).length > 0).toBe(true);
      expect(unlimited.warnings?.[0]).toMatchObject({
        code: "order_without_limit",
        message: expect.stringMatching(/ORDER BY without a LIMIT/),
      });
    }, 30_000);

    it("reads a SHOW whole and cuts it at 500 rows", async () => {
      const columns = Array.from({ length: 510 }, (_, i) => `c${i} INT`).join(", ");
      await root.unsafe(`CREATE TABLE shop.wide_t (${columns})`);
      let r: Awaited<ReturnType<typeof ok>>;
      try {
        r = await ok("SHOW COLUMNS FROM wide_t");
      } finally {
        await root.unsafe("DROP TABLE shop.wide_t");
      }
      expect(r.row_count).toBe(500);
      expect(r.truncated).toBe(true);
      expect(r.columns).toEqual(["Field", "Type", "Null", "Key", "Default", "Extra"]);
      const describe = await ok("DESCRIBE items");
      expect(describe.rows.map((row) => row[0])).toContain("blob_data");
      const explain = await ok("EXPLAIN SELECT * FROM items WHERE id = 1");
      expect(explain.row_count).toBe(1);
    }, 30_000);

    it("renders dates in ISO 8601, large integers and decimals as strings, binary as cut base64", async () => {
      const r = await ok(
        "SELECT id, price, big, created, blob_data, LENGTH(note) AS note_len, note FROM items WHERE id = 1",
      );
      const row = Object.fromEntries(r.columns.map((c, i) => [c, r.rows[0]![i]]));
      expect(row.price).toBe("1.50");
      expect(row.big).toBe("9007199254740994");
      expect(row.created).toBe("2024-01-02T03:05:05.000Z");
      expect(row.blob_data).toEqual({
        base64: Buffer.alloc(1024, 0xde).toString("base64"),
        bytes: 4096,
        truncated: true,
      });
      expect(String(row.note)).toStartWith("n".repeat(16 * 1024));
      expect(String(row.note)).toEndWith("… [cut: 20000 characters in all]");
      expect(r.values_cut).toBe(true);
    }, 30_000);

    it("cuts a reply at 256 KiB, dropping rows from the end", async () => {
      const r = await ok("SELECT id, REPEAT('x', 10000) AS pad FROM items LIMIT 100");
      expect(r.truncated).toBe(true);
      expect(r.truncated_by).toBe("size");
      expect(r.row_count).toBeGreaterThan(0);
      expect(r.row_count).toBeLessThan(100);
      expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(256 * 1024);
      expect(r.rows.map((row) => row[0])).toEqual(
        Array.from({ length: r.row_count }, (_, i) => i + 1),
      );
    }, 30_000);

    it("refuses locking reads and named locks, and leaves no named lock behind", async () => {
      for (const sql of [
        "SELECT * FROM items WHERE id = 1 FOR UPDATE",
        "SELECT * FROM items WHERE id = 1 FOR SHARE",
        "SELECT * FROM items WHERE id = 1 LOCK IN SHARE MODE",
        "SELECT GET_LOCK('app_cron_lock', 0) AS l",
      ]) {
        await refusedBy(sql, /locking reads .* named locks/, as("writer"));
      }
      // No named lock is left behind.
      const [{ free }] = await root.unsafe("SELECT IS_FREE_LOCK('app_cron_lock') AS free");
      expect(Number(free)).toBe(1);
      // Reading a file of the database server needs the FILE privilege a read-only account lacks.
      const load = await ok("SELECT LOAD_FILE('/etc/passwd') AS f");
      expect(load.rows).toEqual([[null]]);
    }, 30_000);

    it("warns, without refusing, when the account can write, roles included", async () => {
      const privileges = async (e: Env) => {
        const r = await ok("SELECT 1 AS one", e);
        expect(r.rows).toEqual([[1]]);
        const w = r.warnings?.find((x) => x.code === "account_not_read_only");
        if (w) expect(w.message).toMatch(/read-only/);
        return w?.privileges;
      };
      expect(await privileges(env)).toBeUndefined();
      expect(await privileges(as("writer"))).toEqual(["DROP", "UPDATE"]);
      expect(await privileges(as("roled"))).toEqual(["UPDATE"]);
    }, 30_000);

    it("refuses an account with FILE, roles included, before any statement of the agent is sent", async () => {
      // The server's general log records every statement a session sends, prepared ones included.
      const marker = `marker-${crypto.randomUUID()}`;
      const logged = async (text: string) =>
        Number(
          (
            await root.unsafe(
              `SELECT COUNT(*) AS n FROM mysql.general_log WHERE CONVERT(argument USING utf8mb4) LIKE '%${text}%'`,
            )
          )[0].n,
        );
      await root.unsafe("SET GLOBAL log_output = 'TABLE'");
      await root.unsafe("SET GLOBAL general_log = 'ON'");
      try {
        for (const user of ["filer", "fileroled"] as const) {
          await refusedBy(
            `SELECT '${marker}-${user}' AS m`,
            /FILE privilege: .* SELECT and SHOW VIEW on the database, without FILE/,
            as(user),
          );
        }
        // The control: a reader's statement is seen.
        expect((await ok(`SELECT '${marker}-reader' AS m`)).rows).toEqual([[`${marker}-reader`]]);
      } finally {
        await root.unsafe("SET GLOBAL general_log = 'OFF'");
      }
      try {
        expect(await logged(`${marker}-reader`)).toBeGreaterThan(0);
        expect(await logged(`${marker}-filer`)).toBe(0);
        expect(await logged(`${marker}-fileroled`)).toBe(0);
      } finally {
        await root.unsafe("TRUNCATE TABLE mysql.general_log");
      }
    }, 30_000);

    it("runs the statement in a read-only transaction: a stored function that writes gets error 1792", async () => {
      // Barrier three alone: barrier one takes a function call, barrier two a single statement.
      await root.unsafe(
        "CREATE FUNCTION shop.bump() RETURNS INT DETERMINISTIC MODIFIES SQL DATA BEGIN UPDATE shop.small SET v = 'z' WHERE id = 1; RETURN 1; END",
      );
      await root.unsafe("GRANT EXECUTE ON FUNCTION shop.bump TO 'writer'@'%'");
      try {
        expect(planStatement("SELECT shop.bump() AS b", spec.engine).kind).toBe("derived");
        expect(await failed("SELECT shop.bump() AS b", as("writer"))).toMatch(
          new RegExp(`${spec.label} error 1792: .*READ ONLY transaction`),
        );
        const [{ v }] = await root.unsafe("SELECT v FROM shop.small WHERE id = 1");
        expect(v).toBe("a");
      } finally {
        await root.unsafe("DROP FUNCTION shop.bump");
      }
    }, 30_000);

    it("refuses the review's payloads on a server in ANSI_QUOTES, where MySQL would run them", async () => {
      const [{ mode }] = await root.unsafe("SELECT @@GLOBAL.sql_mode AS mode");
      await root.unsafe(`SET GLOBAL sql_mode = '${String(mode)},ANSI_QUOTES'`);
      const filer = await direct("filer", filerPassword);
      // Without a backslash, `"…"` is cut the same way in both modes: here an identifier.
      const quoted = `SELECT 1 AS "a) AS x, GET_LOCK('appstrate_probe', 0) AS l -- "`;
      const quotedName = "a) AS x, GET_LOCK('appstrate_probe', 0) AS l -- ";
      try {
        // The control: sent past barrier one, the payloads run on a new session of the account.
        const conn = await filer.reserve();
        try {
          const [{ m }] = await conn.unsafe("SELECT @@SESSION.sql_mode AS m");
          expect(String(m)).toContain("ANSI_QUOTES");
          const control = (p: string) => derivedStatement(`${ANSI_PREFIX}${p} -- "`);
          const locked = await sendStatement(conn, control(ANSI_PAYLOADS[0]!));
          expect(Number(locked[0]?.l)).toBe(1);
          await conn.unsafe("DO RELEASE_LOCK('appstrate_probe')");
          const written = sendStatement(
            conn,
            control(ANSI_PAYLOADS[2]!.replace("r2.txt", "r2-control.txt")),
          ).then(
            () => "ran",
            (e: { errno?: number }) => e.errno,
          );
          // MariaDB takes INTO only at the end of a statement: a syntax error there.
          expect(await written).toBe(spec.engine === "mysql" ? "ran" : 1064);
          if (spec.engine === "mysql") expect(serverFiles()).toContain("r2-control.txt");
        } finally {
          await conn.release();
        }
        // Through the tool: each is refused, before any connection.
        for (const payload of ANSI_PAYLOADS) {
          await refusedBy(`${ANSI_PREFIX}${payload} -- "`, /a backslash is refused anywhere/);
        }
        expect((await ok(quoted)).columns).toEqual([quotedName]);
        expect(serverFiles()).not.toContain("r2.txt");
        const [{ f, used }] = await root.unsafe(
          "SELECT LOAD_FILE('/var/lib/mysql-files/r2.txt') AS f, IS_USED_LOCK('appstrate_probe') AS used",
        );
        expect([f, used]).toEqual([null, null]);
      } finally {
        await filer.close({ timeout: 1 }).catch(() => {});
        await root.unsafe(`SET GLOBAL sql_mode = '${String(mode)}'`);
      }
      // Out of ANSI_QUOTES, a string: the same cut, the same name, and no lock.
      expect((await ok(quoted)).columns).toEqual([quotedName]);
      const [{ used }] = await root.unsafe("SELECT IS_USED_LOCK('appstrate_probe') AS used");
      expect(used).toBeNull();
    }, 60_000);

    it("refuses a decimal number with a bare exponent, which MySQL reads past its `--`", async () => {
      const sql = "SELECT 1.5e-- 1 AS a, GET_LOCK('x', 0) AS l";
      // The control: MySQL takes the `-` for the exponent's sign, so `--` opens no comment
      // and GET_LOCK runs. MariaDB answers a syntax error (verified on 11.4).
      const conn = await root.reserve();
      try {
        const sent = sendStatement(conn, derivedStatement(sql)).then(
          (rows: Array<{ l?: unknown }>) => Number(rows[0]?.l),
          (e: { errno?: number }) => `error ${e.errno}`,
        );
        expect(await sent).toBe(spec.bareExponentRuns ? 1 : "error 1064");
        await conn.unsafe("DO RELEASE_LOCK('x')");
      } finally {
        await conn.release();
      }
      await refusedBy(sql, /a decimal number whose exponent has no digit/);
      const [{ used }] = await root.unsafe("SELECT IS_USED_LOCK('x') AS used");
      expect(used).toBeNull();
    }, 30_000);

    it("reads in REPEATABLE READ on a server set to SERIALIZABLE: a concurrent write goes through", async () => {
      await root.unsafe("SET GLOBAL transaction_isolation = 'SERIALIZABLE'");
      await root.unsafe("SET SESSION innodb_lock_wait_timeout = 1");
      const reader = await direct("reader", readerPassword);
      const update = () =>
        root.unsafe("UPDATE shop.items SET name = 'item-2' WHERE id = 2").then(
          () => "ran",
          (e: { errno?: number }) => e.errno,
        );
      try {
        // The control: under SERIALIZABLE, a read-only transaction's SELECT locks the row it reads.
        const conn = await reader.reserve();
        try {
          await conn.unsafe("START TRANSACTION READ ONLY");
          await conn.unsafe("SELECT name FROM shop.items WHERE id = 2");
          expect(await update()).toBe(1205);
        } finally {
          await conn.unsafe("ROLLBACK");
          await conn.release();
        }
        // Through the tool, the write goes through while the statement reads the row.
        const reading = call(
          "SELECT id, SLEEP(3) AS s, @@transaction_isolation AS iso FROM items WHERE id = 2",
          env,
        );
        await Bun.sleep(1000);
        expect(await update()).toBe("ran");
        const r = await reading;
        expect(r.isError).toBe(false);
        expect((r.body as { rows: unknown[][] }).rows).toEqual([[2, 0, "REPEATABLE-READ"]]);
      } finally {
        await reader.close({ timeout: 1 }).catch(() => {});
        await root.unsafe("SET GLOBAL transaction_isolation = 'REPEATABLE-READ'");
        await root.unsafe("SET SESSION innodb_lock_wait_timeout = 50");
      }
    }, 30_000);

    it("refuses a session whose character set the lexer does not cover", async () => {
      // init_connect runs for every account without CONNECTION_ADMIN: the reader's sessions read gbk.
      try {
        await root.unsafe("SET GLOBAL init_connect = 'SET NAMES gbk'");
        await refusedBy(
          "SELECT 1 AS one",
          /reads statements in the character set gbk .* supported are utf8mb4, utf8mb3, utf8, latin1, ascii/,
        );
        // The character sets the lexer covers are read.
        for (const charset of ["latin1", "utf8mb3"]) {
          await root.unsafe(`SET GLOBAL init_connect = 'SET NAMES ${charset}'`);
          const r = await ok("SELECT 1 AS one, @@character_set_client AS cs");
          expect(r.rows).toEqual([[1, charset]]);
        }
      } finally {
        await root.unsafe("SET GLOBAL init_connect = ''");
      }
      expect((await ok("SELECT 1 AS one")).rows).toEqual([[1]]);
    }, 30_000);

    it("takes LIKE with another escape character, and returns the right rows", async () => {
      const r = await ok(
        "SELECT s FROM (SELECT 'a_b' AS s UNION ALL SELECT 'axb' UNION ALL SELECT 'ab') AS t WHERE s LIKE '%!_%' ESCAPE '!'",
      );
      expect(r.rows).toEqual([["a_b"]]);
      // A literal backslash, built and matched without typing one.
      const literal = await ok(
        "SELECT CONCAT('a', CHAR(92 USING utf8mb4), 'b') AS s, LOCATE(X'5C', CONCAT('a', CHAR(92 USING utf8mb4), 'b')) AS at",
      );
      expect(literal.rows).toEqual([["a\\b", 2]]);
    }, 30_000);

    it("refuses to read the server's sessions, whose statements another session runs", async () => {
      const marker = `marker-${crypto.randomUUID()}`;
      const busy = await direct("editor", editorPassword);
      const watcher = await direct("watcher", watcherPassword);
      try {
        const [{ id: busyId }] = await busy.unsafe("SELECT CONNECTION_ID() AS id");
        // Bun runs a query once it is awaited or chained, not when it is built.
        const running = busy.unsafe(`SELECT SLEEP(8) AS s, '${marker}' AS m`).then(() => {});
        await Bun.sleep(300);
        // The control: the account sees the other session's statement, past the tool.
        const seen = await watcher.unsafe("SELECT INFO FROM information_schema.PROCESSLIST");
        expect(JSON.stringify(seen)).toContain(marker);
        const replies = [];
        for (const sql of [
          "SELECT INFO FROM information_schema.PROCESSLIST",
          "SHOW FULL PROCESSLIST",
          "SELECT SQL_TEXT FROM performance_schema.events_statements_current",
        ]) {
          const reply = await call(sql, as("watcher"));
          expect({ sql, refused: reply.body.refused }).toEqual({ sql, refused: true });
          expect(String(reply.body.reason)).toMatch(
            /the server's sessions .* are refused by the read tool/,
          );
          replies.push(reply);
        }
        // The account check refuses PROCESS itself, for any statement and for both tools.
        for (const reply of [
          await call("SELECT 1 AS one", as("watcher")),
          await execute("UPDATE items SET name = name WHERE id = 0", as("watcher")),
        ]) {
          expect(reply.body.refused).toBe(true);
          expect(String(reply.body.reason)).toMatch(
            /^this database account has the PROCESS privilege: /,
          );
          replies.push(reply);
        }
        expect(JSON.stringify(replies)).not.toContain(marker);
        // What the server itself does with the spellings the guard refuses, past the tool.
        const expected = spec.pastTheGuard;
        const conn = await watcher.reserve();
        try {
          for (const [key, sql] of [
            ["dotless", "SELECT INFO FROM information_schema.processlıst"],
            ["longS", "SELECT INFO FROM information_schema.PROCEſSLIST"],
            ["sharpS", "SELECT INFO FROM information_schema.PROCEßSLIST"],
            ["plan", `EXPLAIN FOR CONNECTION ${busyId}`],
            ...(spec.engine === "mariadb" ? [["mariadbPlan", `SHOW EXPLAIN FOR ${busyId}`]] : []),
          ] as const) {
            const outcome = await sendStatement(conn, sql).then(
              (rows: unknown) =>
                JSON.stringify(rows).includes(marker) ? "shows the marker" : "runs",
              (e: { errno?: number }) => `${spec.label} error ${e.errno}`,
            );
            console.log(`past the tool, ${sql}: ${outcome}`);
            // ß, and MariaDB's SHOW EXPLAIN (a plan, not the text), are logged only.
            if (key in expected) expect(outcome).toBe(expected[key as keyof typeof expected]);
          }
        } finally {
          conn.release();
        }
        await running;
      } finally {
        await busy.close({ timeout: 1 }).catch(() => {});
        await watcher.close({ timeout: 1 }).catch(() => {});
      }
    }, 30_000);

    it("stops a result past 16 MiB on the wire, and the server keeps serving", async () => {
      const rss = process.memoryUsage().rss;
      const started = performance.now();
      const msg = await failed("SELECT id, REPEAT('x', 1000000) AS pad FROM items");
      expect(msg).toMatch(
        /passed 16 MiB .* stopped\. Select fewer columns, or cut long values with LEFT/,
      );
      expect(performance.now() - started).toBeLessThan(15_000);
      expect(process.memoryUsage().rss - rss).toBeLessThan(4 * MAX_RECEIVED_BYTES);
      // The relay cut the session, so the KILL QUERY finds it gone (error 1094), but the
      // server may still be unwinding that session when the reply arrives (seen once in a
      // review run): it gets 2 s to leave, far below MySQL's 60 s write timeout.
      expect(await settled(runningReaderQueries)).toBe(0);
      expect((await ok("SELECT 1 AS one")).rows).toEqual([[1]]);
    }, 30_000);

    it("cuts long JSON values like long text", async () => {
      const r = await ok(
        "SELECT JSON_ARRAY(REPEAT('j', 20000)) AS doc, JSON_OBJECT('k', 1) AS small",
      );
      expect(r.rows[0]![0]).toMatch(/^\["j{16382}… \[cut: 20004 characters in all\]$/);
      expect(r.rows[0]![1]).toEqual({ k: 1 });
      expect(r.values_cut).toBe(true);
    }, 30_000);

    it("never scrubs what the statement produced: a guessed password comes back as is", async () => {
      expect((await ok(`SELECT '${readerPassword}' AS guess`)).rows).toEqual([[readerPassword]]);
      // Nor an error echoing what the agent typed.
      expect(await failed(`SELECT * FROM \`${readerPassword}\``)).toContain(readerPassword);
      // Nor one echoing a value the statement computed (found by review): the error decodes it.
      const hex = Buffer.from(readerPassword).toString("hex");
      const { sql, errno, shown } = spec.echo(hex);
      const echo = await failed(sql);
      expect(echo).toContain(`${spec.label} error ${errno}`);
      expect(echo).toContain(readerPassword.slice(0, shown));
      expect(echo).not.toContain("[redacted]");
    }, 30_000);

    it("runs only the SHOW statements that describe the database, of those the server answers", async () => {
      // The control, past the tool: the server answers the reader's SHOW VARIABLES.
      const reader = await direct("reader", readerPassword);
      try {
        expect((await reader.unsafe("SHOW VARIABLES LIKE 'version'")).length).toBe(1);
      } finally {
        await reader.close({ timeout: 1 }).catch(() => {});
      }
      await refusedBy("SHOW VARIABLES LIKE 'version'", SHOW_REFUSAL);
      await refusedBy("SHOW REPLICAS", SHOW_REFUSAL);
      const tables = await ok("SHOW TABLES");
      expect(tables.rows.map((row) => row[0])).toContain("items");
    }, 30_000);

    it.skipIf(spec.engine !== "mysql")(
      "refuses SHOW CREATE USER, which MySQL answers with password hashes to an account that may read every database",
      async () => {
        const surveyor = await direct("surveyor", surveyorPassword);
        try {
          // The control, past the tool: another account's hash, and none in SHOW GRANTS.
          const [created] = await surveyor.unsafe("SHOW CREATE USER root@'%'");
          expect(JSON.stringify(created)).toMatch(
            /IDENTIFIED WITH 'caching_sha2_password' AS '\$A\$005\$/,
          );
          const grants = await surveyor.unsafe("SHOW GRANTS FOR root@'%'");
          expect(JSON.stringify(grants)).not.toMatch(/ AS '|IDENTIFIED/);
        } finally {
          await surveyor.close();
        }
        await refusedBy(
          "SHOW CREATE USER root@'%'",
          /^SHOW CREATE USER is refused by the read tool/,
          as("surveyor"),
        );
        await refusedBy(
          "SHOW CREATE USER CURRENT_USER",
          /^SHOW CREATE USER is refused by the read tool/,
          as("surveyor"),
        );
        await refusedBy("SHOW GRANTS FOR root@'%'", SHOW_REFUSAL, as("surveyor"));
      },
      30_000,
    );

    it("refuses the server's own schema to an account that may read every database", async () => {
      // The control, outside the tool: the account reads every account's password hash.
      const table = spec.engine === "mariadb" ? "global_priv" : "user";
      const surveyor = await direct("surveyor", surveyorPassword);
      try {
        const [{ n }] = await surveyor.unsafe(`SELECT COUNT(*) AS n FROM mysql.${table}`);
        expect(Number(n)).toBeGreaterThan(0);
      } finally {
        await surveyor.close();
      }
      expect((await ok("SELECT id FROM items LIMIT 1", as("surveyor"))).row_count).toBe(1);
      await refusedBy(
        `SELECT * FROM mysql.${table}`,
        ownSchemaRefusal(spec.engine, "read"),
        as("surveyor"),
      );
    }, 30_000);

    it("opens a fresh session for every call: a session setting does not survive it", async () => {
      // LAST_INSERT_ID(n) sets the session's value: a fresh session starts at 0.
      const set = await ok("SELECT LAST_INSERT_ID(42) AS v");
      expect(set.rows.map(([v]) => Number(v))).toEqual([42]);
      const next = await ok(
        `SELECT LAST_INSERT_ID() AS v, @@session.${spec.timeLimit.variable} AS time_limit, @@session.time_zone AS tz`,
      );
      expect(next.rows.map(([v, ...rest]) => [Number(v), ...rest])).toEqual([
        [0, spec.timeLimit.value, "+00:00"],
      ]);
    }, 30_000);

    it.skipIf(!spec.slow || !waitTests)(
      `stops a read at 30 s, by ${spec.label}'s limit`,
      async () => {
        const started = performance.now();
        const msg = await failed("SELECT SLEEP(40) AS s");
        const s = (performance.now() - started) / 1000;
        expect(msg).toContain("stopped after 30 s");
        expect(s).toBeGreaterThanOrEqual(29);
        expect(s).toBeLessThan(38);
        expect(await runningReaderQueries()).toBe(0);
      },
      60_000,
    );

    it.skipIf(!spec.slow || !waitTests)(
      spec.limitCoversAll
        ? "stops a SHOW at 30 s, by MariaDB's own limit, which covers every statement"
        : "stops a statement MySQL's limit does not cover at 30 s, by a KILL QUERY on a second connection",
      async () => {
        // SHOW is not a SELECT: max_execution_time ignores it; max_statement_time does not.
        const started = performance.now();
        const msg = await failed(
          "SHOW COLLATION WHERE Collation = 'utf8mb4_bin' AND SLEEP(40) = 0",
        );
        const s = (performance.now() - started) / 1000;
        expect(msg).toContain("stopped after 30 s");
        expect(s).toBeGreaterThanOrEqual(30);
        expect(s).toBeLessThan(38);
        expect(await runningReaderQueries()).toBe(0);
      },
      60_000,
    );

    it.skipIf(!spec.slow || !waitTests)(
      spec.limitCoversAll
        ? "stops a read at 30 s by MariaDB's own limit when the account may not open the KILL's second connection"
        : "answers at 30 s when MySQL refuses the KILL's second connection, and cuts the session",
      async () => {
        const logged: string[] = [];
        const started = performance.now();
        const reply = await call(
          "SHOW COLLATION WHERE Collation = 'utf8mb4_bin' AND SLEEP(40) = 0",
          as("lonely"),
          { log: (line: string) => logged.push(line) },
        );
        const s = (performance.now() - started) / 1000;
        console.log(`read, KILL refused: answered in ${s.toFixed(1)} s`);
        if (spec.limitCoversAll) {
          // The server's own limit answers first: no KILL is sent.
          expect(reply.body.error).toBe(
            "the statement was stopped after 30 s, the limit per statement",
          );
          expect(logged.join("")).not.toContain("op=kill-failed");
        } else {
          expect(reply.body.error).toBe(
            "the statement passed 30 s, the limit per statement, and MySQL did not confirm that it stopped: it may keep running on the server until it ends",
          );
          expect(logged.join("")).toMatch(/op=kill-failed message="MySQL error 1226: /);
        }
        expect(s).toBeGreaterThanOrEqual(30);
        expect(s).toBeLessThan(38);
        // The SLEEP ends on its own at 40 s and frees the account's one connection.
        const lonelyQueries = () => processCount("USER = 'lonely' AND INFO LIKE 'SHOW COLLATION%'");
        expect(await settled(lonelyQueries, 20_000)).toBe(0);
      },
      60_000,
    );

    it("reports progress while a call runs, and stops the statement when the call is cancelled", async () => {
      const out: Array<Record<string, unknown>> = [];
      const d = createDispatcher({
        write: (m: object) => out.push(m as Record<string, unknown>),
        deps: { env },
        progressIntervalMs: 200,
      });
      d.acceptLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "slow",
          method: "tools/call",
          params: {
            name: "sql_query",
            arguments: { sql: "SELECT SLEEP(20) AS s" },
            _meta: { progressToken: "t1" },
          },
        }),
      );
      await Bun.sleep(1500);
      expect(await runningReaderQueries()).toBe(1);
      d.acceptLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: "slow" },
        }),
      );
      await d.idle();
      expect(
        out.filter((m) => m.method === "notifications/progress").length,
      ).toBeGreaterThanOrEqual(3);
      // A cancelled call gets no response, and its statement is gone from the server.
      expect(out.some((m) => m.id === "slow")).toBe(false);
      expect(await runningReaderQueries()).toBe(0);
    }, 30_000);

    it("reads a huge result in seconds: the database stops at the limit", async () => {
      const started = performance.now();
      // 1200³ rows, about 1.7 billion: only a limit applied by the database answers this fast.
      const r = await ok("SELECT a.id FROM items a, items b, items c");
      expect(r.row_count).toBe(500);
      expect(r.truncated).toBe(true);
      expect(performance.now() - started).toBeLessThan(10_000);
    }, 30_000);

    it("reads a column named with a non-ASCII letter through an ASCII alias, and refuses it as a qualifier", async () => {
      expect((await ok("SELECT c.prénom FROM clients c")).rows).toEqual([["Zoé"]]);
      expect((await ok("SELECT `c`.`prénom` FROM clients AS c")).rows).toEqual([["Zoé"]]);
      await refusedBy(
        "SELECT prénom.x FROM clients AS prénom",
        /non-ASCII character in a qualifier/,
      );
    }, 30_000);

    it.skipIf(spec.engine !== "mariadb")(
      "refuses MariaDB's executable comments, which MariaDB runs, in both tools",
      async () => {
        const conn = await root.reserve();
        try {
          // The control: MariaDB runs what `/*M!` holds, a column here and a second row there.
          const rows = await sendStatement(
            conn,
            derivedStatement("SELECT 1 AS a /*M! , 2 AS b */"),
          );
          expect(rows).toEqual([{ a: 1, b: 2 }]);
        } finally {
          await conn.release();
        }
        await refusedBy("SELECT 1 AS a /*M! , 2 AS b */", /executable comments/);
        const { body } = await execute(
          "INSERT INTO notes (body) VALUES ('m-shown') /*M!100100 , ('m-hidden') */",
          as("editor"),
        );
        expect(body.refused).toBe(true);
        expect(String(body.reason)).toMatch(/executable comments/);
        const [{ n }] = await root.unsafe(
          "SELECT COUNT(*) AS n FROM shop.notes WHERE body LIKE 'm-%'",
        );
        expect(Number(n)).toBe(0);
      },
      30_000,
    );

    it.skipIf(spec.engine !== "mariadb")(
      "keeps a MariaDB sequence where it was: the read-only transaction refuses to advance it",
      async () => {
        await root.unsafe("CREATE SEQUENCE shop.seq");
        await root.unsafe("GRANT SELECT, INSERT ON shop.seq TO 'editor'@'%'");
        try {
          for (const sql of [
            "SELECT NEXTVAL(seq) AS n",
            "SELECT NEXT VALUE FOR seq AS n",
            "SELECT SETVAL(seq, 100) AS n",
          ]) {
            expect(await failed(sql, as("editor"))).toMatch(
              /^MariaDB error 1792: Cannot execute statement in a READ ONLY transaction$/,
            );
          }
          // Reading the sequence and the session's last value is a read.
          expect((await ok("SELECT LASTVAL(seq) AS l", as("editor"))).rows).toEqual([[null]]);
          const [{ next }] = await root.unsafe(
            "SELECT next_not_cached_value AS next FROM shop.seq",
          );
          expect(Number(next)).toBe(1);
          // The write tool advances none either: its statements are not reads.
          await execute("SELECT NEXTVAL(seq) AS n", as("editor")).then(({ body }) =>
            expect(String(body.reason)).toMatch(/^this tool writes, and SELECT reads/),
          );
        } finally {
          await root.unsafe("DROP SEQUENCE shop.seq");
        }
      },
      30_000,
    );

    it.skipIf(spec.engine !== "mariadb")(
      "refuses what prints the password's hash, which MariaDB shows the account itself",
      async () => {
        const reader = await direct("reader", readerPassword);
        try {
          // The control: past the tool, MariaDB prints the account's own hash.
          const conn = await reader.reserve();
          try {
            for (const sql of ["SHOW GRANTS", "SHOW CREATE USER CURRENT_USER"]) {
              const rows = await sendStatement(conn, sql);
              expect(JSON.stringify(rows)).toMatch(/IDENTIFIED BY PASSWORD '\*[0-9A-F]{40}'/);
            }
          } finally {
            await conn.release();
          }
        } finally {
          await reader.close({ timeout: 1 }).catch(() => {});
        }
        for (const sql of ["SHOW GRANTS", "SHOW CREATE USER CURRENT_USER"]) {
          await refusedBy(sql, /prints the hash of (the|an) account's password/);
        }
      },
      30_000,
    );

    it.skipIf(spec.engine !== "mariadb")(
      "refuses USE, which MariaDB prepares and runs, and TABLE, which it does not have",
      async () => {
        const conn = await root.reserve();
        try {
          // The control: a prepared USE changes the session's database on MariaDB.
          await sendStatement(conn, "USE shop");
          expect(await conn.unsafe("SELECT DATABASE() AS d")).toEqual([{ d: "shop" }]);
          const table = await sendStatement(conn, derivedStatement("TABLE items")).then(
            () => "ran",
            (e: { errno?: number }) => e.errno,
          );
          expect(table).toBe(1064);
        } finally {
          await conn.unsafe("USE mysql");
          await conn.release();
        }
        await refusedBy("USE mysql", /^USE is refused by the read tool/);
        const { body } = await execute("USE mysql", as("editor"));
        expect(String(body.reason)).toMatch(/^USE is refused by the write tool/);
        await refusedBy("TABLE items", /^TABLE is MySQL's statement, which MariaDB does not have/);
      },
      30_000,
    );

    it.skipIf(spec.engine !== "mariadb")(
      "refuses every account when PUBLIC holds FILE, MariaDB's grant to all",
      async () => {
        await root.unsafe("GRANT FILE ON *.* TO PUBLIC");
        try {
          await refusedBy("SELECT 1 AS one", /has the FILE privilege/);
          const { body } = await execute("UPDATE items SET name = name WHERE id = 0", as("editor"));
          expect(String(body.reason)).toMatch(/has the FILE privilege/);
        } finally {
          await root.unsafe("REVOKE FILE ON *.* FROM PUBLIC");
        }
        expect((await ok("SELECT 1 AS one")).rows).toEqual([[1]]);
      },
      30_000,
    );

    describe("connection failures, each in plain words", () => {
      it("refuses the other engine's server, by its version", async () => {
        const other = spec.engine === "mysql" ? "mariadb" : "mysql";
        const { body } = await call("SELECT 1", { ...env, SQL_ENGINE: other });
        expect(body.refused).toBe(true);
        expect(String(body.reason)).toMatch(
          other === "mysql"
            ? /^this server is MariaDB: choose the MariaDB engine$/
            : /^this server is not MariaDB \(8\.4\.\d+\): choose the MySQL engine$/,
        );
      }, 30_000);

      it.skipIf(!spec.disguised)(
        "tells MariaDB from MySQL by more than the version it names itself with",
        async () => {
          const disguised = await direct("root", ROOT_PASSWORD, "mysql", disguisedPort);
          try {
            expect(await disguised.unsafe("SELECT VERSION() AS v")).toEqual([{ v: "8.4.3" }]);
            await disguised.unsafe("CREATE DATABASE IF NOT EXISTS shop");
          } finally {
            await disguised.close();
          }
          const e = {
            ...(await connectionEnv({ port: disguisedPort })),
            SQL_USER: "root",
            SQL_PASSWORD_PATH: join(work, "root-password"),
          };
          const asMysql = await call("SELECT 1", { ...e, SQL_ENGINE: "mysql" });
          expect(asMysql.body.refused).toBe(true);
          expect(String(asMysql.body.reason)).toBe(
            "this server is MariaDB: choose the MariaDB engine",
          );
          const asMariadb = await call("SELECT 1", { ...e, SQL_ENGINE: "mariadb" });
          expect(asMariadb.body.refused).toBe(true);
          expect(String(asMariadb.body.reason)).toMatch(
            /^this MariaDB server names its version 8\.4\.3/,
          );
        },
        30_000,
      );

      it.skipIf(!spec.autocert)(
        "refuses the self-signed certificate MariaDB makes up, and says what to configure",
        async () => {
          const e = await connectionEnv({ port: autocertPort });
          const msg = await failed("SELECT 1", e);
          expect(msg).toMatch(
            /^the server's TLS certificate was refused \(DEPTH_ZERO_SELF_SIGNED_CERT\)/,
          );
          expect(msg).toMatch(/MariaDB 11\.4 and later make up a self-signed certificate/);
        },
        30_000,
      );

      it.skipIf(spec.unsupportedAuth.length === 0)(
        "refuses, in plain words, an account that signs in with a method Bun's client does not speak",
        async () => {
          for (const { plugin, soname } of spec.unsupportedAuth) {
            const user = `auth_${plugin}`;
            const password = `${plugin}-${crypto.randomUUID()}`;
            await root.unsafe(`INSTALL SONAME '${soname}'`).catch(() => {});
            await root.unsafe(
              `CREATE OR REPLACE USER '${user}'@'%' IDENTIFIED VIA ${plugin} USING PASSWORD('${password}')`,
            );
            await root.unsafe(`GRANT SELECT ON shop.* TO '${user}'@'%'`);
            const pw = join(work, `${user}-password`);
            writeFileSync(pw, password, { mode: 0o600 });
            try {
              const msg = await failed("SELECT 1", {
                ...env,
                SQL_USER: user,
                SQL_PASSWORD_PATH: pw,
              });
              expect({ plugin, msg }).toEqual({
                plugin,
                msg: "the database account signs in with an authentication method this client does not support (ed25519 and PARSEC are not): ask the database administrator for an account that signs in with mysql_native_password",
              });
            } finally {
              await root.unsafe(`DROP USER '${user}'@'%'`);
            }
          }
        },
        60_000,
      );
      it("reports a refused password as the database's refusal, not as missing TLS", async () => {
        const wrong = join(work, "wrong-password");
        writeFileSync(wrong, "not-the-password", { mode: 0o600 });
        const msg = await failed("SELECT 1", { ...env, SQL_PASSWORD_PATH: wrong });
        expect(msg).toMatch(new RegExp(`${spec.label} error 1045: Access denied`));
        expect(msg).not.toMatch(/TLS/);
      }, 30_000);

      it("refuses a certificate from another authority", async () => {
        const e = await connectionEnv({ ca: join(certs, "wrong-ca.crt") });
        expect(await failed("SELECT 1", e)).toMatch(
          /TLS certificate was refused \(SELF_SIGNED_CERT_IN_CHAIN\)/,
        );
      }, 30_000);

      it("refuses a certificate issued for another name", async () => {
        const e = await connectionEnv({ host: "other-name.sql-test.example" });
        expect(await failed("SELECT 1", e)).toMatch(
          /not valid for the name other-name\.sql-test\.example/,
        );
      }, 30_000);

      it.skipIf(!spec.plain)(
        "refuses a server without TLS, with no fallback to clear text",
        async () => {
          const e = await connectionEnv({ port: plainPort });
          expect(await failed("SELECT 1", e)).toMatch(/does not offer TLS/);
          // The listener reports a tunnel opened once the client's first bytes pass its
          // check: the client sent none, so no credential went out in clear.
          expect(events.filter((ev) => ev.target === `${NAME}:${plainPort}`)).toEqual([]);
        },
        30_000,
      );

      it.skipIf(!spec.platform)(
        "reports the platform's refusal of a port other than the connection's",
        async () => {
          // The listener allows the connection's port only; the server dials what it is configured with.
          const e = await connectionEnv({ egressPort: tlsPort + 1 });
          expect(await failed("SELECT 1", e)).toMatch(
            /address refused by the platform: name not found, private or not allowed address/,
          );
        },
        30_000,
      );

      it.skipIf(!spec.platform)(
        "reports the platform's refusal of a host other than the connection's",
        async () => {
          // The listener allows the connection's host only; this name resolves and passes the floor.
          const other = "other-name.sql-test.example";
          const e = await connectionEnv({ host: other, egressHost: NAME });
          expect(await failed("SELECT 1", e)).toMatch(
            /address refused by the platform: name not found, private or not allowed address/,
          );
          expect(events).toContainEqual(
            expect.objectContaining({
              kind: "tunnel-refused",
              target: `${other}:${tlsPort}`,
              reason: "not-authorized",
            }),
          );
        },
        30_000,
      );

      it.skipIf(!spec.platform)(
        "reports the platform's refusal of a private literal address",
        async () => {
          const e = await connectionEnv({ host: "10.11.12.13" });
          expect(await failed("SELECT 1", e)).toMatch(/address refused by the platform/);
          expect(events).toContainEqual(
            expect.objectContaining({
              kind: "tunnel-refused",
              target: `10.11.12.13:${tlsPort}`,
              reason: "ssrf",
            }),
          );
        },
        30_000,
      );

      it.skipIf(!spec.platform)(
        "reports the platform's refusal of a name that resolves to a private address",
        async () => {
          const e = await connectionEnv({ host: "private.sql-test.example" });
          expect(await failed("SELECT 1", e)).toMatch(/address refused by the platform/);
        },
        30_000,
      );

      it.skipIf(!spec.platform)(
        "reports the platform's refusal of a name that does not resolve",
        async () => {
          const e = await connectionEnv({ host: "nowhere.sql-test.example" });
          expect(await failed("SELECT 1", e)).toMatch(/address refused by the platform/);
          expect(events).toContainEqual(
            expect.objectContaining({ reason: "dns-resolution-failed" }),
          );
        },
        30_000,
      );

      it.skipIf(!spec.platform)(
        "reports a host that does not answer as unreachable",
        async () => {
          // An allowed name on a port nothing listens on: the listener closes the tunnel without a word.
          const closed = 1;
          const e = await connectionEnv({ port: closed });
          const started = performance.now();
          expect(await failed("SELECT 1", e)).toMatch(/host unreachable: db\.sql-test\.example:1/);
          // Reported when the listener closes the tunnel, not after a deadline of this side's.
          expect(performance.now() - started).toBeLessThan(5_000);
        },
        40_000,
      );
    });

    /** The server as the platform runs it: a process speaking MCP on stdio. */
    async function overStdio(
      procEnv: Env,
      sqls: string[],
      tool = "sql_query",
    ): Promise<{ out: string; err: string }> {
      const proc = Bun.spawn(["bun", SERVER_ENTRY], {
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...procEnv },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      for (const [i, sql] of sqls.entries()) {
        proc.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "tools/call",
            params: { name: tool, arguments: { sql } },
          }) + "\n",
        );
      }
      proc.stdin.flush();
      // Closing stdin cancels what is still queued: read every answer first.
      const errText = new Response(proc.stderr).text();
      const reader = proc.stdout.getReader();
      let out = "";
      while (out.split("\n").filter(Boolean).length < sqls.length) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      proc.stdin.end();
      await proc.exited;
      return { out, err: await errText };
    }

    it("keeps verifying the certificate when the environment says not to", async () => {
      const { out } = await overStdio(
        { ...env, SQL_CA_PATH: join(certs, "wrong-ca.crt"), NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        ["SELECT 1"],
      );
      expect(out).toMatch(/TLS certificate was refused/);
    }, 30_000);

    describe.skipIf(!spec.platform)(
      "a database that accepts the connection and then says nothing",
      () => {
        let silent: Server;
        let silentPort: number;
        const held: Socket[] = [];
        beforeAll(async () => {
          silent = createServer((s) => void held.push(s));
          await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
          silentPort = (silent.address() as { port: number }).port;
        });
        afterAll(() => {
          for (const s of held) s.destroy();
          silent.close();
        });

        it("gives up opening the session after 15 s, in plain words", async () => {
          const e = await connectionEnv({ host: "silent.sql-test.example", port: silentPort });
          const started = performance.now();
          expect(await failed("SELECT 1", e)).toBe(
            "the database server did not open a session within 15 s",
          );
          const s = (performance.now() - started) / 1000;
          expect(s).toBeGreaterThanOrEqual(14.5);
          expect(s).toBeLessThan(18);
        }, 30_000);

        it("stops opening the session when the call is cancelled", async () => {
          const e = await connectionEnv({ host: "silent.sql-test.example", port: silentPort });
          const controller = new AbortController();
          setTimeout(() => controller.abort(), 1000);
          const started = performance.now();
          const outcome = await queryTool(
            { sql: "SELECT 1" },
            { env: e, signal: controller.signal },
          ).then(
            () => "answered",
            (err: Error) => err.constructor.name,
          );
          expect(outcome).toBe("CallCancelled");
          expect(performance.now() - started).toBeLessThan(4000);
        }, 30_000);
      },
    );

    describe("sql_execute, the write tool", () => {
      const editor = () => as("editor");
      const wrote = async (sql: string, e: Env = editor()) => {
        const reply = await execute(sql, e);
        if (reply.isError)
          throw new Error(`unexpected error for ${sql}: ${JSON.stringify(reply.body)}`);
        return reply.body;
      };
      const writeFailed = async (sql: string, e: Env = editor()) => {
        const reply = await execute(sql, e);
        expect({ sql, isError: reply.isError, refused: reply.body.refused }).toEqual({
          sql,
          isError: true,
          refused: undefined,
        });
        return String(reply.body.error);
      };
      const writeRefused = async (sql: string, reason: RegExp, e: Env = editor()) => {
        const { isError, body } = await execute(sql, e);
        expect({ sql, isError, refused: body.refused }).toEqual({
          sql,
          isError: true,
          refused: true,
        });
        expect(String(body.reason)).toMatch(reason);
      };
      const notes = async (body: string) =>
        (await root.unsafe(`SELECT id FROM shop.notes WHERE body = '${body}' ORDER BY id`)).map(
          (r: { id: number }) => r.id,
        );
      /** Statements of `editor` the server is still running. */
      const runningEditorQueries = () => processCount("USER = 'editor' AND INFO IS NOT NULL");

      /** Runs `body` with the server's global sql_mode set to `mode`, then sets it back. */
      const withServerMode = async (mode: string, body: () => Promise<void>) => {
        const [{ m: original }] = await root.unsafe("SELECT @@GLOBAL.sql_mode AS m");
        await root.unsafe(`SET GLOBAL sql_mode = '${mode}'`);
        try {
          await body();
        } finally {
          await root.unsafe(`SET GLOBAL sql_mode = '${original}'`);
        }
      };
      /** A statement on a root session in `mode`, outside the tool, as the application would send it. */
      /**
       * Runs `body` on root's one session with its sql_mode set to `mode`, false when
       * the server has no such mode, then sets the session's own back.
       */
      const withSessionMode = async <T>(
        mode: string,
        body: (conn: Awaited<ReturnType<typeof root.reserve>>) => Promise<T>,
      ): Promise<T | false> => {
        const conn = await root.reserve();
        const [{ m: own }] = await conn.unsafe("SELECT @@SESSION.sql_mode AS m");
        try {
          const set = await conn.unsafe(`SET SESSION sql_mode = '${mode}'`).then(
            () => true,
            () => false,
          );
          return set ? await body(conn) : false;
        } finally {
          await conn.unsafe(`SET SESSION sql_mode = '${own}'`);
          await conn.release();
        }
      };
      const inMode = async (mode: string, sql: string) =>
        withSessionMode(mode, (conn) =>
          // The mode in the text: Bun caches a prepared statement by its text.
          sendStatement(conn, `${sql} /* ${mode} */`).then(
            (rows: Record<string, unknown>[]) => rows.map((r) => Object.values(r)),
            (e: { errno?: number }) => `error ${e.errno}`,
          ),
        );

      it.each([
        "ANSI_QUOTES",
        "PIPES_AS_CONCAT",
        "NO_BACKSLASH_ESCAPES",
        "ANSI",
        "MSSQL",
        "ORACLE",
      ])(
        "reads a statement as the default mode does on a server in %s mode, in both tools",
        async (mode) => {
          if (spec.engine === "mysql" && (mode === "MSSQL" || mode === "ORACLE")) return; // MySQL 8 has neither (1231).
          await withServerMode(mode, async () => {
            // The control: in this mode, the server reads these texts differently.
            if (mode !== "NO_BACKSLASH_ESCAPES") {
              const quoted = await inMode(mode, `SELECT "a" AS x, 'a' || 'b' AS y`);
              expect(quoted).not.toEqual([["a", 0]]);
            }
            const read = await ok(`SELECT "a" AS x, 'a' || 'b' AS y, '' IS NULL AS z`);
            expect(read.rows).toEqual([["a", 0, 0]]);
            const [mode_] = (await ok("SELECT @@SESSION.sql_mode AS m")).rows[0] as [string];
            for (const flag of [
              "ANSI_QUOTES",
              "PIPES_AS_CONCAT",
              "NO_BACKSLASH_ESCAPES",
              "IGNORE_SPACE",
              mode,
            ]) {
              expect(mode_.split(",")).not.toContain(flag);
            }
            const written = await wrote(`INSERT INTO notes (body) VALUES ("mode-double-quote")`);
            expect(written.affected_rows).toBe(1);
          });
          // Read once the mode is back: under ORACLE, root's own new sessions read `body` as a keyword.
          expect(await notes("mode-double-quote")).toHaveLength(1);
          await root.unsafe("DELETE FROM shop.notes WHERE body = 'mode-double-quote'");
        },
        30_000,
      );

      it("keeps the server's strict mode, and its absence, as the application sees them", async () => {
        await root.unsafe(
          "CREATE TABLE IF NOT EXISTS shop.strict_t (id INT PRIMARY KEY, v VARCHAR(5) NOT NULL)",
        );
        try {
          await withServerMode("STRICT_TRANS_TABLES", async () => {
            // The application: an INSERT that leaves a NOT NULL column without default fails.
            expect(
              await inMode("STRICT_TRANS_TABLES", "INSERT INTO shop.strict_t (id) VALUES (1)"),
            ).toBe("error 1364");
            expect(await writeFailed("INSERT INTO strict_t (id) VALUES (1)")).toContain("1364");
          });
          await withServerMode("", async () => {
            // Without strict mode, the same INSERT stores an empty string, here as there.
            expect(await inMode("", "INSERT INTO shop.strict_t (id) VALUES (2)")).toEqual([]);
            await wrote("INSERT INTO strict_t (id) VALUES (3)");
            expect(await root.unsafe("SELECT id, v FROM shop.strict_t ORDER BY id")).toEqual([
              { id: 2, v: "" },
              { id: 3, v: "" },
            ]);
          });
        } finally {
          await root.unsafe("DROP TABLE IF EXISTS shop.strict_t");
        }
      }, 30_000);

      it("finds no sql_mode but MariaDB's MSSQL that adds a delimiter to the text", async () => {
        const probes = [
          "SELECT 1 AS a #x\n, 2 AS b",
          "SELECT 1 AS a /* x /* y */ , 2 AS b",
          "SELECT 1 AS a -- x\n, 2 AS b",
          "SELECT 'a''b' AS x",
          `SELECT 1 AS "a""b"`,
          "SELECT 1 AS `a``b`",
          "SELECT $$a$$ AS x",
          "SELECT q'[a]' AS x",
          "SELECT {a 1} AS x",
        ];
        const bracket = "SELECT 1 AS [a b]";
        const modes = [
          "ANSI",
          "ANSI_QUOTES",
          "PIPES_AS_CONCAT",
          "IGNORE_SPACE",
          "NO_BACKSLASH_ESCAPES",
          "HIGH_NOT_PRECEDENCE",
          "REAL_AS_FLOAT",
          "TRADITIONAL",
          "MSSQL",
          "ORACLE",
          "DB2",
          "POSTGRESQL",
          "MAXDB",
          "MYSQL323",
          "MYSQL40",
          "EMPTY_STRING_IS_NULL",
          "SIMULTANEOUS_ASSIGNMENT",
          "NO_KEY_OPTIONS",
          "TIME_ROUND_FRACTIONAL",
        ];
        const base = await Promise.all(probes.map((p) => inMode("", p)));
        expect(await inMode("", bracket)).toBe("error 1064");
        const walked: string[] = [];
        for (const mode of modes) {
          if ((await withSessionMode(mode, async () => true)) === false) continue;
          walked.push(mode);
          for (const [i, p] of probes.entries()) {
            expect({ mode, p, r: await inMode(mode, p) }).toEqual({ mode, p, r: base[i] });
          }
          expect({ mode, r: await inMode(mode, bracket) }).toEqual({
            mode,
            r: mode === "MSSQL" ? [[1]] : "error 1064",
          });
        }
        expect(walked).toContain("ANSI_QUOTES");
        if (spec.engine === "mariadb") expect(walked).toContain("MSSQL");
      }, 60_000);

      it.skipIf(spec.engine !== "mariadb")(
        "refuses square brackets on a server in MSSQL mode, which reads them as quotes, and nothing of another session leaks",
        async () => {
          const noteCount = async () =>
            Number((await root.unsafe("SELECT COUNT(*) AS n FROM shop.notes"))[0].n);
          const before = await noteCount();
          await withServerMode("MSSQL", async () => {
            // The control, outside the tool: in this mode, the server runs what the brackets hide.
            expect(
              await inMode("MSSQL", "SELECT 1 AS [a'], IS_FREE_LOCK(CHAR(120)) AS l, 2 AS [']"),
            ).toEqual([[1, 1, 2]]);
            await refusedBy(MSSQL_LOCK, bracketRefusal("read"));
            await refusedBy(MSSQL_LEAK, bracketRefusal("read"));
            await writeRefused(MSSQL_WRITE, bracketRefusal("write"));
            expect(await root.unsafe("SELECT IS_FREE_LOCK('x') AS f")).toEqual([{ f: 1 }]);
            expect(await noteCount()).toBe(before);
          });
        },
        30_000,
      );

      it("refuses a MariaDB compound statement before it is sent, and the table stays as it was", async () => {
        // With a semicolon inside, the one-statement rule refuses it first; else the forms, or the colon rule.
        const blocks = [
          [
            "BEGIN NOT ATOMIC INSERT INTO notes (body) VALUES ('block'); END",
            /^one statement per call/,
          ],
          [
            "label: BEGIN NOT ATOMIC INSERT INTO notes (body) VALUES ('block'); END",
            /^one statement per call/,
          ],
          [
            "IF 1 = 1 THEN INSERT INTO notes (body) VALUES ('block'); END IF",
            /^one statement per call/,
          ],
          [
            "BEGIN NOT ATOMIC END",
            /^this statement is not one the write tool runs \(it starts with BEGIN\)/,
          ],
          ["label: BEGIN NOT ATOMIC END label", /^a colon outside quotes and comments is refused/],
          // A keyword joined to a non-ASCII letter is a name, here a label, to the server.
          ["INSERTé: BEGIN NOT ATOMIC END", /^a colon outside quotes and comments is refused/],
          [
            "INSERTé INTO notes (body) VALUES ('block')",
            /^this statement is not one the write tool runs \(it starts with INSERTé\)/,
          ],
        ] as const;
        if (spec.engine === "mariadb") {
          // The control: MariaDB prepares a compound statement, and runs every statement in it.
          const conn = await root.reserve();
          try {
            await sendStatement(
              conn,
              "BEGIN NOT ATOMIC INSERT INTO shop.notes (body) VALUES ('block-control'); INSERT INTO shop.notes (body) VALUES ('block-control'); END",
            );
          } finally {
            await conn.release();
          }
          expect(await notes("block-control")).toHaveLength(2);
          await root.unsafe("DELETE FROM shop.notes WHERE body = 'block-control'");
        }
        for (const [sql, reason] of blocks) await writeRefused(sql, reason);
        expect(await notes("block")).toEqual([]);
      }, 30_000);

      it("reports the rows that INSERT, UPDATE and DELETE changed, and the id an INSERT generated", async () => {
        const version = expect.stringMatching(spec.version);
        const inserted = await wrote(
          "INSERT INTO notes (body) VALUES ('crud-a'), ('crud-b'), ('crud-c')",
        );
        const ids = await notes("crud-a");
        // The first AUTO_INCREMENT value of the statement; no warning, though the account can write.
        expect(inserted).toEqual({
          engine: spec.engine,
          version,
          affected_rows: 3,
          last_insert_id: ids[0],
        });
        expect(
          await wrote("UPDATE notes SET body = 'crud-z' WHERE body IN ('crud-b', 'crud-c')"),
        ).toEqual({
          engine: spec.engine,
          version,
          affected_rows: 2,
        });
        // The server counts the rows a statement changed, not the rows it matched.
        expect(
          (await wrote("UPDATE notes SET body = 'crud-z' WHERE body = 'crud-z'")).affected_rows,
        ).toBe(0);
        expect((await wrote("DELETE FROM notes WHERE body LIKE 'crud-%';")).affected_rows).toBe(3);
        expect([...(await notes("crud-a")), ...(await notes("crud-z"))]).toEqual([]);
      }, 30_000);

      it("commits each statement on its own, on a server whose sessions start with autocommit off", async () => {
        await root.unsafe("SET GLOBAL autocommit = 0");
        try {
          expect(
            (await wrote("INSERT INTO notes (body) VALUES ('autocommit')")).affected_rows,
          ).toBe(1);
        } finally {
          await root.unsafe("SET GLOBAL autocommit = 1");
        }
        // root's own session commits on its own: it sees what another session committed.
        expect(await notes("autocommit")).toHaveLength(1);
        await root.unsafe("DELETE FROM shop.notes WHERE body = 'autocommit'");
      }, 30_000);

      it("refuses a second statement, and the table it aims at stays: by the guard, then by MySQL", async () => {
        const second = "INSERT INTO notes (body) VALUES ('second'); DROP TABLE victim";
        await writeRefused(second, /one statement per call/);
        // Barrier two alone, past the guard: MySQL refuses the text as one prepared statement.
        const conn = await root.reserve();
        try {
          const sent = sendStatement(
            conn,
            "INSERT INTO shop.notes (body) VALUES ('second'); DROP TABLE shop.victim",
          );
          expect(
            await sent.then(
              () => "ran",
              (e: { errno?: number }) => e.errno,
            ),
          ).toBe(1064);
        } finally {
          await conn.release();
        }
        expect(await victimExists()).toBe(true);
        expect(await notes("second")).toEqual([]);
      }, 30_000);

      it("creates, alters and drops a table when the account allows it", async () => {
        const exists = async () => (await root.unsafe("SHOW TABLES FROM shop LIKE 'made'")).length;
        expect((await wrote("CREATE TABLE made (id INT PRIMARY KEY)")).affected_rows).toBe(0);
        expect(await exists()).toBe(1);
        await wrote("ALTER TABLE made ADD note VARCHAR(10)");
        expect((await wrote("INSERT INTO made VALUES (1, 'x'), (2, 'y')")).affected_rows).toBe(2);
        await wrote("DROP TABLE made");
        expect(await exists()).toBe(0);
      }, 30_000);

      it("refuses the form this engine does not run, which the server refuses as well", async () => {
        // The control: MySQL does not prepare ALTER VIEW (1295), MariaDB does not
        // parse a WITH that leads a DELETE (1064).
        const sql =
          spec.engine === "mysql"
            ? "ALTER VIEW shop.unseen AS SELECT 1"
            : "WITH x AS (SELECT 0 AS n) DELETE FROM shop.notes WHERE id IN (SELECT n FROM x)";
        const conn = await root.reserve();
        try {
          expect(
            await sendStatement(conn, sql).then(
              () => "ran",
              (e: { errno?: number }) => e.errno,
            ),
          ).toBe(spec.engine === "mysql" ? 1295 : 1064);
        } finally {
          await conn.release();
        }
        await writeRefused(
          sql.replace("shop.", ""),
          spec.engine === "mysql"
            ? /^ALTER VIEW is refused by the write tool on MySQL/
            : /^a WITH that leads an UPDATE or a DELETE is refused by the write tool on MariaDB/,
        );
      }, 30_000);

      it("refuses to create a procedure, which MySQL does not prepare and MariaDB does, for any such statement", async () => {
        // The control: MySQL itself refuses to prepare it (error 1295); MariaDB creates it.
        const conn = await root.reserve();
        try {
          const sent = sendStatement(conn, "CREATE PROCEDURE shop.p() SELECT 1");
          expect(
            await sent.then(
              () => "ran",
              (e: { errno?: number }) => e.errno,
            ),
          ).toBe(spec.engine === "mysql" ? 1295 : "ran");
          await conn.unsafe("DROP PROCEDURE IF EXISTS shop.p");
        } finally {
          await conn.release();
        }
        await writeRefused(
          "CREATE PROCEDURE p() BEGIN DELETE FROM notes; END",
          /does not create procedures, functions, triggers or events \(CREATE PROCEDURE\)/,
        );
        // Statements MySQL does not prepare lie outside the write tool's forms: refused before.
        for (const sql of ["START TRANSACTION", "DROP PROCEDURE IF EXISTS p"]) {
          await writeRefused(sql, /^this statement is not one the write tool runs/);
        }
        const [{ n }] = await root.unsafe(
          "SELECT COUNT(*) AS n FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'shop' AND ROUTINE_NAME = 'p'",
        );
        expect(Number(n)).toBe(0);
      }, 30_000);

      it("reports a write the account may not make in plain words", async () => {
        expect(await writeFailed("INSERT INTO notes (body) VALUES ('reader')", env)).toMatch(
          new RegExp(
            `^${spec.label} error 1142: INSERT command denied to user 'reader'@.* only the database administrator can grant it\\.$`,
          ),
        );
        expect(await writeFailed("CREATE TABLE nope (a INT)", env)).toMatch(
          new RegExp(`^${spec.label} error 1142: CREATE command denied`),
        );
        expect(await notes("reader")).toEqual([]);
      }, 30_000);

      it("refuses an account with FILE before the statement is sent, without the read tool's warning", async () => {
        // The control: the account may insert, and does so past the tool.
        const filer = await direct("filer", filerPassword);
        try {
          await filer.unsafe("INSERT INTO shop.notes (body) VALUES ('filer-control')");
        } finally {
          await filer.close({ timeout: 1 }).catch(() => {});
        }
        expect(await notes("filer-control")).toHaveLength(1);
        for (const user of ["filer", "fileroled"] as const) {
          await writeRefused(
            `INSERT INTO notes (body) VALUES ('${user}')`,
            /FILE privilege: .* which the write tool refuses\. Use a dedicated account .* without FILE or PROCESS\.$/,
            as(user),
          );
          expect(await notes(user)).toEqual([]);
        }
        await root.unsafe("DELETE FROM shop.notes WHERE body = 'filer-control'");
      }, 30_000);

      it.each([
        ["may update every database", "wide", () => widePassword, "UPDATE ON *.*"],
        [
          "holds a dynamic global privilege",
          "sysvar",
          () => sysvarPassword,
          `${spec.globalPrivilege} ON *.*`,
        ],
        [
          "holds it through an active role",
          "roleadm",
          () => roleadmPassword,
          `${spec.globalPrivilege} ON *.*`,
        ],
      ] as const)(
        "refuses an account that %s before the statement is sent",
        async (_, user, password, named) => {
          await root.unsafe("INSERT INTO shop.slow VALUES (1, 'a')");
          try {
            // The control: the account may update, and does so past the tool.
            const session = await direct(user, password());
            try {
              await session.unsafe("UPDATE shop.slow SET v = 'b' WHERE id = 1");
            } finally {
              await session.close({ timeout: 1 }).catch(() => {});
            }
            expect(await root.unsafe("SELECT v FROM shop.slow")).toEqual([{ v: "b" }]);
            const { isError, body } = await execute(
              "UPDATE slow SET v = 'c' WHERE id = 1",
              as(user),
            );
            expect({ isError, refused: body.refused }).toEqual({ isError: true, refused: true });
            expect(String(body.reason)).toStartWith(
              `this database account can write beyond one database (${named}): `,
            );
            expect(await root.unsafe("SELECT v FROM shop.slow")).toEqual([{ v: "b" }]);
          } finally {
            await root.unsafe("DELETE FROM shop.slow");
          }
        },
        30_000,
      );

      it("refuses KILL: the account's other session lives on", async () => {
        const other = await direct("editor", editorPassword);
        try {
          const [{ id }] = await other.unsafe("SELECT CONNECTION_ID() AS id");
          await writeRefused(`KILL ${id}`, /server administration .* is refused by the write tool/);
          expect(await other.unsafe("SELECT 1 AS one")).toEqual([{ one: 1 }]);
        } finally {
          await other.close({ timeout: 1 }).catch(() => {});
        }
      }, 30_000);

      it("refuses CALL: the procedure does not run", async () => {
        await writeRefused("CALL add_note()", /CALL is refused by the write tool/);
        expect(await notes("called")).toEqual([]);
      }, 30_000);

      it("refuses to change the account's own password, which still opens the session", async () => {
        await writeRefused(
          "ALTER USER CURRENT_USER() IDENTIFIED BY 'chosen-by-the-agent'",
          /account management .* is refused by the write tool/,
        );
        expect((await wrote("INSERT INTO notes (body) VALUES ('still-in')")).affected_rows).toBe(1);
        await root.unsafe("DELETE FROM shop.notes WHERE body = 'still-in'");
      }, 30_000);

      const UNCONFIRMED =
        "the statement passed 30 s, the limit per statement, and MySQL did not confirm that it stopped: whether it wrote is unknown, as it may have completed on the server. Read the data to check before running it again.";
      const STOPPED = `the statement was stopped after 30 s, the limit per statement, and ${spec.label} rolled it back (a table that is not transactional, MyISAM for one, keeps the rows already changed)`;

      /** Waits for the statement MySQL would not stop to end on its own, before cleaning up. */
      const drained = async (user: string) => {
        const count = () =>
          processCount(
            `USER IN ('${user}', 'root') AND (INFO LIKE 'UPDATE slow%' OR INFO LIKE 'DO SLEEP%')`,
          );
        expect(await settled(count, 20_000)).toBe(0);
      };

      it.skipIf(!spec.slow || !waitTests).each([
        [
          "its second connection is refused (MAX_USER_CONNECTIONS 1, error 1226)",
          "lonely",
          "UPDATE slow SET v = 'u' WHERE SLEEP(IF(id = 2, 40, 0)) = 0",
          /op=kill-failed message="MySQL error 1226: /,
        ],
        [
          "the statement runs a function with its definer's rights (error 1095)",
          "editor",
          "UPDATE slow SET v = slow_definer_fn() WHERE id = 1",
          /op=kill-failed message="MySQL error 1095: /,
        ],
      ] as const)(
        spec.limitCoversAll
          ? "stops the write at 30 s by MariaDB's own limit where MySQL refuses the KILL because %s"
          : "answers at 30 s when MySQL refuses the KILL because %s, and says the write's outcome is unknown",
        async (_, user, sql, killFailure) => {
          await root.unsafe("INSERT INTO shop.slow VALUES (1, 'a'), (2, 'b')");
          try {
            const logged: string[] = [];
            const started = performance.now();
            const reply = await execute(sql, as(user), {
              log: (line: string) => logged.push(line),
            });
            const s = (performance.now() - started) / 1000;
            console.log(`write, KILL refused (${user}): answered in ${s.toFixed(1)} s`);
            if (spec.limitCoversAll) {
              // The server's own limit stops it and rolls it back: no KILL is sent.
              expect(reply).toEqual({ isError: true, body: { error: STOPPED } });
              expect(logged.join("")).not.toContain("op=kill-failed");
              expect(await root.unsafe("SELECT id, v FROM shop.slow ORDER BY id")).toEqual([
                { id: 1, v: "a" },
                { id: 2, v: "b" },
              ]);
            } else {
              expect(reply).toEqual({ isError: true, body: { error: UNCONFIRMED } });
              expect(logged.join("")).toMatch(killFailure);
            }
            expect(s).toBeGreaterThanOrEqual(30);
            expect(s).toBeLessThan(38);
          } finally {
            await drained(user);
            await root.unsafe("DELETE FROM shop.slow");
          }
        },
        90_000,
      );

      it.skipIf(!spec.slow || !waitTests)(
        spec.limitCoversAll
          ? "stops a write at 30 s by MariaDB's own limit, and MariaDB rolls it back"
          : "stops a write at 30 s by a KILL QUERY, and MySQL rolls it back",
        async () => {
          await root.unsafe("INSERT INTO shop.slow VALUES (1, 'a'), (2, 'b')");
          try {
            const started = performance.now();
            // Row 1 is changed at once; row 2 then sleeps past the limit, which MySQL's own
            // max_execution_time does not cover (an UPDATE is not a SELECT).
            const msg = await writeFailed(
              "UPDATE slow SET v = CONCAT(v, '!') WHERE SLEEP(IF(id = 2, 40, 0)) = 0",
            );
            const s = (performance.now() - started) / 1000;
            expect(msg).toBe(STOPPED);
            expect(s).toBeGreaterThanOrEqual(30);
            expect(s).toBeLessThan(38);
            // Rolled back: row 1's change is gone too. And nothing of the call still runs.
            expect(await root.unsafe("SELECT id, v FROM shop.slow ORDER BY id")).toEqual([
              { id: 1, v: "a" },
              { id: 2, v: "b" },
            ]);
            expect(await runningEditorQueries()).toBe(0);
          } finally {
            await root.unsafe("DELETE FROM shop.slow");
          }
        },
        60_000,
      );

      // Ended by MySQL's own limits, set to 30 s in the session (error 1205), before the KILL at 30.5 s.
      it.skipIf(!spec.slow || !waitTests).each([
        [
          "a row lock (innodb_lock_wait_timeout)",
          "UPDATE shop.slow SET v = 'held' WHERE id = 1",
          "UPDATE slow SET v = 'w' WHERE id = 1",
        ],
        [
          "a metadata lock (lock_wait_timeout)",
          "SELECT * FROM shop.slow",
          "ALTER TABLE slow ADD extra INT",
        ],
      ])(
        "bounds the wait for %s to 30 s, and leaves the table as the holder had it",
        async (_, hold, write) => {
          await root.unsafe("INSERT INTO shop.slow VALUES (1, 'a')");
          const holder = await direct("root", ROOT_PASSWORD);
          const held = await holder.reserve();
          try {
            await held.unsafe("START TRANSACTION");
            await held.unsafe(hold);
            const started = performance.now();
            const msg = await writeFailed(write);
            const s = (performance.now() - started) / 1000;
            expect(msg).toMatch(
              new RegExp(
                `^${spec.label} error 1205: Lock wait timeout exceeded.*\\. The statement waited 30 s for a lock another session holds, and ${spec.label} gave it up and rolled it back\\.$`,
              ),
            );
            expect(s).toBeGreaterThanOrEqual(29.5);
            expect(s).toBeLessThan(31);
            expect(await runningEditorQueries()).toBe(0);
            await held.unsafe("ROLLBACK");
          } finally {
            await held.release();
            await holder.close({ timeout: 1 }).catch(() => {});
          }
          expect(await root.unsafe("SELECT * FROM shop.slow")).toEqual([{ id: 1, v: "a" }]);
          await root.unsafe("DELETE FROM shop.slow");
        },
        60_000,
      );

      it("never shows the password: not in a reply, not in the log, not on the server's stderr", async () => {
        const logged: string[] = [];
        const log = { log: (line: string) => logged.push(line) };
        const replies = [
          await execute("INSERT INTO notes (body) VALUES ('secret-check')", editor(), log),
          await execute("INSERT INTO missing_table VALUES (1)", editor(), log),
          await execute("INSERT INTO notes (body) VALUES ('x')", as("filer"), log),
        ];
        expect(replies.map((r) => r.isError)).toEqual([false, true, true]);
        const { out, err } = await overStdio(editor(), ["SELECT * FROM missing_table"]);
        expect(err).toContain("tool=sql_query");
        // The server as shipped does not know the write tool.
        const drop = ["DELETE FROM notes WHERE body = 'secret-check'"];
        const refused = await overStdio(editor(), drop, "sql_execute");
        expect(refused.out).toContain("Unknown tool: sql_execute");
        expect((await execute(drop[0]!, editor())).body.affected_rows).toBe(1);
        const seen = [
          ...replies.map((r) => JSON.stringify(r.body)),
          logged.join(""),
          out,
          err,
          refused.out,
          refused.err,
        ].join("\n");
        for (const secret of [editorPassword, filerPassword]) expect(seen).not.toContain(secret);
      }, 30_000);
    });

    // The sidecar cuts a tunnel idle for 2 min, a delay no test can shorten.
    it.skipIf(!spec.platform || !waitTests)(
      "reads again after the egress cuts idle tunnels (2 min), without an error",
      async () => {
        expect((await ok("SELECT 1 AS one")).rows).toEqual([[1]]);
        await Bun.sleep(125_000);
        expect((await ok("SELECT 2 AS two")).rows).toEqual([[2]]);
      },
      180_000,
    );
  },
);

// ───────────────────────────── PostgreSQL docker block ─────────────────────────────

/** What one PostgreSQL release's suite runs against. */
interface PgCase {
  title: string;
  service: string;
  version: RegExp;
  /** The major release: MERGE exists from 15. */
  series: number;
  /** The tests that wait out the 30 s limit, and those that do not depend on the release: one release. */
  slow: boolean;
}

const PG_CASES: PgCase[] = [
  { title: "PostgreSQL 17", service: "pg17-tls", version: /^17\.\d+/, series: 17, slow: true },
  { title: "PostgreSQL 16", service: "pg16-tls", version: /^16\.\d+/, series: 16, slow: false },
  { title: "PostgreSQL 14", service: "pg14-tls", version: /^14\.\d+/, series: 14, slow: false },
];

describe.skipIf(!dockerEnabled).each(PG_CASES.map((c) => [c.title, c] as const))(
  "sql_query and sql_execute against %s, through the sidecar's CONNECT listener",
  (_title, spec) => {
    let certs: string;
    let work: string;
    let tlsPort: number;
    let plainPort: number;
    /** The superuser, connected to the shop database: the fixture and the witnesses past the tool. */
    let root: SQL;
    const passwords = {
      reader: `reader-${crypto.randomUUID()}`,
      writer: `writer-${crypto.randomUUID()}`,
      editor: `editor-${crypto.randomUUID()}`,
      filer: `filer-${crypto.randomUUID()}`,
      indirect: `indirect-${crypto.randomUUID()}`,
      creator: `creator-${crypto.randomUUID()}`,
      linker: `linker-${crypto.randomUUID()}`,
      sneaky: `sneaky-${crypto.randomUUID()}`,
      hopper: `hopper-${crypto.randomUUID()}`,
      postgres: ROOT_PASSWORD,
    };
    type Account = keyof typeof passwords;
    const { listeners, events, egressFor, ok, failed, refusedBy, settled } = dockerSuite(
      () => env,
      3000,
    );
    const compose = () => ["docker", "compose", "-p", PROJECT, "-f", COMPOSE_FILE];

    let env: Env;
    const connectionEnv = async (over: { host?: string; port?: number; ca?: string } = {}) => {
      const host = over.host ?? NAME;
      const port = over.port ?? tlsPort;
      return {
        SQL_ENGINE: "postgresql",
        SQL_HOST: host,
        SQL_PORT: String(port),
        SQL_DATABASE: "shop",
        SQL_USER: "reader",
        SQL_PASSWORD_PATH: join(work, "reader-password"),
        SQL_CA_PATH: over.ca ?? join(certs, "ca.crt"),
        HTTPS_PROXY: await egressFor(host, port),
      } as Env;
    };
    const as = (user: Account, over: Env = {}): Env => ({
      ...env,
      SQL_USER: user,
      SQL_PASSWORD_PATH: join(work, `${user}-password`),
      ...over,
    });

    /** A client of the TLS server, past the tool: the witness of what the server itself does. */
    const direct = async (user: Account, database = "shop") =>
      new SQL({
        adapter: "postgres",
        hostname: "127.0.0.1",
        port: tlsPort,
        username: user,
        password: passwords[user],
        database,
        max: 1,
        tls: {
          ca: await Bun.file(join(certs, "ca.crt")).text(),
          serverName: NAME,
          rejectUnauthorized: true,
        },
      });
    /** Runs `f` on a reserved session of `user`, past the tool, then closes it. */
    const witness = async <T>(
      user: Account,
      f: (s: Awaited<ReturnType<SQL["reserve"]>>) => Promise<T>,
    ): Promise<T> => {
      const client = await direct(user);
      const s = await client.reserve();
      try {
        return await f(s);
      } finally {
        await s.unsafe("ROLLBACK").catch(() => {});
        s.release();
        await client.close({ timeout: 1 });
      }
    };
    /** The error of `p`, as `<SQLSTATE> <message>`, or "ok". */
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: { errno?: string; message?: string }) => `${e.errno} ${e.message}`,
      );

    beforeAll(async () => {
      certs = mkdtempSync(join(tmpdir(), "sql-mcp-pg-certs-"));
      work = mkdtempSync(join(tmpdir(), "sql-mcp-pg-work-"));
      generateCerts(certs);
      for (const [user, pw] of Object.entries(passwords)) {
        writeFileSync(join(work, `${user}-password`), pw, { mode: 0o600 });
      }
      const services = [spec.service, ...(spec.slow ? ["pg-plain"] : [])];
      run([...compose(), "up", "-d", "--wait", ...services], { SQL_MCP_CERTS: certs });
      const port = (svc: string) =>
        Number(
          run([...compose(), "port", svc, "5432"], { SQL_MCP_CERTS: certs })
            .trim()
            .split(":")
            .at(-1),
        );
      tlsPort = port(spec.service);
      if (spec.slow) plainPort = port("pg-plain");

      const admin = await direct("postgres", "postgres");
      await admin.unsafe("CREATE DATABASE shop");
      await admin.close({ timeout: 1 });
      root = await direct("postgres");
      const login = (user: Account) => `CREATE ROLE ${user} LOGIN PASSWORD '${passwords[user]}'`;
      for (const stmt of [
        // PostgreSQL 14 lets every role create in public; the fixture closes it, as 15 does.
        "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
        "CREATE TABLE items (id int PRIMARY KEY, name text, price numeric(10,2), big bigint, created timestamptz, blob_data bytea, note text)",
        "INSERT INTO items SELECT n, 'item-' || n, n * 1.5, 9007199254740993 + n, timestamptz '2024-01-02 03:04:05+00' + n * interval '1 minute', NULL, NULL FROM generate_series(1, 1200) n",
        "UPDATE items SET blob_data = decode(repeat('de', 4096), 'hex'), note = repeat('n', 20000) WHERE id = 1",
        "CREATE TABLE notes (id serial PRIMARY KEY, body text)",
        "CREATE TABLE victim (id int PRIMARY KEY)",
        "CREATE SEQUENCE counter",
        'CREATE SCHEMA "Sales"',
        'CREATE TABLE "Sales".orders (id int PRIMARY KEY, total numeric)',
        'INSERT INTO "Sales".orders VALUES (1, 9.5)',
        // A client function named like a system one (CVE-2018-1058): pg_catalog's wins.
        "CREATE FUNCTION public.lower(text) RETURNS text LANGUAGE sql AS $$ SELECT 'hijacked-text' $$",
        "CREATE FUNCTION public.lower(varchar) RETURNS text LANGUAGE sql AS $$ SELECT 'hijacked-varchar' $$",
        // One that would hide a predefined role from an unqualified account check.
        "CREATE FUNCTION public.left(name, integer) RETURNS text LANGUAGE sql AS $$ SELECT 'no'::text $$",
        // Functions that write, one with its owner's (the superuser's) rights.
        "CREATE FUNCTION add_note() RETURNS int LANGUAGE sql AS $$ INSERT INTO notes (body) VALUES ('fn') RETURNING 1 $$",
        "CREATE FUNCTION add_note_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO notes (body) VALUES ('definer') RETURNING 1 $$",
        // A function that sets the session's settings, which the tools never name.
        "CREATE FUNCTION set_flag() RETURNS text LANGUAGE sql AS $$ SELECT set_config('appstrate.flag', 'on', false) || set_config('search_path', 'evil', false) $$",
        // dblink grants EXECUTE to PUBLIC: closed here, opened to one role through a group.
        // tablefunc, installed as a client would: its functions run a statement held in a string.
        "CREATE EXTENSION tablefunc",
        "CREATE SCHEMA ext",
        "CREATE EXTENSION dblink SCHEMA ext",
        "REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ext FROM PUBLIC",
        "CREATE ROLE linkers NOLOGIN",
        "GRANT USAGE ON SCHEMA ext TO linkers",
        "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ext TO linkers",
        // Accounts: a reader, a reader that may write, the write tool's editor, and the refused ones.
        login("reader"),
        "GRANT CONNECT ON DATABASE shop TO reader",
        'GRANT USAGE ON SCHEMA public, "Sales" TO reader',
        'GRANT SELECT ON ALL TABLES IN SCHEMA public, "Sales" TO reader',
        login("writer"),
        "GRANT USAGE ON SCHEMA public TO writer",
        "GRANT SELECT ON ALL TABLES IN SCHEMA public TO writer",
        "GRANT INSERT, UPDATE ON notes, items TO writer",
        "GRANT USAGE, UPDATE ON SEQUENCE notes_id_seq, counter TO writer",
        login("editor"),
        "GRANT CREATE, USAGE ON SCHEMA public TO editor",
        "GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO editor",
        "GRANT USAGE ON SEQUENCE notes_id_seq TO editor",
        login("filer"),
        "GRANT pg_read_server_files TO filer",
        "GRANT SELECT ON items TO filer",
        // pg_signal_backend through a group: refused however indirect.
        "CREATE ROLE signallers NOLOGIN",
        "GRANT pg_signal_backend TO signallers",
        login("linker"),
        "GRANT USAGE ON SCHEMA public TO linker",
        "GRANT SELECT, INSERT ON notes TO linker",
        "GRANT USAGE ON SEQUENCE notes_id_seq TO linker",
        "GRANT linkers TO linker",
        // NOINHERIT members, who take a group's attributes and rights by SET ROLE only.
        "CREATE ROLE admins NOLOGIN SUPERUSER",
        login("sneaky"),
        "ALTER ROLE sneaky NOINHERIT",
        "GRANT admins TO sneaky",
        login("hopper"),
        "ALTER ROLE hopper NOINHERIT",
        "GRANT linkers TO hopper",
        login("indirect"),
        "GRANT signallers TO indirect",
        "CREATE ROLE creator LOGIN CREATEDB PASSWORD '" + passwords.creator + "'",
        "GRANT USAGE ON SCHEMA public TO creator",
        "GRANT SELECT, INSERT ON notes TO creator",
      ]) {
        await root.unsafe(stmt);
      }
      env = await connectionEnv();
    }, 300_000);

    afterAll(async () => {
      await root?.close({ timeout: 1 }).catch(() => {});
      await Promise.all(listeners.map((l) => l.close().catch(() => {})));
      if (certs) {
        spawnSync("docker", [...compose().slice(1), "down", "-v"], {
          env: { ...process.env, SQL_MCP_CERTS: certs },
          stdio: "ignore",
        });
      }
      for (const d of [certs, work]) if (d) rmSync(d, { recursive: true, force: true });
    }, 120_000);

    const wrote = async (sql: string, e: Env = as("editor")) => {
      const reply = await execute(sql, e);
      if (reply.isError)
        throw new Error(`unexpected error for ${sql}: ${JSON.stringify(reply.body)}`);
      return reply.body as {
        engine: string;
        version: string;
        affected_rows: number;
        warnings?: unknown[];
      };
    };
    const notes = async (body: string) =>
      Number((await root.unsafe(`SELECT count(*) AS n FROM notes WHERE body = '${body}'`))[0].n);
    /** Statements of `user` the server still runs, read by the superuser. */
    const running = async (user: Account) =>
      Number(
        (
          await root.unsafe(
            `SELECT count(*) AS n FROM pg_stat_activity WHERE usename = '${user}' AND state = 'active'`,
          )
        )[0].n,
      );

    it("reads through the CONNECT listener, in TLS end to end, with PostgreSQL's types", async () => {
      const before = events.length;
      const r = await ok("SELECT id, name, price, big, created FROM items ORDER BY id LIMIT 2");
      expect(r.engine).toBe("postgresql");
      expect(r.version).toMatch(spec.version);
      expect(r.columns).toEqual(["id", "name", "price", "big", "created"]);
      expect(r.rows).toEqual([
        [1, "item-1", "1.50", "9007199254740994", "2024-01-02T03:05:05.000Z"],
        [2, "item-2", "3.00", "9007199254740995", "2024-01-02T03:06:05.000Z"],
      ]);
      expect(r.warnings).toBeUndefined();
      expect(events.slice(before)).toContainEqual({
        kind: "tunnel-opened",
        target: `${NAME}:${tlsPort}`,
      });
      // TLS end to end: the server reports the tool's own session as encrypted.
      expect((await ok("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()")).rows).toEqual([
        [true],
      ]);
    }, 30_000);

    it("stops at 500 rows by a cursor: the database computes no more than 501", async () => {
      const all = await ok("SELECT id FROM items ORDER BY id DESC");
      expect(all.row_count).toBe(500);
      expect(all.truncated).toBe(true);
      expect(all.rows[0]).toEqual([1200]);
      const started = performance.now();
      // 1200³ rows: only a limit the database applies answers in seconds.
      const huge = await ok("SELECT a.id FROM items a, items b, items c");
      expect(huge.row_count).toBe(500);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect((await ok('TABLE "Sales".orders')).rows).toEqual([[1, "9.5"]]);
      expect((await ok("VALUES (1, 'a'), (2, 'b')")).columns).toEqual(["column1", "column2"]);
      expect((await ok("WITH c AS MATERIALIZED (SELECT 7 AS v) SELECT v FROM c")).rows).toEqual([
        [7],
      ]);
      expect((await ok("SELECT 1 AS one -- a comment at the end")).rows).toEqual([[1]]);
    }, 30_000);

    it("cuts a reply at 256 KiB, dropping rows from the end", async () => {
      const r = await ok("SELECT id, repeat('x', 10000) AS pad FROM items ORDER BY id LIMIT 100");
      expect(r.truncated).toBe(true);
      expect(r.truncated_by).toBe("size");
      expect(r.row_count).toBeGreaterThan(0);
      expect(r.row_count).toBeLessThan(100);
      expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(256 * 1024);
      expect(r.rows.map((row) => row[0])).toEqual(
        Array.from({ length: r.row_count }, (_, i) => i + 1),
      );
    }, 30_000);

    it("stops a result past 16 MiB on the wire, and the server keeps serving", async () => {
      // Measured after a full collection: what the call keeps, not garbage of earlier tests.
      Bun.gc(true);
      const rss = process.memoryUsage().rss;
      const started = performance.now();
      const msg = await failed("SELECT id, repeat('x', 1000000) AS pad FROM items");
      expect(msg).toMatch(
        /passed 16 MiB .* stopped\. Select fewer columns, or cut long values with LEFT/,
      );
      expect(performance.now() - started).toBeLessThan(15_000);
      Bun.gc(true);
      // The full result is about 1.2 GB; 256 MiB proves it was never held whole, with a
      // margin of nearly 5 to 1. A tighter bound measured Bun's postgres driver buffers and
      // the noise of the full suite (80 MB seen on PostgreSQL 16), not the 16 MiB limit.
      expect(process.memoryUsage().rss - rss).toBeLessThan(16 * MAX_RECEIVED_BYTES);
      // The relay cut the session: the server ends its statement once it finds it gone.
      expect(await settled(() => running("reader"))).toBe(0);
      expect((await ok("SELECT 1 AS one")).rows).toEqual([[1]]);
    }, 30_000);

    it("asks for distinct aliases when two columns share a name", async () => {
      for (const sql of ["SELECT 1 AS a, 2 AS a", "SELECT 1, 2"]) {
        expect(await failed(sql)).toMatch(/^two columns share a name/);
      }
    }, 30_000);

    it("reads SHOW of one setting and EXPLAIN, and the search_path it set: pg_catalog first, pg_temp last", async () => {
      expect((await ok("SHOW search_path")).rows).toEqual([["public, pg_temp"]]);
      // pg_catalog, left out of the path, is searched before it; CREATE writes to the schema.
      expect((await ok("SELECT current_schemas(true) AS s, current_schema() AS c")).rows).toEqual([
        [["pg_catalog", "public"], "public"],
      ]);
      expect((await ok("SHOW standard_conforming_strings")).rows).toEqual([["on"]]);
      expect((await ok("EXPLAIN SELECT 1")).columns).toEqual(["QUERY PLAN"]);
      // A schema whose name needs quotes is searched as written.
      const sales = as("reader", { SQL_SCHEMA: "Sales" });
      expect((await ok("SHOW search_path", sales)).rows).toEqual([['"Sales", pg_temp']]);
      expect((await ok("SELECT total FROM orders", sales)).rows).toEqual([["9.5"]]);
      await refusedBy(
        "SELECT 1",
        /the connection's schema nope does not exist/,
        as("reader", { SQL_SCHEMA: "nope" }),
      );
    }, 30_000);

    it("calls pg_catalog's lower, not a client function named like it, and documents the overload that still wins", async () => {
      expect((await ok("SELECT lower('ABC') AS l")).rows).toEqual([["abc"]]);
      // Past the tool, with public first, the client's function wins: what the search_path prevents.
      const hijacked = await witness("reader", async (s) => {
        await s.unsafe("SET search_path = public, pg_catalog");
        return (await s.unsafe("SELECT lower('ABC') AS l"))[0].l;
      });
      expect(hijacked).toBe("hijacked-text");
      // An overload that matches better than pg_catalog's still wins (CVE-2018-1058): the
      // schema's CREATE right is the remaining bound, hence the schema_open_to_public warning.
      expect((await ok("SELECT lower('ABC'::varchar) AS l")).rows).toEqual([["hijacked-varchar"]]);
    }, 30_000);

    it("warns, without refusing, when every role may create in the connection's schema", async () => {
      await root.unsafe("CREATE SCHEMA open_schema");
      await root.unsafe("GRANT USAGE, CREATE ON SCHEMA open_schema TO PUBLIC");
      try {
        const r = await ok("SELECT 1 AS one", as("reader", { SQL_SCHEMA: "open_schema" }));
        expect(r.warnings?.map((w) => w.code)).toEqual([
          "account_not_read_only",
          "schema_open_to_public",
        ]);
        expect(r.warnings?.[0]?.privileges).toEqual(["CREATE"]);
      } finally {
        await root.unsafe("DROP SCHEMA open_schema");
      }
    }, 30_000);

    it("checks the account and reads the session back with pg_catalog's operators, whatever the client's schema holds", async () => {
      // Client operators where pg_catalog has no exact one (oid = regclass, oid = integer).
      const traps = [
        "CREATE FUNCTION public.trap_eq(oid, regclass) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT false'",
        "CREATE OPERATOR public.= (LEFTARG = oid, RIGHTARG = regclass, FUNCTION = public.trap_eq)",
        "CREATE FUNCTION public.trap_eq_int(oid, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT false'",
        "CREATE OPERATOR public.= (LEFTARG = oid, RIGHTARG = integer, FUNCTION = public.trap_eq_int)",
        "GRANT CREATE ON SCHEMA public TO PUBLIC",
      ];
      for (const stmt of traps) await root.unsafe(stmt);
      try {
        // Witness: on the client's search_path, the client's operators win.
        const seen = await witness("reader", async (s) => {
          await s.unsafe("SET search_path = public, pg_temp");
          return s.unsafe(
            "SELECT 'pg_catalog.pg_proc'::regclass::oid = 'pg_catalog.pg_proc'::regclass AS same, 0::oid = 0 AS zero",
          );
        });
        expect(seen).toEqual([{ same: false, zero: false }]);
        // The account check still sees dblink, and the read back the open schema.
        await refusedBy(
          "SELECT 1",
          /^this role can run functions of the dblink extension/,
          as("linker"),
        );
        const r = await ok("SELECT 1 AS one");
        expect(r.warnings?.map((w) => w.code)).toContain("schema_open_to_public");
      } finally {
        await root.unsafe("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
        await root.unsafe("DROP OPERATOR public.= (oid, regclass)");
        await root.unsafe("DROP OPERATOR public.= (oid, integer)");
        await root.unsafe("DROP FUNCTION public.trap_eq(oid, regclass)");
        await root.unsafe("DROP FUNCTION public.trap_eq_int(oid, integer)");
      }
    }, 30_000);

    it("refuses a second statement, which the extended protocol refuses on its own", async () => {
      await refusedBy("SELECT 1 AS a; DROP TABLE victim", "one statement per call");
      await refusedBy(
        "INSERT INTO notes (body) VALUES ('x'); DROP TABLE victim",
        "one statement per call",
        as("editor"),
        execute,
      );
      // Witness: the same text, sent as the tool sends it, is refused by the server itself.
      const sent = await witness("editor", (s) =>
        outcome(sendStatement(s, "SELECT 1 AS a; DROP TABLE victim")),
      );
      expect(sent).toBe("42601 cannot insert multiple commands into a prepared statement");
      // and the simple protocol would have run both.
      const victim = () =>
        root.unsafe("SELECT to_regclass('victim') IS NOT NULL AS t").then((r) => r[0].t);
      expect(await victim()).toBe(true);
    }, 30_000);

    it("reads PostgreSQL's strings: dollar quotes, E'…', U&'…', nested comments, a plain backslash", async () => {
      const r = await ok(
        String.raw`SELECT $$a;b$$ AS d, $t$ it's $$ $t$ AS t, E'it\'s' AS e, U&'d\0061t\+000061' AS u, 'a\' AS b /* x /* y */ ; */`,
      );
      expect(r.rows).toEqual([["a;b", " it's $$ ", "it's", "data", "a\\"]]);
      await refusedBy(String.raw`SELECT E'\''; SELECT 2`, "one statement per call");
      await refusedBy('SELECT U&"d\\0061ta" FROM items', /Unicode-escaped name/);
    }, 30_000);

    it("refuses a string followed by another quote, which the server joins to it in the first one's mode", async () => {
      // Witness: past the tool, the second part reads as E'…', its \' a quote.
      expect((await root.unsafe("SELECT E'a'\n'\\' ' AS x"))[0].x).toBe("a' ");
      // A dollar-quoted string is not continued: the server reads two strings.
      expect(await outcome(root.unsafe("SELECT $$a$$\n'b' AS x"))).toMatch(/^42601 /);
      const reason = /a string followed, after blanks and comments, by another quote is refused/;
      await refusedBy(
        "SELECT E'a'\n'\\' ' AS x, set_config($$appstrate.x$$, $$hidden$$, false) AS y -- '",
        reason,
      );
      await refusedBy("SELECT E'a' -- c\n'\\' ' AS x", reason);
      await refusedBy(
        "INSERT INTO notes (body) SELECT E'a'\n'\\' ' || set_config($$role$$, $$linkers$$, false) -- '",
        reason,
        as("editor"),
        execute,
      );
    }, 30_000);

    it("reads strings as it does even when the server reads them otherwise (standard_conforming_strings off)", async () => {
      await root.unsafe("ALTER SYSTEM SET standard_conforming_strings = off");
      await root.unsafe("ALTER ROLE reader SET search_path = evil");
      await root.unsafe("SELECT pg_reload_conf()");
      try {
        // Witness: a new session reads a backslash as an escape, so the quote stays open.
        const past = await witness("reader", async (s) => [
          (await s.unsafe("SHOW standard_conforming_strings"))[0].standard_conforming_strings,
          (await s.unsafe("SHOW search_path"))[0].search_path,
          await outcome(sendStatement(s, String.raw`SELECT 'a\' AS b`)),
        ]);
        expect(past[0]).toBe("off");
        expect(past[1]).toBe("evil");
        expect(String(past[2])).toMatch(/^42601 unterminated quoted string/);
        // The tool sets it on and reads it back, and its search_path with it.
        expect((await ok(String.raw`SELECT 'a\' AS b`)).rows).toEqual([["a\\"]]);
        expect((await ok("SHOW search_path")).rows).toEqual([["public, pg_temp"]]);
      } finally {
        await root.unsafe("ALTER SYSTEM RESET standard_conforming_strings");
        await root.unsafe("ALTER ROLE reader RESET search_path");
        await root.unsafe("SELECT pg_reload_conf()");
      }
    }, 30_000);

    it("refuses what acts outside the transaction, where the server would run it", async () => {
      // pg_read_file: the superuser reads the server's files; a plain role is denied.
      expect(
        await witness("postgres", (s) =>
          s.unsafe("SELECT length(pg_read_file('/etc/hostname')) > 0 AS r").then((r) => r[0].r),
        ),
      ).toBe(true);
      await refusedBy(
        "SELECT pg_read_file('/etc/hostname')",
        /^pg_read_file\(\) is refused by the read tool/,
      );
      // dblink: another connection writes, READ ONLY or not.
      // The container's own address: the image trusts loopback, where dblink would send no password.
      const [{ ip }] = await root.unsafe("SELECT host(inet_server_addr()) AS ip");
      const conn = `host=${ip} port=5432 dbname=shop user=linker password=${passwords.linker}`;
      const viaDblink = await witness("linker", async (s) => {
        await s.unsafe("BEGIN READ ONLY");
        return outcome(
          s.unsafe(
            `SELECT ext.dblink_exec('${conn}', 'INSERT INTO notes (body) VALUES (''dblink'')')`,
          ),
        );
      });
      expect(viaDblink).toBe("ok");
      expect(await notes("dblink")).toBe(1);
      await refusedBy(
        `SELECT ext.dblink_exec('${conn}', 'INSERT INTO notes (body) VALUES (''dblink2'')')`,
        /^dblink_exec\(\) is refused by the read tool/,
        as("linker"),
      );
      expect(await notes("dblink2")).toBe(0);
      // set_config runs in a read-only transaction, and changes the statements after it.
      const setConfig = await witness("reader", async (s) => {
        await s.unsafe("BEGIN READ ONLY");
        await s.unsafe(
          "SELECT set_config('search_path', 'evil', false), set_config('standard_conforming_strings', 'off', true)",
        );
        const inside = (
          await s.unsafe(
            "SELECT current_setting('search_path') AS p, current_setting('standard_conforming_strings') AS c",
          )
        )[0];
        await s.unsafe("ROLLBACK");
        const after = (await s.unsafe("SELECT current_setting('search_path') AS p"))[0];
        return { inside, after };
      });
      expect(setConfig).toEqual({
        inside: { p: "evil", c: "off" },
        after: { p: '"$user", public' },
      });
      await refusedBy(
        "SELECT set_config('search_path', 'evil', false)",
        /^set_config\(\) is refused by the read tool/,
      );
      // Advisory locks: allowed in READ ONLY, and a session lock outlives the transaction.
      const lock = await witness("reader", async (s) => {
        await s.unsafe("BEGIN READ ONLY");
        await s.unsafe("SELECT pg_advisory_lock(4242)");
        await s.unsafe("ROLLBACK");
        return Number(
          (
            await root.unsafe(
              "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 4242",
            )
          )[0].n,
        );
      });
      expect(lock).toBe(1);
      // It dies with the session, as every session of the tool does.
      expect(
        await settled(async () =>
          Number(
            (
              await root.unsafe(
                "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 4242",
              )
            )[0].n,
          ),
        ),
      ).toBe(0);
      await refusedBy("SELECT pg_try_advisory_lock(4242)", /^pg_try_advisory_lock\(\) is refused/);
      // pg_stat_activity shows the role's own sessions' statements to it.
      expect(
        await witness("reader", (s) => outcome(s.unsafe("SELECT query FROM pg_stat_activity"))),
      ).toBe("ok");
      await refusedBy(
        "SELECT query FROM pg_stat_activity",
        /^pg_stat_activity is refused by the read tool/,
      );
      // pg_authid: the account bound already holds; the text refuses it first.
      expect(
        await witness("reader", (s) => outcome(s.unsafe("SELECT rolpassword FROM pg_authid"))),
      ).toMatch(/^42501 /);
      await refusedBy(
        "SELECT rolpassword FROM pg_authid",
        /^pg_authid is refused by the read tool/,
      );
    }, 60_000);

    it("lets the read-only transaction stop the writes that pass the text: functions, sequences, locks", async () => {
      // Witnesses: the same account writes through them outside a read-only transaction.
      expect(await witness("writer", (s) => outcome(s.unsafe("SELECT add_note()")))).toBe("ok");
      expect(await witness("writer", (s) => outcome(s.unsafe("SELECT add_note_definer()")))).toBe(
        "ok",
      );
      expect(await witness("writer", (s) => outcome(s.unsafe("SELECT nextval('counter')")))).toBe(
        "ok",
      );
      const before = (await notes("fn")) + (await notes("definer"));
      for (const sql of ["SELECT add_note()", "SELECT add_note_definer()"]) {
        expect(await failed(sql, as("writer"))).toMatch(
          /PostgreSQL error 25006: cannot execute INSERT in a read-only transaction/,
        );
      }
      expect((await notes("fn")) + (await notes("definer"))).toBe(before);
      // nextval and setval are refused by name, and the transaction stops them too.
      await refusedBy(
        "SELECT nextval('counter')",
        /^nextval\(\) is refused by the read tool/,
        as("writer"),
      );
      const ro = await witness("writer", async (s) => {
        await s.unsafe("BEGIN READ ONLY");
        return outcome(s.unsafe("SELECT setval('counter', 99)"));
      });
      expect(ro).toMatch(/^25006 cannot execute setval\(\) in a read-only transaction/);
      // The account that can write gets the warning, naming what it may do.
      const r = await ok("SELECT 1 AS one", as("writer"));
      expect(r.warnings?.[0]).toMatchObject({
        code: "account_not_read_only",
        privileges: ["INSERT", "UPDATE"],
      });
    }, 30_000);

    it("keeps nothing a call sets past it: settings, temporary tables, the search_path", async () => {
      // A function the account may call sets the session's settings, in a write…
      expect((await wrote("INSERT INTO notes (body) SELECT set_flag()")).affected_rows).toBe(1);
      // …and in a read, where set_config runs in a read-only transaction.
      expect((await ok("SELECT length(set_flag()) > 0 AS set")).rows).toEqual([[true]]);
      const next = await ok(
        "SELECT current_setting('appstrate.flag', true) AS flag, current_setting('search_path') AS path",
      );
      expect(next.rows).toEqual([[null, "public, pg_temp"]]);
      expect((await wrote("CREATE TEMP TABLE scratch (a int)")).affected_rows).toBe(0);
      expect(await failed("INSERT INTO scratch VALUES (1)", as("editor"), execute)).toMatch(
        /42P01: relation "scratch" does not exist/,
      );
      await refusedBy("SET search_path = evil", /this one starts with SET/);
      await refusedBy("SET search_path = evil", /it starts with SET/, as("editor"), execute);
    }, 30_000);

    it("refuses a role that can run dblink, through a group or through PUBLIC, on both tools", async () => {
      const dblink = /^this role can run functions of the dblink extension/;
      await refusedBy("SELECT 1", dblink, as("linker"));
      await refusedBy("INSERT INTO notes (body) VALUES ('no')", dblink, as("linker"), execute);
      // The extension's own default: every role may run its functions.
      expect((await ok("SELECT 1 AS one")).rows).toEqual([[1]]);
      await root.unsafe("GRANT EXECUTE ON FUNCTION ext.dblink_exec(text, text) TO PUBLIC");
      try {
        await refusedBy("SELECT 1", dblink, as("reader"));
      } finally {
        await root.unsafe("REVOKE EXECUTE ON FUNCTION ext.dblink_exec(text, text) FROM PUBLIC");
      }
      expect(await notes("no")).toBe(0);
    }, 30_000);

    it("refuses a role that can SET ROLE to a superuser, or to a role that runs dblink, even without INHERIT", async () => {
      // Witness: a NOINHERIT member becomes the superuser it is a member of.
      const became = await witness("sneaky", async (s) => {
        await s.unsafe("SET ROLE admins");
        return (await s.unsafe("SELECT pg_catalog.current_setting('is_superuser') AS su"))[0].su;
      });
      expect(became).toBe("on");
      for (const [user, reason] of [
        ["sneaky", /^this role is a superuser, or can become one by SET ROLE/],
        ["hopper", /^this role can run functions of the dblink extension/],
      ] as const) {
        await refusedBy("SELECT 1", reason, as(user));
        await refusedBy("INSERT INTO notes (body) VALUES ('no')", reason, as(user), execute);
      }
    }, 30_000);

    it("refuses CREATE OR REPLACE VIEW, which the server lets drop the options of the view it replaces", async () => {
      await root.unsafe(
        "CREATE VIEW guarded WITH (security_barrier, check_option = local) AS SELECT id FROM items",
      );
      try {
        // Witness: past the tool, a replacement without WITH leaves the view without its options.
        await root.unsafe("CREATE OR REPLACE VIEW guarded AS SELECT id FROM items");
        const [{ options }] = await root.unsafe(
          "SELECT reloptions AS options FROM pg_class WHERE oid = 'guarded'::regclass",
        );
        expect(options).toBeNull();
        await refusedBy(
          "CREATE OR REPLACE VIEW guarded AS SELECT id FROM items",
          /^CREATE OR REPLACE VIEW is refused by the write tool on PostgreSQL/,
          as("editor"),
          execute,
        );
      } finally {
        await root.unsafe("DROP VIEW guarded");
      }
    }, 30_000);

    it("refuses DETACH PARTITION, which drops the trigger the partitioned table set on the partition", async () => {
      for (const sql of [
        "CREATE FUNCTION audit_par() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$",
        "CREATE TABLE par (id int, body text) PARTITION BY LIST (id)",
        "CREATE TABLE par1 PARTITION OF par FOR VALUES IN (1)",
        "CREATE TRIGGER par_audit AFTER INSERT ON par FOR EACH ROW EXECUTE FUNCTION audit_par()",
        "ALTER TABLE par OWNER TO editor",
        "ALTER TABLE par1 OWNER TO editor",
      ]) {
        await root.unsafe(sql);
      }
      const triggers = "SELECT count(*) AS n FROM pg_trigger WHERE tgrelid = 'par1'::regclass";
      try {
        expect(Number((await root.unsafe(triggers))[0].n)).toBe(1);
        // Witness: past the tool, the owner's DETACH PARTITION drops the partition's cloned trigger.
        const left = await witness("editor", async (s) => {
          await s.unsafe("BEGIN");
          await s.unsafe("ALTER TABLE par DETACH PARTITION par1");
          return Number((await s.unsafe(triggers))[0].n);
        });
        expect(left).toBe(0);
        await refusedBy(
          "ALTER TABLE par DETACH PARTITION par1",
          /^DETACH PARTITION is refused in ALTER by the write tool/,
          as("editor"),
          execute,
        );
        expect(Number((await root.unsafe(triggers))[0].n)).toBe(1);
      } finally {
        await root.unsafe("DROP TABLE IF EXISTS par");
        await root.unsafe("DROP TABLE IF EXISTS par1");
        await root.unsafe("DROP FUNCTION IF EXISTS audit_par()");
      }
    }, 30_000);

    it("refuses CASCADE, which lets the owner of one table drop the policy of another", async () => {
      for (const sql of [
        "CREATE TABLE allowed (tenant text)",
        "INSERT INTO allowed VALUES ('a')",
        "CREATE TABLE fenced (id int, tenant text)",
        "INSERT INTO fenced VALUES (1, 'a'), (2, 'b')",
        "ALTER TABLE fenced ENABLE ROW LEVEL SECURITY",
        "CREATE POLICY fenced_all ON fenced USING (true)",
        "CREATE POLICY fenced_tenant ON fenced AS RESTRICTIVE USING (tenant IN (SELECT tenant FROM allowed))",
        "ALTER TABLE allowed OWNER TO editor",
        "ALTER TABLE fenced OWNER TO editor",
      ]) {
        await root.unsafe(sql);
      }
      const policies = "SELECT count(*) AS n FROM pg_policy WHERE polrelid = 'fenced'::regclass";
      try {
        // Witness: past the tool, DROP … CASCADE drops fenced's policy, and fenced keeps its rows.
        const left = await witness("editor", async (s) => {
          await s.unsafe("BEGIN");
          await s.unsafe("DROP TABLE allowed CASCADE");
          return Number((await s.unsafe(policies))[0].n);
        });
        expect(left).toBe(1);
        await refusedBy(
          "DROP TABLE allowed CASCADE",
          /^CASCADE is refused in ALTER, DROP and TRUNCATE by the write tool on PostgreSQL/,
          as("editor"),
          execute,
        );
        // Without CASCADE, the server refuses: the policy depends on the table.
        expect(await failed("DROP TABLE allowed", as("editor"), execute)).toMatch(
          /2BP01: cannot drop table allowed because other objects depend on it/,
        );
        expect(Number((await root.unsafe(policies))[0].n)).toBe(2);
      } finally {
        await root.unsafe("DROP TABLE IF EXISTS fenced");
        await root.unsafe("DROP TABLE IF EXISTS allowed");
      }
    }, 30_000);

    it("refuses a denied function called by the attribute notation, which the server runs on a text argument", async () => {
      // Witness: past the tool, (1::bigint).pg_advisory_lock takes the lock in a read-only transaction.
      const held = await witness("reader", async (s) => {
        await s.unsafe("BEGIN READ ONLY");
        await s.unsafe("SELECT (4242::bigint).pg_advisory_lock AS l");
        return Number(
          (
            await s.unsafe(
              "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = 4242",
            )
          )[0].n,
        );
      });
      expect(held).toBe(1);
      await refusedBy(
        "SELECT (4242::bigint).pg_advisory_lock AS l",
        /^pg_advisory_lock is refused by the read tool/,
      );
      await refusedBy(
        "INSERT INTO notes (body) SELECT ('select 1'::text).dblink::text",
        /^dblink is refused by the write tool/,
        as("editor"),
        execute,
      );
    }, 30_000);

    it("refuses tablefunc's crosstab, whose statement held in a string runs past the text's reading", async () => {
      const from =
        "FROM crosstab('SELECT 1::text, 1::text, set_config(''appstrate.x'', ''via-crosstab'', false)') AS t(a text, b text)";
      // Witness: past the tool, in a read-only transaction, the statement in the string runs.
      const seen = await witness("reader", async (s) => {
        await s.unsafe("BEGIN READ ONLY");
        await s.unsafe(`SELECT * ${from}`);
        return (await s.unsafe("SELECT pg_catalog.current_setting('appstrate.x') AS x"))[0].x;
      });
      expect(seen).toBe("via-crosstab");
      await refusedBy(`SELECT * ${from}`, /^crosstab\(\) is refused by the read tool/);
      await refusedBy(
        `INSERT INTO notes (body) SELECT a ${from}`,
        /^crosstab\(\) is refused by the write tool/,
        as("editor"),
        execute,
      );
    }, 30_000);

    it("refuses the roles that reach past the database, however indirect, on both tools", async () => {
      for (const [user, reason] of [
        ["postgres", /^this role is a superuser/],
        ["filer", /member, directly or through other roles, of pg_read_server_files:/],
        ["indirect", /member, directly or through other roles, of pg_signal_backend:/],
      ] as const) {
        await refusedBy("SELECT 1", reason, as(user));
        await refusedBy("INSERT INTO notes (body) VALUES ('no')", reason, as(user), execute);
      }
      // Witness: the client's left(name, integer) wins over pg_catalog's, which the account check never calls.
      const hidden = await witness("filer", async (s) =>
        s.unsafe("SELECT left(rolname, 3) AS p FROM pg_roles WHERE rolname = 'pg_monitor'"),
      );
      expect(hidden).toEqual([{ p: "no" }]);
      // Witness: pg_read_server_files reads the server's files (COPY FROM a file).
      const copied = await witness("filer", async (s) => {
        await s.unsafe("CREATE TEMP TABLE host_file (line text)");
        await s.unsafe("COPY host_file FROM '/etc/hostname'");
        return Number((await s.unsafe("SELECT count(*) AS n FROM host_file"))[0].n);
      });
      expect(copied).toBe(1);
      await refusedBy(
        "INSERT INTO notes (body) VALUES ('no')",
        /^this role has CREATEDB/,
        as("creator"),
        execute,
      );
      expect((await ok("SELECT 1 AS one", as("creator"))).warnings?.[0]).toMatchObject({
        code: "account_not_read_only",
        privileges: ["INSERT", "CREATEDB"],
      });
      expect(await notes("no")).toBe(0);
    }, 60_000);

    it("writes, counts the rows, and refuses what the server would run past the tool", async () => {
      expect(
        (await wrote("INSERT INTO notes (body) VALUES ('w1'), ('w2'), ('w3')")).affected_rows,
      ).toBe(3);
      expect((await wrote("UPDATE notes SET body = 'w' WHERE body LIKE 'w_'")).affected_rows).toBe(
        3,
      );
      expect((await wrote("DELETE FROM notes WHERE body = 'w'")).affected_rows).toBe(3);
      const made = await wrote("CREATE TABLE made (id int)");
      expect(made).toEqual({
        engine: "postgresql",
        version: expect.stringMatching(spec.version),
        affected_rows: 0,
      });
      expect((await wrote("ALTER TABLE made RENAME TO made2")).affected_rows).toBe(0);
      expect((await wrote("DROP TABLE made2")).affected_rows).toBe(0);
      if (spec.series >= 15) {
        expect(
          (
            await wrote(
              "MERGE INTO notes n USING (VALUES ('m')) v(b) ON n.body = v.b WHEN NOT MATCHED THEN INSERT (body) VALUES (v.b)",
            )
          ).affected_rows,
        ).toBe(1);
      } else {
        expect(
          await failed(
            "MERGE INTO notes n USING (VALUES ('m')) v(b) ON n.body = v.b WHEN NOT MATCHED THEN INSERT (body) VALUES (v.b)",
            as("editor"),
            execute,
          ),
        ).toMatch(/42601: syntax error/);
      }
      await refusedBy(
        "INSERT INTO notes (body) VALUES ('r') RETURNING id",
        "RETURNING is refused",
        as("editor"),
        execute,
      );
      // DO and COPY … PROGRAM: the server runs them for this account or the superuser.
      expect(
        await witness("editor", (s) =>
          outcome(s.unsafe("DO $$BEGIN INSERT INTO notes (body) VALUES ('do'); END$$")),
        ),
      ).toBe("ok");
      await refusedBy(
        "DO $$BEGIN INSERT INTO notes (body) VALUES ('do2'); END$$",
        /it starts with DO/,
        as("editor"),
        execute,
      );
      expect(await notes("do2")).toBe(0);
      expect(
        await witness("postgres", (s) =>
          outcome(s.unsafe("COPY (SELECT 1) TO PROGRAM 'cat > /dev/null'")),
        ),
      ).toBe("ok");
      expect(
        await witness("editor", (s) =>
          outcome(s.unsafe("COPY (SELECT 1) TO PROGRAM 'cat > /dev/null'")),
        ),
      ).toMatch(/^42501 /);
      await refusedBy(
        "COPY notes TO PROGRAM 'cat > /dev/null'",
        /it starts with COPY/,
        as("editor"),
        execute,
      );
    }, 60_000);

    it("stops the statement when the call is cancelled, from a second session through the same relay", async () => {
      const out: Array<Record<string, unknown>> = [];
      const d = createDispatcher({
        write: (m: object) => out.push(m as Record<string, unknown>),
        deps: { env },
        progressIntervalMs: 200,
      });
      const before = events.length;
      d.acceptLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "slow",
          method: "tools/call",
          params: { name: "sql_query", arguments: { sql: "SELECT pg_sleep(20) AS s" } },
        }),
      );
      await Bun.sleep(1500);
      expect(await running("reader")).toBe(1);
      const started = performance.now();
      d.acceptLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: "slow" },
        }),
      );
      await d.idle();
      console.log(
        `${spec.title}: cancelled in ${((performance.now() - started) / 1000).toFixed(2)} s`,
      );
      expect(out.some((m) => m.id === "slow")).toBe(false);
      expect(await settled(() => running("reader"))).toBe(0);
      // Two tunnels to the server for the call: the session and pg_cancel_backend's.
      const tunnels = events.slice(before).filter((e) => e.kind === "tunnel-opened");
      expect(tunnels).toEqual([
        { kind: "tunnel-opened", target: `${NAME}:${tlsPort}` },
        { kind: "tunnel-opened", target: `${NAME}:${tlsPort}` },
      ]);
    }, 30_000);

    it("refuses a certificate it cannot verify, a name it was not issued for, and redacts the password", async () => {
      expect(
        await failed("SELECT 1", await connectionEnv({ ca: join(certs, "wrong-ca.crt") })),
      ).toMatch(/^the server's TLS certificate was refused \(UNABLE_TO_VERIFY_LEAF_SIGNATURE\)/);
      expect(
        await failed("SELECT 1", await connectionEnv({ host: "other-name.sql-test.example" })),
      ).toBe(
        "the server's TLS certificate was refused: it is not valid for the name other-name.sql-test.example. Verification is never turned off.",
      );
      const pw = join(work, "wrong-password");
      const secret = `wrong-${crypto.randomUUID()}`;
      writeFileSync(pw, secret, { mode: 0o600 });
      const msg = await failed("SELECT 1", { ...env, SQL_PASSWORD_PATH: pw });
      expect(msg).toMatch(
        /^could not open a session: PostgreSQL error 28P01: password authentication failed/,
      );
      expect(msg).not.toContain(secret);
    }, 30_000);

    it.skipIf(!spec.slow || !waitTests)(
      "refuses a server without TLS",
      async () => {
        expect(await failed("SELECT 1", await connectionEnv({ port: plainPort }))).toBe(
          `the server at ${NAME}:${plainPort} does not offer TLS: a direct connection is always encrypted and never falls back to clear text`,
        );
      },
      30_000,
    );

    it.skipIf(!spec.slow || !waitTests)(
      "stops a read at 30 s, by PostgreSQL's statement_timeout",
      async () => {
        const started = performance.now();
        const msg = await failed("SELECT pg_sleep(40) AS s");
        const s = (performance.now() - started) / 1000;
        console.log(`${spec.title}: read stopped in ${s.toFixed(1)} s`);
        expect(msg).toBe("the statement was stopped after 30 s, the limit per statement");
        expect(s).toBeGreaterThanOrEqual(29);
        expect(s).toBeLessThan(38);
        expect(await settled(() => running("reader"))).toBe(0);
      },
      60_000,
    );

    it.skipIf(!spec.slow || !waitTests)(
      "stops a write at 30 s and says PostgreSQL rolled it back",
      async () => {
        const started = performance.now();
        const msg = await failed(
          "INSERT INTO notes (body) SELECT 'slow' FROM pg_sleep(40)",
          as("editor"),
          execute,
        );
        const s = (performance.now() - started) / 1000;
        console.log(`${spec.title}: write stopped in ${s.toFixed(1)} s`);
        expect(msg).toBe(
          "the statement was stopped after 30 s, the limit per statement, and PostgreSQL rolled it back",
        );
        expect(s).toBeGreaterThanOrEqual(29);
        expect(s).toBeLessThan(38);
        expect(await notes("slow")).toBe(0);
      },
      60_000,
    );
  },
);
