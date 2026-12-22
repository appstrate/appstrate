// SPDX-License-Identifier: Apache-2.0

/**
 * The model's memory of a conversation, rebuilt every turn from its stored transcript entries:
 * reasoning signatures handed back, tool exchanges paired, the newest compaction honoured. What a
 * user entry reads as (`userModelText`) is asserted through the route (`chat-stream-launch`,
 * `attachments`).
 */

import { describe, it, expect } from "bun:test";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import {
  buildConversationHistory,
  resolveSummaryCheckpoint,
  type PiHistoryModel,
} from "../src/pi-chat/transcript-session.ts";

const MODEL: PiHistoryModel = {
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-test",
};

const OPTIONS = {
  estimateTokens: () => 10,
  baseTokens: 0,
  userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
};

const user = (id: string, text: string): TranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [{ type: "text", content: text }],
});

/** The step closing a turn, naming the preset it ran on. */
const turnEnd = (id: string, presetId: string): TranscriptEntry =>
  ({
    id,
    turn_id: "trn_1",
    kind: "step",
    type: "turn_end",
    level: "info",
    data: { finish_reason: "stop", model_id: presetId },
  }) as TranscriptEntry;

/** The preset the tests' turns ran on, and the model its messages record. */
const RUNNING = { running: { presetId: "preset-a", model: "claude-test" } };

describe("buildConversationHistory", () => {
  it("hands a reasoning signature back as Pi's thinkingSignature, on the model that made it", () => {
    const entries: TranscriptEntry[] = [
      user("1", "bonjour"),
      {
        id: "2",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        model: "claude-test",
        finish_reason: "stop",
        parts: [
          { type: "reasoning", content: "je réfléchis", signature: "sig-1" },
          { type: "reasoning", content: "", redacted: true, signature: "enc-2" },
          { type: "text", content: "Salut" },
        ],
      },
      turnEnd("3", "preset-a"),
    ];
    const { history, origins } = buildConversationHistory(entries, MODEL, {
      ...OPTIONS,
      ...RUNNING,
    });

    expect(origins).toEqual(["1", "2"]);
    const assistant = history[1];
    if (assistant?.role !== "assistant") throw new Error("expected the assistant's message");
    // Pi keeps a thinking block only for the model that made it: the stored model is stamped.
    expect(assistant.model).toBe("claude-test");
    expect(assistant.provider).toBe("anthropic");
    expect(assistant.content[0]).toMatchObject({
      type: "thinking",
      thinking: "je réfléchis",
      thinkingSignature: "sig-1",
    });
    expect(assistant.content[1]).toMatchObject({
      type: "thinking",
      thinkingSignature: "enc-2",
      redacted: true,
    });
    expect(assistant.content[2]).toMatchObject({ type: "text", text: "Salut" });
  });

  it("pairs each tool response with its call", () => {
    const entries: TranscriptEntry[] = [
      user("1", "liste"),
      {
        id: "2",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        finish_reason: "tool_call",
        parts: [{ type: "tool_call", id: "call_1", name: "search", arguments: { q: "x" } }],
      },
      {
        id: "3",
        turn_id: "trn_1",
        kind: "message",
        role: "tool",
        parts: [{ type: "tool_call_response", id: "call_1", response: "trouvé", is_error: false }],
      },
    ];
    const built = buildConversationHistory(entries, MODEL, OPTIONS);

    expect(built.toolCallCount).toBe(1);
    expect(built.toolResultCount).toBe(1);
    const result = built.history[2] as { role: string; toolCallId: string; isError: boolean };
    expect(result).toMatchObject({ role: "toolResult", toolCallId: "call_1", isError: false });
  });

  it("hands a run's notice to the model as its own earlier message, and no other `turn_end`", () => {
    const notice: TranscriptEntry = {
      id: "4",
      turn_id: "run_notice_run_1",
      kind: "step",
      type: "turn_end",
      level: "info",
      data: {
        finish_reason: "stop",
        run_notice: {
          runId: "run_1",
          spaceId: "spc_1",
          packageId: null,
          status: "success",
          files: [{ id: "file_report001", name: "report.html", size: 12 }],
        },
      },
    };
    const { history, origins } = buildConversationHistory(
      [user("1", "go"), turnEnd("3", "preset-a"), notice],
      MODEL,
      OPTIONS,
    );
    expect(origins).toEqual(["1", "4"]);
    expect(history[1]).toMatchObject({ role: "assistant", stopReason: "stop" });
    expect(JSON.stringify(history[1])).toContain("appfile://file_report001");
  });

  const assistant = (
    id: string,
    finish: "stop" | "cancelled" | "length" | "tool_call",
    parts: Extract<TranscriptEntry, { role: "assistant" }>["parts"],
    model = "claude-test",
  ): TranscriptEntry => ({
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    model,
    finish_reason: finish,
    parts,
  });
  type Block = { type: string; [key: string]: unknown };
  const blocks = (message: unknown): Block[] => (message as { content: Block[] }).content;

  it.each(["cancelled", "length"] as const)(
    "keeps only the text of a %s message: no reasoning, no tool call, no result for it",
    (finish) => {
      const built = buildConversationHistory(
        [
          user("1", "go"),
          assistant("2", finish, [
            { type: "reasoning", content: "je réfléchis", signature: "sig-1" },
            { type: "text", content: "Début de réponse" },
            { type: "tool_call", id: "call_1", name: "search", arguments: {} },
          ]),
          // What Pi records for a call of a message cut at the token limit: never executed.
          {
            id: "3",
            turn_id: "trn_1",
            kind: "message",
            role: "tool",
            parts: [
              {
                type: "tool_call_response",
                id: "call_1",
                response: "not executed",
                is_error: true,
              },
            ],
          },
          turnEnd("4", "preset-a"),
        ],
        MODEL,
        { ...OPTIONS, ...RUNNING },
      );

      expect(built.origins).toEqual(["1", "2"]);
      expect(blocks(built.history[1]).map((block) => block.type)).toEqual(["text"]);
      expect(built.toolCallCount).toBe(0);
      expect(built.toolResultCount).toBe(0);
      // Kept on purpose: the partial text is part of the conversation. Never `length`, which Pi
      // reads on its own model's last message as a truncated answer to drop and recover.
      expect(built.history[1]).toMatchObject({ stopReason: "stop" });
    },
  );

  it("drops a message left with nothing once its reasoning goes", () => {
    const { history, origins } = buildConversationHistory(
      [
        user("1", "go"),
        assistant("2", "cancelled", [{ type: "reasoning", content: "x", signature: "sig-1" }]),
      ],
      MODEL,
      OPTIONS,
    );
    expect(origins).toEqual(["1"]);
    expect(history).toHaveLength(1);
  });

  it("never hands back a reasoning part without a signature", () => {
    const { history } = buildConversationHistory(
      [
        user("1", "go"),
        assistant("2", "stop", [
          { type: "reasoning", content: "sans signature" },
          { type: "reasoning", content: "signé", signature: "sig-2" },
          { type: "text", content: "Salut" },
        ]),
        turnEnd("3", "preset-a"),
      ],
      MODEL,
      { ...OPTIONS, ...RUNNING },
    );
    expect(blocks(history[1])).toMatchObject([
      { type: "thinking", thinking: "signé", thinkingSignature: "sig-2" },
      { type: "text" },
    ]);
  });

  describe("which model wrote a message", () => {
    /** A proxied turn: the session addresses the platform's model entry, the entries name the upstream model. */
    const PROXY: PiHistoryModel = {
      api: "openai-responses",
      provider: "openai",
      model: "preset-1",
    };
    const RUNNING_PROXY = { running: { presetId: "preset-1", model: "gpt-5" } };
    /** One turn: its message recorded under `model`, closed on `presetId` (none: never closed). */
    const written = (model: string, presetId?: string) => [
      user("1", "go"),
      assistant("2", "stop", [{ type: "text", content: "Salut" }], model),
      ...(presetId ? [turnEnd("3", presetId)] : []),
    ];
    const modelOf = (history: unknown[]) => (history[1] as { model: string }).model;

    it("hands a message the running preset wrote back as the session's own model", () => {
      const { history } = buildConversationHistory(written("gpt-5", "preset-1"), PROXY, {
        ...OPTIONS,
        ...RUNNING_PROXY,
      });
      expect(modelOf(history)).toBe("preset-1");
    });

    it("keeps another model's own name, whose reasoning Pi then drops", () => {
      const { history } = buildConversationHistory(written("gpt-4o", "preset-0"), PROXY, {
        ...OPTIONS,
        ...RUNNING_PROXY,
      });
      expect(modelOf(history)).toBe("gpt-4o");
    });

    it("reads the same model behind another preset as another model: its key cannot read the reasoning", () => {
      const { history } = buildConversationHistory(written("gpt-5", "preset-byok"), PROXY, {
        ...OPTIONS,
        ...RUNNING_PROXY,
      });
      expect(modelOf(history)).not.toBe("preset-1");
    });

    it("reads a message of a turn no turn_end closed as another model's", () => {
      const { history } = buildConversationHistory(
        [
          ...written("gpt-5"),
          user("3", "encore"),
          assistant("4", "stop", [{ type: "text", content: "Re" }], "gpt-5"),
          turnEnd("5", "preset-1"),
        ],
        PROXY,
        { ...OPTIONS, ...RUNNING_PROXY },
      );
      expect(modelOf(history)).not.toBe("preset-1");
      // The next turn's own turn_end closes it alone.
      expect((history[3] as { model: string }).model).toBe("preset-1");
    });

    it("hands back the messages of a preset whose id is its model's id", () => {
      const direct: PiHistoryModel = { ...PROXY, model: "gpt-5" };
      const { history } = buildConversationHistory(written("gpt-5", "gpt-5"), direct, {
        ...OPTIONS,
        running: { presetId: "gpt-5", model: "gpt-5" },
      });
      expect(modelOf(history)).toBe("gpt-5");
      // The same name under another preset collides with the session's: it is renamed away.
      const other = buildConversationHistory(written("gpt-5", "preset-byok"), direct, {
        ...OPTIONS,
        running: { presetId: "gpt-5", model: "gpt-5" },
      });
      expect(modelOf(other.history)).not.toBe("gpt-5");
    });

    it("reads an alias's messages as an unknown model: its backing may have been repointed", () => {
      const { history } = buildConversationHistory(written("preset-1", "preset-1"), PROXY, OPTIONS);
      expect(modelOf(history)).not.toBe("preset-1");
    });

    it("reads a message that names no model as an unknown one", () => {
      const { history } = buildConversationHistory(
        [
          user("1", "go"),
          {
            id: "2",
            turn_id: "trn_1",
            kind: "message",
            role: "assistant",
            finish_reason: "stop",
            parts: [{ type: "text", content: "Salut" }],
          },
          turnEnd("3", "preset-1"),
        ],
        PROXY,
        { ...OPTIONS, ...RUNNING_PROXY },
      );
      expect(modelOf(history)).not.toBe("preset-1");
    });
  });

  it("replays a tool result of the chat's inline budget whole", () => {
    const text = "x".repeat(10_000);
    const { history } = buildConversationHistory(
      [
        user("1", "liste"),
        assistant("2", "tool_call", [
          { type: "tool_call", id: "call_1", name: "search", arguments: {} },
        ]),
        {
          id: "3",
          turn_id: "trn_1",
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "call_1",
              response: { content: [{ type: "text", text }] },
              is_error: false,
            },
          ],
        },
      ],
      MODEL,
      OPTIONS,
    );
    expect(blocks(history[2])).toEqual([{ type: "text", text }]);
  });

  it("replays a reprompt step as the instruction the model received", () => {
    const entries: TranscriptEntry[] = [
      user("1", "go"),
      {
        id: "2",
        turn_id: "trn_1",
        kind: "step",
        type: "reprompt",
        level: "info",
        data: { text: "Réponds maintenant.", reason: "tool_step_budget" },
      } as TranscriptEntry,
    ];
    const { history } = buildConversationHistory(entries, MODEL, OPTIONS);

    expect(history).toHaveLength(2);
    expect(JSON.stringify(history[1])).toContain("Réponds maintenant.");
    expect((history[1] as { role: string }).role).toBe("user");
  });
});

describe("resolveSummaryCheckpoint", () => {
  const compaction = (id: string, keptFrom: string): TranscriptEntry =>
    ({
      id,
      turn_id: "trn_1",
      kind: "step",
      type: "compaction",
      level: "info",
      data: {
        summary: `résumé ${id}`,
        tokens_before: 900,
        tokens_after: 300,
        kept_from_entry_id: keptFrom,
      },
    }) as TranscriptEntry;

  it("keeps history from the newest compaction's anchor", () => {
    const entries = [user("1", "a"), user("2", "b"), compaction("3", "2"), user("4", "c")];
    expect(resolveSummaryCheckpoint(entries)).toEqual({
      startIndex: 1,
      stepIndex: 2,
      text: "résumé 3",
      tokensBefore: 900,
      tokensAfter: 300,
    });
  });

  it("falls back to an older compaction when the newest names no earlier entry", () => {
    const entries = [user("1", "a"), compaction("2", "1"), user("3", "b"), compaction("4", "9")];
    expect(resolveSummaryCheckpoint(entries)?.text).toBe("résumé 2");
  });
});
