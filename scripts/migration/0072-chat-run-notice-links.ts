#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0072 — the run link of a stored chat run notice moves to the Work frame's address:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0072-chat-run-notice-links.ts [--apply]
 *
 * A run that finished after the chat turn that launched it posted a notice into the transcript
 * (`chat_messages`, message id `run_notice_<runId>`, one assistant text part) linking the run's
 * page at `/agents/<@scope/name>/runs/<runId>`, optionally followed by `?enterSpace=<spc_…>`. The
 * dashboard answers that address not-found now: the run's page is
 * `/o/<orgSlug>/s/<spaceId>/agents/<@scope/name>/runs/<runId>` (`runPath`,
 * `@appstrate/core/dashboard-addresses`), the slug being the session's organization's and the
 * space the link's `enterSpace`, else the run's own space. Only that exact link of that exact
 * notice is rewritten, never text a model wrote; a notice whose run (or organization) no longer
 * exists is left as is and counted. Display only, not a boot guard. The run has the shape of
 * `0067`: dry run by default, `--apply` commits per page of 100 rows, idempotent and resumable,
 * exits 1 when rows remain. Rows: UNMEASURED. Detail: `README.md`.
 */

import { parseArgs } from "node:util";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "@appstrate/db/client";
import {
  chatMessages,
  chatSessions,
  organizations,
  runs,
  type ChatMessageContent,
} from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { runPath } from "@appstrate/core/dashboard-addresses";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

/** The message id prefix of a run notice (`runNoticeMessageId`, `packages/module-chat/src/run-reconcile.ts`). */
const NOTICE_ID_PREFIX = "run_notice_";

/** The opening the retired notice wrote, up to the end of its link: `runNoticeText` before the frames. */
const LEGACY_OPENING =
  /^📦 Le run \[`([^`]+)`\]\(\/agents\/(@[^/\s()?]+\/[^/\s()?]+)\/runs\/([^/\s()?]+)(?:\?enterSpace=(spc_[^\s()&]+))?\) s'est terminé \(/u;

/** The run link of a retired run notice: the package it names and the space it entered, if any. */
export interface LegacyRunNoticeLink {
  packageId: string;
  enterSpace: string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The one text part of a run notice, or `null` when `content` has another shape. */
function noticeText(content: ChatMessageContent): string | null {
  if (content.role !== "assistant" || !Array.isArray(content.parts)) return null;
  if (content.parts.length !== 1) return null;
  const [part] = content.parts;
  if (!isObject(part) || part.type !== "text" || typeof part.text !== "string") return null;
  return part.text;
}

/**
 * The retired link of the notice of run `runId`, or `null` when `content` is not such a notice
 * (another shape, another run, or a link already rewritten). Pure.
 */
export function readLegacyRunNoticeLink(
  content: ChatMessageContent,
  runId: string,
): LegacyRunNoticeLink | null {
  const text = noticeText(content);
  const match = text === null ? null : LEGACY_OPENING.exec(text);
  if (!match || match[1] !== runId || match[3] !== encodeURIComponent(runId)) return null;
  return { packageId: match[2]!, enterSpace: match[4] ?? null };
}

/**
 * The notice of run `runId` with its retired link replaced by the run's page in the Work frame;
 * the same object when it holds no retired link. Pure.
 */
export function rewriteRunNotice(
  content: ChatMessageContent,
  runId: string,
  target: { orgSlug: string; runSpaceId: string },
): ChatMessageContent {
  const link = readLegacyRunNoticeLink(content, runId);
  if (!link) return content;
  const text = noticeText(content)!;
  const opening = LEGACY_OPENING.exec(text)![0];
  const href = runPath(
    { orgSlug: target.orgSlug, space: link.enterSpace ?? target.runSpaceId },
    link.packageId,
    runId,
  );
  const rewritten = `📦 Le run [\`${runId}\`](${href}) s'est terminé (${text.slice(opening.length)}`;
  const [part] = content.parts as Record<string, unknown>[];
  return { ...content, parts: [{ ...part, text: rewritten }] };
}

/** Run notices still holding a retired link: a narrowing the pure reader confirms row by row. */
const CANDIDATE = and(
  sql`${chatMessages.messageId} LIKE 'run\\_notice\\_%'`,
  sql`${chatMessages.content}::text LIKE '%](/agents/@%'`,
);

type Counts = { scanned: number; rewritten: number; orphaned: number };

const PAGE_SIZE = 100;

/**
 * One keyset page after `after`. A writing page (`write` given) selects FOR UPDATE OF the message
 * so a concurrent upsert cannot be overwritten by a stale copy; the caller owns the transaction.
 */
async function scanPage(
  database: Pick<Db, "select">,
  after: number | undefined,
  counts: Counts,
  write?: (seq: number, content: ChatMessageContent) => Promise<void>,
): Promise<{ size: number; last: number | undefined }> {
  const page = database
    .select({
      seq: chatMessages.seq,
      messageId: chatMessages.messageId,
      content: chatMessages.content,
      orgSlug: organizations.slug,
      runSpaceId: runs.spaceId,
    })
    .from(chatMessages)
    .innerJoin(chatSessions, eq(chatSessions.id, chatMessages.sessionId))
    .leftJoin(organizations, eq(organizations.id, chatSessions.orgId))
    .leftJoin(
      runs,
      and(
        eq(runs.orgId, chatSessions.orgId),
        sql`${runs.id} = substring(${chatMessages.messageId} from ${sql.raw(String(NOTICE_ID_PREFIX.length + 1))})`,
      ),
    )
    .where(and(CANDIDATE, after === undefined ? undefined : gt(chatMessages.seq, after)))
    .orderBy(chatMessages.seq)
    .limit(PAGE_SIZE);
  const rows = await (write ? page.for("update", { of: chatMessages }) : page);
  for (const row of rows) {
    counts.scanned++;
    const runId = row.messageId.slice(NOTICE_ID_PREFIX.length);
    if (!readLegacyRunNoticeLink(row.content, runId)) continue;
    if (row.orgSlug === null || row.runSpaceId === null) {
      counts.orphaned++;
      continue;
    }
    const content = rewriteRunNotice(row.content, runId, {
      orgSlug: row.orgSlug,
      runSpaceId: row.runSpaceId,
    });
    counts.rewritten++;
    if (write) await write(row.seq, content);
  }
  return { size: rows.length, last: rows[rows.length - 1]?.seq };
}

/** Read-only scan of every candidate page. */
export async function pendingChatRunNoticeLinks(): Promise<Counts> {
  const { db } = await import("@appstrate/db/client");
  const counts: Counts = { scanned: 0, rewritten: 0, orphaned: 0 };
  let after: number | undefined;
  for (;;) {
    const { size, last } = await scanPage(db, after, counts);
    if (size < PAGE_SIZE) return counts;
    after = last;
  }
}

const describe = (c: Counts) =>
  `run notices scanned: ${c.scanned}, links rewritten: ${c.rewritten}, ` +
  `left as is (run or organization gone): ${c.orphaned}`;

export async function runChatRunNoticeLinks(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<void> {
  const { apply, out } = options;
  const { db } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());
  if (!apply) {
    out(describe(await pendingChatRunNoticeLinks()));
    out("0072: DRY RUN — nothing written. Re-run with --apply to commit.");
    return;
  }

  // One transaction per page: the FOR UPDATE locks last for that page only, and a failure mid-run
  // leaves committed pages rewritten (the rewrite is idempotent, so a re-run resumes).
  const done: Counts = { scanned: 0, rewritten: 0, orphaned: 0 };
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
  const left = await pendingChatRunNoticeLinks();
  out(`left: ${left.rewritten}`);
  if (left.rewritten !== 0) throw new Error("retired run notice links are left after --apply");
  out("0072: APPLIED — committed.");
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
    out(`0072 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runChatRunNoticeLinks({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0072: FAILED (pages already committed stay valid; re-run to resume) — ${getErrorMessage(error)}\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
