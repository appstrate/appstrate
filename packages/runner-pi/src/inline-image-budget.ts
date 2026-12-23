// SPDX-License-Identifier: Apache-2.0

/**
 * Keep inline tool-result images from piling up in every LLM request.
 *
 * An image a tool returns stays in the session for the whole run, and every
 * later request re-sends it. Pi re-encodes resized tool-result images PNG-first
 * (`normalizeToolResultImages`), so one photo thumbnail can sit in history as
 * ~2 MB of base64, and a handful of them reach the LLM proxy's 10 MiB body
 * cap, which fails the run with a non-retryable 413 (#2111).
 *
 * Rule, applied to what is SENT only (Pi's `context` event; the session keeps
 * every image): on the turn whose tool results take the base64 `data` still sent
 * past {@link INLINE_IMAGE_BUDGET_BYTES}, the images of earlier turns are
 * replaced by a short text block, oldest first, down to half the budget. The
 * current turn's images, which the model has not seen yet, go only when they
 * exceed the budget by themselves; the newest image is always kept.
 *
 * Down to half, not just under the budget: each drop changes the request from
 * the dropped image on, so the provider writes its prompt cache again from
 * there. Dropping in batches makes that rare instead of once per new image
 * (#2122).
 *
 * User-message images are never touched. MCP images keep their
 * bytes on disk: they are saved under `resources/` and the pointer next to each
 * one names the file (`resource-spill.ts`).
 *
 * The budget bounds the OLDER images only: the newest is always sent whatever
 * its size (Pi keeps the unprocessed original when its resize fails), so one
 * huge image can still hit the 413 — this does not fully solve #2111.
 *
 * From the first drop on, the handler returns a new list, so Pi re-emits the
 * system messages as one leading head (`restoreSystemMessages`,
 * extensions/runner.js): that first turn also rewrites the prompt prefix.
 */

import type { ExtensionFactory } from "./pi-sdk.ts";

/** Base64 bytes of tool-result images sent inline in one request. */
export const INLINE_IMAGE_BUDGET_BYTES = 4 * 1024 * 1024;

const OMITTED_IMAGE_TEXT =
  "[image omitted from this request to keep it small — to see it again, read its saved file if the result names one, or call the tool again]";

type ImageBlock = { type: "image"; data: string };

function isImageBlock(block: unknown): block is ImageBlock {
  return (
    typeof block === "object" &&
    block !== null &&
    (block as { type?: unknown }).type === "image" &&
    typeof (block as { data?: unknown }).data === "string"
  );
}

/**
 * Replace the tool-result images beyond the budget with a text block. Returns
 * `undefined` when nothing is dropped; never mutates `messages`.
 *
 * Stateless: the turns are replayed from the first, an assistant message ending
 * each, so a request drops at least what every earlier one dropped.
 */
export function dropOldInlineImages<M extends { role: string }>(
  messages: readonly M[],
  budget: number = INLINE_IMAGE_BUDGET_BYTES,
): M[] | undefined {
  const images: { message: number; block: number; bytes: number }[] = [];
  /** The first image still sent, and the bytes sent from it on. */
  let first = 0;
  let sent = 0;
  let turnStart = 0;
  const endTurn = () => {
    if (sent > budget) {
      while (first < turnStart && sent > budget / 2) sent -= images[first++]!.bytes;
      while (first < images.length - 1 && sent > budget) sent -= images[first++]!.bytes;
    }
    turnStart = images.length;
  };
  messages.forEach((message, i) => {
    if (message.role === "assistant") return endTurn();
    const content = (message as { content?: unknown }).content;
    if (message.role !== "toolResult" || !Array.isArray(content)) return;
    content.forEach((block: unknown, j) => {
      if (!isImageBlock(block)) return;
      images.push({ message: i, block: j, bytes: block.data.length });
      sent += block.data.length;
    });
  });
  endTurn();
  if (first === 0) return undefined;

  const out = messages.slice();
  for (const { message, block } of images.slice(0, first)) {
    const current = out[message] as M & { content: unknown[] };
    const content = current.content.slice();
    content[block] = { type: "text", text: OMITTED_IMAGE_TEXT };
    out[message] = { ...current, content };
  }
  return out;
}

/** Pi extension applying {@link dropOldInlineImages} before every LLM call. */
export const inlineImageBudgetExtension: ExtensionFactory = (pi) => {
  pi.on("context", (event) => {
    const messages = dropOldInlineImages(event.messages);
    return messages ? { messages } : undefined;
  });
};
