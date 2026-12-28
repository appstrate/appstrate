#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0077 — a stored call of the platform's `run_and_wait` tool is renamed `start_run` (#2742):
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0077-start-run-tool-calls.ts [--apply]
 *
 * The tool lost its old name with no alias, and every reader keys on `start_run` (the run card,
 * the call's presentation, its connect offers, the replay to the model). The one stored field
 * naming it is `name` of an assistant entry's `tool_call` part in `transcript_entries`, whatever
 * its owner (a conversation or a run); a `tool_call_response` names no tool, only the call's `id`.
 * Only a call named exactly `run_and_wait` is renamed: text that mentions the name (a message, a
 * tool's response, a reasoning) is left as is, and so is an integration's namespaced
 * `<ns>__run_and_wait` (a remote server's tool, the platform's own MCP server reached through an
 * integration included), which the report counts. Display only, not a boot guard: the app may keep
 * serving. Shape of `0072`: dry run by default, `--apply` commits per page of 100 entries,
 * resumable, exits 1 when a call is left. Rows: UNMEASURED. Detail: `README.md`.
 */

import { parseArgs } from "node:util";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

const RETIRED_NAME = "run_and_wait";
const CURRENT_NAME = "start_run";

/** `entry` with each `run_and_wait` call named `start_run`, and how many it renamed. */
export function renameRunAndWaitCalls(entry: TranscriptEntryBody): {
  entry: TranscriptEntryBody;
  renamed: number;
} {
  if (entry.kind !== "message" || entry.role !== "assistant" || !Array.isArray(entry.parts)) {
    return { entry, renamed: 0 };
  }
  let renamed = 0;
  const parts = entry.parts.map((part) => {
    if (part.type !== "tool_call" || part.name !== RETIRED_NAME) return part;
    renamed++;
    return { ...part, name: CURRENT_NAME };
  });
  return renamed === 0 ? { entry, renamed } : { entry: { ...entry, parts }, renamed };
}

/** Assistant entries holding a call named exactly `run_and_wait`: what the script rewrites. */
const CANDIDATE = and(
  eq(transcriptEntries.kind, "message"),
  sql`${transcriptEntries.entry}::jsonb @> ${JSON.stringify({
    role: "assistant",
    parts: [{ type: "tool_call", name: RETIRED_NAME }],
  })}::jsonb`,
);

/** Entries calling a namespaced `<ns>__run_and_wait`: an integration's tool, never rewritten. */
const NAMESPACED = sql`${transcriptEntries.kind} = 'message' AND jsonb_path_exists(
  ${transcriptEntries.entry}::jsonb,
  '$.parts[*] ? (@.type == "tool_call" && @.name like_regex "^.+__run_and_wait$")'
)`;

type Counts = { entries: number; calls: number };

const PAGE_SIZE = 100;

/**
 * One keyset page after `after`. A writing page (`write` given) selects FOR UPDATE OF the entry;
 * the caller owns the transaction. A rewritten entry no longer matches, so the keyset carries on.
 */
async function scanPage(
  database: Pick<Db, "select">,
  after: number | undefined,
  counts: Counts,
  write?: (id: number, entry: TranscriptEntryBody) => Promise<void>,
): Promise<{ size: number; last: number | undefined }> {
  const page = database
    .select({ id: transcriptEntries.id, entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(and(CANDIDATE, after === undefined ? undefined : gt(transcriptEntries.id, after)))
    .orderBy(transcriptEntries.id)
    .limit(PAGE_SIZE);
  const rows = await (write ? page.for("update", { of: transcriptEntries }) : page);
  for (const row of rows) {
    const { entry, renamed } = renameRunAndWaitCalls(row.entry);
    if (renamed === 0) continue;
    counts.entries++;
    counts.calls += renamed;
    if (write) await write(row.id, entry);
  }
  return { size: rows.length, last: rows[rows.length - 1]?.id };
}

/** Read-only scan of every candidate page: the entries and calls `--apply` would rename. */
export async function pendingStartRunRenames(): Promise<Counts> {
  const { db } = await import("@appstrate/db/client");
  const counts: Counts = { entries: 0, calls: 0 };
  let after: number | undefined;
  for (;;) {
    const { size, last } = await scanPage(db, after, counts);
    if (size < PAGE_SIZE) return counts;
    after = last;
  }
}

/** Entries calling a namespaced `<ns>__run_and_wait`, which the script leaves as they are. */
export async function namespacedRunAndWaitEntries(): Promise<number> {
  const { db } = await import("@appstrate/db/client");
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(transcriptEntries)
    .where(NAMESPACED);
  return row?.count ?? 0;
}

const describe = (c: Counts) => `entries: ${c.entries}, run_and_wait calls: ${c.calls}`;

export async function runStartRunToolCalls(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<void> {
  const { apply, out } = options;
  const { db } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());
  out(`before — ${describe(await pendingStartRunRenames())}`);
  out(
    `left as is — entries calling a namespaced <ns>__run_and_wait (an integration's tool): ` +
      `${await namespacedRunAndWaitEntries()}`,
  );
  if (!apply) {
    out("0077: DRY RUN — nothing written. Re-run with --apply to commit.");
    return;
  }

  // One transaction per page: the FOR UPDATE locks last for that page only.
  const done: Counts = { entries: 0, calls: 0 };
  let after: number | undefined;
  for (;;) {
    const { size, last } = await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");
      return scanPage(tx, after, done, async (id, entry) => {
        await tx.update(transcriptEntries).set({ entry }).where(eq(transcriptEntries.id, id));
      });
    });
    if (size < PAGE_SIZE) break;
    after = last;
  }
  out(`renamed — ${describe(done)}`);
  const left = await pendingStartRunRenames();
  out(`after — ${describe(left)}`);
  if (left.calls !== 0) throw new Error("run_and_wait calls are left after --apply");
  out("0077: APPLIED — committed.");
}

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { apply: { type: "boolean" } },
      strict: true,
    });
    const apply = values.apply === true;
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0077 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runStartRunToolCalls({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0077: FAILED (pages already committed stay valid; re-run to resume) — ${getErrorMessage(error)}\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
