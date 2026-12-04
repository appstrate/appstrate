#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0067 — stored chat messages rewritten to the typed forms the chat reads now:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0067-chat-resume-metadata.ts [--apply]
 *
 * (a) Resume turns. The message the chat appended once a connection landed carried a text sentinel
 * (U+2063 + `appstrate:integration-connected` + U+2063, then the integration as JSON, a U+2063, and the
 * instruction); the thread recognised it by `startsWith`. It is now the typed `metadata.appstrate.resume`
 * (`appstrateResumeSchema`, `@appstrate/core/chat-turn-metadata`) and the text is the instruction alone.
 * A user text part starting with the sentinel is cut down to its instruction and the decoded integration
 * (`packageId`, `name`, `icon`, each kept only when a non-empty string) is written to the message's
 * metadata; an unreadable integration leaves an empty resume (a bare notice, as before). An existing
 * `appstrate.resume` is kept.
 *
 * (b) Connect offers. A stored tool output's `connectOffers` entries spelled their domain timestamp
 * `offeredAt`; it is now `offered_at` (`connectOfferSchema`, `@appstrate/core/chat-contract`), while
 * `expiresAt` and `packageId` keep their carve-out 4b spelling. An offer of a connect operation
 * (`initiateIntegrationConnect` / `initiateIntegrationOAuth`) with no `packageId` takes the
 * `path_params.packageId` of its call's input, as the server stamps it today.
 *
 * (c) Call kinds. A tool part with no `callProviderMetadata.appstrate.callKind` gets the one the engine
 * stamps today from the tool's name and input (`connect`, `run_launch`, `run_and_wait`, `package_created`,
 * `package_imported`), so the thread, which no longer chooses by tool name, still draws old calls.
 *
 * Not a boot guard: not running it changes what an old conversation DISPLAYS, nothing else. The app may
 * keep running. Only `chat_messages.content` is written. `--apply` commits per page of 100 rows: each
 * page is selected FOR UPDATE, rewritten and committed in its own short transaction (`lock_timeout`
 * 5s), so locks are never held across pages. The rewrite is idempotent and keyset-resumable: an
 * interrupted run is simply re-run. The final "left" verification runs outside any write transaction
 * and exits 1 unless nothing is left. Targets `DATABASE_URL` or
 * `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "@appstrate/db/client";
import { chatMessages, type ChatMessageContent } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { scopedNameRegex } from "@appstrate/core/validation";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

/** The retired sentinel and its field separator (both U+2063). */
const MARKER = "\u2063appstrate:integration-connected\u2063";
const SEP = "\u2063";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const isToolPart = (part: Json): boolean =>
  part.type === "dynamic-tool" || (typeof part.type === "string" && part.type.startsWith("tool-"));

const toolNameOf = (part: Json): string =>
  part.type === "dynamic-tool"
    ? String(part.toolName ?? "")
    : String(part.type).slice("tool-".length);

const CONNECT_OPERATIONS = new Set(["initiateIntegrationConnect", "initiateIntegrationOAuth"]);
const RUN_LAUNCH_OPERATIONS = new Set(["runAgent", "runInline"]);
const CREATE_OPERATIONS: Record<string, string> = {
  createAgent: "agent",
  createSkill: "skill",
  createIntegrationPackage: "integration",
};

/** The integration a connect call acted on: its `path_params.packageId`, when it is a package id. */
function connectPackageOf(input: unknown): string | undefined {
  const id =
    isObject(input) && isObject(input.path_params) ? input.path_params.packageId : undefined;
  return typeof id === "string" && scopedNameRegex.test(id) ? id : undefined;
}

/** The kind the engine stamps on a call of `toolName` with `input` (`toolCallKindOf`, module-chat). */
function callKindOf(toolName: string, input: unknown): Json | undefined {
  if (toolName === "run_and_wait") return { kind: "run_and_wait" };
  if (toolName === "import_package_file") return { kind: "package_imported" };
  if (toolName !== "invoke_operation" || !isObject(input)) return undefined;
  const operationId = input.operation_id;
  if (typeof operationId !== "string") return undefined;
  if (CONNECT_OPERATIONS.has(operationId)) {
    const packageId = connectPackageOf(input);
    return packageId ? { kind: "connect", packageId } : undefined;
  }
  if (RUN_LAUNCH_OPERATIONS.has(operationId)) return { kind: "run_launch" };
  const packageType = CREATE_OPERATIONS[operationId];
  return packageType ? { kind: "package_created", packageType } : undefined;
}

/** `text` as the resume it was and the instruction it carried; `null` when it is no resume text. */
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

const RENAMES: readonly (readonly [string, string])[] = [["offeredAt", "offered_at"]];

/** One stored offer with `offered_at`, stamped with `fallbackPackage` when it names no integration. */
function rewriteOffer(offer: unknown, fallbackPackage: string | undefined): unknown {
  if (!isObject(offer)) return offer;
  const next: Json = {};
  for (const [key, value] of Object.entries(offer)) {
    const renamed = RENAMES.find(([old]) => old === key)?.[1];
    if (renamed === undefined) next[key] = value;
    else if (!(renamed in offer)) next[renamed] = value;
  }
  if (next.packageId === undefined && fallbackPackage !== undefined) {
    next.packageId = fallbackPackage;
  }
  return next;
}

function rewriteOffersIn(holder: Json, fallbackPackage: string | undefined): Json {
  const offers = holder.connectOffers;
  if (!Array.isArray(offers)) return holder;
  const next = offers.map((offer) => rewriteOffer(offer, fallbackPackage));
  return JSON.stringify(next) === JSON.stringify(offers)
    ? holder
    : { ...holder, connectOffers: next };
}

export interface Rewritten {
  content: ChatMessageContent;
  resumes: number;
  offers: number;
  kinds: number;
}

/** One stored message with the three contracts brought to the current form. Pure, so it is tested without a database. */
export function rewriteChatContent(content: ChatMessageContent): Rewritten {
  let resumes = 0;
  let offers = 0;
  let kinds = 0;
  let metadata: unknown = content.metadata;
  const rawParts: unknown = content.parts;
  const parts = (Array.isArray(rawParts) ? rawParts : []).map((part: unknown) => {
    if (!isObject(part)) return part;
    if (part.type === "text" && content.role === "user" && typeof part.text === "string") {
      const decoded = decodeResumeText(part.text);
      if (!decoded) return part;
      resumes += 1;
      const root = isObject(metadata) ? metadata : {};
      const appstrate = isObject(root.appstrate) ? root.appstrate : {};
      if (appstrate.resume === undefined) {
        metadata = { ...root, appstrate: { ...appstrate, resume: decoded.resume } };
      }
      return { ...part, text: decoded.instruction };
    }
    if (!isToolPart(part)) return part;
    let next: Json = part;
    const name = toolNameOf(part);

    if (isObject(part.output)) {
      const operationId = isObject(part.input) ? part.input.operation_id : undefined;
      const fallback =
        name === "invoke_operation" &&
        typeof operationId === "string" &&
        CONNECT_OPERATIONS.has(operationId)
          ? connectPackageOf(part.input)
          : undefined;
      let output: Json = rewriteOffersIn(part.output, fallback);
      if (isObject(output.output)) {
        const inner = rewriteOffersIn(output.output, fallback);
        if (inner !== output.output) output = { ...output, output: inner };
      }
      if (output !== part.output) {
        offers += 1;
        next = { ...next, output };
      }
    }

    const meta = isObject(part.callProviderMetadata) ? part.callProviderMetadata : {};
    const appstrate = isObject(meta.appstrate) ? meta.appstrate : {};
    if (appstrate.callKind === undefined) {
      const callKind = callKindOf(name, part.input);
      if (callKind) {
        kinds += 1;
        next = {
          ...next,
          callProviderMetadata: { ...meta, appstrate: { ...appstrate, callKind } },
        };
      }
    }
    return next;
  });
  if (resumes === 0 && offers === 0 && kinds === 0) return { content, resumes, offers, kinds };
  return {
    content: {
      ...content,
      parts,
      ...(metadata === undefined ? {} : { metadata }),
    } as ChatMessageContent,
    resumes,
    offers,
    kinds,
  };
}

/** Narrows the scan to messages that can carry any form; the exact test is `rewriteChatContent`. */
const CANDIDATE = sql`(${chatMessages.content}::text LIKE '%integration-connected%' OR ${chatMessages.content}::text LIKE '%connectOffers%' OR ${chatMessages.content}::text LIKE '%invoke_operation%' OR ${chatMessages.content}::text LIKE '%run_and_wait%' OR ${chatMessages.content}::text LIKE '%import_package_file%')`;

type Counts = { scanned: number; resumes: number; offers: number; kinds: number; rows: number };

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
    const { content, resumes, offers, kinds } = rewriteChatContent(row.content);
    if (resumes === 0 && offers === 0 && kinds === 0) continue;
    counts.rows++;
    counts.resumes += resumes;
    counts.offers += offers;
    counts.kinds += kinds;
    if (write) await write(row.seq, content);
  }
  return { size: rows.length, last: rows[rows.length - 1]?.seq };
}

const emptyCounts = (): Counts => ({ scanned: 0, resumes: 0, offers: 0, kinds: 0, rows: 0 });

/** Read-only scan of every candidate page; writes nothing. */
async function scanChatResumeMetadata(database: Pick<Db, "select">): Promise<Counts> {
  const counts = emptyCounts();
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
  `messages scanned: ${c.scanned}, resume turns rewritten: ${c.resumes}, tool parts with offers rewritten: ${c.offers}, call kinds stamped: ${c.kinds}, rows changed: ${c.rows}`;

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
  // leaves committed pages in the current form (the rewrite is idempotent, so a re-run resumes).
  const done = emptyCounts();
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
  out(`left: ${left.rows}`);
  if (left.rows !== 0) throw new Error("chat messages in the old form are left after --apply");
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
