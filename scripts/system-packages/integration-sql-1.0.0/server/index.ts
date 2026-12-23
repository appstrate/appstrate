// SPDX-License-Identifier: Apache-2.0

/**
 * `@appstrate/sql`: an MCP server over stdio that lets an agent read a
 * PostgreSQL database. This file is the configuration, the reply and the
 * protocol loop; the session and what keeps it a read are in `postgresql.ts`.
 *
 * `vendor/pg.js` is node-postgres, bundled by `scripts/vendor-pg.ts`: a system
 * package ships no `node_modules`.
 */

import { existsSync, readFileSync } from "node:fs";
import {
  Cancelled,
  MAX_ROWS,
  Refusal,
  runRead,
  type PgConfig,
  type PgResult,
} from "./postgresql.ts";
import { proxyUrlFromEnv } from "./proxy-connect.ts";

const MAX_REPLY_BYTES = 256 * 1024;
const TEXT_MAX_CHARS = 16 * 1024;
const BINARY_MAX_BYTES = 1024;

// ───────────────────────────── configuration ──────────────────────────

/** What the manifest's `host` pattern admits; it is also written into the CONNECT request line. */
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

export function loadConfig(env: NodeJS.ProcessEnv): PgConfig {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Refusal(`this connection is incomplete: ${name} is missing`);
    return value;
  };
  const host = required("SQL_HOST");
  if (!HOST_RE.test(host)) throw new Refusal("SQL_HOST is not a host name or an IPv4 address");
  const port = Number(required("SQL_PORT"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Refusal("SQL_PORT is not a TCP port");
  }
  const caPath = env.SQL_CA_PATH;
  const ca = caPath && existsSync(caPath) ? readFileSync(caPath, "utf8").trim() : "";
  const proxyUrl = proxyUrlFromEnv(env);
  if (!proxyUrl) {
    throw new Refusal(
      "HTTPS_PROXY is not set, and this server never dials a database past the sidecar",
    );
  }
  return {
    host,
    port,
    database: required("SQL_DATABASE"),
    user: required("SQL_USER"),
    password: readFileSync(required("SQL_PASSWORD_PATH"), "utf8"),
    ...(ca ? { ca } : {}),
    proxyUrl,
  };
}

// ─────────────────────────────── the reply ────────────────────────────

type Cell = string | number | boolean | null | { base64: string; bytes: number } | Cell[];

export function toCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  // JSON has no NaN and no Infinity: it would write null.
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) return value.map(toCell);
  if (value instanceof Uint8Array) {
    const head = Buffer.from(value.subarray(0, BINARY_MAX_BYTES));
    return { base64: head.toString("base64"), bytes: value.length };
  }
  const text = String(value);
  return text.length <= TEXT_MAX_CHARS
    ? text
    : `${text.slice(0, TEXT_MAX_CHARS)}… [cut: ${text.length} characters in all]`;
}

/** The tool's answer: at most MAX_ROWS rows, then as many as fit in MAX_REPLY_BYTES. */
export function buildReply(result: PgResult): string {
  const rows = result.rows.slice(0, MAX_ROWS).map((row) => row.map(toCell));
  let truncated = result.rows.length > MAX_ROWS;
  const warnings: string[] = [];
  if (result.writePrivileges.length > 0) {
    warnings.push(
      `this database account can also write (${result.writePrivileges.join(", ")}). The tool only reads, but an account with SELECT alone is what guarantees that no data gets written: tell the user to ask the database administrator for one`,
    );
  }
  let size = Buffer.byteLength(JSON.stringify(result.columns));
  if (size > MAX_REPLY_BYTES) {
    throw new Refusal(`the column names alone pass ${MAX_REPLY_BYTES / 1024} KiB: select fewer`);
  }
  const fit = rows.findIndex(
    (row) => (size += Buffer.byteLength(JSON.stringify(row)) + 1) > MAX_REPLY_BYTES,
  );
  if (fit !== -1) {
    rows.length = fit;
    truncated = true;
    if (fit === 0) {
      warnings.push(
        `the first row alone passes ${MAX_REPLY_BYTES / 1024} KiB: select fewer columns, or shorten them with left(column, n)`,
      );
    }
  }
  return JSON.stringify({
    engine: "postgresql",
    version: result.version,
    columns: result.columns,
    rows,
    row_count: rows.length,
    truncated,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

// ─────────────────────────────── the server ───────────────────────────

const SERVER_VERSION = "1.0.0";
/** Newest first; [0] is answered to a client asking for anything else. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"];

/** The `description` is the manifest's too; `scripts/test/sql-mcp.test.ts` compares them. */
export const TOOL = {
  name: "sql_query",
  description:
    "Run ONE read statement on the connection's PostgreSQL database: SELECT, WITH, TABLE, VALUES, EXPLAIN of a read, or SHOW. Returns JSON: `engine`, `version`, `columns`, `rows` (arrays in column order), `row_count`, `truncated`. To discover the schema, read information_schema.tables and information_schema.columns. Limits: 500 rows, 256 KiB per reply, 30 s, 4 calls at once. When `truncated` is true you saw only part of the result: filter, aggregate or page instead of concluding from it. Dates (in UTC), bigint, numeric and JSON values come back as PostgreSQL's own text, binary values as base64 cut at 1 KiB. Every call is a new session, in a read-only transaction that is always rolled back. A refusal says why: correct the statement, do not work around it.",
  inputSchema: {
    type: "object",
    properties: { sql: { type: "string", description: "One read statement, for PostgreSQL." } },
    required: ["sql"],
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

interface Message {
  id?: string | number | null;
  method?: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: { sql?: unknown };
    requestId?: string | number;
  };
}

/** Runs the tool; what goes wrong is a result the agent can act on, not a protocol error. */
export async function callTool(sql: unknown, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  try {
    if (typeof sql !== "string") throw new Refusal("`sql` must be a string");
    const text = buildReply(await runRead(loadConfig(env), sql, signal));
    return { content: [{ type: "text", text }] };
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    // Cut like any value: the server quotes what it could not read.
    const message = toCell(err instanceof Error ? err.message : err);
    const body = err instanceof Refusal ? { refused: true, reason: message } : { error: message };
    return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
  }
}

/** One JSON-RPC message in; at most one out through `write`. Calls run side by side, each on its session. */
export function createServer(write: (message: object) => void, env = process.env) {
  const running = new Map<string | number, AbortController>();

  async function handle(line: string): Promise<void> {
    let msg: Message;
    try {
      msg = JSON.parse(line);
    } catch {
      return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    const { id, method, params } = msg ?? {};
    if (method === "notifications/cancelled" && params?.requestId !== undefined) {
      return running.get(params.requestId)?.abort();
    }
    // Any other notification, or an answer to a request this server never sends.
    if (id === undefined || id === null || method === undefined) return;
    const answer = (result: object) => write({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) =>
      write({ jsonrpc: "2.0", id, error: { code, message } });

    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion ?? "";
        return answer({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "appstrate-sql-mcp", version: SERVER_VERSION },
        });
      }
      case "ping":
        return answer({});
      case "tools/list":
        return answer({ tools: [TOOL] });
      case "tools/call": {
        if (params?.name !== TOOL.name) return fail(-32602, `Unknown tool: ${params?.name}`);
        if (running.has(id)) return fail(-32600, "A call with this id is still running");
        const controller = new AbortController();
        running.set(id, controller);
        try {
          return answer(await callTool(params.arguments?.sql, env, controller.signal));
        } catch (err) {
          // A cancelled call gets no answer.
          if (!(err instanceof Cancelled)) return fail(-32603, "Internal error");
        } finally {
          running.delete(id);
        }
        return;
      }
      default:
        return fail(-32601, `Method not found: ${method}`);
    }
  }
  return { handle };
}

if ((import.meta as unknown as { main?: boolean }).main === true) {
  const server = createServer((message) => process.stdout.write(`${JSON.stringify(message)}\n`));
  // Not `node:readline`: it also ends a line at U+2028, which JSON strings hold as is.
  let pending = "";
  process.stdin
    .setEncoding("utf8")
    .on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) if (line.trim() !== "") void server.handle(line);
    })
    // The client is gone: exiting hangs up on every session, and the server rolls them back.
    .on("end", () => process.exit(0));
}
