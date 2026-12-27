// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation adds to the shared rebuild of a transcript (`runner-pi`'s
 * `transcript-history`): the model that wrote each message, the notices of the runs it launched,
 * what the model is told of an attached image it is not sent, the connect links of a stored result.
 */

import { describe, it, expect } from "bun:test";
import { platformToolName } from "@appstrate/core/integration";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import type { HistoryModel } from "@appstrate/runner-pi";
import { userModelText } from "../../../../src/services/chat-messages/history.ts";
import { buildConversationHistory } from "./conversation-history.ts";

const MODEL: HistoryModel = {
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

describe("buildConversationHistory", () => {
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

  describe("a message another model wrote", () => {
    const answer = (model?: string): TranscriptEntry => ({
      id: "2",
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      ...(model ? { model } : {}),
      finish_reason: "stop",
      parts: [{ type: "text", content: "Salut" }],
    });
    /** Whom the session reads as the author of `entry`. */
    const authorOf = (entry: TranscriptEntry) => {
      const { history } = buildConversationHistory([user("1", "go"), entry], MODEL, {
        ...OPTIONS,
        byRunningModel: () => false,
      });
      return (history[1] as { model: string }).model;
    };

    it("keeps its own name, whose reasoning Pi then drops", () => {
      expect(authorOf(answer("gpt-4o"))).toBe("gpt-4o");
    });

    it("is an unknown model's when it names none", () => {
      expect(authorOf(answer())).toBe("appstrate-history");
    });
  });
});

describe("the connect links of a stored result", () => {
  /** What the model reads again of a stored call of `name`. */
  const replayed = (name: string, args: Record<string, unknown>, payload: unknown): string => {
    const entries = [
      user("1", "Go"),
      {
        id: "2",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        model: MODEL.model,
        parts: [{ type: "tool_call", id: "call_1", name, arguments: args }],
      },
      {
        id: "3",
        turn_id: "trn_1",
        kind: "message",
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: "call_1",
            response: { content: [{ type: "text", text: JSON.stringify(payload) }] },
            is_error: false,
          },
        ],
      },
    ] as TranscriptEntry[];
    const { history } = buildConversationHistory(entries, MODEL, OPTIONS);
    return JSON.stringify(
      history.flatMap((message) => (message.role === "toolResult" ? message.content : [])),
    );
  };
  const LINK = "https://app.example.com/connect?t=1";

  it("never gives the platform's own link again", () => {
    const args = { operation_id: "initiateIntegrationConnect" };
    for (const name of ["invoke_operation", platformToolName("invoke_operation")]) {
      expect(replayed(name, args, { body: { connect_url: LINK } })).not.toContain(LINK);
    }
  });
});

describe("an attached image", () => {
  const URI = "appfile://file_chart";
  const READABLE =
    " — not in this request, which holds only the latest images: your earlier answers about it stand. To see it, call `read_resource` with this URI]";
  const NEVER_SENT =
    " — never sent to you: too large or an unsupported format. Say so rather than guess its content]";
  const TEXT_ONLY =
    " — only a model that views images can read it, and you now run as one that cannot. What your earlier answers say of it was read from the image and stands: repeat it as such. For the rest, say you cannot view it rather than guess]";

  const line = (
    file: { mime_type?: string; size?: number },
    { image = true, sent = false } = {},
  ): string =>
    userModelText(
      { id: "1", parts: [{ type: "file", uri: URI, mime_type: "image/png", ...file }] },
      {
        fileDelivery: { image, pdf: false },
        sent: new Map(
          sent
            ? [["1", new Map([[URI, { type: "image", data: "AQID", mimeType: "image/png" }]])]]
            : [],
        ),
      },
    ).join();

  it("has no note while its pixels are in the request", () => {
    expect(line({ size: 1024 }, { sent: true })).toEndWith("image/png, 1.0 KB]");
  });

  it("keeps the model's earlier answers and names `read_resource` once it is no longer sent", () => {
    for (const mime_type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      expect(line({ mime_type, size: RESOURCE_BLOB_MAX_BYTES })).toEndWith(READABLE);
    }
  });

  it("sends to `read_resource` for an image of unknown size, which answers for it", () => {
    expect(line({})).toEndWith(READABLE);
  });

  it("was never sent over the size a request or `read_resource` carries", () => {
    expect(line({ size: RESOURCE_BLOB_MAX_BYTES + 1 })).toEndWith(NEVER_SENT);
  });

  it("was never sent in a format no model is sent", () => {
    for (const mime_type of ["image/heic", "image/tiff", "image/svg+xml"]) {
      expect(line({ mime_type, size: 1024 })).toEndWith(NEVER_SENT);
    }
  });

  it("keeps the earlier answers for a model that takes no image, whatever the image", () => {
    for (const size of [1024, RESOURCE_BLOB_MAX_BYTES + 1]) {
      expect(line({ size }, { image: false })).toEndWith(TEXT_ONLY);
    }
  });
});
