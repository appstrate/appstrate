// SPDX-License-Identifier: Apache-2.0

/**
 * One read on a PostgreSQL database, in a session of its own.
 *
 * What keeps it a read, strongest first:
 *  1. the database account: superusers, REPLICATION, members of the server's
 *     predefined roles and accounts that can run dblink and the like are
 *     refused, and one that can write gets a warning on every reply;
 *  2. a READ ONLY transaction, always rolled back;
 *  3. one statement per call: the text goes out in the extended protocol,
 *     where the server refuses a second one;
 *  4. a short reading of the text (`readKind`), for what the three others let
 *     through: statements that are not reads, and the functions that act on
 *     other sessions or run a statement held in a string.
 *
 * The connection leaves by the sidecar's CONNECT listener only, in TLS
 * verified against the connection's host, with no fallback.
 */

import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { dial } from "./proxy-connect.ts";
import { Client, types as pgTypes } from "./vendor/pg.js";

export const MAX_ROWS = 500;
/** Sessions open at once: the server shares its connections with the application. */
export const MAX_SESSIONS = 4;
export const QUERY_TIMEOUT_MS = 30_000;
/** With QUERY_TIMEOUT_MS, stays under the MCP client's 60 s request timeout. */
const OPEN_TIMEOUT_MS = 15_000;
/** Past the server's own limit: only a server that does not apply it gets here. */
const TIMEOUT_GRACE_MS = 2_000;
const GOODBYE_TIMEOUT_MS = 2_000;
/** What a call may receive: MAX_SESSIONS of them fit in the runner's memory (256 MiB). */
export const MAX_RECEIVED_BYTES = 4 * 1024 * 1024;

export interface PgConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** PEM of the authority that signed the server's certificate; public ones when left out. */
  ca?: string;
  /** The sidecar's CONNECT listener. */
  proxyUrl: string;
}

export interface PgResult {
  version: string;
  columns: string[];
  /** At most MAX_ROWS + 1 rows: the last one only tells that there are more. */
  rows: unknown[][];
  /** What the account may do beyond reading, as "DELETE, INSERT"; empty for a read-only account. */
  writePrivileges: string;
}

/** The tool will not run this: the agent, or whoever set the connection up, has something to change. */
export class Refusal extends Error {}
/** The caller gave up; nobody reads the answer. */
export class Cancelled extends Error {}

// ───────────────────────────── the statement ──────────────────────────

/** The text past its leading blanks and comments. PostgreSQL nests block comments. */
function pastComments(text: string): string {
  let i = 0;
  for (;;) {
    while (i < text.length && " \t\n\r\f".includes(text[i]!)) i++;
    if (text.startsWith("--", i)) {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (text.startsWith("/*", i)) {
      let depth = 0;
      do {
        if (text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      } while (depth > 0 && i < text.length);
    } else return text.slice(i);
  }
}

/**
 * Functions a read-only transaction runs and a plain account may call, though
 * they reach past the statement: they stop other sessions of the account, take
 * locks the application may wait on, leave something no rollback takes back (a
 * replication message, a background worker, a changed index), change the
 * session's settings, which a pooler may hand to the next client, or run a
 * statement held in a string, where a refused name would not be seen: PostGIS's
 * `ST_FindExtent` and pgRouting's functions are such. Matched as words anywhere
 * in the text, strings included: PostgreSQL also calls them as `(x).name`.
 * The list knows no other function that does so: there, the account's rights
 * are what holds.
 */
const REFUSED_FUNCTIONS_RE =
  /(?<![\w$])(?:pg_(?:terminate|cancel)_backend|pg_(?:try_)?advisory_\w+|pg_logical_emit_message|autoprewarm_\w+|brin_(?:de)?summarize_\w+|gin_clean_pending_list|set_config|setseed|isn_weak|query_to_xml\w*|xpath_table|ts_stat|ts_rewrite|crosstab\w*|connectby|run_command_on_\w+|master_run_on_worker|st_find_?extent|_?pgr_\w+)(?![\w$])/i;

/**
 * EXPLAIN ANALYZE runs what it explains, and a read-only transaction lets it
 * fill a new table before the rollback. Words anywhere in the text.
 */
const NOT_EXPLAINED_RE =
  /(?<![\w$])(?:CREATE|INTO|INSERT|UPDATE|DELETE|MERGE|REFRESH|EXECUTE|DECLARE)(?![\w$])/i;

/**
 * How the statement runs: through a cursor the server stops at the row limit,
 * or as it is for SHOW and EXPLAIN, which no cursor takes. Refuses the rest.
 */
export function readKind(sql: string): "cursor" | "direct" {
  // A Turkish database in a single-byte encoding reads `İ` as `i` in a name.
  const refused = REFUSED_FUNCTIONS_RE.exec(sql.replaceAll("İ", "i"));
  if (refused) {
    throw new Refusal(
      `${refused[0]} is refused, wherever it appears in the text: it acts past the statement (other sessions, locks, the session's settings, an effect no rollback undoes) or runs a statement held in a string`,
    );
  }
  if (/U&"/i.test(sql)) {
    throw new Refusal(
      'a name written with Unicode escapes (U&"…") is refused: write the name itself in double quotes',
    );
  }
  const start = pastComments(sql);
  const word = /^(?:\(|[A-Za-z]+(?![\w$\x80-\uFFFF]))/.exec(start)?.[0].toUpperCase();
  if (word && ["(", "SELECT", "WITH", "TABLE", "VALUES"].includes(word)) return "cursor";
  if (word === "SHOW") return "direct";
  if (word === "EXPLAIN") {
    const written = NOT_EXPLAINED_RE.exec(start);
    if (!written) return "direct";
    throw new Refusal(
      `EXPLAIN of a statement that holds the word ${written[0]} is refused, wherever it appears: this tool explains reads only`,
    );
  }
  throw new Refusal(
    "this tool only reads: the statement must start with SELECT, WITH, TABLE, VALUES, EXPLAIN or SHOW",
  );
}

// ────────────────────────────── the account ───────────────────────────

/** Extensions whose functions leave the read-only transaction: another connection, a job, a request. */
const OUTSIDE_EXTENSIONS = ["dblink", "pg_background", "pg_cron", "http", "aws_s3", "aws_lambda"];

/**
 * Attributes and rights are read on every role the account can become by SET
 * ROLE, the one it logged in with included: `ALTER ROLE … SET role` starts its
 * sessions as another. Run with `search_path = pg_catalog`, so no object of the
 * database stands in for the system's. `granted`: the server's functions that
 * only a superuser runs until someone grants them (`pg_read_file`,
 * `lo_export`…). `writes` reads the grants themselves, in one pass over the
 * tables: asking `has_table_privilege` for each role takes seconds on a large
 * schema. `extensions`: a call by name needs USAGE on the function's schema too,
 * the one right a hosted database's client can withhold when the provider owns
 * the extension's functions.
 */
const ACCOUNT_QUERY = `WITH reach AS (SELECT * FROM pg_roles
  WHERE pg_has_role(session_user, oid, 'MEMBER') OR pg_has_role(current_user, oid, 'MEMBER'))
SELECT current_setting('server_version') AS version,
  current_setting('server_version_num')::int AS version_num,
  version() LIKE 'PostgreSQL %' AS genuine,
  current_setting('transaction_read_only') = 'on' AS read_only,
  (SELECT bool_or(rolsuper) FROM reach) AS superuser,
  (SELECT bool_or(rolreplication) FROM reach) AS replication,
  (SELECT string_agg(rolname, ', ' ORDER BY rolname) FROM reach WHERE starts_with(rolname::text, 'pg_')
        AND rolname NOT IN ('pg_database_owner', 'pg_use_reserved_connections')) AS predefined,
  (SELECT string_agg(i.objoid::regprocedure::text, ', ') FROM pg_init_privs i
        WHERE i.classoid = 'pg_proc'::regclass AND i.privtype = 'i'
          AND EXISTS (SELECT 1 FROM reach r WHERE has_function_privilege(r.oid, i.objoid, 'EXECUTE'))) AS granted,
  (SELECT string_agg(e.extname, ', ' ORDER BY e.extname) FROM pg_extension e WHERE e.extname IN (${OUTSIDE_EXTENSIONS.map((e) => `'${e}'`).join(", ")})
        AND EXISTS (SELECT 1 FROM pg_depend d JOIN pg_proc p ON p.oid = d.objid CROSS JOIN reach r
          WHERE d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass
            AND d.refobjid = e.oid AND d.deptype = 'e'
            AND has_schema_privilege(r.oid, p.pronamespace, 'USAGE')
            AND has_function_privilege(r.oid, p.oid, 'EXECUTE'))) AS extensions,
  (SELECT string_agg(DISTINCT a.privilege_type, ', ') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attribute t ON t.attrelid = c.oid AND t.attacl IS NOT NULL
        CROSS JOIN aclexplode(coalesce(c.relacl, acldefault('r', c.relowner)) || coalesce(t.attacl, '{}')) a
        WHERE c.relkind IN ('r', 'p', 'v', 'f') AND n.nspname <> 'information_schema'
          AND NOT starts_with(n.nspname::text, 'pg_')
          AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
          AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM reach))) AS writes`;

interface Account {
  version: string;
  version_num: number;
  genuine: boolean;
  read_only: boolean;
  superuser: boolean | null;
  replication: boolean | null;
  /** Names, separated by commas; null for none. */
  predefined: string | null;
  granted: string | null;
  extensions: string | null;
  writes: string | null;
}

const ADVICE =
  "Use a dedicated account that can only read: CONNECT on the database, USAGE on the schema, SELECT on its tables";

/** Why the tool does not work with this server or this account, or null. */
export function accountRefusal(a: Account): string | null {
  if (!a.genuine || a.version_num < 140000) {
    return `this server is not PostgreSQL 14 or later (it answers ${a.version})`;
  }
  if (!a.read_only) return "the server did not open a read-only transaction";
  // `=== false`, not falsy: an attribute that could not be read refuses the account too.
  if (a.superuser !== false || a.replication !== false) {
    return `this database account is, or can become, a superuser or a replication account. ${ADVICE}`;
  }
  if (a.predefined) {
    return `this database account is a member of ${a.predefined}, which reaches past the database. ${ADVICE}`;
  }
  if (a.granted) {
    return `this database account can run ${a.granted}, which PostgreSQL keeps for administrators. Revoke EXECUTE on it from PUBLIC and from the account's roles`;
  }
  if (a.extensions) {
    return `this database account can run the functions of ${a.extensions}, which act outside the read-only transaction. Keep the extension in a schema the account has no USAGE on, or revoke EXECUTE on its functions from PUBLIC and from the account's roles`;
  }
  return null;
}

// ────────────────────────────── the session ───────────────────────────

/** bool, bytea, the integers a JSON number holds exactly, and floats. */
const PARSED_TYPES = new Set([16, 17, 21, 23, 26, 700, 701]);
const asText = (value: string) => value;

/**
 * Every other type stays the server's own text: a bigint, a numeric or a
 * number inside JSON keeps all its digits, a date is never read in the runner's
 * time zone, and an array takes the memory of its text, not twenty times that.
 */
const types = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    return PARSED_TYPES.has(oid) ? pgTypes.getTypeParser(oid, format) : asText;
  },
};

const SET_UP = [
  "BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY",
  `SET LOCAL statement_timeout = ${QUERY_TIMEOUT_MS}`,
  `SET LOCAL lock_timeout = ${QUERY_TIMEOUT_MS}`,
  `SET LOCAL idle_in_transaction_session_timeout = ${QUERY_TIMEOUT_MS}`,
  "SET LOCAL TimeZone = 'UTC'",
  "SET LOCAL DateStyle = 'ISO, YMD'",
].join("; ");

/**
 * Has the server notice, during a statement, that this side hung up: a
 * cancelled call stops there within a second. Some systems cannot, and there
 * the statement ends at its own time limit.
 */
const STOP_ON_HANG_UP = [
  "SAVEPOINT hang_up",
  "SET LOCAL client_connection_check_interval = 1000",
  "RELEASE hang_up",
].join("; ");

/** The server's certificate was refused; Node names the reason in the error's code. */
const CERTIFICATE_RE = /CERT|SELF_SIGNED|UNABLE_TO_|ALTNAME/;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const errorCode = (err: unknown) => String((err as { code?: unknown } | null)?.code ?? "");

function openFailure(err: unknown, cfg: PgConfig): Error {
  if (err instanceof Refusal || err instanceof Cancelled) return err;
  if (CERTIFICATE_RE.test(errorCode(err))) {
    return new Error(
      `the server's TLS certificate was refused for ${cfg.host}: ${errorText(err)}. Verification is never turned off`,
    );
  }
  return new Error(`could not open a session on ${cfg.host}:${cfg.port}: ${errorText(err)}`);
}

/** A promise that only ever rejects, when told to. */
function rejection(): { promise: Promise<never>; reject: (err: Error) => void } {
  let reject!: (err: Error) => void;
  const promise = new Promise<never>((_, r) => (reject = r));
  promise.catch(() => {});
  return { promise, reject };
}

let openSessions = 0;

/** Runs one read. Throws a `Refusal`, `Cancelled`, or an error in the server's words. */
export async function runRead(cfg: PgConfig, sql: string, signal?: AbortSignal): Promise<PgResult> {
  const kind = readKind(sql);
  // Whatever ends the call early: cancellation, a deadline, too many bytes, a lost connection.
  const stopped = rejection();
  const onAbort = () => stopped.reject(new Cancelled());
  if (signal?.aborted) throw new Cancelled();
  if (openSessions >= MAX_SESSIONS) {
    throw new Refusal(
      `${MAX_SESSIONS} statements already run on this connection: call again when one has answered`,
    );
  }
  openSessions++;
  signal?.addEventListener("abort", onAbort, { once: true });
  const deadline = (ms: number, message: string) =>
    setTimeout(() => stopped.reject(new Error(message)), ms);
  // True once the call was stopped: its session may still be busy.
  let hungUp = false;
  const dialling = new AbortController();
  stopped.promise.catch(() => {
    hungUp = true;
    dialling.abort();
  });
  const orStopped = <T>(work: Promise<T>) => {
    work.catch(() => {});
    return Promise.race([work, stopped.promise]);
  };

  let socket: Socket | undefined;
  let tls: Duplex | undefined;
  let client: Client | undefined;
  let timer = deadline(
    OPEN_TIMEOUT_MS,
    `the server did not open a session within ${OPEN_TIMEOUT_MS / 1000} s`,
  );
  try {
    let account: Account;
    try {
      const tunnel = await orStopped(
        dial(cfg.proxyUrl, cfg.host, cfg.port, dialling.signal).then((opened) => {
          // One that opened as the call ended is closed, not leaked.
          if (hungUp) opened.socket.destroy();
          socket = opened.socket;
          return opened;
        }),
      );
      if (tunnel.rest.length > 0) tunnel.socket.unshift(tunnel.rest);
      const pg = newClient(cfg, tunnel.socket);
      pg.on("error", (err) => stopped.reject(err));
      // Counted from the TLS handshake on: a server may flood before it lets anyone in.
      let received = 0;
      pg.connection.once("sslconnect", () => {
        tls = pg.connection.stream;
        tls.on("data", (chunk) => {
          received += chunk.length;
          if (received > MAX_RECEIVED_BYTES) {
            stopped.reject(
              new Error(
                `the server sent more than ${MAX_RECEIVED_BYTES / (1024 * 1024)} MiB: select fewer columns, or cut long values with left(column, n)`,
              ),
            );
          }
        });
      });
      await orStopped(pg.connect());
      client = pg;
      await orStopped(pg.query(SET_UP));
      await orStopped(pg.query(STOP_ON_HANG_UP).catch(() => pg.query("ROLLBACK TO hang_up")));
      await orStopped(pg.query("SAVEPOINT account; SET LOCAL search_path = pg_catalog"));
      account = (await orStopped(pg.query<Account>(ACCOUNT_QUERY))).rows[0]!;
      const refusal = accountRefusal(account);
      if (refusal) throw new Refusal(refusal);
      // Back to the account's own search_path.
      await orStopped(pg.query("ROLLBACK TO account"));
    } catch (err) {
      throw openFailure(err, cfg);
    } finally {
      clearTimeout(timer);
    }

    timer = deadline(
      QUERY_TIMEOUT_MS + TIMEOUT_GRACE_MS,
      `the statement passed ${QUERY_TIMEOUT_MS / 1000} s, the limit per statement`,
    );
    const read = { rowMode: "array", queryMode: "extended" } as const;
    // The text follows FOR on a line of its own, and the server takes one statement:
    // nothing in it can end the DECLARE and start another.
    const pg = client;
    const declared = `DECLARE appstrate_read NO SCROLL CURSOR FOR\n${sql}`;
    const running =
      kind === "direct"
        ? pg.query<unknown[]>({ ...read, text: sql })
        : pg
            .query({ ...read, text: declared })
            .then(() =>
              pg.query<unknown[]>({ ...read, text: `FETCH ${MAX_ROWS + 1} FROM appstrate_read` }),
            );
    const { fields, rows } = await orStopped(running);
    return {
      version: account.version,
      columns: fields.map((f) => f.name),
      rows: rows.slice(0, MAX_ROWS + 1),
      writePrivileges: account.writes ?? "",
    };
  } finally {
    // A session nothing stopped says goodbye, which a pooler and the server's log prefer.
    // Any other is hung up on, and the server rolls its transaction back.
    clearTimeout(timer);
    if (client && !hungUp) await orStopped(goodbye(client)).catch(() => {});
    signal?.removeEventListener("abort", onAbort);
    // TLS first: Bun spins on the bytes left in a TLS stream whose socket went away.
    tls?.destroy();
    socket?.destroy();
    openSessions--;
  }
}

async function goodbye(client: Client): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    client
      .query("ROLLBACK")
      .then(() => client.end())
      .catch(() => {}),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, GOODBYE_TIMEOUT_MS))),
  ]);
  clearTimeout(timer);
}

function newClient(cfg: PgConfig, socket: Socket): Client {
  // The socket is connected already: `pg` asks it to connect, then waits for the event.
  socket.connect = () => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  };
  return new Client({
    stream: () => socket,
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    // `host` is what the certificate is checked against, an IP address included.
    ssl: { host: cfg.host, rejectUnauthorized: true, ...(cfg.ca ? { ca: cfg.ca } : {}) },
    types,
  });
}
