#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0067 — the resume turn of a stored chat conversation moves from a text sentinel to
 * `metadata.appstrate.resume`:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0067-chat-resume-metadata.ts [--apply]
 *
 * The message the chat appended once a connection landed started with U+2063 +
 * `appstrate:integration-connected` + U+2063, then the integration as JSON, a U+2063 and the
 * instruction. A user text part starting with the sentinel is cut down to its instruction, and
 * the decoded integration (`packageId`, `name`, `icon`, each kept only when a non-empty string)
 * is written to the message's `metadata.appstrate`, which holds `{ resume }` and nothing else (an
 * existing `resume` is kept). Not a boot guard: without it an old resume turn is shown as a plain
 * user message. Rows: UNMEASURED — rehearse on a restored dump and record them in the README's
 * Log. Only `chat_messages.content` is written, per page of 100 rows in its own transaction
 * rather than one (display only, run while the platform is live); idempotent and resumable, a
 * re-run finishes an interrupted one. Dry run by default; exits 1 when rows remain after
 * `--apply`. Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither.
 */

import { parseArgs } from "node:util";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "@appstrate/db/client";
import { chatMessages, type ChatMessageContent } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

/** The retired sentinel and its field separator (both U+2063). */
const MARKER = "\u2063appstrate:integration-connected\u2063";
const SEP = "\u2063";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** `text` as the resume it carried and its instruction; `null` when it is no resume text. */
function decodeResumeText(text: string): { resume: Json; instruction: string } | null {
  if (!text.startsWith(MARKER)) return null;
  const rest = text.slice(MARKER.length);
  const cut = rest.indexOf(SEP);
  const json = cut === -1 ? rest : rest.slice(0, cut);
  const instruction = cut === -1 ? rest : rest.slice(cut + SEP.length);
  const resume: Json = {};
  try {
    const meta: unknown = JSON.parse(json);
    if (isObject(meta)) {
      for (const key of ["packageId", "name", "icon"] as const) {
        const value = nonEmpty(meta[key]);
        if (value !== undefined) resume[key] = value;
      }
    }
  } catch {
    // An unreadable integration leaves the bare notice.
  }
  return { resume, instruction };
}

/** One stored message with its resume sentinel replaced; the same object when it holds none. Pure. */
export function rewriteChatContent(content: ChatMessageContent): ChatMessageContent {
  if (content.role !== "user" || !Array.isArray(content.parts)) return content;
  let metadata: unknown = content.metadata;
  let changed = false;
  const parts = content.parts.map((part: unknown) => {
    if (!isObject(part) || part.type !== "text" || typeof part.text !== "string") return part;
    const decoded = decodeResumeText(part.text);
    if (!decoded) return part;
    changed = true;
    const root = isObject(metadata) ? metadata : {};
    const existing = isObject(root.appstrate) ? root.appstrate.resume : undefined;
    // `metadata.appstrate` is exactly `{ resume }`: the chat message schema refuses any other key.
    metadata = { ...root, appstrate: { resume: existing ?? decoded.resume } };
    return { ...part, text: decoded.instruction };
  });
  if (!changed) return content;
  return {
    ...content,
    parts,
    ...(metadata === undefined ? {} : { metadata }),
  } as ChatMessageContent;
}

const CANDIDATE = sql`${chatMessages.content}::text LIKE '%integration-connected%'`;

type Counts = { scanned: number; rewritten: number };

const PAGE_SIZE = 100;

/**
 * One keyset page after `after`. A writing page (`write` given) selects FOR UPDATE so a concurrent
 * upsert cannot be overwritten by a stale copy; the caller owns the surrounding transaction.
 */
async function scanPage(
  database: Pick<Db, "select">,
  after: number | undefined,
  counts: Counts,
  write?: (seq: number, content: ChatMessageContent) => Promise<void>,
): Promise<{ size: number; last: number | undefined }> {
  const page = database
    .select({ seq: chatMessages.seq, content: chatMessages.content })
    .from(chatMessages)
    .where(and(CANDIDATE, after === undefined ? undefined : gt(chatMessages.seq, after)))
    .orderBy(chatMessages.seq)
    .limit(PAGE_SIZE);
  const rows = await (write ? page.for("update") : page);
  for (const row of rows) {
    counts.scanned++;
    const content = rewriteChatContent(row.content);
    if (content === row.content) continue;
    counts.rewritten++;
    if (write) await write(row.seq, content);
  }
  return { size: rows.length, last: rows[rows.length - 1]?.seq };
}

/** Read-only scan of every candidate page; writes nothing. */
async function scanChatResumeMetadata(database: Pick<Db, "select">): Promise<Counts> {
  const counts: Counts = { scanned: 0, rewritten: 0 };
  let after: number | undefined;
  for (;;) {
    const { size, last } = await scanPage(database, after, counts);
    if (size < PAGE_SIZE) return counts;
    after = last;
  }
}

export async function pendingChatResumeMetadata(): Promise<Counts> {
  const { db } = await import("@appstrate/db/client");
  return scanChatResumeMetadata(db);
}

const describe = (c: Counts) =>
  `messages scanned: ${c.scanned}, resume turns rewritten: ${c.rewritten}`;

export async function runChatResumeMetadata(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<void> {
  const { apply, out } = options;
  const { db } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());
  if (!apply) {
    out(describe(await pendingChatResumeMetadata()));
    out("0067: DRY RUN — nothing written. Re-run with --apply to commit.");
    return;
  }

  // One transaction per page: the FOR UPDATE locks last for that page only, and a failure mid-run
  // leaves committed pages rewritten (the rewrite is idempotent, so a re-run resumes).
  const done: Counts = { scanned: 0, rewritten: 0 };
  let after: number | undefined;
  for (;;) {
    const { size, last } = await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL lock_timeout = '5s'");
      await tx.execute("SET LOCAL statement_timeout = '300s'");
      return scanPage(tx, after, done, async (seq, content) => {
        await tx.update(chatMessages).set({ content }).where(eq(chatMessages.seq, seq));
      });
    });
    if (size < PAGE_SIZE) break;
    after = last;
  }
  out(describe(done));
  const left = await scanChatResumeMetadata(db);
  out(`left: ${left.rewritten}`);
  if (left.rewritten !== 0) throw new Error("resume sentinels are left after --apply");
  out("0067: APPLIED — committed.");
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
    out(`0067 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runChatResumeMetadata({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0067: FAILED (pages already committed stay valid; re-run to resume) — ${getErrorMessage(error)}\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
