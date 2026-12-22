// SPDX-License-Identifier: Apache-2.0

/**
 * The PostgreSQL engine: its reading of a statement (its own lexer), the two
 * tools' rules, the session it opens and the account it accepts. The relay,
 * the limits, cancellation and the MCP surface are shared (`index.ts`).
 *
 * What holds a read, in order of strength (verified on 14, 16 and 17):
 *  - the account: a superuser, a role with REPLICATION, or a member, however
 *    indirect, of a predefined role other than pg_database_owner and
 *    pg_use_reserved_connections (pg_read_server_files, pg_signal_backend,
 *    pg_read_all_data, pg_monitor and the like) is refused by both tools;
 *  - the transaction: READ ONLY, NOT DEFERRABLE, with `statement_timeout`,
 *    `lock_timeout` and `idle_in_transaction_session_timeout` set LOCAL and read
 *    back. It stops INSERT, nextval, setval, lo_create, SELECT FOR UPDATE and a
 *    SECURITY DEFINER function that writes. It does not stop what leaves the
 *    session: dblink opens another connection that writes (verified), and
 *    pg_advisory_lock, pg_notify, set_config and txid_current all run;
 *  - the session: every call opens a new one and closes it, so a session lock,
 *    a setting or a temporary table does not outlive the call;
 *  - the text, defence in depth: the functions that act outside the
 *    transaction (files, large objects, other servers, other sessions, the
 *    server's administration, advisory locks, settings, a statement held in a
 *    string) and the relations that hold other sessions' statements or
 *    secrets are refused by name.
 *
 * One statement per call: the agent's text goes out in the extended protocol
 * (`sendStatement`), where the server refuses a second statement (42601,
 * "cannot insert multiple commands into a prepared statement"), and the
 * lexer refuses a semicolon before the end. A read runs as a cursor over a
 * materialized common table expression, which the server stops at 501 rows:
 * `DECLARE … SCROLL CURSOR FOR WITH appstrate_q AS MATERIALIZED (…) SELECT *
 * FROM appstrate_q`, then FETCH 501. A second FETCH of the first row, as an
 * array, tells duplicate column names, which Bun's rows (objects) merge.
 *
 * The lexer reads what PostgreSQL reads differently from MySQL: `--` to the
 * end of the line whatever follows it, nested `/* … *\/`, `'…'` with
 * standard_conforming_strings on (set and read back: a backslash is a plain
 * character there), `E'…'` with backslash escapes, `"…"` names, `$tag$…$tag$`
 * strings, `::` casts, `[…]` subscripts and `:` slices (no label exists outside
 * a function body, so the colon MySQL's tools refuse is accepted here). It
 * refuses what it cannot read the way every supported server does: a quote
 * joined to a word other than E, N, B or X, a `U&"…"` name (its escapes spell a
 * name no check sees), a `$` that opens nothing, a parameter, control
 * characters (a vertical tab is a blank to 16 and later only), and a string
 * followed, after blanks and comments, by another quote: PostgreSQL joins
 * `'…'` to a `'…'` after a blank holding a line break, in the first one's mode,
 * so `E'a'` then a line then `'\' '` is one E string whose `\'` is a quote.
 */

import {
  ANALYZE_RE,
  BLANK,
  CTE_SHAPE,
  DYNAMIC_PREPARATION_RE,
  FIRST_WORD_RE,
  INTO_RE,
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
  sendStatement,
  startsWith,
  type Reserved,
  type SessionConnection,
  type SqlError,
  type ToolKind,
  type Warning,
} from "./common.ts";

export const LABEL = "PostgreSQL";
/** The oldest series read for: `server_version_num`, which the server computes and no setting changes. */
const MIN_SERVER_VERSION_NUM = 140000;

// ──────────────────────────────── lexer ───────────────────────────────

/** A character PostgreSQL takes into a bare name: ASCII letters, digits, `_`, `$`, and any non-ASCII one. */
const NAME_CHAR_RE = /[A-Za-z0-9_$\x80-￿]/;
/** The name characters that end `before`: the word a quote or a `$` is joined to. */
const joinedWord = (before: string) => /[A-Za-z0-9_$\x80-￿]*$/.exec(before)![0];
/** What opens a dollar-quoted string: `$$` or `$tag$`, a tag being a name without `$`. */
const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_\x80-￿][A-Za-z0-9_\x80-￿]*)?\$/;

const CONTINUED =
  "a string followed, after blanks and comments, by another quote is refused: PostgreSQL joins two strings split by a line break into one, read in the first one's mode (E'…' takes backslash escapes in both parts), which this tool does not read alike. Write the string in one piece, or join the parts with ||";

/** The first index from `i` past blanks and comments; an unterminated comment runs to the end. */
function pastBlanks(text: string, i: number): number {
  for (;;) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") i++;
    else if (c === "-" && text[i + 1] === "-") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (depth > 0 && i < text.length) {
        if (text[i] === "/" && text[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
    } else return i;
  }
}

/**
 * `text` with its comments blanked and its strings and quoted names replaced
 * by `?`, character for character, as PostgreSQL's lexer reads them with
 * standard_conforming_strings on (see the file's header). With
 * `unwrapIdentifiers`, a quoted name is kept as code instead, each character
 * a bare name may not hold turned into `filler`.
 */
export function pgCodeOf(text: string, unwrapIdentifiers = false, filler = " "): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "-" && text[i + 1] === "-") {
      let j = i + 2;
      while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j++;
      out += " ".repeat(j - i);
      i = j;
    } else if (c === "/" && text[i + 1] === "*") {
      // PostgreSQL nests block comments: `/* /* */ DROP … */` is one comment.
      let depth = 1;
      let j = i + 2;
      while (depth > 0) {
        if (j >= text.length) throw new Refusal("the statement has an unterminated /* comment");
        if (text[j] === "/" && text[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (text[j] === "*" && text[j + 1] === "/") {
          depth--;
          j += 2;
        } else j++;
      }
      out += " ".repeat(j - i);
      i = j;
    } else if (c === "'") {
      // The word joined to the quote says what kind of string opens: none, E (backslash
      // escapes), or N, B and X, which end like a plain one. Read on the code, where an
      // earlier string or name is `?`.
      const prefix = joinedWord(out).toUpperCase();
      if (prefix !== "" && prefix !== "E" && prefix !== "N" && prefix !== "B" && prefix !== "X") {
        throw new Refusal(
          `a quote joined to a word (${prefix}'…) reads differently from one PostgreSQL release to another: put a space before the quote, or write E'…' for backslash escapes`,
        );
      }
      let j = i + 1;
      for (;;) {
        if (j >= text.length) throw new Refusal("the statement has an unterminated ' quote");
        if (prefix === "E" && text[j] === "\\") j += 2;
        else if (text[j] === "'" && text[j + 1] === "'") {
          // The server ends B'…' and X'…' at the first quote: what follows would be read apart.
          if (prefix === "B" || prefix === "X") {
            throw new Refusal(
              "a doubled quote inside B'…' or X'…' is refused: PostgreSQL ends a bit string at its first quote. A bit string holds digits only",
            );
          }
          j += 2;
        } else if (text[j] === "'") break;
        else j++;
      }
      // Refused whatever separates them, rather than read as the server joins them.
      if (text[pastBlanks(text, j + 1)] === "'") throw new Refusal(CONTINUED);
      out += "?".repeat(j + 1 - i);
      i = j + 1;
    } else if (c === '"') {
      if (/U&$/i.test(out) && !NAME_CHAR_RE.test(out.at(-3) ?? "")) {
        throw new Refusal(
          'a Unicode-escaped name (U&"…") is refused: its escapes spell a name no check of this tool reads. Write the name itself, in double quotes',
        );
      }
      let j = i + 1;
      for (;;) {
        if (j >= text.length) throw new Refusal('the statement has an unterminated " quote');
        if (text[j] === '"' && text[j + 1] === '"') j += 2;
        else if (text[j] === '"') break;
        else j++;
      }
      // A quoted name names a function or a relation as a bare one does, folded or not.
      out += unwrapIdentifiers
        ? ` ${text.slice(i + 1, j).replace(/[^A-Za-z0-9_$\x80-￿]/g, filler)} `
        : "?".repeat(j + 1 - i);
      i = j + 1;
    } else if (c === "$") {
      // Inside a name (`a$b`), PostgreSQL takes `$` into it; after digits alone (`1$a$`), it
      // opens a string. After a number joined to letters (`1a$`, `1e5$`, `0x1F$`), 14 reads
      // a name from the first letter and later releases refuse the number: refused.
      const word = joinedWord(out);
      if (word !== "" && !/^[0-9]+$/.test(word)) {
        if (/^[0-9]/.test(word)) {
          throw new Refusal(
            "a `$` joined to a number written with letters (1a$, 1e5$, 0x1F$) is refused: PostgreSQL releases split it differently into a number, a name and a dollar-quoted string. Put a space before the `$`",
          );
        }
        out += c;
        i++;
        continue;
      }
      const tag = DOLLAR_TAG_RE.exec(text.slice(i))?.[0];
      if (!tag) {
        throw new Refusal(
          /^\$[0-9]/.test(text.slice(i))
            ? "parameters ($1, $2 …) are refused: the statement is sent with none, so write each value in it"
            : "a `$` that opens no dollar-quoted string ($$…$$ or $tag$…$tag$) is refused",
        );
      }
      const close = text.indexOf(tag, i + tag.length);
      if (close === -1) {
        throw new Refusal(`the statement has an unterminated ${tag} dollar-quoted string`);
      }
      // The server reads two strings here, but a quote after a string is refused alike.
      if (text[pastBlanks(text, close + tag.length)] === "'") throw new Refusal(CONTINUED);
      out += "?".repeat(close + tag.length - i);
      i = close + tag.length;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * Control characters but tab, line feed, form feed and carriage return, and
 * DEL. A vertical tab is a blank to PostgreSQL 16 and later, a syntax error
 * before: refused, so every release reads the text alike.
 */
const hasPgControl = (text: string) =>
  [...text].some((c) => {
    const n = c.charCodeAt(0);
    return n === 127 || (n < 32 && c !== "\t" && c !== "\n" && c !== "\f" && c !== "\r");
  });

/** A call of one of `names`, on the code with quoted names unwrapped, any case. */
const calls = (names: string) =>
  new RegExp(`(?<![A-Za-z_$\\x80-\\uFFFF])(?:${names})(?![A-Za-z0-9_$\\x80-\\uFFFF])\\s*\\(`, "i");
/** One of `names` as a word, on the code with quoted names unwrapped, any case. */
const names = (list: string) =>
  new RegExp(`(?<![A-Za-z0-9_$\\x80-\\uFFFF])(?:${list})(?![A-Za-z0-9_$\\x80-\\uFFFF])`, "i");
/** A denied function as the refusal names it: `name()` when the text calls it, `name` otherwise. */
const named = (match: RegExpExecArray, text: string) => {
  const name = match[0].replace(/\s*\($/, "");
  const called = match[0].endsWith("(") || /^\s*\(/.test(text.slice(match.index + match[0].length));
  return called ? `${name}()` : name;
};

/**
 * Relations either tool refuses to name: other sessions' statements
 * (pg_stat_activity, pg_stat_statements), password hashes (pg_authid,
 * pg_shadow), the passwords of foreign servers and subscriptions
 * (pg_user_mapping[s], pg_subscription), the server's access and settings
 * files (pg_show_all_file_settings reads the settings files too), the
 * settings each role and database gets at login (pg_db_role_setting), large
 * objects and the planner's samples of every table's values.
 * Most need privileges the account check refuses; this is defence in depth.
 */
const PROTECTED_RELATIONS_RE = names(
  "pg_authid|pg_shadow|pg_user_mappings?|pg_hba_file_rules|pg_ident_file_mappings|pg_file_settings|pg_show_all_file_settings|pg_db_role_setting|pg_stat_activity|pg_stat_statements(?:_info)?|pg_subscription|pg_largeobject(?:_metadata)?|pg_statistic(?:_ext_data)?",
);

/**
 * Functions either tool refuses to call: they act outside the statement's
 * transaction, which READ ONLY does not stop (verified: dblink_exec writes
 * through another connection, pg_advisory_lock and pg_notify run, set_config
 * changes the session), or read outside the database. Refused as words,
 * wherever the name appears: PostgreSQL calls a function of one argument by
 * the attribute notation too, `(x).name` (verified on 17 with a text argument:
 * ('/etc/hostname'::text).pg_read_file reads the file), and a type an
 * extension declares (http_request) is named like its functions. Large
 * objects alone are refused as calls, `lo_…(`, a column named lo_… being
 * common: their one-argument functions are refused as words.
 */
const SERVER_EFFECTS = [
  // Files on the database server.
  "pg_read_file",
  "pg_read_binary_file",
  "pg_stat_file",
  "pg_ls_[a-z_]*",
  "pg_file_[a-z_]*",
  "pg_logdir_ls",
  "pg_current_logfile",
  // Large objects, which import and export files.
  "lo_[a-z_]*",
  "loread",
  "lowrite",
  // Other servers.
  "dblink[a-z_]*",
  "postgres_fdw[a-z_]*",
  // Extensions: a statement held in a string (tablefunc's crosstab and connectby),
  // requests to other servers (http, pg_net's net.http_*), background sessions.
  "crosstab[0-9]*",
  "connectby",
  // pgsql-http's functions and types, as http--1.7.sql creates them: a column that
  // only starts like them (http_status, https_only) stays a column, and urlencode,
  // a local function that sends no request, stays accepted.
  "http",
  "http_(?:get|post|put|patch|delete|head|headers?|request|response|method)",
  "http_(?:set|reset|list)_curlopt",
  "pg_background[a-z_]*",
  // A statement held in a string, which no reading of the text sees.
  "query_to_xml[a-z_]*",
  "cursor_to_xml[a-z_]*",
  // A relation or a schema named in a string, which no reading of the text sees.
  "table_to_xml[a-z_]*",
  "schema_to_xml[a-z_]*",
  "database_to_xml[a-z_]*",
  "ts_stat",
  "ts_rewrite",
  // Other sessions and the server.
  "pg_cancel_backend",
  "pg_terminate_backend",
  "pg_stat_get_activity",
  "pg_stat_get_backend_[a-z_]*",
  "pg_stat_statements[a-z_]*",
  "pg_stat_reset[a-z_]*",
  "pg_reload_conf",
  "pg_rotate_logfile[a-z_]*",
  "pg_switch_wal",
  "pg_switch_xlog",
  "pg_create_[a-z_]*",
  "pg_drop_replication_slot",
  "pg_copy_[a-z_]*",
  "pg_replication_[a-z_]*",
  "pg_logical_[a-z_]*",
  "pg_sync_replication_slots",
  "pg_backup_[a-z_]*",
  "pg_start_backup",
  "pg_stop_backup",
  "pg_promote",
  "pg_wal_replay_[a-z_]*",
  "pg_log_backend_memory_contexts",
  "pg_log_standby_snapshot",
  "pg_import_system_collations",
  "pg_notify",
  // Locks that outlive the statement, and settings.
  "pg_advisory[a-z_]*",
  "pg_try_advisory[a-z_]*",
  "set_config",
];
/** The large-object functions a single argument calls, found in pg_proc on 17. */
const LARGE_OBJECTS_OF_ONE = [
  "lo_close",
  "lo_creat",
  "lo_create",
  "lo_get",
  "lo_import",
  "lo_tell",
  "lo_unlink",
];
const SERVER_EFFECTS_RE = names(
  [...SERVER_EFFECTS.filter((n) => n !== "lo_[a-z_]*"), ...LARGE_OBJECTS_OF_ONE].join("|"),
);
const LARGE_OBJECT_CALLS_RE = calls("lo_[a-z_]*");
/** What extensions keep in a schema of their own and act through: pg_cron, pg_net, aws_s3, aws_lambda. */
const EXTENSION_SCHEMAS_RE = names(
  "(?:cron|aws_s3|aws_lambda)\\s*\\.\\s*[A-Za-z0-9_]+|net\\s*\\.\\s*(?:_?http[A-Za-z0-9_]*|_await_response|worker_restart|wake|wait_until_running)",
);
const SERVER_EFFECTS_TEXT =
  "files (pg_read_file, pg_ls_dir, pg_stat_file and the like), large objects (lo_import, lo_export…), other servers (dblink, postgres_fdw, http and pg_net's net.http_*), background sessions and schedules (pg_background, pg_cron's cron.*), aws_s3.* and aws_lambda.*, a statement held in a string (tablefunc's crosstab and connectby), a statement, a relation or a schema named in a string (query_to_xml, cursor_to_xml, table_to_xml, schema_to_xml, database_to_xml and their variants, ts_stat, ts_rewrite), other sessions and the server's administration (pg_cancel_backend, pg_terminate_backend, pg_stat_get_activity, pg_reload_conf, pg_switch_wal, replication slots, backups, pg_notify and the like), advisory locks (pg_advisory_lock, pg_try_advisory_lock…) and set_config";

/**
 * Functions that write a sequence, take a transaction id or write an index:
 * READ ONLY stops the first two, not txid_current, nor the BRIN and GIN
 * maintenance functions, which write the index of a table the role owns.
 */
const READ_WRITES_RE = names(
  "nextval|setval|txid_[a-z_]*|pg_current_xact_id[a-z_]*|brin_summarize_[a-z_]*|brin_desummarize_range|gin_clean_pending_list",
);

/** A statement that writes, anywhere in a read: a WITH body or a subquery's (WITH d AS (DELETE …)). */
const WRITE_WORD_RE = keyword("INSERT|UPDATE|DELETE|MERGE");
const LOCKING_READ_RE = keyword("FOR\\s+(?:NO\\s+KEY\\s+)?UPDATE|FOR\\s+(?:KEY\\s+)?SHARE");
const RETURNING_RE = keyword("RETURNING");
const SECURITY_DEFINER_RE = keyword("SECURITY\\s+DEFINER");
/**
 * What an ALTER may not touch, on the code: who owns the relation and what
 * protects it (triggers, rules, row-level security and its policies, replica
 * identity, tablespace, and DETACH PARTITION, which drops the trigger the
 * partitioned table set on the partition: verified on 14, 16 and 17). A
 * view's options are read on the names unwrapped, as a quoted option name is
 * the same option: security_invoker and security_barrier, refused in CREATE
 * VIEW too, and check_option, which ALTER may drop or loosen but CREATE VIEW
 * only sets.
 */
const ALTER_PROTECTIONS_RE = keyword(
  `OWNER|TRIGGER|RULE|ROW${BLANK}+LEVEL${BLANK}+SECURITY|POLICY|REPLICA${BLANK}+IDENTITY|TABLESPACE|DETACH${BLANK}+PARTITION`,
);
const VIEW_SECURITY_RE = keyword("security_invoker|security_barrier");
const VIEW_OPTIONS_RE = keyword("security_invoker|security_barrier|check_option");
const ALTER_PROTECTIONS_TEXT =
  "OWNER, TRIGGER, RULE, ROW LEVEL SECURITY, POLICY, REPLICA IDENTITY, TABLESPACE, DETACH PARTITION, security_invoker, security_barrier and check_option";

/**
 * CREATE OR REPLACE VIEW: the server replaces the view with the options the
 * statement gives, so one without WITH drops security_barrier, security_invoker
 * and check_option (verified on 14, 16 and 17) without an ALTER.
 */
const OR_REPLACE_VIEW_RE = startsWith(
  `CREATE${BLANK}+OR${BLANK}+REPLACE${BLANK}+(?:(?:TEMP|TEMPORARY)${BLANK}+)?(?:RECURSIVE${BLANK}+)?VIEW`,
);

/**
 * CASCADE in an ALTER, a DROP or a TRUNCATE drops or empties what depends on
 * the object, whoever it protects: the policy of another table that reads it,
 * a trigger on a dropped column, the rows of the tables whose foreign keys
 * point at it. RESTRICT, the default, makes the server refuse instead.
 */
const CASCADE_RE = keyword("CASCADE");

/** The settings view, whose UPDATE is a SET (`UPDATE pg_settings SET setting = …`). */
const SETTINGS_RELATION_RE = names("pg_settings");

/** A statement as both tools read it: its code, its text as sent, and its code with names unwrapped. */
interface PgStatement {
  code: string;
  text: string;
  unwrapped: string;
}

/**
 * The reading both tools share: what the lexer cannot read alike on every
 * server, a second statement, dynamic preparation, and the relations and
 * functions either refuses.
 */
function readStatement(raw: string, tool: ToolKind): PgStatement {
  if (hasPgControl(raw)) {
    throw new Refusal(
      "control characters are refused, except tab, line feed, form feed and carriage return (a vertical tab is not a blank to every PostgreSQL release)",
    );
  }
  const whole = pgCodeOf(raw);
  const { code, text } = oneStatement(raw, whole);
  const unwrapped = pgCodeOf(text, true, "_");
  if (DYNAMIC_PREPARATION_RE.test(code)) {
    throw new Refusal(
      `dynamic preparation (PREPARE, EXECUTE, DEALLOCATE) is refused by the ${tool} tool: it would run a statement prepared out of this tool's sight. Write the statement itself; quote a name spelled like one of these words with double quotes`,
    );
  }
  const relation = PROTECTED_RELATIONS_RE.exec(unwrapped);
  if (relation) {
    throw new Refusal(
      `${relation[0]} is refused by the ${tool} tool: it holds other sessions' statements, password hashes, the secrets of other servers, or the server's own files and samples, which only the database administrator should read`,
    );
  }
  const extension = EXTENSION_SCHEMAS_RE.exec(unwrapped);
  if (extension) {
    throw new Refusal(
      `${extension[0].replace(/\s+/g, "")} is refused by the ${tool} tool: it belongs to an extension that runs statements on a schedule or acts outside the database (pg_cron's cron.*, pg_net's net.http_*, aws_s3.*, aws_lambda.*)`,
    );
  }
  const effect = SERVER_EFFECTS_RE.exec(unwrapped) ?? LARGE_OBJECT_CALLS_RE.exec(unwrapped);
  if (effect) {
    throw new Refusal(
      `${named(effect, unwrapped)} is refused by the ${tool} tool: it acts outside the statement's transaction or outside the database, which the tool's limits do not cover. Refused by name wherever it appears, a call, the attribute notation (x).name that calls it too, or a type or a column named like it: ${SERVER_EFFECTS_TEXT}`,
    );
  }
  return { code, text, unwrapped };
}

/** What a WITH may lead on PostgreSQL. */
const PG_WITH_MAINS = /^(?:SELECT|TABLE|VALUES|INSERT|UPDATE|DELETE|MERGE)$/i;
const READ_KINDS = new Set(["SELECT", "WITH", "TABLE", "VALUES"]);

/** A SHOW of one setting, `name` or `extension.name`: SHOW ALL is refused (pg_settings lists them). */
const SHOW_ONE_RE = new RegExp(
  `^${BLANK}*SHOW${BLANK}+[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)?${BLANK}*$`,
  "i",
);

export interface PgReadPlan {
  /** `cursor`: read through a cursor the server stops at 501 rows; `listing`: SHOW and EXPLAIN, read whole then cut. */
  kind: "cursor" | "listing";
  /** The statement as written, its one terminating semicolon dropped. */
  text: string;
}

/**
 * The read tool's guard on PostgreSQL: the shared reading, then a read type
 * as the first word, and what a read never needs.
 */
export function planPgRead(raw: string): PgReadPlan {
  const { code, text, unwrapped } = readStatement(raw, "read");
  const accepted = "only read statements are accepted (SELECT, WITH, TABLE, VALUES, EXPLAIN, SHOW)";
  const [first] = leadingWords(code, 1);
  if (!first) {
    throw new Refusal(
      `${accepted}; this one ${text.trim() ? "starts with no keyword" : "is empty"}`,
    );
  }
  if (!READ_KINDS.has(first) && first !== "EXPLAIN" && first !== "SHOW") {
    throw new Refusal(`${accepted}; this one starts with ${first}`);
  }
  const joined =
    "the statement's first word must be followed by a space, `(` or the end, and so must the SELECT, TABLE or VALUES a WITH leads: a character joined to it (a quote, a non-ASCII letter) makes it another word to the server";
  if (!FIRST_WORD_RE.test(code)) throw new Refusal(joined);
  if (first === "WITH") {
    const main = mainKeyword(code, { mains: PG_WITH_MAINS, materialized: true });
    if (!main) {
      throw new Refusal(
        `a WITH must lead a SELECT, TABLE or VALUES written right after its common table expressions, ${CTE_SHAPE} (AS MATERIALIZED and AS NOT MATERIALIZED included; SEARCH and CYCLE are not read): write its main SELECT without parentheses, and nothing between the last body and it (WITH c AS (…) SELECT … FROM c)`,
      );
    }
    if (!WORD_END_RE.test(code.slice(main.end))) throw new Refusal(joined);
    if (!READ_KINDS.has(main.word)) {
      throw new Refusal(`this tool reads, and a WITH that leads ${main.word} writes`);
    }
  }
  if (first === "SHOW" && (!SHOW_ONE_RE.test(code) || leadingWords(code, 2)[1] === "ALL")) {
    throw new Refusal(
      "SHOW runs here for one setting (SHOW search_path, SHOW server_version): read the others from pg_settings",
    );
  }
  // The cursor's envelope must hold: a `)` the statement did not open would close it.
  if (!balanced(code)) {
    throw new Refusal(
      "unbalanced parentheses: every closing parenthesis needs its opening one in the same statement",
    );
  }
  if (LOCKING_READ_RE.test(code)) {
    throw new Refusal(
      "locking reads (FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE, FOR KEY SHARE) are refused by the read tool",
    );
  }
  const writing = WRITE_WORD_RE.exec(code);
  if (writing) {
    throw new Refusal(
      `a statement that writes (${writing[0].toUpperCase()}) is refused by the read tool, in a WITH body or a subquery too: quote a name spelled like it with double quotes`,
    );
  }
  if (INTO_RE.test(code)) {
    throw new Refusal("INTO (SELECT … INTO creates a table) is refused by the read tool");
  }
  const writes = READ_WRITES_RE.exec(unwrapped);
  if (writes) {
    throw new Refusal(
      `${named(writes, unwrapped)} is refused by the read tool, wherever the name appears (the attribute notation (x).name calls it too): it advances a sequence, takes a transaction id or writes an index, which a read never does (currval and lastval read a sequence)`,
    );
  }
  if (first === "EXPLAIN" || first === "SHOW") {
    // Read on the names unwrapped: EXPLAIN ("analyze") runs the statement too.
    if (ANALYZE_RE.test(unwrapped)) {
      throw new Refusal("EXPLAIN with ANALYZE runs the statement: refused by the read tool");
    }
    return { kind: "listing", text };
  }
  return { kind: "cursor", text };
}

/** The cursor the read tool fetches from, in the transaction the session holds. */
const CURSOR = "appstrate_c";

/**
 * The row limit's envelope: a cursor over a materialized common table
 * expression. The server computes rows as they are fetched, and the second
 * FETCH reads the first row back from the materialized rows, never running the
 * statement's expressions again. Closed on a new line, so an end-of-line
 * comment cannot swallow it, and kept whole by the parenthesis rule.
 */
export function pgCursorStatement(text: string): string {
  return `DECLARE ${CURSOR} SCROLL CURSOR FOR WITH appstrate_q AS MATERIALIZED (\n${text}\n) SELECT * FROM appstrate_q`;
}

/** Thrown when two columns share a name: Bun's rows would keep one of them. */
const DUPLICATE_COLUMNS =
  "two columns share a name, and only one of them would reach you: give each a distinct alias (for example `a.id AS a_id, b.id AS b_id`; an expression without an alias is named ?column?)";

/**
 * Runs a read on the session: SHOW and EXPLAIN as they are, anything else
 * through the cursor, at most MAX_ROWS + 1 rows.
 */
export async function runPgRead(
  session: Reserved,
  plan: PgReadPlan,
): Promise<Record<string, unknown>[]> {
  if (plan.kind === "listing") return sendStatement(session, plan.text);
  await sendStatement(session, pgCursorStatement(plan.text));
  const rows = (await session.unsafe(`FETCH FORWARD ${MAX_ROWS + 1} FROM ${CURSOR}`)) as Record<
    string,
    unknown
  >[];
  if (rows.length > 0) {
    const [first] = (await session
      .unsafe(`FETCH ABSOLUTE 1 FROM ${CURSOR}`)
      .values()) as unknown[][];
    if (first && first.length !== Object.keys(rows[0]!).length) {
      throw new StatementFailure(DUPLICATE_COLUMNS);
    }
  }
  return rows;
}

/**
 * The forms the write tool runs, by their first words on the code: data
 * changes, and the structure of tables, indexes and views. Anything else is
 * refused: DO, CALL, COPY in every form, functions, procedures, triggers,
 * rules, extensions, schemas, databases, foreign servers and tables, roles,
 * GRANT and REVOKE, SET, RESET, LISTEN, NOTIFY, LOCK, VACUUM and the like.
 */
const PG_WRITE_FORMS = [
  startsWith("(?:INSERT|UPDATE|DELETE|MERGE)"),
  startsWith("TRUNCATE"),
  startsWith(
    `CREATE${BLANK}+(?:(?:GLOBAL|LOCAL)${BLANK}+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)${BLANK}+)?TABLE`,
  ),
  startsWith(`CREATE${BLANK}+(?:UNIQUE${BLANK}+)?INDEX`),
  startsWith(`CREATE${BLANK}+(?:(?:TEMP|TEMPORARY)${BLANK}+)?(?:RECURSIVE${BLANK}+)?VIEW`),
  startsWith(`ALTER${BLANK}+(?:TABLE|INDEX|VIEW)`),
  startsWith(`DROP${BLANK}+(?:TABLE|INDEX|VIEW)`),
];

const PG_WRITE_FORMS_TEXT =
  "INSERT, UPDATE, DELETE, MERGE (PostgreSQL 15 and later), a WITH that leads one of them, TRUNCATE, CREATE [GLOBAL|LOCAL] [TEMP|TEMPORARY|UNLOGGED] TABLE, CREATE [UNIQUE] INDEX, CREATE [TEMP] [RECURSIVE] VIEW, ALTER TABLE (RENAME included), ALTER INDEX, ALTER VIEW, DROP TABLE, DROP INDEX and DROP VIEW";

/**
 * The write tool's guard on PostgreSQL: the shared reading, then one of its
 * forms. RETURNING is refused: the tool answers a count, and a read follows
 * with sql_query.
 */
export function planPgWrite(raw: string): string {
  const { code, text, unwrapped } = readStatement(raw, "write");
  const [first] = leadingWords(code, 1);
  if (!first) {
    throw new Refusal(`this statement ${text.trim() ? "starts with no keyword" : "is empty"}`);
  }
  if (SECURITY_DEFINER_RE.test(code)) {
    throw new Refusal(
      "SECURITY DEFINER is refused by the write tool: it makes code run with another role's rights",
    );
  }
  if (SETTINGS_RELATION_RE.test(unwrapped)) {
    throw new Refusal(
      "pg_settings is refused by the write tool: changing it changes the session's settings, which this tool fixes",
    );
  }
  const main =
    first === "WITH" ? mainKeyword(code, { mains: PG_WITH_MAINS, materialized: true }) : null;
  if (first === "WITH" && !main) {
    throw new Refusal(
      `this statement is not one the write tool runs (it starts with WITH): a WITH runs here only when it leads an INSERT, UPDATE, DELETE or MERGE right after its common table expressions, ${CTE_SHAPE} (WITH c AS (…) DELETE FROM t WHERE …)`,
    );
  }
  const kind = main?.word ?? first;
  if (READ_KINDS.has(kind) || kind === "EXPLAIN" || kind === "SHOW") {
    throw new Refusal(
      `this tool writes, and ${kind} reads: run it with sql_query, which limits and formats the rows`,
    );
  }
  if (RETURNING_RE.test(code)) {
    throw new Refusal(
      "RETURNING is refused by the write tool, which answers the number of rows changed: read the rows afterwards with sql_query",
    );
  }
  if ((first === "ALTER" || first === "DROP" || first === "TRUNCATE") && CASCADE_RE.test(code)) {
    throw new Refusal(
      "CASCADE is refused in ALTER, DROP and TRUNCATE by the write tool on PostgreSQL: it drops or empties what depends on the object, a policy or a trigger of another table included. The default behaviour, RESTRICT, is required: drop or empty what depends on it first, by name",
    );
  }
  if (first === "ALTER") {
    const touched = ALTER_PROTECTIONS_RE.exec(code) ?? VIEW_OPTIONS_RE.exec(unwrapped);
    if (touched) {
      throw new Refusal(
        `${touched[0]} is refused in ALTER by the write tool: it changes who owns a table or a view, or what protects it. Refused there: ${ALTER_PROTECTIONS_TEXT}; quote a name spelled like one of them with double quotes`,
      );
    }
  }
  const viewSecurity = first === "CREATE" ? VIEW_SECURITY_RE.exec(unwrapped) : null;
  if (viewSecurity) {
    throw new Refusal(
      `${viewSecurity[0]} is refused in CREATE VIEW by the write tool: it changes whose rights the view reads with, a trap for whoever reads it next`,
    );
  }
  if (OR_REPLACE_VIEW_RE.test(code)) {
    throw new Refusal(
      "CREATE OR REPLACE VIEW is refused by the write tool on PostgreSQL: the view it replaces loses the options the statement does not repeat (security_barrier, security_invoker, check_option). Write DROP VIEW, then CREATE VIEW, in two calls",
    );
  }
  const accepted = main
    ? WORD_END_RE.test(code.slice(main.end))
    : PG_WRITE_FORMS.some((f) => f.test(code));
  if (!accepted) {
    throw new Refusal(
      `this statement is not one the write tool runs (it starts with ${first}): it runs ${PG_WRITE_FORMS_TEXT}. Read with sql_query.`,
    );
  }
  return text;
}

// ─────────────────────────────── session ──────────────────────────────

/** What a schema name may be in the connection: a bare name, quoted when it is set. */
export const SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/**
 * The server's own schemas and the extensions' that act outside the database:
 * set as the search_path, they would let an unqualified name (schedule(…),
 * http_post(…)) reach what the checks refuse only qualified (cron.schedule).
 */
export const RESERVED_SCHEMA_RE = /^(?:cron|net|aws_s3|aws_lambda|information_schema|pg_.*)$/i;

/** A fork that answers in PostgreSQL's protocol, told by what the server evaluates. */
export interface PgServer {
  versionNum: number;
  banner: string;
  /** CockroachDB's own schema exists. */
  cockroach: boolean;
  /** YugabyteDB's own function exists. */
  yugabyte: boolean;
}

/**
 * Why the engine does not read for a server, or null. The release is
 * `server_version_num`, which the server computes; the forks are told by the
 * catalog objects only they have, and by version(), whose first word a fork
 * keeps for PostgreSQL but whose release it does not (Redshift answers 8.0).
 */
export function pgServerRefusal(server: PgServer): string | null {
  const only = "the PostgreSQL engine reads PostgreSQL 14 and later only";
  if (server.cockroach || /cockroach/i.test(server.banner)) {
    return `this server is CockroachDB, which speaks PostgreSQL's protocol but not its rules: ${only}`;
  }
  if (server.yugabyte || /yugabyte/i.test(server.banner)) {
    return `this server is YugabyteDB, which speaks PostgreSQL's protocol but not its rules: ${only}`;
  }
  if (/redshift/i.test(server.banner) || !/^PostgreSQL \d/.test(server.banner)) {
    return `this server is not PostgreSQL (${server.banner.slice(0, 80)}): ${only}`;
  }
  if (!Number.isInteger(server.versionNum) || server.versionNum < MIN_SERVER_VERSION_NUM) {
    return `PostgreSQL ${server.versionNum} (server_version_num) is older than 14: ${only}`;
  }
  return null;
}

/**
 * Extensions whose functions act outside the read-only transaction: other
 * connections (dblink), background sessions (pg_background), requests to
 * other servers (http, pg_net), schedules (pg_cron), AWS services (aws_s3,
 * aws_lambda).
 */
const OUTSIDE_EXTENSIONS = [
  "dblink",
  "pg_background",
  "http",
  "pg_net",
  "pg_cron",
  "aws_s3",
  "aws_lambda",
];

/** Predefined roles both tools accept a member of: neither reaches past the database. */
const HARMLESS_PREDEFINED_ROLES = new Set(["pg_database_owner", "pg_use_reserved_connections"]);

/** The account's attributes and what it may do, as the account check reads them. */
export interface PgAccount {
  superuser: boolean;
  replication: boolean;
  bypassrls: boolean;
  createrole: boolean;
  createdb: boolean;
  /** The predefined roles (`pg_…`) it is a member of, directly or not. */
  predefined: string[];
  /** Privileges that let it write in the database: INSERT, UPDATE, DELETE, TRUNCATE, CREATE. */
  writes: string[];
  /** The installed extensions, among OUTSIDE_EXTENSIONS, whose functions it can run. */
  extensions: string[];
  /** The foreign servers it can use: USAGE, or a user mapping for it or for PUBLIC. */
  servers: string[];
  /** The untrusted languages (plpython3u, plperlu…) of functions it can run. */
  languages: string[];
}

const PG_ACCOUNT_ADVICE: Record<ToolKind, string> = {
  read: "Use a dedicated role that can only read: CONNECT on the database, USAGE on the schema and SELECT on its tables, with no superuser or replication attribute and no predefined role (pg_read_server_files, pg_read_all_data, pg_monitor and the like).",
  write:
    "Use a dedicated role whose writes are limited to the application's tables, with no superuser, replication, BYPASSRLS, CREATEROLE or CREATEDB attribute and no predefined role (pg_read_server_files, pg_write_all_data, pg_monitor and the like).",
};

/**
 * The check of an account before any statement of the agent runs, or a
 * refusal. Both tools refuse a superuser, a role with REPLICATION, and a
 * member, however indirect, of any predefined role but pg_database_owner and
 * pg_use_reserved_connections: they read or write files on the server
 * (pg_read_server_files, pg_write_server_files, pg_execute_server_program),
 * signal other sessions (pg_signal_backend), see their statements
 * (pg_read_all_stats, pg_monitor), read secrets in the server's settings
 * (pg_read_all_settings) or reach every table, the catalogs that hold password
 * hashes included (pg_read_all_data, pg_write_all_data). An allowlist, so a
 * predefined role a later release adds is refused until it is read. The write
 * tool refuses BYPASSRLS, CREATEROLE and CREATEDB as well. Each attribute
 * and right counts on every role the account can SET ROLE to, as the role
 * takes them by SET ROLE, INHERIT or not. Both refuse what
 * acts outside the read-only transaction through the role: functions of
 * OUTSIDE_EXTENSIONS (other connections, background sessions, requests, schedules), foreign servers,
 * and functions in an untrusted language, which read files and open
 * connections on the server. A role whose attributes cannot be read is
 * refused: it fails closed.
 */
export function checkPgAccount(
  account: PgAccount | null,
  tool: ToolKind,
): { refusal: string } | { warning: Warning | null } {
  const advice = PG_ACCOUNT_ADVICE[tool];
  if (!account) {
    return {
      refusal: `the role's attributes and memberships could not be read (pg_roles), and the ${tool} tool refuses a role it cannot check. ${advice}`,
    };
  }
  if (account.superuser) {
    return {
      refusal: `this role is a superuser, or can become one by SET ROLE to a role it is a member of (INHERIT or not): it can read and write files on the database server and run programs there, which the ${tool} tool refuses. ${advice}`,
    };
  }
  if (account.replication) {
    return {
      refusal: `this role has the REPLICATION attribute, or can take it by SET ROLE: it can stream every change of the server, which the ${tool} tool refuses. ${advice}`,
    };
  }
  const predefined = account.predefined.filter((r) => !HARMLESS_PREDEFINED_ROLES.has(r));
  if (predefined.length > 0) {
    return {
      refusal: `this role is a member, directly or through other roles, of ${predefined.join(", ")}: predefined roles reach past the database (files and programs on the server, other sessions and their statements, the server's settings, every table and the catalogs that hold password hashes), which the ${tool} tool refuses. ${advice}`,
    };
  }
  const outside = outsideTransaction(account, tool);
  if (outside) return { refusal: `${outside} ${advice}` };
  if (tool === "write") {
    const attributes = [
      account.bypassrls && "BYPASSRLS",
      account.createrole && "CREATEROLE",
      account.createdb && "CREATEDB",
    ].filter((a): a is string => !!a);
    if (attributes.length > 0) {
      return {
        refusal: `this role has ${attributes.join(", ")}, itself or through a role it can SET ROLE to: it reaches past the application's tables (rows hidden by row-level security, other roles, other databases), which the write tool refuses. ${advice}`,
      };
    }
    return { warning: null };
  }
  const privileges = [
    ...account.writes,
    ...(account.createrole ? ["CREATEROLE"] : []),
    ...(account.createdb ? ["CREATEDB"] : []),
  ];
  if (privileges.length === 0) return { warning: null };
  return {
    warning: {
      code: "account_not_read_only",
      privileges,
      message: `this database role is not read-only (${privileges.join(", ")}). The read tool runs every statement in a read-only transaction and refuses what acts outside it, but only a role limited to reading guarantees that nothing is written: ask the database administrator for a role with SELECT only.`,
    },
  };
}

/** What the role can run outside the read-only transaction, and what to take away from it, or null. */
function outsideTransaction(account: PgAccount, tool: ToolKind): string | null {
  // pg_net queues a request with an INSERT, which the read tool's transaction refuses (verified);
  // what it does without one, restarting its worker, is refused by name (EXTENSION_SCHEMAS_RE).
  // Supabase grants it to every role, with no way for its client to revoke it.
  const extensions = account.extensions.filter((e) => tool === "write" || e !== "pg_net");
  if (extensions.length > 0) {
    const names = extensions.join(" and ");
    return `this role can run functions of the ${names} extension${extensions.length > 1 ? "s" : ""}, which open other connections, run statements in background sessions or on a schedule, or call services outside the database, none of which the read-only transaction sees or rolls back, and the ${tool} tool refuses it. Revoke EXECUTE on them from the role, from its groups and from PUBLIC, which the extension grants it to: REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA <the extension's schema> FROM PUBLIC, then from the role and its groups.`;
  }
  if (account.servers.length > 0) {
    const names = account.servers.join(", ");
    return `this role can use the foreign server${account.servers.length > 1 ? "s" : ""} ${names}, through USAGE or a user mapping: foreign tables read and write another server, outside the read-only transaction, which the ${tool} tool refuses. REVOKE USAGE ON FOREIGN SERVER <server> from the role, its groups and PUBLIC, and DROP USER MAPPING FOR <the role or PUBLIC> SERVER <server>.`;
  }
  if (account.languages.length > 0) {
    const names = account.languages.join(", ");
    return `this role can run functions written in ${names}, untrusted languages whose functions read files and open connections on the server, outside the read-only transaction, which the ${tool} tool refuses. Revoke EXECUTE on those functions from the role, its groups and PUBLIC; SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE NOT l.lanpltrusted AND l.lanname NOT IN ('internal', 'c') lists them.`;
  }
  return null;
}

/**
 * The account check's query: attributes, transitive memberships, the
 * privileges that write, and what reaches outside the transaction. The
 * privilege functions count PUBLIC and inherited grants; a user mapping
 * belongs to the role itself or to PUBLIC (umuser 0). The attributes and
 * the rights outside the transaction are read on every role it can reach by
 * SET ROLE (`reach`: pg_has_role MEMBER, which counts a NOINHERIT membership
 * and, from 16, one granted WITH SET FALSE: a superset). It runs with the
 * search_path at pg_catalog alone, read back in the same row: `oid = regclass`
 * and `oid = 0` have no exact operator in pg_catalog, so a client's exact one
 * would be chosen on the client's search_path (verified).
 */
const ACCOUNT_QUERY = `WITH reach AS (SELECT b.oid, b.rolname, b.rolsuper, b.rolreplication, b.rolbypassrls, b.rolcreaterole, b.rolcreatedb
    FROM pg_catalog.pg_roles b WHERE pg_catalog.pg_has_role(current_user, b.oid, 'MEMBER'))
SELECT EXISTS (SELECT 1 FROM reach WHERE rolsuper) AS superuser,
  EXISTS (SELECT 1 FROM reach WHERE rolreplication) AS replication,
  EXISTS (SELECT 1 FROM reach WHERE rolbypassrls) AS bypassrls,
  EXISTS (SELECT 1 FROM reach WHERE rolcreaterole) AS createrole,
  EXISTS (SELECT 1 FROM reach WHERE rolcreatedb) AS createdb,
  ARRAY(SELECT rolname::text FROM reach WHERE pg_catalog.left(rolname::text, 3) = 'pg_' ORDER BY 1) AS predefined,
  ARRAY(SELECT p FROM pg_catalog.unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p
        WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'f', 'm') AND n.nspname <> 'information_schema' AND pg_catalog.left(n.nspname::text, 3) <> 'pg_'
            AND CASE WHEN p IN ('INSERT', 'UPDATE') THEN pg_catalog.has_any_column_privilege(c.oid, p)
                     ELSE pg_catalog.has_table_privilege(c.oid, p) END)
        UNION ALL SELECT 'CREATE' WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
          WHERE n.nspname <> 'information_schema' AND pg_catalog.left(n.nspname::text, 3) <> 'pg_'
            AND pg_catalog.has_schema_privilege(n.oid, 'CREATE'))) AS writes,
  ARRAY(SELECT e.extname::text FROM pg_catalog.pg_extension e
        WHERE e.extname IN (${OUTSIDE_EXTENSIONS.map((x) => `'${x}'`).join(", ")}) AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
          JOIN pg_catalog.pg_proc p ON p.oid = d.objid CROSS JOIN reach x
          WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
            AND d.refobjid = e.oid AND d.deptype = 'e' AND pg_catalog.has_function_privilege(x.oid, p.oid, 'EXECUTE')) ORDER BY 1) AS extensions,
  ARRAY(SELECT s.srvname::text FROM pg_catalog.pg_foreign_server s
        WHERE EXISTS (SELECT 1 FROM reach x WHERE pg_catalog.has_server_privilege(x.oid, s.oid, 'USAGE'))
           OR EXISTS (SELECT 1 FROM pg_catalog.pg_user_mappings m
                      WHERE m.srvid = s.oid AND (m.umuser = 0 OR m.umuser IN (SELECT oid FROM reach))) ORDER BY 1) AS servers,
  ARRAY(SELECT DISTINCT l.lanname::text FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
        WHERE NOT l.lanpltrusted AND l.lanname NOT IN ('internal', 'c')
          AND EXISTS (SELECT 1 FROM reach x WHERE pg_catalog.has_function_privilege(x.oid, p.oid, 'EXECUTE')) ORDER BY 1) AS languages,
  pg_catalog.current_setting('search_path') = 'pg_catalog' AS catalog_path`;

/** Settings the read tool's transaction holds, each read back: the limits, in milliseconds. */
const TIMEOUTS = ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"];

/** The read tool's transaction, opened before the account check and the statement. */
export const PG_READ_SET_UP = [
  "BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY, NOT DEFERRABLE",
  ...TIMEOUTS.map((t) => `SET LOCAL ${t} = ${QUERY_TIMEOUT_MS}`),
];

/** The write tool's session: the same limits for the session, no transaction (some statements refuse one). */
export const PG_WRITE_SET_UP = TIMEOUTS.map((t) => `SET SESSION ${t} = ${QUERY_TIMEOUT_MS}`);

/**
 * Settings fixed on every session before the statement, then read back: a
 * string reads as the lexer reads it (standard_conforming_strings), in the
 * character set the lexer reads (client_encoding), and a name finds the
 * system's object before the client's (CVE-2018-1058). The account is checked
 * with the search_path at pg_catalog alone, where no client object is found;
 * then the search_path names the connection's schema, then pg_temp, so a
 * temporary object never masks another. pg_catalog is left out of that one,
 * which PostgreSQL reads as searched before the path (read back: the first of
 * current_schemas). Written first, pg_catalog would also become the schema an
 * unqualified CREATE TABLE writes to, which the role may not (verified on 14,
 * 16 and 17). Dates in UTC and ISO, as Bun reads them.
 */
const sessionSettings = [
  "SET SESSION standard_conforming_strings = on",
  "SET SESSION client_encoding = 'UTF8'",
  "SET SESSION search_path = pg_catalog",
  "SET SESSION TimeZone = 'UTC'",
  "SET SESSION DateStyle = 'ISO, YMD'",
];

/** The search_path of the agent's statement, set once the account is checked. */
const clientPath = (schema: string) => `SET SESSION search_path = "${schema}", pg_temp`;

/** pg_catalog's own equality: the read back runs on the client's search_path. */
const EQ = "OPERATOR(pg_catalog.=)";

/**
 * What the session must read back before the statement: each `true`, or the
 * call is refused. It runs on the client's search_path, so every comparison
 * is pg_catalog's operator, named, on operands of the same type.
 */
const readBack = (schema: string, tool: ToolKind) => `SELECT
  pg_catalog.current_setting('standard_conforming_strings') ${EQ} 'on' AS standard_conforming_strings,
  pg_catalog.current_setting('client_encoding') ${EQ} 'UTF8' AS client_encoding,
  pg_catalog.current_setting('search_path') ${EQ} pg_catalog.format('%I, pg_temp', '${schema}') AS search_path,
  (pg_catalog.current_schemas(true))[1] ${EQ} 'pg_catalog' AS pg_catalog_first,
  pg_catalog.current_setting('session_replication_role') ${EQ} 'origin' AS session_replication_role,
  pg_catalog.current_setting('transaction_read_only') ${EQ} '${tool === "read" ? "on" : "off"}' AS transaction_read_only,
  ${TIMEOUTS.map((t) => `(SELECT setting FROM pg_catalog.pg_settings WHERE name ${EQ} '${t}') ${EQ} '${QUERY_TIMEOUT_MS}' AS ${t}`).join(",\n  ")},
  EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname ${EQ} '${schema}') AS schema_exists,
  EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n,
            pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
          WHERE n.nspname ${EQ} '${schema}' AND a.grantee ${EQ} 0::pg_catalog.oid AND a.privilege_type ${EQ} 'CREATE') AS open_to_public`;

/**
 * Opens a session for a tool, before the agent's statement: the server, the
 * settings that change the reading, `setUp` (the read tool's transaction or
 * the write tool's limits), the account on pg_catalog's search_path, then the
 * client's search_path and the read back of all of them. Fails closed: a
 * setting that does not read back as set refuses the call.
 */
export async function openPgSession(
  conn: SessionConnection,
  tool: ToolKind,
  setUp: readonly string[],
  schema: string,
): Promise<{ connectionId: string; version: string; warnings: Warning[] }> {
  const [info] = (await conn.unsafe(
    "SELECT pg_catalog.pg_backend_pid() AS pid, pg_catalog.current_setting('server_version_num') AS num, pg_catalog.current_setting('server_version') AS version, pg_catalog.version() AS banner, pg_catalog.to_regnamespace('crdb_internal') IS NOT NULL AS cockroach, pg_catalog.to_regproc('yb_servers') IS NOT NULL AS yugabyte",
  )) as Array<Record<string, unknown>>;
  const connectionId = String(info?.pid);
  if (!/^\d+$/.test(connectionId)) throw new Error("the server reported no backend pid");
  const refusal = pgServerRefusal({
    versionNum: Number(info?.num),
    banner: String(info?.banner),
    cockroach: info?.cockroach === true,
    yugabyte: info?.yugabyte === true,
  });
  if (refusal) throw new UnsupportedSession(refusal);
  const refused = (why: string) =>
    new UnsupportedSession(
      `the ${tool} tool fixes the session's settings before the statement, and ${why}: the call is refused rather than run on a session it cannot vouch for`,
    );
  const set = async (statements: readonly string[]) => {
    try {
      for (const statement of statements) await conn.unsafe(statement);
    } catch (err) {
      throw refused(
        `one could not be set (${describeSqlError(asSqlError(err), { label: LABEL })})`,
      );
    }
  };
  await set([...sessionSettings, ...setUp]);
  const verdict = checkPgAccount(await readAccount(conn), tool);
  if ("refusal" in verdict) throw new UnsupportedSession(verdict.refusal);
  await set([clientPath(schema)]);
  let checks: Record<string, unknown> | undefined;
  try {
    [checks] = (await conn.unsafe(readBack(schema, tool))) as Array<Record<string, unknown>>;
  } catch (err) {
    throw refused(
      `they could not be read back (${describeSqlError(asSqlError(err), { label: LABEL })})`,
    );
  }
  if (checks?.schema_exists !== true) {
    throw new UnsupportedSession(
      `the connection's schema ${schema} does not exist in this database, or this role cannot see it: set the schema the application's tables are in`,
    );
  }
  const off = Object.entries(checks)
    .filter(([name, ok]) => name !== "schema_exists" && name !== "open_to_public" && ok !== true)
    .map(([name]) => name);
  if (off.length > 0) throw refused(`${off.join(", ")} did not read back as set`);
  const warnings: Warning[] = verdict.warning ? [verdict.warning] : [];
  if (checks.open_to_public === true) {
    warnings.push({
      code: "schema_open_to_public",
      message: `every role may create objects in the schema ${schema} (CREATE granted to PUBLIC, PostgreSQL's default for public before 15): another role could place there a function or an operator that a statement calls instead of the one it means. Ask the database administrator to REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC.`,
    });
  }
  return { connectionId, version: String(info?.version), warnings };
}

/** The account's row, or null when it cannot be read. */
async function readAccount(conn: SessionConnection): Promise<PgAccount | null> {
  try {
    const [row] = (await conn.unsafe(ACCOUNT_QUERY)) as Array<Record<string, unknown>>;
    if (!row || row.catalog_path !== true) return null;
    const flags = ["superuser", "replication", "bypassrls", "createrole", "createdb"] as const;
    if (!flags.every((f) => typeof row[f] === "boolean")) return null;
    const lists = ["predefined", "writes", "extensions", "servers", "languages"] as const;
    if (!lists.every((l) => Array.isArray(row[l]))) return null;
    return {
      superuser: row.superuser as boolean,
      replication: row.replication as boolean,
      bypassrls: row.bypassrls as boolean,
      createrole: row.createrole as boolean,
      createdb: row.createdb as boolean,
      predefined: (row.predefined as unknown[]).map(String),
      writes: (row.writes as unknown[]).map(String),
      extensions: (row.extensions as unknown[]).map(String),
      servers: (row.servers as unknown[]).map(String),
      languages: (row.languages as unknown[]).map(String),
    };
  } catch {
    return null;
  }
}

/** Cancels the statement of backend `pid` from a second session: true when the server signalled it. */
export async function cancelPgStatement(killer: SessionConnection, pid: string): Promise<boolean> {
  if (!/^\d+$/.test(pid)) return false;
  const [row] = (await killer.unsafe(
    `SELECT pg_catalog.pg_cancel_backend(${pid}) AS ok`,
  )) as Array<{
    ok: unknown;
  }>;
  return row?.ok === true;
}

/** query_canceled: the server's own statement_timeout, not a cancel someone else sent. */
export const isPgTimeLimit = (e: SqlError) =>
  e.errno === "57014" && /statement timeout/i.test(e.message ?? "");

/** The server's error, and what its lock timeout (55P03) means: the statement gave up and rolled back. */
function pgFailure(err: unknown): { e: SqlError; said: string } {
  const e = asSqlError(err);
  const said = describeSqlError(e, { label: LABEL });
  return {
    e,
    said:
      e.errno === "55P03"
        ? `${said}. The statement waited ${QUERY_TIMEOUT_MS / 1000} s for a lock another session holds, and PostgreSQL gave it up and rolled it back`
        : said,
  };
}

/** A failure of a read, in plain words. */
export function pgReadFailure(err: unknown): StatementFailure {
  if (err instanceof StatementFailure) return err;
  return new StatementFailure(pgFailure(err).said);
}

/** A failure of a write, in plain words. */
export function pgWriteFailure(err: unknown): StatementFailure {
  const { e, said } = pgFailure(err);
  if (e.errno === "42501") {
    return new StatementFailure(
      `${said}. The connection's database role is not allowed to do this: only the database administrator can grant it.`,
    );
  }
  return new StatementFailure(said);
}

/** The adapter's word for a server that speaks no TLS. */
export const isPgWithoutTls = (e: SqlError): boolean => e.code === "ERR_POSTGRES_TLS_NOT_AVAILABLE";
