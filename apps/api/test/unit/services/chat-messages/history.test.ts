// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation adds to the shared rebuild of a transcript (`runner-pi`'s
 * `transcript-history`): the preset that wrote each message, the notices of the runs it launched,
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

  const assistant = (id: string, content: string, model: string): TranscriptEntry => ({
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    model,
    finish_reason: "stop",
    parts: [{ type: "text", content }],
  });

  describe("which model wrote a message", () => {
    /** A proxied turn: the session addresses the platform's model entry, the entries name the upstream model. */
    const PROXY: HistoryModel = {
      api: "openai-responses",
      provider: "openai",
      model: "preset-1",
    };
    const RUNNING_PROXY = { running: { presetId: "preset-1", model: "gpt-5" } };
    /** One turn: its message recorded under `model`, closed on `presetId` (none: never closed). */
    const written = (model: string, presetId?: string) => [
      user("1", "go"),
      assistant("2", "Salut", model),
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
          assistant("4", "Re", "gpt-5"),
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
      const direct: HistoryModel = { ...PROXY, model: "gpt-5" };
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

  it("reads the same whichever of its two names the call was stored under", () => {
    // An upstream's answer is passed on as it is, whatever its keys are called.
    const answer = { results: [{ status: 200, body: { connect_url: LINK } }] };
    const args = { tool: "acme_crm__find" };
    const bare = replayed("call_integration_tool", args, answer);
    expect(bare).toContain(LINK);
    expect(replayed(platformToolName("call_integration_tool"), args, answer)).toBe(bare);
    // Under another integration's name, it is no answer of the platform's.
    expect(replayed("acme_crm__call_integration_tool", args, answer)).not.toContain(LINK);
  });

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
