// SPDX-License-Identifier: Apache-2.0

/**
 * SQL: read a MySQL, MariaDB or PostgreSQL database from an agent (Bun,
 * dependency-free). A write tool is here too, tested, and not offered.
 *
 * Uses the SQL client built into Bun (`Bun.SQL`). The `@appstrate/sql`
 * integration delivers the password (and, optionally, the server's
 * certificate authority) as files (`delivery.files`) and the non-secret
 * fields as env (`delivery.env`).
 *
 * Invariants:
 *  - The password never enters the agent container: it reaches THIS process at
 *    `SQL_PASSWORD_PATH`, goes to Bun.SQL as an option (never a URL), and every
 *    log line, and every error before the agent's statement runs, is scrubbed
 *    of it. What the statement produced (rows, refusal, MySQL error) is not:
 *    MySQL never has the password in clear, and a scrubbed echo would tell the
 *    agent that a guessed value was right.
 *  - One network exit: the sidecar's CONNECT listener (`HTTPS_PROXY`). Bun.SQL
 *    talks to a relay on a Unix socket in a 0700 directory of its own (never a
 *    loopback port: inside a Firecracker VM the loopback is open to the other
 *    processes, the agent included), and the relay opens one CONNECT tunnel per
 *    connection with `dial`. This process never resolves the database host: the
 *    listener resolves it, refuses internal addresses and pins the address.
 *    A database only an SSH server reaches goes through `ssh -W`, itself behind
 *    the same listener (see ssh-tunnel.ts): the relay does not change.
 *  - TLS always on a direct connection, end to end, verified against the
 *    connection's host; through SSH, when the connection names the certificate
 *    or its authority, and never unverified. `rejectUnauthorized: true` is set explicitly: without
 *    it `NODE_TLS_REJECT_UNAUTHORIZED=0` turns verification off. A server
 *    without TLS is refused, never reached in clear. The relay holds to it
 *    whatever Bun does (1.5.0 ignores `tls` on a Unix socket for PostgreSQL):
 *    it lets out the request for TLS, then TLS records only (see TlsGate).
 *    Through SSH without TLS, it refuses a PostgreSQL server that asks for the
 *    password in clear (see login-filter.ts).
 *  - The agent's text never goes through the text protocol, which runs several
 *    statements at once (Bun announces CLIENT_MULTI_STATEMENTS). It is sent as
 *    a prepared statement, as the one string of a tagged template's strings
 *    array: the server then refuses a second statement. Only the fixed statements this
 *    file writes (session set-up, transaction, KILL QUERY) use the text protocol.
 *  - Three barriers on the read tool, and a warning. Barrier one reads the
 *    statement after MySQL's own comment and quoting syntax, refusing what
 *    reads differently from one server setting to another (a backslash, `$`
 *    outside quotes): the first keyword must be a read type, a semicolon may
 *    only end the text, parentheses must balance (a stray `)` would close the
 *    derived table around the statement), and INTO, locking reads and named
 *    locks are refused, as is any read of the server's sessions and the text
 *    of their statements (PROCESSLIST, INNODB_TRX, SHOW ENGINE … STATUS,
 *    EXPLAIN FOR CONNECTION, the query logs, performance_schema and sys) and a
 *    non-ASCII character in a qualifier, which both tools refuse; that
 *    reading is defence in depth, the account check being the limit. A
 *    connection whose database is one of the server's own schemas is refused.
 *    Barrier two sends a single prepared statement; barrier
 *    three runs it in a read-only transaction. Each covers a gap of the others,
 *    and none is relied on alone: a lexer can misread, a prepared statement
 *    may still write, and a read-only transaction lets INTO OUTFILE and named
 *    locks through. The real limit stays the database account's privileges,
 *    read from SHOW GRANTS when the session opens: an account with FILE or
 *    PROCESS (which shows every session's statements), or whose privileges
 *    cannot be read, is refused before the statement is sent,
 *    and a reply on an account that can write carries an
 *    `account_not_read_only` warning. Only MySQL 8.0 and 8.4, and MariaDB 11.4
 *    and later, are read for, each by its own engine (see DIALECTS).
 *  - The write tool, `sql_execute`, is not offered: nothing asks a person
 *    before it writes. The manifest does not declare it, and this server
 *    neither lists nor runs it unless its caller sets `Deps.writeTool`, which
 *    only the tests do: no env, file or field turns it on. To offer it, serve
 *    `WRITE_TOOL` from `toolsFor` always and declare it in the manifest, out
 *    of `default_tools`. It shares the
 *    session, barrier two, the 30 s and the 16 MiB received with the read tool
 *    (rows and reply size do not apply: it answers counts), and the account
 *    check without its warning: FILE, PROCESS, unreadable privileges, a global
 *    privilege other than reading (static or dynamic: SET_ANY_DEFINER and the
 *    like) and a write privilege on MySQL's own schema are refused.
 *    Its guard is barrier one's reading without the list of read types: it
 *    refuses what reads differently from one server setting to another, a
 *    second statement, a stored program's creation (MySQL does not prepare
 *    one) or change, CALL (a procedure commits step by step, and may run with its
 *    definer's rights, which MySQL's KILL does not reach), account management
 *    (the connection's own password included), any statement naming the
 *    `mysql` schema, server administration (KILL, FLUSH, SET GLOBAL,
 *    replication, LOCK and the like), a DEFINER clause, and a read. A KILL
 *    MySQL refuses leaves the write's outcome unknown, and the call says so.
 *    The statement commits on its own (autocommit set on the session, no
 *    transaction opened), and lock waits are bounded to 30 s.
 *  - Rows are limited by the database: a SELECT, WITH, TABLE or VALUES runs
 *    inside a derived table limited to 501 rows (a limit in the statement
 *    itself cannot lift it); SHOW, EXPLAIN and DESCRIBE, bounded by the
 *    catalogue, are read whole then cut. The size of a row is not limited by
 *    the database, and Bun.SQL holds a whole result in memory: the relay counts
 *    the bytes the database sends in a call, and past 16 MiB it cuts the
 *    session's connection and the statement is stopped. The 30 s limit is
 *    MySQL's `max_execution_time` for reads, MariaDB's `max_statement_time`
 *    for every statement, and a KILL QUERY sent on a second connection for
 *    everything else: closing the socket does not stop a statement. Opening a
 *    session has its own ceiling, 15 s.
 *  - Every call opens a fresh session and closes it: no session setting leaks
 *    into the next call, and no idle tunnel is left for the sidecar to cut.
 *
 * Boot is lazy: `initialize` / `tools/list` answer with no env at all (the
 * conformance probe spawns the server that way); a bad configuration, or a Bun
 * other than the release line this was verified on, is reported on the first tool call.
 *
 * Hand-rolled MCP over line-delimited JSON-RPC, like the SSH integration's
 * server (a package can import only its own files): `initialize`, `ping`,
 * `tools/list`, `tools/call` and `notifications/cancelled`. Tool calls run one
 * at a time; everything else is answered while a call runs.
 */

import { SQL } from "bun";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { Transform, type TransformCallback } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ANALYZE_RE,
  BLANK,
  CTE_SHAPE,
  ConfigError,
  FIRST_WORD_RE,
  INTO_RE,
  MAX_RESPONSE_BYTES,
  MAX_ROWS,
  QUERY_TIMEOUT_MS,
  Refusal,
  StatementFailure,
  UnsupportedSession,
  WORD_END_RE,
  asSqlError,
  balanced,
  describeSqlError,
  keyword,
  leadingWords,
  mainKeyword,
  oneStatement,
  refuseDynamicPreparation,
  sendStatement,
  startsWith,
  type Reserved,
  type SessionConnection,
  type SqlError,
  type ToolKind,
  type Warning,
} from "./common.ts";
import { PgLogin } from "./login-filter.ts";
import * as pg from "./postgresql.ts";
import { dial, proxyUrlFromEnv } from "./proxy-connect.ts";
import { openThroughSsh, sshServerFromEnv, type SshServer, type Upstream } from "./ssh-tunnel.ts";

// ──────────────────────────────── limits ──────────────────────────────

/**
 * Past `max_execution_time`, so a read reports MySQL's own interruption first. A
 * write's lock waits (30 s, measured at 30.0 and 30.1 s) end within it too.
 */
const KILL_GRACE_MS = 500;
/** How long a stopped statement may take to give up before its connection is dropped. */
const KILL_SETTLE_MS = 5_000;
/** Text values are cut past this many characters. */
const TEXT_VALUE_MAX_CHARS = 16 * 1024;
/** Binary values are returned as base64 of at most this many bytes. */
const BINARY_VALUE_MAX_BYTES = 1024;
/**
 * How long `dial` waits for the proxy's answer. The sidecar first resolves the name
 * (`dns.lookup`, with no deadline of its own), then gives the connection 10 s; past this, a
 * proxy still silent is reported as an unreachable host, and its socket closed, rather than
 * left open after the session's own deadline. Known limit: a resolution over 2 s followed by
 * a slow connection is reported "host unreachable" although the host may have answered.
 */
const DIAL_TIMEOUT_MS = 12_000;
/** Bun.SQL's own connect deadline (seconds): past the session's, so the relay's diagnosis wins. */
const CONNECT_TIMEOUT_S = 30;
/**
 * Ceiling on opening a session (connection, TLS, login, session set-up). Above
 * DIAL_TIMEOUT_MS so an unreachable host is reported as such; well under the
 * 30 s of a statement, which it does not eat into.
 */
const SESSION_OPEN_TIMEOUT_MS = 15_000;
/** The same through SSH: the login to the SSH server comes first, with its own 15 s. */
const TUNNEL_OPEN_TIMEOUT_MS = 25_000;
/** How long the closing ROLLBACK may take before the session is cut instead. */
const ROLLBACK_TIMEOUT_MS = 5_000;
/**
 * Bytes a call may receive from the database. Bun.SQL holds a whole result in
 * memory before handing it over, and the row limit does not bound the size of
 * a row: past this, the statement is stopped.
 */
export const MAX_RECEIVED_BYTES = 16 * 1024 * 1024;

/**
 * The Bun releases this server is verified on (Unix-socket relay, TLS options, prepared form).
 * Bounded above: Bun.SQL 1.5.0 fails the prepared form and drops TLS on PostgreSQL. Raised with
 * the repository's Bun, once the tests against the real engines pass on it.
 */
export const BUN_RANGE = ">=1.4.2 <1.5.0";

// ──────────────────────────── configuration ───────────────────────────

const ENGINES = ["mysql", "mariadb", "postgresql"] as const;
type Engine = (typeof ENGINES)[number];
/** The engines that share MySQL's syntax and protocol, read by this file's lexer and DIALECTS. */
type MysqlEngine = Exclude<Engine, "postgresql">;

export interface SqlConfig {
  engine: Engine;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /**
   * The name the certificate is checked against, and the PEM of its authority when the
   * connection provides one. Null: no TLS, which only a connection through SSH may choose.
   */
  tls: { serverName: string; ca: string | undefined } | null;
  /** The SSH server to go through; undefined when the runner reaches the database itself. */
  ssh: SshServer | undefined;
  proxyUrl: string;
  /** PostgreSQL only: the schema searched after pg_catalog (`public` when left out). */
  schema: string;
}

/** What the manifest's `host` pattern admits; it is also written into the CONNECT request line. */
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === "") throw new ConfigError(`${name} is required`);
  return v.trim();
}

export function loadConfig(env: NodeJS.ProcessEnv, bunVersion: string): SqlConfig {
  if (!Bun.semver.satisfies(bunVersion, BUN_RANGE)) {
    throw new ConfigError(
      `this server needs Bun ${BUN_RANGE} (found ${bunVersion}): its TLS, relay and ` +
        "prepared-statement behaviour is verified on those releases only. Update the instance's Bun runner image",
    );
  }
  const engine = required(env, "SQL_ENGINE");
  if (!(ENGINES as readonly string[]).includes(engine)) {
    throw new ConfigError(
      `engine ${JSON.stringify(engine)} is not supported (supported: ${ENGINES.join(", ")})`,
    );
  }
  const host = required(env, "SQL_HOST");
  if (!HOST_RE.test(host)) throw new ConfigError(`SQL_HOST is not a host name or IPv4 address`);
  const port = Number(required(env, "SQL_PORT"));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ConfigError(`SQL_PORT must be a TCP port (got: ${env.SQL_PORT})`);
  }
  const passwordPath = required(env, "SQL_PASSWORD_PATH");
  let password: string;
  try {
    password = readFileSync(passwordPath, "utf8");
  } catch {
    throw new ConfigError(`the password file was not delivered (${passwordPath})`);
  }
  if (password === "") throw new ConfigError("the password is empty");
  // Shorter, it could not be scrubbed from messages without mangling them.
  if (password.length < SCRUB_MIN_CHARS) {
    throw new ConfigError(`the password is shorter than ${SCRUB_MIN_CHARS} characters`);
  }
  let ca: string | undefined;
  const caPath = env.SQL_CA_PATH?.trim();
  if (caPath && existsSync(caPath)) {
    ca = readFileSync(caPath, "utf8");
    if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
      throw new ConfigError("the certificate authority is not a PEM certificate");
    }
  }
  // The helper's own reader: a drift here would mean a direct dial past the sidecar.
  const proxyUrl = proxyUrlFromEnv(env);
  if (!proxyUrl) {
    throw new ConfigError(
      "no egress route: HTTPS_PROXY is not set, and this server never dials the database directly",
    );
  }
  // Always explicit: left out, Bun.SQL falls back to MYSQL_DATABASE, then to `mysql`.
  const database = required(env, "SQL_DATABASE");
  // Unqualified names would then reach the server's own tables (threads, session, user).
  if (
    engine !== "postgresql" &&
    /^(?:performance_schema|sys|information_schema|mysql)$/i.test(database)
  ) {
    throw new ConfigError(
      `the connection's database is ${database}, one of the server's own schemas: choose the application's database`,
    );
  }
  const ssh = sshServerFromEnv(env, HOST_RE, proxyUrl);
  const tlsName = ssh ? env.SQL_TLS_SERVER_NAME?.trim() || undefined : undefined;
  if (tlsName && !HOST_RE.test(tlsName)) {
    throw new ConfigError("SQL_TLS_SERVER_NAME is not a host name or IPv4 address");
  }
  // A direct connection is always encrypted. Through SSH, giving a name or an authority asks for
  // TLS as well, up to the database; there is no TLS that skips the name.
  const tls = ssh && !tlsName && !ca ? null : { serverName: tlsName ?? host, ca };
  const schema = env.SQL_SCHEMA?.trim() || "public";
  if (engine === "postgresql" && !pg.SCHEMA_RE.test(schema)) {
    throw new ConfigError(
      "SQL_SCHEMA must be a bare schema name: ASCII letters, digits and _, not starting with a digit, at most 63 characters",
    );
  }
  if (engine === "postgresql" && pg.RESERVED_SCHEMA_RE.test(schema)) {
    throw new ConfigError(
      `SQL_SCHEMA is ${schema}, a schema of the server or of an extension (information_schema, pg_*, cron, net, aws_s3, aws_lambda), where an unqualified name would reach what the checks refuse qualified: set the schema of the application's tables`,
    );
  }
  return {
    engine: engine as Engine,
    host,
    port,
    database,
    user: required(env, "SQL_USER"),
    password,
    tls,
    ssh,
    proxyUrl,
    schema,
  };
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A promise that only ever rejects, when told to; never an unhandled rejection. */
function rejection<E extends Error>(): { promise: Promise<never>; reject: (err: E) => void } {
  let reject!: (err: E) => void;
  const promise = new Promise<never>((_, r) => (reject = r));
  promise.catch(() => {});
  return { promise, reject };
}

// ─────────────────────────────── secrets ──────────────────────────────

/** Every password this process has read: no text leaves it with one inside. */
const secrets = new Set<string>();

/** Below this length a password is too likely to be an ordinary word to scrub: refused. */
const SCRUB_MIN_CHARS = 4;

/**
 * `text` with every password removed, as is and as escaped inside a JSON
 * string. Applied to the logs and to the errors of the session's opening,
 * never to what the agent's statement produced (rows, its refusal, its MySQL
 * error): MySQL never writes the password there, it does not know it in clear,
 * and a scrubbed echo would tell the agent that a guess was right.
 */
export function redact(text: string): string {
  let out = text;
  for (const s of secrets) {
    for (const form of [s, JSON.stringify(s).slice(1, -1)]) {
      out = out.split(form).join("[redacted]");
    }
  }
  return out;
}

const toStderr = (line: string) => void process.stderr.write(line);

function logLine(
  fields: Record<string, string | number | boolean | null>,
  write: (line: string) => void = toStderr,
): void {
  const parts: string[] = ["[sql-mcp]"];
  for (const [k, v] of Object.entries(fields)) {
    const val = typeof v === "string" ? v : String(v);
    parts.push(`${k}=${val.includes(" ") ? JSON.stringify(val) : val}`);
  }
  write(redact(parts.join(" ")) + "\n");
}

// ───────────────────────────── statements ─────────────────────────────

export interface StatementPlan {
  /** `derived`: run inside a derived table limited by the database; `listing`: read whole, then cut. */
  kind: "derived" | "listing";
  /** The statement as sent: its one terminating semicolon and what follows it are dropped. */
  text: string;
  warnings: Warning[];
}

const DERIVED = new Set(["SELECT", "WITH", "TABLE", "VALUES"]);
const LISTING = new Set(["SHOW", "EXPLAIN", "DESCRIBE", "DESC"]);
/** `--` opens a comment only when followed by whitespace or a control character (MySQL's rule). */
const isCommentDashEnd = (text: string, at: number) =>
  at >= text.length || text.charCodeAt(at) <= 32;

/**
 * Refused before any reading: a backslash escapes a quote in a string unless
 * the server runs with NO_BACKSLASH_ESCAPES, and a double quote quotes an
 * identifier, where a backslash escapes nothing, under ANSI_QUOTES. Both are
 * the server's settings, unknown here. Without a backslash, every combination
 * of the two cuts a text into the same strings, identifiers and comments.
 */
const BACKSLASH_HELP =
  "for LIKE, pick another escape character (`LIKE '%!_%' ESCAPE '!'` instead of `\\_` or `\\%`); for a literal backslash, write CHAR(92) or X'5C'";
const NO_BACKSLASH = `a backslash is refused anywhere in the statement, as MySQL reads it differently depending on the server's sql_mode: ${BACKSLASH_HELP}`;

/**
 * `text` with its comments blanked and its quoted strings and identifiers
 * replaced by `?`, character for character: `#…` and `-- …` to the end of the
 * line, `/* … *\/` (which does not nest), `'…'`, `"…"` and `` `…` `` with
 * doubled-quote escapes. This approximates MySQL's lexer; planStatement
 * refuses the texts where the two are known to part (a backslash, `$`, a bare
 * exponent, control characters). What is left is the statement's code. With
 * `unwrapIdentifiers`, a quoted identifier's name is kept instead, as code,
 * each character a bare name may not hold turned into `filler`: a space by
 * default, `_` to keep the name one word.
 */
function codeOf(text: string, unwrapIdentifiers = false, filler = " "): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    // `--` then DEL or a non-ASCII character: a comment or not depending on the
    // connection's character set (MySQL takes DEL, a control character, for one).
    if (c === "-" && text[i + 1] === "-" && (text.codePointAt(i + 2) ?? 0) >= 127) {
      throw new Refusal(
        "`--` followed by a control or non-ASCII character reads differently depending on the server: put a space after `--`",
      );
    }
    if (c === "#" || (c === "-" && text[i + 1] === "-" && isCommentDashEnd(text, i + 2))) {
      const nl = text.indexOf("\n", i);
      const stop = nl === -1 ? text.length : nl;
      out += " ".repeat(stop - i);
      i = stop;
    } else if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) throw new Refusal("the statement has an unterminated /* comment");
      out += " ".repeat(close + 2 - i);
      i = close + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      for (;;) {
        if (j >= text.length) throw new Refusal(`the statement has an unterminated ${c} quote`);
        if (text[j] === c && text[j + 1] === c) j += 2;
        else if (text[j] === c) break;
        else j++;
      }
      // An identifier names a function as well unquoted: `GET_LOCK`(…) calls GET_LOCK.
      // A double quote quotes an identifier under ANSI_QUOTES.
      out +=
        unwrapIdentifiers && c !== "'"
          ? ` ${text.slice(i + 1, j).replace(/[^A-Za-z0-9_$\x80-\uFFFF]/g, filler)} `
          : "?".repeat(j + 1 - i);
      i = j + 1;
    } else if (c === "$") {
      // MySQL 9 reads `$$…$$` and `$tag$…$tag$` as a string: the rest would read differently.
      throw new Refusal(
        "`$` outside a string or a quoted identifier is refused (MySQL 9 reads `$$…$$` as a string): quote a name that holds one with backticks",
      );
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const LOCKING_READ_RE = keyword("FOR\\s+(?:UPDATE|SHARE)|LOCK\\s+IN\\s+SHARE\\s+MODE");
// With the locking service's and version tokens' lock functions, which hold application locks too.
const NAMED_LOCK_RE =
  /(?<![A-Za-z_$])(?:GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|IS_FREE_LOCK|IS_USED_LOCK|SERVICE_GET_READ_LOCKS|SERVICE_GET_WRITE_LOCKS|SERVICE_RELEASE_LOCKS|VERSION_TOKENS_LOCK_SHARED|VERSION_TOKENS_LOCK_EXCLUSIVE|VERSION_TOKENS_UNLOCK)\s*\(/i;
/**
 * A function called by a name with a non-ASCII character. MySQL compares the
 * names of loadable functions in utf8mb3_general_ci, where `ſ` is `s`, `ı` is
 * `i` and the Kelvin sign is `k`: no ASCII pattern can tell which they call.
 */
const NON_ASCII_CALL_RE = /[A-Za-z0-9_$\x80-\uFFFF]*[\x80-\uFFFF][A-Za-z0-9_$\x80-\uFFFF]*\s*\(/;
/** A C0 control character other than tab, line feed, vertical tab, form feed and carriage return. */
const hasControl = (text: string) =>
  [...text].some((c) => c.charCodeAt(0) < 32 && (c < "\t" || c > "\r"));
/** A decimal number whose exponent has no digit: `1.5e-` then a sign MySQL takes for the exponent's. */
const BARE_EXPONENT_RE = /(?:[0-9]+\.[0-9]*|\.[0-9]+)[eE](?![+-]?[0-9])/g;

/**
 * Whether the code holds a decimal number with a bare exponent. MySQL 8.4
 * reads `1.5e-- 7` as 1.5e-7 (verified on 8.4.13), where this lexer saw a
 * comment. After an identifier (`t1.email`, `t1.5e`), the dot qualifies a
 * name and MySQL reads a name too: only a word that starts with a letter, `_`
 * or `$` counts as one. `1e5.5e--` and `0x1.5e--` read as numbers (verified).
 */
function hasBareExponent(code: string): boolean {
  for (const m of code.matchAll(BARE_EXPONENT_RE)) {
    const word = /[A-Za-z0-9_$]*$/.exec(code.slice(0, m.index))![0];
    if (!/^[A-Za-z_$]/.test(word)) return true;
  }
  return false;
}

/**
 * The server's sessions and the text of their statements, on the code with
 * quoted identifiers unwrapped, any case: a table named PROCESSLIST
 * (information_schema, performance_schema, sys, `x$processlist`), InnoDB's
 * transactions (INNODB_TRX, whose trx_query is a statement), and anything in
 * performance_schema or sys, whose threads, events_statements_* and session
 * views show statements too, and the general and slow query logs when the
 * server keeps them in tables. SHOW ENGINE … STATUS and EXPLAIN FOR CONNECTION
 * are read by their words. Like MYSQL_SCHEMA_RE, it is defence in depth: the
 * real limit is the account, as both tools refuse PROCESS (without it MySQL
 * shows an account its own sessions only) and the write tool refuses a write
 * privilege on the mysql schema. It reads ASCII names only, which
 * nonAsciiQualified makes sure of after the server's own schemas.
 */
const SERVER_SESSIONS_RE =
  /(?<![A-Za-z0-9_])(?:PROCESSLIST|INNODB_TRX)(?![A-Za-z0-9_$])|(?<![A-Za-z0-9_$])(?:performance_schema|sys)\s*\.|(?<![A-Za-z0-9_$])mysql\s*\.\s*(?:general_log|slow_log)(?![A-Za-z0-9_$])/i;

/** `FOR CONNECTION` in an EXPLAIN: the plan of another session's statement. */
const FOR_CONNECTION_RE = /(?<![A-Za-z0-9_$])FOR\s+CONNECTION(?![A-Za-z0-9_$])/i;

/** The server's own schemas, compared in ASCII, any case. */
const PROTECTED_SCHEMAS = new Set(["mysql", "sys", "information_schema", "performance_schema"]);

/**
 * The name after FROM or IN in a SHOW, on the code with quoted identifiers
 * unwrapped: the table or the schema it shows (SHOW TABLES FROM db, SHOW
 * COLUMNS FROM t FROM db, SHOW INDEX FROM t IN db).
 */
const SHOW_SCHEMA_RE = /(?<![A-Za-z0-9_$@.\x80-\uFFFF])(?:FROM|IN)\s+([A-Za-z0-9_$\x80-\uFFFF]+)/gi;

/** A qualified name, `a.b` or `a.b.c`, on the code with quoted identifiers unwrapped. */
const QUALIFIED_NAME_RE = /[A-Za-z0-9_$\x80-\uFFFF]+(?:\s*\.\s*[A-Za-z0-9_$\x80-\uFFFF]+)+/g;
const hasNonAscii = (name: string) => /[\x80-\uFFFF]/.test(name);

/**
 * Whether a qualified name holds a non-ASCII character where it could name one
 * of the server's own objects: in a qualifier (every segment but the last), or
 * in the segment right after one of the server's own schemas. Read on the code
 * with quoted identifiers unwrapped, each kept one word (`` `ſys-x` `` reads
 * `ſys_x`). MySQL compares schema and table names in utf8mb3_general_ci, where
 * `ſ` and `ß` are `s` and `ı` is `i` (verified on 8.4 for
 * `information_schema.PROCEſSLIST`): no ASCII pattern can tell which they
 * name, and this reading does not try to. The last segment of any other name
 * may hold one (`c.prénom`): it names a column or a table of a schema the
 * qualifier spells in ASCII. An unqualified name is the connection's database's
 * own (verified: `processlıst` alone is not found there), as no tool changes
 * the database. A number before a dot (`1.`, `1.5`) is not a qualifier.
 */
function nonAsciiQualified(unwrapped: string): boolean {
  for (const [name] of unwrapped.matchAll(QUALIFIED_NAME_RE)) {
    const segments = name.split(/\s*\.\s*/);
    for (let i = 0; i < segments.length - 1; i++) {
      const qualifier = segments[i]!;
      if (/^[0-9]+$/.test(qualifier)) continue;
      if (hasNonAscii(qualifier)) return true;
      if (PROTECTED_SCHEMAS.has(qualifier.toLowerCase()) && hasNonAscii(segments[i + 1]!)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The code of a statement, read once with codeOf, an approximation of MySQL's
 * lexer, after refusing what the two are known to read apart whatever the
 * server's sql_mode (see NO_BACKSLASH). Shared by both tools: what follows
 * relies on this reading, which is a guard and never the guarantee (that is
 * the prepared statement, see sendStatement).
 */
function readableCode(raw: string, tool: ToolKind, engine: MysqlEngine): string {
  if (raw.includes("\\")) throw new Refusal(NO_BACKSLASH);
  if (hasControl(raw)) {
    throw new Refusal(
      "control characters are refused, except tab, line feed, vertical tab, form feed and carriage return",
    );
  }
  if (/\/\*(?:[A-Za-z]*!|\+)/.test(raw)) {
    throw new Refusal(
      `executable comments (/*! … */, /*M! … */, /*T! … */ and the like) and optimizer hints (/*+ … */) are refused by the ${tool} tool`,
    );
  }
  const whole = codeOf(raw);
  // Read on the code: the first bracket the server may take for a quote is outside
  // any string this reading sees, as the two readings agree up to it.
  if (/[[\]]/.test(whole)) {
    throw new Refusal(
      `[ and ] outside quotes and comments are refused by the ${tool} tool, as MariaDB reads them differently depending on the server's sql_mode: under MSSQL, \`[name]\` quotes a name, and a quote inside it would hide what follows from this tool's reading. Quote names with backticks`,
    );
  }
  if (hasBareExponent(whole)) {
    throw new Refusal(
      "a decimal number whose exponent has no digit (`1.5e`, then a sign or anything else) reads differently on the server: write the exponent's digits (1.5e-3) or drop the e",
    );
  }
  if (nonAsciiQualified(codeOf(raw, true, "_"))) {
    throw new Refusal(
      `a non-ASCII character in a qualifier (the schema or table before a dot: schéma.table, tablé.colonne), or in the name right after one of the server's own schemas (information_schema.processlıst), is refused by the ${tool} tool: the server matches such names loosely (ſ and ß for s, ı for i), so no reading of the statement can tell which it names. Qualify with an ASCII name or alias (\`SELECT c.prénom FROM clients c\`), or write the name unqualified`,
    );
  }
  const [first, second] = leadingWords(whole, 2);
  if (first === "USE") {
    throw new Refusal(
      `USE is refused by the ${tool} tool: every call works on the connection's database; name a table of another database the account may reach as database.table`,
    );
  }
  if (
    SERVER_SESSIONS_RE.test(codeOf(raw, true)) ||
    // MariaDB's plan, and its statistics, of another session's running statement.
    (first === "SHOW" && (second === "ENGINE" || second === "EXPLAIN" || second === "ANALYZE")) ||
    ((first === "EXPLAIN" || first === "DESCRIBE" || first === "DESC") &&
      FOR_CONNECTION_RE.test(whole))
  ) {
    throw new Refusal(
      `the server's sessions and the text of their statements (SHOW PROCESSLIST, a PROCESSLIST table, INNODB_TRX, SHOW ENGINE … STATUS, EXPLAIN FOR CONNECTION, SHOW EXPLAIN and SHOW ANALYZE, the query logs, anything in performance_schema or sys) are refused by the ${tool} tool: they show other sessions' statements with their values, at times a password`,
    );
  }
  if (MYSQL_SCHEMA_RE.test(codeOf(raw, true))) {
    throw new Refusal(
      `${DIALECTS[engine].label}'s own schema (mysql.) is refused by the ${tool} tool: its tables hold the server's accounts, their privileges and their password hashes, which only the database administrator should read or change`,
    );
  }
  return whole;
}

/**
 * A colon outside quotes and comments: no statement either tool runs needs
 * one, and MariaDB reads `name:` as a label, which opens a compound statement.
 */
function refuseColon(code: string, tool: ToolKind): void {
  if (code.includes(":")) {
    throw new Refusal(
      `a colon outside quotes and comments is refused by the ${tool} tool: MariaDB reads \`name:\` as a label, which opens a compound statement, and \`:=\` assigns a variable; no statement this tool runs needs one, so quote a time or a text that holds one ('12:30')${tool === "read" ? ". An assignment changes the session, which a read never does: number rows with ROW_NUMBER() or a derived table instead (MySQL 8 deprecates assignments in expressions)" : ""}`,
    );
  }
}

/**
 * What the read tool refuses on MariaDB only, by the statement's first words:
 * TABLE, which MariaDB does not have, and SHOW GRANTS, which prints the hash
 * of the account's password (verified on 11.4 and 11.8: `IDENTIFIED BY
 * PASSWORD '*…'`, where MySQL 8.4 prints none, SELECT on every database or not).
 */
function mariadbReadRefusal(first: string, second?: string): void {
  if (first === "TABLE") {
    throw new Refusal(
      "TABLE is MySQL's statement, which MariaDB does not have: write SELECT * FROM the table",
    );
  }
  if (first === "SHOW" && second === "GRANTS") {
    throw new Refusal(
      `SHOW GRANTS is refused by the read tool on MariaDB: it prints the hash of the account's password, a secret this tool never returns. ${PRIVILEGES_HELP}`,
    );
  }
}

/** Where an account's privileges are read without its password's hash. */
const PRIVILEGES_HELP =
  "information_schema.USER_PRIVILEGES and SCHEMA_PRIVILEGES list the account's privileges";

/**
 * Barrier one: the statement's type, read off its first keyword, and what may
 * never pass, on the code readableCode returns: a semicolon followed by
 * anything but blanks and comments, and the rest below, are refused.
 */
export function planStatement(raw: string, engine: MysqlEngine): StatementPlan {
  const whole = readableCode(raw, "read", engine);
  if (NON_ASCII_CALL_RE.test(codeOf(raw, true))) {
    throw new Refusal(
      "a function called by a name with a non-ASCII character is refused by the read tool: MySQL matches such names loosely (ſ for s, ı for i)",
    );
  }
  const { code, text } = oneStatement(raw, whole);
  refuseDynamicPreparation(code, "read");
  refuseColon(code, "read");
  const [first, second, third] = leadingWords(code, 3);
  const accepted =
    "only read statements are accepted (SELECT, WITH, TABLE, VALUES, SHOW, EXPLAIN, DESCRIBE)";
  if (!first) {
    throw new Refusal(
      `${accepted}; this one ${text.trim() ? "starts with no keyword" : "is empty"}`,
    );
  }
  if (!LISTING.has(first) && !DERIVED.has(first)) {
    throw new Refusal(`${accepted}; this one starts with ${first}`);
  }
  const joined = `the statement's first word must be followed by a space, \`(\` or the end, and so must the SELECT, TABLE or VALUES a WITH leads: a character joined to it (a quote, a colon, a non-ASCII letter) makes it another word to the server`;
  if (!FIRST_WORD_RE.test(code)) throw new Refusal(joined);
  if (first === "WITH") {
    const main = mainKeyword(code);
    if (!main) {
      throw new Refusal(
        `a WITH must lead a SELECT, TABLE or VALUES written right after its common table expressions, ${CTE_SHAPE}: write its main SELECT without parentheses, and nothing between the last body and it (WITH c AS (…) SELECT … FROM c)`,
      );
    }
    if (!WORD_END_RE.test(code.slice(main.end))) throw new Refusal(joined);
    if (!DERIVED.has(main.word)) {
      throw new Refusal(`this tool reads, and a WITH that leads ${main.word} writes`);
    }
  }
  // MySQL prints every account's hash to one that may read its own schema (verified on 8.4),
  // MariaDB to every account.
  if (first === "SHOW" && second === "CREATE" && third === "USER") {
    throw new Refusal(
      `SHOW CREATE USER is refused by the read tool: it prints the hash of an account's password (on MySQL to an account that may read the server's own schema, on MariaDB to every account), a secret this tool never returns. ${PRIVILEGES_HELP}`,
    );
  }
  DIALECTS[engine].readRefusal?.(first, second);
  if (first === "SHOW" && !SHOW_FORMS.some((form) => form.test(code))) {
    throw new Refusal(
      `this SHOW (it starts with ${["SHOW", second].filter(Boolean).join(" ")}) is not one the read tool runs: it runs only ${SHOW_FORMS_TEXT}, which describe the connection's database. Read the rest from information_schema (TABLES, COLUMNS, STATISTICS, VIEWS, ROUTINES, TRIGGERS, EVENTS); the server's variables, status, replication, logs and accounts belong to the database administrator`,
    );
  }
  if (first === "SHOW") {
    for (const m of codeOf(raw, true).matchAll(SHOW_SCHEMA_RE)) {
      const name = m[1]!;
      if (PROTECTED_SCHEMAS.has(name.toLowerCase()) || hasNonAscii(name)) {
        throw new Refusal(
          `a SHOW of one of the server's own schemas (mysql, sys, performance_schema, information_schema), or of a name with a non-ASCII character, which the server may match to one of them (ſ for s), is refused by the read tool (${name}): show the connection's own database, or read information_schema with a WHERE`,
        );
      }
    }
  }
  // The derived table's envelope must hold: a `)` the statement did not open
  // would close it, and what follows would run outside it.
  if (!balanced(code)) {
    throw new Refusal(
      "unbalanced parentheses: every closing parenthesis needs its opening one in the same statement",
    );
  }
  // INTO writes: a file on the database server (OUTFILE, DUMPFILE) or a variable.
  if (INTO_RE.test(code)) {
    throw new Refusal("INTO (a file, a variable) is refused by the read tool");
  }
  if (LOCKING_READ_RE.test(code) || NAMED_LOCK_RE.test(codeOf(raw, true))) {
    throw new Refusal(
      "locking reads (FOR UPDATE, FOR SHARE, LOCK IN SHARE MODE) and named locks (GET_LOCK, RELEASE_LOCK, RELEASE_ALL_LOCKS, IS_FREE_LOCK, IS_USED_LOCK, and the locking service's and version tokens' lock functions) are refused by the read tool",
    );
  }
  if (LISTING.has(first)) {
    if (first !== "SHOW" && ANALYZE_RE.test(code)) {
      throw new Refusal(
        "EXPLAIN and DESCRIBE with ANALYZE run the statement: refused by the read tool",
      );
    }
    return { kind: "listing", text, warnings: [] };
  }
  const warnings: Warning[] = [];
  // Read on the code: a LIMIT in a comment or a string does not count.
  const orderBy = [...code.matchAll(/\border\s+by\b/gi)].at(-1);
  if (orderBy && !/\blimit\b/i.test(code.slice(orderBy.index))) {
    warnings.push({
      code: "order_without_limit",
      message: `ORDER BY without a LIMIT: the statement runs as a derived table, where the order is not guaranteed. Add LIMIT ${MAX_ROWS} or less to keep it.`,
    });
  }
  return { kind: "derived", text, warnings };
}

/**
 * A stored program's creation: CREATE [DEFINER = user] [AGGREGATE] PROCEDURE,
 * FUNCTION, TRIGGER or EVENT, on the code (a quoted user reads as `?`).
 */
const CREATE_ROUTINE_RE =
  /^\s*CREATE\s+(?:DEFINER\s*=\s*(?:CURRENT_USER(?:\s*\(\s*\))?|[^\s(]+(?:\s*@\s*[^\s(]+)?)\s+)?(?:AGGREGATE\s+)?(PROCEDURE|FUNCTION|TRIGGER|EVENT)(?![A-Za-z0-9_$])/i;

/**
 * MySQL's own schema followed by a dot, on the code with quoted identifiers
 * unwrapped (`` `mysql`.`user` `` and, under ANSI_QUOTES, `"mysql"."user"`),
 * any case: its tables hold accounts, privileges and password hashes, which an
 * account allowed SELECT on every database reads. Refused by both tools; for
 * the write tool, defence in depth: checkGrants refuses a write privilege on it.
 */
const MYSQL_SCHEMA_RE = /(?<![A-Za-z0-9_$\x80-\uFFFF])mysql\s*\./i;

/** A SET of a global or persisted variable: `GLOBAL x`, `PERSIST x`, `@@global.x` and the like. */
const SET_SERVER_SCOPE_RE =
  /@@\s*(?:GLOBAL|PERSIST|PERSIST_ONLY)\s*\.|(?<![A-Za-z0-9_$@.])(?:GLOBAL|PERSIST|PERSIST_ONLY)(?![A-Za-z0-9_$])/i;

/**
 * A DEFINER clause, which runs a view (or a stored program) with another
 * account's rights: only CREATE and ALTER carry one.
 */
const DEFINER_CLAUSE_RE = /(?<![A-Za-z0-9_$@.])DEFINER\s*=/i;

/** Statements that act on the server rather than on a database, by their first word. */
const SERVER_ADMINISTRATION = new Set([
  "BINLOG",
  "CACHE",
  "CHANGE",
  "CLONE",
  "FLUSH",
  "INSTALL",
  "KILL",
  "LOCK",
  "PURGE",
  "RESET",
  "RESTART",
  "SHUTDOWN",
  "UNINSTALL",
  "UNLOCK",
]);

/** Whether a statement administers the server: KILL, FLUSH, SET GLOBAL, replication and the like. */
function isServerAdministration(
  code: string,
  unwrapped: string,
  first?: string,
  second?: string,
): boolean {
  if (first === undefined) return false;
  if (SERVER_ADMINISTRATION.has(first)) return true;
  if (first === "START" || first === "STOP") {
    return second === "REPLICA" || second === "SLAVE" || second === "GROUP_REPLICATION";
  }
  if (first === "ALTER") return second === "INSTANCE";
  if (first === "LOAD") return second === "INDEX";
  // Unwrapped as well: `@@\`global\`.x` names the scope too.
  if (first === "SET") return SET_SERVER_SCOPE_RE.test(code) || SET_SERVER_SCOPE_RE.test(unwrapped);
  return false;
}

/** Whether a statement's first words manage accounts, roles or privileges. */
function isAccountManagement(first?: string, second?: string, third?: string): boolean {
  if (first === "GRANT" || first === "REVOKE") return true;
  if (first === "CREATE" || first === "DROP") return second === "USER" || second === "ROLE";
  if (first === "ALTER" || first === "RENAME") return second === "USER";
  if (first === "SET") {
    return second === "PASSWORD" || second === "ROLE" || (second === "DEFAULT" && third === "ROLE");
  }
  return false;
}

/**
 * The SHOW statements the read tool runs, by their first words on the code:
 * the connection's database described (tables, columns, indexes, definitions,
 * character sets) and the session's own warnings. Any other SHOW is refused,
 * whatever it reports (the server's variables, status, replication, logs,
 * accounts, plugins, stored programs): an allowlist, so a form this list does
 * not name is refused rather than chased one by one.
 */
const SHOW_FORMS = [
  `(?:FULL${BLANK}+)?(?:TABLES|COLUMNS|FIELDS)`,
  "(?:INDEX|INDEXES|KEYS)",
  `CREATE${BLANK}+(?:TABLE|VIEW)`,
  `TABLE${BLANK}+STATUS`,
  "(?:DATABASES|SCHEMAS)",
  `(?:CHARACTER${BLANK}+SET|CHARSET|COLLATION)`,
  "(?:WARNINGS|ERRORS)",
].map((form) => startsWith(`SHOW${BLANK}+${form}`));
const SHOW_FORMS_TEXT =
  "SHOW [FULL] TABLES, SHOW [FULL] COLUMNS or FIELDS, SHOW INDEX, INDEXES or KEYS, SHOW CREATE TABLE, SHOW CREATE VIEW, SHOW TABLE STATUS, SHOW DATABASES or SCHEMAS, SHOW CHARACTER SET or CHARSET, SHOW COLLATION, SHOW WARNINGS and SHOW ERRORS";

const VIEW_OPTIONS = `(?:ALGORITHM${BLANK}*=${BLANK}*[A-Za-z]+${BLANK}+)?(?:SQL${BLANK}+SECURITY${BLANK}+[A-Za-z]+${BLANK}+)?`;

/** ALTER VIEW, which MySQL does not prepare (error 1295, verified on 8.4) and MariaDB does. */
const ALTER_VIEW_FORM = startsWith(`ALTER${BLANK}+${VIEW_OPTIONS}VIEW`);

/** CREATE TABLE and ALTER TABLE, the forms whose options and partitions name a storage engine. */
const CREATE_TABLE_FORM = startsWith(
  `CREATE${BLANK}+(?:OR${BLANK}+REPLACE${BLANK}+)?(?:TEMPORARY${BLANK}+)?TABLE`,
);
const ALTER_TABLE_FORM = startsWith(`ALTER${BLANK}+(?:ONLINE${BLANK}+)?(?:IGNORE${BLANK}+)?TABLE`);

/**
 * The forms the write tool runs, by their first words on the code: data
 * changes, and the structure of tables, indexes and views. Anything else is
 * refused, which closes what a reading of the text cannot bound: a compound
 * statement (BEGIN NOT ATOMIC, IF, a label), which MariaDB prepares and which
 * runs several statements (verified on 11.4), a stored program, a trigger or
 * an event that would run later, SET, USE, and the like.
 */
const WRITE_FORMS = [
  startsWith("(?:INSERT|REPLACE|UPDATE|DELETE)"),
  startsWith("TRUNCATE"),
  startsWith(`RENAME${BLANK}+TABLES?`),
  CREATE_TABLE_FORM,
  startsWith(`CREATE${BLANK}+(?:(?:UNIQUE|FULLTEXT|SPATIAL)${BLANK}+)?INDEX`),
  startsWith(`CREATE${BLANK}+(?:OR${BLANK}+REPLACE${BLANK}+)?${VIEW_OPTIONS}VIEW`),
  ALTER_TABLE_FORM,
  ALTER_VIEW_FORM,
  startsWith(`DROP${BLANK}+(?:TEMPORARY${BLANK}+)?TABLES?`),
  startsWith(`DROP${BLANK}+(?:INDEX|VIEW)`),
];

/**
 * The accepted forms, as a refusal and the tool's description list them,
 * with what is said of the two that only one engine runs: a WITH that leads
 * an UPDATE or a DELETE (MySQL) and ALTER VIEW (MariaDB).
 */
const writeFormsText = (withWrites: string, alterView: string) =>
  `INSERT, REPLACE, UPDATE, DELETE${withWrites}, TRUNCATE [TABLE], RENAME TABLE, CREATE [OR REPLACE] [TEMPORARY] TABLE, CREATE [UNIQUE|FULLTEXT|SPATIAL] INDEX, CREATE [OR REPLACE] [ALGORITHM = …] [SQL SECURITY …] VIEW, ALTER [ONLINE] [IGNORE] TABLE${alterView}, DROP [TEMPORARY] TABLE, DROP INDEX and DROP VIEW`;
const WITH_WRITES_TEXT = " (a WITH may lead an UPDATE or a DELETE)";
const ALTER_VIEW_TEXT = ", ALTER [ALGORITHM = …] [SQL SECURITY …] VIEW";

/** DATA DIRECTORY and INDEX DIRECTORY, which place a table's files anywhere the server may write. */
const DIRECTORY_CLAUSE_RE = keyword("(?:DATA|INDEX)\\s+DIRECTORY");

/**
 * The storage engines the write tool names in CREATE and ALTER TABLE, their
 * partitions and subpartitions: local ones, in ASCII letters. Another engine
 * may keep a table's rows on another server (FEDERATED, CONNECT, SPIDER), and
 * the server matches an engine's name loosely: MySQL 8.4 reads FÉDÉRATED as
 * FEDERATED, MariaDB 11.8 reads ı and ſ as i and s (verified). An allowlist,
 * so a name this list does not hold is refused, however it is written.
 */
const LOCAL_ENGINES = new Set(["INNODB", "MYISAM", "ARIA", "MEMORY", "HEAP", "CSV", "ARCHIVE"]);
const LOCAL_ENGINES_TEXT = "InnoDB, MyISAM, Aria, MEMORY, HEAP, CSV and ARCHIVE";

/** The ENGINE keyword and its `=`, on the code: a quoted `engine` is a name, not the keyword. */
const ENGINE_OPTION_RE = new RegExp(
  `(?<![A-Za-z0-9_$@.\\x80-\\uFFFF])ENGINE(?![A-Za-z0-9_$\\x80-\\uFFFF])${BLANK}*(?:=${BLANK}*)?`,
  "gi",
);

/**
 * Whether a table statement names an engine outside LOCAL_ENGINES. The name
 * is read on the code with quoted names unwrapped, which keeps every offset:
 * `` `InnoDB` `` reads as InnoDB, a string as `?`, which no engine is.
 */
function namesForeignEngine(code: string, unwrapped: string): boolean {
  for (const m of code.matchAll(ENGINE_OPTION_RE)) {
    const name = /^ ?([A-Za-z0-9_$\x80-\uFFFF]*)/.exec(unwrapped.slice(m.index + m[0].length))![1]!;
    if (!/^[A-Za-z]+$/.test(name) || !LOCAL_ENGINES.has(name.toUpperCase())) return true;
  }
  return false;
}

/** A CONNECTION clause, with `=` or a string: where FEDERATED finds the other server. */
const CONNECTION_CLAUSE_RE = new RegExp(
  `(?<![A-Za-z0-9_$@.\\x80-\\uFFFF])CONNECTION${BLANK}*(?:=|\\?)`,
  "i",
);

/** A statement as the write tool's refusals read it: its first words and its code. */
interface WriteStatement {
  first?: string;
  second?: string;
  third?: string;
  code: string;
  /** The code with quoted names unwrapped: `@@\`global\`.x` names a scope too. */
  unwrapped: string;
}

/**
 * The write tool's refusals by a statement's first words, read in this order
 * before any other check: the first that matches gives the reason.
 */
const WRITE_REFUSALS: ReadonlyArray<{
  refuses: (s: WriteStatement) => boolean;
  reason: (s: WriteStatement) => string;
}> = [
  {
    refuses: ({ first }) => first === "CALL",
    reason: () =>
      "CALL is refused by the write tool: a procedure runs several statements, each committed on its own, and may run with its definer's rights, where MySQL refuses the KILL QUERY that stops a statement at 30 s",
  },
  {
    refuses: ({ first, second, third }) => isAccountManagement(first, second, third),
    reason: () =>
      "account management (CREATE, ALTER, DROP or RENAME USER, CREATE or DROP ROLE, GRANT, REVOKE, SET PASSWORD, SET ROLE, SET DEFAULT ROLE) is refused by the write tool: it changes who reaches the database and how, the connection's own password included, which only its administrator should change",
  },
  {
    refuses: ({ first, second }) =>
      first === "ALTER" && (second === "PROCEDURE" || second === "FUNCTION" || second === "EVENT"),
    reason: ({ second }) =>
      `this tool does not alter procedures, functions or events (ALTER ${second}): a stored program runs with its definer's rights when it says so. Ask the database administrator to change it.`,
  },
  {
    refuses: ({ code, unwrapped, first, second }) =>
      isServerAdministration(code, unwrapped, first, second),
    reason: () =>
      "server administration (KILL, FLUSH, RESET, PURGE, SHUTDOWN, RESTART, SET GLOBAL or PERSIST, INSTALL and UNINSTALL, replication, LOCK and UNLOCK, ALTER INSTANCE, CLONE, BINLOG, CACHE INDEX, LOAD INDEX) is refused by the write tool: it acts on the server and its other sessions, not on the database's data or structure, and belongs to the database administrator",
  },
];

/** Why the write tool sends no statement the server refuses to prepare (error 1295, verified on MySQL 8.4). */
const notPreparedReason = (label: string) =>
  `${label} does not run it as a prepared statement, the only form this tool sends (the text protocol would run several statements at once)`;

/**
 * The write tool's guard: the statement as sent. Barrier one's reading, without
 * its list of read types: writes and changes of structure pass, a second
 * statement does not. Refused as well, for a clear message: a stored program's
 * creation, whose body holds semicolons and which MySQL does not prepare
 * anyway, and a read, which belongs to sql_query and its limits. The guarantee
 * of one statement is the prepared statement, not this reading.
 */
export function planWrite(raw: string, engine: MysqlEngine): string {
  const whole = readableCode(raw, "write", engine);
  const routine = CREATE_ROUTINE_RE.exec(whole);
  if (routine) {
    throw new Refusal(
      `this tool does not create procedures, functions, triggers or events (CREATE ${routine[1]!.toUpperCase()}): ${DIALECTS[engine].routineReason}. Ask the database administrator to create it.`,
    );
  }
  const { code, text } = oneStatement(raw, whole);
  const [first, second, third] = leadingWords(code, 3);
  const unwrapped = codeOf(text, true);
  const statement = { first, second, third, code, unwrapped };
  const refused = WRITE_REFUSALS.find((r) => r.refuses(statement));
  if (refused) throw new Refusal(refused.reason(statement));
  refuseDynamicPreparation(code, "write");
  refuseColon(code, "write");
  if ((first === "CREATE" || first === "ALTER") && DEFINER_CLAUSE_RE.test(code)) {
    throw new Refusal(
      "a DEFINER clause is refused by the write tool: it makes a view run with another account's rights; leave it out, and the view runs with the connection's own account",
    );
  }
  if (!first) {
    throw new Refusal(`this statement ${text.trim() ? "starts with no keyword" : "is empty"}`);
  }
  // A WITH leads an UPDATE or a DELETE as well as a read: what it leads decides.
  const main = first === "WITH" ? mainKeyword(code) : null;
  if (first === "WITH" && !main) {
    throw new Refusal(
      `this statement is not one the write tool runs (it starts with WITH): a WITH runs here only when it leads an UPDATE or a DELETE right after its common table expressions, ${CTE_SHAPE} (WITH c AS (…) DELETE FROM t WHERE …)`,
    );
  }
  const kind = main?.word ?? first;
  if (DERIVED.has(kind) || LISTING.has(kind)) {
    throw new Refusal(
      `this tool writes, and ${kind} reads: run it with sql_query, which limits and formats the rows`,
    );
  }
  if (DIRECTORY_CLAUSE_RE.test(code)) {
    throw new Refusal(
      "DATA DIRECTORY and INDEX DIRECTORY are refused by the write tool: they place a table's files wherever the database server may write; leave them out, and the table stays in the database's own directory",
    );
  }
  if (
    ((CREATE_TABLE_FORM.test(code) || ALTER_TABLE_FORM.test(code)) &&
      namesForeignEngine(code, unwrapped)) ||
    ((first === "CREATE" || first === "ALTER") && CONNECTION_CLAUSE_RE.test(code))
  ) {
    throw new Refusal(
      `a storage engine other than ${LOCAL_ENGINES_TEXT}, named in ASCII letters, and a CONNECTION clause are refused by the write tool: another engine may keep a table's rows on another server (FEDERATED, CONNECT, SPIDER), which the database server would reach with the address and credentials the statement holds, and the server matches an engine's name loosely (FÉDÉRATED for FEDERATED, ı for i). Name one of these engines, bare or in backticks, and quote a column named engine with backticks`,
    );
  }
  // A WITH runs here only when it leads an UPDATE or a DELETE: its common table
  // expressions sit in parentheses, so the first of these words outside them is
  // the statement it leads.
  const accepted = main
    ? (kind === "UPDATE" || kind === "DELETE") && WORD_END_RE.test(code.slice(main.end))
    : WRITE_FORMS.some((f) => f.test(code));
  if (!accepted) {
    throw new Refusal(
      `this statement is not one the write tool runs (it starts with ${first}): it runs ${DIALECTS[engine].writeForms}. Read with sql_query.`,
    );
  }
  DIALECTS[engine].writeRefusal?.(code, main?.word);
  return text;
}

/**
 * The row limit's envelope, a derived table: closed on a new line, so an
 * end-of-line comment cannot swallow it, and kept whole by barrier one's
 * parenthesis rule.
 */
export function derivedStatement(text: string): string {
  return `SELECT * FROM (\n${text}\n) AS appstrate_q LIMIT ${MAX_ROWS + 1}`;
}

// ──────────────────────────────── relay ───────────────────────────────

/** Why a tunnel could not be opened, as the agent is told. */
class NetworkError extends Error {}

interface Relay {
  /** The Unix socket Bun.SQL connects to. */
  path: string;
  /** The first tunnel failure of this relay; later connections are refused at once. */
  failure: NetworkError | null;
  /** Rejects with that failure: Bun.SQL would otherwise retry until its own deadline. */
  failed: Promise<never>;
  /** Rejects once the call has received MAX_RECEIVED_BYTES; the connection that did it is cut. */
  overflow: Promise<never>;
  overflowed: boolean;
  /** Its sockets are cut: the session over it is gone. */
  closed: boolean;
  close(): void;
}

/** The database sent more than MAX_RECEIVED_BYTES in one call. */
class ResultTooLarge extends Error {}

/** Per-process 0700 directory holding the relay sockets. */
let relayDir: string | null = null;
let relaySeq = 0;

function ensureRelayDir(): string {
  if (relayDir) return relayDir;
  // mkdtemp creates the directory 0700: only this uid can reach a socket inside it.
  relayDir = mkdtempSync(join(tmpdir(), "appstrate-sql-"));
  const dir = relayDir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tunnelFailure(err: unknown, target: string): NetworkError {
  const message = errorText(err);
  // The listener refuses with a bare 403, whatever the reason: it names none.
  if (/^CONNECT refused by proxy/.test(message)) {
    return new NetworkError(
      `address refused by the platform: name not found, private or not allowed address (${target})`,
    );
  }
  // What the listener does when it could not reach the host (refused, or past its 10 s).
  if (/^CONNECT tunnel closed by the proxy without a response/.test(message)) {
    return new NetworkError(
      `host unreachable: ${target} did not answer through the platform's egress`,
    );
  }
  return new NetworkError(`the platform's egress proxy is unreachable: ${message}`);
}

/** The database's own address, through a CONNECT tunnel of the platform's listener. */
async function openDirect(cfg: SqlConfig): Promise<Upstream> {
  let tunnel: Awaited<ReturnType<typeof dial>>;
  try {
    tunnel = await dial(cfg.proxyUrl, cfg.host, cfg.port, { timeoutMs: DIAL_TIMEOUT_MS });
  } catch (err) {
    throw tunnelFailure(err, `${cfg.host}:${cfg.port}`);
  }
  const { socket, rest } = tunnel;
  if (rest.length > 0) socket.unshift(rest);
  socket.on("error", () => socket.destroy());
  return {
    input: socket,
    output: socket,
    ended: new Promise((resolve) => socket.once("close", () => resolve(null))),
    destroy: () => void socket.destroy(),
  };
}

/** PostgreSQL's SSLRequest: its length, 8, then its code. */
const PG_SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);
/** MySQL's SSLRequest: a 32-byte packet, the second of the exchange, whose flags hold CLIENT_SSL. */
const MYSQL_SSL_REQUEST_BYTES = 4 + 32;
const isTlsRequest = (engine: Engine, head: Buffer) =>
  engine === "postgresql"
    ? head.equals(PG_SSL_REQUEST)
    : head.readUIntLE(0, 3) === 32 && head[3] === 1 && (head[5]! & 0x08) !== 0;

/** A TLS record: its 5-byte header, then at most 2^14 bytes and what TLS 1.2 may add to them. */
const TLS_HEADER_BYTES = 5;
const TLS_RECORD_MAX_BYTES = 16_384 + 2_048;
const TLS_HANDSHAKE = 22;

/** The length of the record a header announces; null when it is not a TLS header. */
function tlsRecordLength(header: Buffer, first: boolean): number | null {
  const [type, major, minor] = header as unknown as [number, number, number];
  const length = header.readUInt16BE(3);
  // 20 to 23: change of cipher, alert, handshake, data.
  const known = first ? type === TLS_HANDSHAKE : type >= 20 && type <= 23;
  return known && major === 3 && minor >= 1 && minor <= 4 && length <= TLS_RECORD_MAX_BYTES
    ? length
    : null;
}

/**
 * What the client sends to the database, on a connection in TLS: the request for TLS, then TLS
 * records and nothing else, to the end. The first bytes that are something else call `refuse`,
 * and nothing more leaves: no account name or password goes out in clear whatever Bun.SQL does.
 */
export class TlsGate extends Transform {
  /** The start of a header not received whole yet. */
  #held: Buffer = Buffer.alloc(0);
  /** Bytes left of the current record. */
  #body = 0;
  #state: "request" | "handshake" | "records" | "refused" = "request";

  constructor(
    readonly engine: Engine,
    readonly refuse: () => void,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    let rest = this.#held.length > 0 ? Buffer.concat([this.#held, chunk]) : chunk;
    while (this.#state !== "refused") {
      if (this.#body > 0) {
        const part = rest.subarray(0, this.#body);
        if (part.length === 0) break;
        this.push(part);
        this.#body -= part.length;
        rest = rest.subarray(part.length);
        continue;
      }
      const size = this.#state === "request" ? this.#requestBytes() : TLS_HEADER_BYTES;
      if (rest.length < size) break;
      const head = rest.subarray(0, size);
      if (this.#state === "request") {
        if (!isTlsRequest(this.engine, head)) {
          this.#stop();
          break;
        }
        this.#state = "handshake";
      } else {
        const length = tlsRecordLength(head, this.#state === "handshake");
        if (length === null) {
          this.#stop();
          break;
        }
        this.#body = length;
        this.#state = "records";
      }
      this.push(head);
      rest = rest.subarray(size);
    }
    this.#held = this.#state === "refused" ? Buffer.alloc(0) : rest;
    done();
  }

  #requestBytes(): number {
    return this.engine === "postgresql" ? PG_SSL_REQUEST.length : MYSQL_SSL_REQUEST_BYTES;
  }

  #stop(): void {
    this.#state = "refused";
    this.refuse();
  }
}

/**
 * A Unix-socket listener that splices each connection onto a connection of its
 * own to the database, direct or through SSH. Bytes are relayed untouched, TLS
 * running end to end; on a connection in TLS, nothing else leaves (see TlsGate).
 */
function openRelay(cfg: SqlConfig): Promise<Relay> {
  const dir = ensureRelayDir();
  const path = join(dir, `r${++relaySeq}.sock`);
  const clients = new Set<Socket>();
  const upstreams = new Set<Upstream>();
  const failed = rejection<NetworkError>();
  const overflow = rejection<ResultTooLarge>();
  // Bytes received from the database during this call, all connections together.
  let received = 0;
  const relay: Relay = {
    path,
    failure: null,
    failed: failed.promise,
    overflow: overflow.promise,
    overflowed: false,
    closed: false,
    close() {
      if (relay.closed) return;
      relay.closed = true;
      server.close();
      for (const c of clients) c.destroy();
      for (const u of upstreams) u.destroy();
      rmSync(path, { force: true });
    },
  };
  const fail = (err: Error) => {
    if (relay.failure || relay.closed) return;
    relay.failure = err instanceof NetworkError ? err : new NetworkError(err.message);
    failed.reject(relay.failure);
  };
  const splice = (client: Socket, upstream: Upstream) => {
    if (client.destroyed || relay.closed) return upstream.destroy();
    upstreams.add(upstream);
    upstream.output.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received <= MAX_RECEIVED_BYTES || relay.overflowed) return;
      relay.overflowed = true;
      // Stop the flow at once: Bun.SQL would buffer the rest.
      upstream.destroy();
      client.destroy();
      overflow.reject(new ResultTooLarge());
    });
    const login =
      cfg.tls || cfg.engine !== "postgresql"
        ? null
        : new PgLogin((why) => {
            fail(new NetworkError(`${why}, so the connection was cut`));
            client.destroy();
          });
    const toClient = login ? upstream.output.pipe(login) : upstream.output;
    toClient.pipe(client, { end: false });
    if (cfg.tls) {
      const gate = new TlsGate(cfg.engine, () => {
        fail(
          new NetworkError(
            "the database client did not use TLS, so the connection was cut before anything was sent in clear",
          ),
        );
        client.destroy();
      });
      client.pipe(gate).pipe(upstream.input);
    } else client.pipe(upstream.input);
    client.once("close", () => upstream.destroy());
    void upstream.ended.then((failure) => {
      upstreams.delete(upstream);
      // Before the client is cut: Bun.SQL's own words for it would say less.
      if (failure) fail(failure);
      // What the login still holds goes first.
      if (login && !login.readableEnded) login.once("end", () => client.end());
      else client.end();
    });
  };
  const server: Server = createServer({ pauseOnConnect: true }, (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    client.on("error", () => client.destroy());
    if (relay.failure) return void client.destroy();
    if (cfg.ssh) return splice(client, openThroughSsh(cfg.ssh, cfg.host, cfg.port, dir));
    openDirect(cfg).then(
      (upstream) => splice(client, upstream),
      (err: Error) => {
        fail(err);
        client.destroy();
      },
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve(relay));
  });
}

// ─────────────────────────────── results ──────────────────────────────

type Cell = string | number | boolean | null | Record<string, unknown> | unknown[];

const cutText = (text: string) =>
  `${text.slice(0, TEXT_VALUE_MAX_CHARS)}… [cut: ${text.length} characters in all]`;

function toCell(value: unknown, clipped: { values: boolean }): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Uint8Array) {
    const truncated = value.length > BINARY_VALUE_MAX_BYTES;
    if (truncated) clipped.values = true;
    return {
      base64: Buffer.from(value.subarray(0, BINARY_VALUE_MAX_BYTES)).toString("base64"),
      bytes: value.length,
      truncated,
    };
  }
  if (typeof value === "string") {
    if (value.length <= TEXT_VALUE_MAX_CHARS) return value;
    clipped.values = true;
    return cutText(value);
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  // JSON columns arrive parsed: cut like text when their text is long.
  if (typeof value === "object") {
    const json = JSON.stringify(value);
    if (json.length <= TEXT_VALUE_MAX_CHARS) return value as Record<string, unknown>;
    clipped.values = true;
    return cutText(json);
  }
  return String(value);
}

export interface QueryPayload {
  engine: Engine;
  version: string;
  columns: string[];
  rows: Cell[][];
  row_count: number;
  truncated: boolean;
  /** Why rows are missing: past `MAX_ROWS`, or past `MAX_RESPONSE_BYTES`. */
  truncated_by?: "rows" | "size";
  values_cut?: true;
  warnings?: Warning[];
}

const byteLength = (s: string) => Buffer.byteLength(s, "utf8");

/** Rows (objects in column order) → the reply, cut to `MAX_ROWS` then to `MAX_RESPONSE_BYTES`. */
function buildPayload(
  engine: Engine,
  version: string,
  records: Record<string, unknown>[],
  warnings: Warning[],
): QueryPayload {
  // Bun.SQL reports no column metadata: names come from the first row. A JS
  // object lists integer-like keys first, so a column named `1` leads; each
  // value still sits under its own name.
  const columns = records.length > 0 ? Object.keys(records[0]!) : [];
  const clipped = { values: false };
  const overRows = records.length > MAX_ROWS;
  const rows = records.slice(0, MAX_ROWS).map((r) => columns.map((c) => toCell(r[c], clipped)));
  const payload = (kept: Cell[][], by: QueryPayload["truncated_by"]): QueryPayload => ({
    engine,
    version,
    columns,
    rows: kept,
    row_count: kept.length,
    truncated: by !== undefined,
    ...(by ? { truncated_by: by } : {}),
    ...(clipped.values ? { values_cut: true as const } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  });
  const full = payload(rows, overRows ? "rows" : undefined);
  if (byteLength(JSON.stringify(full)) <= MAX_RESPONSE_BYTES) return full;
  // Largest prefix that fits, by bisection on the serialized size.
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLength(JSON.stringify(payload(rows.slice(0, mid), "size"))) <= MAX_RESPONSE_BYTES) {
      lo = mid;
    } else hi = mid - 1;
  }
  const cut = payload(rows.slice(0, lo), "size");
  if (lo === 0) {
    cut.warnings = [
      ...(cut.warnings ?? []),
      {
        code: "first_row_too_large",
        message: `the first row alone exceeds ${MAX_RESPONSE_BYTES / 1024} KiB: select fewer columns, or shorten them (LEFT, SUBSTRING)`,
      },
    ];
  }
  return cut;
}

// ─────────────────────────────── sessions ─────────────────────────────

/** An error number both engines share, that this server reads. */
const ER_DUP_FIELDNAME = 1060;

/**
 * What differs from one engine to the other, past the statement's reading
 * (shared, as both read the same syntax): the client's adapter, the servers
 * read for, the session's time limit, and how the engine is named in messages.
 */
interface Dialect {
  /** The engine as messages name it: `MySQL error 1045`, `MariaDB rolled it back`. */
  label: string;
  /** Bun.SQL's adapter. Either opens a session on the other engine's server (verified): VERSION() tells them apart. */
  adapter: "mysql" | "mariadb";
  /**
   * Why a server is not one this engine reads, or null: from VERSION(), and
   * from whether the server ran MariaDB's own executable comment, which
   * tells MariaDB whatever version it names itself with (`--version`), and
   * whether it ran the one for 11.4 (`series`), which tells an older one.
   */
  versionRefusal: (version: string, mariadb: boolean, series: boolean) => string | null;
  /**
   * The limit the server applies itself, set on every session. MySQL's
   * covers a SELECT only; MariaDB's covers every statement, SHOW and writes
   * included (verified on 11.4): the KILL QUERY at 30.5 s is then a fallback.
   */
  timeLimit: string;
  /** The error a statement stopped by that limit gets. */
  timeLimitErrno: number;
  /** Global privileges the write tool accepts beside WRITE_TOOL_GLOBAL_PRIVILEGES. */
  readingGlobalPrivileges: readonly string[];
  /** What a failed TLS verification may also mean on this engine, or "". */
  certificateHint: string;
  /** Which sign-in methods Bun's client lacks here, and which one to ask for. */
  authentication: { unsupported: string; advised: string };
  /** What the read tool refuses on this engine only, by the statement's first words. */
  readRefusal?: (first: string, second?: string) => void;
  /** Why the write tool creates no stored program on this engine. */
  routineReason: string;
  /** The forms the write tool runs on this engine, as its refusal lists them. */
  writeForms: string;
  /**
   * What the write tool refuses on this engine only, among its forms: one the
   * server does not run, with what to write instead. `main` is the statement
   * a WITH leads.
   */
  writeRefusal?: (code: string, main?: string) => void;
  /** A line of SHOW GRANTS that grants nothing, left out of the account check. */
  grantNotice?: RegExp;
}

/** Engines that answer in MySQL's protocol and name themselves in VERSION(). */
const OTHER_ENGINE_RE = /tidb|vitess|oceanbase|singlestore|memsql/i;
/** MySQL series this adapter was verified on; a distribution suffix may follow. */
const SUPPORTED_VERSION_RE = /^8\.[04]\.\d+(?:-[A-Za-z0-9._-]+)?$/;
/** MariaDB names itself after the version number: `11.4.14-MariaDB-ubu2404`. */
const MARIADB_VERSION_RE = /^(\d+)\.(\d+)\.\d+-MariaDB(?:-\S*)?$/;

const DIALECTS: Record<MysqlEngine, Dialect> = {
  mysql: {
    label: "MySQL",
    adapter: "mysql",
    versionRefusal: (version, mariadb) => {
      if (mariadb || /mariadb/i.test(version)) {
        return "this server is MariaDB: choose the MariaDB engine";
      }
      if (OTHER_ENGINE_RE.test(version)) {
        return `this server is not MySQL (${version}): the MySQL engine reads MySQL 8.0 and 8.4 only`;
      }
      if (!SUPPORTED_VERSION_RE.test(version)) {
        return `MySQL ${version} is not a supported series: the MySQL engine reads MySQL 8.0 and 8.4 only`;
      }
      return null;
    },
    timeLimit: `max_execution_time = ${QUERY_TIMEOUT_MS}`,
    timeLimitErrno: 3024,
    readingGlobalPrivileges: [],
    certificateHint: "",
    authentication: {
      unsupported: "only caching_sha2_password and mysql_native_password are",
      advised: "caching_sha2_password",
    },
    routineReason: notPreparedReason("MySQL"),
    writeForms: writeFormsText(WITH_WRITES_TEXT, ""),
    writeRefusal: (code) => {
      if (ALTER_VIEW_FORM.test(code)) {
        throw new Refusal(
          `ALTER VIEW is refused by the write tool on MySQL: ${notPreparedReason("MySQL")}: redefine the view with CREATE OR REPLACE VIEW`,
        );
      }
    },
  },
  mariadb: {
    label: "MariaDB",
    adapter: "mariadb",
    versionRefusal: (version, mariadb, series) => {
      if (!mariadb) {
        return OTHER_ENGINE_RE.test(version) || /mariadb/i.test(version)
          ? `this server is not MariaDB (${version}): the MariaDB engine reads MariaDB 11.4 and later only`
          : `this server is not MariaDB (${version}): choose the MySQL engine`;
      }
      // MariaDB runs `/*M!110400 … */` from 11.4 on, whatever VERSION() says.
      if (!series) {
        return `this MariaDB server is older than 11.4, whatever version it names itself with (${version}): the MariaDB engine reads MariaDB 11.4 and later only`;
      }
      // A version that does not name MariaDB was given by the server's configuration (`--version`).
      if (!/mariadb/i.test(version)) {
        return `this MariaDB server names its version ${version}, which does not tell its series: the MariaDB engine reads MariaDB 11.4 and later only`;
      }
      const m = MARIADB_VERSION_RE.exec(version);
      const [major, minor] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
      if (major < 11 || (major === 11 && minor < 4)) {
        return `MariaDB ${version} is not a supported series: the MariaDB engine reads MariaDB 11.4 and later only`;
      }
      return null;
    },
    // Seconds; error 1969 (verified on 11.4). A quarter second past the write tool's lock
    // waits (30 s), so a lock wait ends with its own error (1205) rather than this one, and
    // still before the KILL QUERY at 30.5 s.
    timeLimit: `max_statement_time = ${QUERY_TIMEOUT_MS / 1000 + 0.25}`,
    timeLimitErrno: 1969,
    // REPLICATION CLIENT, as MariaDB 10.5 and later name it.
    readingGlobalPrivileges: ["BINLOG MONITOR"],
    certificateHint:
      " MariaDB 11.4 and later make up a self-signed certificate (MariaDB Server) when the server is given none, which no client can verify: configure the server with a certificate for its name, signed by a certificate authority, and give that authority's certificate in the connection.",
    authentication: { unsupported: "ed25519 and PARSEC are not", advised: "mysql_native_password" },
    readRefusal: mariadbReadRefusal,
    // MariaDB prepares one (verified on 11.4).
    routineReason:
      "its body holds statements this tool never reads, which run with no check of its own, and may run with its definer's rights",
    writeForms: writeFormsText("", ALTER_VIEW_TEXT),
    writeRefusal: (_code, main) => {
      if (main === "UPDATE" || main === "DELETE") {
        throw new Refusal(
          "a WITH that leads an UPDATE or a DELETE is refused by the write tool on MariaDB, which does not accept that form: write the common table expression as a subquery or a derived table in the UPDATE or the DELETE",
        );
      }
    },
    // The account's default role, after the grants the role's lines already expand (verified on 11.4).
    grantNotice: /^SET DEFAULT ROLE\s/i,
  },
};

/** Failures of the TLS handshake carry an OpenSSL-style verification code. */
const CERT_CODE_RE = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|HOSTNAME|ALTNAME|ISSUER/;

/**
 * What the session runner asks of an engine, past what every engine shares
 * (the relay, the limits, cancellation and the session's end): MySQL and
 * MariaDB answer from DIALECTS and this file's session functions, PostgreSQL
 * from `postgresql.ts`.
 */
interface EngineSession {
  /** The engine as messages name it: `MySQL error 1045`, `PostgreSQL error 57014`. */
  label: string;
  /** Bun.SQL's adapter. */
  adapter: "mysql" | "mariadb" | "postgres";
  /**
   * The session's checks before the agent's statement: the server, the
   * settings that change the reading, `setUp`, then the account. Throws an
   * UnsupportedSession refusal; returns the warnings the tool passes on.
   */
  open(
    conn: Reserved,
    tool: ToolKind,
    setUp: readonly string[],
  ): Promise<{ connectionId: string; version: string; warnings: Warning[] }>;
  /** Stops the statement of `connectionId` from a second session; true when the server took it. */
  stop(killer: SQL, connectionId: string): Promise<boolean>;
  /** The server stopped the statement at its own time limit. */
  isTimeLimit(e: SqlError): boolean;
  /** What a self-signed certificate may mean on this engine, or "". */
  certificateHint: string;
  /** A connection failure this engine's adapter reports in its own words, in plain words; or null. */
  connectHint(e: SqlError): string | null;
  /** The read tool's run of `sql`, once the engine's reading accepts it, with that reading's warnings. */
  read(sql: string): ToolRun & { warnings: Warning[] };
  /** The write tool's run of `sql`, once the engine's reading accepts it. */
  write(sql: string): ToolRun;
  /** What a write stopped at the limit may still have kept, after "rolled it back", or "". */
  rollbackCaveat: string;
}

/** What a tool gives the session runner for one statement, past its kind and its size message. */
type ToolRun = Pick<StatementRun, "setUp" | "execute" | "failure">;

/** The server speaks no TLS and the connection asks for it. */
const noTls = (cfg: SqlConfig) =>
  `the server at ${cfg.host}:${cfg.port} does not offer TLS: ${
    cfg.ssh
      ? "this connection asks for it (a certificate name or authority is filled in) and never falls back to clear text. Leave both empty to rely on the SSH tunnel alone"
      : "a direct connection is always encrypted and never falls back to clear text"
  }`;

function engineSession(cfg: SqlConfig): EngineSession {
  if (cfg.engine === "postgresql") {
    return {
      label: pg.LABEL,
      adapter: "postgres",
      open: (conn, tool, setUp) => pg.openPgSession(conn, tool, setUp, cfg.schema),
      stop: pg.cancelPgStatement,
      isTimeLimit: pg.isPgTimeLimit,
      certificateHint: "",
      connectHint: (e) => (pg.isPgWithoutTls(e) ? noTls(cfg) : null),
      read(sql) {
        const plan = pg.planPgRead(sql);
        return {
          setUp: pg.PG_READ_SET_UP,
          execute: (session) => pg.runPgRead(session, plan),
          failure: pg.pgReadFailure,
          warnings: [],
        };
      },
      write(sql) {
        const statement = pg.planPgWrite(sql);
        return {
          setUp: pg.PG_WRITE_SET_UP,
          execute: (session) => sendStatement(session, statement),
          failure: pg.pgWriteFailure,
        };
      },
      rollbackCaveat: "",
    };
  }
  const engine = cfg.engine;
  const dialect = DIALECTS[engine];
  return {
    label: dialect.label,
    adapter: dialect.adapter,
    async open(conn, tool, setUp) {
      const { connectionId, version } = await openSession(conn, tool, engine);
      for (const statement of setUp) await conn.unsafe(statement);
      const account = await accountCheck(conn, tool, engine);
      // The write tool does not pass the account's warning on: it was given to write.
      return { connectionId, version, warnings: account && tool === "read" ? [account] : [] };
    },
    // KILL QUERY: the only way to stop a MySQL statement its own limit does not cover,
    // and MariaDB's fallback.
    async stop(killer, connectionId) {
      await killer.unsafe(`KILL QUERY ${connectionId}`);
      return true;
    },
    isTimeLimit: (e) => e.errno === dialect.timeLimitErrno,
    certificateHint: dialect.certificateHint,
    connectHint(e) {
      // Bun 1.4.2 speaks mysql_native_password and caching_sha2_password only:
      // MariaDB's ed25519 and PARSEC end here (verified on 11.4 and 11.8).
      if (e.code === "ERR_MYSQL_UNSUPPORTED_AUTH_PLUGIN") {
        return `the database account signs in with an authentication method this client does not support (${dialect.authentication.unsupported}): ask the database administrator for an account that signs in with ${dialect.authentication.advised}`;
      }
      // What a server without TLS looks like to Bun: the handshake ends before any byte is sent.
      // A credential the server refused carries its errno (1045): never read as missing TLS.
      if (e.code === "ERR_MYSQL_AUTHENTICATION_FAILED" && !e.errno) {
        return cfg.tls ? noTls(cfg) : null;
      }
      return null;
    },
    read(sql) {
      const plan = planStatement(sql, engine);
      const statement = plan.kind === "derived" ? derivedStatement(plan.text) : plan.text;
      return {
        setUp: [
          // REPEATABLE READ: under SERIALIZABLE, InnoDB turns every SELECT into a locking read.
          `SET SESSION ${sessionSettings(dialect)}, transaction_isolation = 'REPEATABLE-READ'`,
          "START TRANSACTION READ ONLY",
        ],
        execute: (session) => sendStatement(session, statement),
        failure: (err, labelled) => statementFailure(err, plan, labelled),
        warnings: plan.warnings,
      };
    },
    write(sql) {
      const statement = planWrite(sql, engine);
      return {
        setUp: [
          // autocommit: a server whose default is off would roll the statement back at the end.
          `SET SESSION ${sessionSettings(dialect)}, autocommit = 1, innodb_lock_wait_timeout = ${LOCK_WAIT_S}, lock_wait_timeout = ${LOCK_WAIT_S}`,
        ],
        execute: (session) => sendStatement(session, statement),
        failure: writeFailure,
      };
    },
    rollbackCaveat:
      " (a table that is not transactional, MyISAM for one, keeps the rows already changed)",
  };
}

/** A failure before the session existed, in plain words. */
function connectFailure(err: unknown, cfg: SqlConfig, relay: Relay, engine: EngineSession): Error {
  if (relay.failure) return relay.failure;
  const e = asSqlError(err);
  if (e.code && CERT_CODE_RE.test(e.code)) {
    return new Error(
      `the server's TLS certificate was refused (${e.code}): it is not signed by ${
        cfg.tls?.ca ? "the connection's certificate authority" : "a public certificate authority"
      }, or it has expired. Verification is never turned off.${
        e.code === "DEPTH_ZERO_SELF_SIGNED_CERT" ? engine.certificateHint : ""
      }`,
    );
  }
  const hint = engine.connectHint(e);
  if (hint) return new Error(hint);
  // Bun rejects a certificate issued for another name with an empty message.
  if (cfg.tls && !e.code && !e.message) {
    return new Error(
      `the server's TLS certificate was refused: it is not valid for the name ${cfg.tls?.serverName}. Verification is never turned off.`,
    );
  }
  return new Error(`could not open a session: ${describeSqlError(e, engine)}`);
}

/** A failure of the agent's statement, in plain words. */
function statementFailure(
  err: unknown,
  plan: StatementPlan,
  dialect: { label: string },
): StatementFailure {
  const e = asSqlError(err);
  if (e.errno === ER_DUP_FIELDNAME && plan.kind === "derived") {
    return new StatementFailure(
      `${describeSqlError(e, dialect)}. Two columns share a name; give each a distinct alias (for example \`a.id AS a_id, b.id AS b_id\`).`,
    );
  }
  return new StatementFailure(describeSqlError(e, dialect));
}

export interface Deps {
  /** The integration's env; `process.env` when omitted. */
  env?: NodeJS.ProcessEnv;
  /** Offers `sql_execute`. Set by the tests alone: see the write tool in the header. */
  writeTool?: boolean;
  /** Test hook: the Bun version the startup check reads. */
  bunVersion?: string;
  /** Test hook: told the relay socket's path while a call holds it open. */
  onRelay?: (path: string) => void;
  /** Aborted when the client cancels the call (`notifications/cancelled`). */
  signal?: AbortSignal;
  /** Test hook: receives the call's log line instead of stderr. */
  log?: (line: string) => void;
}

/** The client cancelled the call; it gets no response. */
class CallCancelled extends Error {}

function newClient(cfg: SqlConfig, relay: Relay, engine: EngineSession): SQL {
  return new SQL({
    adapter: engine.adapter,
    // The socket carries the bytes; `hostname` and `serverName` are the name the
    // certificate is checked against. Bun never resolves either.
    path: relay.path,
    hostname: cfg.host,
    username: cfg.user,
    password: cfg.password,
    database: cfg.database,
    max: 1,
    connectionTimeout: CONNECT_TIMEOUT_S,
    ...(cfg.tls
      ? {
          tls: {
            serverName: cfg.tls.serverName,
            rejectUnauthorized: true,
            ...(cfg.tls.ca ? { ca: cfg.tls.ca } : {}),
          },
        }
      : // Inside the SSH tunnel MySQL 8 sends the password encrypted with a key it hands over.
        { tls: false, allowPublicKeyRetrieval: true }),
  });
}

/**
 * The engine's stop (KILL QUERY, pg_cancel_backend) on a second connection,
 * through the same relay and so the same CONNECT route: closing the socket
 * does not stop a statement on the server.
 */
async function killQuery(
  cfg: SqlConfig,
  relay: Relay,
  engine: EngineSession,
  connectionId: string,
  log: ((line: string) => void) | undefined,
): Promise<boolean> {
  const killer = newClient(cfg, relay, engine);
  // Bounded like the statement it stops: a second session that does not open
  // in time is given up, never waited on for Bun's own connect deadline.
  let lateTimer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    lateTimer = setTimeout(() => resolve("late"), KILL_SETTLE_MS);
  });
  try {
    const killed = engine.stop(killer, connectionId).then((ok) => (ok ? "killed" : "missed"));
    const outcome = await Promise.race([killed, late]);
    if (outcome !== "killed") {
      const message =
        outcome === "late"
          ? `no answer within ${KILL_SETTLE_MS / 1000} s`
          : "the server did not signal the statement";
      logLine({ op: "kill-failed", message }, log);
      return false;
    }
    return true;
  } catch (err) {
    logLine({ op: "kill-failed", message: describeSqlError(asSqlError(err), engine) }, log);
    return false;
  } finally {
    clearTimeout(lateTimer);
    // Not awaited: a session still opening is let go when the relay closes.
    void killer.close({ timeout: 0 }).catch(() => {});
  }
}

/**
 * Privileges that let an account write, or act beyond reading: the read tool's
 * warning names them, and the write tool refuses them on MySQL's own schema.
 * `SHOW GRANTS` lists dynamic privileges too (BACKUP_ADMIN and the like); they
 * are not counted here, as they are only granted on every database, where the
 * write tool accepts nothing beyond WRITE_TOOL_GLOBAL_PRIVILEGES.
 */
const WRITE_PRIVILEGES = new Set([
  "ALL",
  "ALL PRIVILEGES",
  "ALTER",
  "ALTER ROUTINE",
  "CREATE",
  "CREATE ROLE",
  "CREATE ROUTINE",
  "CREATE TABLESPACE",
  "CREATE TEMPORARY TABLES",
  "CREATE USER",
  "CREATE VIEW",
  "DELETE",
  "DROP",
  "DROP ROLE",
  "EVENT",
  // A stored routine runs with its definer's rights, which may write.
  "EXECUTE",
  "INDEX",
  "INSERT",
  "LOCK TABLES",
  "RELOAD",
  "SHUTDOWN",
  "SUPER",
  "TRIGGER",
  "UPDATE",
  // MariaDB's own (10.5 and later): SUPER's parts, and the deletion of a system-versioned table's history.
  "BINLOG ADMIN",
  "BINLOG REPLAY",
  "CONNECTION ADMIN",
  "DELETE HISTORY",
  "FEDERATED ADMIN",
  "READ_ONLY ADMIN",
  "REPLICATION MASTER ADMIN",
  "REPLICATION SLAVE ADMIN",
  "SET USER",
]);

/** `a (x, y), b` → `["a (x, y)", "b"]`: commas inside a column list do not split. */
function splitPrivileges(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return parts;
}

/** Each privilege of an account's grants, as `SHOW GRANTS` prints them, with what it is granted on. */
function grantedPrivileges(grants: readonly string[]): Array<{ name: string; on: string }> {
  const found: Array<{ name: string; on: string }> = [];
  for (const line of grants) {
    // A role granted to the account (`GRANT \`r\`@\`%\` TO …`) has no ON.
    const m = /^GRANT\s+(.+?)\s+ON\s+(?:(?:TABLE|PROCEDURE|FUNCTION)\s+)?(\S+)/i.exec(line);
    if (m && !m[1]!.startsWith("`")) {
      for (const part of splitPrivileges(m[1]!)) {
        const name = part
          .replace(/\(.*\)/s, "")
          .trim()
          .replace(/\s+/g, " ")
          .toUpperCase();
        found.push({ name: name === "ALL" ? "ALL PRIVILEGES" : name, on: m[2]! });
      }
    }
  }
  return found;
}

/** The write privileges among an account's grants, as `SHOW GRANTS` prints them. */
export function writePrivileges(grants: readonly string[]): string[] {
  const found = new Set<string>();
  for (const { name } of grantedPrivileges(grants)) if (WRITE_PRIVILEGES.has(name)) found.add(name);
  return [...found].sort();
}

/**
 * Global privileges the write tool accepts: reading, and the server's
 * replication state. Any other on every database, static or dynamic
 * (SET_ANY_DEFINER, SYSTEM_VARIABLES_ADMIN and the like), refuses the account.
 * PROCESS is refused before, for both tools.
 */
const WRITE_TOOL_GLOBAL_PRIVILEGES = new Set([
  "USAGE",
  "SELECT",
  "SHOW VIEW",
  "SHOW DATABASES",
  "REPLICATION CLIENT",
]);

/**
 * Whether a grant's target, as `SHOW GRANTS` prints it, is in MySQL's own
 * schema, where accounts and privileges are kept: `mysql`.* or one of its
 * tables or routines, or a database pattern that matches it (`%` and `_` read
 * as wildcards even where partial_revokes makes them literal). A target this
 * reading does not parse counts as one: it fails closed.
 */
function inMysqlSchema(on: string): boolean {
  const literal = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quoted = /^`((?:[^`]|``)*)`/.exec(on)?.[1]?.replace(/``/g, "`");
  if (quoted === undefined && !on.includes(".")) return true;
  const db = quoted ?? on.slice(0, on.indexOf("."));
  let pattern = "";
  for (let i = 0; i < db.length; i++) {
    const c = db[i]!;
    if (c === "\\" && i + 1 < db.length) pattern += literal(db[++i]!);
    else if (c === "%") pattern += ".*";
    else if (c === "_") pattern += ".";
    else pattern += literal(c);
  }
  return new RegExp(`^${pattern}$`, "is").test("mysql");
}

/** What a refusal of the account recommends instead, per tool. */
const ACCOUNT_ADVICE: Record<ToolKind, string> = {
  read: "Use a dedicated read-only account: SELECT and SHOW VIEW on the database, without FILE or PROCESS.",
  write:
    "Use a dedicated account whose writes are limited to the database the agent works on (GRANT ... ON that_database.*), without FILE or PROCESS.",
};

/**
 * The check of an account before any statement of the agent runs, from the
 * lines of `SHOW GRANTS` (active roles expanded), or null when it failed. A
 * refusal for an account with FILE, which writes files on the database server
 * whatever the statement looks like (ALL PRIVILEGES on `*.*` includes it), with
 * PROCESS, which shows every session's statements, and for privileges it
 * cannot read: it fails closed. For the write tool, a
 * refusal as well for an account that can act beyond one database: a global
 * privilege other than reading, or a write privilege on MySQL's own schema.
 * Otherwise the warning for an account that can write, or none, which the
 * write tool does not pass on.
 */
export function checkGrants(
  grants: readonly unknown[] | null,
  tool: ToolKind,
  engine: MysqlEngine,
): { refusal: string } | { warning: Warning | null } {
  const notice = DIALECTS[engine].grantNotice;
  if (notice && grants !== null) {
    grants = grants.filter((g) => !(typeof g === "string" && notice.test(g)));
  }
  const readable =
    grants !== null &&
    grants.length > 0 &&
    // With partial_revokes, REVOKE lines follow: they only take rights away.
    grants.every((g): g is string => typeof g === "string" && /^(?:GRANT|REVOKE)\s/i.test(g));
  if (!readable) {
    return {
      refusal: `the account's privileges could not be read (SHOW GRANTS ${grants === null ? "failed" : "gave an unreadable answer"}), and the ${tool} tool refuses an account it cannot check. ${ACCOUNT_ADVICE[tool]}`,
    };
  }
  const lines = grants as readonly string[];
  const granted = grantedPrivileges(lines);
  const file = granted.some(
    ({ name, on }) => name === "FILE" || (name === "ALL PRIVILEGES" && on === "*.*"),
  );
  if (file) {
    return {
      refusal: `this database account has the FILE privilege: it can read and write files on the database server, which the ${tool} tool refuses. ${ACCOUNT_ADVICE[tool]}`,
    };
  }
  if (granted.some(({ name }) => name === "PROCESS")) {
    // Without PROCESS, MySQL shows an account its own sessions only.
    return {
      refusal: `this database account has the PROCESS privilege: it sees the statements every session of the server runs, with their values, which the ${tool} tool refuses. ${ACCOUNT_ADVICE[tool]}`,
    };
  }
  if (tool === "write") {
    // Writing to the server's own tables changes accounts and privileges, the connection's
    // included; a global privilege beyond reading acts on every database, or as another account.
    const dialect = DIALECTS[engine];
    const reading = new Set([...WRITE_TOOL_GLOBAL_PRIVILEGES, ...dialect.readingGlobalPrivileges]);
    const beyond = granted
      .filter(({ name, on }) =>
        on === "*.*" ? !reading.has(name) : WRITE_PRIVILEGES.has(name) && inMysqlSchema(on),
      )
      .map(({ name, on }) => `${name} ON ${on}`);
    if (beyond.length > 0) {
      const readingList = [...reading].filter((p) => p !== "USAGE").join(", ");
      return {
        refusal: `this database account can write beyond one database (${[...new Set(beyond)].join(", ")}): it holds a privilege on every database other than reading (${readingList}), or writes to ${dialect.label}'s own schema, where accounts and privileges are kept, which the write tool refuses. ${ACCOUNT_ADVICE.write}`,
      };
    }
  }
  const privileges = writePrivileges(lines);
  if (privileges.length === 0) return { warning: null };
  return {
    warning: {
      code: "account_not_read_only",
      privileges,
      message: `this database account is not read-only (${privileges.join(", ")}). The read tool refuses writes, but only an account limited to reading guarantees that nothing is written: ask the database administrator for an account with SELECT only.`,
    },
  };
}

/**
 * Reads the account's grants on the open session and applies checkGrants:
 * `SHOW GRANTS` with no FOR lists them with the active roles expanded
 * (verified on MySQL 8.4; on MariaDB 11.4 and 11.8, nested roles and the
 * grants to PUBLIC as well). Throws the refusal; returns the warning.
 */
export async function accountCheck(
  session: Pick<Reserved, "unsafe">,
  tool: ToolKind,
  engine: MysqlEngine,
): Promise<Warning | null> {
  let grants: unknown[] | null;
  let failure = "";
  try {
    const rows = (await session.unsafe("SHOW GRANTS")) as Record<string, unknown>[];
    grants = rows.map((r) => Object.values(r)[0]);
  } catch (err) {
    grants = null;
    failure = ` (${describeSqlError(asSqlError(err), DIALECTS[engine])})`;
  }
  const verdict = checkGrants(grants, tool, engine);
  if ("refusal" in verdict) throw new UnsupportedSession(verdict.refusal + failure);
  return verdict.warning;
}

/** Opening the session took longer than SESSION_OPEN_TIMEOUT_MS. */
class OpenTimeout extends Error {}

/**
 * Character sets in which the lexer's reading holds: ASCII-compatible, and no
 * multibyte character can take in the quote or backslash byte that follows it
 * (in gbk, big5, sjis and cp932 the last byte of a UTF-8 character and a
 * backtick after it can read as one character).
 */
const CLIENT_CHARSETS = new Set(["utf8mb4", "utf8mb3", "utf8", "latin1", "ascii"]);

/**
 * sql_mode flags that change how the server reads a statement, dropped from
 * every session before the statement is sent, so the server reads it as
 * barrier one does, in the default mode (verified on MySQL 8.4 and MariaDB
 * 11.4 and 11.8): ANSI_QUOTES makes `"…"` a name, PIPES_AS_CONCAT makes `||`
 * a concatenation, IGNORE_SPACE and HIGH_NOT_PRECEDENCE change how a name or
 * NOT binds, NO_BACKSLASH_ESCAPES how a string ends, EMPTY_STRING_IS_NULL what
 * '' is, and MSSQL reads `[…]` as a quoted name. The combined modes and
 * MariaDB's dialects go with them, as the server lists them beside the flags
 * they set. Every other flag, the strict ones first, is the client's and kept.
 */
const READING_SQL_MODES = new Set([
  "ANSI",
  "ANSI_QUOTES",
  "PIPES_AS_CONCAT",
  "IGNORE_SPACE",
  "HIGH_NOT_PRECEDENCE",
  "NO_BACKSLASH_ESCAPES",
  "EMPTY_STRING_IS_NULL",
  "MSSQL",
  "ORACLE",
  "DB2",
  "POSTGRESQL",
  "MAXDB",
  "MYSQL323",
  "MYSQL40",
]);

/** A session's sql_mode without the flags that change the reading, or null when it is no list of flags. */
export function readableSqlMode(mode: string): string | null {
  const flags = mode === "" ? [] : mode.split(",");
  if (!flags.every((flag) => /^[A-Z0-9_]+$/.test(flag))) return null;
  return flags.filter((flag) => !READING_SQL_MODES.has(flag)).join(",");
}

/**
 * The session's checks before the statement: the server's version and the
 * client's character set, then a sql_mode the server reads statements in as
 * this tool does, set and read back. Fails closed: a sql_mode that cannot be
 * read, set or confirmed refuses the call.
 */
export async function openSession(
  conn: SessionConnection,
  tool: ToolKind,
  engine: MysqlEngine,
): Promise<{ connectionId: string; version: string }> {
  const [info] = (await conn.unsafe(
    // MariaDB runs its executable comments, MySQL skips them, whatever VERSION() says:
    // the first from MariaDB 10.0, the second from 11.4, the oldest series read here.
    "SELECT CONNECTION_ID() AS id, VERSION() AS version, @@character_set_client AS charset, @@SESSION.sql_mode AS sql_mode, 0 /*M!100000 + 1 */ AS mariadb, 0 /*M!110400 + 1 */ AS series",
  )) as Array<{
    id: unknown;
    version: unknown;
    charset: unknown;
    sql_mode: unknown;
    mariadb: unknown;
    series: unknown;
  }>;
  const connectionId = String(info?.id);
  if (!/^\d+$/.test(connectionId)) throw new Error("the server reported no connection id");
  const version = String(info?.version);
  const refusal = sessionRefusal(
    {
      version,
      charset: String(info?.charset),
      mariadb: Number(info?.mariadb) === 1,
      series: Number(info?.series) === 1,
    },
    tool,
    engine,
  );
  if (refusal) throw new UnsupportedSession(refusal);
  const refused = (why: string) =>
    new UnsupportedSession(
      `the ${tool} tool reads statements in the server's standard mode, and the session's sql_mode ${why}: the call is refused rather than read differently by the server`,
    );
  const mode = String(info?.sql_mode);
  const kept = readableSqlMode(mode);
  if (kept === null) throw refused(`is no list of flags (${mode})`);
  try {
    await conn.unsafe(`SET SESSION sql_mode = '${kept}'`);
  } catch (err) {
    throw refused(`could not be set (${err instanceof Error ? err.message : String(err)})`);
  }
  let after: string;
  try {
    const [row] = (await conn.unsafe("SELECT @@SESSION.sql_mode AS sql_mode")) as Array<{
      sql_mode: unknown;
    }>;
    after = String(row?.sql_mode);
  } catch {
    throw refused("could not be read back");
  }
  if (readableSqlMode(after) !== after) throw refused(`still reads ${after}`);
  return { connectionId, version };
}

/**
 * Why the engine does not read for a session, from its VERSION(), whether it
 * ran MariaDB's executable comment, and its character_set_client, or null:
 * each engine reads its own servers only.
 */
export function sessionRefusal(
  server: { version: string; charset: string; mariadb: boolean; series: boolean },
  tool: ToolKind,
  engine: MysqlEngine,
): string | null {
  const { version, charset } = server;
  const refusal = DIALECTS[engine].versionRefusal(version, server.mariadb, server.series);
  if (refusal) return refusal;
  if (!CLIENT_CHARSETS.has(charset)) {
    return `the server reads statements in the character set ${charset} (character_set_client, set by the server's configuration), in which the ${tool} tool cannot tell strings from code: supported are ${[...CLIENT_CHARSETS].join(", ")}. Ask the database administrator to leave the client's character set alone (no init_connect or skip-character-set-client-handshake changing it).`;
  }
  return null;
}

/** What the session runner takes from a tool. */
interface StatementRun {
  tool: ToolKind;
  /**
   * Fixed statements, sent in the text protocol once the server is checked and
   * before the account is: the session's settings, and the read tool's transaction.
   */
  setUp: readonly string[];
  /**
   * Sends the agent's statement on the open session (barrier two: always the
   * prepared form, `sendStatement`) and returns what it answered.
   */
  execute: (session: Reserved) => Promise<Record<string, unknown>[]>;
  /** The server's error on the statement, in plain words. */
  failure: (err: unknown, engine: { label: string }) => StatementFailure;
  /** What the agent is told when the call received more than MAX_RECEIVED_BYTES. */
  tooLarge: string;
}

/**
 * What Bun.SQL reports on the rows of a statement that writes (verified on
 * 1.4.2): `affectedRows` on MySQL and MariaDB, null on PostgreSQL, where
 * `count` is the command tag's.
 */
interface WriteMetadata {
  affectedRows: number | null;
  lastInsertRowid: number | bigint | string | null;
  count: number | null;
}

/** What the server answered, and on what. */
interface StatementResult {
  engine: Engine;
  version: string;
  records: Record<string, unknown>[] & Partial<WriteMetadata>;
  /** The session's warnings: the account's for the read tool, and PostgreSQL's schema open to every role. */
  warnings: Warning[];
  /** The limit hit as the statement returned (an interrupted SLEEP returns early). */
  timedOut: boolean;
}

/**
 * The statement passed QUERY_TIMEOUT_MS and was stopped. `confirmed`: the
 * server answered it with an error, its own limit's or once the KILL QUERY was
 * sent; otherwise the call stopped waiting without a word from the server.
 */
class StatementTimeout extends Error {
  constructor(
    readonly confirmed: boolean,
    label: string,
  ) {
    super(
      confirmed
        ? `the statement was stopped after ${QUERY_TIMEOUT_MS / 1000} s, the limit per statement`
        : `the statement passed ${QUERY_TIMEOUT_MS / 1000} s, the limit per statement, and ${label} did not confirm that it stopped: it may keep running on the server until it ends`,
    );
  }
}

/**
 * Settings of every session: the limit the server applies itself (see
 * Dialect.timeLimit), and UTC, so a TIMESTAMP reaches Bun as the instant the
 * reply writes in ISO 8601 with Z, and one the write tool is given is taken as
 * UTC too.
 */
const sessionSettings = (dialect: Dialect) => `${dialect.timeLimit}, time_zone = '+00:00'`;

/**
 * One statement of the agent on a fresh session, for either tool: the relay,
 * the session's opening (server check, `run.setUp`, account check), barrier
 * two, the 30 s limit with its KILL QUERY, the 16 MiB cap, cancellation, and
 * the session's end.
 */
async function runStatement(
  run: StatementRun,
  cfg: SqlConfig,
  engine: EngineSession,
  deps: Deps,
): Promise<StatementResult> {
  const { signal } = deps;
  if (signal?.aborted) throw new CallCancelled();
  // Cancellation holds from here, session opening included; the statement
  // phase swaps in its own handler, which stops the statement first.
  const cancelled = rejection<CallCancelled>();
  let whenAborted = () => cancelled.reject(new CallCancelled());
  const onAbort = () => whenAborted();
  signal?.addEventListener("abort", onAbort, { once: true });

  let relay: Relay;
  try {
    relay = await openRelay(cfg);
  } catch (err) {
    signal?.removeEventListener("abort", onAbort);
    throw err;
  }
  const client = newClient(cfg, relay, engine);
  let conn: Reserved | undefined;
  // The session is open and set up; until then it is dropped, never reused.
  let sessionReady = false;
  // False while a statement is out: a session still busy is dropped, not rolled back.
  let statementSettled = true;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    deps.onRelay?.(relay.path);
    const opening = (async () => {
      conn = await client.reserve();
      return { session: conn, ...(await engine.open(conn, run.tool, run.setUp)) };
    })();
    opening.catch(() => {});
    const deadline = rejection<OpenTimeout>();
    const ceiling = cfg.ssh ? TUNNEL_OPEN_TIMEOUT_MS : SESSION_OPEN_TIMEOUT_MS;
    openTimer = setTimeout(
      () =>
        deadline.reject(
          new OpenTimeout(`the database server did not open a session within ${ceiling / 1000} s`),
        ),
      ceiling,
    );
    let opened: Awaited<typeof opening>;
    try {
      opened = await Promise.race([opening, relay.failed, cancelled.promise, deadline.promise]);
    } catch (err) {
      if (
        err instanceof CallCancelled ||
        err instanceof OpenTimeout ||
        err instanceof UnsupportedSession
      ) {
        throw err;
      }
      throw connectFailure(err, cfg, relay, engine);
    } finally {
      clearTimeout(openTimer);
    }
    sessionReady = true;
    const { session, connectionId, version, warnings } = opened;
    if (signal?.aborted) throw new CallCancelled();
    type Stop = "timeout" | "cancelled" | "size";
    // Set from timers, the abort listener and the relay, read after the statement settles.
    const state: { stopped: Stop | null; killing: Promise<void> | null } = {
      stopped: null,
      killing: null,
    };
    const abandoned = rejection<Error>();
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (why: Stop) => {
      if (state.stopped) return;
      state.stopped = why;
      state.killing = killQuery(cfg, relay, engine, connectionId, deps.log).then((killed) => {
        if (killed) return;
        // A statement the KILL did not reach is abandoned with its connection: cut its
        // sockets at once, or Bun's close waits on the statement (verified: 160 s).
        relay.close();
        void client.close({ timeout: 0 }).catch(() => {});
      });
      // The stopped statement gets KILL_SETTLE_MS to give up before the call stops waiting.
      settleTimer = setTimeout(
        () => abandoned.reject(new Error("statement did not stop")),
        KILL_SETTLE_MS,
      );
    };
    const timer = setTimeout(() => stop("timeout"), QUERY_TIMEOUT_MS + KILL_GRACE_MS);
    whenAborted = () => stop("cancelled");

    statementSettled = false;
    const running = run.execute(session);
    running.then(
      () => (statementSettled = true),
      () => (statementSettled = true),
    );
    let records: StatementResult["records"];
    try {
      records = await Promise.race([running, abandoned.promise, relay.overflow]);
    } catch (err) {
      // The relay cut the session's connection: the statement still runs on the server.
      if (relay.overflowed) {
        stop("size");
        throw new Error(run.tooLarge, { cause: err });
      }
      if (state.stopped === "cancelled") throw new CallCancelled();
      const e = asSqlError(err);
      // An interruption this server did not ask for (a KILL by someone else) is the server's error as is.
      if (state.stopped === "timeout" || engine.isTimeLimit(e)) {
        // The server's own error confirms the stop, never a session the relay cut after a refused KILL.
        throw new StatementTimeout(Boolean(e.errno) && !relay.closed, engine.label);
      }
      throw run.failure(err, engine);
    } finally {
      clearTimeout(timer);
      clearTimeout(settleTimer);
      await state.killing;
    }
    if (state.stopped === "cancelled") throw new CallCancelled();
    return {
      engine: cfg.engine,
      version,
      records,
      warnings,
      timedOut: state.stopped === "timeout",
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    clearTimeout(openTimer);
    let reusable = sessionReady && statementSettled && !relay.closed;
    if (conn && reusable) {
      // Ends what the session still holds: the read tool's read-only transaction (and on
      // PostgreSQL its cursor); nothing for the write tool, whose statement committed on its own.
      // A ROLLBACK the server does not answer in time: the session is cut instead.
      let rollbackTimer: ReturnType<typeof setTimeout> | undefined;
      reusable = await Promise.race([
        conn.unsafe("ROLLBACK").then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          rollbackTimer = setTimeout(() => resolve(false), ROLLBACK_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(rollbackTimer);
      if (reusable) {
        // Throws or rejects when the connection already closed with its client.
        const reserved = conn;
        await Promise.resolve()
          .then(() => reserved.release())
          .catch(() => {});
      }
    }
    // Closing ends the session; the server rolls back whatever it still holds.
    if (reusable) {
      await client.close({ timeout: 1 }).catch(() => {});
      relay.close();
    } else {
      // A session still opening, still busy or not rolling back: cut its sockets first, or Bun
      // waits for its own connect deadline (20 s) before it lets go.
      relay.close();
      void client.close({ timeout: 0 }).catch(() => {});
    }
  }
}

/**
 * The configuration, read before the statement is (the engine decides part of
 * its reading); the password joins the secrets scrubbed from every log line.
 */
function configFor(deps: Deps): SqlConfig {
  const cfg = loadConfig(deps.env ?? process.env, deps.bunVersion ?? Bun.version);
  secrets.add(cfg.password);
  return cfg;
}

export async function queryTool(
  args: Record<string, unknown>,
  deps: Deps = {},
): Promise<QueryPayload> {
  if (typeof args.sql !== "string") throw new Refusal("`sql` must be a string");
  const cfg = configFor(deps);
  const engine = engineSession(cfg);
  const read = engine.read(args.sql);
  const ran = await runStatement(
    {
      tool: "read",
      ...read,
      tooLarge: `the result passed ${MAX_RECEIVED_BYTES / (1024 * 1024)} MiB from the database before the row limit applied: the statement was stopped. Select fewer columns, or cut long values with LEFT(column, n).`,
    },
    cfg,
    engine,
    deps,
  );
  // A statement that returned as the limit hit is reported stopped.
  if (ran.timedOut) throw new StatementTimeout(true, engine.label);
  return buildPayload(
    ran.engine,
    ran.version,
    [...ran.records],
    [...ran.warnings, ...read.warnings],
  );
}

/** The write tool's lock waits, in seconds: no longer than a statement. */
const LOCK_WAIT_S = QUERY_TIMEOUT_MS / 1000;

const ER_LOCK_WAIT_TIMEOUT = 1205;
const ER_UNSUPPORTED_PS = 1295;
/** Access denied: to a database, a table, a column, or for want of a global privilege. */
const PRIVILEGE_ERRORS = new Set([1044, 1142, 1143, 1227]);

/** A failure of the write tool's statement, in plain words. */
function writeFailure(err: unknown, dialect: { label: string }): StatementFailure {
  const e = asSqlError(err);
  const said = describeSqlError(e, dialect);
  if (e.errno === ER_UNSUPPORTED_PS) {
    return new StatementFailure(
      `${said}. ${notPreparedReason(dialect.label)}: it is not available through this tool.`,
    );
  }
  if (e.errno === ER_LOCK_WAIT_TIMEOUT) {
    return new StatementFailure(
      `${said}. The statement waited ${LOCK_WAIT_S} s for a lock another session holds, and ${dialect.label} gave it up and rolled it back.`,
    );
  }
  if (typeof e.errno === "number" && PRIVILEGE_ERRORS.has(e.errno)) {
    return new StatementFailure(
      `${said}. The connection's database account is not allowed to do this: only the database administrator can grant it.`,
    );
  }
  return new StatementFailure(said);
}

export interface WritePayload {
  engine: Engine;
  version: string;
  affected_rows: number;
  /** The first AUTO_INCREMENT value the statement generated, when it generated one. */
  last_insert_id?: number | string;
  /** PostgreSQL: the connection's schema is open to every role. */
  warnings?: Warning[];
}

/**
 * The write tool: one statement, committed on its own (autocommit, no
 * transaction opened by this server), with the rows it changed. Its session
 * bounds lock waits to the 30 s of a statement; past them the KILL QUERY of
 * runStatement stops it.
 */
export async function executeTool(
  args: Record<string, unknown>,
  deps: Deps = {},
): Promise<WritePayload> {
  if (typeof args.sql !== "string") throw new Refusal("`sql` must be a string");
  const cfg = configFor(deps);
  const engine = engineSession(cfg);
  const { label } = engine;
  const write = engine.write(args.sql);
  let ran: StatementResult;
  try {
    ran = await runStatement(
      {
        tool: "write",
        ...write,
        // Reads are refused, but a table maintenance statement (CHECK TABLE and the like) answers rows.
        tooLarge: `the database sent more than ${MAX_RECEIVED_BYTES / (1024 * 1024)} MiB in answer to the statement: the call was stopped, and whether the statement wrote is unknown. Read the data to check before running it again.`,
      },
      cfg,
      engine,
      deps,
    );
  } catch (err) {
    if (!(err instanceof StatementTimeout)) throw err;
    // An agent told "stopped" may run the statement again: say so only when the server did.
    throw new Error(
      err.confirmed
        ? `${err.message}, and ${label} rolled it back${engine.rollbackCaveat}`
        : `the statement passed ${QUERY_TIMEOUT_MS / 1000} s, the limit per statement, and ${label} did not confirm that it stopped: whether it wrote is unknown, as it may have completed on the server. Read the data to check before running it again.`,
      { cause: err },
    );
  }
  // A statement that returned as the limit hit committed: its result is the truth.
  const { affectedRows, lastInsertRowid, count } = ran.records;
  const insertId = typeof lastInsertRowid === "bigint" ? String(lastInsertRowid) : lastInsertRowid;
  return {
    engine: ran.engine,
    version: ran.version,
    affected_rows: affectedRows ?? count ?? 0,
    ...(insertId && insertId !== "0" ? { last_insert_id: insertId } : {}),
    ...(ran.warnings.length > 0 ? { warnings: ran.warnings } : {}),
  };
}

// ─────────────────────── MCP stdio JSON-RPC loop ─────────────────────

export const SERVER_VERSION = "1.0.0";
/** Newest first; [0] is answered to a client asking for anything else. */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"] as const;
/** A quarter of the MCP SDK's 60 s default request timeout. */
export const PROGRESS_INTERVAL_MS = 15_000;
/** Above the sidecar's 16 MiB envelope cap. */
const STDIN_LINE_MAX_CHARS = 32 * 1024 * 1024;
/** A call stopping at shutdown gets this long: under the MCP SDK's 2 s between SIGTERM and SIGKILL. */
const SHUTDOWN_CEILING_MS = 1_500;

function negotiateProtocolVersion(requested: unknown): string {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly unknown[]).includes(requested)
    ? (requested as string)
    : SUPPORTED_PROTOCOL_VERSIONS[0];
}

type RequestId = string | number;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: RequestId | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: RequestId | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Static, answered with no configuration. The `description` must equal the
 * manifest's (what the platform shows when granting tools);
 * `scripts/test/sql-mcp.test.ts` pins it.
 */
export const TOOLS = [
  {
    name: "sql_query",
    description:
      "Run ONE read statement on the connection's database. Returns JSON: `engine` and `version` (write in that dialect), `columns`, `rows` (arrays in column order), `row_count`, `truncated`. Runs SELECT, WITH, TABLE, VALUES, EXPLAIN without ANALYZE and, on MySQL and MariaDB, DESCRIBE and SHOW (tables, columns, indexes, CREATE TABLE). To discover a schema, read information_schema.tables and information_schema.columns. Limits: 500 rows, 256 KiB per reply, 30 s. When `truncated` is true you saw only part of the result: filter, aggregate or page instead of concluding from it. On MySQL and MariaDB, give every ORDER BY a LIMIT of 500 or less, or its order may be lost. Give columns that share a name distinct aliases. Dates come back as ISO 8601 in UTC, big integers as strings, binary values as base64. Refused: writes, several statements in one call, locks, files, other sessions, the server's own accounts and administration; a backslash on MySQL and MariaDB (use ESCAPE with another character in a LIKE). A refusal says why and what to write instead: correct the statement, do not work around it. Every call is a new session: no variable, temporary table or setting survives it. One call runs at a time, and a caller that requests progress is notified every 15 s.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "One read statement, in the engine's dialect." },
      },
      required: ["sql"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

/** Built and tested, not offered: see the write tool in the header. */
export const WRITE_TOOL = {
  name: "sql_execute",
  description:
    "WRITES to the connection's database: run ONE statement, committed at once and not undone by a later call. Returns `affected_rows` (on MySQL, the rows actually changed) and, on MySQL and MariaDB, `last_insert_id`. Runs INSERT, UPDATE, DELETE, REPLACE or MERGE where the engine has them, TRUNCATE, and CREATE, ALTER or DROP of a table, an index or a view. Before an UPDATE or a DELETE, count the rows its WHERE matches with sql_query. Limit: 30 s per statement; past it the statement is stopped and rolled back. When the answer says the outcome is unknown, read the data before running anything again. Refused: several statements in one call, RETURNING, CASCADE on PostgreSQL, procedures, functions and triggers (creating or calling them), accounts and privileges, server administration, files. A refusal says why: correct the statement, do not work around it. The database account's privileges are the real limit of what this tool can change. Every call is a new session, one call runs at a time, and a caller that requests progress is notified every 15 s.",
  inputSchema: {
    type: "object",
    properties: {
      sql: {
        type: "string",
        description: "One statement that writes, in the engine's dialect.",
      },
    },
    required: ["sql"],
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
};

const toolsFor = (deps: Deps) => (deps.writeTool === true ? [...TOOLS, WRITE_TOOL] : TOOLS);

function textResult(id: RequestId | null | undefined, payload: unknown, isError = false) {
  return {
    jsonrpc: "2.0" as const,
    id: id ?? null,
    result: {
      ...(isError ? { isError: true } : {}),
      // Rows are never scrubbed: a scrubbed row would tell the agent a guess was right.
      content: [{ type: "text", text: JSON.stringify(payload) }],
    },
  };
}

/** JSON-RPC 2.0 error codes this server answers with. */
const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

function rpcError(id: RequestId | null, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

const TOOL_RUNS: Record<string, (args: Record<string, unknown>, deps: Deps) => Promise<unknown>> = {
  sql_query: queryTool,
  sql_execute: executeTool,
};

export async function handleRequest(
  req: JsonRpcRequest,
  deps: Deps = {},
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;
  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiateProtocolVersion(req.params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: { name: "appstrate-sql-mcp", version: SERVER_VERSION },
      },
    };
  }
  if (req.method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (req.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: toolsFor(deps) } };
  if (req.method === "tools/call") {
    const params = (req.params ?? {}) as { name?: unknown; arguments?: Record<string, unknown> };
    const tool = typeof params.name === "string" ? params.name : "";
    const run = toolsFor(deps).some((t) => t.name === tool) ? TOOL_RUNS[tool] : undefined;
    if (!run) return rpcError(id, RPC.INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
    const started = performance.now();
    try {
      return textResult(id, await run(params.arguments ?? {}, deps));
    } catch (err) {
      if (err instanceof CallCancelled || deps.signal?.aborted) throw new CallCancelled();
      const ms = Math.round(performance.now() - started);
      // Refusals, misconfiguration and failures are tool RESULTS the agent can
      // act on, not protocol errors that read as a dead channel.
      const refused = err instanceof Refusal || err instanceof ConfigError;
      // What the agent's statement produced is never scrubbed: see `redact`.
      const own = err instanceof Refusal || err instanceof StatementFailure;
      const message = own ? errorText(err) : redact(errorText(err));
      logLine({ op: refused ? "tool-refused" : "tool-error", tool, ms, message }, deps.log);
      return textResult(
        id,
        refused ? { refused: true, reason: message } : { error: message },
        true,
      );
    }
  }
  if (req.id === undefined || req.id === null) return null;
  return rpcError(id, RPC.METHOD_NOT_FOUND, `Method not found: ${req.method}`);
}

export interface DispatcherOptions {
  /** One JSON-RPC message; `main` serialises it as one stdout line. */
  write: (message: object) => void;
  deps?: Deps;
  /** Default `PROGRESS_INTERVAL_MS`. */
  progressIntervalMs?: number;
}

export interface Dispatcher {
  /** Synchronous: a tool call is queued, never awaited. */
  acceptLine(line: string): void;
  /** Resolves when no call is queued or running. */
  idle(): Promise<void>;
  /** Cancels every queued and running call and reads no more lines. */
  stopAll(reason: string): void;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isRequestId = (v: unknown): v is RequestId => typeof v === "string" || typeof v === "number";

/** Reads JSON-RPC lines without waiting on a tool: calls run one after another. */
export function createDispatcher(opts: DispatcherOptions): Dispatcher {
  const intervalMs = opts.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
  const inflight = new Map<RequestId, AbortController>();
  const pending = new Set<Promise<void>>();
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;

  const write = (message: object) => {
    try {
      opts.write(message);
    } catch (err) {
      logLine({ op: "write-failed", message: errorText(err) });
    }
  };

  function acceptCall(id: RequestId, req: JsonRpcRequest): void {
    if (inflight.has(id)) {
      write(rpcError(id, RPC.INVALID_REQUEST, "Invalid Request: id already in use"));
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    inflight.set(id, controller);
    const meta = isPlainObject(req.params?._meta) ? req.params._meta : {};
    const token = meta.progressToken;
    const name = req.params?.name;
    const tool = typeof name === "string" && Object.hasOwn(TOOL_RUNS, name) ? name : "tools/call";
    const started = performance.now();
    let n = 0;
    // Ticks from acceptance, so time spent queued is reported too.
    const ticker = isRequestId(token)
      ? setInterval(() => {
          const s = Math.round((performance.now() - started) / 1000);
          write({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { progressToken: token, progress: ++n, message: `${tool}: ${s} s elapsed` },
          });
        }, intervalMs)
      : undefined;

    const prior = queue;
    let release!: () => void;
    queue = new Promise<void>((r) => (release = r));
    const done: Promise<void> = (async () => {
      try {
        await prior;
        if (signal.aborted) throw new CallCancelled();
        const res = await handleRequest(req, { ...opts.deps, signal });
        if (res && !signal.aborted) write(res);
      } catch (err) {
        if (!(err instanceof CallCancelled || signal.aborted)) {
          write(rpcError(id, RPC.INTERNAL_ERROR, redact(errorText(err))));
        }
      } finally {
        clearInterval(ticker);
        inflight.delete(id);
        release();
      }
    })().finally(() => pending.delete(done));
    pending.add(done);
  }

  function acceptLine(raw: string): void {
    if (stopped) return;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      write(rpcError(null, RPC.PARSE_ERROR, "Parse error"));
      return;
    }
    if (!isPlainObject(msg)) {
      write(rpcError(null, RPC.INVALID_REQUEST, "Invalid Request"));
      return;
    }
    const hasId = "id" in msg;
    // The server sends no requests, so a response object is nobody's to read.
    if (hasId && ("result" in msg || "error" in msg) && !("method" in msg)) return;
    if (
      msg.jsonrpc !== "2.0" ||
      typeof msg.method !== "string" ||
      (hasId && !isRequestId(msg.id)) ||
      ("params" in msg && !isPlainObject(msg.params))
    ) {
      const id = isRequestId(msg.id) ? msg.id : null;
      write(rpcError(id, RPC.INVALID_REQUEST, "Invalid Request"));
      return;
    }
    const req = msg as unknown as JsonRpcRequest;
    if (!hasId) {
      if (req.method === "notifications/cancelled") {
        const target = req.params?.requestId;
        const controller = isRequestId(target) ? inflight.get(target) : undefined;
        if (controller) {
          controller.abort();
          logLine({ op: "cancel", id: target as RequestId });
        }
      }
      return;
    }
    const id = msg.id as RequestId;
    if (req.method === "tools/call") return acceptCall(id, req);
    void handleRequest(req, opts.deps).then(
      (res) => res && write(res),
      (err: unknown) => write(rpcError(id, RPC.INTERNAL_ERROR, redact(errorText(err)))),
    );
  }

  return {
    acceptLine,
    async idle() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    stopAll(reason: string) {
      stopped = true;
      for (const [id, controller] of inflight) {
        controller.abort();
        logLine({ op: "cancel", id, reason });
      }
    },
  };
}

/** Cancels every call, so a running statement is stopped on the server, within the shutdown ceiling. */
async function stopCalls(dispatcher: Dispatcher, reason: string): Promise<void> {
  dispatcher.stopAll(reason);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    dispatcher.idle(),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, SHUTDOWN_CEILING_MS))),
  ]);
  clearTimeout(timer);
}

async function main(): Promise<void> {
  process.stdout.on("error", (err) => logLine({ op: "write-failed", message: errorText(err) }));
  const dispatcher = createDispatcher({
    write: (m) => process.stdout.write(JSON.stringify(m) + "\n"),
  });
  let shuttingDown = false;
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void stopCalls(dispatcher, signal).finally(() => process.exit(code));
    });
  }
  const decoder = new TextDecoder();
  let buf = "";
  let skipping = false;
  for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (skipping) skipping = false;
      else dispatcher.acceptLine(line);
    }
    if (skipping) {
      buf = "";
    } else if (buf.length > STDIN_LINE_MAX_CHARS) {
      process.stdout.write(
        JSON.stringify(rpcError(null, RPC.INVALID_REQUEST, "Invalid Request: line too large")) +
          "\n",
      );
      skipping = true;
      buf = "";
    }
  }
  buf += decoder.decode();
  if (!skipping && buf.trim()) dispatcher.acceptLine(buf);
  if (shuttingDown) return;
  shuttingDown = true;
  // The client is gone: nobody reads an answer, and a running statement must not outlive it.
  await stopCalls(dispatcher, "stdin closed");
  process.exit(0);
}

if ((import.meta as unknown as { main?: boolean }).main === true) {
  main().catch((err: unknown) => {
    process.stderr.write(redact(`fatal: ${errorText(err)}\n`));
    process.exit(1);
  });
}
