// SPDX-License-Identifier: Apache-2.0

/**
 * The model's memory of a conversation, rebuilt every turn from its stored transcript entries:
 * reasoning signatures handed back, tool exchanges paired, the newest compaction honoured, an
 * agent launch's instructions in place of the message's own.
 */

import { describe, it, expect } from "bun:test";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import {
  buildConversationHistory,
  resolveSummaryCheckpoint,
  userModelText,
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
  kind: "message",
  role: "user",
  parts: [{ type: "text", content: text }],
});

describe("buildConversationHistory", () => {
  it("hands a reasoning signature back as Pi's thinkingSignature, on the model that made it", () => {
    const entries: TranscriptEntry[] = [
      user("1", "bonjour"),
      {
        id: "2",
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
    ];
    const { history, origins } = buildConversationHistory(entries, MODEL, OPTIONS);

    expect(origins).toEqual(["1", "2"]);
    const assistant = history[1] as {
      role: string;
      model: string;
      provider: string;
      content: Array<Record<string, unknown>>;
    };
    expect(assistant.role).toBe("assistant");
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
        kind: "message",
        role: "assistant",
        finish_reason: "tool_call",
        parts: [{ type: "tool_call", id: "call_1", name: "search", arguments: { q: "x" } }],
      },
      {
        id: "3",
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

  it("replays a reprompt step as the instruction the model received", () => {
    const entries: TranscriptEntry[] = [
      user("1", "go"),
      {
        id: "2",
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
      kind: "step",
      type: "compaction",
      level: "info",
      data: { summary: `résumé ${id}`, tokens_before: 900, kept_from_entry_id: keptFrom },
    }) as TranscriptEntry;

  it("keeps history from the newest compaction's anchor", () => {
    const entries = [user("1", "a"), user("2", "b"), compaction("3", "2"), user("4", "c")];
    expect(resolveSummaryCheckpoint(entries)).toEqual({
      startIndex: 1,
      text: "résumé 3",
      tokensBefore: 900,
    });
  });

  it("falls back to an older compaction when the newest names no earlier entry", () => {
    const entries = [user("1", "a"), compaction("2", "1"), user("3", "b"), compaction("4", "9")];
    expect(resolveSummaryCheckpoint(entries)?.text).toBe("résumé 2");
  });
});

describe("userModelText", () => {
  it("shows an agent launch's instructions in place of the typed text", () => {
    const texts = userModelText(
      {
        id: "1",
        parts: [
          { type: "text", content: "pour la facture" },
          {
            type: "agent_launch",
            name: "invoicer",
            title: "Facturation",
            instructions: "Prépare la facture du mois.",
          },
        ],
      },
      OPTIONS.userText,
    );
    expect(texts.join("\n")).toContain("Prépare la facture du mois.");
  });

  it("names an attached file by its stored reference", () => {
    const texts = userModelText(
      {
        id: "1",
        parts: [
          { type: "text", content: "lis ça" },
          { type: "file", uri: "appfile://file_1", mime_type: "text/csv", name: "data.csv" },
        ],
      },
      OPTIONS.userText,
    );
    expect(texts.join("\n")).toContain("appfile://file_1");
    expect(texts.join("\n")).toContain("data.csv");
  });
});
