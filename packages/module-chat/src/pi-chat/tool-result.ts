// SPDX-License-Identifier: Apache-2.0

/** A platform tool's result as Pi takes it, and the turn-budget note each one ends with. */

import { formatTurnBudgetNote, turnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import {
  LINKED_SUMMARY_FIELD,
  type LinkedResultSummary,
} from "@appstrate/ui/transcript/tool-result";
import type { ConnectOffer, OfferScope } from "@appstrate/core/connect-offer";
import type { ChatTurnRef } from "../launch-origin.ts";

export type TextBlock = { type: "text"; text: string; annotations?: unknown; _meta?: unknown };

/** Pi `AgentToolResult`-shaped payload (text content + structured details). */
export interface PiToolResult {
  content: Array<TextBlock | { type: "image"; data: string; mimeType: string }>;
  isError?: true;
  /**
   * `content` with a pointer in place of each block whose bytes the transcript never holds (an
   * image, a PDF): what is stored, and what the next turns send. Absent when it holds none.
   */
  persistedContent?: TextBlock[];
  details: unknown;
  /**
   * Typed connect offers for the UI cards — one per connect URL the payload
   * carried, in walk order; omitted entirely when there were none, so a payload
   * without connect links stays byte-identical. pi-ai never serializes the
   * field upstream.
   * CONTRACT: pi-agent-core preserves unknown result fields across the
   * `afterToolCall` hook — `finalizeExecutedToolCall` SPREADS the original
   * result (`{...result, content, details, usage, terminate}`, `agent-loop.js`),
   * so a configured hook cannot strip this field. Re-check on an SDK bump:
   * `details` is redacted and nothing would fall back.
   */
  connectOffers?: ConnectOffer[];
  /** Platform-owned metadata for the UI. Remote result text never supplies destinations. */
  actedSpaceIds?: readonly string[];
  /** The run the call returned ended, whose end its stored response tells; never stored itself. */
  endedRunId?: string;
  /** The agent's answer the user reads as it is: its stored response says `shownToUser` instead. */
  shownAnswer?: string;
  /** Asks the loop to end the turn, which it does when every result of the message asks. Never stored. */
  terminate?: true;
  /**
   * The platform marked the result relayed (`_meta["dev.appstrate/relayed"]`): a third party
   * wrote it whole, so it was passed on verbatim. Persisted beside `connectOffers` (same
   * contract), so a replay walks the stored text under the scope the live call had.
   */
  relayed?: true;
  /** The platform's `readToolPresentation`: the UI stream's metadata, never the model's. */
  presentation?: ToolPresentation;
  /**
   * What the UI reads of the outcome of a result whose text the turn kept behind a link, read
   * before the link: its status and failure. Persisted with the output; never the model's.
   */
  [LINKED_SUMMARY_FIELD]?: LinkedResultSummary;
}

/**
 * Wrap an arbitrary payload as a Pi tool result. The channel split is the
 * point. The model-visible channel: `content` is what pi-ai serializes to
 * the MODEL, so connect links are redacted there; the connect URLs surface
 * ONLY through the typed `connectOffers` field the connect cards read.
 * `details` (Pi's in-memory UI channel; stripped before persistence by
 * `tool-response.ts`) carries the redacted payload — the live URLs live in
 * exactly one place.
 */
export function toPiToolResult(payload: unknown, scope: OfferScope): PiToolResult {
  const { redacted, offers } = scope(payload);
  return {
    content: [{ type: "text", text: JSON.stringify(redacted) }],
    details: redacted,
    ...(offers.length > 0 ? { connectOffers: offers } : {}),
  };
}

/**
 * The hosting turn's budget, as the tool layer sees it: an absolute deadline
 * (propagated into every run tool) plus the live model-call count (so each
 * tool result can tell the model where it stands — A5).
 */
export interface PiTurnBudget {
  /** Absolute instant this turn ends. */
  deadlineAt: number;
  /** Model calls started so far in the turn (`TranscriptDriver.modelCalls`). */
  stepCount: () => number;
  /**
   * Trace attribution, and the origin of every run this turn launches, so an orphaned run can
   * still report back (C3) and the turn's transcript learns each run its calls launch.
   */
  turn: ChatTurnRef;
  /** Clock seam (tests inject a fixed now). */
  now?: () => number;
}

/**
 * Append the turn-budget line to a tool result's MODEL channel (A5).
 *
 * Why the tool result and not the system prompt: the Pi system prompt is built
 * ONCE per session, and pi-ai anchors its Anthropic conversation cache breakpoint
 * on the LAST message of each request — so a per-step note appended as a trailing
 * synthetic message would move the breakpoint every step and never hit the cache
 * again. Written into a tool result the note is frozen into the transcript the
 * moment it is produced, so every later request keeps the exact same prefix and
 * the cache still hits.
 *
 * The note lands in `content`, which the UI parses too (nothing reads `details`),
 * so the payload stops being the only text part. The block is marked
 * (`isTurnBudgetNoteBlock`); readers that want the payload alone drop it by that marker.
 *
 * `nextStep`, what the result asks or tells the model alone, opens the note: it is not the
 * reader's either.
 */
export function withTurnBudgetNote(
  result: PiToolResult,
  budget: PiTurnBudget,
  nextStep?: string,
): PiToolResult {
  const now = (budget.now ?? Date.now)();
  const text = formatTurnBudgetNote({
    remainingMs: budget.deadlineAt - now,
    stepsUsed: budget.stepCount(),
  });
  const note = turnBudgetNoteBlock(nextStep ? `${nextStep}\n${text}` : text);
  return {
    ...result,
    content: [...result.content, note],
    // What is stored ends with the note too: the next turns send what the model read.
    ...(result.persistedContent && { persistedContent: [...result.persistedContent, note] }),
  };
}
