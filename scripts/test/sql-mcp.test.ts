// SPDX-License-Identifier: Apache-2.0

/**
 * The `@appstrate/sql` server without a database: what it refuses before it
 * connects, the account rules, the reply, the protocol and the vendored
 * client. `sql-mcp-postgresql.test.ts` runs it against real servers.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import rootPackage from "../../package.json" with { type: "json" };
import { bundlePg, vendoredPgPath } from "../vendor-pg.ts";

const PACKAGE = join(vendoredPgPath(), "../../..");
const { accountRefusal, readKind, runRead } = await import(join(PACKAGE, "server/postgresql.ts"));
const { buildReply, callTool, createServer, loadConfig, toCell, TOOL } = await import(
  join(PACKAGE, "server/index.ts")
);
const manifest = await Bun.file(join(PACKAGE, "manifest.json")).json();

describe("the statement", () => {
  it.each([
    "SELECT 1",
    "  \n\tselect 1",
    "-- a comment\nSELECT 1",
    "/* nested /* twice */ */ SELECT 1",
    "(SELECT 1) UNION (SELECT 2)",
    "WITH c AS (SELECT 1) SELECT * FROM c",
    "TABLE items",
    "VALUES (1), (2)",
    // Names and strings an ordinary schema holds.
    "SELECT http_method, dblink, lo_id, txid_ref, \"update\" FROM logs WHERE path LIKE 'C:\\%'",
    "SELECT * FROM t WHERE body = 'DROP TABLE x; COMMIT'",
  ])("reads %s through a cursor", (sql) => {
    expect(readKind(sql)).toBe("cursor");
  });

  it.each(["SHOW search_path", "explain analyze select updated_at from t"])(
    "runs %s as it is",
    (sql) => {
      expect(readKind(sql)).toBe("direct");
    },
  );

  it.each([
    "",
    "-- nothing else",
    "/* never closed SELECT 1",
    "/* /* */ SELECT */ DO $$BEGIN END$$",
    "INSERT INTO t VALUES (1)",
    "COMMIT",
    "DO $$BEGIN END$$",
    "COPY t TO PROGRAM 'id'",
    "SET transaction_read_only = off",
    "PREPARE p AS SELECT 1",
    "LOCK TABLE t",
    "DECLARE c CURSOR FOR SELECT 1",
    "SELECTé 1",
    "\u00a0SELECT 1",
  ])("refuses %j, which is not a read", (sql) => {
    expect(() => readKind(sql)).toThrow("this tool only reads");
  });

  it.each([
    "SELECT pg_terminate_backend(12)",
    'SELECT "pg_cancel_backend"(12)',
    "SELECT (12).pg_cancel_backend",
    "SELECT pg_catalog.PG_ADVISORY_LOCK(1)",
    "SELECT pg_try_advisory_xact_lock(1)",
    "SELECT query_to_xml('SELECT ' || 'x', true, true, '')",
    "SELECT * FROM ts_stat('SELECT 1')",
    "SELECT * FROM xpath_table('id', 'doc', 't', '/a', 'true')",
    "SELECT pg_logical_emit_message(false, 'a', 'b')",
    "SELECT autoprewarm_start_worker()",
    "SELECT brin_desummarize_range('i', 0), brin_summarize_new_values('i')",
    "SELECT gin_clean_pending_list('i')",
    "SELECT setseed(0.5)",
    "SELECT isn_weak(true)",
    "SELECT set_config('work_mem', '8GB', true)",
    "SELECT * FROM crosstab('SELECT 1')",
    "SELECT * FROM run_command_on_workers('SELECT 1')",
    "SELECT ST_FindExtent('a', 'b', 'c'), st_find_extent('a', 'b')",
    "SELECT * FROM pgr_dijkstra('SELECT 1', 1, 2)",
    // What a Turkish database in a single-byte encoding reads as pg_terminate_backend.
    "SELECT pg_termİnate_backend(12)",
  ])("refuses %s, which reaches past the statement", (sql) => {
    expect(() => readKind(sql)).toThrow("is refused, wherever it appears");
  });

  it.each([
    "EXPLAIN ANALYZE CREATE TABLE t AS SELECT 1",
    "EXPLAIN (ANALYZE) SELECT 1 INTO t",
    "explain analyze/**/update pg_settings set setting = '0'",
  ])("refuses %s, which would run a write", (sql) => {
    expect(() => readKind(sql)).toThrow("this tool explains reads only");
  });

  it("refuses a name spelled with Unicode escapes, which would hide one of those", () => {
    expect(() => readKind('SELECT U&"\\0070g_cancel_backend"(12)')).toThrow("Unicode escapes");
  });
});

describe("the account", () => {
  const reader = {
    version: "17.1",
    version_num: 170001,
    genuine: true,
    read_only: true,
    superuser: false,
    replication: false,
    predefined: null,
    granted: null,
    extensions: null,
    writes: null,
  };
  it("accepts one that reads, and one that may write", () => {
    expect(accountRefusal(reader)).toBeNull();
    expect(accountRefusal({ ...reader, writes: "INSERT" })).toBeNull();
  });
  it.each([
    [{ version_num: 130009 }, "not PostgreSQL 14 or later"],
    [{ genuine: false }, "not PostgreSQL 14 or later"],
    [{ read_only: false }, "did not open a read-only transaction"],
    [{ superuser: true }, "superuser"],
    [{ superuser: null }, "superuser"],
    [{ replication: true }, "replication account"],
    [{ predefined: "pg_read_server_files" }, "member of pg_read_server_files"],
    [{ granted: "pg_read_file(text)" }, "can run pg_read_file(text)"],
    [{ extensions: "dblink" }, "functions of dblink"],
  ])("refuses %j", (over, reason) => {
    expect(accountRefusal({ ...reader, ...over })).toContain(reason);
  });
});

describe("the reply", () => {
  const result = { version: "17.1", columns: ["a"], rows: [["x"]], writePrivileges: "" };

  it("keeps JSON's own values, and writes the others as text", () => {
    expect([1.5, true, null, NaN, Infinity, "a"].map(toCell)).toEqual([
      1.5,
      true,
      null,
      "NaN",
      "Infinity",
      "a",
    ]);
    expect(toCell(Buffer.alloc(5000, 1)).bytes).toBe(5000);
    expect(Buffer.from(toCell(Buffer.alloc(5000, 1)).base64, "base64").length).toBe(1024);
    expect(toCell("x".repeat(20_000))).toEndWith("… [cut: 20000 characters in all]");
  });

  it("stops at 500 rows, then at 256 KiB, and says so", () => {
    expect(JSON.parse(buildReply(result))).toMatchObject({ row_count: 1, truncated: false });
    const many = JSON.parse(buildReply({ ...result, rows: Array(501).fill(["x"]) }));
    expect(many).toMatchObject({ row_count: 500, truncated: true });
    const wide = buildReply({ ...result, rows: Array(100).fill(["é".repeat(5000)]) });
    expect(JSON.parse(wide)).toMatchObject({ row_count: 26, truncated: true });
    expect(Buffer.byteLength(wide)).toBeLessThan(257 * 1024);
    const one = JSON.parse(buildReply({ ...result, rows: [Array(20).fill("x".repeat(16_000))] }));
    expect(one).toMatchObject({ row_count: 0, truncated: true });
    expect(one.warnings[0]).toContain("the first row alone passes 256 KiB");
  });

  it("counts all the server names, and cuts an error like any value", async () => {
    const columns = Array(1600).fill("\u0001".repeat(63));
    expect(() => buildReply({ ...result, columns })).toThrow("column names alone pass 256 KiB");
    const version = "1".repeat(300_000);
    expect(() => buildReply({ ...result, version })).toThrow("pass 256 KiB");
    const { content } = await callTool("SELECT 1", {
      SQL_HOST: "a",
      SQL_PORT: "1",
      SQL_DATABASE: "a",
      SQL_USER: "a",
      SQL_PASSWORD_PATH: `/${"x".repeat(100_000)}`,
      HTTPS_PROXY: "http://127.0.0.1:1",
    });
    expect(content[0].text.length).toBeLessThan(17_000);
  });

  it("warns that the account can write", () => {
    const { warnings } = JSON.parse(buildReply({ ...result, writePrivileges: "INSERT" }));
    expect(warnings).toEqual([expect.stringContaining("can also write (INSERT)")]);
  });
});

describe("the connection", () => {
  const password = join(mkdtempSync(join(tmpdir(), "sql-mcp-")), "password");
  writeFileSync(password, " s p a c e s ");
  const env = {
    SQL_HOST: "db.example.com",
    SQL_PORT: "5432",
    SQL_DATABASE: "shop",
    SQL_USER: "reader",
    SQL_PASSWORD_PATH: password,
    SQL_CA_PATH: "/nonexistent/ca.pem",
    HTTPS_PROXY: "http://127.0.0.1:1",
  };

  it("reads what the manifest delivers, the password as it is", () => {
    const config = loadConfig(env);
    expect(config).toEqual({
      host: "db.example.com",
      port: 5432,
      database: "shop",
      user: "reader",
      password: " s p a c e s ",
      proxyUrl: "http://127.0.0.1:1",
    });
    const delivered = Object.keys(manifest.auths.direct.delivery.env);
    expect(Object.keys(env)).toEqual(expect.arrayContaining(delivered));
  });

  it("never dials without the sidecar's listener, nor a host that would break the CONNECT line", async () => {
    const refusal = async (over: Record<string, string>) =>
      JSON.parse((await callTool("SELECT 1", { ...env, ...over })).content[0].text);
    expect(await refusal({ HTTPS_PROXY: "" })).toMatchObject({
      refused: true,
      reason: expect.stringContaining("HTTPS_PROXY is not set"),
    });
    expect(await refusal({ SQL_HOST: "a\r\nb" })).toMatchObject({ refused: true });
    expect(await refusal({ SQL_PORT: "0" })).toMatchObject({ refused: true });
  });

  it("reports a listener it cannot reach, without the password", async () => {
    const reply = await callTool("SELECT 1", env);
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("could not open a session on db.example.com:5432");
    expect(reply.content[0].text).not.toContain("s p a c e s");
  });

  it("does not connect for a call cancelled before it starts", async () => {
    const run = runRead(loadConfig(env), "SELECT 1", AbortSignal.abort());
    expect((await run.catch((e: Error) => e)).constructor.name).toBe("Cancelled");
  });
});

describe("the protocol", () => {
  const ask = async (message: unknown) => {
    const out: Record<string, unknown>[] = [];
    await createServer((m: Record<string, unknown>) => out.push(m), {}).handle(
      typeof message === "string" ? message : JSON.stringify({ jsonrpc: "2.0", ...message! }),
    );
    return out;
  };

  it("answers the handshake, the ping and the tool list with no configuration", async () => {
    const [hello] = await ask({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(hello).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-06-18", serverInfo: { version: manifest.version } },
    });
    const [unknown] = await ask({ id: 1, method: "initialize", params: { protocolVersion: "x" } });
    expect(unknown).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
    expect(await ask({ id: 2, method: "ping" })).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }]);
    expect(await ask({ id: 3, method: "tools/list" })).toMatchObject([
      { result: { tools: [{ name: "sql_query" }] } },
    ]);
  });

  it("answers what it cannot run with a protocol error, and a notification with nothing", async () => {
    expect(await ask("{")).toMatchObject([{ id: null, error: { code: -32700 } }]);
    expect(await ask({ id: 1, method: "nope" })).toMatchObject([{ error: { code: -32601 } }]);
    expect(await ask({ id: 1, method: "tools/call", params: { name: "x" } })).toMatchObject([
      { error: { code: -32602 } },
    ]);
    expect(await ask({ method: "notifications/initialized" })).toEqual([]);
    expect(await ask("null")).toEqual([]);
    expect(await ask({ id: 1, method: { toString: 1 } })).toEqual([]);
    expect(
      await ask({ id: 1, method: "tools/call", params: { name: { toString: 1 } } }),
    ).toMatchObject([{ error: { code: -32602 } }]);
  });

  it("answers a refused statement as a result the agent reads", async () => {
    const [reply] = await ask({
      id: 1,
      method: "tools/call",
      params: { name: "sql_query", arguments: {} },
    });
    expect(reply).toMatchObject({ id: 1, result: { isError: true } });
  });

  it("describes the tool as the manifest does", () => {
    const { name, description } = TOOL;
    expect(manifest.source.server.tools).toEqual([{ name, description }]);
  });
});

describe("the vendored client", () => {
  it("is the release package.json pins, bundled as scripts/vendor-pg.ts does", async () => {
    const vendored = await Bun.file(vendoredPgPath()).text();
    expect(vendored).toContain(`\npg ${rootPackage.devDependencies.pg}\n`);
    // Another Bun release may write the same code differently.
    const bundledBy = /with Bun (\S+)\. /.exec(vendored)?.[1];
    if (bundledBy === Bun.version) expect(await bundlePg()).toBe(vendored);
  });
});
