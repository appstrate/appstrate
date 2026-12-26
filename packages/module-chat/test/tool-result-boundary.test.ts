// SPDX-License-Identifier: Apache-2.0

/**
 * Producer ↔ consumer contract for Pi tool results.
 *
 * The loop's tool layer (`toPiToolResult` / `mcpResultToPi`, then
 * `withTurnBudgetNote`) writes the shape the chat UI (`runCallOf`, `toolResultFailed`)
 * reads. Both sides had tests and both
 * passed while the run card was broken in production: the producer tests
 * asserted the note's text, the UI tests unwrapped hand-written envelopes, and
 * nothing fed one into the other. So this file builds the payload with the REAL
 * producer functions and asserts the REAL consumer functions — a change to the
 * result shape on either side fails here.
 *
 * Fixtures are the payload shapes observed on the wire, not invented ones (the
 * identifiers themselves are anonymised).
 */

import { isTurnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import { describe, expect, it } from "bun:test";
import {
  mcpResultToPi,
  toPiToolResult,
  withTurnBudgetNote,
} from "@appstrate/runner-pi/platform-result";
import type { PiTurnBudget } from "../../../apps/api/src/services/chat-messages/tool-result.ts";
import { splitConnectPayload } from "@appstrate/core/connect-offer";
import { toolResultFailed } from "@appstrate/ui/transcript/tool-result";
import { runCallOf } from "@appstrate/ui/transcript/run-call";
import { transcriptItems, type ToolCallItem } from "@appstrate/ui/transcript/rows";
import { assistantEntry, toolCallPart, toolEntry, toolResponsePart } from "./thread-fixture.tsx";
import { MESSAGE } from "../../../apps/api/test/unit/services/chat-messages/turn-fixture.ts";
import { blockText } from "../../runner-pi/test/helpers.ts";

const NOW = 1_800_000_000_000;

/** Fixed clock + step count so the appended note is byte-stable. */
const BUDGET: PiTurnBudget = {
  deadlineAt: NOW + 9 * 60_000 + 54_000,
  stepCount: () => 1,
  now: () => NOW,
  runId: MESSAGE,
};

const START_RUN = { scope: "@inline", name: "r" };
const RUN_AGENT = { operation_id: "runAgent" };

/** The run the thread reads off call `name(args)` answered with `result`, stored as the chat stores it. */
function runOf(name: string, args: unknown, result: unknown) {
  const [item] = transcriptItems(
    [
      assistantEntry("a1", [toolCallPart("c1", name, args)]),
      toolEntry("t1", [toolResponsePart("c1", result)]),
    ],
    [],
    { running: false },
  ) as [ToolCallItem];
  return runCallOf(item);
}

describe("Pi tool result → chat UI (producer/consumer boundary)", () => {
  it("appends a model-facing note the UI must tolerate", () => {
    const result = withTurnBudgetNote(toPiToolResult({ id: "run_1" }, splitConnectPayload), BUDGET);

    // The hazard this whole file guards: the payload is no longer the only text
    // part of the model channel.
    expect(result.content).toHaveLength(2);
    expect(blockText(result.content[1])).toStartWith("[turn budget]");
    expect(isTurnBudgetNoteBlock(result.content[1])).toBe(true);
  });

  it("reads a succeeded start_run result", () => {
    const payload = {
      id: "run_11111111-1111-4111-8111-111111111111",
      packageId: "@inline/r-11111111-1111-4111-8111-111111111112",
      status: "success",
      done: true,
      result: { output: { done: true } },
    };
    const result = withTurnBudgetNote(toPiToolResult(payload, splitConnectPayload), BUDGET);

    expect(runOf("start_run", START_RUN, result)).toMatchObject({
      runId: payload.id,
      status: "success",
    });
    expect(toolResultFailed(result)).toBe(false);
  });

  it("reads a cancelled start_run result", () => {
    const payload = {
      id: "run_22222222-2222-4222-8222-222222222221",
      packageId: "@inline/r-22222222-2222-4222-8222-222222222222",
      status: "cancelled",
      done: true,
      error: "Cancelled by user",
    };
    const result = withTurnBudgetNote(toPiToolResult(payload, splitConnectPayload), BUDGET);

    expect(runOf("start_run", START_RUN, result)).toMatchObject({
      runId: payload.id,
      status: "cancelled",
    });
    // A cancellation carries a non-empty `error`, which `isErrorPayload` treats
    // as a failure. This phase is inert in the card once a run id exists:
    // `StatusIcon` ignores `phase` whenever the run has a status, and the
    // destructive styling + error line are gated on `!runId && phase ===
    // "error"`. The card reads the run's own `cancelled` status and shows the
    // muted "Annulé" line.
    expect(toolResultFailed(result)).toBe(true);
  });

  it("reads a run launched through the forwarded invoke_operation path", () => {
    // Forwarded MCP tools return the HTTP envelope verbatim, so the run id sits
    // under `body`, and the text arrives pretty-printed by the platform.
    const envelope = {
      status: 201,
      body: {
        id: "run_33333333-3333-4333-8333-333333333333",
        packageId: "@acme/compteur",
        status: "pending",
      },
    };
    const result = withTurnBudgetNote(
      mcpResultToPi(
        { content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }] },
        splitConnectPayload,
      ),
      BUDGET,
    );

    expect(runOf("invoke_operation", RUN_AGENT, result)).toMatchObject({
      runId: envelope.body.id,
      status: "pending",
    });
    expect(toolResultFailed(result)).toBe(false);
  });

  it("still surfaces a failed forwarded call as an error", () => {
    const envelope = {
      status: 409,
      body: { title: "Missing Integration Connection", status: 409 },
    };
    const result = withTurnBudgetNote(
      mcpResultToPi(
        { content: [{ type: "text", text: JSON.stringify(envelope) }] },
        splitConnectPayload,
      ),
      BUDGET,
    );

    expect(runOf("invoke_operation", RUN_AGENT, result)?.runId ?? null).toBeNull();
    expect(toolResultFailed(result)).toBe(true);
  });
});
