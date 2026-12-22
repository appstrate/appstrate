// SPDX-License-Identifier: Apache-2.0

/**
 * What every engine shares, below the engines themselves: the limits, the
 * errors a tool answers with, the reading of a statement's first words and
 * of a WITH, and the prepared form the agent's text is always sent in. Each
 * engine's own reading of the text (its lexer) and its session live in its own
 * file: `index.ts` for MySQL and MariaDB, `postgresql.ts` for PostgreSQL.
 */

import type { SQL } from "bun";

export const MAX_ROWS = 500;
export const MAX_RESPONSE_BYTES = 256 * 1024;
export const QUERY_TIMEOUT_MS = 30_000;

/** A configuration problem: reported to the agent as a refusal, never as a dead channel. */
export class ConfigError extends Error {}

/** A tool refused the statement itself: a result the agent can act on. */
export class Refusal extends Error {}

/** A remark on a reply the agent should act on; never a refusal. */
export interface Warning {
  code:
    | "order_without_limit"
    | "first_row_too_large"
    | "account_not_read_only"
    | "schema_open_to_public";
  message: string;
  /** For `account_not_read_only`: the privileges that let the account write. */
  privileges?: string[];
}

/** A blank to the server: ASCII only, as a non-ASCII space belongs to a name. */
export const BLANK = "[ \\t\\n\\r\\v\\f]";
/** A bare word as the server reads one: a non-ASCII letter belongs to it (INSERTé is one word). */
const WORD = "[A-Za-z0-9_$\\x80-\\uFFFF]+";
/**
 * What may follow a keyword the tools read a statement by: an ASCII blank (a
 * comment is one in the code), `(` or the end. Anything else joined to it, a
 * non-ASCII letter, a colon or a quote, makes it another word to the server,
 * a name or a label: the statement is refused, never read past it.
 */
const WORD_END = `(?=${BLANK}|\\(|$)`;
export const WORD_END_RE = new RegExp(`^${WORD_END}`);
export const FIRST_WORD_RE = new RegExp(`^(?:${BLANK}|\\()*[A-Za-z0-9_$]+${WORD_END}`);

/**
 * The first `n` bare words of a statement's code, past opening parentheses
 * before the first, as written but for their ASCII letters, put in capitals:
 * a case mapping would turn ı or ſ into I or S, a keyword the server does not
 * see.
 */
export function leadingWords(code: string, n: number): string[] {
  const words: string[] = [];
  const re = new RegExp(`${BLANK}+|\\(|${WORD}`, "y");
  for (let m = re.exec(code); m && words.length < n; m = re.exec(code)) {
    if (m[0] === "(") {
      if (words.length > 0) break;
    } else if (!WORD_END_RE.test(m[0])) {
      words.push(m[0].replace(/[a-z]+/g, (w) => w.toUpperCase()));
    }
  }
  return words;
}

/** Every `)` closes a `(` opened before it, and none is left open. */
export function balanced(code: string): boolean {
  let depth = 0;
  for (const c of code) {
    if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * A keyword of the code. MySQL reads `1.5INTO`, `1e1INTO`, `(1)INTO` and
 * `'a'INTO` as INTO (verified on 8.4), while `1INTO` and `x1INTO` are
 * identifiers to it. Only a letter, `_` or `$` before the word is taken as
 * joining it to another: the digit cases are refused with the identifiers, the
 * prudent side. PostgreSQL reads the same words: it is read the same way there.
 */
export const keyword = (body: string) =>
  new RegExp(`(?<![A-Za-z_$])(?:${body})(?![A-Za-z0-9_$])`, "i");

/** EXPLAIN's option that runs the statement, either spelling. */
export const ANALYZE_RE = keyword("ANALY[SZ]E");
/** SELECT … INTO: a file or variables on MySQL, a new table on PostgreSQL. */
export const INTO_RE = keyword("INTO");

/** Which tool reads a statement, as its refusals name it. */
export type ToolKind = "read" | "write";

/**
 * The statement and its code, cut at the semicolon that ends it; a semicolon
 * followed by anything but blanks and comments is refused.
 */
export function oneStatement(raw: string, whole: string): { code: string; text: string } {
  const semicolon = whole.indexOf(";");
  if (semicolon !== -1 && /[^\s;]/.test(whole.slice(semicolon))) {
    throw new Refusal("one statement per call: a semicolon may only end the statement");
  }
  // The code keeps the text's offsets: both are cut at the semicolon.
  return {
    code: semicolon === -1 ? whole : whole.slice(0, semicolon),
    text: (semicolon === -1 ? raw : raw.slice(0, semicolon)).trimEnd(),
  };
}

/** EXECUTE IMMEDIATE, PREPARE, EXECUTE and DEALLOCATE (and DROP PREPARE), as code. */
export const DYNAMIC_PREPARATION_RE = keyword("EXECUTE|PREPARE|DEALLOCATE");

/**
 * Refuses dynamic preparation, which runs a statement held in a string, where
 * no reading of the text sees it: MariaDB runs EXECUTE IMMEDIATE inside a
 * compound statement it prepares (verified on 11.4). Read on the code, so the
 * words in a string, a comment or a quoted name do not count.
 */
export function refuseDynamicPreparation(code: string, tool: ToolKind): void {
  if (DYNAMIC_PREPARATION_RE.test(code)) {
    throw new Refusal(
      `dynamic preparation (EXECUTE IMMEDIATE, PREPARE, EXECUTE, DEALLOCATE) is refused by the ${tool} tool: it would run a statement held in a string, which no check of this tool reads. Write the statement itself; quote a name spelled like one of these words with backticks`,
    );
  }
}

/** What a WITH's common table expressions are made of, as the refusals say it. */
export const CTE_SHAPE =
  "each a name, an optional column list, AS and a body in parentheses, separated by commas";

/** The statements a WITH may lead, as MySQL and MariaDB read one. */
const MYSQL_WITH_MAINS = /^(?:SELECT|TABLE|VALUES|UPDATE|DELETE)$/i;

/**
 * The statement a WITH leads, read through its common table expressions:
 * WITH [RECURSIVE] name [(columns)] AS (body) [, name …], then the word right
 * after the last body, which must be one of `mains` (by default SELECT, TABLE,
 * VALUES, UPDATE or DELETE). With `materialized`, PostgreSQL's
 * `AS [NOT] MATERIALIZED (body)` is read too. Null when anything else sits
 * outside parentheses before it: a word this reading cannot place there could
 * be what the server reads as the statement.
 */
export function mainKeyword(
  code: string,
  { mains = MYSQL_WITH_MAINS, materialized = false } = {},
): { word: string; end: number } | null {
  // Outside parentheses: words, quoted names (a run of `?` in the code), parentheses, commas.
  const tokens = new RegExp(`${WORD}|\\?+|\\(|\\)|,|\\S`, "g");
  const isName = (t: string) => new RegExp(`^(?:${WORD}|\\?+)$`).test(t);
  let depth = 0;
  let next: "with" | "recursive" | "name" | "columns" | "as" | "not" | "body" | "main" = "with";
  for (const m of code.matchAll(tokens)) {
    const t = m[0];
    const upper = t.toUpperCase();
    if (depth > 0) {
      if (t === "(") depth++;
      else if (t === ")") depth--;
    } else if (next === "with") {
      if (upper !== "WITH") return null;
      next = "recursive";
    } else if (next === "recursive" && upper === "RECURSIVE") {
      next = "name";
    } else if (next === "recursive" || next === "name") {
      if (!isName(t)) return null;
      next = "columns";
    } else if (next === "columns" && t === "(") {
      depth = 1;
      next = "as";
    } else if (next === "columns" || next === "as") {
      if (upper !== "AS") return null;
      next = "body";
    } else if (materialized && next === "body" && upper === "NOT") {
      next = "not";
    } else if (materialized && (next === "body" || next === "not") && upper === "MATERIALIZED") {
      next = "body";
    } else if (next === "body") {
      if (t !== "(") return null;
      depth = 1;
      next = "main";
    } else if (t === ",") {
      next = "name";
    } else if (mains.test(t)) {
      return { word: upper, end: m.index + t.length };
    } else {
      return null;
    }
  }
  return null;
}

export const startsWith = (form: string) => new RegExp(`^${BLANK}*${form}${WORD_END}`, "i");

/**
 * Barrier two: the statement as a prepared statement, never the text protocol
 * (which runs every statement of a multi-statement text). The text is passed
 * as the one string of a template-strings array, which is what a tagged
 * template hands Bun, and Bun prepares a tagged template: verified against
 * MySQL 8.4 by the tests, which call this function directly. On PostgreSQL it
 * goes out in the extended protocol (Parse, Bind, Execute), where the server
 * refuses a second statement (42601, verified on 16 and 17). The other
 * composition, a nested `unsafe` fragment, is prepared too, but on a reserved
 * connection that closes mid-statement it leaves a rejection nobody can handle
 * (Bun 1.4.2), which would end the process.
 */
export type Reserved = Awaited<ReturnType<SQL["reserve"]>>;

export function sendStatement(
  session: SQL | Reserved,
  statement: string,
): Promise<Record<string, unknown>[]> {
  const strings = Object.assign([statement], { raw: [statement] });
  return session(strings as unknown as TemplateStringsArray) as Promise<Record<string, unknown>[]>;
}

export interface SqlError {
  code?: string;
  /** MySQL's error number, or PostgreSQL's SQLSTATE (`42601`). */
  errno?: number | string;
  message?: string;
}

export const asSqlError = (err: unknown): SqlError =>
  typeof err === "object" && err !== null ? (err as SqlError) : { message: String(err) };

export function describeSqlError(e: SqlError, dialect: { label: string }): string {
  const message = e.message || "no message";
  return e.errno
    ? `${dialect.label} error ${e.errno}: ${message}`
    : `${e.code ?? "error"}: ${message}`;
}

/** The server's error on the agent's statement: never scrubbed (see `redact`). */
export class StatementFailure extends Error {}

/**
 * Refused before any statement of the agent: an account or a server the tools
 * do not work with. A refusal the agent can relay, never a failure.
 */
export class UnsupportedSession extends ConfigError {}

/** What opening a session needs of a connection: Bun's reserved connection, or a test's. */
export interface SessionConnection {
  unsafe(query: string): PromiseLike<unknown>;
}
